// Claude Code in its headless mode, through the Agent SDK, on the claude
// program the login shell finds. The SDK's own bundled binary is never used
// (pathToClaudeCodeExecutable), and Papyr sets or reads no API key: the
// program signs in exactly as it does in the terminal.
//
// Emits the chat event model (see chat.js) through `emit`.

const SIGNED_OUT = new Set(['authentication_failed', 'oauth_org_not_allowed']);

// Claude's own permission suggestions can name a settings file as their
// destination; Papyr keeps every "don't ask again" to this chat so no
// settings file is written on its behalf.
const toSession = (suggestions) => (suggestions || []).map((s) => ({ ...s, destination: 'session' }));

function ruleText(s) {
  if (s.type === 'addRules' && Array.isArray(s.rules)) {
    return s.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');
  }
  if (s.type === 'setMode' && s.mode === 'acceptEdits') return 'edits';
  if (s.type === 'addDirectories' && Array.isArray(s.directories)) return s.directories.join(', ');
  return null;
}

function alwaysLabel(suggestions) {
  const parts = suggestions.map(ruleText).filter(Boolean);
  if (parts.length === 0) return 'Allow for this chat';
  if (parts.length === 1 && parts[0] === 'edits') return 'Allow edits for this chat';
  return `Allow ${parts.join(', ')} for this chat`;
}

