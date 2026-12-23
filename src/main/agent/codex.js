// Codex in its headless mode: `codex app-server`, JSON-RPC over stdio, on the
// codex program the login shell finds and its default CODEX_HOME (the env is
// passed through unchanged, so the terminal's sign-in and settings apply).
// Approval policy and sandbox are never sent: the user's own config decides.
//
// Emits the chat event model (see chat.js) through `emit`.
const { spawn } = require('child_process');
const readline = require('readline');

const CLIENT = { name: 'papyr', title: 'Papyr', version: '0.1.0' };

// The agent's own approval choices, as its terminal offers them.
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

const TERMINAL_STATUS = { completed: 'done', failed: 'failed', declined: 'denied', interrupted: 'failed' };

function create({ bin, env, cwd, resume, emit }) {
  let proc = null;
  let closed = false;
  let nextId = 1;
  const calls = new Map(); // request id -> { resolve, reject }
  const pending = new Map(); // approval id -> { rpcId, method, params }
  let threadId = null;
  let turnId = null;
  let turn = 0;
  let busy = false;
  let approvalSeq = 0;
  const steps = new Map(); // item id -> step shown

  function write(msg) {
    if (!proc || closed) return;
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      write({ id, method, params });
    });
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

  function onServerRequest({ id: rpcId, method, params }) {
    const ask = approvalFor(method, params);
    if (!ask) {
      write({ id: rpcId, error: { code: -32601, message: `Papyr does not answer ${method}` } });
      return;
    }
    const id = `x${++approvalSeq}`;
    pending.set(id, { rpcId, method, params });
    emit({ type: 'approval', id, turn, toolId: params.itemId || params.callId || null, ...ask });
  }

  function approvalFor(method, p) {
    if (method === 'item/commandExecution/requestApproval') {
      return { title: 'Codex wants to run a command', tool: 'Shell', detail: p.command || '', reason: p.reason || '', choices: CHOICES };
    }
    if (method === 'item/fileChange/requestApproval') {
      const item = steps.get(p.itemId);
      return { title: 'Codex wants to edit files', tool: 'Edit', detail: item?.detail || p.grantRoot || '', reason: p.reason || '', choices: CHOICES };
    }
    if (method === 'item/permissions/requestApproval') {
      return { title: 'Codex asks for more access', tool: 'Permissions', detail: JSON.stringify(p.permissions, null, 2), reason: p.reason || '', choices: CHOICES };
    }
    if (method === 'execCommandApproval') {
      return { title: 'Codex wants to run a command', tool: 'Shell', detail: (p.command || []).join(' '), reason: p.reason || '', choices: CHOICES };
    }
    if (method === 'applyPatchApproval') {
      return { title: 'Codex wants to edit files', tool: 'Edit', detail: Object.keys(p.fileChanges || {}).join(', '), reason: p.reason || '', choices: CHOICES };
    }
    return null;
  }

  function responseFor(method, params, choice) {
    if (method === 'item/permissions/requestApproval') {
      if (choice === 'decline') return { permissions: {}, scope: 'turn' };
      const granted = {};
      if (params.permissions?.network) granted.network = params.permissions.network;
      if (params.permissions?.fileSystem) granted.fileSystem = params.permissions.fileSystem;
      return { permissions: granted, scope: choice === 'acceptForSession' ? 'session' : 'turn' };
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      const decision = choice === 'accept' ? 'approved' : choice === 'acceptForSession' ? 'approved_for_session'
        : { denied: { rejection: 'The user declined this in Papyr.' } };
      return { decision };
    }
    return { decision: choice };
  }

  function answer(id, choice) {
    const p = pending.get(id);
    if (!p || !CHOICES.some((c) => c.id === choice)) return false;
    pending.delete(id);
    write({ id: p.rpcId, result: responseFor(p.method, p.params, choice) });
    emit({ type: 'approval-resolved', id, choice });
    return true;
  }

  function declineAll(why) {
    for (const id of [...pending.keys()]) {
      const p = pending.get(id);
      pending.delete(id);
      write({ id: p.rpcId, result: responseFor(p.method, p.params, 'decline') });
      emit({ type: 'approval-resolved', id, choice: 'decline', why });
    }
  }

  function onNotification(method, p) {
    if (p.threadId && threadId && p.threadId !== threadId) return; // a subagent's own thread
    switch (method) {
      case 'turn/started':
        turnId = p.turn?.id || turnId;
        return;
      case 'item/agentMessage/delta':
        emit({ type: 'text-delta', turn, key: p.itemId, text: p.delta || '' });
        return;
      case 'item/started': {
        const s = stepOf(p.item || {});
        if (s) {
          steps.set(p.item.id, s);
          emit({ type: 'tool', turn, id: p.item.id, name: s.name, detail: s.detail, status: 'running' });
        }
        return;
      }
      case 'item/completed': {
        const item = p.item || {};
        if (item.type === 'agentMessage') {
          emit({ type: 'text', turn, key: item.id, text: item.text || '' });
          return;
        }
        const s = stepOf(item);
        if (s) {
          const status = TERMINAL_STATUS[item.status] || (item.exitCode && item.exitCode !== 0 ? 'failed' : 'done');
          emit({ type: 'tool', turn, id: item.id, name: s.name, detail: s.detail, status });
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
        busy = false;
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
    const res = await request('thread/list', {
      cwd, limit: 1, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
    }).catch(() => null);
    const newest = res?.data?.[0];
    // updatedAt is whole seconds
    if (newest && (newest.updatedAt + 1) * 1000 > r.since) return newest.id;
    return r.fallback || null;
  }

  async function start() {
    emit({ type: 'status', state: 'starting' });
    proc = spawn(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    proc.on('error', (err) => {
      if (closed) return;
      emit({ type: 'notice', kind: 'error', text: err.message });
      emit({ type: 'status', state: 'stopped' });
    });
    proc.on('exit', () => {
      for (const call of calls.values()) call.reject(new Error('Codex stopped'));
      calls.clear();
      if (!closed) emit({ type: 'status', state: 'stopped' });
    });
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
    let res = null;
    if (id) res = await request('thread/resume', { threadId: id, cwd, excludeTurns: true }).catch(() => null);
    if (!res) res = await request('thread/start', { cwd });
    threadId = res.thread.id;
    emit({ type: 'session', id: threadId });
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

  function send(text, opts = {}) {
    declineAll('superseded');
    if (text.trim() === '/compact') {
      request('thread/compact/start', { threadId }).catch((err) => emit({ type: 'notice', kind: 'error', text: err.message }));
      return turn;
    }
    turn += 1;
    busy = true;
    emit({ type: 'turn-start', turn });
    emit({ type: 'status', state: 'busy' });
    request('turn/start', { threadId, input: inputFor(text, opts.skillPath) })
      .then((r) => { if (r?.turn?.id) turnId = r.turn.id; })
      .catch((err) => {
        busy = false;
        emit({ type: 'turn-end', turn, ok: false, error: err.message });
        emit({ type: 'status', state: 'ready' });
      });
    return turn;
  }

  async function interrupt(why = 'interrupted') {
    if (!busy || !threadId || !turnId) return;
    declineAll(why);
    await request('turn/interrupt', { threadId, turnId }).catch(() => {});
  }

  function stop() {
    if (closed) return;
    declineAll('stopped');
    closed = true;
    if (proc) {
      try { proc.stdin.end(); } catch { /* already closed */ }
      const p = proc;
      setTimeout(() => { if (p.exitCode === null) p.kill(); }, 1500);
    }
  }

  return { start, send, answer, interrupt, stop, sessionId: () => threadId, isBusy: () => busy };
}

module.exports = { create, CHOICES };
