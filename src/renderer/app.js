(async () => {
  const pdfFrame = document.getElementById('pdf-frame');
  const appEl = document.getElementById('app');
  const titlebarPaper = document.getElementById('titlebar-paper');
  const titlebarCrumb = document.getElementById('titlebar-crumb');
  const titlebarDoc = document.getElementById('titlebar-doc');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const quoteBtn = document.getElementById('quote-btn');
  const noteEditor = document.getElementById('note-editor');
  let selected = null; // { base, fileName, relPath, folders, starred }

  // ---- Shared by both windows: title, drawer, theme, quote ----------------

  function setTitle(crumb, title) {
    titlebarCrumb.textContent = crumb || '';
    titlebarPaper.textContent = title || '';
    titlebarDoc.classList.toggle('no-crumb', !crumb);
    titlebarDoc.classList.toggle('no-doc', !title);
  }

  // The Library (or file tree) docks beside the panes, or — in a window
  // narrower than the compact width, or beside three library columns — opens
  // as a drawer over the page so the page never shrinks. Only the docked
  // state is a saved preference; the drawer starts closed and is never saved.
  let windowKind = 'library';
  let savedHidden = true;
  let drawerOpen = false;
  let overlayMode = false;
  const isOverlay = () => Layout.isCompact() || (windowKind === 'library' && Layout.columnCount() >= 3);

  function applyDrawer() {
    document.body.classList.toggle('drawer-overlay', overlayMode);
    appEl.classList.toggle('sidebar-hidden', !drawerOpen);
    sidebarToggle.setAttribute('aria-pressed', String(drawerOpen));
    TermPane.fit();
  }

  function setSidebarHidden(hidden) {
    drawerOpen = !hidden;
    if (!overlayMode) {
      savedHidden = hidden;
      window.papyr.setUi({ sidebarHidden: hidden });
    }
    applyDrawer();
  }

  function initDrawer(hidden) {
    savedHidden = hidden;
    overlayMode = isOverlay();
    drawerOpen = overlayMode ? false : !hidden;
    applyDrawer();
    Layout.onModeChange(() => {
      const next = isOverlay();
      if (next !== overlayMode) {
        overlayMode = next;
        drawerOpen = overlayMode ? false : !savedHidden;
      }
      applyDrawer();
    });
    sidebarToggle.addEventListener('click', () => setSidebarHidden(drawerOpen));
    // Escape or a click on the page closes the drawer. The paper's frame
    // relays both from inside it (see the message handler).
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) closeDrawerOrFind();
    });
    document.getElementById('columns').addEventListener('pointerdown', () => dismissDrawer());
    // A double-click renames a row, so its first click must not close the
    // drawer under the second.
    document.getElementById('sidebar').addEventListener('dblclick', () => clearTimeout(dismissTimer), true);
  }

  let closeFindHook = () => false;
  // Escape closes what is on top: the drawer, then Find.
  function closeDrawerOrFind() {
    if (overlayMode && drawerOpen) setSidebarHidden(true);
    else closeFindHook();
  }

  // Choosing something in the drawer closes it; a mouse choice waits out the
  // double-click time first.
  const DBLCLICK_MS = 400;
  let dismissTimer = null;
  function dismissDrawer(ev) {
    clearTimeout(dismissTimer);
    if (!(overlayMode && drawerOpen)) return;
    if (ev && ev.type === 'click' && ev.detail > 1) return; // a double-click's second click
    if (ev && ev.type === 'click' && ev.detail === 1) {
      dismissTimer = setTimeout(() => {
        if (overlayMode && drawerOpen) setSidebarHidden(true);
      }, DBLCLICK_MS);
    } else {
      setSidebarHidden(true);
    }
  }

  function initTheme(theme) {
    Theme.init(theme);
    Theme.onChange((t) => {
      TermPane.setTheme(t);
      sendPdfDark();
    });
  }

  // The PDF viewer applies its page filter inside its own frame.
  function sendPdfDark() {
    pdfFrame.contentWindow?.postMessage({ type: 'papyr-dark', on: Theme.get() === 'dark' }, '*');
  }

  function initNoteChrome() {
    const expand = document.getElementById('note-expand');
    const sync = () => {
      const on = Layout.isolatedPane() === 'note';
      expand.setAttribute('aria-pressed', String(on));
      expand.replaceChildren(Icons.el(on ? 'collapse' : 'expand'));
      expand.title = on ? 'Show the other panes again' : 'Expand the note';
      expand.setAttribute('aria-label', expand.title);
    };
    expand.addEventListener('click', () => Layout.setIsolated(Layout.isolatedPane() === 'note' ? null : 'note'));
    Layout.onModeChange(sync);
    sync();
  }

  // Quote the current selection into the assistant input and focus it (⌘⌥K
  // or the top-bar button). The PDF viewer forwards its selection via
  // postMessage; a selection in the note pane is quoted directly; with no
  // selection it just jumps focus. Nothing is submitted. The chat always
  // takes a quote as a chip; the terminal view, with its session ended,
  // inserts nothing: the selection stays and Restart is offered.
  const oneLine = (t) => String(t || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  function quoteToAssistant(text, source, where) {
    const clean = oneLine(text).slice(0, 4000);
    const snippet = clean ? `"${clean}" (${oneLine(source)}) ` : '';
    Layout.reveal('term');
    dismissDrawer();
    if (snippet && !TermPane.quote(clean, oneLine(source), snippet, where)) {
      TermPane.promptRestart('quote');
      window.__papyrLastQuote = null; // diagnostics / tests
      return;
    }
    TermPane.focus();
    window.__papyrLastQuote = snippet; // diagnostics / tests
  }

  // Selected text in the note: the rendered view's selection, or the
  // editor's own selection range while editing.
  function noteSelection() {
    if (document.activeElement === noteEditor && noteEditor.selectionEnd > noteEditor.selectionStart) {
      return noteEditor.value.slice(noteEditor.selectionStart, noteEditor.selectionEnd);
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode) return '';
    return document.getElementById('note-pane').contains(sel.anchorNode) ? sel.toString() : '';
  }

  function initQuoteButton(onQuote) {
    // Keep the note's selection and focus through the click.
    quoteBtn.addEventListener('mousedown', (e) => e.preventDefault());
    quoteBtn.addEventListener('click', onQuote);
    TermPane.onAssistantChange((name) => {
      assistantShort = name;
      document.getElementById('quote-target').textContent = ` to ${name}`;
      syncQuoteTitle();
    });
  }

  let assistantShort = 'Claude';
  let shortcutsReady = false;
  function syncQuoteTitle() {
    const key = shortcutsReady ? ` (${Shortcuts.displayFor('quote-selection')})` : '';
    quoteBtn.title = `Put the selected text and its source in the ${assistantShort} prompt without sending${key}`;
    pdfFrame?.contentWindow?.postMessage({ type: 'papyr-quote-label', label: `Quote to ${assistantShort}` }, '*');
  }

  function handleMenu(command) {
    if (command === 'layout-stack') Layout.applyPreset('stack');
    else if (command === 'layout-columns') Layout.applyPreset('columns');
    else if (command === 'toggle-pdf') Layout.toggle('pdf');
    else if (command === 'toggle-note') Layout.toggle('note');
    else if (command === 'toggle-term') Layout.toggle('term');
  }

  const folderName = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

  // ---- Library window ------------------------------------------------------

  const pdfEmpty = {
    title: document.getElementById('pdf-empty-title'),
    hint: document.getElementById('pdf-empty-hint'),
    action: document.getElementById('pdf-empty-action'),
    error: document.getElementById('pdf-empty-error'),
  };
  let pdfEmptyAction = null;

  // Before a paper is open the page area says how to get one: import when the
  // library is empty, otherwise open the Library.
  function updatePdfEmpty() {
    // An empty library shows only the welcome and the terminal: the note pane
    // is left out of the drawn layout (the saved one keeps it) and Quote goes.
    const libraryEmpty = !selected && Sidebar.count() === 0;
    document.body.classList.toggle('library-empty', libraryEmpty);
    Layout.setSuppressed(libraryEmpty ? ['note'] : []);
    if (selected) return;
    const empty = libraryEmpty;
    pdfEmpty.title.textContent = empty ? 'Bring in your first paper' : 'Choose a paper';
    pdfEmpty.hint.textContent = empty
      ? 'Drop a PDF or an arXiv link anywhere in this window.'
      : 'Open one from the Library, or drop a PDF or an arXiv link here.';
    pdfEmpty.action.querySelector('span').textContent = empty ? 'Choose PDF…' : 'Open Library';
    pdfEmpty.action.replaceChild(Icons.el(empty ? 'import' : 'sidebar'), pdfEmpty.action.firstChild);
    pdfEmptyAction = empty ? 'import' : 'library';
  }

  // Page navigation in the top bar, fed by the viewer frame.
  const pageControls = document.getElementById('page-controls');
  const pageLabel = document.getElementById('page-label');
  const pagePrev = document.getElementById('page-prev');
  const pageNext = document.getElementById('page-next');
  const findRow = document.getElementById('find-row');
  const findInput = document.getElementById('find-input');
  const findCount = document.getElementById('find-count');
  let pageInfo = null;

  function updatePageControls() {
    pageControls.hidden = !selected || !pageInfo || !findRow.hidden || !Layout.isShown('pdf');
    if (!pageInfo) return;
    pageLabel.textContent = `${pageInfo.page} / ${pageInfo.pages}`;
    pagePrev.disabled = pageInfo.page <= 1;
    pageNext.disabled = pageInfo.page >= pageInfo.pages;
  }

  // Find lives in the top bar while it is open; the viewer frame does the
  // matching and highlighting and reports counts back.
  function postFind(type, findPrevious = false) {
    pdfFrame.contentWindow?.postMessage({ type: 'papyr-find-query', query: findInput.value, again: type === 'again', findPrevious }, '*');
  }

  // Find searches the paper, so asking for it brings the paper back on screen.
  function openFind(seed) {
    if (!selected) return;
    Layout.reveal('pdf');
    findRow.hidden = false;
    updatePageControls();
    if (seed && document.activeElement !== findInput) {
      findInput.value = seed;
      postFind('');
    }
    findInput.focus();
    findInput.select();
  }

  function closeFind() {
    if (findRow.hidden) return;
    findRow.hidden = true;
    findRow.classList.remove('not-found');
    findCount.textContent = '';
    pdfFrame.contentWindow?.postMessage({ type: 'papyr-find-close' }, '*');
    updatePageControls();
  }

  function showFindState({ current, total, notFound }) {
    if (!findInput.value) return;
    findRow.classList.toggle('not-found', !!notFound);
    if (notFound) findCount.textContent = 'No match';
    else if (total > 0) findCount.textContent = `${current} of ${total}`;
    else findCount.textContent = '';
  }

  function initFind() {
    closeFindHook = () => {
      if (findRow.hidden) return false;
      closeFind();
      return true;
    };
    Layout.onModeChange(() => {
      if (!Layout.isShown('pdf')) closeFind();
      updatePageControls();
    });
    findInput.addEventListener('input', () => {
      if (!findInput.value) {
        findRow.classList.remove('not-found');
        findCount.textContent = '';
      }
      postFind('');
    });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        postFind('again', e.shiftKey);
      }
    });
    // Escape anywhere in the find row (the field or its buttons) closes it.
    findRow.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    });
    document.getElementById('find-prev').addEventListener('click', () => postFind('again', true));
    document.getElementById('find-next').addEventListener('click', () => postFind('again', false));
    document.getElementById('find-close').addEventListener('click', closeFind);
    pagePrev.addEventListener('click', () => pdfFrame.contentWindow?.postMessage({ type: 'papyr-goto-page', delta: -1 }, '*'));
    pageNext.addEventListener('click', () => pdfFrame.contentWindow?.postMessage({ type: 'papyr-goto-page', delta: 1 }, '*'));
  }

  // Every new src reloads the viewer, which reports its pages again.
  // A new document starts with an empty Find field, as the frame's own
  // search state is gone with it.
  function showPdf(paper) {
    pageInfo = null;
    closeFind();
    findInput.value = '';
    pdfFrame.src = window.papyr.pdfUrl(paper.relPath);
    pdfFrame.classList.add('visible');
    showFolders();
    updatePageControls();
  }

  // A quote's page link: open that paper if another is showing, then move
  // to the page with the viewer's own page steps once it has reported its
  // pages.
  // { relPath, page }: kept only for the paper it was meant for.
  let pendingPage = null;
  function gotoPage(page) {
    if (!pageInfo) {
      pendingPage = selected ? { relPath: selected.relPath, page } : null;
      return;
    }
    const delta = Math.min(pageInfo.pages, Math.max(1, page)) - pageInfo.page;
    if (delta) pdfFrame.contentWindow?.postMessage({ type: 'papyr-goto-page', delta }, '*');
  }
  // The quote's paper as the library has it now; false when it is gone
  // (moved, renamed or deleted since the quote was taken).
  async function openQuotedPage(paper, page) {
    const { papers } = await window.papyr.listPapers();
    const current = papers.find((p) => p.relPath === paper.relPath);
    if (!current) return false;
    Layout.reveal('pdf');
    if (!selected || selected.relPath !== current.relPath) {
      pendingPage = { relPath: current.relPath, page };
      await selectPaper(current);
      return true;
    }
    gotoPage(page);
    return true;
  }

  async function selectPaper(paper, ev) {
    dismissDrawer(ev);
    if (selected && selected.relPath === paper.relPath) return;
    await Note.flush();
    selected = paper;
    showPdf(paper);
    Sidebar.setSelected(paper.relPath);
    window.papyr.paperSelected(paper);
    window.papyr.setUi({ lastPaper: paper.relPath });
    await Note.open(paper.base);
  }

  function clearSelection() {
    selected = null;
    pageInfo = null;
    pendingPage = null;
    closeFind();
    findInput.value = '';
    pdfFrame.removeAttribute('src');
    pdfFrame.classList.remove('visible');
    showFolders();
    updatePageControls();
    Sidebar.setSelected(null);
    window.papyr.paperSelected(null);
    Note.close();
    updatePdfEmpty();
  }

  let foldersError = null;
  function handlePapersChanged(listing) {
    foldersError = listing.foldersError || null;
    Sidebar.setData(listing);
    updatePdfEmpty();
    if (!selected) return;
    const current = listing.papers.find((p) => p.relPath === selected.relPath);
    if (!current) {
      clearSelection(); // deleted, or renamed outside the app
      return;
    }
    // Its folders may have changed; the page on screen is left alone.
    selected = current;
    showFolders();
  }

  // ---- The open paper's folders: chips on top of it, and the title bar ----
  const foldersEl = document.getElementById('paper-folders');
  function showFolders() {
    setTitle(selected ? selected.folders.join(', ') || 'Papers' : '', selected ? selected.base : '');
    // The row is rebuilt on every change: a × pressed from the keyboard hands
    // its focus to the chip that takes its place.
    const focused = [...foldersEl.querySelectorAll('button')].indexOf(document.activeElement);
    foldersEl.textContent = '';
    foldersEl.hidden = !selected;
    if (!selected) return;
    for (const folder of selected.folders) {
      const chip = document.createElement('span');
      chip.className = 'folder-chip';
      const name = document.createElement('span');
      name.textContent = folder;
      name.title = folder;
      const remove = document.createElement('button');
      remove.append(Icons.el('close'));
      remove.title = `Take this paper out of ${folder}`;
      remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', () => changeTag('untagPaper', selected, folder));
      chip.append(name, remove);
      foldersEl.append(chip);
    }
    if (foldersError) foldersEl.append(foldersError);
    else if (selected.folders.length === 0) foldersEl.append('In no folder. Drag one here from the Library.');
    const buttons = foldersEl.querySelectorAll('button');
    if (focused >= 0) buttons[Math.min(focused, buttons.length - 1)]?.focus();
  }

  async function changeTag(change, paper, folder) {
    const result = await window.papyr[change](paper.base, folder);
    if (!result.ok) Sidebar.flashFooter(result.error);
    else handlePapersChanged(await window.papyr.listPapers());
  }

  // The PDF's own frame swallows drags, so a cover over the whole panel takes
  // a folder dragged from the Library.
  const folderDrop = document.getElementById('folder-drop');
  let draggedFolder = null;
  // The open paper can vanish mid-drag; the cover then takes nothing.
  const alreadyIn = () => !selected || selected.folders.includes(draggedFolder);
  function onFolderDrag(folder) {
    draggedFolder = folder;
    folderDrop.classList.remove('over');
    if (!folder) folderDrop.hidden = true;
    // Chromium ends a drag whose dragstart changes the page, hence the wait.
    else setTimeout(() => {
      if (!draggedFolder || !selected) return;
      folderDrop.firstElementChild.textContent = `${alreadyIn() ? 'Already in' : 'Add to'} ${draggedFolder}`;
      folderDrop.classList.toggle('has', alreadyIn());
      folderDrop.hidden = false;
    });
  }
  folderDrop.addEventListener('dragover', (e) => {
    if (alreadyIn()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'link';
    folderDrop.classList.add('over');
  });
  folderDrop.addEventListener('dragleave', () => folderDrop.classList.remove('over'));
  folderDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    const folder = draggedFolder;
    onFolderDrag(null);
    changeTag('tagPaper', selected, folder);
  });

  async function createCollection(name) {
    const result = await window.papyr.createCollection(name);
    if (!result.ok) Sidebar.flashFooter(result.error);
  }

  function toggleCollapse(collection) {
    const set = new Set(ui.collapsedCollections || []);
    if (set.has(collection)) set.delete(collection);
    else set.add(collection);
    ui.collapsedCollections = [...set];
    Sidebar.setCollapsed(ui.collapsedCollections);
    window.papyr.setUi({ collapsedCollections: ui.collapsedCollections });
  }

  // One drop handler for both papers dragged to a folder (relPath in text/plain)
  // and external imports (Finder files, browser links).
  function handleDrop(dt, collection) {
    if (dt.files && dt.files.length > 0) {
      importDroppedFiles([...dt.files], collection);
      return;
    }
    const text = (dt.getData('text/uri-list') || dt.getData('text/plain') || '')
      .split('\n')[0]
      .trim();
    if (!text) return;
    if (/^https?:\/\//i.test(text)) importDroppedUrl(text, collection);
    else if (collection && Sidebar.find(text)) changeTag('tagPaper', Sidebar.find(text), collection);
  }

  async function importDroppedFiles(files, collection) {
    const paths = files.map((f) => window.papyr.getFilePath(f)).filter(Boolean);
    if (paths.length === 0) return;
    Sidebar.flashFooter(`Importing ${paths.length} file${paths.length > 1 ? 's' : ''}…`);
    afterImport(await window.papyr.importFiles(paths, collection));
  }

  async function importDroppedUrl(url, collection) {
    Sidebar.flashFooter('Downloading…');
    afterImport(await window.papyr.importUrl(url, collection));
  }

  // Import errors also go on the empty paper's prompt: a first import starts
  // there with the Library (and its footer) out of sight.
  function showImportError(message) {
    if (message) Sidebar.flashFooter(message);
    pdfEmpty.error.textContent = message || '';
    pdfEmpty.error.hidden = !message;
  }

  async function afterImport(result) {
    if (!result.ok) {
      showImportError(result.error);
      return;
    }
    const imported = result.imported || [];
    const opened = result.opened || []; // duplicates the user chose to open instead
    showImportError('');
    if (result.errors && result.errors.length > 0) showImportError(result.errors.join('; '));
    else if (imported.length > 0) Sidebar.flashFooter(`Imported ${imported.length} paper${imported.length > 1 ? 's' : ''}`);
    else if (opened.length > 0) Sidebar.flashFooter('Already in the library — opened the existing paper');
    else if (result.cancelled) Sidebar.flashFooter('Import cancelled');
    const listing = await window.papyr.listPapers();
    handlePapersChanged(listing); // an existing paper opened may be the one on screen, now tagged
    const first = listing.papers.find((p) => p.relPath === (imported[0] || opened[0]));
    if (first) await selectPaper(first);
  }

  async function renamePaperTo(paper, newBase) {
    const result = await window.papyr.renamePaper(paper.relPath, newBase);
    if (!result.ok) {
      Sidebar.flashFooter(result.error);
      Sidebar.refresh(); // restore the item the rename input replaced
      return;
    }
    if (selected && selected.relPath === paper.relPath) {
      selected = { ...selected, base: result.base, fileName: result.fileName, relPath: result.relPath };
      showPdf(selected);
      Sidebar.setSelected(selected.relPath);
      window.papyr.paperSelected(selected);
      window.papyr.setUi({ lastPaper: selected.relPath });
      Note.rename(result.base);
    }
    // the library watcher delivers the renamed listing
  }

  async function renameCollection(oldName, newName) {
    const result = await window.papyr.renameCollection(oldName, newName);
    if (!result.ok) {
      Sidebar.flashFooter(result.error);
      Sidebar.refresh(); // restore the header the rename input replaced
      return;
    }
    if ((ui.collapsedCollections || []).includes(oldName)) {
      ui.collapsedCollections = ui.collapsedCollections.map((c) => (c === oldName ? newName : c));
      Sidebar.setCollapsed(ui.collapsedCollections);
      window.papyr.setUi({ collapsedCollections: ui.collapsedCollections });
    }
    // the library watcher delivers the renamed listing
  }

  // The main process asks first, saying how many papers stay.
  async function removeCollection(name) {
    const result = await window.papyr.removeCollection(name);
    if (!result.ok) Sidebar.flashFooter(result.error);
    else if (!result.cancelled) handlePapersChanged(await window.papyr.listPapers());
  }

  async function toggleStar(paper) {
    const result = await window.papyr.setStarred(paper.base, !paper.starred);
    if (!result.ok) {
      Sidebar.flashFooter(result.error || 'Star failed');
      return;
    }
    Sidebar.setData(await window.papyr.listPapers());
  }

  async function deletePaper(paper) {
    // Clear the selection first so no pending note autosave can recreate the
    // note after it's trashed.
    const wasSelected = selected && selected.relPath === paper.relPath;
    if (wasSelected) clearSelection();
    const result = await window.papyr.deletePaper(paper.relPath);
    if (!result.ok) {
      Sidebar.flashFooter(result.error || 'Delete failed');
      if (wasSelected) selectPaper(paper).catch(console.error);
      return;
    }
    if (result.cancelled) {
      if (wasSelected) selectPaper(paper).catch(console.error);
      return;
    }
    Sidebar.flashFooter(`"${result.base}" moved to Trash`);
    Sidebar.setData(await window.papyr.listPapers());
    updatePdfEmpty();
  }

  async function changeLibrary() {
    const result = await window.papyr.pickLibrary();
    if (!result) return;
    Sidebar.setLibraryPath(result.libraryPath);
    clearSelection();
    handlePapersChanged(await window.papyr.listPapers());
    TermPane.setFolder(result.libraryPath);
    await TermPane.restart();
  }

  // ---- Workspace window: a folder of markdown, no paper pane -------------
  // Same panes (note + terminal), same shortcuts; the sidebar is a file tree
  // and the assistant runs in the workspace folder.
  async function initWorkspace(cfg) {
    const ui = cfg.ui || {};
    windowKind = 'workspace';
    document.body.classList.add('kind-workspace');
    document.getElementById('sidebar').setAttribute('aria-label', 'Files');
    document.getElementById('sidebar-name').textContent = 'Files';
    document.getElementById('paper-search').placeholder = 'Search files';
    document.getElementById('paper-search').setAttribute('aria-label', 'Search files');
    document.getElementById('new-collection').hidden = true;
    document.getElementById('new-collection-row').hidden = true;
    document.getElementById('new-entry-row').hidden = false;
    document.getElementById('note-title').textContent = 'Document';
    document.getElementById('note-pane').setAttribute('aria-label', 'Document');
    document.getElementById('sidebar-empty-title').textContent = 'No Markdown files here yet.';
    document.getElementById('sidebar-empty-hint').textContent = 'Create one in this folder, or ask the assistant to.';
    document.getElementById('change-library').title = 'Change workspace folder…';
    document.getElementById('change-library').setAttribute('aria-label', 'Change workspace folder');
    document.getElementById('find-input').placeholder = 'Find';
    Layout.init(ui, ['note', 'term'], { note: 'document' });
    Note.init(ui.noteMode, { placeholder: 'Select a file', bannerText: 'This file changed on disk.' });
    initTheme(cfg.theme);
    initNoteChrome();

    let selectedDoc = null;
    let collapsed = ui.collapsedCollections || [];
    const labelOf = (d) => d.label || d.rel.split('/').pop().replace(/\.md$/i, '');
    // The title bar's crumb: the project or folder the file sits in.
    const crumbOf = (d) => {
      const segs = d.rel.split('/');
      if (segs.length === 1) return folderName(cfg.folder);
      if (segs[0] === 'projects' && segs.length >= 3) return segs[1];
      return segs[0];
    };

    async function selectDoc(doc, ev) {
      dismissDrawer(ev);
      if (selectedDoc && selectedDoc.rel === doc.rel) return;
      await Note.flush();
      selectedDoc = doc;
      WorkspaceSidebar.setSelected(doc.rel);
      setTitle(crumbOf(doc), labelOf(doc));
      window.papyr.docSelected(doc.rel);
      window.papyr.setUi({ lastDoc: doc.rel });
      await Note.openDoc(doc.rel);
    }

    function clearDoc() {
      selectedDoc = null;
      WorkspaceSidebar.setSelected(null);
      setTitle(folderName(cfg.folder), '');
      window.papyr.docSelected(null);
      window.papyr.setUi({ lastDoc: null });
      Note.close();
    }

    function handleDocsChanged(docs) {
      WorkspaceSidebar.setDocs(docs);
      if (selectedDoc && !docs.some((d) => d.rel === selectedDoc.rel)) clearDoc();
    }

    // "+ Today" (global day file) or a project header's "+" (that project's entry).
    async function newEntry(project) {
      const result = await window.papyr.newEntry({ project });
      if (!result.ok) {
        WorkspaceSidebar.flashFooter(result.error);
        return;
      }
      const docs = await window.papyr.listDocs();
      WorkspaceSidebar.setDocs(docs);
      const doc = docs.find((d) => d.rel === result.rel);
      if (doc) {
        await selectDoc(doc);
        Note.setMode('edit');
      }
    }

    function persistCollapsed() {
      WorkspaceSidebar.setCollapsed(collapsed);
      window.papyr.setUi({ collapsedCollections: collapsed });
    }

    function toggleCollapse(key) {
      const set = new Set(collapsed);
      if (set.has(key)) set.delete(key);
      else set.add(key);
      collapsed = [...set];
      persistCollapsed();
    }

    async function switchFolder(folder) {
      cfg.folder = folder;
      WorkspaceSidebar.setFolder(folder);
      TermPane.setFolder(folder);
      clearDoc();
      WorkspaceSidebar.setDocs(await window.papyr.listDocs());
      await TermPane.restart();
    }

    async function changeFolder() {
      const result = await window.papyr.pickLibrary();
      if (result) await switchFolder(result.folder);
    }

    WorkspaceSidebar.init({
      onSelect: (d, ev) => selectDoc(d, ev).catch(console.error),
      onNewEntry: (project) => newEntry(project).catch(console.error),
      onToggleCollapse: toggleCollapse,
      onChangeFolder: () => changeFolder().catch(console.error),
    });
    WorkspaceSidebar.setCollapsed(collapsed);
    WorkspaceSidebar.setFolder(cfg.folder);
    setTitle(folderName(cfg.folder), '');

    // The file list is the point of this window: shown unless hidden on purpose.
    initDrawer(ui.sidebarHidden === true);

    initQuoteButton(() => {
      const source = selectedDoc ? labelOf(selectedDoc) : 'file';
      quoteToAssistant(noteSelection(), source);
    });
    window.papyr.onMenuCommand(handleMenu);

    Shortcuts.add('toggle-sidebar', 'show or hide files', 'Shift+Tab', () => {
      setSidebarHidden(drawerOpen);
    });
    Shortcuts.add('toggle-assistant', 'show or hide terminal', 'Tab', () => Layout.toggle('term'));
    Shortcuts.add('toggle-note', 'show or hide document', null, () => Layout.toggle('note'));
    Shortcuts.add('toggle-note-mode', 'edit or read', 'Mod+E', () => {
      Note.setMode(Note.getMode() === 'read' ? 'edit' : 'read');
    });
    Shortcuts.add('search-papers', 'search files', 'Mod+Shift+F', () => {
      setSidebarHidden(false);
      WorkspaceSidebar.focusSearch();
    });
    Shortcuts.add('fold-all', 'fold or expand all groups', 'Mod+Shift+T', () => {
      const keys = WorkspaceSidebar.groupKeys();
      if (keys.length === 0) return;
      const set = new Set(collapsed);
      if (keys.some((k) => !set.has(k))) for (const k of keys) set.add(k);
      else for (const k of keys) set.delete(k);
      collapsed = [...set];
      persistCollapsed();
    });
    Shortcuts.add('new-entry', "today's journal entry", 'Mod+Shift+J', () => newEntry(null).catch(console.error));
    Shortcuts.add('quote-selection', 'quote selection to assistant', 'Mod+Alt+K', () => {
      quoteToAssistant(noteSelection(), selectedDoc ? labelOf(selectedDoc) : 'file');
    });
    Shortcuts.add('assistant-newline', 'assistant: newline (enter sends)', 'Shift+Enter', null, { fixed: true });
    const syncTitles = () => {
      sidebarToggle.title = `Show or hide files (${Shortcuts.displayFor('toggle-sidebar')})`;
      document.getElementById('note-mode').title = `Switch between the Markdown source and the rendered document (${Shortcuts.displayFor('toggle-note-mode')})`;
      shortcutsReady = true;
      syncQuoteTitle();
    };
    Shortcuts.init(ui.shortcuts, syncTitles);
    syncTitles();

    window.papyr.onDocsChanged(handleDocsChanged);
    window.papyr.onDocChangedOnDisk((payload) => Note.handleDocDiskChange(payload));
    window.papyr.onFolderChanged(({ folder }) => switchFolder(folder).catch(console.error));
    window.papyr.onFlushRequest(async () => {
      try {
        await Note.flush();
      } finally {
        window.papyr.flushed();
      }
    });

    const docs = await window.papyr.listDocs();
    WorkspaceSidebar.setDocs(docs);
    const last = docs.find((d) => d.rel === ui.lastDoc);
    if (last) await selectDoc(last);
    await TermPane.init({
      assistant: cfg.assistant,
      assistants: cfg.assistants,
      folder: cfg.folder,
      theme: Theme.get(),
      kind: 'workspace',
      view: ui.assistantView,
      agentView: cfg.agentView,
    });
  }

  const cfg = await window.papyr.getConfig();
  if (cfg.kind === 'workspace') {
    await initWorkspace(cfg);
    return;
  }
  const { libraryPath, ui = {}, assistant, assistants } = cfg;

  Layout.init(ui);
  Note.init(ui.noteMode);
  initTheme(cfg.theme);
  initNoteChrome();
  initFind();
  pdfFrame.addEventListener('load', sendPdfDark);
  pdfEmpty.action.addEventListener('click', async () => {
    if (pdfEmptyAction === 'library') setSidebarHidden(false);
    else afterImport(await window.papyr.pickAndImport());
  });
  Sidebar.init({
    onSelect: selectPaper,
    onChangeLibrary: changeLibrary,
    onDrop: handleDrop,
    onFolderDrag,
    onTag: (paper, folder) => changeTag('tagPaper', paper, folder),
    onRemoveCollection: (name) => removeCollection(name).catch(console.error),
    onCreateCollection: createCollection,
    onToggleCollapse: toggleCollapse,
    onRenameCollection: renameCollection,
    onRenamePaper: renamePaperTo,
    onDelete: (paper) => deletePaper(paper).catch(console.error),
    onToggleStar: (paper) => toggleStar(paper).catch(console.error),
  });
  Sidebar.setCollapsed(ui.collapsedCollections);

  // External drag-and-drop: files from Finder, PDF/arXiv links from the browser.
  const dropHint = document.getElementById('drop-hint');
  const isExternalDrag = (dt) => dt && [...dt.types].some((t) => t === 'Files' || t === 'text/uri-list');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!isExternalDrag(e.dataTransfer)) return;
    dragDepth++;
    // The Library, docked or open as a drawer, keeps its folder drop targets.
    const sidebarEdge = drawerOpen ? document.getElementById('sidebar').getBoundingClientRect().right : 0;
    dropHint.style.setProperty('--drop-hint-left', `${sidebarEdge}px`);
    dropHint.hidden = false;
  });
  window.addEventListener('dragleave', () => {
    if (dragDepth > 0 && --dragDepth === 0) dropHint.hidden = true;
  });
  window.addEventListener('dragover', (e) => {
    if (isExternalDrag(e.dataTransfer)) e.preventDefault();
  });
  // Capture phase, so the overlay clears on every drop: sidebar drop targets
  // stopPropagation() when they consume one, which would keep a bubbling
  // window handler (and its reset) from ever running. dragend covers drags
  // that end without a drop.
  const resetDropHint = () => {
    dragDepth = 0;
    dropHint.hidden = true;
  };
  window.addEventListener('drop', resetDropHint, true);
  window.addEventListener('dragend', resetDropHint, true);
  window.addEventListener('drop', (e) => {
    if (!isExternalDrag(e.dataTransfer)) return;
    e.preventDefault();
    handleDrop(e.dataTransfer, ''); // drops outside a sidebar group import into no folder
  });

  // Paper list is hidden by default; the Library button or ⇧⇥ brings it back.
  initDrawer(ui.sidebarHidden !== false);
  // The button and the shortcut quote the same thing: the note's selection,
  // else the paper's (which the viewer frame sends back with its page).
  function quoteSelection() {
    const text = noteSelection();
    if (text || !selected) quoteToAssistant(text, selected ? `${selected.base}, note` : 'note');
    else pdfFrame.contentWindow?.postMessage({ type: 'papyr-quote-request' }, '*');
  }
  initQuoteButton(quoteSelection);
  window.papyr.onMenuCommand(handleMenu);
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.type === 'papyr-quote') {
      const source = [selected ? selected.base : 'paper', d.page ? `p.${d.page}` : null]
        .filter(Boolean)
        .join(', ');
      quoteToAssistant(d.text, source, selected && Number.isInteger(d.page) ? { paper: selected, page: d.page } : undefined);
    } else if (d && d.type === 'papyr-shortcut' && typeof d.combo === 'string') {
      Shortcuts.trigger(d.combo); // a pane/sidebar toggle pressed inside the PDF frame
    } else if (d && d.type === 'papyr-page' && Number.isInteger(d.page) && Number.isInteger(d.pages)) {
      pageInfo = { page: d.page, pages: d.pages };
      updatePageControls();
      if (pendingPage !== null) {
        const { relPath, page } = pendingPage;
        pendingPage = null;
        if (selected && selected.relPath === relPath) gotoPage(page);
      }
    } else if (d && d.type === 'papyr-find-open') {
      openFind(typeof d.seed === 'string' ? d.seed : '');
    } else if (d && d.type === 'papyr-find-state') {
      showFindState(d);
    } else if (d && d.type === 'papyr-escape') {
      closeDrawerOrFind();
    } else if (d && d.type === 'papyr-pointerdown') {
      dismissDrawer();
    }
  });
  Shortcuts.add('toggle-sidebar', 'show or hide the Library', 'Shift+Tab', () => {
    setSidebarHidden(drawerOpen);
  });
  Shortcuts.add('toggle-assistant', 'show or hide terminal', 'Tab', () => Layout.toggle('term'));
  Shortcuts.add('toggle-note', 'show or hide note', null, () => Layout.toggle('note'));
  Shortcuts.add('toggle-note-mode', 'note: edit or read', 'Mod+E', () => {
    Note.setMode(Note.getMode() === 'read' ? 'edit' : 'read');
  });
  Shortcuts.add('search-papers', 'search papers', 'Mod+Shift+F', () => {
    setSidebarHidden(false);
    Sidebar.focusSearch();
  });
  Shortcuts.add('fold-all', 'fold or expand all groups', 'Mod+Shift+T', () => {
    const keys = Sidebar.groupKeys();
    if (keys.length === 0) return;
    const set = new Set(ui.collapsedCollections || []);
    if (keys.some((k) => !set.has(k))) for (const k of keys) set.add(k);
    else for (const k of keys) set.delete(k);
    ui.collapsedCollections = [...set];
    Sidebar.setCollapsed(ui.collapsedCollections);
    window.papyr.setUi({ collapsedCollections: ui.collapsedCollections });
  });
  Shortcuts.add('find-in-paper', 'find in paper', 'Mod+F', () => {
    if (!selected) return;
    pdfFrame.contentWindow?.postMessage({ type: 'papyr-find' }, '*');
  });
  Shortcuts.add('quote-selection', 'quote selection to assistant', 'Mod+Alt+K', quoteSelection);
  Shortcuts.add('assistant-newline', 'assistant: newline (enter sends)', 'Shift+Enter', null, { fixed: true });

  // The PDF viewer lives in its own frame, so it matches the quote and find
  // shortcuts itself and relays the sidebar/pane toggles back to us — tell it
  // the current combos (and re-tell after any rebind).
  const RELAYED = ['toggle-sidebar', 'toggle-assistant', 'toggle-note'];
  function syncShortcuts() {
    pdfFrame.contentWindow?.postMessage(
      {
        type: 'papyr-shortcuts',
        quote: Shortcuts.comboFor('quote-selection'),
        find: Shortcuts.comboFor('find-in-paper'),
        relay: RELAYED.map(Shortcuts.comboFor).filter(Boolean),
      },
      '*'
    );
    sidebarToggle.title = `Show or hide the Library (${Shortcuts.displayFor('toggle-sidebar')})`;
    document.getElementById('note-mode').title =
      `Switch between the Markdown source and the rendered note (${Shortcuts.displayFor('toggle-note-mode')})`;
    shortcutsReady = true;
    syncQuoteTitle();
  }
  Shortcuts.init(ui.shortcuts, syncShortcuts);
  pdfFrame.addEventListener('load', syncShortcuts);
  syncShortcuts();

  window.papyr.onLibraryChanged(handlePapersChanged);
  window.papyr.onNoteChangedOnDisk((payload) => Note.handleDiskChange(payload));
  window.papyr.onFlushRequest(async () => {
    try {
      await Note.flush();
    } finally {
      window.papyr.flushed();
    }
  });

  Sidebar.setLibraryPath(libraryPath);

  const listing = await window.papyr.listPapers();
  handlePapersChanged(listing);

  // Earlier versions saved it with its subfolder in front.
  const lastName = (ui.lastPaper || '').split('/').pop();
  const lastPaper = listing.papers.find((p) => p.relPath === lastName);
  if (lastPaper) await selectPaper(lastPaper);

  await TermPane.init({
    assistant,
    assistants,
    folder: libraryPath,
    theme: Theme.get(),
    kind: 'library',
    view: ui.assistantView,
    agentView: cfg.agentView,
    openPage: openQuotedPage,
  });
})().catch(console.error);
