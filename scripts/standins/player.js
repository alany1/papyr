// Stand-in for the claude and codex programs in the end-to-end suite: it
// replays a fixture session (fixtures/; synthetic.js writes the synthetic
// ones, record.js records one from the real program) so the chat view is
// tested without a sign-in, a network or a model.
//
// A fixture is JSON lines of { d: 'in' | 'out', m: message }: what the client
// wrote to the program and what the program wrote back, in order. Each line
// the client writes is matched to the next recorded 'in' line of the same
// shape; the recorded 'out' lines after it are then written back until the
// next 'in' line. A line arriving while replies are still going out (an
// interrupt while a reply streams) drops the rest, as the real program stops.
// Answers to the client's own requests take the client's live request id. A
// last line { d: 'exit', code } ends the program once its replies are out.
//
// The fixture is <dir>/<agent>[-<mode>].jsonl, where dir is
// $PAPYR_STANDIN_DIR and mode the contents of <dir>/mode if present (for
// example signed-out). Every line received, the arguments and the exit are
// appended to <dir>/<agent>.log as JSON, each with this process's pid, for
// the suite to check.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const agent = process.argv[2]; // claude | codex, from the wrapper script
const args = process.argv.slice(3);
const dir = process.env.PAPYR_STANDIN_DIR;
if (!dir) {
  process.stderr.write('PAPYR_STANDIN_DIR is not set\n');
  process.exit(2);
}
const log = (entry) => fs.appendFileSync(path.join(dir, `${agent}.log`), `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
process.on('exit', () => log({ exit: true }));
const modeFile = path.join(dir, 'mode');
const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, 'utf8').trim() : '';
const fixture = path.join(__dirname, 'fixtures', `${agent}${mode ? `-${mode}` : ''}.jsonl`);
const script = fs.readFileSync(fixture, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
log({ start: true, args, cwd: process.cwd(), mode, at: Date.now(), exported: process.env.PAPYR_E2E_EXPORTED || null });

// What makes two client lines the same step.
function shape(m) {
  if (agent === 'claude') {
    if (m.type === 'control_request') return `req:${m.request && m.request.subtype}`;
    if (m.type === 'control_response') return 'answer';
    return m.type;
  }
  if (m.method) return `${m.id !== undefined ? 'req' : 'note'}:${m.method}`;
  return 'answer';
}

let cursor = 0;
let queue = [];
let timer = null;
// Recorded replies go out a few milliseconds apart, so the reply streams and
// an interrupt can land part way through, as with the real program.
const GAP = Number(process.env.PAPYR_STANDIN_GAP_MS || 12);

function pump() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const next = queue.shift();
    if (!next) {
      if (script[cursor] && script[cursor].d === 'exit') process.exit(script[cursor].code);
      return;
    }
    process.stdout.write(`${JSON.stringify(next)}\n`);
    if (queue.length || (script[cursor] && script[cursor].d === 'exit')) pump();
  }, GAP);
}

// The client's request ids as recorded -> as sent in this run.
const ids = new Map();
function noteId(recordedIn, live) {
  if (agent === 'claude' && recordedIn.type === 'control_request') ids.set(recordedIn.request_id, live.request_id);
  if (agent === 'codex' && recordedIn.method !== undefined && recordedIn.id !== undefined) ids.set(recordedIn.id, live.id);
}

function rewrite(out) {
  if (agent === 'claude' && out.type === 'control_response' && out.response && ids.has(out.response.request_id)) {
    return { ...out, response: { ...out.response, request_id: ids.get(out.response.request_id) } };
  }
  if (agent === 'codex' && out.method === undefined && ids.has(out.id)) return { ...out, id: ids.get(out.id) };
  return out;
}

function onLine(line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  log({ in: m });
  const want = shape(m);
  let at = -1;
  for (let i = cursor; i < script.length; i++) {
    if (script[i].d === 'in' && shape(script[i].m) === want) {
      at = i;
      break;
    }
  }
  if (at < 0) {
    // A request the recording never saw: answer it plainly so the client
    // carries on, and note it for the suite.
    log({ unmatched: m });
    if (agent === 'claude' && m.type === 'control_request') {
      queue.push({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    } else if (agent === 'codex' && m.id !== undefined && m.method) {
      queue.push({ id: m.id, error: { code: -32601, message: `stand-in has no recording of ${m.method}` } });
    }
    pump();
    return;
  }
  // Replies still waiting were recorded before this line; the client moved
  // on without them (an interrupt mid-reply), so they never go out.
  queue = [];
  noteId(script[at].m, m);
  cursor = at + 1;
  while (cursor < script.length && script[cursor].d === 'out') {
    queue.push(rewrite(script[cursor].m));
    cursor += 1;
  }
  pump();
}

// Like the real programs, which save the session before they go, the
// stand-in takes a moment to exit once its input closes or it is told to
// stop, so a client that does not wait for the exit is caught starting the
// next program too early.
const LINGER = Number(process.env.PAPYR_STANDIN_EXIT_MS || 400);
const leave = () => setTimeout(() => process.exit(0), Math.max(LINGER, GAP * (queue.length + 1)));
readline.createInterface({ input: process.stdin }).on('line', onLine);
process.stdin.on('end', () => {
  log({ end: true });
  leave();
});
process.on('SIGTERM', () => {
  log({ term: true });
  leave();
});
