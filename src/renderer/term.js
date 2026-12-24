const TermPane = (() => {
  let term = null;
  let fitAddon = null;
  let restartArmed = false;
  let running = false; // a session is up and taking input
  let assistant = 'claude';
  let assistants = ['claude'];
  let view = 'chat'; // 'chat' or 'terminal': how the pane shows the session
  let pendingCommand = null; // a slash command to type once the terminal opens
  const listeners = [];

  const NAMES = { claude: 'Claude Code', codex: 'Codex' };
  const SHORT = { claude: 'Claude', codex: 'Codex' };
  const nameOf = (a) => NAMES[a] || a;

  // ANSI colors per theme. Assistant CLIs print in white and grey too, so on
  // the light surface "white" is a readable mid tone rather than true white.
  const PALETTES = {
    light: {
      background: '#f5f5f5',
      foreground: '#242424',
      cursor: '#3c6248',
      cursorAccent: '#f5f5f5',
      selectionBackground: 'rgba(60, 98, 72, 0.22)',
      black: '#242424',
      red: '#b3261e',
      green: '#146452',
      yellow: '#7a5600',
      blue: '#1f5fa8',
      magenta: '#8a3c8f',
      cyan: '#0f6a73',
      white: '#616161',
      brightBlack: '#616161',
      brightRed: '#c4372d',
      brightGreen: '#1b7660',
      brightYellow: '#8a6400',
      brightBlue: '#2b69bd',
      brightMagenta: '#9a4a9f',
      brightCyan: '#137883',
      brightWhite: '#444444',
    },
    dark: {
      background: '#1f1f1f',
      foreground: '#ececec',
      cursor: '#8fb89a',
      cursorAccent: '#1f1f1f',
      selectionBackground: 'rgba(143, 184, 154, 0.28)',
      black: '#444444',
      red: '#f09a8e',
      green: '#8ad6b9',
      yellow: '#e6c97a',
      blue: '#93b8e6',
      magenta: '#d3a6d6',
      cyan: '#86cfd6',
      white: '#ececec',
      brightBlack: '#939393',
      brightRed: '#f5b2a8',
      brightGreen: '#a9e6cd',
      brightYellow: '#f0dc9e',
      brightBlue: '#b3cff0',
      brightMagenta: '#e2c0e4',
      brightCyan: '#a7e0e5',
      brightWhite: '#ffffff',
    },
  };

  const statusEl = () => document.getElementById('term-status');
  const restartBtn = () => document.getElementById('term-restart');
  const confirmEl = () => document.getElementById('assistant-confirm');

  // What the header says about the session: running, or why it is not.
  let downWord = 'Exited';
  function setStatus(isRunning, text, word = 'Exited') {
    running = isRunning;
    downWord = word;
    const el = statusEl();
    el.classList.toggle('running', isRunning);
    el.classList.toggle('exited', !isRunning);
    el.textContent = text;
    el.title = text;
    restartBtn().hidden = isRunning;
  }

  // The header while the chat view drives the session.
  const CHAT_STATUS = { starting: 'Starting', ready: 'Ready', busy: 'Working', stopped: 'Stopped' };
  function chatStatus(state) {
    if (view !== 'chat') return;
    const el = statusEl();
    running = state === 'ready' || state === 'busy';
    downWord = 'Stopped';
    el.classList.toggle('running', running);
    el.classList.toggle('exited', state === 'stopped');
    el.classList.toggle('busy', state === 'busy');
    el.textContent = el.title = CHAT_STATUS[state] || state;
    restartBtn().hidden = state !== 'stopped';
  }

  function fit() {
    if (!fitAddon || view !== 'terminal') return;
    const pane = document.getElementById('term-pane');
    if (pane.clientWidth === 0 || pane.clientHeight === 0) return; // minimized
    fitAddon.fit();
    window.papyr.term.resize({ cols: term.cols, rows: term.rows });
  }

  // A launch that fails leaves the session down with Restart offered, so
  // nothing (a quote included) is sent to a session that is not there.
  async function start({ handoff = false } = {}) {
    running = false;
    statusEl().classList.remove('busy');
    fitAddon.fit();
    try {
      const r = await window.papyr.term.start({ cols: term.cols, rows: term.rows, handoff });
      if (r && r.superseded) return; // a later view or restart took its place
    } catch (err) {
      const why = String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': /, '');
      term.write(`\r\n\x1b[2m[${nameOf(assistant)} could not start: ${why} — press Restart to try again]\x1b[0m\r\n`);
      setStatus(false, 'Could not start', 'Not started');
      return;
    }
    setStatus(true, 'Running');
    if (pendingCommand) {
      insert(pendingCommand);
      pendingCommand = null;
    }
  }

  // Each view change or restart outdates any restart still waiting on the
  // old terminal to exit.
  let viewOp = 0;

  // Kill any running session and start a fresh one (after a library change,
  // an assistant switch, or the terminal's Restart). Either view starts a
  // new conversation, so the chat's log, quotes and draft go too.
  async function restart() {
    const op = ++viewOp;
    restartArmed = false;
    running = false;
    pendingCommand = null;
    if (view === 'chat') {
      await ChatPane.start();
      return;
    }
    ChatPane.reset();
    await window.papyr.term.kill?.();
    if (op !== viewOp) return; // the reader moved on while the old one exited
    term.reset();
    await start();
  }

  function applyView() {
    const pane = document.getElementById('term-pane');
    pane.classList.toggle('view-chat', view === 'chat');
    pane.classList.toggle('view-term', view === 'terminal');
    document.getElementById('view-chat').setAttribute('aria-pressed', String(view === 'chat'));
    document.getElementById('view-term').setAttribute('aria-pressed', String(view === 'terminal'));
    pane.setAttribute('aria-label', view === 'chat' ? 'Assistant chat' : 'Assistant terminal');
  }

  // Move the conversation between the views. A terminal still running is shown
  // as it was left; otherwise it resumes the chat's session in the agent's own
  // interface. The chat shows the terminal's conversation, and takes it over
  // with the first message sent there (ChatPane.look). The view is remembered
  // for this kind of window.
  async function setView(next, { command = null } = {}) {
    if (next === view) return;
    viewOp += 1;
    view = next;
    applyView();
    window.papyr.setUi({ assistantView: view });
    restartArmed = false;
    if (view === 'terminal') {
      pendingCommand = command;
      const op = viewOp;
      const kept = await window.papyr.term.running();
      if (op !== viewOp) return; // switched back, or restarted, meanwhile
      if (!kept) term.reset();
      await start({ handoff: true });
      if (view !== 'terminal') return; // switched back before it started
      fit();
      term.focus();
    } else {
      pendingCommand = null;
      await ChatPane.look();
      ChatPane.focus();
    }
  }

  // Switch to the next assistant CLI; the current session is killed and a
  // fresh one starts in its place. Only runs after the header's confirmation.
  async function switchAssistant() {
    const next = assistants[(assistants.indexOf(assistant) + 1) % assistants.length];
    const result = await window.papyr.setAssistant(next);
    if (!result.ok) return;
    assistant = result.assistant;
    ChatPane.setAssistant(assistant);
    updateNames();
    await restart();
    term.focus();
  }

  function nextAssistant() {
    return assistants[(assistants.indexOf(assistant) + 1) % assistants.length];
  }

  function setConfirmOpen(open) {
    if (assistants.length < 2) return;
    confirmEl().hidden = !open;
    document.getElementById('assistant-switch').setAttribute('aria-expanded', String(open));
    if (open) {
      document.getElementById('assistant-confirm-text').textContent =
        `Switching to ${nameOf(nextAssistant())} restarts this session.`;
      document.getElementById('assistant-confirm-no').focus();
    }
    fit();
  }

  function updateNames() {
    document.getElementById('assistant-name').textContent = nameOf(assistant);
    document.getElementById('term-bar-text').textContent =
      `Same conversation, in ${nameOf(assistant)}\u2019s own terminal program.`;
    document.getElementById('assistant-switch').title =
      assistants.length > 1 ? `Switch to ${nameOf(nextAssistant())} (restarts the session)` : nameOf(assistant);
    for (const fn of listeners) fn(SHORT[assistant] || assistant);
  }

  function setTheme(theme) {
    if (term) term.options.theme = PALETTES[theme] || PALETTES.light;
  }

  function init(cfg) {
    if (cfg && cfg.assistant) assistant = cfg.assistant;
    if (cfg && Array.isArray(cfg.assistants) && cfg.assistants.length) assistants = cfg.assistants;
    if (cfg && cfg.folder) setFolder(cfg.folder);
    if (cfg && cfg.view === 'terminal') view = 'terminal';
    applyView();
    updateNames();
    document.getElementById('assistant-switch').addEventListener('click', () => setConfirmOpen(confirmEl().hidden));
    document.getElementById('assistant-confirm-no').addEventListener('click', () => setConfirmOpen(false));
    document.getElementById('assistant-confirm-yes').addEventListener('click', () => {
      setConfirmOpen(false);
      switchAssistant().catch(console.error);
    });
    confirmEl().addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setConfirmOpen(false);
      }
    });
    restartBtn().addEventListener('click', () => {
      if (view === 'chat') {
        ChatPane.start({ resume: 'last' }).then(() => ChatPane.focus()).catch(console.error);
        return;
      }
      restart().then(() => term.focus()).catch(console.error);
    });
    document.getElementById('view-chat').addEventListener('click', () => setView('chat').catch(console.error));
    document.getElementById('view-term').addEventListener('click', () => setView('terminal').catch(console.error));
    document.getElementById('term-back').addEventListener('click', () => setView('chat').catch(console.error));
    document.getElementById('chat-new').addEventListener('click', () => {
      ChatPane.start().then(() => ChatPane.focus()).catch(console.error);
    });
    ChatPane.init({
      assistant,
      kind: cfg && cfg.kind,
      agentView: cfg && cfg.agentView,
      hooks: {
        onStatus: chatStatus,
        openTerminal: (command) => setView('terminal', { command }).catch(console.error),
        openPage: (cfg && cfg.openPage) || null,
        viewOp: () => viewOp,
      },
    });

    term = new Terminal({
      fontSize: 14,
      fontFamily: '"SF Mono", Menlo, Monaco, monospace',
      lineHeight: 1.2,
      scrollback: 5000,
      macOptionIsMeta: true,
      cursorBlink: true,
      theme: PALETTES[(cfg && cfg.theme) || 'light'] || PALETTES.light,
    });
    fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open(document.getElementById('term'));

    // Shift+Enter sends the same \r as Enter in a plain terminal, so claude
    // submits instead of inserting a newline. Send ESC+CR (what claude's
    // /terminal-setup configures in iTerm/VS Code) to mean "newline".
    // Swallow every event type of the stroke: xterm also calls this handler
    // for the browser's legacy keypress event, and letting that through makes
    // xterm send its own \r right after ours — newline, then submit.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        if (ev.type === 'keydown') window.papyr.term.input('\x1b\r');
        return false;
      }
      return true;
    });

    term.onData((data) => {
      if (restartArmed) {
        restart().catch(console.error);
        return;
      }
      window.papyr.term.input(data);
    });

    window.papyr.term.onData((data) => term.write(data));
    window.papyr.term.onExit(({ exitCode }) => {
      if (view !== 'terminal') return;
      term.write(`\r\n\x1b[2m[${nameOf(assistant)} exited (code ${exitCode}) — press any key or Restart to start it again]\x1b[0m\r\n`);
      restartArmed = true;
      setStatus(false, `Exited (code ${exitCode})`);
    });

    new ResizeObserver(() => fit()).observe(document.getElementById('term-pane'));

    return view === 'terminal' ? start() : ChatPane.start();
  }

  function focus() {
    if (view === 'chat') ChatPane.focus();
    else term?.focus();
  }

  // A quote from the paper or note: a chip above the chat's composer, or
  // typed into the terminal's input line. False when there is nowhere to put
  // it (the terminal session ended). where: { paper, page } for a quote from
  // a page of a paper, so the chat can link back to it.
  function quote(text, source, snippet, where) {
    if (view === 'chat') {
      ChatPane.addQuote(text, source, where);
      return true;
    }
    return insert(snippet);
  }

  // Type text into the assistant's input line, never pressing a key: control
  // characters (Enter, Escape sequences) become spaces, so inserted text can
  // neither submit the prompt nor drive the program. False when no session is
  // running to take it.
  function insert(text) {
    if (restartArmed || !running) return false;
    window.papyr.term.input(String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '));
    return true;
  }

  // Ask for a restart: the session ended, so what was meant for it waits.
  function promptRestart(what) {
    statusEl().textContent = statusEl().title = `${downWord} — restart to ${what}`;
    restartBtn().hidden = false;
    restartBtn().focus();
  }

  function setFolder(folder) {
    const route = document.getElementById('term-route');
    route.textContent = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
    route.title = `Runs in ${folder}`;
    ChatPane.setFolder(folder);
  }

  // Called with the assistant's short name now and after every switch.
  function onAssistantChange(fn) {
    listeners.push(fn);
    fn(SHORT[assistant] || assistant);
  }

  return { init, restart, fit, focus, insert, quote, promptRestart, setFolder, setTheme, onAssistantChange, view: () => view };
})();
