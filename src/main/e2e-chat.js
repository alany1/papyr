// End-to-end suite for the assistant pane's chat view, enabled with
// PAPYR_E2E=<results.json> and PAPYR_E2E_SUITE=chat (scripts/e2e.sh runs it
// after the main suite). The agents are the stand-ins in scripts/standins,
// which replay fixture sessions written to the claude and codex protocols
// (synthetic.js); no model, sign-in or network is used. PAPYR_E2E_CHAT_PHASE
// picks the launch:
//
//   first   a fresh config: chat is the default view, a conversation runs end
//           to end, the terminal takes it over and hands it back
//   second  the same config relaunched: the remembered view and a fresh chat
//   resume  the same config: /resume lists the folder's conversations in the
//           chat, and conversations that cannot be resumed
//   kept    a fresh config: one terminal is kept across looks at Chat, with
//           Claude and with Codex
//   history a fresh config: a conversation picked in the terminal shows its
//           earlier messages in the chat, with Claude and with Codex
//
// With PAPYR_E2E_CAPTURES=<folder> it also saves pictures of the pane.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const config = require('./config');
const sessions = require('./sessions');
const locate = require('./agent/locate');
const { codexAlone } = require('./ptyManager');

const STANDINS = path.join(__dirname, '..', '..', 'scripts', 'standins');
const standinDir = process.env.PAPYR_STANDIN_DIR;
const phase = process.env.PAPYR_E2E_CHAT_PHASE || 'first';
const captures = process.env.PAPYR_E2E_CAPTURES || '';
// The SDK lists earlier sessions from Claude Code's config folder; keep that
// read inside the test's own folder.
process.env.CLAUDE_CONFIG_DIR = path.join(standinDir, 'claude-config');

