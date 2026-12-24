const { execFile } = require('child_process');
const crypto = require('crypto');
const pty = require('node-pty');

// The words that resume an agent's session in its own terminal program. The
// id comes from the agent itself and can end up in a shell command (see
// launchCmd), so only plain id characters are accepted.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
function resumeArgs(bin, resume) {
  if (!resume || !SESSION_ID.test(resume)) return [];
  return bin === 'codex' ? ['resume', resume] : ['--resume', resume];
}

// Codex runs its conversations in a shared background server, which keeps one
// locked for a minute after its terminal closes; the chat, a Codex of its
// own, would be refused it. Versions before the server lack the option and
// refuse to start with it.
function codexAlone(bin, env) {
  return new Promise((resolve) => {
    execFile(bin, ['--help'], { env, timeout: 5000 }, (_err, stdout) => {
      resolve(String(stdout).includes('--no-daemon') ? ['--no-daemon'] : []);
    });
  });
}

// For a program the off-screen lookup (agent/locate.js) did not find: the
// user's login shell, in the terminal, looks once more and says it is missing.
function launchCmd(bin, resume) {
  return (
    `if command -v ${bin} >/dev/null 2>&1; then exec ${[bin, ...resumeArgs(bin, resume)].join(' ')}; ` +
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

  // bin, env: the program and its environment, as located; it runs with no
  // shell around it. flags go before the words that resume a session.
  function start({ cols, rows, cwd, command = 'claude', resume, bin, env, flags = [] }) {
    if (proc) return { ok: true, alreadyRunning: true };
    const [file, args] = bin ? [bin, [...flags, ...resumeArgs(command, resume)]]
      : [process.env.SHELL || '/bin/zsh', ['-il', '-c', launchCmd(command, resume)]];
    const token = crypto.randomBytes(24).toString('base64url');
    const read = openSessionReader(token);
    reader = read;
    const p = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: Math.max(2, cols || 80),
      rows: Math.max(2, rows || 24),
      cwd,
      env: { ...env, COLORTERM: 'truecolor', ...(command === 'codex' ? { OSC7577_TOKEN: token } : {}) },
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
  // process is still on its way out: the program gets SIGHUP, and SIGKILL if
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

  return { setHandlers, start, write, resize, kill, exited: () => gone, isRunning, openSession: () => (reader ? reader.open() : null) };
}

module.exports = { create, codexAlone };
