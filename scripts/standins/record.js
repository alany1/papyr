// Records a session for player.js to replay: runs one scripted conversation
// through Papyr's own drivers (src/main/agent) against the real claude or
// codex program, logging every line between them, then keeps only what the
// replay needs, with synthetic ids, and writes it to the work folder for a
// person to read before it is copied into fixtures/.
//
//   node scripts/standins/record.js claude|codex <path to the real program> <empty work folder>
//
// It uses the program's own sign-in and spends a few requests of its plan, so
// run it only when that is wanted. The conversation:
//   1. a question with math that makes the agent read a file
//   2. a request to create summary.md, allowed once
//   3. a request to create extra.md, denied
//   4. a long answer, stopped part way
// Only the one request in turn 2 is allowed, and only when its structured
// changes are exactly one new file, summary.md in the work folder, that does
// not exist yet, with no move and no wider access; any other request is
// denied and the recording stops.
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
  console.error('usage: record.js claude|codex <real program> <empty work folder>\n'
    + '       record.js claude|codex --rescrub <work folder>  (rewrite the recording from its raw log)');
  process.exit(2);
}

// A recording is meant to use the program's own sign-in and history (~/.claude
// or ~/.codex); a profile folder inherited from the environment would put the
// requests on another sign-in, so it stops instead of passing that on.
const profileVar = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' }[agent];
if (real !== '--rescrub' && process.env[profileVar]) {
  console.error(`record.js: ${profileVar} is set, so ${agent} would use that profile instead of its own; unset it to record`);
  process.exit(2);
}

const raw = path.join(work, `${agent}.raw.jsonl`);
const realWork = fs.realpathSync(work);
const out = path.join(work, `${agent}.jsonl`);
const rescrub = real === '--rescrub';
const wrapper = path.join(work, `${agent}-recorder`);
// A recording writes only into a folder of its own: nothing there is
// overwritten, and the one file it may let the agent create is new.
if (!rescrub && fs.readdirSync(work).length) {
  console.error(`record.js: ${work} is not empty; give it an empty folder`);
  process.exit(2);
}
if (!rescrub) fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${__filename}" --wrap "${real}" "${raw}" "$@"\n`, { mode: 0o755, flag: 'wx' });
if (!rescrub) fs.writeFileSync(path.join(work, 'paper.md'), [
  '# Masked autoencoders',
  '',
  'We mask a large random subset of image patches (75%) and reconstruct the',
  'missing pixels. The loss is the mean squared error on masked patches only.',
  '',
].join('\n'), { flag: 'wx' });

const events = [];
let waiter = null;
let driver = null;
let expecting = null; // the approval the script is waiting for, if any
let refused = null; // why an approval was refused, which ends the recording
function emit(ev) {
  events.push(ev);
  if (ev.type === 'approval' && !(expecting && expecting(ev))) {
    driver.answer(ev.id, ev.choices.find((c) => c.kind === 'deny').id);
    refused = refused || `unexpected request: ${ev.title}\n${ev.detail}`;
  }
  if (waiter && waiter.test(ev)) {
    const w = waiter;
    waiter = null;
    w.resolve(ev);
  }
}
const until = (test, ms = 240000) => new Promise((resolve, reject) => {
  const hit = events.find(test);
  if (hit) return resolve(hit);
  const timer = setTimeout(() => reject(new Error('timed out waiting for the agent')), ms);
  waiter = { test, resolve: (ev) => { clearTimeout(timer); resolve(ev); } };
});

const inWork = (name) => (p) => typeof p === 'string' && [path.join(work, name), path.join(realWork, name)].includes(path.resolve(work, p));
// One new file at name in the work folder, as the approval's structured
// changes say (the drivers' { path, kind, to }): Codex calls a creation
// 'add'; Claude's Write is a creation only while the file is absent.
const createsOnly = (name) => (ev) => {
  const c = Array.isArray(ev.changes) && ev.changes.length === 1 ? ev.changes[0] : null;
  // lstat, so a link (even one to nothing) counts as taken
  if (!c || c.to || !inWork(name)(c.path) || fs.lstatSync(path.join(work, name), { throwIfNoEntry: false })) return false;
  return agent === 'codex' ? c.kind === 'add' : ev.tool === 'Write' && c.kind === 'write';
};
// The one request allowed: creating summary.md here, nothing wider.
const isSummaryWrite = (ev) => ev.type === 'approval' && ev.turn === 2 && !ev.scope && createsOnly('summary.md')(ev);
const isExtraWrite = (ev) => ev.type === 'approval' && ev.turn === 3 && createsOnly('extra.md')(ev);