const foreground = [];
app.on('did-become-active', () => foreground.push('app activated'));
app.on('browser-window-created', (_event, win) => {
  if (win.isVisible() || win.isFocused() || win.isFocusable?.()) {
    foreground.push(`window ${win.id} started visible or focusable`);
  }
  win.on('show', () => foreground.push(`window ${win.id} shown`));
  win.on('focus', () => foreground.push(`window ${win.id} focused`));
});
const visibleNow = (when) => {
  for (const w of BrowserWindow.getAllWindows()) if (w.isVisible()) foreground.push(`window ${w.id} visible ${when}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = (agent) => {
  const file = path.join(standinDir, `${agent}.log`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};
// Starts in one folder: the library window's agent, not the workspace's.
const starts = (agent, cwd = libraryDir) => readLog(agent).filter((e) => e.start && e.cwd === cwd);
// What the library window's agent processes received.
const libraryLog = (agent) => {
  const pids = new Set(starts(agent).map((e) => e.pid));
  return readLog(agent).filter((e) => pids.has(e.pid));
};
let libraryDir = null;
const resumes = (start, id) => !!start && start.args.some((a) => a === `--resume=${id}` || a === id);
const setMode = (mode) => {
  const file = path.join(standinDir, 'mode');
  if (mode) fs.writeFileSync(file, mode);
  else fs.rmSync(file, { force: true });
};
const ptyLog = process.env.PAPYR_E2E_PTY_LOG;
const ptyCmds = () => (fs.existsSync(`${ptyLog}.cmds`) ? fs.readFileSync(`${ptyLog}.cmds`, 'utf8').trim().split('\n').filter(Boolean) : []);
const ptyTyped = () => (fs.existsSync(ptyLog) ? fs.readFileSync(ptyLog, 'utf8') : '');
// Whether the shell launched by the nth command is gone. Signal 0 only asks
// whether the process exists; nothing is sent to it.
const ptyGone = (n) => {
  const pid = Number((ptyCmds()[n] || '').split(' ')[0]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

// Three pages, each saying which it is.
function minimalPdf() {
  const pages = [1, 2, 3];
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${pages.map((n) => `${2 + n} 0 R`).join(' ')}]/Count ${pages.length}>>`,
    ...pages.map((n) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${6 + n} 0 R/Resources<</Font<</F1 6 0 R>>>>>>`),
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...pages.map((n) => {
      const body = `BT /F1 12 Tf 72 700 Td (Masked autoencoders page ${n}) Tj ET`;
      return `<</Length ${body.length}>>stream\n${body}\nendstream`;
    }),
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj${o}endobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}

async function run(win) {
  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: String(detail) });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (code, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await js(code)) return true;
      if (Date.now() > deadline) return false;
      await sleep(100);
    }
  };
  const waitUntil = async (fn, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (fn()) return true;
      if (Date.now() > deadline) return false;
      await sleep(100);
    }
  };
  const capture = async (name) => {
    if (!captures) return;
    await sleep(400);
    visibleNow(`at picture ${name}`);
    const image = await win.webContents.capturePage();
    fs.writeFileSync(path.join(captures, `${name}.png`), image.toPNG());
  };
  const setTheme = (t) => js(`window.papyr.setTheme('${t}')`);
  // Type into the composer and press Enter, as a person does.
  const say = (text) => js(`(() => {
    const box = document.getElementById('chat-input');
    box.focus();
    box.value = ${JSON.stringify(text)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  const press = (key, target = 'chat-input') => js(`document.getElementById('${target}').dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true }))`);
  const status = () => js(`document.getElementById('term-status').textContent`);
  // For a wait that ran out: watch up to 30 s more and say whether the
  // launch came late or not at all. The check fails either way.
  const lateness = async (arrived, since) => (await waitUntil(arrived, 30000)
    ? `arrived late, ${Date.now() - since} ms after the click` : `still missing ${Date.now() - since} ms after the click`);
  const ready = () => waitFor(`document.getElementById('term-status').textContent === 'Ready'`, 8000);
  const userLines = (agent) => readLog(agent).filter((e) => e.in && e.in.type === 'user').map((e) => e.in.message.content);
  const answers = (agent) => readLog(agent).filter((e) => e.in && e.in.type === 'control_response').map((e) => e.in.response.response);
  const lastReply = `[...document.querySelectorAll('#chat-log .msg.agent')].pop()`;
  const agentTexts = () => js(`[...document.querySelectorAll('#chat-log .msg.agent .md')].map((m) => m.textContent)`);
  const viewerFrame = () => win.webContents.mainFrame.frames.find((f) => f.url.includes('pdfviewer/viewer.html'));

  // What Claude Code leaves on disk for one session in the library folder.
  // entrypoint: 'cli' from the terminal, 'sdk-ts' from the chat.
  const savedSession = (sessionId, entrypoint) => {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', libraryDir.replace(/[^a-zA-Z0-9]/g, '-'));
    const file = path.join(dir, `${sessionId}.jsonl`);
    const saved = [];
    return {
      row: (type, content, uuid = `11111111-0000-4000-8000-${String(saved.length + 1).padStart(12, '0')}`) => saved.push({ type, sessionId, cwd: libraryDir, entrypoint,
        uuid, parentUuid: saved.length ? saved[saved.length - 1].uuid : null, isSidechain: false, timestamp: new Date().toISOString(),
        message: type === 'user' ? { role: 'user', content } : { id: `msg_e${saved.length}`, type: 'message', role: 'assistant', model: 'claude-model', content } }),
      save: (at = new Date()) => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, `${saved.map((r) => JSON.stringify(r)).join('\n')}\n`);
        fs.utimesSync(file, at, at);
      },
    };
  };

  // Intent (the user's choice): /resume typed in the chat lists every saved
  // conversation in the open folder there, those started in the terminal and
  // those held only in the chat, and opens the picked one in the chat with
  // no switch to the terminal. Intent (the user's earlier report): no "No
  // conversation found" in either view.
  const runResume = async () => {
    const newChat = async (agent, mode = '') => {
      setMode(mode);
      const before = starts(agent).length;
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts(agent).length === before + 1);
      await ready();
      await sleep(300); // the stand-in's lines sent before any message
    };
    // The command the next terminal is launched with, once act() opens it.
    const terminalFrom = async (act) => {
      const n = ptyCmds().length;
      await act();
      await waitUntil(() => ptyCmds().length === n + 1);
      return ptyCmds()[n] || 'no terminal';
    };
    const openTerminal = () => js(`document.getElementById('view-term').click()`);
    // Chat, and a message there: that is what takes the terminal over.
    const openChat = async (agent) => {
      const before = starts(agent).length;
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await say('Go on');
      await waitUntil(() => starts(agent).length === before + 1);
      return starts(agent)[before];
    };

    // Claude Code names its session before any message when a startup hook
    // runs, and never saves one without a message.
    await newChat('claude', 'announced');
    const early = await terminalFrom(openTerminal);
    check('Terminal from a new chat never resumes a session Claude has not saved', / claude$/.test(early), early);
    await openChat('claude');
    await ready();

    const list = () => js(`(() => { const m = document.getElementById('slash-menu');
      return { open: !m.hidden, heads: [...m.querySelectorAll('.slash-group')].map((n) => n.textContent), titles: [...m.querySelectorAll('.slash-title')].map((n) => n.textContent),
        at: [...m.querySelectorAll('.slash-item')].findIndex((n) => n.getAttribute('aria-selected') === 'true'), notes: [...m.querySelectorAll('.slash-term')].map((n) => n.textContent),
        typed: document.getElementById('chat-input').value, chat: document.getElementById('term-pane').classList.contains('view-chat') }; })()`);
    const openList = async (act = () => say('/resume')) => {
      await act();
      await waitFor(`!document.getElementById('slash-menu').hidden && !document.querySelector('#slash-menu .slash-name')`);
      return list();
    };
    const asked = () => js(`[...document.querySelectorAll('#chat-log .msg.user')].map((n) => n.textContent.trim())`);
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

    await newChat('claude', 'announced');
    const none = await openList();
    check('/resume with nothing saved says so', none.open && same(none.heads, ['No earlier conversations in this folder']) && !none.titles.length, JSON.stringify(none));
    await press('Escape');

    const IN_CHAT = 'c3d4e5f6-0000-4000-8000-0000000000c1';
    const IN_TERMINAL = 'c3d4e5f6-0000-4000-8000-0000000000c2';
    for (const [id, entrypoint, question, at] of [
      [IN_CHAT, 'sdk-ts', 'Why mask so many patches?', new Date(2025, 10, 3)],
      [IN_TERMINAL, 'cli', 'Summarize the method section', new Date(2025, 10, 4)],
    ]) {
      const s = savedSession(id, entrypoint);
      s.row('user', question);
      s.row('assistant', [{ type: 'text', text: `Answer to: ${question}` }]);
      s.save(at);
    }
    const terminals = ptyCmds().length;
    const both = ['Summarize the method section', 'Why mask so many patches?'];
    let shownList = await openList();
    check('/resume lists conversations from the terminal and from the chat, newest first, in the chat',
      shownList.open && shownList.chat && same(shownList.titles, both) && shownList.at === 0, JSON.stringify(shownList));
    await capture('chat-resume-list-claude');
    check('/resume is not left typed and unsent', shownList.typed === '', shownList.typed);
    await press('Escape');
    check('Esc closes the list and leaves the chat as it was', !(await list()).open && await status() === 'Ready');

    setMode('');
    const beforePick = starts('claude').length;
    await openList();
    await press('ArrowDown');
    await press('Enter');
    check('picking a conversation held only in the chat opens it there with its messages', await waitUntil(() => starts('claude').length === beforePick + 1)
      && resumes(starts('claude')[beforePick], IN_CHAT) && await ready() && same(await asked(), ['Why mask so many patches?']), `${JSON.stringify(starts('claude')[beforePick])} :: ${JSON.stringify(await asked())}`);
    await capture('chat-resume-picked-claude');

    // Opened with the Send button, whose click takes the focus for a moment.
    shownList = await openList(async () => {
      const at = await js(`(() => { document.getElementById('chat-input').value = '/resume';
        const b = document.getElementById('chat-send').getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; })()`);
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
    });
    await sleep(300);
    shownList = await list();
    check('the list stays open after the Send button and marks the open conversation', shownList.open && shownList.notes[1] === 'Current' && shownList.notes[0] !== 'Current', JSON.stringify(shownList));
    await press('ArrowDown');
    await press('Enter');
    await sleep(500);
    check('picking the open conversation restarts nothing', !(await list()).open && starts('claude').length === beforePick + 1 && await status() === 'Ready');

    await openList();
    await js(`document.querySelector('#slash-menu .slash-item').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    check('a click opens the conversation from the terminal in the chat', await waitUntil(() => starts('claude').length === beforePick + 2)
      && resumes(starts('claude')[beforePick + 1], IN_TERMINAL) && await ready() && same(await asked(), ['Summarize the method section']), JSON.stringify(await asked()));
    check('no terminal starts for /resume', ptyCmds().length === terminals, ptyCmds().slice(terminals).join(' | '));

    // Terminal chosen at once after a pick takes the picked conversation,
    // not the one before it.
    await openList();
    const quick = await terminalFrom(() => js(`(() => {
      const items = document.querySelectorAll('#slash-menu .slash-item');
      items[1].dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      document.getElementById('view-term').click();
    })()`));
    check('Terminal right after a pick opens the picked conversation', quick.includes(` claude --resume ${IN_CHAT}`), quick);
    await openChat('claude');
    await ready();

    // A conversation Claude can no longer find says so once: Restart and the
    // terminal both start fresh instead of asking for it again.
    for (const next of ['Restart', 'Terminal']) {
      await newChat('claude');
      await say('Why so much masking?');
      await waitFor(`!!${lastReply} && !${lastReply}.classList.contains('streaming')`);
      await ready();
      const known = sessions.byContents(win.webContents).chat.sessionId();
      const resumed = await terminalFrom(openTerminal);
      setMode('unsaved');
      const failing = await openChat('claude');
      const told = await waitFor(`!document.getElementById('chat-notice').hidden && document.getElementById('term-status').textContent === 'Stopped'
        && document.getElementById('chat-notice').textContent.includes('No conversation found')`);
      const kept = await js(`document.getElementById('chat-input').value`);
      check(`a message that could not take the terminal over stays in the box (before ${next})`, kept === 'Go on' && !(await asked()).includes('Go on'), kept);
      setMode('');
      const before = starts('claude').length;
      if (next === 'Restart') {
        await js(`document.getElementById('term-restart').click()`);
        const again = await waitUntil(() => starts('claude').length === before + 1) && starts('claude')[before];
        check('Restart after a conversation Claude cannot find starts fresh', resumed.includes(known) && resumes(failing, known) && told
          && Boolean(again) && !resumes(again, known) && await ready(), `${known} :: ${resumed} :: told ${told} :: ${JSON.stringify(again)}`);
      } else {
        const cmd = await terminalFrom(openTerminal);
        check('Terminal after a conversation Claude cannot find starts fresh', resumed.includes(known) && resumes(failing, known) && told
          && / claude$/.test(cmd), `${known} :: ${resumed} :: told ${told} :: ${cmd}`);
        await openChat('claude');
        await ready();
      }
    }

    // Codex saves nothing when a conversation is only picked, so its own
    // report of the open one is what brings Chat to it.
    await js(`document.getElementById('assistant-switch').click()`);
    await js(`document.getElementById('assistant-confirm-yes').click()`);
    await waitUntil(() => starts('codex').length === 1);
    await ready();
    const failed = await openList();
    check('a list Codex cannot give says so', failed.open && same(failed.heads, ['Earlier conversations could not be loaded']), JSON.stringify(failed));
    await press('Escape');
    await newChat('codex', 'saved');
    const codexTerminals = ptyCmds().length;
    const threads = await openList();
    const wanted = libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/list').slice(-2).map((e) => e.in.params);
    check('/resume in a new Codex chat lists its conversations there, every page', threads.open && threads.chat
      && same(threads.titles, ['Earlier question 1', 'Asked in the terminal']) && wanted[1].cursor === 'page-2', JSON.stringify([threads, wanted]));
    check('Codex is asked for the open folder\'s conversations from the terminal and the chat, under any provider', wanted.length === 2 && wanted.every((p) => p.cwd === libraryDir
      && ['cli', 'appServer'].every((k) => p.sourceKinds.includes(k)) && same(p.modelProviders, [])), JSON.stringify(wanted));
    await capture('chat-resume-list-codex');
    setMode('picked');
    await press('Enter');
    check('a conversation picked for Codex opens in the chat with its messages', await waitFor(`document.querySelectorAll('#chat-log .msg.user').length === 10`)
      && libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/resume').pop().in.params.threadId === '0199a213-0000-7000-8000-0000000000bb'
      && await ready() && ptyCmds().length === codexTerminals, JSON.stringify(await asked()));

    await newChat('codex');
    const picker = await terminalFrom(openTerminal);
    const picked = '0199a213-0000-7000-8000-000000000001';
    fs.writeFileSync(`${ptyLog}.open.${picker.split(' ')[0]}`, picked);
    await sleep(1000);
    setMode('resumed');
    await openChat('codex');
    const askedFor = () => libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/resume').map((e) => e.in.params.threadId);
    check('Chat goes on with the conversation picked in Codex\'s list', await waitUntil(() => askedFor().length === 2) && askedFor()[1] === picked
      && await ready(), JSON.stringify(askedFor()));

    // Codex's shared background server keeps a conversation locked for a
    // while after its terminal closes, which would refuse it to Chat.
    const older = path.join(fs.mkdtempSync(path.join(standinDir, 'codex-bin-')), 'codex');
    fs.writeFileSync(older, '#!/bin/sh\necho "resume  Resume a session"\n', { mode: 0o755 });
    check('the Codex terminal keeps its conversation to itself', / codex --no-daemon$/.test(picker), picker);
    check('an older Codex without that option is not given it', (await codexAlone(older, process.env)).length === 0);
  };

  // Intent (the user's report): "Switching between chat and terminal causes
  // the terminal to load [...] Ideally it is just some same terminal so it
  // does not have to launch a new one each time". And the approved plan's
  // guarantee that the terminal's program and the chat's never run together.
  const runKept = async () => {
    const own = sessions.byContents(win.webContents);
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    const click = (id) => js(`document.getElementById('${id}').click()`);
    const screen = () => js(`document.querySelector('#term .xterm-rows').textContent.replace(/\\u00a0/g, ' ')`);
    const box = () => js(`document.getElementById('chat-input').value`);
    const asked = () => js(`[...document.querySelectorAll('#chat-log .msg.user')].map((n) => n.textContent.trim())`);
    const toTerminal = async () => {
      await click('view-term');
      return waitFor(`document.getElementById('term-status').textContent === 'Running'`);
    };
    const toChat = async () => {
      await click('view-chat');
      return ready();
    };
    const replied = async (message) => await waitFor(`${lastReply}?.previousElementSibling?.textContent === ${JSON.stringify(message)}
      && !${lastReply}.classList.contains('streaming')`, 8000) && ready();
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    await waitFor(`!document.getElementById('chat-notice').hidden`);
    await click('chat-notice-trust');
    for (const agent of ['claude', 'codex']) {
      if (agent === 'codex') {
        await click('assistant-switch');
        await click('assistant-confirm-yes');
      }
      await waitUntil(() => starts(agent).length === 1);
      await ready();
      const together = [];
      const watch = setInterval(() => {
        const terminal = ptyCmds().map((c) => Number(c.split(' ')[0])).find(alive);
        const headless = starts(agent).map((e) => e.pid).find(alive);
        if (terminal && headless) together.push(`${terminal} with ${headless}`);
      }, 5);

      await say('Read paper.md');
      await replied('Read paper.md');
      const session = own.chat.sessionId();
      if (agent === 'codex') setMode('resumed');
      const before = { terminals: ptyCmds().length, chats: starts(agent).length };
      for (let i = 0; i < 5; i++) {
        await toTerminal();
        if (i === 0) {
          await waitFor(`document.querySelector('#term .xterm-rows').textContent.includes('papyr e2e terminal')`);
          await js(`window.papyr.term.input('half a question')`);
        } else if (i === 1) await capture(`kept-terminal-${agent}`);
        await waitFor(`document.querySelector('#term .xterm-rows').textContent.replace(/\\u00a0/g, ' ').includes('half a question')`, 2000);
        const shows = await screen();
        if (i === 4) {
          check(`${agent}: half-typed text survives four looks at Chat`, shows.split('half a question').length === 2 && shows.split('papyr e2e terminal').length === 2, JSON.stringify(shows.slice(0, 200)));
        }
        await toChat();
      }
      await say('Go on');
      const took = await waitUntil(() => starts(agent).length > before.chats) && await replied('Go on');
      const launched = [...ptyCmds().slice(before.terminals), ...starts(agent).slice(before.chats).map((e) => `chat ${e.args.join(' ')}`)];
      check(`${agent}: Terminal and Chat five times each and one message start two programs, none a shell`, took && launched.length === 2
        && launched[0].includes(` ${agent} `) && launched[0].endsWith(session) && launched[1].startsWith('chat '), JSON.stringify(launched));
      check(`${agent}: the message goes to the terminal's session`, agent === 'claude' ? resumes(starts(agent).pop(), session)
        : libraryLog(agent).filter((e) => e.in && e.in.method === 'thread/resume').pop()?.in.params.threadId === session, session);
      const [pid, ...exported] = fs.readFileSync(`${ptyLog}.exported`, 'utf8').trim().split('\n').pop().split(' ');
      check(`${agent}: a variable the shell exports reaches the terminal and not the chat`, launched[0].startsWith(`${pid} `)
        && exported.join(' ') === 'from the shell' && starts(agent).every((e) => e.exported === null), exported.join(' '));

      // A command that needs the terminal is typed into the one still open.
      const terminals = ptyCmds().length + 1;
      await toTerminal();
      await waitUntil(() => ptyCmds().length === terminals); // logged a moment after it runs
      await toChat();
      await say('/status');
      check(`${agent}: a terminal command from Chat is typed into the kept terminal`, await waitFor(`document.querySelector('#term .xterm-rows').textContent.includes('/status')`)
        && ptyCmds().length === terminals && own.pty.isRunning());

      // Send and Terminal at the same moment: the terminal chosen last wins,
      // on the same conversation, and the message is not lost.
      await toChat();
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = 'Sent too late'; document.getElementById('chat-send').click(); document.getElementById('view-term').click(); })()`);
      await waitUntil(() => ptyCmds().length === terminals + 1);
      await sleep(1500);
      const headless = starts(agent).filter((e) => alive(e.pid)).length;
      check(`${agent}: Send and Terminal at the same moment leave one program, on the same conversation`, own.pty.isRunning() && headless === 0
        && ptyCmds().length === terminals + 1 && ptyCmds()[terminals].endsWith(session), `${headless} headless :: ${ptyCmds().slice(terminals).join(' | ')}`);
      check(`${agent}: the message that did not go stays in the box`, await box() === 'Sent too late' && !(await asked()).includes('Sent too late'), await box());

      // The program ends by itself while Chat shows; the conversation it was
      // last on is the one Terminal opens again.
      const latest = agent === 'claude' ? 'c3d4e5f6-0000-4000-8000-0000000000d1' : '0199a213-0000-7000-8000-0000000000d1';
      const current = ptyCmds()[terminals].split(' ')[0];
      await toChat();
      if (agent === 'claude') {
        const s = savedSession(latest, 'cli');
        s.row('user', 'Asked in the terminal');
        s.row('assistant', [{ type: 'text', text: 'First half.' }]);
        s.save();
        await toTerminal();
        await toChat();
        await waitFor(`${lastReply}?.textContent.includes('First half.')`);
        // The terminal goes on answering while Chat shows.
        s.row('assistant', [{ type: 'text', text: 'Second half.' }]);
        s.save();
        await toTerminal();
        await toChat();
        check('claude: a reply the terminal was still writing is whole on the next look', await waitFor(`${lastReply}?.textContent.includes('Second half.')`)
          && same(await asked(), ['Asked in the terminal']) && (await agentTexts()).length === 1, JSON.stringify(await agentTexts()));
        await capture('kept-look-claude');
        await say('/resume');
        await waitFor(`document.querySelectorAll('#slash-menu .slash-title').length > 0`);
        check('claude: /resume lists conversations and leaves the terminal running', await js(`document.querySelector('#slash-menu .slash-title')?.textContent`) === 'Asked in the terminal'
          && own.pty.isRunning() && !own.chat.isRunning());
        await press('Escape');
      } else {
        fs.writeFileSync(`${ptyLog}.open.${current}`, latest);
        await sleep(500);
        await capture('kept-look-codex');
      }
      fs.writeFileSync(`${ptyLog}.stop.${current}`, '');
      await waitUntil(() => !own.pty.isRunning());
      check(`${agent}: a takeover cut short leaves no second line in the log`, await js(`(() => { const d = [...document.querySelectorAll('#chat-log > *')];
        return !d.some((n, i) => i && n.textContent === 'Continued from the terminal' && d[i - 1].textContent === n.textContent); })()`));
      await toTerminal();
      check(`${agent}: a terminal that ended while Chat showed starts again on its latest conversation`, await waitUntil(() => ptyCmds().length === terminals + 2)
        && ptyCmds()[terminals + 1].endsWith(latest), ptyCmds().slice(terminals).join(' | '));

      // New chat ends the terminal's program and starts fresh.
      await toChat();
      if (agent === 'codex') setMode('saved');
      const chats = starts(agent).length;
      await click('chat-new');
      check(`${agent}: New chat ends the kept terminal and starts fresh`, await waitUntil(() => starts(agent).length === chats + 1) && await ready()
        && !own.pty.isRunning() && !resumes(starts(agent)[chats], latest) && !libraryLog(agent).some((e) => e.pid === starts(agent)[chats].pid && e.in?.method === 'thread/resume')
        && (await asked()).length === 0, JSON.stringify(starts(agent)[chats]));
      if (agent === 'codex') {
        await toTerminal();
        fs.writeFileSync(`${ptyLog}.open.${ptyCmds().pop().split(' ')[0]}`, session);
        await sleep(500);
        setMode('resumed-saved');
        await toChat();
        await say('/resume');
        await waitFor(`document.querySelectorAll('#slash-menu .slash-title').length > 0`);
        const titles = await js(`[...document.querySelectorAll('#slash-menu .slash-title')].map((n) => n.textContent)`);
        check('codex: /resume right after the terminal lists conversations', same(titles, ['Earlier question 1', 'Asked in the terminal']) && !own.pty.isRunning(), JSON.stringify(titles));
        await press('Escape');
      }
      clearInterval(watch);
      check(`${agent}: the terminal's program and the chat's are never alive together`, together.length === 0, together.slice(0, 3).join(', '));
      setMode('');
    }
  };

  try {
    const lib = config.get().libraryPath;
    libraryDir = fs.realpathSync(lib);
    const papers = path.join(lib, 'papers');
    if (!fs.readdirSync(papers).some((f) => f.endsWith('.pdf'))) {
      fs.writeFileSync(path.join(papers, 'Masked Autoencoders.pdf'), minimalPdf());
    }
    await waitFor(`!!document.querySelector('#paper-list li.paper')`, 8000);
    await js(`document.querySelector('#paper-list li.paper').click()`);
    await sleep(800);

    if (phase === 'history') {
      // Intent: "Scrolling up in a resumed chat does not work in the chat
      // view." A conversation picked in the terminal (/resume) shows its
      // earlier messages once the chat takes it over, and they scroll.
      const QUESTIONS = 10;
      const log = () => js(`(() => { const l = document.getElementById('chat-log'), b = l.getBoundingClientRect();
        const first = [...l.querySelectorAll('.msg.user')].find((n) => n.textContent.trim() === 'Earlier question 1'), r = first && first.getBoundingClientRect();
        return { asked: [...l.querySelectorAll('.msg.user')].map((n) => n.textContent.trim()), replies: l.querySelectorAll('.msg.agent').length,
          steps: [...l.querySelectorAll('.steps:not([hidden]) .sum')].map((n) => n.textContent), marks: [...l.querySelectorAll('.chat-divider')].map((n) => n.textContent),
          room: l.scrollHeight - l.clientHeight, top: Math.round(l.scrollTop),
          firstInView: !!r && r.bottom > b.top && r.top < b.bottom, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
      const earlier = Array.from({ length: QUESTIONS }, (_, i) => `Earlier question ${i + 1}`);
      const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
      // picked: leaves what the terminal's agent would after /resume picked
      // another conversation. addTurn: the same after a question asked there
      // following the chat's own.
      const checkAgent = async (agent, { resumed, step, picked, addTurn }) => {
        const toTerminal = async (command) => {
          const before = ptyCmds().length;
          await say(command);
          await waitUntil(() => ptyCmds().length === before + 1 && ptyTyped().endsWith(command));
        };
        // Shows Chat, then sends a message there. What the look alone
        // showed is in looked: Claude Code's saved messages, read with
        // nothing started; Codex can only give its own once it runs.
        let looked = null;
        const toChat = async (message, expected) => {
          const before = starts(agent).length;
          await js(`document.getElementById('view-chat').click()`);
          await waitFor(agent === 'claude' ? `[...document.querySelectorAll('#chat-log .msg.user')].pop()?.textContent === ${JSON.stringify(expected)}`
            : `!!document.querySelector('#chat-log .later')`, 3000);
          looked = { ...await log(), started: starts(agent).length - before };
          await say(message);
          const took = await waitUntil(() => starts(agent).length === before + 1);
          await waitFor(`${lastReply}?.previousElementSibling?.textContent === ${JSON.stringify(message)} && !${lastReply}.classList.contains('streaming')`, 8000);
          return took && await ready();
        };
        await say('A question in the first conversation');
        await waitFor(`!!${lastReply} && !${lastReply}.classList.contains('streaming')`, 8000);
        await ready();
        await toTerminal('/status');
        picked();
        check(`${agent}: the chat takes over the conversation picked in the terminal`, await toChat('Asked in the chat', earlier[QUESTIONS - 1]) && resumed(), JSON.stringify(readLog(agent).slice(-6)));
        if (agent === 'claude') {
          check('claude: Chat shows the terminal\'s conversation without starting anything', looked.started === 0 && same(looked.asked, earlier)
            && looked.replies === QUESTIONS && same(looked.marks, []), JSON.stringify(looked));
        } else {
          check('codex: Chat says when the terminal\'s messages will show, and starts nothing', looked.started === 0
            && looked.marks.pop() === 'Messages from the terminal show here once you send one', JSON.stringify(looked));
        }
        let at = await log();
        check(`${agent}: a resumed conversation shows its earlier messages, and only those, above the new one`, same(at.asked, [...earlier, 'Asked in the chat'])
          && at.replies === QUESTIONS + 1 && same(at.marks, ['Continued from the terminal']), JSON.stringify(at));
        check(`${agent}: an earlier reply keeps its steps`, at.steps[0] === step, JSON.stringify(at.steps));
        for (const layout of ['stack', 'columns']) {
          win.webContents.send('menu:command', `layout-${layout}`);
          await sleep(600);
          await js(`(() => { const l = document.getElementById('chat-log'); l.scrollTop = l.scrollHeight; })()`);
          await sleep(200);
          await capture(`chat-history-${agent}-${layout}-bottom`);
          const from = at = await log();
          for (let i = 0; i < 80 && !at.firstInView && (i < 3 || at.top > 0); i++) {
            win.webContents.sendInputEvent({ type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: 120, canScroll: true });
            await sleep(40);
            at = await log();
          }
          check(`${agent}: scrolling up reaches the first earlier message (${layout})`, from.top > 0 && at.firstInView, `from ${JSON.stringify(from)} to ${JSON.stringify(at)}`);
          await capture(`chat-history-${agent}-${layout}-top`);
        }
        // Questions asked in the terminal on the conversation already in the
        // chat join it below the chat's own, none of them twice.
        await toTerminal('/config');
        addTurn();
        await toChat('Asked afterwards', 'Asked in the terminal');
        at = await log();
        check(`${agent}: a question asked in the terminal joins the conversation in the chat`,
          same(at.asked, [...earlier, 'Asked in the chat', 'Asked in the terminal', 'Asked afterwards']) && at.replies === QUESTIONS + 3, JSON.stringify(at));
        if (agent === 'claude') check('claude: that question shows on a look at Chat', same(looked.asked, at.asked.slice(0, -1)) && looked.started === 0, JSON.stringify(looked));
      };

      await waitFor(`!document.getElementById('chat-notice').hidden`);
      await js(`document.getElementById('chat-notice-trust').click()`);
      await ready();
      // what the terminal's claude leaves on disk for the picked session
      const PICKED = 'c3d4e5f6-0000-4000-8000-0000000000bb';
      const passage = fs.readFileSync(path.join(STANDINS, 'fixtures', 'claude-recorded.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).m)
        .find((m) => m.type === 'assistant' && m.message.content[0].type === 'text' && m.message.content[0].text.length > 400).message.content[0].text;
      const { row, save } = savedSession(PICKED, 'cli');
      await checkAgent('claude', {
        step: 'Read 1 file',
        resumed: () => resumes(starts('claude')[1], PICKED),
        picked: () => {
          for (let n = 1; n <= QUESTIONS; n++) {
            row('user', `Earlier question ${n}`);
            if (n === 2) {
              row('assistant', [{ type: 'tool_use', id: 'toolu_e2', name: 'Read', input: { file_path: 'paper.md' } }]);
              row('user', [{ type: 'tool_result', tool_use_id: 'toolu_e2', content: '# Masked autoencoders' }]);
            }
            row('assistant', [{ type: 'text', text: `Earlier reply ${n}. ${passage}` }]);
          }
          save();
        },
        addTurn: () => {
          // Claude Code saves the chat's message under the id it was sent with
          const sent = readLog('claude').filter((e) => e.in && e.in.type === 'user').pop().in;
          row('user', sent.message.content, sent.uuid);
          row('assistant', [{ type: 'text', text: 'Answered in the chat.' }]);
          row('user', '<local-command-stdout>Set the model</local-command-stdout>');
          row('user', 'Asked in the terminal');
          row('assistant', [{ type: 'text', text: 'Answered in the terminal.' }]);
          save();
        },
      });

      // Page Up and Home reach the earlier messages from the message box,
      // where the cursor is after a switch to the chat.
      const key = async (keyCode) => {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        await sleep(200);
        return log();
      };
      await js(`document.getElementById('chat-input').focus()`);
      const end = await key('End');
      const pageUp = await key('PageUp');
      const home = await key('Home');
      check('Page Up and Home in the message box scroll the chat', end.room - end.top <= 1 && pageUp.top < end.top && pageUp.top > 0 && home.top === 0
        && await js(`document.activeElement === document.getElementById('chat-input')`), JSON.stringify([end, pageUp, home].map((x) => x.top)));

      await js(`document.getElementById('assistant-switch').click(); document.getElementById('assistant-confirm-yes').click();`);
      await waitUntil(() => starts('codex').length === 1);
      await js(`document.getElementById('chat-input').focus()`);
      await ready();
      await checkAgent('codex', {
        step: 'Ran 1 command',
        resumed: () => readLog('codex').some((e) => e.in && e.in.method === 'thread/resume' && e.in.params.threadId === '0199a213-0000-7000-8000-0000000000bb'),
        picked: () => setMode('picked'),
        addTurn: () => setMode('picked-again'),
      });
      setMode('');
    } else if (phase === 'kept') {
      await runKept();
    } else if (phase === 'resume') {
      await runResume();
    } else if (phase === 'first') {
      // Intent (the approved plan): the chat is the default view, the
      // terminal one click away; nothing runs in a terminal until asked.
      check('chat is the default view', await js(`(() => {
        const pane = document.getElementById('term-pane');
        return pane.classList.contains('view-chat') && !!document.getElementById('chat').offsetParent
          && !document.getElementById('term').offsetParent
          && document.getElementById('view-chat').getAttribute('aria-pressed') === 'true';
      })()`));
      // Claude is not started in a folder the user has not trusted: its
      // settings there can run startup hooks and MCP servers unasked.
      check('the chat asks before Claude loads a new folder\'s settings', await waitFor(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.dataset.kind === 'trust' && !document.getElementById('chat-notice-trust').hidden
          && document.getElementById('term-status').textContent === 'Stopped'; })()`)
        && starts('claude').length === 0, `${await js(`document.getElementById('chat-notice').textContent`)} :: ${starts('claude').length}`);
      check('the prompt names the resolved folder it would trust', await js(`document.querySelector('#chat-notice .chat-notice-path')?.textContent`) === libraryDir,
        await js(`document.querySelector('#chat-notice .chat-notice-path')?.textContent`));
      // A yes is bound to the folder the prompt named: one for any other
      // folder (as after the window moved on) trusts nothing and starts nothing.
      const staleYes = await js(`window.papyr.chat.trust(${JSON.stringify(path.join(os.tmpdir(), 'papyr-other-folder'))})`);
      check('a yes for another folder is refused', staleYes && staleYes.ok === false && !config.isTrustedFolder(libraryDir)
        && (config.get().trustedFolders || []).length === 0 && starts('claude').length === 0, JSON.stringify(staleYes));
      await js(`document.getElementById('chat-notice-trust').click()`);
      check('the chat starts Claude Code headless and shows Ready', await ready(), await status());
      check('the folder is remembered as trusted', config.isTrustedFolder(libraryDir));
      // Written at once, so a quit straight after the yes still remembers it.
      const onDisk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8')).trustedFolders || [];
      check('the trusted folder is saved to disk at once', onDisk.includes(libraryDir), JSON.stringify(onDisk));
      check('Claude starts in the folder that was trusted', starts('claude').length === 1
        && JSON.stringify(config.get().trustedFolders) === JSON.stringify([starts('claude')[0].cwd]), JSON.stringify(config.get().trustedFolders));
      const first = starts('claude')[0];
      check('headless Claude reads the user, project and local settings', first && first.args.includes('--setting-sources=user,project,local'), JSON.stringify(first && first.args));
      check('a launch starts a fresh conversation', first && !first.args.some((a) => a.startsWith('--resume') || a.startsWith('--continue')), JSON.stringify(first && first.args));
      check('no terminal is started in chat view', ptyCmds().length === 0, ptyCmds().join(' | '));

      // Quote a real selection on page 2 of the paper: a chip with its page,
      // which links back to that page.
      await waitFor(`document.getElementById('page-label').textContent === '1 / 3'`, 8000);
      await js(`document.getElementById('page-next').click()`);
      await waitFor(`document.getElementById('page-label').textContent === '2 / 3'`);
      const selectedOnPage = await viewerFrame()?.executeJavaScript(`(async () => {
        for (let i = 0; i < 40; i++) {
          const el = [...document.querySelectorAll('.page[data-page-number="2"] .textLayer span')]
            .find((n) => n.isConnected && n.textContent.includes('page 2'));
          if (el) {
            const range = document.createRange();
            range.selectNodeContents(el);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
            if (getSelection().toString()) return getSelection().toString();
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        return '';
      })()`);
      await js(`document.getElementById('quote-btn').click()`);
      check('a quote in chat view becomes a chip with its page', await waitFor(`(() => {
        const chip = document.querySelector('#chat-chips .chip');
        return !!chip && chip.querySelector('.chip-source').textContent === 'p.2' && chip.textContent.includes('Masked autoencoders page 2');
      })()`), selectedOnPage);
      await js(`document.getElementById('page-prev').click()`);
      await waitFor(`document.getElementById('page-label').textContent === '1 / 3'`);
      await js(`document.querySelector('#chat-chips .chip .page-link').click()`);
      check('the chip\'s page link opens that page of the paper', await waitFor(`document.getElementById('page-label').textContent === '2 / 3'`),
        await js(`document.getElementById('page-label').textContent`));
      await say('Why so much masking?');
      check('the message carries the quote and its source', await waitUntil(() => userLines('claude').length === 1)
        && userLines('claude')[0] === '"Masked autoencoders page 2" (Masked Autoencoders, p.2)\n\nWhy so much masking?',
      JSON.stringify(userLines('claude')));
      check('the chip is cleared after sending', await js(`document.querySelectorAll('#chat-chips .chip').length === 0`));
      // A link to a paper that has since left the library opens nothing and
      // says so, rather than reopening a file that is gone.
      const pdfPath = path.join(lib, 'papers', 'Masked Autoencoders.pdf');
      const movedPath = path.join(lib, 'Masked Autoencoders.pdf');
      await js(`document.getElementById('page-prev').click()`);
      await waitFor(`document.getElementById('page-label').textContent === '1 / 3'`);
      fs.renameSync(pdfPath, movedPath);
      try {
        await js(`document.querySelector('#chat-log .msg.user .quote-source.page-link').click()`);
        check('a page link to a paper no longer in the library opens nothing and says so', await waitFor(`(() => {
          const link = document.querySelector('#chat-log .msg.user .quote-source.page-link');
          return link.disabled && /no longer in the library/.test(link.title); })()`)
          && await js(`document.getElementById('page-label').textContent`) === '1 / 3',
        await js(`document.querySelector('#chat-log .msg.user .quote-source.page-link').title + ' :: ' + document.getElementById('page-label').textContent`));
      } finally {
        fs.renameSync(movedPath, pdfPath);
      }
      check('the reply renders markdown and math', await waitFor(`(() => { const r = ${lastReply};
        return !!r && !!r.querySelector('.md .katex') && !!r.querySelector('.md strong'); })()`, 8000));
      check('text after a thinking block shows once', await waitFor(`(() => { const r = ${lastReply};
        return !r.classList.contains('streaming') && r.querySelectorAll('.md .katex-display').length === 1
          && r.querySelector('.md').textContent.split('Visible patches').length === 2; })()`),
      await js(`${lastReply}.querySelector('.md').textContent`));
      check('tool steps fold into one summary line per reply', await waitFor(`(() => { const r = ${lastReply};
        const s = r && r.querySelector('details.steps');
        return !!s && !s.hidden && !s.open && /^Read 1 file · \\d+ s$/.test(s.querySelector('.sum').textContent)
          && s.querySelectorAll('.step').length === 1; })()`), await js(`${lastReply}?.querySelector('.sum')?.textContent`));
      await ready();

      // An approval, answered with the agent's own choices.
      await say('Create summary.md');
      check('an approval request shows Claude\'s own choices', await waitFor(`(() => {
        const card = document.querySelector('.approval:not(.resolved)');
        return !!card && [...card.querySelectorAll('button')].map((b) => b.textContent).join('|') === 'Allow|Allow edits for this chat|Deny';
      })()`), await js(`[...document.querySelectorAll('.approval button')].map((b) => b.textContent).join('|')`));
      check('the request shows the file and what it writes', await js(`(() => {
        const d = document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '';
        return d.includes('/tmp/papyr-fixture/summary.md') && d.includes('MAE masks 75% of patches.'); })()`),
      await js(`document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent`));
      check('a request leaves the focus in the composer', await js(`document.activeElement === document.getElementById('chat-input')`),
        await js(`document.activeElement && (document.activeElement.id || document.activeElement.textContent)`));
      await setTheme('light');
      for (const [w, h] of [[1440, 860], [1024, 700]]) {
        win.setContentSize(w, h);
        await sleep(500);
        await capture(`chat-approval-light-${w}`);
        await setTheme('dark');
        await capture(`chat-approval-dark-${w}`);
        await setTheme('light');
      }
      win.setContentSize(1440, 860);
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="allow"]').click()`);
      check('Allow answers the request with allow', await waitUntil(() => answers('claude').some((r) => r.behavior === 'allow')), JSON.stringify(answers('claude')));
      check('the answered request shows the choice', await waitFor(`(() => { const c = document.querySelector('.approval.resolved');
        return !!c && c.classList.contains('allowed') && c.querySelector('.approval-outcome').textContent === 'Allow'; })()`));
      await ready();

      await say('Create extra.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="deny"]').click()`);
      check('Deny answers the request with deny', await waitUntil(() => answers('claude').filter((r) => r.behavior === 'deny').length === 1), JSON.stringify(answers('claude')));
      check('a declined step is marked declined', await waitFor(`(() => { const r = ${lastReply};
        return !!r.querySelector('.step.denied') && r.querySelector('.sum').textContent.startsWith('Declined 1'); })()`),
      await js(`${lastReply}.querySelector('.sum')?.textContent`));
      await ready();

      // Esc stops a reply.
      await say('Write a long essay');
      await waitFor(`(() => { const r = ${lastReply}; return r.classList.contains('streaming') && r.querySelector('.md').textContent.length > 0; })()`);
      // A slow scroll up while the reply streams leaves the bottom, and
      // coming back down follows the reply again.
      const place = () => js(`(() => { const l = document.getElementById('chat-log'), b = l.getBoundingClientRect();
        return { below: l.scrollHeight - l.clientHeight - l.scrollTop, room: l.scrollHeight - l.clientHeight, x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2),
          streaming: ${lastReply}.classList.contains('streaming') }; })()`);
      const wheel = async (at, deltaY, steps) => {
        for (let i = 0; i < steps; i++) {
          win.webContents.sendInputEvent({ type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY, canScroll: true, hasPreciseScrollingDeltas: true });
          await sleep(16);
        }
        await sleep(100);
        return place();
      };
      const atBottom = await place();
      const scrolledUp = await wheel(atBottom, 6, 20);
      check('a slow scroll up while a reply streams stays where it was left', atBottom.below <= 1 && scrolledUp.below > 100 && scrolledUp.streaming,
        JSON.stringify([atBottom, scrolledUp]));
      const back = await wheel(atBottom, -400, 5);
      let followed = back;
      for (let i = 0; i < 40 && followed.streaming && followed.room < back.room + 60; i++) {
        await sleep(50);
        followed = await place();
      }
      check('scrolling back down follows the reply again', followed.below <= 1 && followed.streaming && followed.room >= back.room + 60, JSON.stringify([back, followed]));
      check('the stop button replaces send while a reply runs', await js(`document.getElementById('chat-send').hidden && !document.getElementById('chat-stop').hidden`));
      await press('Escape');
      check('Esc sends an interrupt', await waitUntil(() => readLog('claude').some((e) => e.in && e.in.request && e.in.request.subtype === 'interrupt')));
      check('the stopped reply says so and the chat is ready again', await waitFor(`(() => { const r = ${lastReply};
        return !r.classList.contains('streaming') && r.querySelector('.msg-foot').textContent.startsWith('Stopped.'); })()`) && await ready());

      // Slash commands: one the agent runs headless goes to the chat.
      await js(`(() => { const box = document.getElementById('chat-input'); box.focus(); box.value = '/'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const menu = await js(`(() => { const m = document.getElementById('slash-menu');
        return { shown: !m.hidden, groups: [...m.querySelectorAll('.slash-group')].map((g) => g.textContent),
          names: [...m.querySelectorAll('.slash-name')].map((n) => n.textContent) }; })()`);
      check('/ lists the agent\'s commands and an Opens the terminal group', menu.shown
        && menu.groups.join('|') === 'Commands|Opens the terminal' && menu.names.includes('/compact') && menu.names.includes('/login'), JSON.stringify(menu));
      await capture('chat-slash-menu-light-1440');
      // A quote waiting as a chip goes only with a skill: /compact, whose
      // optional words are compaction instructions, goes alone, and the chip
      // stays.
      await js(`window.postMessage({ type: 'papyr-quote', text: 'mask a large random subset', page: 1 }, '*')`);
      await waitFor(`document.querySelectorAll('#chat-chips .chip').length === 1`);
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = '/compact'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await js(`document.getElementById('chat-send').click()`);
      check('a headless command is sent to the agent', await waitUntil(() => userLines('claude').slice(-1)[0] === '/compact')
        && await waitFor(`${lastReply}.querySelector('.md').textContent.trim() === 'Conversation compacted.'`), JSON.stringify(userLines('claude').slice(-1)));
      check('a command goes without the waiting quote, which stays a chip', userLines('claude').slice(-1)[0] === '/compact'
        && await js(`document.querySelectorAll('#chat-chips .chip').length === 1`), JSON.stringify(userLines('claude').slice(-1)));
      await js(`document.querySelector('#chat-chips .chip-remove').click()`);
      await ready();

      // A terminal-only command opens the terminal on the same session, once
      // the headless agent has exited.
      const repliesBefore = await agentTexts();
      const session = sessions.byContents(win.webContents).chat.sessionId();
      const chatPid = starts('claude').slice(-1)[0].pid;
      // This terminal takes 6 s to exit once hung up, longer than Papyr
      // waits before it ends a terminal outright.
      const lingerBefore = process.env.PAPYR_E2E_SHELL_EXIT_MS;
      process.env.PAPYR_E2E_SHELL_EXIT_MS = '6000';
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = '/conf'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await press('Enter');
      const opened = await waitUntil(() => ptyCmds().length === 1);
      check('the headless agent has exited before the terminal starts', opened && readLog('claude').some((e) => e.exit && e.pid === chatPid),
        JSON.stringify(readLog('claude').filter((e) => e.pid === chatPid && (e.end || e.exit))));
      check('a terminal command opens the terminal on the same session', opened
        && ptyCmds()[0].includes(` claude --resume ${session}`), `${session} :: ${ptyCmds().join(' | ')}`);
      check('the terminal view shows, and the command is typed there', await js(`document.getElementById('term-pane').classList.contains('view-term')
        && !!document.getElementById('term').offsetParent && !document.getElementById('chat').offsetParent`)
        && await waitUntil(() => ptyTyped().includes('/config')), JSON.stringify(ptyTyped()));
      check('the headless agent is stopped while the terminal runs', !sessions.byContents(win.webContents).chat.isRunning());
      check('the view is remembered as terminal', config.uiFor('library').assistantView === 'terminal', config.uiFor('library').assistantView);
      await capture('terminal-view-light-1440');

      // Quotes in terminal view are typed, as before.
      await js(`window.postMessage({ type: 'papyr-quote', text: 'reconstruct the missing pixels', page: 1 }, '*')`);
      check('a quote in terminal view is typed into the terminal', await waitUntil(() => ptyTyped().includes('"reconstruct the missing pixels" (Masked Autoencoders, p.1) ')));

      // Back to the chat: the conversation the terminal had, and a follow-up
      // gets a reply of its own below the earlier ones.
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      check('the earlier replies stay on a look at Chat, which starts nothing', JSON.stringify(await agentTexts()) === JSON.stringify(repliesBefore)
        && starts('claude').length === 1 && sessions.byContents(win.webContents).pty.isRunning(), JSON.stringify(await agentTexts()));
      const backToChat = Date.now();
      await say('And the encoder?');
      const resumedHeadless = await waitUntil(() => starts('claude').length === 2, 10000);
      const tookMs = Date.now() - backToChat;
      check('a terminal slow to exit is ended before the headless agent starts', resumedHeadless && ptyGone(0),
        `${tookMs} ms, terminal gone: ${ptyGone(0)}, ${resumedHeadless ? 'started' : await lateness(() => starts('claude').length === 2, backToChat)}`);
      if (lingerBefore === undefined) delete process.env.PAPYR_E2E_SHELL_EXIT_MS;
      else process.env.PAPYR_E2E_SHELL_EXIT_MS = lingerBefore;
      check('the first message resumes the terminal\'s session headless', resumedHeadless
        && resumes(starts('claude')[1], session), `${tookMs} ms :: ${JSON.stringify(starts('claude')[1])}`);
      check('the log marks once where the chat went on from the terminal', await js(`[...document.querySelectorAll('#chat-log .chat-divider')].filter((x) => x.textContent === 'Continued from the terminal').length`) === 1);
      check('the view is remembered as chat', config.uiFor('library').assistantView === 'chat');
      check('a follow-up after the terminal is a new reply, earlier ones unchanged', await waitFor(`(() => { const r = ${lastReply};
        return !r.classList.contains('streaming') && !!r.querySelector('.md .katex')
          && r.previousElementSibling?.classList.contains('user'); })()`, 8000)
        && JSON.stringify((await agentTexts()).slice(0, repliesBefore.length)) === JSON.stringify(repliesBefore)
        && (await agentTexts()).length === repliesBefore.length + 1, JSON.stringify(await agentTexts()));
      await ready();

      // Terminal and straight back to Chat: the terminal never starts, and
      // the chat comes back on its own conversation.
      const ownSession = sessions.byContents(win.webContents).chat.sessionId();
      const ptyBeforeFlip = ptyCmds().length;
      const startsBeforeFlip = starts('claude').length;
      const flipPty = sessions.byContents(win.webContents).pty;
      const realPtyStart = flipPty.start;
      let terminalLaunches = 0;
      flipPty.start = (...args) => { terminalLaunches += 1; return realPtyStart.apply(flipPty, args); };
      const flipAt = Date.now();
      await js(`document.getElementById('view-term').click(); document.getElementById('view-chat').click();`);
      const flipStarted = await waitUntil(() => starts('claude').length === startsBeforeFlip + 1);
      const flipReady = flipStarted && await ready();
      const flipInChat = await js(`document.getElementById('term-pane').classList.contains('view-chat')`);
      check('Terminal then Chat at once starts no terminal and keeps the conversation', flipStarted && flipReady && terminalLaunches === 0
        && ptyCmds().length === ptyBeforeFlip && resumes(starts('claude')[startsBeforeFlip], ownSession) && flipInChat,
      `${flipStarted ? 'started' : await lateness(() => starts('claude').length === startsBeforeFlip + 1, flipAt)} :: ready ${flipReady} (${await status()}) :: chat view ${flipInChat}`
        + ` :: ${terminalLaunches} terminal launches :: ${ownSession} :: ${JSON.stringify(starts('claude')[startsBeforeFlip] || null)}`);
      flipPty.start = realPtyStart;

      // New chat: a fresh conversation and an empty log. Terminal chosen
      // before the new chat is ready opens fresh too, not the old one.
      const ptyBeforeNew = ptyCmds().length;
      await js(`document.getElementById('chat-new').click(); document.getElementById('view-term').click();`);
      const newTerm = await waitUntil(() => ptyCmds().length === ptyBeforeNew + 1) && ptyCmds()[ptyBeforeNew];
      check('Terminal right after New chat opens a fresh conversation', Boolean(newTerm) && Boolean(ownSession)
        && !newTerm.includes(ownSession) && / claude$/.test(newTerm), `${ownSession} :: ${newTerm}`);
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      check('New chat clears the log', await js(`document.querySelectorAll('#chat-log .msg').length === 0`));
      await say('Read paper.md');
      check('New chat starts a fresh conversation', await waitUntil(() => starts('claude').length === 4)
        && !starts('claude')[3].args.some((a) => a.startsWith('--resume')), JSON.stringify(starts('claude')[3]));
      await ready();

      // A request left open when its chat ends can no longer be answered.
      setMode('supersede');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 5);
      await ready();
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      const oldId = await js(`document.querySelector('.approval:not(.resolved)').dataset.id`);
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 6);
      await ready();
      // The new chat replays the same request, under the same id the agent
      // gave it: only the chat it belongs to tells the two apart.
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      const lateAnswer = await js(`window.papyr.chat.answer(${JSON.stringify(oldId)}, 'allow')`);
      const newPid = starts('claude').slice(-1)[0].pid;
      check('a request from an ended chat cannot be answered', lateAnswer && lateAnswer.ok === false
        && !readLog('claude').some((e) => e.pid === newPid && e.in && e.in.type === 'control_response')
        && await js(`!!document.querySelector('.approval:not(.resolved)')`), JSON.stringify(lateAnswer));

      // Two messages sent during one request: the first is taken, the second
      // refused rather than lost.
      const both = await js(`Promise.all([window.papyr.chat.send('one', {}), window.papyr.chat.send('two', {})])`);
      check('a second message while one waits is refused, not dropped', both[0].ok === true && both[1].ok === false, JSON.stringify(both));
      await waitUntil(() => userLines('claude').slice(-1)[0] === 'one');
      await ready();

      // Sending while a request waits declines it and sends the message.
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 7);
      await ready();
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      await say('Actually, just tell me briefly');
      check('a message sent during a request declines it', await waitFor(`(() => { const c = [...document.querySelectorAll('.approval')].pop();
        return c.classList.contains('denied') && c.querySelector('.approval-outcome').textContent === 'Declined: you sent a new message'; })()`));
      check('the new message goes out after the reply stops', await waitUntil(() => userLines('claude').slice(-1)[0] === 'Actually, just tell me briefly')
        && await waitFor(`${lastReply}.querySelector('.md').textContent.trim() === 'Sure, here is the short version.'`),
      await js(`${lastReply}.querySelector('.md').textContent`));
      await ready();

      // Claude's question form is answered as unanswered, never as allowed.
      setMode('question');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 8);
      await ready();
      await say('Summarize it');
      check('a question form is not approved and shows no request', await waitUntil(() => answers('claude').slice(-1)[0]?.behavior === 'deny'
        && /not answered/.test(answers('claude').slice(-1)[0]?.message || ''))
        && await waitFor(`${lastReply}.querySelector('.md').textContent.includes('Which section')`)
        && await js(`document.querySelectorAll('#chat-log .approval').length === 0`), JSON.stringify(answers('claude').slice(-1)));
      await ready();

      // Signed out: the notice and Open terminal stay after the turn ends.
      setMode('signed-out');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 9);
      await ready();
      await say('Hello');
      await waitFor(`!document.getElementById('chat-notice').hidden`);
      await sleep(600);
      check('a signed-out Claude keeps its notice and Open terminal', await js(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.textContent.includes('Claude is not signed in') && !document.getElementById('chat-notice-terminal').hidden
          && document.getElementById('term-status').textContent === 'Stopped'; })()`), await status());
      setMode('');

      // A message sent during a request waits for the reply to stop; when the
      // chat stops first (here the terminal takes over), the message never
      // went out and comes back to the composer with its quote.
      setMode('supersede');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 10);
      await ready();
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      await js(`window.postMessage({ type: 'papyr-quote', text: 'hidden patches', page: 1 }, '*')`);
      await waitFor(`document.querySelectorAll('#chat-chips .chip').length === 1`);
      const queuedPid = starts('claude').slice(-1)[0].pid;
      await js(`(() => {
        const box = document.getElementById('chat-input');
        box.focus();
        box.value = 'Queued words';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        document.getElementById('view-term').click();
      })()`);
      check('a waiting message the chat never sent comes back with its quote', await waitFor(`document.getElementById('chat-input').value === 'Queued words'
        && document.querySelectorAll('#chat-chips .chip').length === 1
        && ![...document.querySelectorAll('#chat-log .msg.user')].some((m) => m.textContent.includes('Queued words'))`)
        && !readLog('claude').some((e) => e.pid === queuedPid && e.in && e.in.type === 'user' && String(e.in.message.content).includes('Queued words')),
      await js(`document.getElementById('chat-input').value + ' :: ' + document.querySelectorAll('#chat-chips .chip').length`));
      await waitUntil(() => sessions.byContents(win.webContents).pty.isRunning());
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#chat-chips .chip-remove')?.click(); })()`);

      // The same, with a newer draft typed while the message waits: the
      // draft stays as it is, and the unsent message stays in the log with
      // its own quote, marked as not sent.
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 11);
      await ready();
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      await js(`window.postMessage({ type: 'papyr-quote', text: 'hidden patches', page: 1 }, '*')`);
      await waitFor(`document.querySelectorAll('#chat-chips .chip').length === 1`);
      const draftPid = starts('claude').slice(-1)[0].pid;
      await js(`(() => {
        const box = document.getElementById('chat-input');
        box.focus();
        box.value = 'Queued again';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        box.value = 'Newer draft';
        box.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('view-term').click();
      })()`);
      check('a waiting message never sent beside a newer draft stays in the log with its quote', await waitFor(`(() => {
        const m = [...document.querySelectorAll('#chat-log .msg.user')].find((x) => x.textContent.includes('Queued again'));
        return !!m && m.classList.contains('unsent') && m.textContent.includes('Not sent') && m.textContent.includes('hidden patches')
          && document.getElementById('chat-input').value === 'Newer draft' && document.querySelectorAll('#chat-chips .chip').length === 0; })()`)
        && !readLog('claude').some((e) => e.pid === draftPid && e.in && e.in.type === 'user' && String(e.in.message.content).includes('Queued again')),
      await js(`document.getElementById('chat-input').value + ' :: ' + document.querySelectorAll('#chat-chips .chip').length`));
      await waitUntil(() => sessions.byContents(win.webContents).pty.isRunning());
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);

      // A notebook edit request says which cell it acts on and how.
      setMode('notebook');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').slice(-1)[0].mode === 'notebook');
      await ready();
      await say('Add a cell that prints the ratio');
      check('a notebook request names its cell and the kind of edit', await waitFor(`(() => {
        const d = document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '';
        return d.includes('/tmp/papyr-fixture/analysis.ipynb') && d.includes('Insert a new code cell after cell c2') && d.includes('print(mask_ratio)'); })()`),
      await js(`document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent`));
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="deny"]').click()`);
      await ready();

      // A request after a preamble taller than the log keeps its choices in view.
      setMode('preamble');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').slice(-1)[0].mode === 'preamble');
      await ready();
      await say('Explain the method, then write notes.md');
      check('a request after a long preamble shows its choices in the log', await waitFor(`(() => {
        const b = document.querySelector('.approval:not(.resolved) button[data-choice="allow"]');
        if (!b) return false;
        const log = document.getElementById('chat-log').getBoundingClientRect(), r = b.getBoundingClientRect();
        return document.getElementById('chat-log').scrollHeight > document.getElementById('chat-log').clientHeight * 2
          && r.top >= log.top && r.bottom <= log.bottom; })()`, 8000),
      await js(`(() => { const b = document.querySelector('.approval:not(.resolved) button'); const l = document.getElementById('chat-log');
        return JSON.stringify({ button: b && b.getBoundingClientRect().toJSON(), log: l.getBoundingClientRect().toJSON(), sh: l.scrollHeight, st: l.scrollTop }); })()`));
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="allow"]').click()`);
      check('the answered request then sits above the reply text', await waitFor(`(() => { const r = ${lastReply};
        const c = r.querySelector('.approval.resolved');
        return !!c && r.querySelector('.md').textContent.includes('Wrote notes.md')
          && !!(c.compareDocumentPosition(r.querySelector('.md')) & Node.DOCUMENT_POSITION_FOLLOWING); })()`, 8000),
      await js(`${lastReply}?.textContent`));
      await ready();
      setMode('');

      // A session recorded from the real claude replays the same way.
      setMode('recorded');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').slice(-1)[0].mode === 'recorded');
      await ready();
      await say('Read paper.md and state its loss as a LaTeX formula, then explain it in two sentences.');
      check('a recorded Claude reply renders its math and reads once', await waitFor(`(() => { const r = ${lastReply};
        const t = r && r.querySelector('.md').textContent;
        return !!r && !r.classList.contains('streaming') && !!r.querySelector('.md .katex-display')
          && t.split('Visible patches contribute nothing').length === 2; })()`, 8000), await js(`${lastReply}?.textContent`));
      await ready();
      // The recorded requests, as the real claude sent them: the answer must
      // go to that request, with its input unchanged.
      const recorded = fs.readFileSync(path.join(STANDINS, 'fixtures', 'claude-recorded.jsonl'), 'utf8').split('\n').filter(Boolean)
        .map((l) => JSON.parse(l)).filter((l) => l.d === 'out' && l.m.type === 'control_request' && l.m.request.subtype === 'can_use_tool').map((l) => l.m);
      const recordedPid = starts('claude').slice(-1)[0].pid;
      const answerTo = (req) => readLog('claude').filter((e) => e.pid === recordedPid && e.in && e.in.type === 'control_response'
        && e.in.response.request_id === req.request_id).map((e) => e.in.response.response)[0];
      await say('Create a file named summary.md in this folder containing one line: "MAE masks 75% of patches."');
      check('a recorded Claude edit asks first, naming the file', await waitFor(`(document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '').includes('/tmp/papyr-fixture/summary.md')`),
        await js(`document.querySelector('.approval:not(.resolved)')?.textContent`));
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="allow"]').click()`);
      check('the recorded request is answered allow with the input it asked for', await waitUntil(() => !!answerTo(recorded[0]))
        && answerTo(recorded[0]).behavior === 'allow' && JSON.stringify(answerTo(recorded[0]).updatedInput) === JSON.stringify(recorded[0].request.input),
      JSON.stringify(answerTo(recorded[0])));
      check('the recorded Claude reply follows the allowed edit', await waitFor(`${lastReply}.querySelector('.md').textContent.includes('I created summary.md')`, 8000),
        await js(`${lastReply}?.textContent`));
      check('the answered request sits above the reply text that followed it', await js(`(() => { const r = ${lastReply};
        const c = r.querySelector('.approval.resolved');
        return !!c && !!(c.compareDocumentPosition(r.querySelector('.md')) & Node.DOCUMENT_POSITION_FOLLOWING); })()`));
      check('a bare file name in a reply stays text while a full address links', await js(`(() => {
        const d = document.createElement('div'); d.innerHTML = Markdown.renderReply('Saw summary.md and AGENTS.md; see https://arxiv.org/abs/2111.06377');
        return JSON.stringify([...d.querySelectorAll('a')].map((a) => a.getAttribute('href'))); })()`) === '["https://arxiv.org/abs/2111.06377"]',
        await js(`Markdown.renderReply('Saw summary.md and AGENTS.md; see https://arxiv.org/abs/2111.06377')`));
      await ready();
      await say('Create a file named extra.md in this folder containing one line: "extra".');
      await waitFor(`(document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '').includes('/tmp/papyr-fixture/extra.md')`);
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="deny"]').click()`);
      check('the second recorded request is answered deny', await waitUntil(() => !!answerTo(recorded[1])) && answerTo(recorded[1]).behavior === 'deny',
        JSON.stringify(answerTo(recorded[1])));
      await ready();
      // Stopped part way, the real claude ends the turn with an execution
      // error naming the interrupt; the chat shows it as stopped.
      await say('Without using any tools, write a 600-word essay on why masking ratios differ between images and text.');
      await waitFor(`(() => { const r = ${lastReply}; return r.classList.contains('streaming') && r.querySelector('.md').textContent.length > 0; })()`, 8000);
      await press('Escape');
      check('a recorded stopped reply shows as stopped, not as an error', await waitFor(`(() => { const r = ${lastReply};
        const f = r.querySelector('.msg-foot');
        return !r.classList.contains('streaming') && f.textContent.startsWith('Stopped.') && !f.classList.contains('error'); })()`, 8000) && await ready(),
      await js(`${lastReply}.querySelector('.msg-foot').textContent`));
      setMode('');

      // Codex, through the same pane.
      await js(`document.getElementById('assistant-switch').click()`);
      await js(`document.getElementById('assistant-confirm-yes').click()`);
      check('switching to Codex starts codex app-server', await waitUntil(() => starts('codex').length === 1)
        && starts('codex')[0].args.join(' ') === 'app-server', JSON.stringify(starts('codex')[0]));
      await ready();
      check('Codex is asked for no approval policy or sandbox', !readLog('codex').some((e) => e.in && e.in.params
        && ('approvalPolicy' in e.in.params || 'sandbox' in e.in.params)));
      // Codex applies its own folder rules to the folder it runs in: Papyr
      // names no folder for the thread and starts Codex in the library.
      const threadStart = libraryLog('codex').find((e) => e.in && e.in.method === 'thread/start');
      check('the Codex thread starts in the library folder without naming one', !!threadStart && !('cwd' in (threadStart.in.params || {}))
        && starts('codex')[0].cwd === libraryDir, JSON.stringify(threadStart && threadStart.in.params));
      await say('Read paper.md');
      check('a failed step is counted as failed, not done', await waitFor(`(() => { const r = ${lastReply};
        return !!r && /^Ran 1 command · failed 1 · \\d+ s$/.test(r.querySelector('.sum').textContent) && !!r.querySelector('.md .katex'); })()`, 8000),
      await js(`${lastReply}?.querySelector('.sum')?.textContent`));
      await ready();
      await say('Create summary.md');
      check('a Codex approval shows Codex\'s own choices', await waitFor(`(() => {
        const card = document.querySelector('.approval:not(.resolved)');
        return !!card && [...card.querySelectorAll('button')].map((b) => b.textContent).join('|') === 'Accept|Accept for this session|Decline';
      })()`));
      check('a Codex edit request shows the file and its diff', await js(`(() => {
        const d = document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '';
        return d.includes('Create /tmp/papyr-fixture/summary.md') && d.includes('summary.md line'); })()`),
      await js(`document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent`));
      await capture('chat-codex-approval-light-1440');
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="accept"]').click()`);
      check('Accept answers Codex with accept', await waitUntil(() => readLog('codex').some((e) => e.in && e.in.result && e.in.result.decision === 'accept')));
      await ready();

      // Codex hands off too: the Send button routes a terminal command, and
      // Chat resumes the thread, with a follow-up as a new reply.
      const thread = sessions.byContents(win.webContents).chat.sessionId();
      const codexReplies = await agentTexts();
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = '/config'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const ptyBeforeCodex = ptyCmds().length;
      await js(`document.getElementById('chat-send').click()`);
      check('Send opens the terminal for a terminal command, on the Codex thread', await waitUntil(() => ptyCmds().length === ptyBeforeCodex + 1)
        && ptyCmds()[ptyBeforeCodex].includes(` codex --no-daemon resume ${thread}`), `${thread} :: ${ptyCmds().slice(-1)}`);
      setMode('resumed');
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await say('Continue');
      check('the first message resumes the Codex thread', await waitUntil(() => libraryLog('codex').some((e) => e.in && e.in.method === 'thread/resume' && e.in.params.threadId === thread)));
      check('a Codex follow-up after the terminal is a new reply', await waitFor(`${lastReply}.querySelector('.md').textContent.trim() === 'Picking up where the terminal left off.'`)
        && JSON.stringify((await agentTexts()).slice(0, codexReplies.length)) === JSON.stringify(codexReplies), JSON.stringify(await agentTexts()));
      await ready();

      // A thread that cannot be resumed says so, and Restart tries it again.
      await js(`document.getElementById('view-term').click()`);
      await waitUntil(() => ptyCmds().length === ptyBeforeCodex + 2);
      setMode('resume-fails');
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await say('Go on');
      check('a failed resume says so instead of starting a new thread', await waitFor(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.textContent.includes('could not continue the conversation')
          && document.getElementById('term-status').textContent === 'Stopped'; })()`)
        && !readLog('codex').some((e) => e.pid === starts('codex').slice(-1)[0].pid && e.in && e.in.method === 'thread/start'),
      await js(`document.getElementById('chat-notice').textContent`));
      setMode('resumed');
      const resumesBefore = libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/resume').length;
      await js(`document.getElementById('term-restart').click()`);
      check('Restart tries the same thread again', await waitUntil(() => libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/resume').length === resumesBefore + 1)
        && libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/resume').pop().in.params.threadId === thread && await ready());

      // Esc before Codex has named the turn still stops it once it does.
      setMode('late-turn');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => libraryLog('codex').filter((e) => e.in && e.in.method === 'thread/start').length >= 1
        && starts('codex').slice(-1)[0].mode === 'late-turn');
      await ready();
      const latePid = starts('codex').slice(-1)[0].pid;
      await js(`window.papyr.chat.send('Go on', {}).then(() => window.papyr.chat.interrupt())`);
      check('Esc before the turn has an id stops it when the id arrives', await waitUntil(() => readLog('codex').some((e) => e.pid === latePid && e.in && e.in.method === 'turn/interrupt' && e.in.params.turnId === 't10'))
        && await ready(), JSON.stringify({ methods: readLog('codex').filter((e) => e.pid === latePid && e.in).map((e) => e.in.method) }));
      setMode('');

      // Straight to the terminal from a new chat: the new thread has no turn
      // to resume yet, so the terminal starts fresh.
      const startsBeforeEmpty = starts('codex').length;
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('codex').length === startsBeforeEmpty + 1);
      await ready();
      const ptyBeforeEmpty = ptyCmds().length;
      await js(`document.getElementById('view-term').click()`);
      check('Terminal right after New chat starts Codex fresh, not on an empty thread', await waitUntil(() => ptyCmds().length === ptyBeforeEmpty + 1)
        && / codex --no-daemon$/.test(ptyCmds()[ptyBeforeEmpty]), ptyCmds()[ptyBeforeEmpty]);
      await js(`document.getElementById('view-chat').click()`);
      await ready();

      // Nor after a first message Codex refused: the thread still has no turn.
      setMode('rejected');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('codex').slice(-1)[0].mode === 'rejected');
      await ready();
      const rejectedPid = starts('codex').slice(-1)[0].pid;
      await say('Go on');
      await waitUntil(() => readLog('codex').some((e) => e.pid === rejectedPid && e.in && e.in.method === 'turn/start'));
      await ready();
      setMode('');
      const ptyBeforeRejected = ptyCmds().length;
      await js(`document.getElementById('view-term').click()`);
      check('Terminal after a refused first message starts Codex fresh', await waitUntil(() => ptyCmds().length === ptyBeforeRejected + 1)
        && / codex --no-daemon$/.test(ptyCmds()[ptyBeforeRejected]), ptyCmds()[ptyBeforeRejected]);
      await js(`document.getElementById('view-chat').click()`);
      await ready();

      // An edit that also moves its file says where it goes.
      setMode('move');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('codex').slice(-1)[0].mode === 'move');
      await ready();
      const movePid = starts('codex').slice(-1)[0].pid;
      await say('Archive the notes');
      check('a Codex edit that moves a file shows where it goes', await waitFor(`(document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent || '')
        .includes('Change /tmp/papyr-fixture/notes.md → /tmp/papyr-fixture/archive/notes.md')`),
      await js(`document.querySelector('.approval:not(.resolved) .approval-detail')?.textContent`));
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="decline"]').click()`);
      check('Decline answers Codex with decline', await waitUntil(() => readLog('codex').some((e) => e.pid === movePid && e.in && e.in.id === 110
        && e.in.result && e.in.result.decision === 'decline')) && await ready());
      setMode('');

      // A session recorded from the real codex: its \[…\] math renders, and
      // a command it ran without asking shows as a step.
      setMode('recorded');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('codex').slice(-1)[0].mode === 'recorded');
      await ready();
      await say('Read paper.md and state its loss as a LaTeX formula, then explain it in two sentences.');
      check('a recorded Codex reply renders its bracketed math', await waitFor(`(() => { const r = ${lastReply};
        return !!r && !r.classList.contains('streaming') && !!r.querySelector('.md .katex-display') && !!r.querySelector('.md .katex:not(.katex-display .katex)')
          && !r.querySelector('.md').textContent.includes('\\\\['); })()`, 8000), await js(`${lastReply}?.textContent`));
      await ready();
      await say('Create a file named summary.md in this folder containing one line: "MAE masks 75% of patches."');
      check('a recorded Codex command shows as a step of its reply', await waitFor(`(() => { const r = ${lastReply};
        return !!r && !r.classList.contains('streaming') && /Ran 1 command/.test(r.querySelector('.sum')?.textContent || '')
          && r.querySelector('.md').textContent.includes('Created summary.md'); })()`, 8000), await js(`${lastReply}?.textContent`));
      await ready();
      setMode('');

      // A signed-out agent: a notice with the terminal one click away.
      setMode('signed-out');
      await js(`document.getElementById('chat-new').click()`);
      check('a signed-out agent shows a notice with Open terminal', await waitFor(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.textContent.includes('Codex is not signed in') && !document.getElementById('chat-notice-terminal').hidden; })()`));
      await setTheme('dark');
      await capture('chat-signed-out-dark-1440');
      await setTheme('light');
      setMode('');

      // A missing agent: the same notice, and Open terminal opens it.
      locate.setForTests({ path: process.env.PATH, bins: { claude: path.join(STANDINS, 'claude'), codex: null } });
      await js(`document.getElementById('chat-new').click()`);
      check('a missing agent shows a notice', await waitFor(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.textContent.includes('Codex is not installed'); })()`));
      const before = ptyCmds().length;
      await js(`document.getElementById('chat-notice-terminal').click()`);
      check('Open terminal opens the terminal view', await waitUntil(() => ptyCmds().length === before + 1)
        && await js(`document.getElementById('term-pane').classList.contains('view-term')`));
      locate.setForTests(null);

      // The workspace window has its own view, chat by default.
      const ws = sessions.byKind('workspace');
      check('the workspace window opens in chat view', !!ws && await ws.win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 60 && !document.getElementById('term-pane').classList.contains('view-chat'); i++) await new Promise((r) => setTimeout(r, 100));
        return document.getElementById('term-pane').classList.contains('view-chat') && document.getElementById('chat-input').placeholder === 'Ask Claude';
      })()`, true));
      check('the workspace folder is asked about separately', !!ws && await ws.win.webContents.executeJavaScript(`!document.getElementById('chat-notice-trust').hidden`, true)
        && starts('claude', fs.realpathSync(ws.folder)).length === 0);
      // Terminal work in that folder, then a message in Chat: the trust prompt
      // holds the terminal's conversation through a Restart, and the yes
      // resumes it, with the message still in the box.
      const wsDir = fs.realpathSync(ws.folder);
      const wsJs = (code) => ws.win.webContents.executeJavaScript(code, true);
      const wsUntil = (cond) => wsJs(`(async () => {
        for (let i = 0; i < 60 && !(${cond}); i++) await new Promise((r) => setTimeout(r, 100));
        return ${cond}; })()`);
      const ptyBeforeWs = ptyCmds().length;
      await wsJs(`document.getElementById('view-term').click()`);
      await waitUntil(() => ptyCmds().length === ptyBeforeWs + 1);
      // what the terminal's claude leaves: its session, saved under this folder
      const termSession = 'c3d4e5f6-0000-4000-8000-000000000009';
      const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', wsDir.replace(/[^a-zA-Z0-9]/g, '-'));
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, `${termSession}.jsonl`), `${JSON.stringify({
        type: 'user', sessionId: termSession, cwd: wsDir, uuid: '11111111-0000-4000-8000-000000000001', parentUuid: null,
        timestamp: new Date().toISOString(), message: { role: 'user', content: 'q from the terminal' },
      })}\n`);
      await wsJs(`document.getElementById('view-chat').click()`);
      const wsLooked = await wsUntil(`[...document.querySelectorAll('#chat-log .msg.user')].some((n) => n.textContent === 'q from the terminal')`)
        && ws.pty.isRunning() && await wsJs(`document.getElementById('chat-notice').hidden`);
      await wsJs(`(() => { const box = document.getElementById('chat-input'); box.value = 'keep this draft'; box.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('chat-send').click(); })()`);
      const wsAsked = await wsUntil(`!document.getElementById('chat-notice').hidden && document.getElementById('chat-notice').dataset.kind === 'trust'`);
      await wsJs(`document.getElementById('term-restart').click()`);
      const wsAskedAgain = await wsUntil(`!document.getElementById('chat-notice').hidden && document.getElementById('chat-notice').dataset.kind === 'trust'`);
      await wsJs(`document.getElementById('chat-notice-trust').click()`);
      check('a yes after Terminal work and a Restart resumes the terminal\'s conversation', wsLooked && wsAsked && wsAskedAgain && await waitUntil(() => starts('claude', wsDir).length === 1)
        && resumes(starts('claude', wsDir)[0], termSession), `looked ${wsLooked} :: ${JSON.stringify(starts('claude', wsDir)[0])}`);
      check('a message the trust prompt stopped stays in the box', await wsJs(`document.getElementById('chat-input').value`) === 'keep this draft',
        await wsJs(`document.getElementById('chat-input').value`));
      await wsUntil(`document.getElementById('term-status').textContent === 'Ready'`);
      // Terminal chosen while a yes is on its way stays chosen: the yes is
      // kept, and no chat starts behind the terminal. (The folder is taken
      // off the in-memory trusted list to bring the prompt back.)
      config.get().trustedFolders = config.get().trustedFolders.filter((f) => f !== wsDir);
      await wsJs(`document.getElementById('chat-new').click()`);
      const wsAskedFresh = await wsUntil(`!document.getElementById('chat-notice').hidden && document.getElementById('chat-notice').dataset.kind === 'trust'`);
      const wsStartsBefore = starts('claude', wsDir).length;
      await wsJs(`document.getElementById('chat-notice-trust').click(); document.getElementById('view-term').click();`);
      const wsTermUp = await waitUntil(() => ws.pty.isRunning());
      const wsLateChat = await waitUntil(() => starts('claude', wsDir).length > wsStartsBefore || !ws.pty.isRunning(), 2500);
      check('Terminal chosen while a yes is on its way stays in control', wsAskedFresh && wsTermUp && !wsLateChat && config.isTrustedFolder(wsDir)
        && await wsJs(`document.getElementById('term-pane').classList.contains('view-term')`),
      `asked ${wsAskedFresh} :: terminal ${wsTermUp}, running ${ws.pty.isRunning()} :: chat starts ${starts('claude', wsDir).length - wsStartsBefore} :: trusted ${config.isTrustedFolder(wsDir)}`);
      await wsJs(`document.getElementById('view-chat').click()`);
      await wsUntil(`document.getElementById('term-status').textContent === 'Ready'`);
      check('each kind of window remembers its own view', config.uiFor('library').assistantView === 'terminal'
        && (config.uiFor('workspace').assistantView || 'chat') === 'chat');
    } else {
      // Second launch, same config: the terminal view was remembered, and the
      // assistant is still Codex, chosen in the first launch.
      check('the remembered terminal view opens at launch', await waitFor(`document.getElementById('term-pane').classList.contains('view-term')`)
        && await waitUntil(() => ptyCmds().length === 1), ptyCmds().join(' | '));
      check('a launch starts the terminal fresh, not resumed', / codex --no-daemon$/.test(ptyCmds()[0] || ''), ptyCmds()[0]);
      check('no headless agent runs in terminal view', starts('codex').length === 0);
      const ws = sessions.byKind('workspace');
      check('the workspace window still opens in chat view', !!ws && await ws.win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 60 && !document.getElementById('term-pane').classList.contains('view-chat'); i++) await new Promise((r) => setTimeout(r, 100));
        return document.getElementById('term-pane').classList.contains('view-chat');
      })()`, true));
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      check('the relaunched chat is empty', await js(`document.querySelectorAll('#chat-log .msg').length === 0`));
      const toChat = Date.now();
      await say('Read paper.md');
      check('Chat after an untouched terminal starts a fresh thread', await waitUntil(() => starts('codex').length === 1)
        && await waitUntil(() => libraryLog('codex').some((e) => e.in && e.in.method === 'thread/start'))
        && !libraryLog('codex').some((e) => e.in && e.in.method === 'thread/resume'),
      `${Date.now() - toChat} ms, terminal gone: ${ptyGone(0)}, ${starts('codex').length ? 'started' : await lateness(() => starts('codex').length === 1, toChat)} :: ${JSON.stringify(libraryLog('codex').map((e) => e.in && e.in.method).filter(Boolean))}`);
      check('answer font follows the serif setting', await js(`document.getElementById('chat').classList.contains('font-serif')`));
      check('every-step setting lists each step without a summary line', await waitFor(`(() => { const r = ${lastReply};
        const s = r && r.querySelector('details.steps');
        return !!s && s.open && getComputedStyle(s.querySelector('summary')).display === 'none' && s.querySelectorAll('.step').length === 2; })()`, 8000));
      check('serif answers use the note\'s serif face', await js(`getComputedStyle(${lastReply}.querySelector('.md')).fontFamily.includes('Georgia')`));
      await ready();
      win.setContentSize(1024, 700);
      await capture('chat-every-step-serif-light-1024');
      win.setContentSize(1440, 860);

      // An assistant change ends the Codex conversation: Terminal chosen at
      // once opens Claude fresh. The handoff start that click sends is
      // usually outdated by the restart before it runs, so this check sees
      // the user's path, not the cleared session alone.
      const codexThread = sessions.byContents(win.webContents).chat.sessionId();
      const ptyBeforeSwitch = ptyCmds().length;
      await js(`document.getElementById('assistant-switch').click()`);
      await js(`document.getElementById('assistant-confirm-yes').click(); document.getElementById('view-term').click();`);
      const termAfterSwitch = await waitUntil(() => ptyCmds().length > ptyBeforeSwitch) && await waitUntil(() => sessions.byContents(win.webContents).pty.isRunning());
      const switchCmds = ptyCmds().slice(ptyBeforeSwitch);
      check('Terminal right after an assistant change opens the new assistant fresh', Boolean(codexThread) && termAfterSwitch
        && !switchCmds.some((c) => c.includes(codexThread)) && / claude$/.test(switchCmds[switchCmds.length - 1] || ''), `${codexThread} :: ${JSON.stringify(switchCmds)}`);

      // The library folder was trusted in the first launch: Claude starts
      // there without asking again.
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await say('Read paper.md');
      check('a trusted folder is not asked about again after a relaunch', await waitUntil(() => starts('claude').length === 1)
        && await ready() && await js(`document.getElementById('chat-notice').hidden`), await status());

      // Restart in Terminal starts a new terminal once the old one has
      // exited; choosing Chat in that time wins, and no terminal starts.
      const lingerWas = process.env.PAPYR_E2E_SHELL_EXIT_MS;
      process.env.PAPYR_E2E_SHELL_EXIT_MS = '1500'; // read by the shell as it starts
      await js(`document.getElementById('view-term').click()`);
      const ptyBeforeRestart = ptyCmds().length + 1;
      await waitUntil(() => ptyCmds().length === ptyBeforeRestart);
      const claudeBeforeRestart = starts('claude').length;
      await js(`document.getElementById('term-restart').click(); document.getElementById('view-chat').click();`);
      const chatStarted = await waitUntil(() => starts('claude').length === claudeBeforeRestart + 1, 8000) && await ready();
      const own = sessions.byContents(win.webContents);
      const strayTerminal = await waitUntil(() => own.pty.isRunning() || ptyCmds().length > ptyBeforeRestart || !own.chat.isRunning(), 3000);
      check('Chat chosen while a restart waits keeps the chat and starts no terminal', chatStarted && !strayTerminal
        && await js(`document.getElementById('term-pane').classList.contains('view-chat')`),
      `${chatStarted} :: pty running ${own.pty.isRunning()} :: terminals ${ptyCmds().length} :: chat running ${own.chat.isRunning()}`);
      if (lingerWas === undefined) delete process.env.PAPYR_E2E_SHELL_EXIT_MS;
      else process.env.PAPYR_E2E_SHELL_EXIT_MS = lingerWas;

      // Once a terminal has ended, any key starts a fresh one, as Restart
      // does, so Chat afterwards shows none of the earlier conversation.
      await say('Read paper.md');
      await waitFor(`!!document.querySelector('#chat-log .msg.user')`);
      await ready();
      const chatBeforeKey = own.chat.sessionId();
      const ptyBeforeKey = ptyCmds().length;
      await js(`document.getElementById('view-term').click()`);
      const keyTerm = await waitUntil(() => ptyCmds().length === ptyBeforeKey + 1 && own.pty.isRunning());
      const logBeforeKey = await js(`document.getElementById('chat-log').childElementCount`);
      fs.writeFileSync(`${ptyLog}.stop.${ptyCmds()[ptyBeforeKey].split(' ')[0]}`, ''); // the stand-in exits on its own
      const ended = await waitFor(`/^Exited/.test(document.getElementById('term-status').textContent)`, 4000);
      await js(`document.querySelector('#term textarea').focus()`);
      win.webContents.sendInputEvent({ type: 'char', keyCode: 'x' });
      const keyRestarted = await waitUntil(() => ptyCmds().length === ptyBeforeKey + 2 && own.pty.isRunning());
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      const logAfterKey = await js(`document.getElementById('chat-log').childElementCount`);
      check('a key after the terminal ends starts fresh, as Restart does', keyTerm && ended && keyRestarted && logBeforeKey > 0 && logAfterKey === 0,
        `terminal ${keyTerm}, ended ${ended}, restarted ${keyRestarted} :: chat entries ${logBeforeKey} before, ${logAfterKey} after`);
      // The fresh terminal's conversation goes on in the chat, never the
      // chat's from before it.
      const claudeBeforeKeyChat = starts('claude').length;
      await say('Read paper.md');
      const keyChat = await waitUntil(() => starts('claude').length === claudeBeforeKeyChat + 1) && starts('claude')[claudeBeforeKeyChat];
      check('a message after a fresh terminal never resumes the earlier chat', Boolean(chatBeforeKey) && Boolean(keyChat) && !resumes(keyChat, chatBeforeKey),
        `${chatBeforeKey} :: ${JSON.stringify(keyChat)}`);

      // From a terminal resuming a known conversation: Chat, New chat and
      // Terminal again before that terminal has exited. New chat ends the
      // conversation, so neither the new terminal nor the next chat resumes it.
      await waitFor(`!!document.querySelector('#chat-log .msg.user')`);
      await ready();
      const known = own.chat.sessionId();
      const ptyBeforeNewFlip = ptyCmds().length;
      await js(`document.getElementById('view-term').click()`);
      const resumedTerm = await waitUntil(() => ptyCmds().length === ptyBeforeNewFlip + 1 && own.pty.isRunning())
        && ptyCmds()[ptyBeforeNewFlip].includes(known);
      await js(`document.getElementById('view-chat').click(); document.getElementById('chat-new').click(); document.getElementById('view-term').click();`);
      const freshTerm = await waitUntil(() => ptyCmds().length === ptyBeforeNewFlip + 2) && ptyCmds()[ptyBeforeNewFlip + 1];
      check('Terminal after Chat and New chat from a resumed terminal opens fresh', Boolean(known) && resumedTerm && Boolean(freshTerm)
        && !freshTerm.includes(known) && / claude$/.test(freshTerm), `${known} :: resumed first ${resumedTerm} :: ${freshTerm}`);
      await waitUntil(() => own.pty.isRunning());
      const claudeBeforeNextChat = starts('claude').length;
      await js(`document.getElementById('view-chat').click()`);
      await ready();
      await say('Read paper.md');
      const nextChat = await waitUntil(() => starts('claude').length === claudeBeforeNextChat + 1) && starts('claude')[claudeBeforeNextChat];
      check('the next Chat after that New chat does not resume the ended conversation', Boolean(nextChat) && !resumes(nextChat, known),
        `${known} :: ${JSON.stringify(nextChat)}`);
      await ready();
    }
  } catch (err) {
    check('chat suite ran without throwing', false, err && err.stack);
  }

  visibleNow('at the end');
  app.once('quit', () => {
    check('tests stay hidden and leave desktop focus alone', foreground.length === 0, foreground.join(', '));
    fs.writeFileSync(process.env.PAPYR_E2E, JSON.stringify(results, null, 2));
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  });
  for (const s of sessions.all()) if (s.win !== win) s.win.close();
  win.close();
}

module.exports = { run };
