// One window's chat with its assistant: Claude Code (claude.js) or Codex
// (codex.js), both speaking one event model to the renderer over the
// 'chat:event' channel:
//
//   status          { state: 'starting' | 'ready' | 'busy' | 'stopped' }
//   session         { id, resumed? }        the agent's own session or thread id,
//                     null once it is gone; resumed when the chat goes on
//                     with a saved conversation
//   history         { turns: [{ id, text, note?, events, ok, interrupted, error }] }
//                     that conversation as saved, before 'ready'; events are
//                     its text and tool events, turns null when unreadable
//   info            { model, permissionMode, version }
//   commands        { commands: [{ name, description, hint }] }
//   turn-start      { turn, id? }
//   turn-id         { turn, id }            the id the turn is saved under, as in history
//   text-delta      { turn, key, text }     streamed piece of one text block
//   text            { turn, key, text }     that block whole, replacing its pieces
//   tool            { turn, id, name?, detail?, status: running | done | failed | denied }
//   approval        { id, turn, title, tool, detail, reason, scope, files,
//                     changes: [{ path, kind, to }], choices: [{ id, label, kind }] }
//   approval-resolved { id, choice, why? }
//   turn-end        { turn, ok, interrupted, error }
//   notice          { kind: 'missing' | 'signed-out' | 'trust' | 'error', text }
//   queued-sent     {}                      the message waiting on a stopped reply went out
//   queued-dropped  {}                      it never went out (the chat stopped, or the agent refused it)
//
// Approval ids carry the driver's generation, so an answer meant for a
// stopped driver's request can never answer a later driver's request that
// happens to share its id.
//
// Only one driver runs per window, and never beside the terminal's program:
// each waits for the other to exit before it resumes the session (see ipc.js).
const locate = require('./locate');
const claude = require('./claude');
const codex = require('./codex');

const DRIVERS = { claude, codex };
const NAMES = { claude: 'Claude Code', codex: 'Codex' };

function create(send) {
  let driver = null;
  let generation = 0;
  let lastSession = null;
  let exiting = Promise.resolve();
  // A message sent while a reply runs stops that reply (declining any request
  // it is waiting on) and goes out once the agent has ended the turn. Only
  // one waits; another is refused until it has gone out.
  let queued = null;

  function emitFor(gen) {
    return (event) => {
      if (gen !== generation) return; // a stopped driver's late events
      if (event.type === 'session') lastSession = event.id;
      if (event.type === 'approval' || event.type === 'approval-resolved') event = { ...event, id: `${gen}:${event.id}` };
      send(event);
      if (event.type === 'turn-end' && queued) {
        const next = queued;
        queued = null;
        // after the driver's own 'ready' for the ended turn, so the new
        // turn's 'busy' is the last word
        setImmediate(() => {
          const ok = gen === generation && driver !== null && driver.send(next.text, next.opts) !== false;
          send({ type: ok ? 'queued-sent' : 'queued-dropped' });
        });
      }
    };
  }

  // resume: an id, { since, fallback } (see the drivers' resumeId), or null
  // for a fresh conversation. trusted: whether the user agreed to Claude
  // loading this folder's own settings (see config.trustFolder); until then
  // Claude is not started there.
  async function start({ assistant, cwd, resume = null, trusted = false }) {
    const previous = stop();
    const gen = ++generation;
    lastSession = null;
    const emit = emitFor(gen);
    const impl = DRIVERS[assistant];
    if (!impl) throw new Error('Unknown assistant');
    if (assistant === 'claude' && !trusted) {
      emit({ type: 'notice', kind: 'trust', text: cwd });
      emit({ type: 'status', state: 'stopped' });
      return { ok: false, needsTrust: true };
    }
    emit({ type: 'status', state: 'starting' });
    const [{ bin, env }] = await Promise.all([locate.locate(assistant), previous]);
    if (gen !== generation) return { ok: false, superseded: true };
    if (!bin) {
      emit({ type: 'notice', kind: 'missing', text: `Papyr could not find the ${assistant} program on your PATH.` });
      emit({ type: 'status', state: 'stopped' });
      return { ok: false, missing: true };
    }
    driver = impl.create({ bin, env, cwd, resume, emit });
    try {
      await driver.start();
    } catch (err) {
      if (gen !== generation) return { ok: false, superseded: true };
      emit({ type: 'notice', kind: 'error', text: `${NAMES[assistant]} could not start: ${err.message}` });
      emit({ type: 'status', state: 'stopped' });
      stop();
      return { ok: false, error: err.message, sessionGone: Boolean(err.sessionGone) };
    }
    return { ok: true };
  }

  // The driver declines its open requests before the generation moves on, so
  // the renderer hears each one resolved. Resolves once the process is gone.
  function stop() {
    if (queued) {
      queued = null;
      send({ type: 'queued-dropped' });
    }
    if (driver) {
      const d = driver;
      driver = null;
      exiting = Promise.resolve(d.stop()).catch(() => {});
    }
    generation++;
    return exiting;
  }

  return {
    start,
    stop,
    send(text, opts) {
      if (!driver) return false;
      if (driver.isBusy()) {
        if (queued) return false;
        queued = { text, opts };
        driver.interrupt('superseded');
        return 'queued';
      }
      return driver.send(text, opts) !== false;
    },
    answer(id, choice) {
      const [gen, own] = String(id).split(/:(.*)/s);
      if (!driver || Number(gen) !== generation) return false;
      return driver.answer(own, choice);
    },
    interrupt: () => (driver ? driver.interrupt() : null),
    // The folder's saved conversations, newest first: [{ id, title, at }], at
    // in milliseconds; null when they could not be read.
    saved: async () => (driver ? driver.saved().catch(() => null) : null),
    isRunning: () => driver !== null,
    sessionId: () => (driver && driver.sessionId()) || lastSession,
    forget() { lastSession = null; },
  };
}

// Reads an assistant's saved conversations without starting it, or null:
// Codex gives its own only through a running Codex.
const files = (assistant) => DRIVERS[assistant].files || null;

module.exports = { create, files };
