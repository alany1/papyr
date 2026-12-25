// Automated smoke test, enabled with PAPYR_E2E=<results.json>. Drives the real
// renderer via executeJavaScript and verifies effects on disk, then exits 0/1.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const config = require('./config');
const sessions = require('./sessions');
const library = require('./library');

// A test window can interrupt typing and hide again before the first renderer check.
const foreground = [];
app.on('did-become-active', () => foreground.push('app activated'));
app.on('browser-window-created', (_event, win) => {
  const { id } = win;
  if (win.isVisible() || win.isFocused() || win.isFocusable?.()) {
    foreground.push(`window ${id} started visible or focusable`);
  }
  win.on('show', () => foreground.push(`window ${id} shown`));
  win.on('focus', () => foreground.push(`window ${id} focused`));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tiny but structurally valid two-page PDF, used to self-seed an isolated
// test library (run via scripts/e2e.sh so the user's real library is untouched).
// Page 1 cites "[1]" with an internal link to the reference entry on page 2.
function minimalPdf() {
  const body = 'BT /F1 12 Tf 72 700 Td (Hello Papyr) Tj 0 -20 Td (as shown in [1].) Tj ET';
  const refs = 'BT /F1 10 Tf 72 700 Td (References) Tj 0 -16 Td ([1] A. Author. A Study of Citations. 2020.) Tj'
    + ' 0 -14 Td ([2] B. Writer. Another Paper Entirely. 2021.) Tj ET';
  const page = (contents, extra = '') =>
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${contents} 0 R/Resources<</Font<</F1 5 0 R>>>>${extra}>>`;
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>',
    page(4, '/Annots[8 0 R 9 0 R]'),
    `<</Length ${body.length}>>stream\n${body}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    page(7),
    `<</Length ${refs.length}>>stream\n${refs}\nendstream`,
    // the "[1]" in "as shown in [1]." → page 2, just under the "References" line
    '<</Type/Annot/Subtype/Link/Rect[148 676 166 692]/Border[0 0 0]/Dest[6 0 R/XYZ 72 698 null]>>',
    // an external link (e.g. a DOI) over "Hello Papyr"
    '<</Type/Annot/Subtype/Link/Rect[72 696 140 712]/Border[0 0 0]/A<</S/URI/URI(https://example.org/paper)>>>>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj${body}endobj\n`;
  });
  const xrefPos = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out);
}

