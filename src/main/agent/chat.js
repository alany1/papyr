// One window's chat with its assistant: Claude Code (claude.js) or Codex
// (codex.js), both speaking one event model to the renderer over the
// 'chat:event' channel:
//
//   status          { state: 'starting' | 'ready' | 'busy' | 'stopped' }
//   session         { id }                  the agent's own session or thread id
//   info            { model, permissionMode, version }
//   commands        { commands: [{ name, description, hint }] }
//   turn-start      { turn }
//   text-delta      { turn, key, text }     streamed piece of one text block
//   text            { turn, key, text }     that block whole, replacing its pieces
//   tool            { turn, id, name?, detail?, status: running | done | failed | denied }
//   approval        { id, turn, title, tool, detail, reason, choices: [{ id, label, kind }] }
//   approval-resolved { id, choice, why? }
//   turn-end        { turn, ok, interrupted, error }
//   notice          { kind: 'missing' | 'signed-out' | 'error', text }
//
// Only one driver runs per window; the terminal view stops it before it
// resumes the same session in the pty (see ipc.js).
const locate = require('./locate');
const claude = require('./claude');
const codex = require('./codex');

const DRIVERS = { claude, codex };
const NAMES = { claude: 'Claude Code', codex: 'Codex' };

function create(send) {
  let driver = null;
  let generation = 0;
  let lastSession = null;
  // A message sent while a reply runs stops that reply (declining any request
  // it is waiting on) and goes out once the agent has ended the turn.
  let queued = null;

  function emitFor(gen) {
    return (event) => {
      if (gen !== generation) return; // a stopped driver's late events
      if (event.type === 'session') lastSession = event.id;
      send(event);
      if (event.type === 'turn-end' && queued) {
        const next = queued;
        queued = null;
        // after the driver's own 'ready' for the ended turn, so the new
        // turn's 'busy' is the last word
        setImmediate(() => {
          if (gen === generation) driver?.send(next.text, next.opts);
        });
      }
    };
  }

  // resume: an id, { since, fallback } (see the drivers' resumeId), or null
  // for a fresh conversation.
  async function start({ assistant, cwd, resume = null }) {
    stop();
    const gen = ++generation;
    const emit = emitFor(gen);
    const impl = DRIVERS[assistant];
    if (!impl) throw new Error('Unknown assistant');
    emit({ type: 'status', state: 'starting' });
    const { bin, env } = await locate.locate(assistant);
    if (gen !== generation) return { ok: false, superseded: true };
    if (!bin) {
      emit({ type: 'notice', kind: 'missing', text: `Papyr could not find the ${assistant} program on your PATH.` });
      emit({ type: 'status', state: 'stopped' });
      return { ok: false, missing: true };
    }
    lastSession = null;
    driver = impl.create({ bin, env, cwd, resume, emit });
    try {
      await driver.start();
    } catch (err) {
      if (gen !== generation) return { ok: false, superseded: true };
      emit({ type: 'notice', kind: 'error', text: `${NAMES[assistant]} could not start: ${err.message}` });
      emit({ type: 'status', state: 'stopped' });
      stop();
      return { ok: false, error: err.message };
    }
    return { ok: true };
  }

  function stop() {
    generation++;
    queued = null;
    if (driver) {
      driver.stop();
      driver = null;
    }
  }

  return {
    start,
    stop,
    send(text, opts) {
      if (!driver) return false;
      if (driver.isBusy()) {
        queued = { text, opts };
        driver.interrupt('superseded');
      } else {
        driver.send(text, opts);
      }
      return true;
    },
    answer: (id, choice) => (driver ? driver.answer(id, choice) : false),
    interrupt: () => (driver ? driver.interrupt() : null),
    isRunning: () => driver !== null,
    sessionId: () => (driver && driver.sessionId()) || lastSession,
  };
}

module.exports = { create };