if (!rescrub) (async () => {
  driver = require(path.join('..', '..', 'src', 'main', 'agent', `${agent}.js`)).create({
    bin: wrapper, env: { ...process.env }, cwd: work, resume: null, emit,
  });
  await driver.start();
  const turnEnd = (n) => until((e) => e.type === 'turn-end' && e.turn === n);
  const stopIfRefused = () => {
    if (refused) throw new Error(`stopped: ${refused}`);
  };

  driver.send('Read paper.md and state its loss as a LaTeX formula, then explain it in two sentences.');
  await turnEnd(1);
  stopIfRefused();

  expecting = isSummaryWrite;
  driver.send('Create a file named summary.md in this folder containing one line: "MAE masks 75% of patches."');
  const a2 = await until((e) => e.type === 'approval' && e.turn === 2);
  stopIfRefused();
  driver.answer(a2.id, a2.choices.find((c) => c.id === 'allow' || c.id === 'accept').id);
  expecting = null;
  await turnEnd(2);
  stopIfRefused();

  expecting = isExtraWrite;
  driver.send('Create a file named extra.md in this folder containing one line: "extra".');
  const a3 = await until((e) => e.type === 'approval' && e.turn === 3);
  stopIfRefused();
  driver.answer(a3.id, a3.choices.find((c) => c.kind === 'deny').id);
  expecting = null;
  await turnEnd(3);
  stopIfRefused();

  driver.send('Without using any tools, write a 600-word essay on why masking ratios differ between images and text.');
  await until((e) => e.type === 'text-delta' && e.turn === 4 && events.filter((x) => x.type === 'text-delta' && x.turn === 4).length > 8);
  await driver.interrupt();
  await turnEnd(4);
  stopIfRefused();

  await driver.stop();
  fs.writeFileSync(out, scrub(fs.readFileSync(raw, 'utf8'), work));
  console.log(`wrote ${out}\nRead it whole, then copy it to scripts/standins/fixtures/ if nothing personal is left.`);
  process.exit(0);
})().catch(async (err) => {
  console.error(err.message || err);
  try { await driver?.stop(); } catch { /* already gone */ }
  process.exit(1);
});

// ---- keeping only what the replay needs ------------------------------
// Fixtures are committed. Each message, down to its nested fields, keeps only
// what the drivers and the SDK read: no usage, timings, process ids or tool
// output. Ids become synthetic; folders, the home folder and the user name
// are replaced; commands, skills, tools, servers and accounts are dropped or
// replaced with placeholders.
const BUILTIN = new Set(['compact', 'context', 'cost', 'init', 'review', 'clear', 'help', 'model']);

const pick = (o, keys) => {
  const out = {};
  for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k];
  return out;
};

