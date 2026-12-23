// End-to-end suite for the assistant pane's chat view, enabled with
// PAPYR_E2E=<results.json> and PAPYR_E2E_SUITE=chat (scripts/e2e.sh runs it
// after the main suite). The agents are the stand-ins in scripts/standins,
// which replay sessions recorded from the real claude and codex programs; no
// model, sign-in or network is used. PAPYR_E2E_CHAT_PHASE picks the launch:
//
//   first   a fresh config: chat is the default view, a conversation runs end
//           to end, the terminal takes it over and hands it back
//   second  the same config relaunched: the remembered view and a fresh chat
//
// With PAPYR_E2E_CAPTURES=<folder> it also saves pictures of the pane.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');
const config = require('./config');
const sessions = require('./sessions');
const locate = require('./agent/locate');

const STANDINS = path.join(__dirname, '..', '..', 'scripts', 'standins');
const standinDir = process.env.PAPYR_STANDIN_DIR;
const phase = process.env.PAPYR_E2E_CHAT_PHASE || 'first';
const captures = process.env.PAPYR_E2E_CAPTURES || '';
const bins = { claude: path.join(STANDINS, 'claude'), codex: path.join(STANDINS, 'codex') };
locate.setForTests({ path: process.env.PATH, bins });
// The SDK lists earlier sessions from Claude Code's config folder; keep that
// read inside the test's own folder.
process.env.CLAUDE_CONFIG_DIR = path.join(standinDir, 'claude-config');

