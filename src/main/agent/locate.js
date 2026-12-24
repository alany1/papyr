const { execFile } = require('child_process');

// Where the assistant programs live, the PATH they run with and what the
// login shell exports. A GUI-launched Electron gets a minimal environment, so
// the login shell answers, off screen, for both views. Found results are
// kept; a missing program is looked up again on the next start, so installing
// it needs no relaunch.
const MARK = '__papyr_locate__';
const VARS_MARK = '__papyr_vars__';
let found = null; // { path, bins: { claude, codex }, vars }
let override = null; // tests only: { path, bins }

function parse(stdout) {
  const at = stdout.lastIndexOf(MARK);
  if (at < 0) return null;
  const values = {};
  for (const line of stdout.slice(at + MARK.length).split(VARS_MARK)[0].split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1).trim();
  }
  const abs = (p) => (p && p.startsWith('/') ? p : null);
  return { path: values.path || '', bins: { claude: abs(values.claude), codex: abs(values.codex) }, vars: parseVars(stdout) };
}

// The lookup shell's own bookkeeping, true only of that shell; GPG_TTY names
// a terminal it does not have.
const OWN = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'GPG_TTY']);
function parseVars(stdout) {
  const at = stdout.lastIndexOf(VARS_MARK);
  if (at < 0) return {};
  // Each ends in NUL; what follows the last one is a logout script's output.
  const pairs = stdout.slice(at + VARS_MARK.length + 1).split('\0').slice(0, -1);
  return Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]).filter(([name]) => !OWN.has(name)));
}

function viaLoginShell() {
  const shell = process.env.SHELL || '/bin/zsh';
  // Interactive login shells can print their own banners; the answers come
  // after the marker line, one name=value per line, then the variables.
  const script = `printf '\\n${MARK}\\n'; printf 'claude=%s\\ncodex=%s\\npath=%s\\n' "$(command -v claude)" "$(command -v codex)" "$PATH"; printf '${VARS_MARK}\\n'; command env -0`;
  return new Promise((resolve) => {
    execFile(shell, ['-il', '-c', script], { timeout: 15000, maxBuffer: 1 << 20 }, (_err, stdout) => {
      resolve(parse(String(stdout || '')));
    });
  });
}

// Resolves { bin, env, terminalEnv } for the named program, bin null when the
// login shell cannot find it. The chat runs with env, which takes only the
// shell's PATH; the terminal also gets what the shell exports, as it did when
// it ran under that shell. fresh asks the shell again.
async function locate(name, { fresh = false } = {}) {
  if (override) {
    const bin = override.bins[name] || null;
    const env = { ...process.env, PATH: override.path || process.env.PATH };
    return { bin, env, terminalEnv: env };
  }
  if (fresh || !found || !found.bins[name]) {
    const now = await viaLoginShell();
    if (now) found = now;
  }
  const bin = (found && found.bins[name]) || null;
  const env = { ...process.env };
  if (found && found.path) env.PATH = found.path;
  return { bin, env, terminalEnv: { ...env, ...(found && found.vars) } };
}

function setForTests(value) {
  override = value;
}

module.exports = { locate, setForTests, parse };
