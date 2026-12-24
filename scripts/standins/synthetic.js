// Writes the stand-in fixtures (fixtures/*.jsonl) that player.js replays.
// They are synthetic: written to the stream-json and app-server protocols
// as the programs speak them, with placeholder prompts (q1, q2, ...) and
// empty request payloads where the player only matches a line's shape. A
// session recorded from a real program with record.js can replace one; the
// README says which are which.
//
//   node scripts/standins/synthetic.js
const fs = require('fs');
const path = require('path');
const W = '/tmp/papyr-fixture';
const S = 'b6c0f1e2-0000-4000-8000-000000000001';
const lines = [];
const IN = (m) => lines.push({ d: 'in', m });
const OUT = (m) => lines.push({ d: 'out', m });
const words = (t) => t.match(/\S+\s*/g);
// ---------------- claude
const base = { parent_tool_use_id: null, session_id: S };
let uuid = 0; const u = () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`;
function streamText(id, text) {
  OUT({ type: 'stream_event', event: { type: 'message_start', message: { id, role: 'assistant', content: [] } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, ...base, uuid: u() });
  for (const w of words(text)) OUT({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, ...base, uuid: u() });
}
const result = (sub = 'success', extra = {}) => OUT({ type: 'result', subtype: sub, is_error: sub !== 'success', duration_ms: 900, num_turns: 1, result: '', ...base, uuid: u(), ...extra });
function claude() {
  IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
  OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [{ name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>' }, { name: 'context', description: 'Show current context usage', argumentHint: '' }, { name: 'review', description: 'Review a pull request', argumentHint: '' }], output_style: 'default' } } });
  IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
  OUT({ type: 'system', subtype: 'init', cwd: W, tools: ['Read', 'Write', 'Bash'], model: 'claude-model', permissionMode: 'default', slash_commands: ['compact', 'context', 'review'], claude_code_version: '2.1.354', ...base, uuid: u() });
  OUT({ type: 'assistant', message: { id: 'msg_01', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: `${W}/paper.md` } }] }, ...base, uuid: u() });
  OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: '# Masked autoencoders' }] }, ...base, uuid: u() });
  const a1 = 'The loss is the mean squared error over the masked patches only:\n\n$$\\mathcal{L} = \\frac{1}{|M|}\\sum_{i \\in M} \\lVert x_i - \\hat{x}_i \\rVert^2$$\n\nHere $M$ is the set of masked patches. Visible patches add nothing to the loss, so the encoder must **infer** what is hidden.';
  // a thinking block first: the text streams at index 1, and the SDK sends
  // each finished block as its own assistant message at index 0
  OUT({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_02', role: 'assistant', content: [] } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'The file defines the loss.' } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, ...base, uuid: u() });
  OUT({ type: 'assistant', message: { id: 'msg_02', role: 'assistant', content: [{ type: 'thinking', thinking: 'The file defines the loss.', signature: 'sig' }] }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, ...base, uuid: u() });
  for (const w of words(a1)) OUT({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: w } }, ...base, uuid: u() });
  OUT({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 }, ...base, uuid: u() });
  OUT({ type: 'assistant', message: { id: 'msg_02', role: 'assistant', content: [{ type: 'text', text: a1 }] }, ...base, uuid: u() });
  result();
  // turn 2: write, allowed
  IN({ type: 'user', message: { role: 'user', content: 'q2' }, parent_tool_use_id: null, session_id: S });
  OUT({ type: 'assistant', message: { id: 'msg_03', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_02', name: 'Write', input: { file_path: `${W}/summary.md`, content: 'MAE masks 75% of patches.\n' } }] }, ...base, uuid: u() });
  OUT({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: `${W}/summary.md`, content: 'MAE masks 75% of patches.\n' }, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], tool_use_id: 'toolu_02' } });
  IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } });
  OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_02', content: 'File created successfully' }] }, ...base, uuid: u() });
  const a2 = 'Created `summary.md` with that line.';
  streamText('msg_04', a2);
  OUT({ type: 'assistant', message: { id: 'msg_04', role: 'assistant', content: [{ type: 'text', text: a2 }] }, ...base, uuid: u() });
  result();
  // turn 3: write, denied
  IN({ type: 'user', message: { role: 'user', content: 'q3' }, parent_tool_use_id: null, session_id: S });
  OUT({ type: 'assistant', message: { id: 'msg_05', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_03', name: 'Write', input: { file_path: `${W}/extra.md`, content: 'extra\n' } }] }, ...base, uuid: u() });
  OUT({ type: 'control_request', request_id: 'p2', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: `${W}/extra.md`, content: 'extra\n' }, permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], tool_use_id: 'toolu_03' } });
  IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p2', response: { behavior: 'deny' } } });
  OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_03', content: 'The user declined this in Papyr.', is_error: true }] }, ...base, uuid: u() });
  const a3 = 'Understood, I did not create `extra.md`.';
  streamText('msg_06', a3);
  OUT({ type: 'assistant', message: { id: 'msg_06', role: 'assistant', content: [{ type: 'text', text: a3 }] }, ...base, uuid: u() });
  result();
  // turn 4: long answer, interrupted
  IN({ type: 'user', message: { role: 'user', content: 'q4' }, parent_tool_use_id: null, session_id: S });
  streamText('msg_07', 'Images and text carry information very differently. '.repeat(60));
  IN({ request_id: 'i2', type: 'control_request', request: { subtype: 'interrupt' } });
  OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i2', response: {} } });
  result('error_during_execution', { errors: [] });
  // turn 5: a headless slash command
  IN({ type: 'user', message: { role: 'user', content: 'q5' }, parent_tool_use_id: null, session_id: S });
  streamText('msg_08', 'Conversation compacted.');
  OUT({ type: 'assistant', message: { id: 'msg_08', role: 'assistant', content: [{ type: 'text', text: 'Conversation compacted.' }] }, ...base, uuid: u() });
  result();
}
// ---------------- codex
let n = 0;
function codex() {
  const T = '0199a213-0000-7000-8000-000000000001';
  IN({ id: 1, method: 'initialize', params: {} });
  OUT({ id: 1, result: { userAgent: 'codex/0.179.0' } });
  IN({ method: 'initialized' });
  IN({ id: 2, method: 'account/read', params: {} });
  OUT({ id: 2, result: { account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' }, requiresOpenaiAuth: true } });
  IN({ id: 3, method: 'thread/start', params: {} });
  OUT({ id: 3, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
  IN({ id: 4, method: 'skills/list', params: {} });
  OUT({ id: 4, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
  const turn = (id, tid) => { IN({ id, method: 'turn/start', params: {} }); OUT({ id, result: { turn: { id: tid, status: 'inProgress', items: [] } } }); OUT({ method: 'turn/started', params: { threadId: T, turn: { id: tid, status: 'inProgress', items: [] } } }); };
  const msg = (tid, iid, text) => {
    OUT({ method: 'item/started', params: { threadId: T, turnId: tid, item: { type: 'agentMessage', id: iid, text: '' } } });
    for (const w of words(text)) OUT({ method: 'item/agentMessage/delta', params: { threadId: T, turnId: tid, itemId: iid, delta: w } });
    OUT({ method: 'item/completed', params: { threadId: T, turnId: tid, item: { type: 'agentMessage', id: iid, text } } });
  };
  const done = (tid, status = 'completed') => OUT({ method: 'turn/completed', params: { threadId: T, turn: { id: tid, status, items: [], error: null } } });
  turn(5, 't1');
  const cmd = { type: 'commandExecution', id: 'c1', command: "/bin/zsh -lc 'cat paper.md'", cwd: W, status: 'inProgress' };
  OUT({ method: 'item/started', params: { threadId: T, turnId: 't1', item: cmd } });
  OUT({ method: 'item/completed', params: { threadId: T, turnId: 't1', item: { ...cmd, status: 'completed', exitCode: 0 } } });
  const bad = { type: 'commandExecution', id: 'c2', command: "/bin/zsh -lc 'cat missing.md'", cwd: W, status: 'inProgress' };
  OUT({ method: 'item/started', params: { threadId: T, turnId: 't1', item: bad } });
  OUT({ method: 'item/completed', params: { threadId: T, turnId: 't1', item: { ...bad, status: 'failed', exitCode: 1 } } });
  msg('t1', 'm1', 'The loss is the mean squared error on masked patches:\n\n$$L = \\frac{1}{|M|}\\sum_{i\\in M} (x_i - \\hat{x}_i)^2$$\n\nOnly hidden patches count, so the model has to reconstruct them.');
  done('t1');
  for (const [id, tid, file, choice, status] of [[6, 't2', 'summary.md', 'accept', 'completed'], [7, 't3', 'extra.md', 'decline', 'declined']]) {
    turn(id, tid);
    const fc = { type: 'fileChange', id: `f${id}`, changes: [{ path: `${W}/${file}`, kind: { type: 'add' }, diff: `${file} line\n` }], status: 'inProgress' };
    OUT({ method: 'item/started', params: { threadId: T, turnId: tid, item: fc } });
    OUT({ id: id * 10, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: tid, itemId: `f${id}`, reason: null } });
    IN({ id: id * 10, result: { decision: choice } });
    OUT({ method: 'serverRequest/resolved', params: { threadId: T, requestId: id * 10 } });
    OUT({ method: 'item/completed', params: { threadId: T, turnId: tid, item: { ...fc, status } } });
    msg(tid, `m${id}`, choice === 'accept' ? `Added \`${file}\`.` : `Okay, I did not create \`${file}\`.`);
    done(tid);
  }
  turn(8, 't4');
  OUT({ method: 'item/started', params: { threadId: T, turnId: 't4', item: { type: 'agentMessage', id: 'm8', text: '' } } });
  for (const w of words('Images and text carry information very differently. '.repeat(60))) OUT({ method: 'item/agentMessage/delta', params: { threadId: T, turnId: 't4', itemId: 'm8', delta: w } });
  IN({ id: 9, method: 'turn/interrupt', params: {} });
  OUT({ id: 9, result: {} });
  done('t4', 'interrupted');
}
const MAKERS = {
  claude,
  codex,
  // Claude Code with a startup hook: its lines carry the session id before
  // any message, while the session is not saved yet
  'claude-announced': () => {
    claude();
    const hook = { type: 'system', hook_id: 'h1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', session_id: S };
    lines.splice(2, 0,
      { d: 'out', m: { ...hook, subtype: 'hook_started', uuid: u() } },
      { d: 'out', m: { ...hook, subtype: 'hook_response', output: '', stdout: '', stderr: '', exit_code: 0, outcome: 'success', uuid: u() } });
  },
  // Claude Code asked to resume a session it never saved
  'claude-unsaved': () => {
    IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
    result('error_during_execution', { num_turns: 0, errors: [`No conversation found with session ID: ${S}`] });
    lines.push({ d: 'exit', code: 1 });
  },
  'claude-signed-out': () => {
  IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
  OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [] } } });
  IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
  OUT({ type: 'system', subtype: 'init', cwd: W, tools: [], model: 'claude-model', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.354', ...base, uuid: u() });
  OUT({ type: 'assistant', message: { id: 'msg_x', role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] }, error: 'authentication_failed', ...base, uuid: u() });
  result('success', { is_error: true, result: 'Not logged in · Please run /login' });
  },
  'claude-supersede': () => {
  // a message sent while a request waits: the request is declined, the reply
  // stopped, and the new message answered
  IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
  OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [] } } });
  IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
  OUT({ type: 'system', subtype: 'init', cwd: W, tools: ['Write'], model: 'claude-model', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.354', ...base, uuid: u() });
  OUT({ type: 'assistant', message: { id: 'msg_s1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Write', input: { file_path: `${W}/a.md`, content: 'a\n' } }] }, ...base, uuid: u() });
  OUT({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: `${W}/a.md`, content: 'a\n' }, permission_suggestions: [], tool_use_id: 'toolu_s1' } });
  IN({ request_id: 'i2', type: 'control_request', request: { subtype: 'interrupt' } });
  IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'deny' } } });
  OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i2', response: {} } });
  OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'The user sent a new message instead of answering.', is_error: true }] }, ...base, uuid: u() });
  result('error_during_execution', { errors: [] });
  IN({ type: 'user', message: { role: 'user', content: 'q2' }, parent_tool_use_id: null, session_id: S });
  streamText('msg_s2', 'Sure, here is the short version.');
  OUT({ type: 'assistant', message: { id: 'msg_s2', role: 'assistant', content: [{ type: 'text', text: 'Sure, here is the short version.' }] }, ...base, uuid: u() });
  result();
  },
  // a request after a streamed preamble taller than the chat log
  'claude-preamble': () => {
    IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
    OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [] } } });
    IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
    OUT({ type: 'system', subtype: 'init', cwd: W, tools: ['Write'], model: 'claude-model', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.354', ...base, uuid: u() });
    const pre = Array.from({ length: 16 }, (_, i) => `${i + 1}. The encoder sees only visible patches.`).join('\n');
    streamText('msg_p1', pre);
    OUT({ type: 'assistant', message: { id: 'msg_p1', role: 'assistant', content: [{ type: 'text', text: pre }] }, ...base, uuid: u() });
    const input = { file_path: `${W}/notes.md`, content: 'notes\n' };
    OUT({ type: 'assistant', message: { id: 'msg_p2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_p1', name: 'Write', input }] }, ...base, uuid: u() });
    OUT({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Write', input, permission_suggestions: [], tool_use_id: 'toolu_p1' } });
    IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'allow' } } });
    OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_p1', content: 'File created successfully' }] }, ...base, uuid: u() });
    streamText('msg_p3', 'Wrote notes.md.');
    OUT({ type: 'assistant', message: { id: 'msg_p3', role: 'assistant', content: [{ type: 'text', text: 'Wrote notes.md.' }] }, ...base, uuid: u() });
    result();
  },
  'codex-signed-out': () => {
  IN({ id: 1, method: 'initialize', params: {} });
  OUT({ id: 1, result: { userAgent: 'codex/0.179.0' } });
  IN({ method: 'initialized' });
  IN({ id: 2, method: 'account/read', params: {} });
  OUT({ id: 2, result: { account: null, requiresOpenaiAuth: true } });
  },
  // Claude asks with its question form; Papyr answers that it went
  // unanswered and Claude asks in its reply
  'claude-question': () => {
    IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
    OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [] } } });
    IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
    OUT({ type: 'system', subtype: 'init', cwd: W, tools: ['AskUserQuestion'], model: 'claude-model', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.354', ...base, uuid: u() });
    const ask = { questions: [{ question: 'Which section?', header: 'Section', options: [{ label: 'Method', description: '' }, { label: 'Results', description: '' }], multiSelect: false }] };
    OUT({ type: 'assistant', message: { id: 'msg_q1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_q1', name: 'AskUserQuestion', input: ask }] }, ...base, uuid: u() });
    OUT({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ask, permission_suggestions: [], tool_use_id: 'toolu_q1' } });
    IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'deny' } } });
    OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q1', content: 'The user has not answered.', is_error: true }] }, ...base, uuid: u() });
    streamText('msg_q2', 'Which section should I summarize, the method or the results?');
    OUT({ type: 'assistant', message: { id: 'msg_q2', role: 'assistant', content: [{ type: 'text', text: 'Which section should I summarize, the method or the results?' }] }, ...base, uuid: u() });
    result();
  },
  // the chat picks up a thread the terminal had: thread/list finds nothing
  // newer, so the thread the terminal was handed is resumed
  'codex-resumed': () => {
    const T = '0199a213-0000-7000-8000-000000000001';
    codexOpen();
    IN({ id: 3, method: 'thread/list', params: {} });
    OUT({ id: 3, result: { data: [], nextCursor: null } });
    IN({ id: 4, method: 'thread/resume', params: {} });
    OUT({ id: 4, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 5, method: 'thread/read', params: {} });
    OUT({ id: 5, result: { thread: { id: T, cwd: W, turns: ['t1', 't2', 't3'].map((id) => savedTurn(id, `asked in ${id}`, [])) } } });
    IN({ id: 6, method: 'skills/list', params: {} });
    OUT({ id: 6, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
    IN({ id: 7, method: 'turn/start', params: {} });
    OUT({ id: 7, result: { turn: { id: 't9', status: 'inProgress', items: [] } } });
    OUT({ method: 'turn/started', params: { threadId: T, turn: { id: 't9', status: 'inProgress', items: [] } } });
    const text = 'Picking up where the terminal left off.';
    OUT({ method: 'item/started', params: { threadId: T, turnId: 't9', item: { type: 'agentMessage', id: 'm9', text: '' } } });
    for (const w of words(text)) OUT({ method: 'item/agentMessage/delta', params: { threadId: T, turnId: 't9', itemId: 'm9', delta: w } });
    OUT({ method: 'item/completed', params: { threadId: T, turnId: 't9', item: { type: 'agentMessage', id: 'm9', text } } });
    OUT({ method: 'turn/completed', params: { threadId: T, turn: { id: 't9', status: 'completed', items: [], error: null } } });
  },
  // a conversation picked in the terminal: thread/list finds it changed, and
  // thread/read returns its earlier turns
  'codex-picked': () => codexPicked(earlierTurns()),
  // the same one after a question in the chat and another in the terminal
  'codex-picked-again': () => codexPicked([...earlierTurns(),
    savedTurn('t30', 'Asked in the chat', [{ type: 'agentMessage', id: 'm30', text: 'Answered in the chat.' }]),
    savedTurn('t31', 'Asked in the terminal', [{ type: 'agentMessage', id: 'm31', text: 'Answered in the terminal.' }])]),
  // a new chat, then the folder's saved threads in two pages: one held in the
  // chat (appServer) and one started in the terminal (cli)
  'codex-saved': () => {
    codexOpen();
    IN({ id: 3, method: 'thread/start', params: {} });
    OUT({ id: 3, result: { thread: { id: '0199a213-0000-7000-8000-000000000005', cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 4, method: 'skills/list', params: {} });
    OUT({ id: 4, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
    codexLists();
  },
  // the same after taking over the thread the terminal said it had open
  'codex-resumed-saved': () => {
    const T = '0199a213-0000-7000-8000-000000000001';
    codexOpen();
    IN({ id: 3, method: 'thread/resume', params: {} });
    OUT({ id: 3, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 4, method: 'thread/read', params: {} });
    OUT({ id: 4, result: { thread: { id: T, cwd: W, turns: [] } } });
    codexLists();
  },
  'codex-rejected': () => {
    // a first message Codex refuses: the thread is never saved
    const T = '0199a213-0000-7000-8000-000000000004';
    codexOpen();
    IN({ id: 3, method: 'thread/start', params: {} });
    OUT({ id: 3, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 4, method: 'skills/list', params: {} });
    OUT({ id: 4, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
    IN({ id: 5, method: 'turn/start', params: {} });
    OUT({ id: 5, error: { code: -32600, message: 'turn rejected' } });
  },
  // the turn's id comes late, so a stop asked for before it must wait for it
  'codex-late-turn': () => {
    const T = '0199a213-0000-7000-8000-000000000002';
    codexOpen();
    IN({ id: 3, method: 'thread/start', params: {} });
    OUT({ id: 3, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 4, method: 'skills/list', params: {} });
    OUT({ id: 4, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
    IN({ id: 5, method: 'turn/start', params: {} });
    for (let i = 0; i < 40; i++) OUT({ method: 'thread/tokenUsage/updated', params: { threadId: T } });
    OUT({ id: 5, result: { turn: { id: 't10', status: 'inProgress', items: [] } } });
    OUT({ method: 'turn/started', params: { threadId: T, turn: { id: 't10', status: 'inProgress', items: [] } } });
    OUT({ method: 'item/started', params: { threadId: T, turnId: 't10', item: { type: 'agentMessage', id: 'm10', text: '' } } });
    for (const w of words('This reply should have been stopped before it began. '.repeat(40))) OUT({ method: 'item/agentMessage/delta', params: { threadId: T, turnId: 't10', itemId: 'm10', delta: w } });
    IN({ id: 6, method: 'turn/interrupt', params: {} });
    OUT({ id: 6, result: {} });
    OUT({ method: 'turn/completed', params: { threadId: T, turn: { id: 't10', status: 'interrupted', items: [], error: null } } });
  },
  // a notebook edit inserting a cell: the request names the cell and where
  // the new one goes
  'claude-notebook': () => {
    IN({ request_id: 'i1', type: 'control_request', request: { subtype: 'initialize' } });
    OUT({ type: 'control_response', response: { subtype: 'success', request_id: 'i1', response: { commands: [] } } });
    IN({ type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' });
    OUT({ type: 'system', subtype: 'init', cwd: W, tools: ['NotebookEdit'], model: 'claude-model', permissionMode: 'default', slash_commands: [], claude_code_version: '2.1.354', ...base, uuid: u() });
    const input = { notebook_path: `${W}/analysis.ipynb`, cell_id: 'c2', cell_type: 'code', edit_mode: 'insert', new_source: 'print(mask_ratio)' };
    OUT({ type: 'assistant', message: { id: 'msg_n1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_n1', name: 'NotebookEdit', input }] }, ...base, uuid: u() });
    OUT({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'NotebookEdit', input, permission_suggestions: [], tool_use_id: 'toolu_n1' } });
    IN({ type: 'control_response', response: { subtype: 'success', request_id: 'p1', response: { behavior: 'deny' } } });
    OUT({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_n1', content: 'The user declined this in Papyr.', is_error: true }] }, ...base, uuid: u() });
    streamText('msg_n2', 'I left the notebook as it was.');
    OUT({ type: 'assistant', message: { id: 'msg_n2', role: 'assistant', content: [{ type: 'text', text: 'I left the notebook as it was.' }] }, ...base, uuid: u() });
    result();
  },
  // an edit that also moves the file: the request shows where it goes
  'codex-move': () => {
    const T = '0199a213-0000-7000-8000-000000000003';
    codexOpen();
    IN({ id: 3, method: 'thread/start', params: {} });
    OUT({ id: 3, result: { thread: { id: T, cwd: W }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
    IN({ id: 4, method: 'skills/list', params: {} });
    OUT({ id: 4, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
    IN({ id: 5, method: 'turn/start', params: {} });
    OUT({ id: 5, result: { turn: { id: 't11', status: 'inProgress', items: [] } } });
    OUT({ method: 'turn/started', params: { threadId: T, turn: { id: 't11', status: 'inProgress', items: [] } } });
    const fc = { type: 'fileChange', id: 'f11', changes: [{ path: `${W}/notes.md`, kind: { type: 'update', move_path: `${W}/archive/notes.md` }, diff: '@@ -1 +1 @@\n-draft\n+final\n' }], status: 'inProgress' };
    OUT({ method: 'item/started', params: { threadId: T, turnId: 't11', item: fc } });
    OUT({ id: 110, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 't11', itemId: 'f11', reason: null } });
    IN({ id: 110, result: { decision: 'decline' } });
    OUT({ method: 'serverRequest/resolved', params: { threadId: T, requestId: 110 } });
    OUT({ method: 'item/completed', params: { threadId: T, turnId: 't11', item: { ...fc, status: 'declined' } } });
    OUT({ method: 'item/started', params: { threadId: T, turnId: 't11', item: { type: 'agentMessage', id: 'm11', text: '' } } });
    OUT({ method: 'item/completed', params: { threadId: T, turnId: 't11', item: { type: 'agentMessage', id: 'm11', text: 'I left notes.md where it is.' } } });
    OUT({ method: 'turn/completed', params: { threadId: T, turn: { id: 't11', status: 'completed', items: [], error: null } } });
  },
  // the thread cannot be resumed
  'codex-resume-fails': () => {
    codexOpen();
    IN({ id: 3, method: 'thread/list', params: {} });
    OUT({ id: 3, result: { data: [], nextCursor: null } });
    IN({ id: 4, method: 'thread/resume', params: {} });
    OUT({ id: 4, error: { code: -32600, message: 'no rollout found for this thread' } });
  },
};

function savedTurn(id, question, items) {
  return { id, status: 'completed', error: null, items: [{ type: 'userMessage', id: `u-${id}`, content: [{ type: 'text', text: question, text_elements: [] }] }, ...items] };
}

function earlierTurns() {
  return Array.from({ length: 10 }, (_, i) => savedTurn(`t2${i}`, `Earlier question ${i + 1}`, [
    ...(i === 1 ? [{ type: 'commandExecution', id: 'c21', command: "/bin/zsh -lc 'cat paper.md'", cwd: W, status: 'completed', exitCode: 0 }] : []),
    { type: 'agentMessage', id: `m2${i}`, text: `Earlier reply ${i + 1}. The loss is the mean squared error over the masked patches only. Visible patches add nothing to it, so the encoder must infer what is hidden from what it can see.\n\nMasking most of the image is what makes the task hard enough to teach it something: with few patches hidden, copying from the neighbours would do.` },
  ]));
}

function codexPicked(turns) {
  const T = '0199a213-0000-7000-8000-0000000000bb';
  codexOpen();
  IN({ id: 3, method: 'thread/list', params: {} });
  // updated in 2100: always after the terminal opened
  OUT({ id: 3, result: { data: [{ id: T, cwd: W, updatedAt: 4102444800, turns: [] }], nextCursor: null } });
  IN({ id: 4, method: 'thread/resume', params: {} });
  OUT({ id: 4, result: { thread: { id: T, cwd: W, turns: [] }, model: 'codex-model', approvalPolicy: 'on-request', cwd: W } });
  IN({ id: 5, method: 'thread/read', params: {} });
  OUT({ id: 5, result: { thread: { id: T, cwd: W, turns } } });
  IN({ id: 6, method: 'skills/list', params: {} });
  OUT({ id: 6, result: { data: [{ cwd: W, skills: [], errors: [] }] } });
  IN({ id: 7, method: 'turn/start', params: {} });
  OUT({ id: 7, result: { turn: { id: 't30', status: 'inProgress', items: [] } } });
  OUT({ method: 'turn/started', params: { threadId: T, turn: { id: 't30', status: 'inProgress', items: [] } } });
  OUT({ method: 'item/completed', params: { threadId: T, turnId: 't30', item: { type: 'agentMessage', id: 'm30', text: 'Answered in the chat.' } } });
  OUT({ method: 'turn/completed', params: { threadId: T, turn: { id: 't30', status: 'completed', items: [], error: null } } });
}

// the folder's threads, on two pages
function codexLists() {
  const thread = (id, source, preview, updatedAt) => ({ id, source, preview, name: null, cwd: W, modelProvider: 'openai', ephemeral: false, updatedAt, turns: [] });
  IN({ id: 5, method: 'thread/list', params: {} });
  OUT({ id: 5, result: { data: [thread('0199a213-0000-7000-8000-0000000000bb', 'appServer', 'Earlier question 1', 1766500000)], nextCursor: 'page-2' } });
  IN({ id: 6, method: 'thread/list', params: {} });
  OUT({ id: 6, result: { data: [thread('0199a213-0000-7000-8000-0000000000cc', 'cli', 'Asked in the terminal', 1766400000)], nextCursor: null } });
}

function codexOpen() {
  IN({ id: 1, method: 'initialize', params: {} });
  OUT({ id: 1, result: { userAgent: 'codex/0.179.0' } });
  IN({ method: 'initialized' });
  IN({ id: 2, method: 'account/read', params: {} });
  OUT({ id: 2, result: { account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' }, requiresOpenaiAuth: true } });
}

for (const [name, make] of Object.entries(MAKERS)) {
  lines.length = 0;
  uuid = 0;
  make();
  fs.writeFileSync(path.join(__dirname, 'fixtures', `${name}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}