// A short line naming what a tool step does, from its input.
function describeTool(name, input = {}) {
  const pick = (...keys) => keys.map((k) => input[k]).find((v) => typeof v === 'string' && v);
  const detail = pick('command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'skill');
  return { name, detail: detail ? String(detail).split('\n')[0].slice(0, 300) : '' };
}

function create({ bin, env, cwd, resume, emit }) {
  let q = null;
  let closed = false;
  let sessionId = null;
  let turn = 0;
  let busy = false;
  let currentMsg = null; // id of the assistant message being streamed
  const pending = new Map(); // approval id -> { resolve, suggestions, input, toolId }
  const declined = new Set(); // tool use ids the user said no to
  const inbox = []; // user messages waiting for the SDK to pull them
  let wake = null;
  let approvalSeq = 0;

  async function* input() {
    while (!closed) {
      if (inbox.length) {
        yield inbox.shift();
        continue;
      }
      await new Promise((r) => { wake = r; });
      wake = null;
    }
  }

  function push(message) {
    inbox.push(message);
    if (wake) wake();
  }

  async function canUseTool(toolName, toolInput, opts) {
    const id = `c${++approvalSeq}`;
    const suggestions = toSession(opts.suggestions);
    const tool = describeTool(toolName, toolInput);
    const choices = [{ id: 'allow', label: 'Allow', kind: 'allow' }];
    if (suggestions.length) choices.push({ id: 'always', label: alwaysLabel(suggestions), kind: 'allow' });
    choices.push({ id: 'deny', label: 'Deny', kind: 'deny' });
    return new Promise((resolve) => {
      pending.set(id, { resolve, suggestions, input: toolInput, toolId: opts.toolUseID });
      const finish = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        emit({ type: 'approval-resolved', id, choice: 'deny', why: 'cancelled' });
        resolve({ behavior: 'deny', message: 'The request was cancelled.' });
      };
      opts.signal?.addEventListener('abort', finish, { once: true });
      emit({
        type: 'approval',
        id,
        turn,
        toolId: opts.toolUseID || null,
        title: opts.title || `Claude wants to use ${opts.displayName || toolName}`,
        tool: tool.name,
        detail: toolInput && typeof toolInput === 'object' ? previewInput(toolName, toolInput) : '',
        reason: opts.decisionReason || opts.description || '',
        choices,
      });
    });
  }

  function previewInput(name, input) {
    if (typeof input.command === 'string') return input.command;
    if (typeof input.file_path === 'string') {
      const body = typeof input.content === 'string' ? input.content
        : typeof input.new_string === 'string' ? input.new_string : '';
      return body ? `${input.file_path}\n${body}` : input.file_path;
    }
    return JSON.stringify(input, null, 2);
  }

  function answer(id, choice) {
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    if (choice === 'allow') p.resolve({ behavior: 'allow', updatedInput: p.input });
    else if (choice === 'always') p.resolve({ behavior: 'allow', updatedInput: p.input, updatedPermissions: p.suggestions });
    else {
      if (p.toolId) declined.add(p.toolId);
      p.resolve({ behavior: 'deny', message: 'The user declined this in Papyr.' });
    }
    emit({ type: 'approval-resolved', id, choice });
    return true;
  }

  function declineAll(why) {
    for (const id of [...pending.keys()]) {
      const p = pending.get(id);
      pending.delete(id);
      if (p.toolId) declined.add(p.toolId);
      p.resolve({ behavior: 'deny', message: 'The user sent a new message instead of answering.' });
      emit({ type: 'approval-resolved', id, choice: 'deny', why });
    }
  }

  function handle(m) {
    if (m.session_id && m.session_id !== sessionId) {
      sessionId = m.session_id;
      emit({ type: 'session', id: sessionId });
    }
    if (m.parent_tool_use_id) return; // a subagent's own steps stay inside its tool line
    if (m.type === 'system' && m.subtype === 'init') {
      emit({ type: 'info', model: m.model, permissionMode: m.permissionMode, version: m.claude_code_version });
      return;
    }
    if (m.type === 'system' && m.subtype === 'commands_changed') {
      emit({ type: 'commands', commands: commandsOf(m.commands) });
      return;
    }
    if (m.type === 'stream_event') {
      const ev = m.event;
      if (ev.type === 'message_start') currentMsg = ev.message.id;
      else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        emit({ type: 'text-delta', turn, key: `${currentMsg}:${ev.index}`, text: ev.delta.text });
      }
      return;
    }
    if (m.type === 'assistant') {
      if (m.error && SIGNED_OUT.has(m.error)) {
        emit({ type: 'notice', kind: 'signed-out', text: 'Claude Code is not signed in.' });
      }
      const content = m.message?.content || [];
      content.forEach((block, i) => {
        if (block.type === 'text') emit({ type: 'text', turn, key: `${m.message.id}:${i}`, text: block.text });
        else if (block.type === 'tool_use') {
          const t = describeTool(block.name, block.input);
          emit({ type: 'tool', turn, id: block.id, name: t.name, detail: t.detail, status: 'running' });
        }
      });
      return;
    }
    if (m.type === 'user') {
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      for (const block of content) {
        if (block.type === 'tool_result') {
          const status = declined.has(block.tool_use_id) ? 'denied' : block.is_error ? 'failed' : 'done';
          emit({ type: 'tool', turn, id: block.tool_use_id, status });
        }
      }
      return;
    }
    if (m.type === 'result') {
      busy = false;
      const errors = Array.isArray(m.errors) ? m.errors : [];
      emit({
        type: 'turn-end',
        turn,
        ok: m.subtype === 'success' && !m.is_error,
        interrupted: m.subtype === 'error_during_execution' && errors.length === 0,
        error: m.is_error ? (errors[0] || (typeof m.result === 'string' ? m.result : '')) : '',
      });
      emit({ type: 'status', state: 'ready' });
      return;
    }
    if (m.type === 'auth_status' && m.error) {
      emit({ type: 'notice', kind: 'signed-out', text: m.error });
    }
  }

  const commandsOf = (list) => (list || []).map((c) => ({
    name: c.name,
    description: c.description || '',
    hint: c.argumentHint || '',
  }));

  // resume is an id, or { since, fallback }: the folder's newest session if
  // it changed after `since` (the terminal worked on it), else `fallback`.
  async function resumeId(r) {
    if (!r || typeof r === 'string') return r || null;
    const { listSessions } = await import('@anthropic-ai/claude-agent-sdk');
    const list = await listSessions({ dir: cwd, limit: 5 }).catch(() => []);
    const newest = list.sort((a, b) => b.lastModified - a.lastModified)[0];
    if (newest && newest.lastModified >= r.since) return newest.sessionId;
    return r.fallback || null;
  }

  async function start() {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    emit({ type: 'status', state: 'starting' });
    const options = {
      cwd,
      env,
      pathToClaudeCodeExecutable: bin,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      canUseTool,
      stderr: () => {},
    };
    const id = await resumeId(resume);
    if (id) options.resume = id;
    q = query({ prompt: input(), options });
    (async () => {
      try {
        for await (const m of q) handle(m);
        if (!closed) emit({ type: 'status', state: 'stopped' });
      } catch (err) {
        if (!closed) {
          emit({ type: 'notice', kind: 'error', text: String(err && err.message ? err.message : err) });
          emit({ type: 'status', state: 'stopped' });
        }
      }
    })();
    try {
      const init = await q.initializationResult();
      emit({ type: 'commands', commands: commandsOf(init.commands) });
    } catch (err) {
      if (closed) return;
      throw err;
    }
    emit({ type: 'status', state: 'ready' });
  }

  function send(text) {
    declineAll('superseded');
    turn += 1;
    busy = true;
    emit({ type: 'turn-start', turn });
    emit({ type: 'status', state: 'busy' });
    push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: sessionId || '' });
    return turn;
  }

  async function interrupt(why = 'interrupted') {
    if (!q || !busy) return;
    declineAll(why);
    await q.interrupt().catch(() => {});
  }

  function stop() {
    if (closed) return;
    closed = true;
    declineAll('stopped');
    if (wake) wake();
    try { q?.close(); } catch { /* already gone */ }
  }

  return { start, send, answer, interrupt, stop, sessionId: () => sessionId, isBusy: () => busy };
}

module.exports = { create, describeTool, alwaysLabel };
