// Codex in its headless mode: `codex app-server`, JSON-RPC over stdio, on the
// codex program the login shell finds and its default CODEX_HOME (the env is
// passed through unchanged, so the terminal's sign-in and settings apply).
// Approval policy and sandbox are never sent: the user's own config decides.
//
// Emits the chat event model (see chat.js) through `emit`.
const { spawn } = require('child_process');
const readline = require('readline');

const CLIENT = { name: 'papyr', title: 'Papyr', version: '0.1.0' };

// The agent's own approval choices, as its terminal offers them. A request
// that lists availableDecisions offers only those.
const CHOICES = [
  { id: 'accept', label: 'Accept', kind: 'allow' },
  { id: 'acceptForSession', label: 'Accept for this session', kind: 'allow' },
  { id: 'decline', label: 'Decline', kind: 'deny' },
];

function stepOf(item) {
  switch (item.type) {
    case 'commandExecution':
      return { name: 'Shell', detail: item.command || '' };
    case 'fileChange':
      return { name: 'Edit', detail: (item.changes || []).map((c) => c.path).join(', ') };
    case 'mcpToolCall':
      return { name: `${item.server}.${item.tool}`, detail: '' };
    case 'webSearch':
      return { name: 'Web search', detail: item.query || '' };
    case 'dynamicToolCall':
    case 'functionCall':
      return { name: item.name || item.tool || 'Tool', detail: '' };
    default:
      return null;
  }
}

const stepStatus = (item) => TERMINAL_STATUS[item.status] || (item.exitCode && item.exitCode !== 0 ? 'failed' : 'done');

