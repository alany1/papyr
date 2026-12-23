const { execFile } = require('child_process');

// Where the assistant programs live and the PATH they run with. A GUI-launched
// Electron gets a minimal environment, so the login shell answers both, the
// same way the terminal view finds its program (ptyManager runs `$SHELL -il`).
// Found results are kept; a missing program is looked up again on the next
// start, so installing it needs no relaunch.
const MARK = '__papyr_locate__';
let found = null; // { path, bins: { claude, codex } }
let override = null; // tests only: { path, bins }

function parse(stdout) {
  const at = stdout.lastIndexOf(MARK);
  if (at < 0) return null;
  const values = {};
  for (const line of stdout.slice(at + MARK.length).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  const abs = (p) => (p && p.startsWith('/') ? p : null);
  return { path: values.path || '', bins: { claude: abs(values.claude), codex: abs(values.codex) } };
}

function viaLoginShell() {
  const shell = process.env.SHELL || '/bin/zsh';
  // Interactive login shells can print their own banners; the answers come
  // after the marker line, one name=value per line.
  const script = `printf '\\n${MARK}\\n'; printf 'claude=%s\\ncodex=%s\\npath=%s\\n' "$(command -v claude)" "$(command -v codex)" "$PATH"`;
  return new Promise((resolve) => {
    execFile(shell, ['-il', '-c', script], { timeout: 15000, maxBuffer: 1 << 20 }, (_err, stdout) => {
      resolve(parse(String(stdout || '')));
    });
  });
}

// Resolves { bin, env } for the named program, or { bin: null } when the
// login shell cannot find it.
async function locate(name) {
  if (override) {
    const bin = override.bins[name] || null;
    return { bin, env: { ...process.env, PATH: override.path || process.env.PATH } };
  }
  if (!found || !found.bins[name]) {
    const fresh = await viaLoginShell();
    if (fresh) found = fresh;
  }
  const bin = (found && found.bins[name]) || null;
  const env = { ...process.env };
  if (found && found.path) env.PATH = found.path;
  return { bin, env };
}

function setForTests(value) {
  override = value;
}

module.exports = { locate, setForTests, parse };
