const crypto = require('crypto');
const pty = require('node-pty');

// The words that resume an agent's session in its own terminal program. The
// id comes from the agent itself and is interpolated into a shell command, so
// only plain id characters are accepted.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
// pick opens the program on its own list of earlier conversations. It is
// asked for here rather than typed in, because a question the program asks
// first (trust this folder, update now) would take the typed words and Enter.
function resumeArgs(bin, resume, pick) {
  const id = resume && SESSION_ID.test(resume) ? resume : null;
  if (bin === 'codex') return pick ? ' resume' : id ? ` resume ${id}` : '';
  return `${id ? ` --resume ${id}` : ''}${pick ? ' /resume' : ''}`;
}

// Codex runs its conversations in a shared background server, which keeps one
// locked for a minute after its terminal closes; the chat, a Codex of its
// own, would be refused it. Versions before the server lack the option and
// refuse to start with it.
const CODEX_ALONE = 'alone=$(codex --help 2>/dev/null | grep -q -e --no-daemon && echo --no-daemon); ';

// Run the assistant CLI through a login+interactive shell so the user's PATH
// (e.g. Homebrew) is available even though GUI-launched Electron gets a
// minimal environment.
function launchCmd(bin, resume, pick = false) {
  return (
    `if command -v ${bin} >/dev/null 2>&1; then ${bin === 'codex' ? CODEX_ALONE : ''}` +
    `exec ${bin}${bin === 'codex' ? ' $alone' : ''}${resumeArgs(bin, resume, pick)}; ` +
    `else echo "papyr: ${bin} CLI not found on PATH."; ` +
    `echo "Install ${bin}, then press any key here to retry."; exit 127; fi`
  );
}

// Follows the conversation Codex has open, from what it reports to its
// terminal (OSC 7577: the command that resumes it, or clear=1 when there is
// none to resume). Picking one in its /resume list changes no saved file, so
// this is the only sign of it. Reports are signed with a token only that
// terminal's program was given, so text merely printed there cannot name one.
const REPORT = '\x1b]7577;';
function openSessionReader(token) {
  let open = null;
  let rest = '';
  function take(report) {
    const [, body, mac] = /^(.*):mac=([0-9a-f]{64})$/.exec(report) || [];
    if (!body || crypto.createHash('sha256').update(`${body}:${token}`).digest('hex') !== mac) return;
    const argv = (/(?:^|:)argv=([^:]*)/.exec(body) || ['', ''])[1].split(',').map((a) => Buffer.from(a, 'base64').toString('utf8'));
    open = argv[1] === 'resume' && SESSION_ID.test(argv[2]) ? argv[2] : null;
  }
  return {
    read(data) {
      rest += data;
      for (;;) {
        const at = rest.indexOf(REPORT);
        if (at < 0) {
          rest = rest.slice(1 - REPORT.length); // a marker may be cut across two reads
          return;
        }
        rest = rest.slice(at);
        const end = rest.search(/\x1b\\|\x07/);
        if (end < 0 && rest.length < 2048) return; // the longest report Codex sends
        if (end >= 0) take(rest.slice(REPORT.length, end));
        rest = rest.slice(REPORT.length);
      }
    },
    open: () => open,
  };
}

// Each window owns one assistant process; create() returns its controller.
function create() {
  let proc = null;
  let onData = null;
  let onExit = null;
  let gone = Promise.resolve();
  let reader = null; // the last terminal's, kept once it has ended

  function setHandlers(handlers) {
    onData = handlers.onData;
    onExit = handlers.onExit;
  }

  function isRunning() {
    return proc !== null;
  }

  function start({ cols, rows, cwd, command, resume, pick }) {
    if (proc) return { ok: true, alreadyRunning: true };
    const shell = process.env.SHELL || '/bin/zsh';
    const token = crypto.randomBytes(24).toString('base64url');
    const read = openSessionReader(token);
    reader = read;
    const p = pty.spawn(shell, ['-il', '-c', launchCmd(command || 'claude', resume, pick)], {
      name: 'xterm-256color',
      cols: Math.max(2, cols || 80),
      rows: Math.max(2, rows || 24),
      cwd,
      env: { ...process.env, COLORTERM: 'truecolor', ...(command === 'codex' ? { OSC7577_TOKEN: token } : {}) },
    });
    proc = p;
    p.onData((data) => {
      if (proc !== p) return;
      read.read(data);
      if (onData) onData(data);
    });
    p.onExit((info) => {
      if (proc === p) {
        proc = null;
        if (onExit) onExit(info);
      }
    });
    return { ok: true };
  }

  function write(data) {
    if (proc) proc.write(data);
  }

  function resize({ cols, rows }) {
    if (!proc) return;
    try {
      proc.resize(Math.max(2, cols), Math.max(2, rows));
    } catch {
      // pty may have just exited; ignore
    }
  }

  // Silent kill: detaches first so onExit is not reported to the renderer.
  // Resolves only once the process has exited, also when an earlier kill's
  // process is still on its way out: the shell gets SIGHUP, and SIGKILL if
  // it is still there after a few seconds.
  function kill() {
    if (!proc) return gone;
    const p = proc;
    proc = null;
    gone = new Promise((resolve) => {
      let exited = false;
      p.onExit(() => {
        exited = true;
        resolve();
      });
      setTimeout(() => {
        if (exited) return;
        try { p.kill('SIGKILL'); } catch { /* already gone */ }
      }, 3000);
    });
    try {
      p.kill();
    } catch {
      // already dead
    }
    return gone;
  }

  return { setHandlers, start, write, resize, kill, isRunning, openSession: () => (reader ? reader.open() : null) };
}

module.exports = { create, launchCmd };