// A saved thread's turns as the turns of a 'history' event. A message sent
// into a running turn starts a new entry under the same id.
function savedTurns(turns) {
  return turns.flatMap((t) => {
    const parts = [];
    const begin = (text) => parts.push({ id: t.id, text, events: [], ok: true, interrupted: false, error: '' });
    for (const item of t.items || []) {
      if (item.type === 'userMessage') {
        begin((item.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
        continue;
      }
      const step = stepOf(item);
      if (!step && item.type !== 'agentMessage') continue;
      if (!parts.length) begin('');
      parts[parts.length - 1].events.push(step
        ? { type: 'tool', id: item.id, ...step, status: stepStatus(item) }
        : { type: 'text', key: item.id, text: item.text || '' });
    }
    if (parts.length) {
      Object.assign(parts[parts.length - 1], { ok: t.status !== 'failed', interrupted: t.status === 'interrupted', error: t.error?.message || '' });
    }
    return parts;
  });
}

// What an edit approval would change, as the agent sent it: each file with
// its diff, or the content added or deleted.
function changesText(changes) {
  return changes.map(({ path, kind, body }) => {
    const verb = { add: 'Create', delete: 'Delete', update: 'Change' }[kind] || 'Change';
    return body ? `${verb} ${path}\n${body.replace(/\n$/, '')}` : `${verb} ${path}`;
  }).join('\n\n');
}

const TERMINAL_STATUS = { completed: 'done', failed: 'failed', declined: 'denied', interrupted: 'failed' };

// Every decision Papyr can send; a request offers the first three unless it
// lists its own availableDecisions.
const ALL_CHOICES = [...CHOICES, { id: 'cancel', label: 'Decline and stop', kind: 'deny' }];
function offeredChoices(params) {
  const list = Array.isArray(params.availableDecisions) ? params.availableDecisions.filter((d) => typeof d === 'string') : null;
  if (!list || !list.length) return CHOICES;
  const offered = ALL_CHOICES.filter((c) => list.includes(c.id));
  return offered.length ? offered : CHOICES;
}

// Which of a folder's threads thread/list returns: without the kinds named it
// leaves out appServer, the ones held in this chat.
const LISTED = { sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'exec', 'appServer'] };

function create({ bin, env, cwd, resume, emit }) {
  let proc = null;
  let closed = false; // stop() was called
  let dead = false; // the process is gone, or never started
  let exited = Promise.resolve();
  let nextId = 1;
  const calls = new Map(); // request id -> { resolve, reject }
  const pending = new Map(); // approval id -> { rpcId, method, params, choices }
  let threadId = null;
  let wanted = null; // the thread asked for, kept while it cannot be resumed
  // A new thread has nothing to resume until its first turn: `codex resume`
  // on it fails, so the terminal is handed no id before then.
  let resumable = false;
  let turnId = null;
  let turn = 0;
  let busy = false;
  let stopWanted = false; // Esc pressed before the turn's id arrived
  let approvalSeq = 0;
  const items = new Map(); // item id -> the item as last reported

  function write(msg) {
    if (!proc || dead) return false;
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
    return true;
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (dead) {
        reject(new Error('Codex stopped'));
        return;
      }
      calls.set(id, { resolve, reject });
      write({ id, method, params });
    });
  }

  // Every way the process ends (a failed spawn, a broken pipe, an exit)
  // comes through here once: waiting calls fail, open requests are retired,
  // nothing more is written, and Stopped is the last status sent.
  function fail(err) {
    if (dead) return;
    dead = true;
    for (const call of calls.values()) call.reject(err || new Error('Codex stopped'));
    calls.clear();
    for (const id of [...pending.keys()]) {
      pending.delete(id);
      emit({ type: 'approval-resolved', id, choice: 'decline', why: 'stopped' });
    }
    if (closed) return;
    if (busy) {
      busy = false;
      emit({ type: 'turn-end', turn, ok: false, interrupted: false, error: 'Codex stopped.' });
    }
    if (err) emit({ type: 'notice', kind: 'error', text: err.message });
    emit({ type: 'status', state: 'stopped' });
  }

  function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const call = calls.get(msg.id);
      if (!call) return;
      calls.delete(msg.id);
      if (msg.error) call.reject(new Error(msg.error.message || 'Codex request failed'));
      else call.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method) return onServerRequest(msg);
    if (msg.method) onNotification(msg.method, msg.params || {});
  }

  function onServerRequest({ id: rpcId, method, params = {} }) {
    const ask = approvalFor(method, params);
    if (!ask) {
      write({ id: rpcId, error: { code: -32601, message: `Papyr does not answer ${method}` } });
      return;
    }
    const id = `x${++approvalSeq}`;
    const choices = offeredChoices(params);
    pending.set(id, { rpcId, method, params, choices });
    emit({ type: 'approval', id, turn, toolId: params.itemId || params.callId || null, ...ask, choices });
  }

  // The request as the agent sent it: the command, host or files, and any
  // wider access the approval would also grant.
  function approvalFor(method, p) {
    const reason = p.reason || '';
    if (method === 'item/commandExecution/requestApproval') {
      const item = items.get(p.itemId) || {};
      const net = p.networkApprovalContext;
      const command = p.command || item.command || '';
      const lines = [];
      if (net) lines.push(`Network access to ${net.host} (${net.protocol})`);
      if (command) lines.push(command);
      if (p.cwd) lines.push(`in ${p.cwd}`);
      const title = net ? 'Codex asks for network access'
        : p.kind === 'writeStdin' ? 'Codex wants to type into a running command' : 'Codex wants to run a command';
      return { title, tool: 'Shell', detail: lines.join('\n') || 'Codex did not say which command.', reason, scope: '', files: [] };
    }
    if (method === 'item/fileChange/requestApproval') {
      const item = items.get(p.itemId) || {};
      const changes = (item.changes || []).map((c) => ({
        path: c.kind && c.kind.move_path ? `${c.path} → ${c.kind.move_path}` : c.path,
        kind: c.kind && c.kind.type,
        body: c.diff,
      }));
      return {
        title: 'Codex wants to edit files',
        tool: 'Edit',
        detail: changesText(changes) || 'Codex did not say which files.',
        reason,
        scope: p.grantRoot ? `Also allows writing anywhere in ${p.grantRoot} for this session` : '',
        files: (item.changes || []).map((c) => c.path),
        changes: (item.changes || []).map((c) => ({ path: c.path, kind: c.kind && c.kind.type, to: (c.kind && c.kind.move_path) || null })),
      };
    }
    if (method === 'item/permissions/requestApproval') {
      return { title: 'Codex asks for more access', tool: 'Permissions', detail: JSON.stringify(p.permissions, null, 2), reason, scope: '', files: [] };
    }
    if (method === 'execCommandApproval') {
      const lines = [(p.command || []).join(' ')];
      if (p.cwd) lines.push(`in ${p.cwd}`);
      return { title: 'Codex wants to run a command', tool: 'Shell', detail: lines.filter(Boolean).join('\n'), reason, scope: '', files: [] };
    }
    if (method === 'applyPatchApproval') {
      const changes = Object.entries(p.fileChanges || {}).map(([path, c]) => ({
        path: c.move_path ? `${path} → ${c.move_path}` : path,
        kind: c.type,
        body: c.type === 'update' ? c.unified_diff : c.content,
      }));
      return {
        title: 'Codex wants to edit files',
        tool: 'Edit',
        detail: changesText(changes) || 'Codex did not say which files.',
        reason,
        scope: p.grantRoot ? `Also allows writing anywhere in ${p.grantRoot} for this session` : '',
        files: Object.keys(p.fileChanges || {}),
        changes: Object.entries(p.fileChanges || {}).map(([path, c]) => ({ path, kind: c.type, to: c.move_path || null })),
      };
    }
    return null;
  }

  function responseFor(method, params, choice) {
    if (method === 'item/permissions/requestApproval') {
      if (choice === 'decline' || choice === 'cancel') return { permissions: {}, scope: 'turn' };
      const granted = {};
      if (params.permissions?.network) granted.network = params.permissions.network;
      if (params.permissions?.fileSystem) granted.fileSystem = params.permissions.fileSystem;
      return { permissions: granted, scope: choice === 'acceptForSession' ? 'session' : 'turn' };
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      const decision = choice === 'accept' ? 'approved' : choice === 'acceptForSession' ? 'approved_for_session'
        : choice === 'cancel' ? 'abort' : { denied: { rejection: 'The user declined this in Papyr.' } };
      return { decision };
    }
    return { decision: choice };
  }

  function answer(id, choice) {
    const p = pending.get(id);
    if (!p || !p.choices.some((c) => c.id === choice)) return false;
    pending.delete(id);
    write({ id: p.rpcId, result: responseFor(p.method, p.params, choice) });
    emit({ type: 'approval-resolved', id, choice });
    return true;
  }

  function declineAll(why) {
    for (const id of [...pending.keys()]) {
      const p = pending.get(id);
      pending.delete(id);
      const no = p.choices.some((c) => c.id === 'decline') ? 'decline' : 'cancel';
      write({ id: p.rpcId, result: responseFor(p.method, p.params, no) });
      emit({ type: 'approval-resolved', id, choice: no, why });
    }
  }

  function sendInterrupt() {
    stopWanted = false;
    return request('turn/interrupt', { threadId, turnId }).catch(() => {});
  }

  function onNotification(method, p) {
    if (p.threadId && threadId && p.threadId !== threadId) return; // a subagent's own thread
    switch (method) {
      case 'turn/started':
        turnId = p.turn?.id || turnId;
        if (turnId) emit({ type: 'turn-id', turn, id: turnId });
        if (stopWanted && turnId) sendInterrupt();
        return;
      case 'item/agentMessage/delta':
        emit({ type: 'text-delta', turn, key: p.itemId, text: p.delta || '' });
        return;
      case 'item/started': {
        const item = p.item || {};
        items.set(item.id, item);
        const s = stepOf(item);
        if (s) emit({ type: 'tool', turn, id: item.id, name: s.name, detail: s.detail, status: 'running' });
        return;
      }
      case 'item/completed': {
        const item = p.item || {};
        items.delete(item.id);
        if (item.type === 'agentMessage') {
          emit({ type: 'text', turn, key: item.id, text: item.text || '' });
          return;
        }
        const s = stepOf(item);
        if (s) {
          emit({ type: 'tool', turn, id: item.id, name: s.name, detail: s.detail, status: stepStatus(item) });
        }
        return;
      }
      case 'serverRequest/resolved':
        // the agent withdrew a request (for example after an interrupt)
        for (const [id, req] of pending) {
          if (req.rpcId === p.requestId) {
            pending.delete(id);
            emit({ type: 'approval-resolved', id, choice: 'decline', why: 'cancelled' });
          }
        }
        return;
      case 'turn/completed': {
        if (!busy) return;
        busy = false;
        stopWanted = false;
        const t = p.turn || {};
        emit({
          type: 'turn-end',
          turn,
          ok: t.status === 'completed',
          interrupted: t.status === 'interrupted',
          error: t.error ? t.error.message : '',
        });
        emit({ type: 'status', state: 'ready' });
        turnId = null;
        items.clear();
        return;
      }
      case 'error':
        if (!p.willRetry && p.error) emit({ type: 'notice', kind: 'error', text: p.error.message });
        return;
      case 'skills/changed':
        listSkills().catch(() => {});
        return;
      default:
    }
  }

  async function listSkills() {
    const res = await request('skills/list', { cwds: [cwd] });
    const skills = (res?.data || []).flatMap((e) => e.skills || []).filter((s) => s.enabled !== false);
    emit({
      type: 'commands',
      commands: [
        { name: 'compact', description: 'Summarize the conversation to free up context', hint: '' },
        ...skills.map((s) => ({ name: s.name, description: s.shortDescription || s.description || '', hint: '', skillPath: s.path })),
      ],
    });
  }

  // resume is an id, or { since, fallback }: the folder's newest thread if it
  // changed after `since` (the terminal worked on it), else `fallback`.
  async function resumeId(r) {
    if (!r || typeof r === 'string') return r || null;
    const res = await request('thread/list', { cwd, limit: 1, ...LISTED }).catch(() => null);
    const newest = res?.data?.[0];
    // updatedAt is whole seconds, rounded down: a thread saved in the same
    // second the terminal opened is taken as older, never as its work.
    if (newest && newest.updatedAt * 1000 > r.since) return newest.id;
    return r.fallback || null;
  }

  // Every thread saved for this folder, newest first, a page at a time. An
  // empty modelProviders means all of them; left out, only the current one's.
  async function saved() {
    const list = [];
    let cursor = null;
    do {
      const page = await request('thread/list', { cwd, cursor, limit: 100, modelProviders: [], ...LISTED });
      list.push(...page.data.map((t) => ({ id: t.id, title: t.name || t.preview, at: t.updatedAt * 1000 })));
      cursor = page.nextCursor;
    } while (cursor);
    return list;
  }

  async function start() {
    emit({ type: 'status', state: 'starting' });
    exited = new Promise((resolve) => {
      proc = spawn(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
      proc.on('error', (err) => {
        // also raised by a failed kill; only a process that never started or
        // has ended counts as gone
        if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) resolve();
        fail(err);
      });
      proc.on('exit', () => {
        resolve();
        fail(closed ? null : new Error('Codex exited.'));
      });
    });
    proc.stdin.on('error', (err) => fail(err));
    readline.createInterface({ input: proc.stdout }).on('line', onLine);

    await request('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: false, requestAttestation: false } });
    write({ method: 'initialized' });
    const account = await request('account/read', {});
    if (account && !account.account && account.requiresOpenaiAuth) {
      emit({ type: 'notice', kind: 'signed-out', text: 'Codex is not signed in.' });
      emit({ type: 'status', state: 'stopped' });
      return;
    }
    const id = await resumeId(resume);
    if (closed) return;
    let res;
    if (id) {
      // kept before it is tried, so Restart and the terminal can try it again
      wanted = id;
      emit({ type: 'session', id, resumed: true });
      try {
        res = await request('thread/resume', { threadId: id, excludeTurns: true });
      } catch (err) {
        if (closed) return;
        throw new Error(`it could not continue the conversation (${err.message})`);
      }
      const turns = await request('thread/read', { threadId: id, includeTurns: true })
        .then((r) => savedTurns(r.thread.turns)).catch(() => null);
      if (dead) return;
      emit({ type: 'history', turns });
    } else {
      // No cwd: the thread takes the folder Codex was started in, and Codex
      // applies its own trust rules for that folder as in the terminal.
      res = await request('thread/start', {});
    }
    threadId = res.thread.id;
    resumable = Boolean(id);
    if (resumable) emit({ type: 'session', id: threadId });
    emit({ type: 'info', model: res.model, permissionMode: res.approvalPolicy, version: null });
    listSkills().catch(() => {});
    emit({ type: 'status', state: 'ready' });
  }

  function inputFor(text, skillPath) {
    const items = [{ type: 'text', text, text_elements: [] }];
    if (skillPath) {
      const name = text.slice(1).split(/\s/)[0];
      items.unshift({ type: 'skill', name, path: skillPath });
    }
    return items;
  }

  // /compact runs as a turn of its own: the agent streams it and ends it with
  // turn/completed like any reply.
  function send(text, opts = {}) {
    if (dead || !threadId) return false;
    declineAll('superseded');
    turn += 1;
    busy = true;
    turnId = null;
    stopWanted = false;
    emit({ type: 'turn-start', turn });
    emit({ type: 'status', state: 'busy' });
    const started = text.trim() === '/compact'
      ? request('thread/compact/start', { threadId })
      : request('turn/start', { threadId, input: inputFor(text, opts.skillPath) });
    started
      .then((r) => {
        // Codex keeps a thread only once a turn on it is accepted.
        if (!resumable && !dead) {
          resumable = true;
          emit({ type: 'session', id: threadId });
        }
        if (r?.turn?.id && !turnId) turnId = r.turn.id;
        if (stopWanted && turnId) sendInterrupt();
      })
      .catch((err) => {
        if (dead || !busy) return;
        busy = false;
        emit({ type: 'turn-end', turn, ok: false, error: err.message });
        emit({ type: 'status', state: 'ready' });
      });
    return true;
  }

  async function interrupt(why = 'interrupted') {
    if (!busy || dead) return;
    declineAll(why);
    if (!turnId) {
      stopWanted = true;
      return;
    }
    await sendInterrupt();
  }

  // Resolves only once the process has exited: stdin closes first, then a
  // process still running is sent SIGTERM and at last SIGKILL. A broken
  // stdin marks the driver dead but leaves the process running, so this
  // goes by the process's own state.
  function stop() {
    if (closed) return exited;
    declineAll('stopped');
    closed = true;
    const p = proc;
    if (p && p.exitCode === null && p.signalCode === null) {
      try { p.stdin.end(); } catch { /* already closed */ }
      const alive = () => p.exitCode === null && p.signalCode === null;
      const term = setTimeout(() => { if (alive()) p.kill('SIGTERM'); }, 1500);
      const kill = setTimeout(() => { if (alive()) p.kill('SIGKILL'); }, 3000);
      exited.then(() => { clearTimeout(term); clearTimeout(kill); });
    }
    return exited;
  }

  return { start, saved, send, answer, interrupt, stop, sessionId: () => (resumable && threadId) || wanted, isBusy: () => busy };
}

module.exports = { create, CHOICES };