const foreground = [];
app.on('did-become-active', () => foreground.push('app activated'));
app.on('browser-window-created', (_event, win) => {
  win.on('show', () => foreground.push(`window ${win.id} shown`));
  win.on('focus', () => foreground.push(`window ${win.id} focused`));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = (agent) => {
  const file = path.join(standinDir, `${agent}.log`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
};
// Starts in one folder: the library window's agent, not the workspace's.
const starts = (agent, cwd = libraryDir) => readLog(agent).filter((e) => e.start && e.cwd === cwd);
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

function minimalPdf() {
  const body = 'BT /F1 12 Tf 72 700 Td (Masked autoencoders) Tj ET';
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${body.length}>>stream\n${body}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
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
  const ready = () => waitFor(`document.getElementById('term-status').textContent === 'Ready'`, 8000);
  const userLines = (agent) => readLog(agent).filter((e) => e.in && e.in.type === 'user').map((e) => e.in.message.content);
  const answers = (agent) => readLog(agent).filter((e) => e.in && e.in.type === 'control_response').map((e) => e.in.response.response);
  const lastReply = `[...document.querySelectorAll('#chat-log .msg.agent')].pop()`;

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

    if (phase === 'first') {
      // Intent (plan PAPY-20): the chat is the default view, the terminal one
      // click away; nothing runs in a terminal until asked.
      check('chat is the default view', await js(`(() => {
        const pane = document.getElementById('term-pane');
        return pane.classList.contains('view-chat') && !!document.getElementById('chat').offsetParent
          && !document.getElementById('term').offsetParent
          && document.getElementById('view-chat').getAttribute('aria-pressed') === 'true';
      })()`));
      check('the chat starts Claude Code headless and shows Ready', await ready(), await status());
      const first = starts('claude')[0];
      check('headless Claude reads the user, project and local settings', first && first.args.includes('--setting-sources=user,project,local'), JSON.stringify(first && first.args));
      check('a launch starts a fresh conversation', first && !first.args.some((a) => a.startsWith('--resume') || a.startsWith('--continue')), JSON.stringify(first && first.args));
      check('no terminal is started in chat view', ptyCmds().length === 0, ptyCmds().join(' | '));

      // Quote from the paper: a chip with its page above the composer.
      await js(`window.postMessage({ type: 'papyr-quote', text: 'masking a very high portion of random patches', page: 2 }, '*')`);
      check('a quote in chat view becomes a chip with its page', await waitFor(`(() => {
        const chip = document.querySelector('#chat-chips .chip');
        return !!chip && chip.querySelector('.chip-source').textContent === 'p.2' && chip.textContent.includes('masking a very high portion');
      })()`));
      await say('Why so much masking?');
      check('the message carries the quote and its source', await waitUntil(() => userLines('claude').length === 1)
        && userLines('claude')[0] === '"masking a very high portion of random patches" (Masked Autoencoders, p.2)\n\nWhy so much masking?',
      JSON.stringify(userLines('claude')));
      check('the chip is cleared after sending', await js(`document.querySelectorAll('#chat-chips .chip').length === 0`));
      check('the reply renders markdown and math', await waitFor(`(() => { const r = ${lastReply};
        return !!r && !!r.querySelector('.md .katex') && !!r.querySelector('.md strong'); })()`, 8000));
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
      check('the stop button replaces send while a reply runs', await js(`document.getElementById('chat-send').hidden && !document.getElementById('chat-stop').hidden`));
      await press('Escape');
      check('Esc sends an interrupt', await waitUntil(() => readLog('claude').some((e) => e.in && e.in.request && e.in.request.subtype === 'interrupt')));
      check('the stopped reply says so and the chat is ready again', await waitFor(`(() => { const r = ${lastReply};
        return !r.classList.contains('streaming') && r.querySelector('.msg-foot').textContent.startsWith('Stopped.'); })()`) && await ready());

      // Slash menu: headless commands, and the ones that need the terminal.
      await js(`(() => { const box = document.getElementById('chat-input'); box.focus(); box.value = '/'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      const menu = await js(`(() => { const m = document.getElementById('slash-menu');
        return { shown: !m.hidden, groups: [...m.querySelectorAll('.slash-group')].map((g) => g.textContent),
          names: [...m.querySelectorAll('.slash-name')].map((n) => n.textContent) }; })()`);
      check('/ lists the agent\'s commands and an Opens the terminal group', menu.shown
        && menu.groups.join('|') === 'Commands|Opens the terminal' && menu.names.includes('/compact') && menu.names.includes('/login'), JSON.stringify(menu));
      await capture('chat-slash-menu-light-1440');
      const session = sessions.byContents(win.webContents).chat.sessionId();
      await js(`(() => { const box = document.getElementById('chat-input'); box.value = '/conf'; box.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await press('Enter');
      check('a terminal command opens the terminal on the same session', await waitUntil(() => ptyCmds().length === 1)
        && ptyCmds()[0].includes(`exec claude --resume ${session};`), `${session} :: ${ptyCmds().join(' | ')}`);
      check('the terminal view shows, and the command is typed there', await js(`document.getElementById('term-pane').classList.contains('view-term')
        && !!document.getElementById('term').offsetParent && !document.getElementById('chat').offsetParent`)
        && await waitUntil(() => ptyTyped().includes('/config')), JSON.stringify(ptyTyped()));
      check('the headless agent is stopped while the terminal runs', !sessions.byContents(win.webContents).chat.isRunning());
      check('the view is remembered as terminal', config.uiFor('library').assistantView === 'terminal', config.uiFor('library').assistantView);
      await capture('terminal-view-light-1440');

      // Quotes in terminal view are typed, as before.
      await js(`window.postMessage({ type: 'papyr-quote', text: 'reconstruct the missing pixels', page: 1 }, '*')`);
      check('a quote in terminal view is typed into the terminal', await waitUntil(() => ptyTyped().includes('"reconstruct the missing pixels" (Masked Autoencoders, p.1) ')));

      // Back to the chat: the conversation the terminal had.
      await js(`document.getElementById('view-chat').click()`);
      check('Chat resumes the terminal\'s session headless', await waitUntil(() => starts('claude').length === 2)
        && resumes(starts('claude')[1], session), JSON.stringify(starts('claude')[1]));
      check('the earlier replies stay, marked where the terminal took over', await waitFor(`(() => {
        const d = [...document.querySelectorAll('#chat-log .chat-divider')].map((x) => x.textContent);
        return d.includes('Continued from the terminal') && document.querySelectorAll('#chat-log .msg.agent').length >= 4; })()`));
      check('the view is remembered as chat', config.uiFor('library').assistantView === 'chat');
      await ready();

      // New chat: a fresh conversation and an empty log.
      await js(`document.getElementById('chat-new').click()`);
      check('New chat starts a fresh conversation', await waitUntil(() => starts('claude').length === 3)
        && !starts('claude')[2].args.some((a) => a.startsWith('--resume')), JSON.stringify(starts('claude')[2]));
      check('New chat clears the log', await js(`document.querySelectorAll('#chat-log .msg').length === 0`));
      await ready();

      // Sending while a request waits declines it and sends the message.
      setMode('supersede');
      await js(`document.getElementById('chat-new').click()`);
      await waitUntil(() => starts('claude').length === 4);
      await ready();
      await say('Write a.md');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`);
      await say('Actually, just tell me briefly');
      check('a message sent during a request declines it', await waitFor(`(() => { const c = [...document.querySelectorAll('.approval')].pop();
        return c.classList.contains('denied') && c.querySelector('.approval-outcome').textContent === 'Declined: you sent a new message'; })()`));
      check('the new message goes out after the reply stops', await waitUntil(() => userLines('claude').slice(-1)[0] === 'Actually, just tell me briefly')
        && await waitFor(`${lastReply}.querySelector('.md').textContent.trim() === 'Sure, here is the short version.'`),
      await js(`${lastReply}.querySelector('.md').textContent`));
      setMode('');
      await ready();

      // Codex, through the same pane.
      await js(`document.getElementById('assistant-switch').click()`);
      await js(`document.getElementById('assistant-confirm-yes').click()`);
      check('switching to Codex starts codex app-server', await waitUntil(() => starts('codex').length === 1)
        && starts('codex')[0].args.join(' ') === 'app-server', JSON.stringify(starts('codex')[0]));
      await ready();
      check('Codex is asked for no approval policy or sandbox', !readLog('codex').some((e) => e.in && e.in.params
        && ('approvalPolicy' in e.in.params || 'sandbox' in e.in.params)));
      await say('Read paper.md');
      check('a Codex command step folds into one summary line', await waitFor(`(() => { const r = ${lastReply};
        return !!r && /^Ran 1 command · \\d+ s$/.test(r.querySelector('.sum').textContent) && !!r.querySelector('.md .katex'); })()`, 8000),
      await js(`${lastReply}?.querySelector('.sum')?.textContent`));
      await ready();
      await say('Create summary.md');
      check('a Codex approval shows Codex\'s own choices', await waitFor(`(() => {
        const card = document.querySelector('.approval:not(.resolved)');
        return !!card && [...card.querySelectorAll('button')].map((b) => b.textContent).join('|') === 'Accept|Accept for this session|Decline';
      })()`));
      await capture('chat-codex-approval-light-1440');
      await js(`document.querySelector('.approval:not(.resolved) button[data-choice="accept"]').click()`);
      check('Accept answers Codex with accept', await waitUntil(() => readLog('codex').some((e) => e.in && e.in.result && e.in.result.decision === 'accept')));
      await ready();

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
      locate.setForTests({ path: process.env.PATH, bins: { claude: bins.claude, codex: null } });
      await js(`document.getElementById('chat-new').click()`);
      check('a missing agent shows a notice', await waitFor(`(() => { const n = document.getElementById('chat-notice');
        return !n.hidden && n.textContent.includes('Codex is not installed'); })()`));
      const before = ptyCmds().length;
      await js(`document.getElementById('chat-notice-terminal').click()`);
      check('Open terminal opens the terminal view', await waitUntil(() => ptyCmds().length === before + 1)
        && await js(`document.getElementById('term-pane').classList.contains('view-term')`));
      locate.setForTests({ path: process.env.PATH, bins });

      // The workspace window has its own view, chat by default.
      const ws = sessions.byKind('workspace');
      check('the workspace window opens in chat view', !!ws && await ws.win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 60 && !document.getElementById('term-pane').classList.contains('view-chat'); i++) await new Promise((r) => setTimeout(r, 100));
        return document.getElementById('term-pane').classList.contains('view-chat') && document.getElementById('chat-input').placeholder === 'Ask Claude';
      })()`, true));
      check('each kind of window remembers its own view', config.uiFor('library').assistantView === 'terminal'
        && (config.uiFor('workspace').assistantView || 'chat') === 'chat');
    } else {
      // Second launch, same config: the terminal view was remembered, and the
      // assistant is still Codex, chosen in the first launch.
      check('the remembered terminal view opens at launch', await waitFor(`document.getElementById('term-pane').classList.contains('view-term')`)
        && await waitUntil(() => ptyCmds().length === 1), ptyCmds().join(' | '));
      check('a launch starts the terminal fresh, not resumed', /exec codex;/.test(ptyCmds()[0] || ''), ptyCmds()[0]);
      check('no headless agent runs in terminal view', starts('codex').length === 0);
      await js(`document.getElementById('view-chat').click()`);
      check('Chat after an untouched terminal starts a fresh thread', await waitUntil(() => starts('codex').length === 1)
        && await waitUntil(() => readLog('codex').some((e) => e.in && e.in.method === 'thread/start'))
        && !readLog('codex').some((e) => e.in && e.in.method === 'thread/resume'));
      await ready();
      check('answer font follows the serif setting', await js(`document.getElementById('chat').classList.contains('font-serif')`));
      await say('Read paper.md');
      check('every-step setting lists each step without a summary line', await waitFor(`(() => { const r = ${lastReply};
        const s = r && r.querySelector('details.steps');
        return !!s && s.open && getComputedStyle(s.querySelector('summary')).display === 'none' && s.querySelectorAll('.step').length === 1; })()`, 8000));
      check('serif answers use the note\'s serif face', await js(`getComputedStyle(${lastReply}.querySelector('.md')).fontFamily.includes('Georgia')`));
      await ready();
      win.setContentSize(1024, 700);
      await capture('chat-every-step-serif-light-1024');
    }
  } catch (err) {
    check('chat suite ran without throwing', false, err && err.stack);
  }

  app.once('quit', () => {
    check('tests stay hidden and leave desktop focus alone', foreground.length === 0, foreground.join(', '));
    fs.writeFileSync(process.env.PAPYR_E2E, JSON.stringify(results, null, 2));
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  });
  for (const s of sessions.all()) if (s.win !== win) s.win.close();
  win.close();
}

module.exports = { run };