// Intent: folders are tags, and no folder holds a PDF. A library from when they
// were directories is brought over once, without losing a paper or a folder,
// and its assistant files are updated without losing a line their owner wrote.
async function folderStorageChecks(check) {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'papyr-e2e-folders-'));
  const at = (...p) => path.join(root, ...p);
  const put = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
  const listed = async () => {
    const { papers, collections, foldersError } = await library.listPapers(root);
    return { collections, foldersError, papers: Object.fromEntries(papers.map((p) => [p.base, p.folders])) };
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const files = () => fs.readdirSync(at('papers')).sort();
  try {
    fs.mkdirSync(at('.papyr'));
    fs.mkdirSync(at('papers', 'LLM'), { recursive: true });
    put('papers/Attention Is All You Need.pdf', 'attention');
    put('papers/Humanoid/DeepMimic.pdf', 'deepmimic');
    put('papers/Humanoid/.DS_Store', 'finder');
    put('papers/RL/RMA.pdf', 'rma');
    put('papers/RL/DeepMimic.pdf', 'another deepmimic');
    put('papers/Robotics/Survey.pdf', 'survey');
    put('papers/Robotics/reading list.txt', 'mine');
    const migrated = {
      collections: ['Humanoid', 'LLM', 'RL', 'Robotics'],
      papers: { 'Attention Is All You Need': [], DeepMimic: ['Humanoid'], 'DeepMimic (2)': ['RL'], RMA: ['RL'], Survey: ['Robotics'] },
    };
    const first = await listed();
    check('an older library keeps every paper, its folder now a tag', same(first, migrated), JSON.stringify(first));
    check('its PDFs move up, a taken name gets (2), and nothing else is touched', same(files(),
      ['Attention Is All You Need.pdf', 'DeepMimic (2).pdf', 'DeepMimic.pdf', 'RMA.pdf', 'Robotics', 'Survey.pdf']) &&
      fs.readFileSync(at('papers/DeepMimic.pdf'), 'utf8') === 'deepmimic' && fs.readFileSync(at('papers/DeepMimic (2).pdf'), 'utf8') === 'another deepmimic' &&
      same(fs.readdirSync(at('papers/Robotics')), ['reading list.txt']), files().join());
    const before = fs.readFileSync(at('.papyr/folders-before.json'), 'utf8');
    check('where each PDF was is kept', same(JSON.parse(before).sort(),
      ['papers/Humanoid/DeepMimic.pdf', 'papers/RL/DeepMimic.pdf', 'papers/RL/RMA.pdf', 'papers/Robotics/Survey.pdf']), before);
    const written = fs.statSync(at('.papyr/folders.json')).mtimeMs;
    check('a second launch moves and writes nothing', same(await listed(), migrated) &&
      fs.statSync(at('.papyr/folders.json')).mtimeMs === written && fs.readFileSync(at('.papyr/folders-before.json'), 'utf8') === before);

    // A stop between writing the tags and moving the files: one PDF is still below.
    fs.mkdirSync(at('papers/RL'));
    fs.renameSync(at('papers/RMA.pdf'), at('papers/RL/RMA.pdf'));
    check('a move cut short is finished by the next listing', same(await listed(), migrated) && files().includes('RMA.pdf'), JSON.stringify(await listed()));
    check('a subfolder just emptied is left for whoever is filling it', fs.existsSync(at('papers/RL')));
    await library.removeCollection(root, 'Robotics');
    await library.removeCollection(root, 'rl');
    const removed = await listed();
    check('a removed folder keeps its papers and does not come back', same(removed.collections, ['Humanoid', 'LLM']) &&
      same(removed.papers, { ...migrated.papers, 'DeepMimic (2)': [], RMA: [], Survey: [] }) && fs.existsSync(at('papers/Robotics/reading list.txt')), JSON.stringify(removed));

    const refusal = (p) => p.then(() => null, (err) => err.message);
    await library.tagPaper(root, 'RMA', 'humanoid');
    check('names differing only in case are one folder', same((await listed()).papers.RMA, ['Humanoid']) &&
      (await refusal(library.createCollection(root, 'llm'))) === '"LLM" already exists' &&
      (await refusal(library.renameCollection(root, 'LLM', 'HUMANOID'))) === '"Humanoid" already exists', JSON.stringify(await listed()));

    // Intent: the list is the only record of the folders, so one that cannot
    // be read is reported and never written over.
    for (const broken of ['{ "folders": ["RL"', '{ "papers": { "RMA": "RL" } }']) {
      fs.writeFileSync(at('.papyr/folders.json'), broken);
      put('papers/RL/New.pdf', 'new');
      const seen = await listed();
      const errors = [await refusal(library.tagPaper(root, 'RMA', 'RL')), await refusal(library.removeCollection(root, 'RL')),
        await refusal(library.renamePaper(root, 'RMA.pdf', 'Other'))];
      check(`an unreadable list is reported and left alone: ${broken}`, /folders\.json/.test(seen.foldersError) && 'RMA' in seen.papers &&
        errors.every((e) => /folders\.json/.test(e)) && fs.readFileSync(at('.papyr/folders.json'), 'utf8') === broken &&
        fs.existsSync(at('papers/RL/New.pdf')) && fs.existsSync(at('papers/RMA.pdf')), JSON.stringify({ seen, errors }));
    }

    // The three passages earlier versions wrote, between lines the owner added.
    put('CLAUDE.md', `# My library
- \`papers/\` — the papers, as PDFs. One-level subfolders of \`papers/\` are
  "collections" the user organizes papers into (e.g.
  \`papers/world-models/Foo.pdf\`). You may create collections (mkdir) or move
  PDFs between them if asked.
- \`notes/\` — one markdown note per paper, paired by shared file name
  regardless of collection: \`papers/<any collection>/Foo.pdf\` ↔
  \`notes/Foo.md\`.
My own line about papers/ costs $5 & stays.
  \`papers/<collection>/Old.pdf\` → \`New.pdf\` and \`notes/Old.md\` → \`notes/New.md\`.
Mine too`);
    put('AGENTS.md', 'Only my words: file papers into subfolders of papers/.\n');
    config.ensureLibrary(root);
    const [claude, agents] = ['CLAUDE.md', 'AGENTS.md'].map((f) => fs.readFileSync(at(f), 'utf8'));
    const [head, section] = claude.split('\n## Folders\n');
    check('the assistant file loses only its old lines about subfolders', head === `# My library
- \`papers/\` — the papers, as PDFs, all directly in this folder. The user sorts
  them into folders, which are tags listed in \`.papyr/folders.json\` (see
  "Folders" below), not directories.
- \`notes/\` — one markdown note per paper, paired by shared file name:
  \`papers/Foo.pdf\` ↔
  \`notes/Foo.md\`.
My own line about papers/ costs $5 & stays.
  \`papers/Old.pdf\` → \`New.pdf\` and \`notes/Old.md\` → \`notes/New.md\`. Rename
  its entry in \`.papyr/folders.json\` too, so it keeps its folders.
Mine too
`, head);
    check('and gains one section on the list', /only record/.test(section) &&
      agents === `Only my words: file papers into subfolders of papers/.\n\n## Folders\n${section}`, agents);
    config.ensureLibrary(root);
    check('a second launch adds nothing to it', fs.readFileSync(at('CLAUDE.md'), 'utf8') === claude && fs.readFileSync(at('AGENTS.md'), 'utf8') === agents);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function run(win) {
  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: String(detail) });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const lib = () => config.get().libraryPath;
  // Poll a renderer condition instead of guessing a fixed sleep — watcher
  // latency varies with machine load. Resolves true as soon as it holds.
  const waitFor = async (code, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await js(code)) return true;
      if (Date.now() > deadline) return false;
      await sleep(150);
    }
  };

  const originalUi = { ...(config.get().ui || {}) };
  let notePath = null;
  let originalNote = null;
  const viewerFrame = () =>
    win.webContents.mainFrame.frames.find((f) => f.url.includes('pdfviewer/viewer.html'));

  try {
    // Seed an empty (isolated) library; the watcher delivers these to the sidebar.
    const papersRoot = path.join(lib(), 'papers');
    if (!fs.readdirSync(papersRoot).some((f) => f.toLowerCase().endsWith('.pdf'))) {
      // Intent: a first import that fails says why on the prompt the reader
      // is looking at; the Library and its footer are still out of sight.
      const { dialog } = require('electron');
      const realOpen = dialog.showOpenDialog;
      // a picked file that is gone by the time it is copied
      const gone = path.join(require('os').tmpdir(), `papyr-e2e-gone-${process.pid}.pdf`);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [gone] });
      try {
        await waitFor(`document.body.classList.contains('library-empty') && !!document.getElementById('pdf-empty-action')?.offsetParent`, 6000);
        await js(`document.getElementById('pdf-empty-action').click()`);
        check('a failed first import shows its error on the prompt', await waitFor(`(() => { const e = document.getElementById('pdf-empty-error');
          return !e.hidden && !!e.offsetParent && e.textContent.length > 0; })()`, 4000),
        await js(`document.getElementById('pdf-empty-error').textContent`));
        dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
        await js(`document.getElementById('pdf-empty-action').click()`);
        await sleep(400);
        check('a cancelled first import shows no error', await js(`document.getElementById('pdf-empty-error').hidden`) &&
          !fs.readdirSync(papersRoot).some((f) => f.toLowerCase().endsWith('.pdf')));
      } finally {
        dialog.showOpenDialog = realOpen;
      }
      fs.writeFileSync(path.join(papersRoot, 'Alpha Paper.pdf'), minimalPdf());
      fs.writeFileSync(path.join(papersRoot, 'Beta Paper.pdf'), minimalPdf());
      await sleep(1200);
    }
    await sleep(2500); // let app.js + claude spawn settle

    await folderStorageChecks(check);

    // 0. First launch: the stacked layout (paper 61%, note 59% over terminal) and
    // an earlier dark-pages choice carried into the one shared theme
    // (scripts/e2e.sh seeds ui.pdfDark=true as an earlier version left it).
    if (originalUi.layout === undefined) {
      const split = await js(`(() => {
        const cols = document.getElementById('columns').getBoundingClientRect().width;
        const p = document.getElementById('pdf-pane').getBoundingClientRect();
        const n = document.getElementById('note-pane').getBoundingClientRect();
        const t = document.getElementById('term-pane').getBoundingClientRect();
        return { paper: p.width / cols, note: n.height / (n.height + t.height), stacked: Math.abs(n.left - t.left) < 2 && t.top > n.top };
      })()`);
      check('stacked layout is the default', split.stacked && Math.abs(split.paper - 0.61) < 0.01 && Math.abs(split.note - 0.59) < 0.02,
        JSON.stringify(split));
    }
    if (process.env.PAPYR_E2E_SEEDED_DARK) {
      const cfg = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
      check('earlier dark pages become the shared theme', cfg.theme === 'dark' && !('pdfDark' in (cfg.ui || {})) &&
        (await js(`document.documentElement.classList.contains('theme-dark')`)), JSON.stringify(cfg));
    }

    // 1. Sidebar toggle (hidden is the factory default; a saved preference wins)
    const wasHidden = await js(`document.getElementById('app').classList.contains('sidebar-hidden')`);
    if (originalUi.sidebarHidden === undefined) check('sidebar hidden by default', wasHidden);
    await js(`document.getElementById('sidebar-toggle').click()`);
    const nowHidden = await js(`document.getElementById('app').classList.contains('sidebar-hidden')`);
    check('sidebar toggle flips visibility', nowHidden === !wasHidden, `was=${wasHidden}`);
    if (nowHidden) await js(`document.getElementById('sidebar-toggle').click()`);
    const shiftTab = `window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', shiftKey: true, cancelable: true }))`;
    await js(shiftTab);
    const hiddenAfterKey = await js(`document.getElementById('app').classList.contains('sidebar-hidden')`);
    check('shift+tab hides the sidebar', hiddenAfterKey === true);
    await js(shiftTab);
    const shownAfterKey = await js(`document.getElementById('app').classList.contains('sidebar-hidden')`);
    check('shift+tab shows the sidebar again', shownAfterKey === false);
    const tab = `window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', cancelable: true }))`;
    const termMin = () => js(`document.getElementById('term-pane').classList.contains('minimized')`);
    const termWasMin = await termMin();
    await js(tab);
    check('tab toggles the assistant pane', (await termMin()) === !termWasMin, `was=${termWasMin}`);
    await js(tab);
    check('tab toggles the assistant pane back', (await termMin()) === termWasMin);
    // Intent: on a control, Tab moves focus as usual.
    const tabOnControl = await js(`(() => { const b = document.getElementById('shortcuts-btn'); b.focus();
      const ev = new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', bubbles: true, cancelable: true });
      b.dispatchEvent(ev); return ev.defaultPrevented; })()`);
    check('tab on a control is left to move focus', tabOnControl === false && (await termMin()) === termWasMin);
    const tabOn = await js(`['#paper-search', '#paper-list li.paper', '#note-editor'].map(sel => {
      const el = document.querySelector(sel);
      const ev = new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', bubbles: true, cancelable: true });
      el.dispatchEvent(ev); return ev.defaultPrevented; })`);
    check('tab on a row or the note editor is left to move focus', tabOn.every((p) => p === false) && (await termMin()) === termWasMin, JSON.stringify(tabOn));
    // real key presses: Tab walks from the search field to a row, then into its actions
    const sendTab = async () => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      await sleep(120);
    };
    await js(`document.getElementById('paper-search').focus()`);
    const walk = [];
    for (let i = 0; i < 12; i++) {
      await sendTab();
      walk.push(await js(`(() => { const a = document.activeElement; return a.matches('li.paper') ? 'row' : a.closest('li.paper') ? 'row-action' : a.id || a.tagName; })()`));
      if (walk.at(-1) === 'row-action') break;
    }
    check('tab moves from the search field through a row to its actions', walk.indexOf('row') >= 0 && walk.indexOf('row-action') > walk.indexOf('row') &&
      (await termMin()) === termWasMin, walk.join(' > '));
    await js(`document.activeElement?.blur()`);
    const noteMin = await js(`document.getElementById('note-pane').classList.contains('minimized')`);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN', key: 'n', metaKey: true, altKey: true, cancelable: true }))`);
    check('note toggle is unbound by default', (await js(`document.getElementById('note-pane').classList.contains('minimized')`)) === noteMin);
    const count = await js(`document.querySelectorAll('#paper-list li.paper').length`);
    check('sidebar lists papers', count >= 1, `count=${count}`);

    // 2. Select the first paper → PDF iframe src + note file created
    const firstBase = await js(`document.querySelector('#paper-list li.paper').textContent`);
    notePath = path.join(lib(), 'notes', firstBase + '.md');
    originalNote = fs.existsSync(notePath) ? fs.readFileSync(notePath, 'utf8') : null;
    await js(`document.querySelector('#paper-list li.paper').click()`);
    await sleep(1200);
    const iframeSrc = await js(`document.getElementById('pdf-frame').src`);
    check('pdf iframe points at bundled viewer',
      iframeSrc.startsWith('papyr://app/pdfviewer/viewer.html?file='), iframeSrc);
    await sleep(2000); // pdf.js worker + render
    const pageCount = await viewerFrame()?.executeJavaScript(
      `document.querySelectorAll('.pdfViewer .page').length`
    );
    check('pdf.js renders pages', pageCount >= 1, `pages=${pageCount}`);

    // Ctrl+wheel zoom applies scale immediately (native smooth-zoom path)
    const zoom = await viewerFrame()?.executeJavaScript(`
      (async () => {
        const c = document.getElementById('viewerContainer');
        const v = window.__papyrViewer;
        const before = v.currentScale;
        for (let i = 0; i < 4; i++) {
          c.dispatchEvent(new WheelEvent('wheel',
            { deltaY: -120, ctrlKey: true, clientX: 300, clientY: 300, cancelable: true }));
          await new Promise(r => setTimeout(r, 30));
        }
        const during = v.currentScale;
        await new Promise(r => setTimeout(r, 600));
        return { before, during, after: v.currentScale };
      })()
    `);
    check('ctrl+wheel zooms in', !!zoom && zoom.during > zoom.before, JSON.stringify(zoom));
    check('zoom stable after the gesture', !!zoom && Math.abs(zoom.after - zoom.during) < 0.001,
      JSON.stringify(zoom));

    // ⌘⌥K: selection in the PDF is quoted into the assistant input
    const quoted = await viewerFrame()?.executeJavaScript(`
      (async () => {
        // the zoom test's deferred re-render can rebuild the text layer and
        // detach nodes mid-flight — retry until a selection actually sticks
        let selectedText = '';
        for (let i = 0; i < 40 && !selectedText; i++) {
          const el = [...document.querySelectorAll('.textLayer span, .textLayer div')]
            .find(n => n.isConnected && n.textContent.trim().length > 0);
          if (el) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const s = getSelection();
            s.removeAllRanges();
            s.addRange(range);
            selectedText = s.toString();
          }
          if (!selectedText) await new Promise(r => setTimeout(r, 150));
        }
        if (!selectedText) {
          const layer = document.querySelector('.textLayer');
          return { error: 'selection never stuck', layerHidden: layer?.hidden,
                   pageClass: layer?.closest('.page')?.className, hasFocus: document.hasFocus() };
        }
        window.dispatchEvent(new KeyboardEvent('keydown',
          { code: 'KeyK', metaKey: true, altKey: true, cancelable: true }));
        return { selected: selectedText };
      })()
    `);
    await sleep(400);
    const lastQuote = await js(`window.__papyrLastQuote`);
    check('pdf selection quoted to assistant',
      typeof lastQuote === 'string' && lastQuote.includes('Hello Papyr') && /p\.1/.test(lastQuote),
      JSON.stringify({ quoted, lastQuote }));
    check('assistant focused after quote',
      await js(`!!document.activeElement && !!document.activeElement.closest('#term-pane')`));

    // ⌘F in the paper opens find in the top bar; the frame highlights and counts.
    // Intent: Find lives in the top bar, not on the page.
    const frameHas = (code) => viewerFrame()?.executeJavaScript(code);
    const waitFrame = async (code, ms = 4000) => {
      const end = Date.now() + ms;
      for (;;) {
        if (await frameHas(code)) return true;
        if (Date.now() > end) return false;
        await sleep(100);
      }
    };
    await frameHas(`getSelection().removeAllRanges(); window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', metaKey: true, cancelable: true }))`);
    const findOpened = await waitFor(`!document.getElementById('find-row').hidden && document.activeElement === document.getElementById('find-input')`, 2000);
    check('cmd+f in the paper opens top-bar find focused', findOpened);
    check('find replaces the page controls while open', await js(`document.getElementById('page-controls').hidden`));
    const typeFind = (q) => js(`(() => { const i = document.getElementById('find-input'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input')); })()`);
    await typeFind('papyr');
    const highlighted = await waitFrame(`!!document.querySelector('.textLayer .highlight.selected')`);
    const countShown = await waitFor(`document.getElementById('find-count').textContent === '1 of 1'`, 3000);
    check('find highlights the match with a count', highlighted && countShown,
      await js(`document.getElementById('find-count').textContent`));
    await typeFind('zzzzqqq');
    check('find reports no match', await waitFor(`document.getElementById('find-row').classList.contains('not-found') && document.getElementById('find-count').textContent === 'No match'`, 3000));
    await typeFind('papyr');
    await waitFrame(`!!document.querySelector('.textLayer .highlight')`);
    await js(`document.getElementById('find-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    const findClosed = await js(`document.getElementById('find-row').hidden`);
    const cleared = await waitFrame(`!document.querySelector('.textLayer .highlight')`);
    check('esc closes find and clears highlights', findClosed && cleared, JSON.stringify({ findClosed, cleared }));
    // the shell's ⌘F works with focus outside the paper too
    await js(`document.getElementById('paper-search').focus()`);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', metaKey: true, cancelable: true }))`);
    check('shell cmd+f opens top-bar find', await waitFor(`!document.getElementById('find-row').hidden && document.activeElement === document.getElementById('find-input')`, 2000));
    await js(`document.getElementById('find-close').click()`);
    check('page controls return after find closes', await waitFor(`!document.getElementById('page-controls').hidden && document.getElementById('page-label').textContent === '1 / 2'`, 2000),
      await js(`document.getElementById('page-label').textContent`));
    await js(`document.getElementById('page-next').click()`);
    check('next page control moves the paper', await waitFor(`document.getElementById('page-label').textContent === '2 / 2'`, 3000),
      await js(`document.getElementById('page-label').textContent`));
    await js(`document.getElementById('page-prev').click()`);
    await waitFor(`document.getElementById('page-label').textContent === '1 / 2'`, 3000);
    // Intent: page controls and Find belong to a paper on screen. Hiding the
    // paper closes Find and hides the controls; asking for Find brings it back.
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', metaKey: true, cancelable: true }))`);
    await waitFor(`!document.getElementById('find-row').hidden`, 2000);
    win.webContents.send('menu:command', 'toggle-pdf');
    check('hiding the paper closes Find and hides the page controls', await waitFor(`document.getElementById('pdf-pane').classList.contains('minimized') &&
      document.getElementById('find-row').hidden && document.getElementById('page-controls').hidden`, 2000));
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', metaKey: true, cancelable: true }))`);
    check('find brings a hidden paper back', await waitFor(`!document.getElementById('pdf-pane').classList.contains('minimized') &&
      !document.getElementById('find-row').hidden`, 2000));
    await js(`document.getElementById('find-close').click()`);
    await waitFor(`!document.getElementById('page-controls').hidden`, 2000);

    // Hovering a citation peeks at the reference; clicking pins instead of jumping
    const peeked = await viewerFrame()?.executeJavaScript(`
      (async () => {
        const wait = async (cond, ms = 4000) => {
          const end = Date.now() + ms;
          while (!cond()) { if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 100)); }
          return true;
        };
        const sel = '.annotationLayer [data-internal-link] a';
        if (!(await wait(() => document.querySelector(sel)))) return { error: 'no link rendered' };
        const a = document.querySelector(sel);
        const peek = document.getElementById('peek');
        const text = document.getElementById('peek-text');
        a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        const shown = await wait(() => !peek.hidden && text.textContent.includes('Citations'));
        const hoverText = text.textContent;
        const c = document.getElementById('viewerContainer');
        const before = c.scrollTop;
        a.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: c }));
        a.click();
        await new Promise(r => setTimeout(r, 500));
        const stayed = c.scrollTop === before;
        const pinned = !peek.hidden;
        document.getElementById('peek-go').click();
        const jumped = await wait(() => window.__papyrViewer.currentPageNumber === 2);
        return { shown, hoverText, stayed, pinned, jumped, hiddenAfter: peek.hidden };
      })()
    `);
    check('hovering a citation shows the reference', !!peeked && peeked.shown
      && peeked.hoverText.startsWith('[1] A. Author') && !peeked.hoverText.includes('[2]'), JSON.stringify(peeked));
    check('clicking a citation pins the peek without jumping', !!peeked && peeked.stayed && peeked.pinned,
      JSON.stringify(peeked));
    check('peek "go to" jumps to the reference', !!peeked && peeked.jumped && peeked.hiddenAfter,
      JSON.stringify(peeked));
    await viewerFrame()?.executeJavaScript(`window.__papyrViewer.currentPageNumber = 1`);

    // Clicking an external link hands the URL to the default browser and
    // leaves the viewer frame where it is (it used to navigate the iframe
    // to the URL, blanking the pane).
    const { shell } = require('electron');
    const realOpen = shell.openExternal;
    const opened = [];
    shell.openExternal = (url) => { opened.push(url); return Promise.resolve(); };
    const ext = await viewerFrame()?.executeJavaScript(`
      (async () => {
        const a = document.querySelector('.annotationLayer a[href^="https://"]');
        if (!a) return { error: 'no external link rendered' };
        a.click();
        await new Promise(r => setTimeout(r, 500));
        return { href: a.href, target: a.target, stillViewer: !!window.__papyrViewer };
      })()
    `);
    await sleep(300);
    shell.openExternal = realOpen;
    check('external link opens in the default browser', opened.length === 1 && opened[0] === 'https://example.org/paper',
      JSON.stringify({ ext, opened }));
    check('external link leaves the viewer in place',
      !!ext && ext.stillViewer && viewerFrame()?.url.includes('pdfviewer/viewer.html'), JSON.stringify(ext));

    check('note auto-created on disk', fs.existsSync(notePath), notePath);

    // 2b. Assistant context: CLAUDE.md present, state.json tracks the selection
    check('CLAUDE.md exists in library', fs.existsSync(path.join(lib(), 'CLAUDE.md')));
    const relPath = await js(`document.querySelector('#paper-list li.selected').title`);
    const state = JSON.parse(fs.readFileSync(path.join(lib(), '.papyr', 'state.json'), 'utf8'));
    check('state.json tracks current paper', state.currentPaper === `papers/${relPath}`,
      JSON.stringify(state));

    // 3. Reading mode renders markdown + KaTeX (and is the factory default)
    const inRead = await waitFor(`!document.getElementById('note-view').hidden`);
    if (originalUi.noteMode === undefined) check('reading mode is the default', inRead);
    if (!inRead) await js(`document.getElementById('note-mode').click()`);
    check('markdown heading rendered', await js(`!!document.querySelector('#note-view h1')`));
    fs.writeFileSync(notePath, `# ${firstBase}\n\nexternal-edit-e2e with math $E_i = mc^2$\n`);
    check('clean editor reloads external change',
      await waitFor(`document.getElementById('note-editor').value.includes('external-edit-e2e')`));
    check('latex rendered via katex', await js(`!!document.querySelector('#note-view .katex')`));
    check('no conflict banner when clean', await js(`document.getElementById('note-banner').hidden`));

    // 4. ⌘E switches to edit mode → type → autosave persists to disk
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', metaKey: true }))`);
    check('cmd+E switches to edit mode', await js(`!document.getElementById('note-editor').hidden`));
    const marker = 'autosave-marker-e2e';
    await js(`
      (() => { const ed = document.getElementById('note-editor');
        ed.value = ed.value + '${marker}\\n';
        ed.dispatchEvent(new Event('input', { bubbles: true })); })()
    `);
    await sleep(1500);
    check('autosave wrote to disk', fs.readFileSync(notePath, 'utf8').includes(marker));

    // 4b. External write while the editor is dirty → conflict banner, user text kept
    await js(`
      (() => { const ed = document.getElementById('note-editor');
        window.__e2eTyper = setInterval(() => {
          ed.value += 'x';
          ed.dispatchEvent(new Event('input', { bubbles: true }));
        }, 300); })()
    `);
    await sleep(600);
    fs.writeFileSync(notePath, `# ${firstBase}\n\nexternal-conflict-e2e\n`);
    const bannerShown = await waitFor(`!document.getElementById('note-banner').hidden`);
    await sleep(600); // let the typer land a few more keystrokes ('xxx' below)
    await js(`clearInterval(window.__e2eTyper)`);
    check('conflict banner when dirty', bannerShown);
    const keptValue = await js(`document.getElementById('note-editor').value`);
    check('user text kept on conflict', keptValue.includes('xxx'),
      `editor=${JSON.stringify(keptValue.slice(-150))} file=${JSON.stringify(fs.readFileSync(notePath, 'utf8').slice(-150))} focus=${await js('document.hasFocus()')} active=${await js('document.activeElement && document.activeElement.id')}`);
    await js(`document.getElementById('note-keep').click()`);
    await sleep(1200);
    check('keep-mine autosaves user text', fs.readFileSync(notePath, 'utf8').includes('xxx'),
      JSON.stringify(fs.readFileSync(notePath, 'utf8').slice(-150)));

    // 5. New PDF appears in papers/ → sidebar updates
    const srcPdf = path.join(lib(), 'papers', relPath);
    const addedName = 'E2E Added Paper.pdf';
    fs.copyFileSync(srcPdf, path.join(lib(), 'papers', addedName));
    await sleep(1500);
    const count2 = await js(`document.querySelectorAll('#paper-list li.paper').length`);
    check('sidebar picks up new pdf', count2 === count + 1, `count=${count2}`);
    fs.unlinkSync(path.join(lib(), 'papers', addedName));
    await sleep(1500);
    const count3 = await js(`document.querySelectorAll('#paper-list li.paper').length`);
    check('sidebar picks up removed pdf', count3 === count, `count=${count3}`);

    // 5b. Folders: create one, add the selected paper to it and take it out
    const foldersFile = path.join(lib(), '.papyr', 'folders.json');
    const foldersOnDisk = () => JSON.parse(fs.readFileSync(foldersFile, 'utf8'));
    const relBase = relPath.slice(0, -4);
    await js(`window.papyr.createCollection('e2e-collection')`);
    await sleep(1500);
    check('collection appears in sidebar', await js(`
      [...document.querySelectorAll('#paper-list li.collection-header .name')].some(n => n.textContent === 'e2e-collection')
    `));
    const srcBefore = await js(`document.getElementById('pdf-frame').src`);
    await js(`window.papyr.tagPaper(${JSON.stringify(relBase)}, 'e2e-collection')`);
    await sleep(1500);
    check('a paper added to a folder is tagged and stays in papers/', fs.existsSync(srcPdf) &&
      foldersOnDisk().papers[relBase]?.join() === 'e2e-collection' && !fs.existsSync(path.join(lib(), 'papers', 'e2e-collection')),
    JSON.stringify(foldersOnDisk()));
    check('selection stays on a paper added to a folder',
      (await js(`document.querySelector('#paper-list li.selected')?.title`)) === relPath);
    const taggedSrc = await js(`document.getElementById('pdf-frame').src`);
    check('pdf url stays the same in a folder', taggedSrc === srcBefore && taggedSrc.includes(encodeURIComponent(encodeURIComponent(relPath))), taggedSrc);
    const state2 = JSON.parse(fs.readFileSync(path.join(lib(), '.papyr', 'state.json'), 'utf8'));
    check('state.json still names the paper in a folder', state2.currentPaper === `papers/${relPath}`,
      JSON.stringify(state2));

    // 5b-ii. Collection header shows a paper count
    const headerFor = (name) => `
      [...document.querySelectorAll('#paper-list li.collection-header')]
        .find(h => h.querySelector('.name')?.textContent === ${JSON.stringify(name)})`;
    check('header shows paper count',
      (await js(`${headerFor('e2e-collection')}?.querySelector('.count')?.textContent`)) === '1');

    // 5b-iii. Click folds the group (hides its papers), second click unfolds.
    // Intent (a folder felt slow to expand and collapse): the fold lands in the
    // click's own task, with no single-click wait, so it paints on the next frame.
    const visibleBefore = await js(`document.querySelectorAll('#paper-list li.paper').length`);
    const visibleFolded = await js(`(() => { ${headerFor('e2e-collection')}
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      return document.querySelectorAll('#paper-list li.paper').length; })()`);
    check('a header click folds the group at once', visibleFolded === visibleBefore - 1,
      `${visibleBefore} -> ${visibleFolded}`);
    check('fold state persisted', JSON.parse(fs.readFileSync(
      path.join(require('electron').app.getPath('userData'), 'config.json'), 'utf8'
    )).ui.collapsedCollections.includes('e2e-collection'));
    check('a header click unfolds the group at once', (await js(`(() => { ${headerFor('e2e-collection')}
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      return document.querySelectorAll('#paper-list li.paper').length; })()`)) === visibleBefore);
    // A double-click renames the group and leaves its fold as it was: the
    // second click undoes the first click's fold before the rename box opens.
    const renameBox = await js(`(() => {
      ${headerFor('e2e-collection')}.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      const second = ${headerFor('e2e-collection')};
      second.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
      second.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
      const input = document.querySelector('#paper-list li.collection-header input');
      return { value: input?.value, focused: document.activeElement === input,
        papers: document.querySelectorAll('#paper-list li.paper').length }; })()`);
    check('header double-click renames without folding',
      renameBox.value === 'e2e-collection' && renameBox.focused && renameBox.papers === visibleBefore, JSON.stringify(renameBox));
    await js(`document.querySelector('#paper-list li.collection-header input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(300);
    check('fold state unchanged after a header double-click', !JSON.parse(fs.readFileSync(
      path.join(require('electron').app.getPath('userData'), 'config.json'), 'utf8'
    )).ui.collapsedCollections.includes('e2e-collection'));

    // 5b-iii-b. Cmd+Shift+T folds every group at once; again expands them all
    const foldAll = `window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', metaKey: true, shiftKey: true }))`;
    await js(foldAll);
    check('fold-all hides all papers',
      (await js(`document.querySelectorAll('#paper-list li.paper').length`)) === 0);
    check('fold-all persisted', JSON.parse(fs.readFileSync(
      path.join(require('electron').app.getPath('userData'), 'config.json'), 'utf8'
    )).ui.collapsedCollections.includes('e2e-collection'));
    await js(foldAll);
    check('expand-all shows all papers again',
      (await js(`document.querySelectorAll('#paper-list li.paper').length`)) === visibleBefore);

    // 5b-iii-c. Search box filters across groups (name + collection), Enter
    // opens the top match, Esc clears, ⌘⇧F focuses it
    const search = (text) => js(`(() => { const s = document.getElementById('paper-search');
      s.value = ${JSON.stringify(text)}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const shownTitles = () => js(`[...document.querySelectorAll('#paper-list li.paper')].map(li => li.title)`);
    await search('beta');
    check('search filters by paper name', JSON.stringify(await shownTitles()) === JSON.stringify(['Beta Paper.pdf']),
      JSON.stringify(await shownTitles()));
    await search('e2e-coll');
    check('search matches collection name', JSON.stringify(await shownTitles()) === JSON.stringify([relPath]),
      JSON.stringify(await shownTitles()));
    await search('no-such-paper-xyz');
    check('search with no match shows a notice',
      (await shownTitles()).length === 0 && (await js(`!!document.querySelector('#paper-list li.no-results')`)));
    await search('beta');
    await js(`document.getElementById('paper-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await sleep(600);
    check('enter opens the top search match',
      (await js(`document.querySelector('#paper-list li.selected')?.title`)) === 'Beta Paper.pdf');
    await js(`document.getElementById('paper-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    check('esc clears the search', (await js(`document.getElementById('paper-search').value`)) === '' &&
      (await js(`document.querySelectorAll('#paper-list li.paper').length`)) === visibleBefore);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true }))`);
    check('search shortcut focuses the box', (await js(`document.activeElement?.id`)) === 'paper-search');
    await js(`document.getElementById('paper-search').blur()`);
    // back to the original selection for the checks that follow
    await js(`[...document.querySelectorAll('#paper-list li.paper')].find(li => li.title === ${JSON.stringify(relPath)}).click()`);
    await sleep(800);
    check('original paper reselected after search',
      (await js(`document.querySelector('#paper-list li.selected')?.title`)) === relPath);

    // 5b-iv. Rename the folder; the list, sidebar, and selection all follow
    await js(`window.papyr.renameCollection('e2e-collection', 'e2e-renamed')`);
    await sleep(1500);
    check('a renamed folder keeps its papers in the list', foldersOnDisk().folders.join() === 'e2e-renamed' &&
      foldersOnDisk().papers[relBase]?.join() === 'e2e-renamed', JSON.stringify(foldersOnDisk()));
    check('renamed header in sidebar', await js(`!!${headerFor('e2e-renamed')}`));
    check('selection stays in the renamed folder', (await js(`(() => { const li = document.querySelector('#paper-list li.selected');
      let h = li; while (h && !h.matches('.collection-header')) h = h.previousElementSibling;
      return li?.title + ' in ' + h?.querySelector('.name').textContent; })()`)) === `${relPath} in e2e-renamed`);

    await js(`window.papyr.untagPaper(${JSON.stringify(relBase)}, 'e2e-renamed')`);
    await sleep(1500);
    check('a paper taken out of its last folder stays in papers/', fs.existsSync(srcPdf) && !(relBase in foldersOnDisk().papers));

    // 5b-v. Intent: a paper can be in several folders, shown as
    // chips with an x on top of it; a folder dragged from the Library onto the
    // paper adds it, and nothing here moves a PDF or the page being read.
    // Drags are the browser's own, so what refuses a drop refuses it here.
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    let dragData = null;
    dbg.on('message', (_e, method, params) => { if (method === 'Input.dragIntercepted') dragData = params.data; });
    await dbg.sendCommand('Input.setInterceptDrags', { enabled: true });
    const center = (el) => js(`(() => { const el = ${el}; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const mouse = (type, p) => dbg.sendCommand('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    const drag = async (from, to, held) => {
      const start = await center(from);
      dragData = null;
      await mouse('mousePressed', start);
      for (let i = 1; i <= 5; i++) await mouse('mouseMoved', { x: start.x + i * 5, y: start.y + i });
      for (let i = 0; i < 40 && !dragData; i++) await sleep(50);
      if (!dragData) throw new Error(`nothing to drag at ${from}`);
      await sleep(100); // the cover comes up just after the drag starts
      const end = await center(to);
      const at = (type) => dbg.sendCommand('Input.dispatchDragEvent', { type, ...end, data: dragData });
      for (const type of ['dragEnter', 'dragOver', 'dragOver']) await at(type);
      const seen = held ? await js(held) : null;
      await at('drop');
      await mouse('mouseReleased', end);
      return seen;
    };
    const chips = () => js(`[...document.querySelectorAll('.folder-chip > span')].map(s => s.textContent).join()`);
    const chipsAre = (names) => waitFor(`[...document.querySelectorAll('.folder-chip > span')].map(s => s.textContent).join() === ${JSON.stringify(names)}`);
    // each row of a paper, as "<folder>" when filled and "(<folder>)" when only marked
    const rowsOf = (title) => js(`(() => { let group = ''; const out = [];
      for (const li of document.querySelectorAll('#paper-list li')) {
        if (li.matches('.collection-header')) group = li.querySelector('.name').textContent;
        else if (li.title === ${JSON.stringify(title)}) out.push(li.matches('.selected') ? group : '(' + group + ')');
      } return out.join(); })()`);
    const rowIn = (group, title) => `(() => { let h = ${headerFor(group)}; do h = h.nextElementSibling; while (h && h.title !== ${JSON.stringify(title)}); return h; })()`;
    const PAPER = `document.getElementById('pdf-frame')`;
    const CHIP_ROW = `document.getElementById('paper-folders')`;
    const COVER = `(() => { const c = document.getElementById('folder-drop'); return c.hidden ? null : { says: c.textContent, lit: c.classList.contains('over') }; })()`;
    for (const name of ['Humanoid', 'Manipulation', 'RL']) await js(`window.papyr.createCollection(${JSON.stringify(name)})`);
    await waitFor(`!!${headerFor('RL')} && !!${headerFor('Humanoid')} && !!${headerFor('Manipulation')}`);
    check('a paper in no folder says how to add one', /^In no folder\. Drag one here/.test(await js(`${CHIP_ROW}.textContent`)));
    check('the chip row is 38 px high', (await js(`${CHIP_ROW}.getBoundingClientRect().height`)) === 38);
    await js(`document.getElementById('page-next').click()`);
    await waitFor(`document.getElementById('page-label').textContent === '2 / 2'`);
    await js(`(() => { window.__tagLoads = 0; document.getElementById('pdf-frame').addEventListener('load', () => window.__tagLoads++); })()`);
    const untouched = async () => (await js(`window.__tagLoads + ' ' + document.getElementById('page-label').textContent`)) === '0 2 / 2' &&
      (await viewerFrame()?.executeJavaScript(`window.__papyrViewer.currentPageNumber`)) === 2 && fs.existsSync(srcPdf);

    const held = await drag(headerFor('RL'), PAPER, COVER);
    check('a folder held over the page lights it up and names itself', held?.says === 'Add to RL' && held.lit, JSON.stringify(held));
    check('a folder dropped on the page is added, and the page stays', await chipsAre('RL') && await untouched() &&
      foldersOnDisk().papers[relBase]?.join() === 'RL', await chips());
    await drag(headerFor('Humanoid'), CHIP_ROW);
    check('a folder dropped on the chip row is added', await chipsAre('RL,Humanoid') && await untouched(), await chips());
    const again = await drag(headerFor('RL'), PAPER, COVER);
    await sleep(300);
    check('a folder the paper is in already is refused', again?.says === 'Already in RL' && !again.lit && (await chips()) === 'RL,Humanoid' &&
      await js(`document.getElementById('folder-drop').hidden`), JSON.stringify(again));
    await drag(headerFor('Manipulation'), rowIn('Papers', 'Beta Paper.pdf'));
    check('a folder dropped on a paper row is added to that paper', await waitFor(`!!${rowIn('Manipulation', 'Beta Paper.pdf')}`) &&
      foldersOnDisk().papers['Beta Paper']?.join() === 'Manipulation' && (await chips()) === 'RL,Humanoid', JSON.stringify(foldersOnDisk()));
    check('a paper is listed and counted in each folder, with one row filled', (await rowsOf(relPath)) === 'Humanoid,(RL)' &&
      (await js(`['Humanoid', 'RL', 'Papers'].map(n => [...document.querySelectorAll('#paper-list li.collection-header')]
        .find(h => h.querySelector('.name').textContent === n).querySelector('.count').textContent).join()`)) === '1,1,0', await rowsOf(relPath));
    await js(`${headerFor('Humanoid')}.click()`);
    check('folding the filled row fills the next one', (await rowsOf(relPath)) === 'RL', await rowsOf(relPath));
    await js(`${headerFor('Humanoid')}.click()`);
    for (const word of ['humanoid', 'rl alpha']) {
      await search(word);
      check(`search finds a paper by any of its folders: ${word}`, (await rowsOf(relPath)) === 'Humanoid,(RL)', await rowsOf(relPath));
    }
    await search('');

    // The approved answer: a paper dragged onto a folder is added and keeps its others.
    await drag(rowIn('RL', relPath), headerFor('Manipulation'));
    check('a paper dragged onto a folder is added and keeps the others', await chipsAre('RL,Humanoid,Manipulation') && await untouched(), await chips());
    await drag(rowIn('RL', relPath), headerFor('Papers'));
    await sleep(300);
    check('a paper dragged onto Papers keeps its folders', (await chips()) === 'RL,Humanoid,Manipulation', await chips());

    const noteBefore = fs.readFileSync(notePath, 'utf8');
    await js(`window.papyr.setStarred(${JSON.stringify(relBase)}, true)`);
    await js(`document.querySelectorAll('.folder-chip button')[1].focus()`);
    await js(`document.activeElement.click()`);
    check('an x takes the paper out of that folder only', await chipsAre('RL,Manipulation') && await untouched(), await chips());
    check('after an x the focus is on the next chip', (await js(`document.activeElement.title`)) === 'Take this paper out of Manipulation');
    for (const left of ['Manipulation', '']) {
      await js(`document.querySelector('.folder-chip button').click()`);
      await chipsAre(left);
    }
    check('the last x leaves the paper, page, note and star as they were', (await chips()) === '' && await untouched() &&
      fs.readFileSync(notePath, 'utf8') === noteBefore && (await library.loadStars(lib())).has(relBase) &&
      (await waitFor(`!!${rowIn('Papers', relPath)}`)), await rowsOf(relPath));
    await js(`window.papyr.setStarred(${JSON.stringify(relBase)}, false)`);

    // An edit made outside the app, as the assistant makes it, shows live.
    fs.writeFileSync(foldersFile, JSON.stringify({ folders: ['Humanoid', 'Manipulation', 'RL', 'e2e-renamed'], papers: { [relBase]: ['Humanoid', 'RL'], 'Beta Paper': ['RL'] } }));
    check('an edit to the list shows without a restart', await chipsAre('Humanoid,RL') && await untouched(), await chips());
    const broken = '{ "folders": [';
    const good = fs.readFileSync(foldersFile, 'utf8');
    fs.writeFileSync(foldersFile, broken);
    check('a broken list is named on the paper', await waitFor(`/folders\\.json/.test(${CHIP_ROW}.textContent) && document.querySelectorAll('.folder-chip').length === 0`),
      await js(`${CHIP_ROW}.textContent`));
    check('and is not written over', fs.readFileSync(foldersFile, 'utf8') === broken && await untouched());
    fs.writeFileSync(foldersFile, good);
    check('a repaired list brings the folders back', await chipsAre('Humanoid,RL'), await chips());

    // A PDF filed the old way, into a subfolder, while Papyr is open.
    fs.mkdirSync(path.join(lib(), 'papers', 'Real2Sim'));
    fs.renameSync(srcPdf, path.join(lib(), 'papers', 'Real2Sim', relPath));
    check('a PDF moved into a subfolder is tagged and moves back up', await chipsAre('Humanoid,RL,Real2Sim') && await untouched(), await chips());

    // Removing a folder asks first and says how many papers stay.
    const { dialog } = require('electron');
    const realBox = dialog.showMessageBox;
    const asked = [];
    let answer = 1;
    dialog.showMessageBox = async (_win, options) => { asked.push(`${options.message} ${options.detail}`); return { response: answer }; };
    try {
      await js(`${headerFor('RL')}.querySelector('.folder-remove').click()`);
      await sleep(500);
      check('removing a folder asks first, and Cancel keeps it', asked.join() === 'Remove the folder "RL"? Its 2 papers stay in your library.' &&
        (await chips()) === 'Humanoid,RL,Real2Sim' && foldersOnDisk().folders.includes('RL'), asked.join());
      answer = 0;
      await js(`${headerFor('RL')}.querySelector('.folder-remove').click()`);
      check('a removed folder leaves every paper in the library', await chipsAre('Humanoid,Real2Sim') && await untouched() &&
        (await js(`!${headerFor('RL')} && !!${rowIn('Papers', 'Beta Paper.pdf')}`)) && !foldersOnDisk().folders.includes('RL'), await chips());
      for (const name of ['Humanoid', 'Manipulation', 'Real2Sim']) {
        await js(`${headerFor(name)}.querySelector('.folder-remove').click()`);
        await waitFor(`!${headerFor(name)}`);
      }
    } finally {
      dialog.showMessageBox = realBox;
      dbg.detach();
    }
    await js(`document.getElementById('page-prev').click()`);
    await waitFor(`document.getElementById('page-label').textContent === '1 / 2'`);

    // 5c. Divider drag resizes panes and persists
    const noteWidthBefore = await js(`document.getElementById('note-pane').getBoundingClientRect().width`);
    await js(`
      (() => { const d = document.querySelectorAll('#columns .vdivider')[0];
        const r = d.getBoundingClientRect();
        d.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.x + 3, clientY: 300, bubbles: true }));
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.x + 123, clientY: 300 }));
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: r.x + 123, clientY: 300 })); })()
    `);
    const noteWidthAfter = await js(`document.getElementById('note-pane').getBoundingClientRect().width`);
    check('divider drag resizes panes', noteWidthBefore - noteWidthAfter > 60,
      `${noteWidthBefore} -> ${noteWidthAfter}`);
    await sleep(300);
    const configOnDisk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
    check('layout persisted to config.json', Array.isArray(configOnDisk.ui && configOnDisk.ui.layout && configOnDisk.ui.layout.columns),
      JSON.stringify(configOnDisk.ui && configOnDisk.ui.layout));
    check('last paper persisted to config.json', typeof (configOnDisk.ui && configOnDisk.ui.lastPaper) === 'string',
      JSON.stringify(configOnDisk.ui && configOnDisk.ui.lastPaper));

    // 5c-ii. Drag the note pane onto the assistant's bottom half → vertical split
    await js(`
      (() => { const h = document.querySelector('#note-pane .pane-header');
        const hr = h.getBoundingClientRect();
        h.dispatchEvent(new PointerEvent('pointerdown', { clientX: hr.x + 40, clientY: hr.y + 8, bubbles: true }));
        const tr = document.getElementById('term-pane').getBoundingClientRect();
        const x = tr.x + tr.width / 2, y = tr.y + tr.height * 0.8;
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x - 30, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y })); })()
    `);
    await sleep(400);
    check('pane docked below assistant', await js(`
      (() => { const n = document.getElementById('note-pane').getBoundingClientRect();
        const t = document.getElementById('term-pane').getBoundingClientRect();
        return Math.abs(n.left - t.left) < 2 && n.top > t.bottom; })()
    `));
    const layoutAfterDock = JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8')
    ).ui.layout;
    check('docked layout persisted', layoutAfterDock.columns.some(
      (c) => c.panes.length === 2 && c.panes[0].id === 'term' && c.panes[1].id === 'note'
    ), JSON.stringify(layoutAfterDock));

    // 5c-ii-b. Second rearrange leaves a lone pane in a column — it must fill
    // the full height (regression: flex-grow sums < 1 left dead space)
    await js(`
      (() => { const h = document.querySelector('#term-pane .pane-header');
        const hr = h.getBoundingClientRect();
        h.dispatchEvent(new PointerEvent('pointerdown', { clientX: hr.x + 40, clientY: hr.y + 8, bubbles: true }));
        const pr = document.getElementById('pdf-pane').getBoundingClientRect();
        const x = pr.x + pr.width / 2, y = pr.y + pr.height * 0.25;
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x - 30, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y })); })()
    `);
    await sleep(400);
    const fills = await js(`
      (() => { const note = document.getElementById('note-pane').getBoundingClientRect();
        const cols = document.getElementById('columns').getBoundingClientRect();
        return { pane: note.height, col: cols.height }; })()
    `);
    check('lone pane fills its column (no dead space)',
      Math.abs(fills.pane - fills.col) < 2, JSON.stringify(fills));

    // 5c-iii. One theme button switches the paper and every panel together.
    // Intent: a single dark mode button for the PDF and the panels,
    // shared by both windows.
    const cfgOnDisk = () => JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
    const frameDark = () => viewerFrame()?.executeJavaScript(`document.documentElement.classList.contains('papyr-dark')`);
    check('no separate PDF dark control', await js(`!document.getElementById('pdf-dark')`));
    // xterm paints its text in the theme's foreground (term.js), the panels in --ink
    // (styles.css); the two palettes are written separately, so they must agree.
    const termInk = () => js(`getComputedStyle(document.querySelector('#term .xterm-rows')).color`);
    const cssInk = () => js(`(() => { const p = document.createElement('i'); p.style.color = 'var(--ink)';
      document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; })()`);
    const startTheme = await js(`document.documentElement.classList.contains('theme-dark') ? 'dark' : 'light'`);
    const [startInk, startCssInk] = [await termInk(), await cssInk()];
    await js(`document.getElementById('theme-toggle').click()`);
    const darkNow = startTheme === 'light';
    await sleep(300);
    check('theme button switches the panels', (await js(`document.documentElement.classList.contains('theme-dark')`)) === darkNow);
    check('theme button switches the paper', (await frameDark()) === darkNow);
    const themeLabel = () => js(`document.getElementById('theme-toggle').textContent.trim()`);
    const labelAfterFirst = await themeLabel();
    check('theme persisted once for every window', cfgOnDisk().theme === (darkNow ? 'dark' : 'light') &&
      !('pdfDark' in (cfgOnDisk().ui || {})) && !('pdfDark' in (cfgOnDisk().workspaceUi || {})), JSON.stringify(cfgOnDisk().theme));
    const wsForTheme = sessions.all().find((s) => s.win !== win);
    if (wsForTheme) {
      check('theme reaches the workspace window', await wsForTheme.win.webContents.executeJavaScript(
        `document.documentElement.classList.contains('theme-dark')`) === darkNow);
    }
    const [tInk, pInk] = [await termInk(), await cssInk()];
    check('terminal text follows the theme', startInk === startCssInk && tInk === pInk && tInk !== startInk,
      JSON.stringify({ startInk, startCssInk, tInk, pInk }));
    await js(`document.getElementById('theme-toggle').click()`);
    await sleep(300);
    check('theme button switches back', (await js(`document.documentElement.classList.contains('theme-dark')`)) === !darkNow &&
      (await frameDark()) === !darkNow);
    const labelAfterSecond = await themeLabel();
    // Intent: a theme that cannot be saved is not shown, so the two
    // windows never disagree.
    const cfgPath = path.join(app.getPath('userData'), 'config.json');
    const themeBeforeFail = await js(`document.documentElement.classList.contains('theme-dark')`);
    const cfgMode = fs.statSync(cfgPath).mode & 0o777;
    fs.chmodSync(cfgPath, 0o444);
    try {
      await js(`document.getElementById('theme-toggle').click()`);
      await waitFor(`!!window.__papyrThemeError`, 2000);
    } finally {
      fs.chmodSync(cfgPath, cfgMode);
    }
    check('an unsaved theme leaves every window as it was', (await js(`document.documentElement.classList.contains('theme-dark')`)) === themeBeforeFail &&
      (await frameDark()) === themeBeforeFail && cfgOnDisk().theme === config.get().theme &&
      (!wsForTheme || (await wsForTheme.win.webContents.executeJavaScript(`document.documentElement.classList.contains('theme-dark')`)) === themeBeforeFail) &&
      /not saved/i.test(await themeLabel()), `${await themeLabel()} ${cfgOnDisk().theme}`);
    check('theme button names the other mode', labelAfterFirst === (darkNow ? 'Light mode' : 'Dark mode') &&
      labelAfterSecond === (darkNow ? 'Dark mode' : 'Light mode'), `${labelAfterFirst} / ${labelAfterSecond}`);

    // 5c-iv. Minimize / restore panes — the PDF must NOT reload through any of it
    await js(`
      (() => { window.__pdfLoads = 0;
        document.getElementById('pdf-frame').addEventListener('load', () => window.__pdfLoads++); })()
    `);
    // Intent: a pane comes back to its column, position and size.
    const allRects = () => js(`JSON.stringify(['pdf', 'note', 'term'].map(id => document.getElementById(id + '-pane').getBoundingClientRect()))`);
    // from a custom split of the two stacked panes
    await js(`(() => { const d = document.querySelector('#columns .hdivider'); d.focus();
      for (let i = 0; i < 3; i++) d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); })()`);
    await sleep(200);
    const rectsBeforeMin = await allRects();
    await js(`document.querySelector('#note-pane .pane-min').click()`);
    await sleep(300);
    check('minimized pane hidden', await js(`document.getElementById('note-pane').clientWidth === 0`));
    check('restore chip appears', await js(`
      [...document.querySelectorAll('#minimized-dock .dock-chip')].some(c => c.textContent.includes('note'))
    `));
    check('minimized state persisted',
      (config.get().ui.layout.minimized || []).includes('note'),
      JSON.stringify(config.get().ui.layout));
    await js(`
      [...document.querySelectorAll('#minimized-dock .dock-chip')].find(c => c.textContent.includes('note')).click()
    `);
    await sleep(300);
    check('restored pane visible', await js(`document.getElementById('note-pane').clientWidth > 0`));
    check('restored pane returns to its place and size', (await allRects()) === rectsBeforeMin, `${rectsBeforeMin} -> ${await allRects()}`);
    const savedBeforeMin = JSON.stringify(config.get().ui.layout);
    // Hide panes from the View menu, then bring them back from the dock in the
    // given order; the arrangement on screen and on disk must come back whole.
    const LABEL = { pdf: 'paper', note: 'note', term: 'terminal' };
    const showFromDock = async (ids) => {
      for (const id of ids) {
        await js(`[...document.querySelectorAll('#minimized-dock .dock-chip')].find(c => c.textContent.trim() === ${JSON.stringify(`Show ${LABEL[id]}`)}).click()`);
        await sleep(250);
      }
    };
    const hidePanes = async (ids) => {
      for (const id of ids) {
        win.webContents.send('menu:command', `toggle-${id}`);
        await sleep(250);
      }
      return js(`${JSON.stringify(ids)}.every(id => document.getElementById(id + '-pane').classList.contains('minimized'))`);
    };
    const restoreOrders = async (layoutName, rectsBefore, savedBefore, pairs) => {
      for (const [hide, show] of pairs) {
        const hid = await hidePanes(hide);
        await showFromDock(show);
        const [rects, saved] = [await allRects(), JSON.stringify(config.get().ui.layout)];
        check(`${layoutName}: ${hide.join(' and ')} hidden, then shown as ${show.join(' then ')}, return to the same layout`,
          hid && rects === rectsBefore && saved === savedBefore, `${rectsBefore} -> ${rects} / ${savedBefore} -> ${saved}`);
      }
    };
    // both orders for the two panes stacked in one column, and for one of
    // them with the pane in the other column
    const stackCol = JSON.parse(savedBeforeMin).columns.find((c) => c.panes.length === 2);
    check('a column holds two stacked panes to restore', !!stackCol, savedBeforeMin);
    const mates = stackCol ? stackCol.panes.map((p) => p.id) : ['note', 'term'];
    const loner = ['pdf', 'note', 'term'].find((id) => !mates.includes(id));
    await restoreOrders('stacked', rectsBeforeMin, savedBeforeMin, [
      [mates, mates],
      [mates, [...mates].reverse()],
      [[mates[1], loner], [mates[1], loner]],
      [[mates[1], loner], [loner, mates[1]]],
    ]);
    await hidePanes(['pdf', 'note']);
    win.webContents.send('menu:command', 'toggle-term');
    await sleep(250);
    check('last pane cannot be minimized', await js(`document.getElementById('term-pane').clientWidth > 0`));
    await showFromDock(['note', 'pdf']);
    check('all panes restored', await js(`
      ['pdf', 'note', 'term'].every(id => document.getElementById(id + '-pane').clientWidth > 0)
    `));
    check('panes restored in reverse order return to the same layout', (await allRects()) === rectsBeforeMin &&
      JSON.stringify(config.get().ui.layout) === savedBeforeMin, `${rectsBeforeMin} -> ${await allRects()}`);
    check('pdf did not reload during minimize/restore', (await js(`window.__pdfLoads`)) === 0,
      `loads=${await js(`window.__pdfLoads`)}`);

    // The terminal runs the stand-in shell from scripts/e2e.sh, which logs each
    // start (process id and folder) and records the exact bytes typed into it.
    const ptyLog = process.env.PAPYR_E2E_PTY_LOG;
    const ptyBytes = () => (ptyLog && fs.existsSync(ptyLog) ? fs.readFileSync(ptyLog, 'latin1') : '');
    const startLines = () => (ptyLog && fs.existsSync(`${ptyLog}.starts`) ? fs.readFileSync(`${ptyLog}.starts`, 'utf8') : '')
      .split('\n').filter(Boolean).map((l) => { const [, pid, ...dir] = l.split(' '); return { pid: Number(pid), dir: dir.join(' ') }; });
    const startsIn = (folder) => startLines().filter((l) => l.dir === fs.realpathSync(folder));
    const ptyStarts = () => startLines().length;
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const libStarts = () => startsIn(lib());
    const termStatus = () => js(`document.getElementById('term-status').textContent.trim()`);

    // 5c-v. Intent: the terminal header shows the real session
    // state and asks before a switch restarts it.
    check('terminal header shows the running session', (await termStatus()) === 'Running' && alive(libStarts().at(-1)?.pid),
      `${await termStatus()} ${JSON.stringify(libStarts().at(-1))}`);
    const assistantBefore = config.get().assistant;
    const startsBeforeAsk = libStarts();
    await js(`document.getElementById('assistant-switch').click()`);
    check('assistant switch asks before restarting', await js(`!document.getElementById('assistant-confirm').hidden &&
      /restarts this session/.test(document.getElementById('assistant-confirm-text').textContent)`) && config.get().assistant === assistantBefore);
    await js(`document.getElementById('assistant-confirm-no').click()`);
    await sleep(300);
    check('cancelling keeps the assistant and its session', await js(`document.getElementById('assistant-confirm').hidden`) &&
      config.get().assistant === assistantBefore && libStarts().length === startsBeforeAsk.length && alive(startsBeforeAsk.at(-1).pid),
      JSON.stringify(libStarts()));

    // 5c-vi. Quote button: selection + source go into the prompt unsent, and a
    // hidden terminal is brought back for it.
    const typedSince = async (before, ms = 3000) => {
      const end = Date.now() + ms;
      let now = ptyBytes();
      while (now.length === before.length && Date.now() < end) {
        await sleep(100);
        now = ptyBytes();
      }
      await sleep(200); // the rest of one write
      return Buffer.from(ptyBytes(), 'latin1').subarray(Buffer.byteLength(before, 'latin1')).toString('utf8');
    };
    const selectHello = () => viewerFrame()?.executeJavaScript(`(() => {
      const el = [...document.querySelectorAll('.textLayer span')].find(n => n.textContent.includes('Hello'));
      const r = document.createRange(); r.selectNodeContents(el);
      getSelection().removeAllRanges(); getSelection().addRange(r);
      return getSelection().toString();
    })()`);
    const quotedBase = path.basename(await js(`document.querySelector('#paper-list li.selected').title`), '.pdf');
    // Hiding the terminal resizes the paper, which re-fits its pages and
    // drops a selection made meanwhile: select once the pages hold still.
    const paperSettled = async () => {
      let last = '';
      for (let i = 0; i < 40; i++) {
        const frameBox = await js(`(() => { const f = document.getElementById('pdf-frame'); return [f.clientWidth, f.clientHeight]; })()`);
        const now = await viewerFrame()?.executeJavaScript(`JSON.stringify([innerWidth, innerHeight, getComputedStyle(document.querySelector('.page')).width,
          document.querySelectorAll('.page .loadingIcon').length, document.querySelectorAll('.textLayer span').length])`);
        const [w, h, , loading, spans] = JSON.parse(now || '[]');
        if (now === last && w === frameBox[0] && h === frameBox[1] && loading === 0 && spans > 0) return true;
        last = now;
        await sleep(150);
      }
      return false;
    };
    win.webContents.send('menu:command', 'toggle-term');
    await waitFor(`document.getElementById('term-pane').classList.contains('minimized')`, 2000);
    await paperSettled();
    await selectHello();
    const beforeQuote = ptyBytes();
    await js(`document.getElementById('quote-btn').click()`);
    const typed = await typedSince(beforeQuote);
    check('quote button types the selection and its page into the terminal, unsent', typed === `"Hello Papyr" (${quotedBase}, p.1) `, JSON.stringify(typed));
    check('quote reveals and focuses the terminal', await js(`!document.getElementById('term-pane').classList.contains('minimized') &&
      !!document.activeElement?.closest('#term-pane')`));
    // A passage and a paper name carrying Enter, Escape sequences and other
    // control characters arrive as one plain line: nothing in either can
    // submit or drive the prompt.
    const renameSelected = async (name) => {
      await js(`document.querySelector('#paper-list li.selected').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await js(`(() => { const input = document.querySelector('#paper-list .rename-input');
        input.value = ${JSON.stringify(name)};
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
      return waitFor(`document.querySelector('#paper-list li.selected')?.title === ${JSON.stringify(`${name}.pdf`)}`, 4000);
    };
    const controlName = 'Ctl\tName\u001b[1m\u0007End';
    const renamed = await renameSelected(controlName);
    const beforeControls = ptyBytes();
    await viewerFrame()?.executeJavaScript(`window.parent.postMessage({ type: 'papyr-quote', text: 'one\\r\\ntwo\\u001b[2J three\\u0007\\tfour\\u009b five\\u0004', page: 2 }, '*')`);
    const typedControls = await typedSince(beforeControls);
    check('quote turns control characters in a passage and a paper name into spaces', renamed &&
      typedControls === '"one two [2J three four five" (Ctl Name [1m End, p.2) ', JSON.stringify(typedControls));
    check('paper name restored after the control-character quote', await renameSelected(quotedBase));
    await viewerFrame()?.executeJavaScript(`getSelection().removeAllRanges()`);
    await js(`getSelection().removeAllRanges(); document.activeElement?.blur()`);
    const beforeEmpty = ptyBytes();
    await js(`document.getElementById('quote-btn').click()`);
    await sleep(600);
    check('quote with nothing selected types nothing', ptyBytes() === beforeEmpty, JSON.stringify(ptyBytes().slice(beforeEmpty.length)));
    // Tab on a link in the paper moves focus instead of toggling a pane
    const termMinBeforeLink = await js(`document.getElementById('term-pane').classList.contains('minimized')`);
    const linkTab = await viewerFrame()?.executeJavaScript(`(() => { const a = document.querySelector('.annotationLayer a[href]'); if (!a) return 'no link';
      const ev = new KeyboardEvent('keydown', { code: 'Tab', key: 'Tab', bubbles: true, cancelable: true }); a.dispatchEvent(ev); return ev.defaultPrevented; })()`);
    await sleep(200);
    check('tab on a link in the paper is left to move focus', linkTab === false &&
      (await js(`document.getElementById('term-pane').classList.contains('minimized')`)) === termMinBeforeLink, String(linkTab));

    // Intent: when the session really ends, Quote types nothing, keeps the
    // selection and offers Restart, which starts a new session. Writes are
    // observed where the renderer's input reaches the terminal process, so a
    // write to a session that is gone counts even though nothing receives it.
    const libPty = sessions.byContents(win.webContents).pty;
    const realWrite = libPty.write;
    const writes = [];
    libPty.write = (data) => { writes.push(data); return realWrite(data); };
    const endedPid = libStarts().at(-1).pid;
    fs.writeFileSync(`${ptyLog}.stop.${endedPid}`, ''); // the stand-in exits on its own
    check('a session that ends shows Exited and offers Restart', await waitFor(`!document.getElementById('term-restart').hidden &&
      /^Exited/.test(document.getElementById('term-status').textContent)`, 3000), await termStatus());
    await selectHello();
    const writesBeforeStopped = writes.length;
    await js(`document.getElementById('quote-btn').click()`);
    await sleep(600);
    check('quote into an ended session sends nothing to the terminal', writes.length === writesBeforeStopped, JSON.stringify(writes.slice(writesBeforeStopped)));
    check('quote into an ended session keeps the selection and offers Restart',
      /Hello/.test((await viewerFrame()?.executeJavaScript(`getSelection().toString()`)) || '') &&
      await js(`document.activeElement?.id === 'term-restart' && /restart to quote/i.test(document.getElementById('term-status').textContent)`),
      await js(`document.getElementById('term-status').textContent + ' / ' + document.activeElement?.id`));
    const startsBeforeRestart = libStarts().length;
    await js(`document.getElementById('term-restart').click()`);
    const restarted = await waitFor(`document.getElementById('term-status').textContent.trim() === 'Running'`, 4000);
    await sleep(300);
    const restartedPid = libStarts().at(-1)?.pid;
    check('restart brings the session back', restarted && libStarts().length === startsBeforeRestart + 1 &&
      restartedPid !== endedPid && alive(restartedPid), `${await termStatus()} ${JSON.stringify(libStarts())}`);
    // A session that cannot start says so, takes no quote and offers Restart.
    const realStart = libPty.start;
    libPty.start = () => { throw new Error('no shell to run'); };
    try {
      await js(`TermPane.restart()`);
      check('a session that cannot start says so and offers Restart', await waitFor(`document.getElementById('term-status').textContent.trim() === 'Could not start' &&
        !document.getElementById('term-restart').hidden`, 3000), await termStatus());
      await selectHello();
      const writesBeforeFailed = writes.length;
      await js(`document.getElementById('quote-btn').click()`);
      await sleep(400);
      check('quote into a session that did not start sends nothing to the terminal', writes.length === writesBeforeFailed &&
        /restart to quote/i.test(await termStatus()), `${await termStatus()} ${JSON.stringify(writes.slice(writesBeforeFailed))}`);
    } finally {
      libPty.start = realStart;
      libPty.write = realWrite;
    }
    await js(`document.getElementById('term-restart').click()`);
    check('restart after a failed start brings the session back', await waitFor(`document.getElementById('term-status').textContent.trim() === 'Running'`, 4000) &&
      alive(libStarts().at(-1)?.pid));

    // 5c-vii. Three columns from the View menu; a narrow window stacks them for
    // now without saving that, and the Library opens over the paper.
    win.webContents.send('menu:command', 'layout-columns');
    check('three-column layout from the View menu', await waitFor(`(() => {
      const ids = ['pdf', 'note', 'term'].map(id => document.getElementById(id + '-pane').getBoundingClientRect());
      return ids[0].right <= ids[1].left + 2 && ids[1].right <= ids[2].left + 2 && Math.abs(ids[0].top - ids[2].top) < 2;
    })()`, 2000));
    await sleep(300);
    check('three-column layout saved', (config.get().ui.layout?.columns || []).length === 3, JSON.stringify(config.get().ui.layout));
    const savedColumns = JSON.stringify(config.get().ui.layout);
    win.setContentSize(1024, 700);
    const compactStacked = await waitFor(`(() => {
      const n = document.getElementById('note-pane').getBoundingClientRect();
      const t = document.getElementById('term-pane').getBoundingClientRect();
      return Math.abs(n.left - t.left) < 2 && t.top > n.top;
    })()`, 3000);
    check('narrow window stacks note over terminal', compactStacked);
    await sleep(400);
    check('narrow stacking is not saved', JSON.stringify(config.get().ui.layout) === savedColumns);
    win.setContentSize(1600, 1000);
    check('wide window brings the saved columns back', await waitFor(`(() => {
      const n = document.getElementById('note-pane').getBoundingClientRect();
      const t = document.getElementById('term-pane').getBoundingClientRect();
      return n.right <= t.left + 2;
    })()`, 3000));
    await sleep(300);
    const rects3 = await allRects();
    const saved3 = JSON.stringify(config.get().ui.layout);
    await restoreOrders('three columns', rects3, saved3, [
      [['note', 'term'], ['term', 'note']],
      [['pdf', 'term'], ['term', 'pdf']],
      [['pdf', 'term'], ['pdf', 'term']],
    ]);
    // Intent: a focused divider moves with the arrow keys, and a deliberate
    // change to the paper's width in three columns splits what remains evenly
    // between note and terminal. Both are saved as drawn.
    const rectOf = (id) => js(`(() => { const r = document.getElementById('${id}-pane').getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
    const sizes = () => config.get().ui.layout.columns.map((c) => c.size);
    const shareOf = (list, i) => list[i] / list.reduce((a, b) => a + b, 0);
    const drawnShares = async () => {
      const w = [await rectOf('pdf'), await rectOf('note'), await rectOf('term')].map((r) => r.width);
      return w.map((x) => x / w.reduce((a, b) => a + b, 0));
    };
    const startsBeforeLayout = ptyStarts();
    await js(`window.__pdfLoads = 0`);
    const savedBeforeKeys = sizes();
    await js(`document.querySelectorAll('#columns .vdivider')[1].focus()`);
    for (let i = 0; i < 4; i++) {
      await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
    }
    await sleep(200);
    const [unevenNote, unevenTerm] = [await rectOf('note'), await rectOf('term')];
    check('arrow keys move a focused divider', unevenTerm.width - unevenNote.width > 80, `${unevenNote.width} / ${unevenTerm.width}`);
    const savedUneven = sizes();
    const drawnUneven = await drawnShares();
    check('keyboard resize saved as drawn', Math.abs(shareOf(savedUneven, 1) - drawnUneven[1]) < 0.003 &&
      Math.abs(shareOf(savedUneven, 1) - shareOf(savedBeforeKeys, 1)) > 0.03, JSON.stringify({ savedBeforeKeys, savedUneven, drawnUneven }));
    const paperBefore = await rectOf('pdf');
    await js(`
      (() => { const d = document.querySelectorAll('#columns .vdivider')[0];
        const r = d.getBoundingClientRect();
        d.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.x, clientY: 300, bubbles: true }));
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.x - 160, clientY: 300 }));
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: r.x - 160, clientY: 300 })); })()
    `);
    const [paperAfter, noteCol, termCol] = [await rectOf('pdf'), await rectOf('note'), await rectOf('term')];
    check('paper edge in three columns splits the rest evenly',
      paperBefore.width - paperAfter.width > 150 && Math.abs(noteCol.width - termCol.width) < 2,
      JSON.stringify({ paperBefore, paperAfter, noteCol, termCol }));
    const savedAfterDrag = sizes();
    const drawnAfterDrag = await drawnShares();
    check('three-column resize saved as drawn', savedAfterDrag.length === 3 &&
      Math.abs(shareOf(savedAfterDrag, 0) - drawnAfterDrag[0]) < 0.003 && Math.abs(savedAfterDrag[1] - savedAfterDrag[2]) < 0.01 &&
      shareOf(savedUneven, 0) - shareOf(savedAfterDrag, 0) > 0.05, JSON.stringify({ savedUneven, savedAfterDrag, drawnAfterDrag }));
    // A split made in a wide window (paper and note at their 150 px minimum)
    // stays valid when the paper's edge moves after the window narrows.
    const dragDivider = (i, dx) => js(`(() => { const d = document.querySelectorAll('#columns .vdivider')[${i}];
      const r = d.getBoundingClientRect();
      d.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.x, clientY: 300, bubbles: true }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: r.x + ${dx}, clientY: 300 }));
      window.dispatchEvent(new PointerEvent('pointerup', { clientX: r.x + ${dx}, clientY: 300 })); })()`);
    await dragDivider(0, -3000);
    await dragDivider(1, -3000);
    win.setContentSize(1200, 1000);
    await sleep(600);
    await js(`(() => { const d = document.querySelectorAll('#columns .vdivider')[0]; d.focus();
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()`);
    await sleep(200);
    const squeezed = sizes();
    const squeezedWidths = [await rectOf('pdf'), await rectOf('note'), await rectOf('term')].map((r) => r.width);
    check('a resize after the window narrows saves only valid sizes', squeezed.length === 3 && squeezed.every((x) => x > 0) &&
      squeezedWidths.every((w) => w >= 149), JSON.stringify({ squeezed, squeezedWidths }));
    win.setContentSize(1600, 1000);
    win.webContents.send('menu:command', 'layout-columns');
    await sleep(600);

    // Intent: the paper can be moved like the other panes, by its grip.
    await js(`
      (() => { const g = document.querySelector('#pdf-pane .pane-grip');
        const gr = g.getBoundingClientRect();
        g.dispatchEvent(new PointerEvent('pointerdown', { clientX: gr.x + 8, clientY: gr.y + 8, bubbles: true }));
        const tr = document.getElementById('term-pane').getBoundingClientRect();
        const x = tr.right - 10, y = tr.y + tr.height / 2;
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x - 30, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y })); })()
    `);
    await sleep(400);
    const [movedPaper, movedTerm] = [await rectOf('pdf'), await rectOf('term')];
    check('paper moves by its grip', movedPaper.left > movedTerm.left + 10, JSON.stringify({ movedPaper, movedTerm }));
    check('paper move saved', config.get().ui.layout.columns.at(-1).panes.some((p) => p.id === 'pdf'), JSON.stringify(config.get().ui.layout));

    // Intent: Expand shows the note alone for now; collapsing
    // brings every pane back where it was, and the page controls step aside.
    const layoutBeforeExpand = { pdf: await rectOf('pdf'), note: await rectOf('note'), term: await rectOf('term') };
    const savedBeforeExpand = JSON.stringify(config.get().ui.layout);
    // with a pane already hidden, expanding and collapsing leaves it hidden
    win.webContents.send('menu:command', 'toggle-term');
    await sleep(300);
    const hiddenTermRects = { pdf: await rectOf('pdf'), note: await rectOf('note') };
    const savedHiddenTerm = JSON.stringify(config.get().ui.layout);
    await js(`document.getElementById('note-expand').click()`);
    await sleep(300);
    const expandedWithHidden = await js(`getComputedStyle(document.getElementById('pdf-pane')).display === 'none' &&
      Math.abs(document.getElementById('note-pane').getBoundingClientRect().width - document.getElementById('columns').clientWidth) < 2`);
    await js(`document.getElementById('note-expand').click()`);
    await sleep(300);
    check('expand and collapse keep a hidden pane hidden', expandedWithHidden &&
      JSON.stringify({ pdf: await rectOf('pdf'), note: await rectOf('note') }) === JSON.stringify(hiddenTermRects) &&
      (await js(`document.getElementById('term-pane').classList.contains('minimized')`)) &&
      JSON.stringify(config.get().ui.layout) === savedHiddenTerm, JSON.stringify(config.get().ui.layout));
    // the saved arrangement, hidden pane included, is what a reload draws
    win.webContents.reload();
    await sleep(500);
    await waitFor(`document.getElementById('pdf-frame')?.classList.contains('visible')`, 8000);
    for (let i = 0; i < 40 && !(await viewerFrame()?.executeJavaScript(`!!document.querySelector('.textLayer span')`).catch(() => false)); i++) await sleep(150);
    await sleep(300);
    const reloadedHidden = { pdf: await rectOf('pdf'), note: await rectOf('note') };
    check('a reload draws the saved layout with the hidden pane still hidden',
      (await js(`document.getElementById('term-pane').classList.contains('minimized')`)) &&
      JSON.stringify(reloadedHidden) === JSON.stringify(hiddenTermRects) && JSON.stringify(config.get().ui.layout) === savedHiddenTerm,
      JSON.stringify({ hiddenTermRects, reloadedHidden }));
    await js(`
      (() => { window.__pdfLoads = 0;
        document.getElementById('pdf-frame').addEventListener('load', () => window.__pdfLoads++); })()
    `);
    await showFromDock(['term']);
    check('the hidden pane comes back in place after the reload', JSON.stringify({ pdf: await rectOf('pdf'), note: await rectOf('note'), term: await rectOf('term') }) ===
      JSON.stringify(layoutBeforeExpand) && JSON.stringify(config.get().ui.layout) === savedBeforeExpand);
    await js(`document.getElementById('note-expand').click()`);
    await sleep(300);
    const expanded = await rectOf('note');
    const expandedState = await js(`({ cols: document.getElementById('columns').clientWidth,
      term: getComputedStyle(document.getElementById('term-pane')).display, pageHidden: document.getElementById('page-controls').hidden })`);
    check('expand shows the note alone', Math.abs(expanded.width - expandedState.cols) < 2 && expandedState.term === 'none' && expandedState.pageHidden,
      JSON.stringify({ expanded, expandedState }));
    await js(`document.getElementById('note-expand').click()`);
    await sleep(300);
    const layoutAfterExpand = { pdf: await rectOf('pdf'), note: await rectOf('note'), term: await rectOf('term') };
    check('collapsing restores every pane in place', JSON.stringify(layoutAfterExpand) === JSON.stringify(layoutBeforeExpand) &&
      JSON.stringify(config.get().ui.layout) === savedBeforeExpand && !(await js(`document.getElementById('page-controls').hidden`)),
      JSON.stringify({ layoutBeforeExpand, layoutAfterExpand }));
    check('layout changes keep the paper and terminal sessions', (await js(`window.__pdfLoads`)) === 0 && ptyStarts() === startsBeforeLayout &&
      sessions.byContents(win.webContents).pty.isRunning(), `loads=${await js(`window.__pdfLoads`)} starts=${startsBeforeLayout}->${ptyStarts()}`);

    win.webContents.send('menu:command', 'layout-stack');
    await waitFor(`document.getElementById('note-pane').getBoundingClientRect().left === document.getElementById('term-pane').getBoundingClientRect().left`, 2000);
    win.setContentSize(1024, 700);
    await sleep(500);
    const paperWidth = await js(`document.getElementById('pdf-pane').getBoundingClientRect().width`);
    if (await js(`document.getElementById('app').classList.contains('sidebar-hidden')`)) await js(`document.getElementById('sidebar-toggle').click()`);
    await sleep(200);
    check('library drawer opens over the paper in a narrow window', await js(`!document.getElementById('app').classList.contains('sidebar-hidden') &&
      document.body.classList.contains('drawer-overlay') &&
      Math.abs(document.getElementById('pdf-pane').getBoundingClientRect().width - ${paperWidth}) < 1`),
      `${paperWidth} -> ${await js(`document.getElementById('pdf-pane').getBoundingClientRect().width`)}`);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))`);
    check('escape closes the drawer', await js(`document.getElementById('app').classList.contains('sidebar-hidden')`));
    // Intent: the drawer also closes from inside the paper and from an
    // empty search, a double-click still renames a row in it, and imports
    // dragged over it can still land on its folders.
    const drawerClosed = () => waitFor(`document.getElementById('app').classList.contains('sidebar-hidden')`, 1500);
    const openDrawer = () => js(`document.getElementById('app').classList.contains('sidebar-hidden') && document.getElementById('sidebar-toggle').click()`);
    await openDrawer();
    await viewerFrame()?.executeJavaScript(`document.querySelector('.page').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    check('a click on the paper closes the drawer', await drawerClosed());
    await openDrawer();
    await viewerFrame()?.executeJavaScript(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))`);
    check('escape on the paper closes the drawer', await drawerClosed());
    await openDrawer();
    await js(`(() => { const s = document.getElementById('paper-search'); s.focus();
      s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); })()`);
    check('escape in an empty search closes the drawer', await drawerClosed());
    await openDrawer();
    await js(`(() => { const li = document.querySelector('#paper-list li.paper.selected');
      li.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      li.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
      li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 })); })()`);
    await sleep(700);
    check('double-click renames a row in the drawer', await js(`!document.getElementById('app').classList.contains('sidebar-hidden') &&
      !!document.querySelector('#paper-list input')`));
    await js(`document.querySelector('#paper-list input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    const dropLeft = await js(`(() => { const dt = new DataTransfer(); dt.items.add(new File(['%PDF'], 'x.pdf', { type: 'application/pdf' }));
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
      const left = parseFloat(document.getElementById('drop-hint').style.getPropertyValue('--drop-hint-left'));
      window.dispatchEvent(new DragEvent('dragend', { bubbles: true }));
      return { left, sidebar: document.getElementById('sidebar').getBoundingClientRect().right }; })()`);
    check('the import hint leaves the open drawer to its folders', dropLeft.left > 0 && Math.abs(dropLeft.left - dropLeft.sidebar) < 1, JSON.stringify(dropLeft));
    await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))`);
    await drawerClosed();
    // 400 px is shorter than the panel's natural height, so only its bound keeps it inside
    win.setContentSize(1024, 400);
    await sleep(300);
    await js(`document.getElementById('shortcuts-btn').click()`);
    await sleep(200);
    const panelFit = await js(`(() => {
      const r = document.getElementById('shortcuts-panel').getBoundingClientRect();
      const list = document.getElementById('shortcuts-list');
      const last = list.lastElementChild;
      list.scrollTop = list.scrollHeight;
      const lr = last.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, h: innerHeight, lastBottom: lr.bottom };
    })()`);
    check('shortcut panel fits a short window, every row reachable',
      panelFit.top >= 0 && panelFit.bottom <= panelFit.h && panelFit.lastBottom <= panelFit.bottom, JSON.stringify(panelFit));
    await js(`document.getElementById('shortcuts-close').click()`);
    win.setContentSize(1600, 1000);
    await sleep(300);

    // 5d. Close-flush: an unsaved edit is written before the window would close
    await js(`
      (() => { const ed = document.getElementById('note-editor');
        ed.value += 'flush-marker-e2e';
        ed.dispatchEvent(new Event('input', { bubbles: true })); })()
    `);
    const flushed = await new Promise((resolve) => {
      const { ipcMain } = require('electron');
      const timer = setTimeout(() => resolve(false), 1500);
      ipcMain.once('app:flushed', () => { clearTimeout(timer); resolve(true); });
      win.webContents.send('app:flush-request');
    });
    check('renderer acks flush request', flushed);
    check('flush saved the unsaved edit', fs.readFileSync(notePath, 'utf8').includes('flush-marker-e2e'));

    // 5e. Import: local file copy and URL download (served locally)
    const os = require('os');
    const importDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papyr-e2e-import-')); // its own, as runs may overlap
    const tmpPdf = path.join(importDir, 'papyr-e2e-import.pdf');
    fs.copyFileSync(srcPdf, tmpPdf);
    const impFile = await js(`window.papyr.importFiles([${JSON.stringify(tmpPdf)}], '')`);
    check('file import copies into library',
      impFile.ok && fs.existsSync(path.join(lib(), 'papers', 'papyr-e2e-import.pdf')),
      JSON.stringify(impFile));

    // 5e-ii. Duplicate detection: that import was byte-identical to a seeded
    // paper, so it was flagged (the e2e decision defaults to "add"). Re-importing
    // with each decision: cancel adds nothing, open points at the existing
    // paper, and a same-name-different-content file is flagged as a name clash.
    const lastDup = () => global.__papyrLastDup;
    check('identical content detected as duplicate',
      !!lastDup() && lastDup().sameContent === true && !!lastDup().existing, JSON.stringify(lastDup()));
    const dupTwo = path.join(lib(), 'papers', 'papyr-e2e-import (2).pdf');
    process.env.PAPYR_E2E_DUP = 'cancel';
    const impCancel = await js(`window.papyr.importFiles([${JSON.stringify(tmpPdf)}], '')`);
    check('cancelled duplicate import adds nothing',
      impCancel.ok && impCancel.imported.length === 0 && impCancel.cancelled === 1 && !fs.existsSync(dupTwo),
      JSON.stringify(impCancel));
    process.env.PAPYR_E2E_DUP = 'open';
    const impOpen = await js(`window.papyr.importFiles([${JSON.stringify(tmpPdf)}], '')`);
    check('duplicate import can open the existing paper instead',
      impOpen.ok && impOpen.imported.length === 0 && impOpen.opened.length === 1 && !fs.existsSync(dupTwo),
      JSON.stringify(impOpen));
    const openedInto = await js(`window.papyr.importFiles([${JSON.stringify(tmpPdf)}], 'e2e-renamed')`);
    check('opening the existing paper from a folder drop adds the folder', openedInto.ok &&
      foldersOnDisk().papers[openedInto.opened[0].slice(0, -4)]?.join() === 'e2e-renamed', JSON.stringify({ openedInto, on: foldersOnDisk() }));
    fs.writeFileSync(tmpPdf, Buffer.concat([fs.readFileSync(srcPdf), Buffer.from('\n% e2e variant\n')]));
    process.env.PAPYR_E2E_DUP = 'add';
    const impVariant = await js(`window.papyr.importFiles([${JSON.stringify(tmpPdf)}], 'e2e-renamed')`);
    check('an import into a folder tags the paper', foldersOnDisk().papers['papyr-e2e-import (2)']?.join() === 'e2e-renamed', JSON.stringify(foldersOnDisk()));
    check('same name, different content flagged as name clash',
      !!lastDup() && lastDup().sameContent === false && lastDup().existing.base === 'papyr-e2e-import',
      JSON.stringify(lastDup()));
    check('name clash added as a separate "(2)" paper',
      impVariant.ok && impVariant.imported[0] === 'papyr-e2e-import (2).pdf' && fs.existsSync(dupTwo),
      JSON.stringify(impVariant));
    delete process.env.PAPYR_E2E_DUP;
    fs.rmSync(dupTwo, { force: true });
    fs.rmSync(importDir, { recursive: true, force: true });
    await sleep(1200); // watcher settles before the next import check

    const http = require('http');
    const server = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/pdf');
      fs.createReadStream(srcPdf).pipe(res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    // Dropped link exercises the real path: drop → download → refresh → auto-select
    await js(`
      (() => { const dt = new DataTransfer();
        dt.setData('text/uri-list', 'http://127.0.0.1:${server.address().port}/E2E%20Fetched%20Paper.pdf');
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt })); })()
    `);
    await sleep(2000);
    server.close();
    check('dropped link downloads into library',
      fs.existsSync(path.join(lib(), 'papers', 'E2E Fetched Paper.pdf')));
    check('imported paper auto-selected',
      (await js(`document.querySelector('#paper-list li.selected')?.title`)) === 'E2E Fetched Paper.pdf');

    // 5f. Star the selected paper: sidebar marks it, .papyr/stars.json records it
    const starsFile = path.join(lib(), '.papyr', 'stars.json');
    await js(`document.querySelector('#paper-list li.selected .paper-star').click()`);
    await sleep(600);
    check('star marks the sidebar item',
      await js(`document.querySelector('#paper-list li.selected').classList.contains('starred')`));
    check('star visible without hover', (await js(
      `(() => { const st = getComputedStyle(document.querySelector('#paper-list li.selected .paper-star'));
        return st.display !== 'none' && st.opacity === '1'; })()`
    )) === true);
    check('star persisted to stars.json',
      JSON.parse(fs.readFileSync(starsFile, 'utf8')).includes('E2E Fetched Paper'));
    const starredHeader = `[...document.querySelectorAll('#paper-list li.collection-header')]
      .find(li => li.querySelector('.name').textContent === 'Starred')`;
    check('starred group appears', await js(`!!${starredHeader}`));
    check('starred group lists the paper too', (await js(
      `[...document.querySelectorAll('#paper-list li.paper')].filter(li => li.title === 'E2E Fetched Paper.pdf').length`
    )) === 2);
    // The assistant stars/unstars by editing stars.json directly; the watcher
    // must reflect that in the sidebar without any app interaction.
    fs.writeFileSync(starsFile, '[]\n');
    await sleep(1200);
    check('external stars.json edit unstars in sidebar',
      !(await js(`document.querySelector('#paper-list li.selected').classList.contains('starred')`)));
    check('starred group hidden when empty', !(await js(`!!${starredHeader}`)));
    fs.writeFileSync(starsFile, JSON.stringify(['E2E Fetched Paper']) + '\n');
    await sleep(1200);
    check('external stars.json edit stars in sidebar',
      await js(`document.querySelector('#paper-list li.selected').classList.contains('starred')`));
    // Dropping a paper on the Starred header stars it without moving it.
    await js(`(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'Alpha Paper.pdf');
      ${starredHeader}.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    })()`);
    await sleep(800);
    check('drop on Starred header stars the paper',
      JSON.parse(fs.readFileSync(starsFile, 'utf8')).includes('Alpha Paper'));
    check('dropped paper did not move', fs.existsSync(path.join(lib(), 'papers', 'Alpha Paper.pdf')));
    await js(`[...document.querySelectorAll('#paper-list li.paper')]
      .find(li => li.title === 'Alpha Paper.pdf').querySelector('.paper-star').click()`);
    await sleep(800);
    check('star button unstars', !JSON.parse(fs.readFileSync(starsFile, 'utf8')).includes('Alpha Paper'));

    // 5g. Rename a paper: the PDF and its note rename together, selection follows
    await js(`window.papyr.tagPaper('E2E Fetched Paper', 'e2e-renamed')`);
    await waitFor(`document.querySelectorAll('.folder-chip').length === 1`);
    await js(`
      (() => { const li = document.querySelector('#paper-list li.selected');
        li.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); })()
    `);
    await js(`
      (() => { const input = document.querySelector('#paper-list .rename-input');
        input.value = 'E2E Renamed Paper';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()
    `);
    await sleep(1200);
    check('paper renamed on disk', fs.existsSync(path.join(lib(), 'papers', 'E2E Renamed Paper.pdf')));
    check('note renamed with paper', fs.existsSync(path.join(lib(), 'notes', 'E2E Renamed Paper.md')));
    check('old note gone after rename', !fs.existsSync(path.join(lib(), 'notes', 'E2E Fetched Paper.md')));
    check('selection follows renamed paper',
      (await js(`document.querySelector('#paper-list li.selected')?.title`)) === 'E2E Renamed Paper.pdf');
    check('no conflict banner after rename', await js(`document.getElementById('note-banner').hidden`));
    check('star follows renamed paper',
      JSON.parse(fs.readFileSync(starsFile, 'utf8')).includes('E2E Renamed Paper'));
    check('folders follow renamed paper', foldersOnDisk().papers['E2E Renamed Paper']?.join() === 'e2e-renamed' &&
      !('E2E Fetched Paper' in foldersOnDisk().papers) && (await js(`document.querySelectorAll('.folder-chip').length`)) === 1, JSON.stringify(foldersOnDisk()));
    check('renamed paper still starred in sidebar',
      await js(`document.querySelector('#paper-list li.selected').classList.contains('starred')`));
    await js(`
      (() => { const ed = document.getElementById('note-editor');
        ed.value += 'renamed-note-marker';
        ed.dispatchEvent(new Event('input', { bubbles: true })); })()
    `);
    await sleep(1400);
    check('autosave targets the renamed note',
      fs.readFileSync(path.join(lib(), 'notes', 'E2E Renamed Paper.md'), 'utf8').includes('renamed-note-marker'));

    // 5h. Delete the selected paper: PDF and note leave the library (to Trash;
    // the confirm dialog is bypassed under PAPYR_E2E), selection clears
    await js(`document.querySelector('#paper-list li.selected .paper-delete').click()`);
    await sleep(1200);
    check('deleted pdf gone from library', !fs.existsSync(path.join(lib(), 'papers', 'E2E Renamed Paper.pdf')));
    check('deleted note gone from library', !fs.existsSync(path.join(lib(), 'notes', 'E2E Renamed Paper.md')));
    check('selection cleared after delete', await js(`!document.querySelector('#paper-list li.selected')`));
    check('note pane closed after delete', await js(`document.getElementById('note-editor').disabled`));
    check('deleted paper out of sidebar', !(await js(
      `[...document.querySelectorAll('#paper-list li.paper')].some(li => li.title === 'E2E Renamed Paper.pdf')`
    )));
    check('deleted paper unstarred',
      !JSON.parse(fs.readFileSync(starsFile, 'utf8')).includes('E2E Renamed Paper'));

    check('deleted paper out of the folders list', !('E2E Renamed Paper' in foldersOnDisk().papers) && foldersOnDisk().folders.includes('e2e-renamed'));

    // 5i. Regression: a drop consumed by a sidebar target (which calls
    // stopPropagation) must still clear the drag-and-drop overlay.
    await js(`(() => {
      const dt = new DataTransfer();
      dt.setData('text/uri-list', '');
      document.body.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
    })()`);
    check('drop hint shown on external dragenter',
      (await js(`getComputedStyle(document.getElementById('drop-hint')).display`)) !== 'none');
    await js(`(() => {
      const dt = new DataTransfer();
      dt.setData('text/uri-list', '');
      document.querySelector('#paper-list li.paper')
        .dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    })()`);
    check('drop hint cleared by drop on a sidebar target',
      (await js(`getComputedStyle(document.getElementById('drop-hint')).display`)) === 'none');

    // 6. Terminal: pty running and xterm received output
    check('pty running', sessions.byContents(win.webContents).pty.isRunning());
    const termText = await js(`
      (() => { const t = document.querySelector('#term .xterm'); return t ? t.textContent.length : 0; })()
    `);
    check('xterm rendered output', termText > 0, `chars=${termText}`);

    // 7. papyr:// traversal is rejected
    const status = await js(`
      fetch('papyr://app/papers/..%2F..%2Fconfig.json').then(r => r.status).catch(() => 'network-error')
    `);
    check('traversal rejected', status === 403 || status === 404 || status === 'network-error', `status=${status}`);

    // 8. Workspace window (PAPYR_WORKSPACE): a folder of markdown in its own window
    // with a file tree, the note pane as editor, and its own assistant.
    const wsSession = sessions.byKind('workspace');
    check('workspace window opened at launch', !!wsSession);
    if (wsSession) {
      const wsWin = wsSession.win;
      const ws = () => wsSession.folder;
      const wjs = (code) => wsWin.webContents.executeJavaScript(code, true);
      const wwait = async (code, timeoutMs = 6000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          if (await wjs(code)) return true;
          if (Date.now() > deadline) return false;
          await sleep(150);
        }
      };
      await wwait(`!!document.body.classList.contains('kind-workspace')`);
      check('workspace window has no paper pane',
        await wjs(`getComputedStyle(document.getElementById('pdf-pane')).display === 'none'`));
      // Intent: the View menu's paper layouts leave the workspace's own layout alone.
      await wjs(`(() => { const d = document.querySelector('#columns .vdivider'); d.focus();
        d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()`);
      await sleep(200);
      const wsLayout = JSON.stringify(config.uiFor('workspace').layout);
      const wsRects = () => wjs(`JSON.stringify(['note', 'term'].map(id => document.getElementById(id + '-pane').getBoundingClientRect()))`);
      const wsRectsBefore = await wsRects();
      wsWin.webContents.send('menu:command', 'layout-columns');
      await sleep(300);
      check('paper layouts leave the workspace layout alone', (await wsRects()) === wsRectsBefore &&
        JSON.stringify(config.uiFor('workspace').layout) === wsLayout, await wsRects());
      check('workspace sidebar shown by default',
        await wjs(`!document.getElementById('app').classList.contains('sidebar-hidden')`));
      check('workspace lists files', await wwait(`document.querySelectorAll('#paper-list li.doc').length >= 4`),
        await wjs(`document.querySelectorAll('#paper-list li.doc').length`));
      check('project files grouped under the project',
        await wjs(`[...document.querySelectorAll('#paper-list li.doc-header .name')].map(n => n.textContent).includes('alpha')`));
      check('journal newest first', await wjs(`(() => {
        const t = [...document.querySelectorAll('#paper-list li.doc')].map(li => li.title).filter(r => r.startsWith('journal/'));
        return t[0] === 'journal/2026-01-02.md' && t[1] === 'journal/2026-01-01.md'; })()`));
      await wjs(`document.querySelector('#paper-list li.doc[title="projects/alpha/proposal.md"]').click()`);
      check('document opens in the note pane',
        await wwait(`document.querySelector('#note-view h1')?.textContent === 'Alpha proposal'`));
      check('document row selected', await wjs(`document.querySelector('#paper-list li.doc.selected')?.title === 'projects/alpha/proposal.md'`));
      check('title bar shows the document', await wjs(`document.getElementById('titlebar-paper').textContent === 'proposal'`));
      const wsState = JSON.parse(fs.readFileSync(path.join(ws(), '.papyr', 'state.json'), 'utf8'));
      check('workspace state.json names current document', wsState.currentDoc === 'projects/alpha/proposal.md', JSON.stringify(wsState));
      const proposalPath = path.join(ws(), 'projects', 'alpha', 'proposal.md');
      fs.writeFileSync(proposalPath, '# Alpha proposal\n\nsecond version\n');
      check('document reloads on external change',
        await wwait(`document.getElementById('note-view').textContent.includes('second version')`));
      await wjs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', metaKey: true }))`);
      check('cmd+E edits the document', await wjs(`!document.getElementById('note-editor').hidden`));
      await wjs(`(() => { const ed = document.getElementById('note-editor'); ed.value += 'docmarker-42\\n'; ed.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(1500);
      check('document autosaves to disk', fs.readFileSync(proposalPath, 'utf8').includes('docmarker-42'));
      await wjs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', metaKey: true }))`);
      // "+ today": the global day file, created and opened in edit mode
      const today = new Date().toISOString().slice(0, 10);
      await wjs(`document.getElementById('new-today').click()`);
      check('+ today creates the day file', await wwait(`document.querySelector('#paper-list li.doc.selected')?.title === 'journal/${today}.md'`) &&
        fs.existsSync(path.join(ws(), 'journal', `${today}.md`)));
      check('+ today opens in edit mode', await wjs(`!document.getElementById('note-editor').hidden`));
      // project "+": the project's entry for today, linked from the day file
      await wjs(`document.querySelector('#paper-list li.doc-header .group-add').click()`);
      const entryPath = path.join(ws(), 'projects', 'alpha', 'journal', `${today}.md`);
      check('project + creates the project entry', await wwait(`document.querySelector('#paper-list li.doc.selected')?.title === 'projects/alpha/journal/${today}.md'`) &&
        fs.existsSync(entryPath));
      check('project entry has frontmatter', fs.existsSync(entryPath) && fs.readFileSync(entryPath, 'utf8').includes(`day: ../../../journal/${today}.md`));
      check('day file links the project entry',
        fs.readFileSync(path.join(ws(), 'journal', `${today}.md`), 'utf8').includes(`[alpha](../projects/alpha/journal/${today}.md)`));
      // search filters files; Enter opens the top match
      await wjs(`(() => { const s = document.getElementById('paper-search'); s.value = 'question'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      check('workspace search filters files', await wjs(`[...document.querySelectorAll('#paper-list li.doc')].map(li => li.title).join() === 'question.md'`));
      await wjs(`document.getElementById('paper-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
      check('enter opens the top file match', await wwait(`document.querySelector('#paper-list li.doc.selected')?.title === 'question.md'`));
      await wjs(`document.getElementById('paper-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      // removing a file drops it from the tree and closes it if open
      fs.rmSync(path.join(ws(), 'question.md'));
      check('removed file leaves the tree', await wwait(`!document.querySelector('#paper-list li.doc[title="question.md"]')`));
      check('removed open file closes the pane', await wwait(`document.getElementById('note-editor').disabled`));
      check('workspace assistant running', wsSession.pty.isRunning());

      // Intent: an assistant switch belongs to the window it was made
      // in; the other window keeps its command through a reload.
      const libSession = sessions.byContents(win.webContents);
      const [libCmd, wsCmd] = [libSession.command, wsSession.command];
      const wsName = await wjs(`document.getElementById('assistant-name').textContent`);
      const [libBefore, wsBefore] = [libStarts(), startsIn(ws())];
      await js(`document.getElementById('assistant-switch').click()`);
      await js(`document.getElementById('assistant-confirm-yes').click()`);
      await waitFor(`document.getElementById('term-status').textContent.trim() === 'Running'`, 4000);
      await sleep(500);
      const [libAfter, wsAfter] = [libStarts(), startsIn(ws())];
      check('assistant switch restarts only its own window', libSession.command !== libCmd &&
        libAfter.length === libBefore.length + 1 && !alive(libBefore.at(-1).pid) && alive(libAfter.at(-1).pid) &&
        wsAfter.length === wsBefore.length && wsBefore.length > 0 && alive(wsBefore.at(-1).pid) &&
        (await wjs(`document.getElementById('assistant-name').textContent`)) === wsName,
      JSON.stringify({ libBefore, libAfter, wsBefore, wsAfter }));
      wsWin.webContents.reload();
      await sleep(500);
      await wwait(`document.body.classList.contains('kind-workspace') && document.getElementById('term-status').textContent.trim() === 'Running'`, 8000);
      check('the other window keeps its assistant through a reload', wsSession.command === wsCmd &&
        (await wjs(`document.getElementById('assistant-name').textContent`)) === wsName, await wjs(`document.getElementById('assistant-name').textContent`));
      await js(`document.getElementById('assistant-switch').click()`);
      await js(`document.getElementById('assistant-confirm-yes').click()`);
      await waitFor(`document.getElementById('term-status').textContent.trim() === 'Running'`, 4000);
      check('library window untouched by workspace state',
        JSON.parse(fs.readFileSync(path.join(lib(), '.papyr', 'state.json'), 'utf8')).currentDoc === null);
    }
  } catch (err) {
    check('e2e crashed', false, err.stack || String(err));
  }

  // Undo test side effects: UI prefs back to pre-test values, the touched note
  // restored (or removed if the test created it), the test collection deleted.
  try {
    config.setUi({
      layout: originalUi.layout ?? null,
      sidebarHidden: originalUi.sidebarHidden ?? null,
      noteMode: originalUi.noteMode ?? null,
    });
    config.setUi({
      collapsedCollections: originalUi.collapsedCollections ?? null,
      lastPaper: originalUi.lastPaper ?? null,
    });
    for (const name of ['e2e-collection', 'e2e-renamed']) await library.removeCollection(lib(), name);
    for (const base of ['papyr-e2e-import', 'E2E Fetched Paper', 'E2E Renamed Paper']) {
      fs.rmSync(path.join(lib(), 'papers', `${base}.pdf`), { force: true });
      fs.rmSync(path.join(lib(), 'notes', `${base}.md`), { force: true });
    }
    if (notePath) {
      if (originalNote === null) fs.rmSync(notePath, { force: true });
      else fs.writeFileSync(notePath, originalNote);
    }
  } catch {
    // cleanup is best-effort
  }

  app.once('quit', () => {
    check('tests stay hidden and leave desktop focus alone', foreground.length === 0, foreground.join(', '));
    fs.writeFileSync(process.env.PAPYR_E2E, JSON.stringify(results, null, 2));
    process.exit(results.every((r) => r.ok) ? 0 : 1);
  });
  for (const s of sessions.all()) if (s.win !== win) s.win.close();
  win.close(); // graceful close so localStorage reaches disk
}

module.exports = { run };