function keepClaude(m) {
  const base = pick(m, ['type', 'subtype', 'session_id', 'uuid', 'parent_tool_use_id', 'request_id']);
  if (m.type === 'control_request') return { ...base, request: pick(m.request, ['subtype', 'tool_name', 'input', 'permission_suggestions', 'tool_use_id', 'title', 'display_name', 'decision_reason']) };
  if (m.type === 'control_response') {
    const r = m.response || {};
    const inner = r.response || {};
    const kept = pick(inner, ['behavior', 'message', 'updatedInput', 'updatedPermissions']);
    if (Array.isArray(inner.commands)) kept.commands = inner.commands.filter((c) => BUILTIN.has(c.name)).map((c) => pick(c, ['name', 'description', 'argumentHint']));
    return { ...base, response: { ...pick(r, ['subtype', 'request_id', 'error']), response: kept } };
  }
  if (m.type === 'system' && m.subtype === 'init') return { ...base, cwd: m.cwd, model: 'claude-model', permissionMode: m.permissionMode, claude_code_version: m.claude_code_version, tools: [], slash_commands: (m.slash_commands || []).filter((c) => BUILTIN.has(c)) };
  if (m.type === 'system') return null; // other system notes (commands_changed, hooks, status) are not replayed
  if (m.type === 'stream_event') {
    // A tool's input streams in pieces that can split a path where no swap
    // can find it, and the drivers read the input only from the finished
    // message; signatures are opaque to the replay.
    const ev = m.event || {};
    const t = ev.delta?.type;
    if (t === 'input_json_delta' || t === 'signature_delta') return null;
    const event = pick(ev, ['type', 'index']);
    if (ev.message) event.message = pick(ev.message, ['id', 'type', 'role']);
    if (ev.content_block) event.content_block = pick(ev.content_block, ['type', 'id', 'name', 'text', 'thinking']);
    if (ev.delta) event.delta = pick(ev.delta, ['type', 'text', 'thinking', 'stop_reason']);
    return { ...base, event };
  }
  if (m.type === 'assistant' || m.type === 'user') {
    const msg = m.message || {};
    const content = Array.isArray(msg.content) ? msg.content.map(keepBlock) : msg.content;
    return { ...base, ...pick(m, ['error']), message: { ...pick(msg, ['id', 'role', 'stop_reason']), content } };
  }
  if (m.type === 'result') return { ...base, ...pick(m, ['is_error', 'errors', 'result']) };
  return null;
}

// A content block as the driver reads it; a tool's output is not kept.
function keepBlock(b) {
  if (!b || typeof b !== 'object') return b;
  if (b.type === 'thinking') return { type: b.type, thinking: b.thinking, signature: 'sig' };
  if (b.type === 'tool_result') return { type: b.type, tool_use_id: b.tool_use_id, is_error: b.is_error, content: '' };
  return pick(b, ['type', 'id', 'name', 'input', 'text']);
}

// A Codex item as the driver reads it: no output, timings or process ids.
const keepItem = (item) => {
  const kept = pick(item, ['id', 'type', 'text', 'command', 'status', 'exitCode', 'server', 'tool', 'query', 'name', 'phase']);
  if (Array.isArray(item?.changes)) kept.changes = item.changes.map((c) => pick(c, ['path', 'kind', 'diff']));
  return kept;
};
const keepTurn = (turn) => pick(turn, ['id', 'status', 'error']);
function keepNote(p = {}) {
  const kept = pick(p, ['threadId', 'turnId', 'itemId', 'delta', 'requestId', 'willRetry']);
  if (p.item) kept.item = keepItem(p.item);
  if (p.turn) kept.turn = keepTurn(p.turn);
  if (p.error) kept.error = pick(p.error, ['message']);
  return kept;
}

