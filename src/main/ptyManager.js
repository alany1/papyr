const pty = require('node-pty');

// The words that resume an agent's session in its own terminal program. The
// id comes from the agent itself and is interpolated into a shell command, so
// only plain id characters are accepted.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
function resumeArgs(bin, resume) {
  if (!resume || !SESSION_ID.test(resume)) return '';
  return bin === 'codex' ? ` resume ${resume}` : ` --resume ${resume}`;
}

// Run the assistant CLI through a login+interactive shell so the user's PATH
// (e.g. Homebrew) is available even though GUI-launched Electron gets a
// minimal environment.
function launchCmd(bin, resume) {
  return (
    `if command -v ${bin} >/dev/null 2>&1; then exec ${bin}${resumeArgs(bin, resume)}; ` +
    `else echo "papyr: ${bin} CLI not found on PATH."; ` +
    `echo "Install ${bin}, then press any key here to retry."; exit 127; fi`
  );
}

// Each window owns one assistant process; create() returns its controller.
function create() {
  let proc = null;
  let onData = null;
  let onExit = null;
  let gone = Promise.resolve();

  function setHandlers(handlers) {
    onData = handlers.onData;
    onExit = handlers.onExit;
  }

  function isRunning() {
    return proc !== null;
  }

  function start({ cols, rows, cwd, command, resume }) {
    if (proc) return { ok: true, alreadyRunning: true };
    const shell = process.env.SHELL || '/bin/zsh';
    const p = pty.spawn(shell, ['-il', '-c', launchCmd(command || 'claude', resume)], {
      name: 'xterm-256color',
      cols: Math.max(2, cols || 80),
      rows: Math.max(2, rows || 24),
      cwd,
      env: { ...process.env, COLORTERM: 'truecolor' },
    });
    proc = p;
    p.onData((data) => {
      if (proc === p && onData) onData(data);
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

  return { setHandlers, start, write, resize, kill, isRunning };
}

module.exports = { create, launchCmd };
