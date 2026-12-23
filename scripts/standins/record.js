// Records the fixtures player.js replays: runs one scripted conversation
// through Papyr's own drivers (src/main/agent) against the real claude or
// codex program, logging every line between them, then scrubs the log of
// anything personal before it is written to fixtures/.
//
//   node scripts/standins/record.js claude|codex <path to the real program> <empty work folder>
//
// It uses the program's own sign-in and spends a few requests of its plan, so
// run it only when that is wanted. The conversation:
//   1. a question with math that makes the agent read a file
//   2. a request to write a file, allowed
//   3. a request to write another file, denied
//   4. a long answer, stopped part way
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const [agent, real, work] = process.argv.slice(2);

// Wrapper mode: the driver runs this file (through a generated script) in
// place of the program; it passes everything through and logs each line.
if (agent === '--wrap') {
  const [, , , realBin, out, ...rest] = process.argv;
  const child = spawn(realBin, rest, { stdio: ['pipe', 'pipe', 'inherit'] });
  const note = (d, line) => {
    try {
      fs.appendFileSync(out, `${JSON.stringify({ d, m: JSON.parse(line) })}\n`);
    } catch { /* not JSON: not part of the protocol */ }
  };
  const lines = (stream, d, sink) => {
    let buf = '';
    stream.on('data', (chunk) => {
      sink.write(chunk);
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        note(d, buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
  };
  lines(process.stdin, 'in', child.stdin);
  lines(child.stdout, 'out', process.stdout);
  process.stdin.on('end', () => child.stdin.end());
  child.on('exit', (code) => process.exit(code || 0));
  return;
}

if (!['claude', 'codex'].includes(agent) || !real || !work) {
  console.error('usage: record.js claude|codex <real program> <empty work folder>');
  process.exit(2);
}

const raw = path.join(work, `${agent}.raw.jsonl`);
const wrapper = path.join(work, `${agent}-recorder`);
fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${__filename}" --wrap "${real}" "${raw}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(work, 'paper.md'), [
  '# Masked autoencoders',
  '',
  'We mask a large random subset of image patches (75%) and reconstruct the',
  'missing pixels. The loss is the mean squared error on masked patches only.',
  '',
].join('\n'));

const events = [];
let waiter = null;
function emit(ev) {
  events.push(ev);
  if (waiter && waiter.test(ev)) {
    const w = waiter;
    waiter = null;
    w.resolve(ev);
  }
}
const until = (test, ms = 240000) => new Promise((resolve, reject) => {
  const hit = events.find(test);
  if (hit) return resolve(hit);
  waiter = { test, resolve };
  setTimeout(() => reject(new Error('timed out waiting for the agent')), ms);
});

(async () => {
  const driver = require(path.join('..', '..', 'src', 'main', 'agent', `${agent}.js`)).create({
    bin: wrapper, env: { ...process.env }, cwd: work, resume: null, emit,
  });
  await driver.start();
  const turnEnd = (n) => until((e) => e.type === 'turn-end' && e.turn === n);
  const approval = (n) => until((e) => e.type === 'approval' && e.turn === n);

  driver.send('Read paper.md and state its loss as a LaTeX formula, then explain it in two sentences.');
  await turnEnd(1);

  driver.send('Create a file named summary.md in this folder containing one line: "MAE masks 75% of patches."');
  const a2 = await approval(2);
  driver.answer(a2.id, a2.choices[0].id);
  await turnEnd(2);

  driver.send('Create a file named extra.md in this folder containing one line: "extra".');
  const a3 = await approval(3);
  driver.answer(a3.id, a3.choices[a3.choices.length - 1].id);
  await turnEnd(3);

  driver.send('Without using any tools, write a 600-word essay on why masking ratios differ between images and text.');
  await until((e) => e.type === 'text-delta' && e.turn === 4 && events.filter((x) => x.type === 'text-delta' && x.turn === 4).length > 8);
  await driver.interrupt();
  await turnEnd(4);

  driver.stop();
  await new Promise((r) => setTimeout(r, 2000));
  fs.writeFileSync(path.join(work, `${agent}.events.json`), JSON.stringify(events, null, 2));
  const out = path.join(__dirname, 'fixtures', `${agent}.jsonl`);
  fs.writeFileSync(out, scrub(fs.readFileSync(raw, 'utf8'), work));
  console.log(`wrote ${out}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

// ---- scrubbing ---------------------------------------------------------
// Fixtures are committed: no folder, account, e-mail, or the person's own
// commands, skills, plugins or servers may stay in them.
const BUILTIN = new Set(['compact', 'context', 'cost', 'init', 'review', 'pr-comments', 'release-notes', 'security-review', 'todos', 'clear', 'help', 'memory', 'model']);

function scrubValue(v, swaps) {
  if (typeof v === 'string') {
    let s = v;
    for (const [from, to] of swaps) s = s.split(from).join(to);
    return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user@example.com');
  }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, swaps));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = scrubValue(x, swaps);
    return out;
  }
  return v;
}

function scrubMessage(m) {
  if (m.type === 'system' && m.subtype === 'init') {
    m.slash_commands = (m.slash_commands || []).filter((c) => BUILTIN.has(c));
    for (const k of ['skills', 'agents', 'plugins', 'mcp_servers']) if (k in m) m[k] = [];
  }
  const res = m.response && m.response.response;
  if (m.type === 'control_response' && res) {
    if (Array.isArray(res.commands)) res.commands = res.commands.filter((c) => BUILTIN.has(c.name));
    if (Array.isArray(res.agents)) res.agents = [];
    if (res.account) res.account = { subscriptionType: 'pro' };
  }
  if (m.result && m.result.account) m.result.account = { type: 'chatgpt', email: 'user@example.com', planType: 'plus' };
  if (m.result && Array.isArray(m.result.data) && m.result.data.some((e) => e && e.skills)) {
    m.result.data = m.result.data.map((e) => ({ ...e, skills: [] }));
  }
  return m;
}

function scrub(text, workDir) {
  const realWork = fs.realpathSync(workDir);
  const swaps = [[realWork, '/tmp/papyr-fixture'], [workDir, '/tmp/papyr-fixture'], [os.homedir(), '/home/user'], [os.userInfo().username, 'user']];
  return text.split('\n').filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    entry.m = scrubValue(scrubMessage(entry.m), swaps);
    return JSON.stringify(entry);
  }).join('\n') + '\n';
}