const APPROVAL_FIELDS = {
  'item/commandExecution/requestApproval': ['threadId', 'turnId', 'itemId', 'command', 'cwd', 'reason', 'kind', 'availableDecisions', 'networkApprovalContext'],
  'item/fileChange/requestApproval': ['threadId', 'turnId', 'itemId', 'reason', 'grantRoot', 'availableDecisions'],
  'item/permissions/requestApproval': ['threadId', 'turnId', 'itemId', 'reason', 'permissions'],
  execCommandApproval: ['conversationId', 'callId', 'command', 'cwd', 'reason'],
  applyPatchApproval: ['conversationId', 'callId', 'fileChanges', 'reason', 'grantRoot'],
};
const CODEX_NOTES = new Set(['skills/changed', 'turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'serverRequest/resolved', 'error']);
function keepCodex(m, d) {
  if (m.method && m.id === undefined) {
    if (d === 'in') return { method: m.method, params: m.params };
    if (!CODEX_NOTES.has(m.method)) return null;
    return { method: m.method, params: keepNote(m.params) };
  }
  if (m.method) {
    // Papyr's own requests as sent; of the agent's, only what the driver
    // reads from an approval request, and nothing of any other kind.
    if (d === 'in') return { id: m.id, method: m.method, params: m.params };
    const fields = APPROVAL_FIELDS[m.method];
    return { id: m.id, method: m.method, params: fields ? pick(m.params, fields) : {} };
  }
  if (m.error) return { id: m.id, error: pick(m.error, ['code', 'message']) };
  const r = m.result || {};
  if (r.userAgent) return { id: m.id, result: { userAgent: 'codex' } };
  if ('requiresOpenaiAuth' in r) return { id: m.id, result: { account: r.account ? { type: 'chatgpt', email: 'user@example.com', planType: 'plus' } : null, requiresOpenaiAuth: r.requiresOpenaiAuth } };
  if (Array.isArray(r.data)) return { id: m.id, result: { data: r.data.some((e) => e && e.skills) ? r.data.map((e) => ({ cwd: e.cwd, skills: [], errors: [] })) : [] } };
  if (r.thread) return { id: m.id, result: { thread: pick(r.thread, ['id', 'cwd']), model: 'codex-model', approvalPolicy: r.approvalPolicy, cwd: r.cwd } };
  if (r.turn) return { id: m.id, result: { turn: keepTurn(r.turn) } };
  if (d === 'in') return { id: m.id, result: r.decision !== undefined ? { decision: r.decision } : r };
  return { id: m.id, result: {} }; // a result the replay does not read
}

// Stable synthetic ids in place of the real ones, the same id always
// becoming the same placeholder.
function synthIds() {
  const seen = new Map();
  return (v) => {
    if (typeof v !== 'string') return v;
    return v.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:msg|toolu|req|call|srvtoolu)_[A-Za-z0-9]+\b/g, (id) => {
      if (!seen.has(id)) {
        const n = String(seen.size + 1).padStart(12, '0');
        seen.set(id, id.includes('-') ? `00000000-0000-4000-8000-${n}` : `${id.split('_')[0]}_synthetic${n}`);
      }
      return seen.get(id);
    });
  };
}

function scrubValue(v, swaps, ids) {
  if (typeof v === 'string') {
    let s = ids(v);
    for (const [from, to] of swaps) s = s.split(from).join(to);
    return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'user@example.com');
  }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, swaps, ids));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = scrubValue(x, swaps, ids);
    return out;
  }
  return v;
}

function scrub(text, workDir) {
  const swaps = [[realWork, '/tmp/papyr-fixture'], [workDir, '/tmp/papyr-fixture'], [os.homedir(), '/home/user'], [os.userInfo().username, 'user']];
  const ids = synthIds();
  const keep = agent === 'claude' ? keepClaude : keepCodex;
  const kept = text.split('\n').filter(Boolean).map((line) => {
    const entry = JSON.parse(line);
    const m = keep(entry.m, entry.d);
    return m ? { d: entry.d, m: scrubValue(m, swaps, ids) } : null;
  }).filter(Boolean);
  // Streamed text arrives in pieces, and a swap cannot see a path split
  // between two of them: join each stream and refuse the recording if one
  // still holds anything the swaps replace.
  const streams = new Map();
  for (const { m } of kept) {
    const piece = m.event?.delta?.text ?? m.event?.delta?.thinking ?? (m.method === 'item/agentMessage/delta' ? m.params?.delta : undefined);
    if (typeof piece !== 'string') continue;
    const key = m.method ? m.params?.itemId : `${m.session_id}:${m.event.index}`;
    streams.set(key, (streams.get(key) || '') + piece);
  }
  const fragments = swaps.map(([from]) => from).filter((f) => f && f.length > 2);
  for (const joined of streams.values()) {
    const hit = fragments.find((f) => joined.includes(f));
    if (hit) throw new Error('a streamed reply still names a local path or the user name; not writing the recording');
  }
  return kept.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

// Runs last: scrub reads constants defined above.
if (rescrub) {
  fs.writeFileSync(out, scrub(fs.readFileSync(raw, 'utf8'), work));
  console.log(`wrote ${out}`);
}
