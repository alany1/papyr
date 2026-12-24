// The assistant pane's chat view: the same agent the terminal view runs,
// driven headless in the main process (src/main/agent) and drawn here as a
// conversation. TermPane owns the header and the Chat | Terminal switch and
// calls start and reset; everything inside #chat is drawn by this file.
const ChatPane = (() => {
  let assistant = 'claude';
  let settings = { toolActivity: 'one-line-per-reply', answerFont: 'sans' };
  let hooks = { onStatus() {}, openTerminal() {}, openPage: null, viewOp: () => 0 };
  let state = 'stopped';
  let commands = [];
  let chips = []; // quotes waiting above the composer: { text, source, paper, page }
  let replies = new Map(); // turn -> reply view
  let lastTurn = 0;
  let menuIndex = 0;
  let menuItems = [];
  let folderName = 'this folder';

  const NAMES = { claude: 'Claude', codex: 'Codex' };

  // Commands that need the agent's own interface; picking or sending one
  // without arguments opens the terminal on this conversation with the
  // command typed in. With arguments, a command the agent also runs headless
  // (such as /model with a name) goes to the chat.
  const TERMINAL_COMMANDS = {
    claude: [
      ['login', 'Sign in'],
      ['logout', 'Sign out'],
      ['config', 'Open settings'],
      ['permissions', 'Review tool permissions'],
      ['model', 'Choose the model'],
      ['status', 'Account and session status'],
      ['rewind', 'Go back to an earlier point'],
      ['copy', 'Copy the last reply'],
      ['diff', 'Show uncommitted changes'],
      ['mcp', 'Manage MCP servers'],
      ['theme', 'Terminal colors'],
    ],
    codex: [
      ['permissions', 'Review what Codex may do'],
      ['model', 'Choose the model'],
      ['config', 'Show the configuration'],
      ['status', 'Account and session status'],
      ['diff', 'Show the working tree diff'],
      ['logout', 'Sign out'],
      ['theme', 'Terminal colors'],
    ],
  };
  // Papyr's own: lists the folder's saved conversations in the chat.
  const RESUME = { name: 'resume', description: 'Pick an earlier conversation', where: 'chat' };
  const terminalOnly = (name) => (TERMINAL_COMMANDS[assistant] || []).some(([n]) => n === name);

  const $ = (id) => document.getElementById(id);
  const logEl = () => $('chat-log');
  const input = () => $('chat-input');

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function nearBottom() {
    const log = logEl();
    return log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  }

  // Keep the newest words in view, unless the reader scrolled up to read;
  // `stuck` remembers which, so a resized pane keeps its place too.
  let stuck = true;
  let last = { top: 0, room: 0 }; // the log's place, and how far it can scroll
  const placeNow = () => ({ top: logEl().scrollTop, room: logEl().scrollHeight - logEl().clientHeight });
  function toBottom() {
    logEl().scrollTop = logEl().scrollHeight;
    last = placeNow();
    stuck = true;
  }
  function keepScrolled(fn) {
    fn();
    if (stuck) toBottom();
  }
  // Any scroll up lets go, however small: a reply redraws many times a
  // second, so a slow scroll never gets far between two redraws. A log with
  // less to scroll than before also moves up, but not by the reader's hand,
  // and a wheel that hits the bottom can settle 1 px short of it.
  function onScroll() {
    const now = placeNow();
    if (now.top < last.top && now.room >= last.room && now.room - now.top > 1) stuck = false;
    else if (now.top !== last.top) stuck = stuck || nearBottom();
    last = now;
  }

  // ---- status ------------------------------------------------------------

  function setState(next) {
    state = next;
    const busy = next === 'busy';
    $('chat-send').hidden = busy;
    $('chat-stop').hidden = !busy;
    $('chat').classList.toggle('busy', busy);
    hooks.onStatus(next);
    if (next !== 'starting' && onStarted) {
      onStarted();
      onStarted = null;
    }
  }

  // The answer to a start can come before the events it sent; this resolves
  // once they are in, so the saved messages are drawn and the state is known.
  let onStarted = null;
  const started = () => new Promise((resolve) => {
    if (state === 'starting') onStarted = resolve;
    else resolve();
  });

  // The folder a trust notice named, sent back with the yes so it can only
  // trust that folder.
  let trustFolder = null;
  function showNotice(kind, text) {
    const notice = $('chat-notice');
    trustFolder = kind === 'trust' ? text : null;
    notice.hidden = false;
    notice.dataset.kind = kind;
    const name = NAMES[assistant] || assistant;
    const words = {
      missing: `${name} is not installed, or Papyr cannot find it on your PATH. Install it, then open the terminal to check.`,
      'signed-out': `${name} is not signed in. Open the terminal to sign in, then come back to the chat.`,
      trust: `${name} can run startup hooks and MCP servers set up in this folder before it asks you anything. Start it here only if you trust this folder:`,
    };
    $('chat-notice-text').textContent = words[kind] || text;
    if (kind === 'trust') $('chat-notice-text').append(el('span', 'chat-notice-path', text));
    $('chat-notice-trust').hidden = kind !== 'trust';
    $('chat-notice-terminal').hidden = kind === 'error' && state !== 'stopped';
  }

  function clearNotice() {
    $('chat-notice').hidden = true;
  }

  // ---- replies -----------------------------------------------------------

  // A quote's page, as a link back to that page of the paper when there is
  // one to open.
  function pageLink(q, cls, text) {
    if (!q.paper || !Number.isInteger(q.page) || !hooks.openPage) return el('span', cls, text);
    const a = el('button', `${cls} page-link`, text);
    a.title = `Open p.${q.page} of ${q.paper.base || 'the paper'}`;
    a.addEventListener('click', async () => {
      if (await hooks.openPage(q.paper, q.page)) return;
      a.disabled = true;
      a.title = `${q.paper.base || 'This paper'} is no longer in the library`;
    });
    return a;
  }

  function userMessage(text, quotes) {
    const msg = el('div', 'msg user');
    for (const q of quotes) {
      const quote = el('blockquote', 'msg-quote');
      quote.append(el('span', 'quote-text', `“${q.text}”`), pageLink(q, 'quote-source', q.source));
      msg.append(quote);
    }
    if (text) msg.append(el('div', 'msg-text', text));
    keepScrolled(() => logEl().append(msg));
    return msg;
  }

  function reply(turn) {
    let r = replies.get(turn);
    if (r) return r;
    const node = el('div', 'msg agent');
    node.dataset.turn = String(turn);
    const steps = el('details', 'steps');
    steps.hidden = true;
    steps.open = settings.toolActivity === 'every-step';
    const summary = el('summary', 'steps-summary');
    summary.append(Icons.el('chevRight', 'chev'), el('span', 'sum'));
    const list = el('ol', 'steps-list');
    steps.append(summary, list);
    const body = el('div', 'md');
    const foot = el('div', 'msg-foot');
    foot.hidden = true;
    node.append(steps, body, foot);
    r = { node, steps, summary: summary.lastChild, list, body, foot, blocks: new Map(), tools: new Map(), pending: false, done: false };
    replies.set(turn, r);
    keepScrolled(() => logEl().append(node));
    return r;
  }

  // Markdown is re-rendered whole from the text so far, at most once a frame.
  function renderText(r) {
    if (r.pending) return;
    r.pending = true;
    requestAnimationFrame(() => {
      r.pending = false;
      const text = [...r.blocks.values()].filter(Boolean).join('\n\n');
      keepScrolled(() => {
        r.body.innerHTML = Markdown.renderReply(text);
        for (const a of r.body.querySelectorAll('a[href]')) a.target = '_blank';
      });
    });
  }

  // Each tool step counts under one kind for the reply's summary line.
  const KINDS = {
    Read: 'read', NotebookRead: 'read',
    Grep: 'search', Glob: 'search', LS: 'search',
    Bash: 'command', Shell: 'command',
    Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
    WebFetch: 'web', WebSearch: 'web', 'Web search': 'web',
  };
  const KIND_WORDS = [
    ['read', 'Read', 'file', 'files'],
    ['search', 'Searched', 'time', 'times'],
    ['command', 'Ran', 'command', 'commands'],
    ['edit', 'Edited', 'file', 'files'],
    ['web', 'Looked up', 'page', 'pages'],
    ['other', 'Used', 'tool', 'tools'],
  ];
  const ICONS = { read: 'file', search: 'search', command: 'terminal', edit: 'pencil', web: 'search', other: 'chevRight' };
  const kindOf = (t) => KINDS[t.name] || 'other';

  function stepLine(t) {
    const li = el('li', `step ${t.status}`);
    li.dataset.id = t.id;
    li.append(Icons.el(t.status === 'denied' ? 'close' : ICONS[kindOf(t)]));
    const text = el('span', 'step-text', t.detail ? `${t.name} ${t.detail}` : t.name || 'Tool');
    text.title = text.textContent;
    li.append(text);
    const flag = { denied: 'declined', failed: 'failed', running: '', unfinished: 'unfinished' }[t.status];
    if (flag) li.append(el('span', 'step-flag', flag));
    return li;
  }

  function summaryText(r) {
    const tools = [...r.tools.values()];
    const running = tools.filter((t) => t.status === 'running').pop();
    if (running && !r.done) return running.detail ? `${running.name} ${running.detail}` : `${running.name}…`;
    // Only finished steps count as done; failed, declined and unfinished
    // ones are named as such on the same line.
    const count = {};
    const other = { failed: 0, denied: 0, running: 0, unfinished: 0 };
    for (const t of tools) {
      if (t.status === 'done') count[kindOf(t)] = (count[kindOf(t)] || 0) + 1;
      else if (t.status in other) other[t.status] += 1;
    }
    const parts = [];
    const add = (words) => parts.push(parts.length ? words.charAt(0).toLowerCase() + words.slice(1) : words);
    for (const [kind, verb, one, many] of KIND_WORDS) {
      const n = count[kind];
      if (n) add(`${verb} ${n} ${n === 1 ? one : many}`);
    }
    if (other.failed) add(`Failed ${other.failed}`);
    if (other.denied) add(`Declined ${other.denied}`);
    if (other.running + other.unfinished) add(`Unfinished ${other.running + other.unfinished}`);
    if (r.started && r.ended) parts.push(`${Math.max(1, Math.round((r.ended - r.started) / 1000))} s`);
    return parts.join(' · ');
  }

  function onTool(ev) {
    const r = reply(ev.turn);
    if (!r.started) r.started = Date.now();
    const prev = r.tools.get(ev.id) || {};
    const t = { ...prev, ...ev, name: ev.name || prev.name, detail: ev.detail || prev.detail };
    r.tools.set(ev.id, t);
    r.steps.hidden = false;
    const old = r.list.querySelector(`[data-id="${CSS.escape(ev.id)}"]`);
    const line = stepLine(t);
    if (old) old.replaceWith(line);
    else r.list.append(line);
    r.summary.textContent = summaryText(r);
    r.steps.classList.toggle('running', [...r.tools.values()].some((x) => x.status === 'running'));
  }

  // ---- approvals ---------------------------------------------------------

  const approvals = new Map(); // id -> card

  function onApproval(ev) {
    const r = reply(ev.turn || lastTurn);
    const card = el('div', 'approval');
    card.dataset.id = ev.id;
    card.append(el('div', 'approval-title', ev.title));
    if (ev.reason) card.append(el('div', 'approval-reason', ev.reason));
    if (ev.detail) card.append(el('pre', 'approval-detail', ev.detail));
    if (ev.scope) card.append(el('div', 'approval-scope', ev.scope));
    const row = el('div', 'approval-choices');
    for (const c of ev.choices) {
      const b = el('button', `text-btn ${c.kind === 'allow' && c === ev.choices[0] ? 'accent' : ''}`, c.label);
      b.dataset.choice = c.id;
      b.addEventListener('click', () => {
        for (const x of row.querySelectorAll('button')) x.disabled = true;
        window.papyr.chat.answer(ev.id, c.id);
      });
      row.append(b);
    }
    card.append(row);
    card.choices = ev.choices;
    approvals.set(ev.id, card);
    card.reply = r;
    // Focus stays where it is: a key meant for the composer must never
    // answer the request. A waiting request sits at the end of its reply so
    // its choices stay in view under a long preamble.
    keepScrolled(() => r.node.insertBefore(card, r.foot));
  }

  // Requests of a driver that is gone can no longer be answered.
  function retireApprovals() {
    for (const id of [...approvals.keys()]) onApprovalResolved({ id, choice: null, why: 'stopped' });
  }

  function onApprovalResolved(ev) {
    const card = approvals.get(ev.id);
    if (!card) return;
    approvals.delete(ev.id);
    const choice = (card.choices || []).find((c) => c.id === ev.choice);
    const allowed = choice && choice.kind === 'allow';
    const why = {
      superseded: 'Declined: you sent a new message',
      interrupted: 'Declined: the reply was stopped',
      cancelled: 'Withdrawn',
      stopped: 'Declined: the chat ended',
    }[ev.why];
    card.classList.add('resolved', allowed ? 'allowed' : 'denied');
    card.querySelector('.approval-choices').replaceWith(el('div', 'approval-outcome', why || (choice ? choice.label : 'Declined')));
    // The reply's text is one rendered block, and what the agent writes after
    // the answer joins it, so an answered request moves above that block.
    const r = card.reply;
    if (r && card.parentNode === r.node) keepScrolled(() => r.node.insertBefore(card, r.body));
  }

  // ---- saved conversation --------------------------------------------------

  let shown = null; // the conversation in the log, by the agent's own id
  const drawn = new Set(); // ids of its turns that are in the log
  let cameFrom = ''; // what the line above a conversation new to the log says

  function onSession(ev) {
    if (ev.resumed && ev.id !== shown) {
      replies = new Map();
      drawn.clear();
      logEl().replaceChildren(el('div', 'chat-divider', cameFrom));
    }
    shown = ev.id;
  }

  // The turn a look at the terminal's conversation drew last. The terminal may
  // still have been answering it, so the next reading draws it again.
  let tail = null; // { id, nodes }

  // Draws the saved turns the log does not have yet, above the line that
  // marks where the chat goes on; a look, which goes on with nothing, has none.
  function onHistory(turns, { looking = false } = {}) {
    const log = logEl();
    const line = looking ? null : log.lastElementChild;
    const redraw = tail;
    tail = null;
    if (turns && redraw) {
      drawn.delete(redraw.id);
      for (const n of redraw.nodes) n.remove();
    }
    if (!turns) {
      log.insertBefore(el('div', 'chat-divider', 'Earlier messages could not be loaded'), line);
      return;
    }
    const last = turns.map((t) => drawn.has(t.id)).lastIndexOf(true);
    // No turn in common: after a summary they are all new, otherwise the log
    // cannot be matched and the saved conversation replaces it.
    if (last < 0 && turns.length && !turns[0].note) log.replaceChildren();
    for (const t of turns.slice(last + 1)) {
      const before = log.childElementCount;
      drawSaved(t);
      if (looking) tail = { id: t.id, nodes: [...log.children].slice(before) };
    }
    if (line) log.append(line);
    toBottom();
  }

  let savedSeq = 0;
  function drawSaved(t) {
    drawn.add(t.id);
    if (t.note) logEl().append(el('div', 'chat-divider', t.note));
    if (t.text) userMessage(t.text, []);
    if (!t.events.length && !t.interrupted && !t.error) return;
    const turn = `saved-${++savedSeq}`;
    const r = reply(turn);
    for (const ev of t.events) onEvent({ ...ev, turn });
    r.started = 0; // how long it took is not known
    onEvent({ type: 'turn-end', turn, ok: t.ok, interrupted: t.interrupted, error: t.error });
  }

  // While the terminal's program has the conversation, the chat only shows
  // it. The first message sent here ends that program and goes on with it.
  let held = false;
  let lookSeq = 0; // a start, or a later look, outdates a look still reading
  const LATER = 'Messages from the terminal show here once you send one';
  async function look() {
    const seq = ++lookSeq;
    const op = hooks.viewOp();
    const outdated = () => seq !== lookSeq || op !== hooks.viewOp();
    const running = await window.papyr.term.running();
    if (outdated()) return;
    if (!running) {
      await start({ resume: 'latest' });
      return;
    }
    held = true;
    clearNotice();
    detachReplies();
    setState('ready');
    showTerminalTurns(outdated).catch(console.error);
  }

  async function showTerminalTurns(outdated) {
    const saved = await window.papyr.chat.peek();
    if (outdated()) return;
    const log = logEl();
    if (!saved) {
      if (!log.querySelector('.later')) log.append(el('div', 'chat-divider later', LATER));
      toBottom();
      return;
    }
    if (!saved.id || !saved.turns) return;
    if (saved.id !== shown) {
      replies = new Map();
      drawn.clear();
      log.replaceChildren();
      shown = saved.id;
    }
    onHistory(saved.turns, { looking: true });
  }

  // ---- events ------------------------------------------------------------

  function onEvent(ev) {
    switch (ev.type) {
      case 'status':
        setState(ev.state);
        if (ev.state === 'ready' || ev.state === 'busy') clearNotice();
        break;
      case 'commands':
        commands = ev.commands || [];
        break;
      case 'session':
        onSession(ev);
        break;
      case 'history':
        onHistory(ev.turns);
        break;
      case 'turn-id':
        drawn.add(ev.id);
        break;
      case 'turn-start':
        lastTurn = ev.turn;
        if (ev.id) drawn.add(ev.id);
        reply(ev.turn).node.classList.add('streaming');
        break;
      case 'text-delta': {
        const r = reply(ev.turn);
        r.blocks.set(ev.key, (r.blocks.get(ev.key) || '') + ev.text);
        renderText(r);
        break;
      }
      case 'text': {
        const r = reply(ev.turn);
        r.blocks.set(ev.key, ev.text);
        renderText(r);
        break;
      }
      case 'tool':
        onTool(ev);
        break;
      case 'approval':
        onApproval(ev);
        break;
      case 'approval-resolved':
        onApprovalResolved(ev);
        break;
      case 'turn-end': {
        const r = replies.get(ev.turn);
        if (!r) break;
        r.done = true;
        r.ended = Date.now();
        r.node.classList.remove('streaming');
        for (const t of r.tools.values()) if (t.status === 'running') onToolEnd(r, t);
        if (r.tools.size) r.summary.textContent = summaryText(r);
        r.steps.classList.remove('running');
        if (ev.interrupted) {
          r.foot.hidden = false;
          r.foot.textContent = `Stopped. ${NAMES[assistant] || assistant} kept everything up to here.`;
        } else if (!ev.ok && ev.error) {
          r.foot.hidden = false;
          r.foot.classList.add('error');
          r.foot.textContent = ev.error;
        }
        if (!r.blocks.size && !r.tools.size && r.foot.hidden) r.node.remove();
        break;
      }
      case 'notice':
        showNotice(ev.kind, ev.text);
        break;
      case 'queued-sent':
        if (waiting) waiting.bubble.classList.remove('queued');
        waiting = null;
        break;
      case 'queued-dropped':
        restoreWaiting();
        break;
      default:
    }
  }

  // ---- composer ----------------------------------------------------------

  function autosize() {
    const box = input();
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight, 160)}px`;
  }

  function renderChips() {
    const wrap = $('chat-chips');
    wrap.replaceChildren();
    chips.forEach((c, i) => {
      const chip = el('div', 'chip');
      chip.title = `${c.text} (${c.source})`;
      chip.append(Icons.el('quote'), el('span', 'chip-text', `“${c.text}”`),
        pageLink(c, 'chip-source', Number.isInteger(c.page) ? `p.${c.page}` : c.source));
      const x = el('button', 'chip-remove');
      x.append(Icons.el('close'));
      x.title = 'Remove this quote';
      x.setAttribute('aria-label', 'Remove this quote');
      x.addEventListener('click', () => {
        chips.splice(i, 1);
        renderChips();
        input().focus();
      });
      chip.append(x);
      wrap.append(chip);
    });
    wrap.hidden = chips.length === 0;
  }

  // Enter, the Send button and the slash menu all come here. The message is
  // drawn before it goes, so it sits above its reply, and leaves the
  // composer only once the agent took it; a refused one is taken off the log
  // and stays in the composer with its quotes.
  let sending = false;
  // A message sent while a reply runs waits for that reply to stop; if it
  // never goes out, see restoreWaiting.
  let waiting = null;
  // Its words and quotes go back together: into an empty composer, or, when
  // a newer draft is there, they stay in the log marked as not sent.
  function restoreWaiting() {
    if (!waiting) return;
    const { bubble, text, quotes } = waiting;
    waiting = null;
    if (input().value.trim() || chips.length) {
      bubble.classList.remove('queued');
      bubble.classList.add('unsent');
      bubble.append(el('div', 'msg-unsent', 'Not sent'));
      return;
    }
    bubble.remove();
    chips = quotes.slice();
    renderChips();
    input().value = text;
    autosize();
  }

  async function send() {
    const text = input().value.trim();
    if (!text && chips.length === 0) return;
    if (sending || state === 'stopped' || state === 'starting') return;
    const slash = /^\/(\S+)(\s+\S[\s\S]*)?$/.exec(text);
    if (slash && slash[1] === RESUME.name) {
      input().value = '';
      autosize();
      openSaved();
      return;
    }
    const command = slash ? commands.find((c) => c.name === slash[1]) : null;
    if (slash && terminalOnly(slash[1]) && (!slash[2] || !command)) {
      input().value = '';
      autosize();
      closeMenu();
      hooks.openTerminal(text);
      return;
    }
    // The message stays in the box, which takes no typing meanwhile, until
    // the conversation is the chat's; then what is there is sent.
    if (held) {
      sending = true;
      input().readOnly = true;
      let taken = null;
      try {
        taken = await start({ resume: 'latest' });
        if (taken?.ok) await started();
      } finally {
        sending = false;
        input().readOnly = false;
      }
      if (taken?.ok) await send();
      return;
    }
    // A command stays first, so the agent still reads it as one. Only a skill
    // takes a passage as its words; another command's hint (a model, a
    // session name, compaction instructions) is no place for a quote, which
    // stays a chip for the next message.
    const takesQuotes = !slash || Boolean(command && command.skillPath);
    const quotes = takesQuotes ? chips.slice() : [];
    const quoted = quotes.map((c) => `"${c.text}" (${c.source})`).join('\n');
    const message = slash ? [text, quoted].filter(Boolean).join('\n\n') : [quoted, text].filter(Boolean).join('\n\n');
    closeMenu();
    if (nearBottom()) stuck = true;
    const bubble = userMessage(text, quotes);
    sending = true;
    let res = null;
    try {
      res = await window.papyr.chat.send(message, command && command.skillPath ? { skillPath: command.skillPath } : {});
    } finally {
      sending = false;
    }
    if (!res || !res.ok) {
      bubble.remove();
      return;
    }
    if (res.queued) {
      bubble.classList.add('queued');
      waiting = { bubble, text, quotes };
    }
    chips = chips.filter((c) => !quotes.includes(c));
    renderChips();
    if (input().value.trim() === text) {
      input().value = '';
      autosize();
    }
  }

  // ---- slash menu --------------------------------------------------------

  function menuEntries(query) {
    const q = query.toLowerCase();
    const match = (name) => name.toLowerCase().startsWith(q);
    // A command both lists hold shows twice: in the chat with its arguments,
    // and in the terminal on its own.
    const here = [...commands.filter((c) => c.name !== RESUME.name), RESUME].filter((c) => match(c.name)).map((c) => ({ ...c, where: 'chat' }));
    const there = (TERMINAL_COMMANDS[assistant] || [])
      .filter(([name]) => match(name))
      .map(([name, description]) => ({ name, description, where: 'terminal' }));
    return [...here, ...there];
  }

  function updateMenu() {
    const value = input().value;
    const m = /^\/(\S*)$/.exec(value);
    if (!m) return closeMenu();
    menuItems = menuEntries(m[1]);
    if (!menuItems.length) return closeMenu();
    drawMenu();
  }

  // The earlier conversations, in the same menu. It opens once they are read,
  // unless something else (typing, a new chat) closed the menu meanwhile.
  let menuSeq = 0;
  async function openSaved() {
    closeMenu();
    input().focus();
    const seq = menuSeq;
    let list = await window.papyr.chat.saved();
    // Codex lists its conversations only while it runs in the chat
    if (!list && held && seq === menuSeq && (await start({ resume: 'latest' })).ok) list = await window.papyr.chat.saved();
    if (seq !== menuSeq) return;
    menuItems = (list || []).map((c) => ({ ...c, where: 'saved' }));
    drawMenu();
    if (!menuItems.length) {
      $('slash-menu').replaceChildren(el('div', 'slash-group', list ? 'No earlier conversations in this folder' : 'Earlier conversations could not be loaded'));
    }
  }

  function savedWhen(at) {
    const then = new Date(at);
    const now = new Date();
    if (then.toDateString() === now.toDateString()) return then.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return then.toLocaleDateString([], { month: 'short', day: 'numeric', ...(then.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  }

  const GROUPS = { chat: 'Commands', terminal: 'Opens the terminal', saved: 'Earlier conversations' };
  function drawMenu() {
    menuIndex = Math.max(0, Math.min(menuIndex, menuItems.length - 1));
    const menu = $('slash-menu');
    menu.replaceChildren();
    let group = null;
    menuItems.forEach((c, i) => {
      if (c.where !== group) {
        group = c.where;
        menu.append(el('div', 'slash-group', GROUPS[group]));
      }
      const item = el('div', 'slash-item');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === menuIndex));
      if (c.where === 'saved') {
        item.append(el('span', 'slash-title', c.title || 'Untitled'), el('span', 'slash-term', c.id === shown ? 'Current' : savedWhen(c.at)));
      } else item.append(el('span', 'slash-name', `/${c.name}`), el('span', 'slash-desc', c.description || ''));
      if (c.where === 'terminal') item.append(el('span', 'slash-term', '↗'));
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(i);
      });
      menu.append(item);
    });
    // never taller than the log above the composer, so it stays in the pane
    const room = $('chat-compose').getBoundingClientRect().top - $('chat').getBoundingClientRect().top;
    menu.style.maxHeight = `${Math.max(96, Math.min(320, room))}px`;
    menu.hidden = false;
    menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  function closeMenu() {
    menuSeq += 1;
    $('slash-menu').hidden = true;
    menuItems = [];
    menuIndex = 0;
  }

  function pick(i) {
    const c = menuItems[i];
    if (!c) return;
    closeMenu();
    if (c.where === 'saved') {
      if (c.id !== shown) start({ resume: 'picked', session: c.id }).catch(console.error);
      return;
    }
    if (c.where === 'terminal' || c.name === RESUME.name) {
      input().value = `/${c.name}`;
      send();
      return;
    }
    input().value = `/${c.name} `;
    autosize();
    input().focus();
  }

  function onKey(e) {
    const menuOpen = !$('slash-menu').hidden;
    if (menuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      menuIndex = (menuIndex + (e.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length;
      drawMenu();
      return;
    }
    if (menuOpen && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
      e.preventDefault();
      pick(menuIndex);
      return;
    }
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && ['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      const log = logEl();
      const page = log.clientHeight * 0.9;
      log.scrollTop = { PageUp: log.scrollTop - page, PageDown: log.scrollTop + page, Home: 0, End: log.scrollHeight }[e.key];
      return;
    }
    if (e.key === 'Escape') {
      if (menuOpen) {
        e.preventDefault();
        closeMenu();
      } else if (state === 'busy') {
        e.preventDefault();
        window.papyr.chat.interrupt();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  }

  // ---- lifecycle ---------------------------------------------------------

  // Everything bound to one conversation: the log, quotes waiting to be
  // sent, the draft and the slash menu.
  function reset() {
    waiting = null;
    retireApprovals();
    replies = new Map();
    approvals.clear();
    lastTurn = 0;
    shown = null;
    drawn.clear();
    tail = null;
    commands = [];
    logEl().replaceChildren();
    chips = [];
    renderChips();
    input().value = '';
    autosize();
    closeMenu();
    clearNotice();
  }

  // A new driver numbers its turns from one again: earlier replies stay on
  // screen but take no more events, and whatever they were still doing ends.
  function detachReplies() {
    retireApprovals();
    for (const r of replies.values()) {
      r.node.classList.remove('streaming');
      r.steps.classList.remove('running');
      for (const t of r.tools.values()) if (t.status === 'running') onToolEnd(r, t);
    }
    replies = new Map();
    lastTurn = 0;
  }

  function onToolEnd(r, t) {
    t.status = 'unfinished';
    r.list.querySelector(`[data-id="${CSS.escape(t.id)}"]`)?.replaceWith(stepLine(t));
  }

  // resume: null for a fresh conversation (the log is cleared), 'latest' to
  // take over the terminal's, 'last' to restart the same session,
  // 'picked' to go on with the saved conversation `session`.
  const DIVIDERS = { latest: 'Continued from the terminal', last: 'Restarted', picked: 'Resumed' };
  async function start({ resume = null, session = null } = {}) {
    held = false;
    lookSeq += 1;
    logEl().querySelector('.later')?.remove();
    if (resume !== 'last') cameFrom = DIVIDERS[resume];
    if (!resume) {
      reset();
      logEl().append(el('div', 'chat-divider', `New chat in ${folderName}`));
    } else {
      clearNotice();
      detachReplies();
      // A start cut short left its line; one is enough.
      const last = logEl().lastElementChild;
      if (last && !(last.matches('.chat-divider') && last.textContent === DIVIDERS[resume])) logEl().append(el('div', 'chat-divider', DIVIDERS[resume]));
    }
    setState('starting');
    return window.papyr.chat.start({ resume, session });
  }

  // where: { paper, page } when the quote came from a page of a paper.
  function addQuote(text, source, where = {}) {
    chips.push({ text, source, paper: where.paper || null, page: Number.isInteger(where.page) ? where.page : null });
    renderChips();
  }

  let kind = 'library';
  function setFolder(folder) {
    folderName = String(folder).split(/[\\/]/).filter(Boolean).pop() || folder;
  }

  function setAssistant(a) {
    assistant = a;
    input().placeholder = kind === 'workspace' ? `Ask ${NAMES[a] || a}` : 'Ask about this paper';
  }

  function init(cfg) {
    hooks = { ...hooks, ...cfg.hooks };
    if (cfg.agentView) settings = { ...settings, ...cfg.agentView };
    if (cfg.kind) kind = cfg.kind;
    setAssistant(cfg.assistant || 'claude');
    const chat = $('chat');
    chat.classList.toggle('font-serif', settings.answerFont === 'serif');
    chat.classList.toggle('every-step', settings.toolActivity === 'every-step');
    renderChips();
    window.papyr.chat.onEvent(onEvent);
    logEl().addEventListener('scroll', onScroll);
    new ResizeObserver(() => {
      if (stuck) toBottom();
    }).observe(logEl());
    input().addEventListener('input', () => {
      autosize();
      updateMenu();
    });
    input().addEventListener('keydown', onKey);
    // Not when focus came straight back, as when Send opened the list.
    input().addEventListener('blur', () => setTimeout(() => {
      if (document.activeElement !== input()) closeMenu();
    }, 100));
    $('chat-send').addEventListener('click', send);
    $('chat-stop').addEventListener('click', () => window.papyr.chat.interrupt());
    $('chat-notice-terminal').addEventListener('click', () => hooks.openTerminal(null));
    $('chat-notice-trust').addEventListener('click', async () => {
      const op = hooks.viewOp();
      const r = await window.papyr.chat.trust(trustFolder);
      if (!r || !r.ok) return; // the window has moved to another folder, which starts on its own
      if (hooks.viewOp() !== op) return; // a view chosen since then stays in control; the trust is kept
      // the same start the prompt held: the draft, quotes and log stay
      clearNotice();
      setState('starting');
      await window.papyr.chat.start({ resume: 'trusted' });
      input().focus();
    });
    chat.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state === 'busy' && e.target !== input()) {
        e.preventDefault();
        window.papyr.chat.interrupt();
      }
    });
  }

  return {
    init,
    start,
    look,
    reset,
    addQuote,
    setAssistant,
    setFolder,
    focus: () => input().focus(),
    state: () => state,
  };
})();
