// Claude Code in its headless mode, through the Agent SDK, on the claude
// program the login shell finds. The SDK's own bundled binary is never used
// (pathToClaudeCodeExecutable), and Papyr sets or reads no API key: the
// program signs in exactly as it does in the terminal.
//
// Emits the chat event model (see chat.js) through `emit`.

const { randomUUID } = require('crypto');
const { spawn } = require('child_process');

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

// What an approval would do, as the tool was asked: the command, or the file
// with the text it writes, replaces or deletes.
function previewInput(name, input) {
  if (typeof input.command === 'string') return input.command;
  if (typeof input.file_path === 'string' || typeof input.notebook_path === 'string') {
    const file = input.file_path || input.notebook_path;
    if (Array.isArray(input.edits)) {
      return [file, ...input.edits.map((e) => editText(e))].join('\n\n');
    }
    if (typeof input.old_string === 'string') return `${file}\n${editText(input)}`;
    if (typeof input.notebook_path === 'string') return notebookText(file, input);
    const body = typeof input.content === 'string' ? input.content : '';
    return body ? `${file}\n${body}` : file;
  }
  return JSON.stringify(input, null, 2);
}

// The files a tool would write, as { path, kind, to } (the shape Codex
// approvals carry too): Write creates or replaces the whole file, the
// others change it in place.
function changesOf(name, input) {
  const file = input.file_path || input.notebook_path;
  if (typeof file !== 'string') return [];
  if (name === 'Write') return [{ path: file, kind: 'write', to: null }];
  if (['Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return [{ path: file, kind: 'update', to: null }];
  return [];
}

// A notebook edit replaces a cell's source unless it says insert or delete;
// an insert goes after the cell it names, or at the top.
function notebookText(file, input) {
  const cell = input.cell_id ? `cell ${input.cell_id}` : null;
  const type = input.cell_type ? `${input.cell_type} ` : '';
  const what = {
    insert: `Insert a new ${type}cell ${cell ? `after ${cell}` : 'at the top'}`,
    delete: `Delete ${cell || 'a cell (none named)'}`,
  }[input.edit_mode] || `Replace the source of ${cell || 'a cell (none named)'}`;
  const body = input.edit_mode !== 'delete' && typeof input.new_source === 'string' ? `\n${input.new_source}` : '';
  return `${file}\n${what}${body}`;
}

function editText(e) {
  const lines = (prefix, text) => String(text || '').split('\n').map((l) => `${prefix} ${l}`).join('\n');
  const parts = [];
  if (e.replace_all) parts.push('(every occurrence)');
  parts.push(lines('-', e.old_string));
  if (e.new_string) parts.push(lines('+', e.new_string));
  else parts.push('(deleted)');
  return parts.join('\n');
}

// What the user typed, from a saved message's text: a slash command is saved
// as tags around its name and arguments, and what the terminal printed or
// Claude Code told the model is saved as a user message too.
function typedText(text) {
  if (/^<command-(name|message)>/.test(text)) {
    const tag = (name) => (new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text) || ['', ''])[1].trim();
    return `${tag('command-name')} ${tag('command-args')}`.trim();
  }
  return /^<(local-command-|bash-|task-notification>|system-reminder>)/.test(text) ? '' : text;
}

// A saved session's messages as the turns of a 'history' event.
function savedTurns(messages) {
  const turns = [];
  const begin = (id, text, note) => {
    turns.push({ id, text, note, events: [], ok: true, interrupted: false, error: '' });
    return turns[turns.length - 1];
  };
  for (const m of messages) {
    if (m.isCompactSummary) begin(m.uuid, '', 'Earlier messages were summarized');
    if (m.is_meta) continue;
    const content = m.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content || [];
    const typed = [];
    for (const [i, block] of blocks.entries()) {
      const turn = turns[turns.length - 1] || begin(m.uuid, '');
      if (block.type === 'tool_result') {
        turn.events.push({ type: 'tool', id: block.tool_use_id, status: block.is_error ? 'failed' : 'done' });
      } else if (block.type === 'tool_use') {
        turn.events.push({ type: 'tool', id: block.id, ...describeTool(block.name, block.input), status: 'running' });
      } else if (block.type === 'text' && m.type === 'assistant') {
        turn.events.push({ type: 'text', key: `${m.uuid}:${i}`, text: block.text });
      } else if (block.type === 'text' && block.text.startsWith('[Request interrupted by user')) {
        turn.interrupted = true;
      } else if (block.type === 'text') {
        typed.push(typedText(block.text));
      }
    }
    const text = typed.filter(Boolean).join('\n');
    if (text) begin(m.uuid, text);
  }
  return turns;
}

// What Claude Code saved for a folder, read without starting it: the chat's
// own driver uses these, and so does the chat view while the terminal's
// program has the conversation.

// r is an id, or { since, fallback }: this folder's newest session
// (not a sibling worktree's) if it changed after `since` (the terminal
// worked on it), else `fallback`.
async function resumeId(r, cwd) {
  if (!r || typeof r === 'string') return r || null;
  const { listSessions } = await import('@anthropic-ai/claude-agent-sdk');
  const list = await listSessions({ dir: cwd, limit: 5, includeWorktrees: false }).catch(() => []);
  const newest = list.sort((a, b) => b.lastModified - a.lastModified)[0];
  if (newest && newest.lastModified >= r.since) return newest.sessionId;
  return r.fallback || null;
}

// Every session saved for this folder, newest first. The SDK includes the
// ones held through it (this chat's own), which Claude Code's /resume hides.
async function saved(cwd) {
  const { listSessions } = await import('@anthropic-ai/claude-agent-sdk');
  const list = await listSessions({ dir: cwd, includeWorktrees: false });
  return list.map((x) => ({ id: x.sessionId, title: x.summary, at: x.lastModified })).sort((a, b) => b.at - a.at);
}

// The turns of a 'history' event, null when unreadable.
async function history(id, cwd) {
  const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
  return getSessionMessages(id, { dir: cwd }).then(savedTurns).catch(() => null);
}

const DECLINED = {
  superseded: 'The user sent a new message instead of answering.',
  interrupted: 'The user stopped the reply instead of answering.',
  stopped: 'The chat ended before the user answered.',
};

function create({ bin, env, cwd, resume, emit }) {
  let q = null;
  let child = null;
  let closed = false;
  let sessionId = null;
  let turn = 0;
  let busy = false;
  let signedOut = false;
  let stoppedTurn = 0; // the turn the user stopped, if it has not ended yet
  let currentMsg = null; // id of the assistant message being streamed
  // Streamed text blocks of the current message not yet completed, in order.
  // The SDK sends each finished block as its own assistant message, always at
  // content index 0, so a completion takes the oldest open streamed block.
  let openBlocks = [];
  let looseSeq = 0;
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
    // A question form, not a permission: the chat has no form to show, so
    // Claude is told it went unanswered and asks in its reply instead.
    if (toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message: 'The user has not answered: Papyr cannot show question forms. Ask the question in your reply and the user will answer in the chat.',
      };
    }
    const id = `c${++approvalSeq}`;
    const suggestions = toSession(opts.suggestions);
    const tool = describeTool(toolName, toolInput);
    const choices = [{ id: 'allow', label: 'Allow', kind: 'allow' }];
    if (suggestions.length) choices.push({ id: 'always', label: alwaysLabel(suggestions), kind: 'allow' });
    choices.push({ id: 'deny', label: 'Deny', kind: 'deny' });
    const isObj = toolInput && typeof toolInput === 'object';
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
        detail: isObj ? previewInput(toolName, toolInput) : '',
        reason: opts.decisionReason || opts.description || '',
        scope: '',
        files: isObj && typeof (toolInput.file_path || toolInput.notebook_path) === 'string' ? [toolInput.file_path || toolInput.notebook_path] : [],
        changes: isObj ? changesOf(toolName, toolInput) : [],
        choices,
      });
    });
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
      p.resolve({ behavior: 'deny', message: DECLINED[why] || DECLINED.stopped });
      emit({ type: 'approval-resolved', id, choice: 'deny', why });
    }
  }

  function handle(m) {
    // A startup hook's lines name the session before any message, but Claude
    // saves none without one: an id handed on before then cannot be resumed.
    if (turn > 0 && m.session_id && m.session_id !== sessionId) {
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
      if (ev.type === 'message_start') {
        currentMsg = ev.message.id;
        openBlocks = [];
      } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
        openBlocks.push(`${currentMsg}:${ev.index}`);
      } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        emit({ type: 'text-delta', turn, key: `${currentMsg}:${ev.index}`, text: ev.delta.text });
      }
      return;
    }
    if (m.type === 'assistant') {
      if (m.error && SIGNED_OUT.has(m.error)) {
        signedOut = true;
        emit({ type: 'notice', kind: 'signed-out', text: 'Claude Code is not signed in.' });
      }
      const id = m.message?.id;
      for (const block of m.message?.content || []) {
        if (block.type === 'text') {
          const key = (id === currentMsg && openBlocks.shift()) || `${id}:whole${++looseSeq}`;
          emit({ type: 'text', turn, key, text: block.text });
        } else if (block.type === 'tool_use') {
          const t = describeTool(block.name, block.input);
          emit({ type: 'tool', turn, id: block.id, name: t.name, detail: t.detail, status: 'running' });
        }
      }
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
      // A turn the user stopped can end as an execution error with a
      // diagnostic of the interrupt itself; it is stopped, not failed.
      const interrupted = m.subtype === 'error_during_execution' && (errors.length === 0 || stoppedTurn === turn);
      stoppedTurn = 0;
      emit({
        type: 'turn-end',
        turn,
        ok: m.subtype === 'success' && !m.is_error,
        interrupted,
        error: m.is_error && !interrupted ? (errors[0] || (typeof m.result === 'string' ? m.result : '')) : '',
      });
      // Signed out, the chat stays stopped with its notice until a restart.
      emit({ type: 'status', state: signedOut ? 'stopped' : 'ready' });
      return;
    }
    if (m.type === 'auth_status' && m.error) {
      signedOut = true;
      emit({ type: 'notice', kind: 'signed-out', text: m.error });
    }
  }

  const commandsOf = (list) => (list || []).map((c) => ({
    name: c.name,
    description: c.description || '',
    hint: c.argumentHint || '',
  }));

  async function start() {
    emit({ type: 'status', state: 'starting' });
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const id = await resumeId(resume, cwd);
    if (closed) return;
    const options = {
      cwd,
      env,
      pathToClaudeCodeExecutable: bin,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      canUseTool,
      // Spawned here so stop() can wait for the process to be gone before
      // the terminal takes the session over.
      spawnClaudeCodeProcess: ({ command, args, cwd: dir, env: vars, signal }) => {
        child = spawn(command, args, { cwd: dir, env: vars, signal, stdio: ['pipe', 'pipe', 'ignore'] });
        child.on('error', () => {});
        return child;
      },
    };
    if (id) {
      // kept before the SDK reports it, so Restart and the terminal resume
      // this session even if the resume fails
      options.resume = id;
      sessionId = id;
      emit({ type: 'session', id, resumed: true });
      const turns = await history(id, cwd);
      if (closed) return;
      emit({ type: 'history', turns });
    }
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
      // Asking for it again can only fail again, so the id is let go here.
      if (/No conversation found with session ID/.test(err && err.message)) {
        sessionId = null;
        emit({ type: 'session', id: null });
        err.sessionGone = true;
      }
      throw err;
    }
    if (!signedOut) emit({ type: 'status', state: 'ready' });
  }

  function send(text) {
    if (closed || !q) return false;
    declineAll('superseded');
    turn += 1;
    busy = true;
    const uuid = randomUUID(); // Claude Code saves the message under it
    emit({ type: 'turn-start', turn, id: uuid });
    emit({ type: 'status', state: 'busy' });
    push({ type: 'user', uuid, message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: sessionId || '' });
    return true;
  }

  async function interrupt(why = 'interrupted') {
    if (!q || !busy) return;
    declineAll(why);
    stoppedTurn = turn;
    await q.interrupt().catch(() => {});
  }

  // Resolves once the claude process has exited (killed if it lingers).
  function stop() {
    if (!closed) {
      closed = true;
      declineAll('stopped');
      if (wake) wake();
      try { q?.close(); } catch { /* already gone */ }
    }
    const c = child;
    if (!c || c.pid === undefined || c.exitCode !== null || c.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
      c.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return { start, saved: () => saved(cwd), send, answer, interrupt, stop, sessionId: () => sessionId, isBusy: () => busy };
}

module.exports = { create, describeTool, alwaysLabel, files: { resumeId, saved, history } };
