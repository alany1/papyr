const { ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const library = require('./library');
const importer = require('./importer');
const sessions = require('./sessions');
const ptyManager = require('./ptyManager');
const locate = require('./agent/locate');
const chat = require('./agent/chat');

// Every handler serves the window that sent the message: its folder, its
// assistant process, its watcher, its on-screen state.
const S = (e) => {
  const s = sessions.byContents(e.sender);
  if (!s) throw new Error('No session for this window');
  return s;
};

function startWatching(s) {
  const win = s.win;
  s.watcher.start(s.folder, {
    kind: s.kind,
    onPapersChanged: async () => {
      if (win.isDestroyed()) return;
      win.webContents.send('library:changed', await library.listPapers(s.folder));
    },
    onNoteChanged: (base, content) => {
      if (win.isDestroyed()) return;
      win.webContents.send('note:changed-on-disk', { base, content });
    },
    onDocsChanged: async () => {
      if (win.isDestroyed()) return;
      win.webContents.send('docs:changed', await library.listDocs(s.folder));
    },
    onDocChanged: (rel, content) => {
      if (win.isDestroyed()) return;
      win.webContents.send('doc:changed-on-disk', { rel, content });
    },
  });
}

// What the window is looking at, for <folder>/.papyr/state.json.
function pushState(s) {
  library
    .writeState(s.folder, { ...s.viewState, updatedAt: new Date().toISOString() })
    .catch(console.error);
}

// The command this window's session runs. Fixed at its first start so a
// reload, or a switch made in the other window, never changes it underneath.
// Stop this window's assistant, terminal or chat, and drop any start still
// waiting its turn (see exclusive below).
// A new folder or assistant (or a closing window) also ends the conversation.
function stopAssistant(s) {
  s.viewSeq = (s.viewSeq || 0) + 1;
  s.pty.kill();
  s.chat.stop();
  endConversation(s);
}

// Nothing from the conversation so far is handed on to the next start, in
// either view. Done at once, before any start waiting its turn reads it.
function endConversation(s) {
  s.chat.forget();
  s.lastView = null;
  s.terminalSince = 0;
  s.terminalResumed = null;
  s.held = null;
}

function commandOf(s) {
  if (!s.command) s.command = config.get().assistant;
  return s.command;
}

let registered = false;
let hooks = { openWorkspace: null, chooseWorkspace: null, onThemeChanged: null };

function register(h) {
  hooks = { ...hooks, ...h };
  if (registered) return;
  registered = true;

  ipcMain.handle('config:get', (e) => {
    const s = S(e);
    return {
      kind: s.kind,
      folder: s.folder,
      libraryPath: s.folder, // legacy name; the renderer shows it in the sidebar footer
      ui: config.uiFor(s.kind),
      assistant: commandOf(s),
      assistants: config.ASSISTANTS,
      agentView: config.agentView(),
      workspacePath: config.get().workspacePath,
      theme: config.getTheme(),
    };
  });

  // The theme is shared: a press in either window repaints every window.
  ipcMain.handle('theme:set', (_e, theme) => {
    try {
      if (!config.setTheme(theme)) return { ok: false, error: 'Unknown theme' };
    } catch (err) {
      return { ok: false, error: `Could not save the theme: ${err.message}` };
    }
    if (hooks.onThemeChanged) hooks.onThemeChanged(theme);
    return { ok: true, theme };
  });

  // The switch belongs to the window that asked: its session restarts with the
  // new command, the other window keeps its own. The saved choice is only the
  // default for windows opened later.
  ipcMain.handle('assistant:set', (e, name) => {
    if (!config.setAssistant(name)) return { ok: false, error: 'Unknown assistant' };
    const s = S(e);
    s.command = name;
    stopAssistant(s); // this window's renderer restarts its view with the new command
    return { ok: true, assistant: name };
  });

  ipcMain.on('ui:set', (e, partial) => {
    if (partial && typeof partial === 'object' && !Array.isArray(partial)) config.setUi(partial, S(e).kind);
  });

  // Change this window's folder: a new library for the reader, a new workspace
  // for the workspace window. The renderer restarts the assistant afterwards.
  ipcMain.handle('library:pick', async (e) => {
    const s = S(e);
    const result = await dialog.showOpenDialog(s.win, {
      title: s.kind === 'workspace' ? 'Choose a workspace folder' : 'Choose a library folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: s.folder,
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const folder = result.filePaths[0];
    if (s.kind === 'workspace') config.setWorkspacePath(folder);
    else config.setLibraryPath(folder);
    s.folder = folder;
    s.viewState = { currentPaper: null, currentNote: null, currentDoc: null };
    startWatching(s);
    stopAssistant(s);
    return { libraryPath: folder, folder };
  });

  ipcMain.handle('library:list', (e) => library.listPapers(S(e).folder));

  for (const [channel, change] of [['paper:tag', library.tagPaper], ['paper:untag', library.untagPaper]]) {
    ipcMain.handle(channel, async (e, base, folder) => {
      try {
        await change(S(e).folder, base, folder);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });
  }

  ipcMain.handle('collection:create', async (e, name) => {
    try {
      await library.createCollection(S(e).folder, name);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('paper:rename', async (e, relPath, newBase) => {
    const s = S(e);
    try {
      const result = await library.renamePaper(s.folder, relPath, newBase);
      // the renamed note fires a watcher "add"; suppress it as our own write
      if (result.noteContent !== null) {
        s.watcher.recordSelfWrite(library.notePath(s.folder, result.base), result.noteContent);
      }
      delete result.noteContent;
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('paper:star', async (e, base, starred) => {
    try {
      await library.setStarred(S(e).folder, base, starred === true);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Moves the paper and its paired note to the system Trash (recoverable).
  ipcMain.handle('paper:delete', async (e, relPath) => {
    const s = S(e);
    try {
      const pdf = library.paperPath(s.folder, relPath);
      const base = path.basename(pdf, '.pdf');
      if (!process.env.PAPYR_E2E) {
        const { response } = await dialog.showMessageBox(s.win, {
          type: 'warning',
          buttons: ['Move to Trash', 'Cancel'],
          defaultId: 0,
          cancelId: 1,
          message: `Move "${base}" to the Trash?`,
          detail: 'Its note goes with it. Both can be restored from the Trash.',
        });
        if (response !== 0) return { ok: true, cancelled: true };
      }
      await shell.trashItem(pdf);
      const note = library.notePath(s.folder, base);
      if (fs.existsSync(note)) await shell.trashItem(note);
      const stars = await library.loadStars(s.folder);
      if (stars.delete(base)) await library.saveStars(s.folder, stars);
      // The paper is in the Trash by now: a list that cannot be edited only
      // keeps a name nothing uses, and its own error is already on screen.
      await library.dropPaperTags(s.folder, base).catch(console.error);
      return { ok: true, base };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Asks before importing a paper that is already in the library (identical
  // bytes, or the same name with different contents — maybe another version).
  const confirmDuplicate = (win) => async (info) => {
    if (process.env.PAPYR_E2E) {
      global.__papyrLastDup = info; // the suite inspects what was detected
      return process.env.PAPYR_E2E_DUP || 'add';
    }
    const where = info.existing.folders.length > 0 ? ` (in ${info.existing.folders.join(', ')})` : '';
    const prompt = info.sameContent
      ? {
          message: `"${info.base}" is already in your library`,
          detail: `An identical PDF exists as "${info.existing.base}"${where}. Add it again anyway?`,
          buttons: ['Open existing', 'Add anyway', 'Cancel'],
          decisions: ['open', 'add', 'cancel'],
        }
      : {
          message: `A paper named "${info.base}" already exists`,
          detail: `The existing one${where} has different contents — it may be another version of the same paper. Add this as a separate paper?`,
          buttons: ['Add as separate paper', 'Open existing', 'Cancel'],
          decisions: ['add', 'open', 'cancel'],
        };
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: prompt.buttons,
      defaultId: 0,
      cancelId: 2,
      message: prompt.message,
      detail: prompt.detail,
    });
    return prompt.decisions[response];
  };

  ipcMain.handle('import:files', async (e, paths, collection) => {
    const s = S(e);
    try {
      if (!Array.isArray(paths)) throw new Error('No files');
      return { ok: true, ...(await importer.importFiles(s.folder, paths, collection, confirmDuplicate(s.win))) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // The first-launch prompt's button: pick PDFs, then import them like a drop.
  ipcMain.handle('import:pick', async (e) => {
    const s = S(e);
    try {
      const result = await dialog.showOpenDialog(s.win, {
        title: 'Add papers',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (result.canceled || result.filePaths.length === 0) return { ok: true, imported: [], opened: [], errors: [], cancelled: 0 };
      return { ok: true, ...(await importer.importFiles(s.folder, result.filePaths, '', confirmDuplicate(s.win))) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('import:url', async (e, url, collection) => {
    const s = S(e);
    try {
      return { ok: true, ...(await importer.importUrl(s.folder, url, collection, confirmDuplicate(s.win))) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('collection:rename', async (e, oldName, newName) => {
    try {
      await library.renameCollection(S(e).folder, oldName, newName);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Asks first, then takes the folder off its papers; no PDF is touched.
  ipcMain.handle('collection:remove', async (e, name) => {
    const s = S(e);
    try {
      const count = (await library.listPapers(s.folder)).papers.filter((p) => p.folders.includes(name)).length;
      const { response } = await dialog.showMessageBox(s.win, {
        type: 'warning',
        buttons: ['Remove Folder', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        message: `Remove the folder "${name}"?`,
        detail: count === 0 ? 'It has no papers.' : `Its ${count === 1 ? '1 paper stays' : `${count} papers stay`} in your library.`,
      });
      if (response !== 0) return { ok: true, cancelled: true };
      await library.removeCollection(s.folder, name);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('note:load', (e, base) => library.loadNote(S(e).folder, base));

  ipcMain.handle('note:save', async (e, base, content) => {
    if (typeof content !== 'string') throw new Error('Note content must be a string');
    const s = S(e);
    s.watcher.recordSelfWrite(library.notePath(s.folder, base), content);
    await library.saveNote(s.folder, base, content);
    return { ok: true };
  });

  // ---- workspace documents ----
  ipcMain.handle('docs:list', (e) => library.listDocs(S(e).folder));

  ipcMain.handle('doc:load', (e, rel) => library.loadDoc(S(e).folder, rel));

  ipcMain.handle('doc:save', async (e, rel, content) => {
    if (typeof content !== 'string') throw new Error('Document content must be a string');
    const s = S(e);
    s.watcher.recordSelfWrite(library.docPath(s.folder, rel), content);
    await library.saveDoc(s.folder, rel, content);
    return { ok: true };
  });

  ipcMain.handle('entry:new', async (e, opts) => {
    try {
      return { ok: true, rel: await library.newEntry(S(e).folder, opts || {}) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.on('doc:selected', (e, rel) => {
    const s = S(e);
    s.viewState.currentDoc = typeof rel === 'string' ? rel : null;
    pushState(s);
  });

  ipcMain.handle('workspace:open', () => (hooks.openWorkspace ? hooks.openWorkspace() : null));

  // ---- assistant process ----
  // One conversation, two views: the terminal and the chat never run at once.
  // Showing the chat leaves the terminal's program running, with the
  // conversation; the first message sent there starts the chat, which takes
  // it over. Starting either stops whatever runs at once; then, one step at a
  // time per window, the session to resume is chosen, the other process is
  // waited out and the new one starts. Only the newest request starts anything:
  // a later view request, a folder or assistant change or the window closing
  // makes every earlier one that has not started yet give up.
  const exclusive = (s, fn) => {
    const seq = (s.viewSeq = (s.viewSeq || 0) + 1);
    const current = () => seq === s.viewSeq;
    const run = (s.assistantOp || Promise.resolve()).catch(() => {})
      .then(() => (current() ? fn(current) : { ok: false, superseded: true }));
    s.assistantOp = run;
    return run;
  };

  // What the terminal was last working on, as the chat's resume.
  const terminalWork = (s) => s.pty.openSession() || { since: s.terminalSince, fallback: s.terminalResumed || null };

  ipcMain.handle('pty:running', (e) => S(e).pty.isRunning());

  ipcMain.handle('pty:start', (e, size) => {
    const s = S(e);
    const handoff = Boolean(size && size.handoff);
    if (handoff && s.pty.isRunning()) return { ok: true, kept: true };
    s.chat.stop();
    // A terminal started fresh (launch, Restart) ends the chat's conversation
    // at once, as New chat does.
    if (!handoff) endConversation(s);
    return exclusive(s, async (current) => {
      let resume = null;
      let since = Date.now();
      if (handoff && s.lastView === 'terminal') {
        // No chat took over from the last terminal (it ended by itself, or a
        // quick reversal): its conversation goes on, and its work keeps
        // counting from its start.
        const files = chat.files(commandOf(s));
        since = s.terminalSince;
        resume = files ? await files.resumeId(terminalWork(s), config.folderKey(s.folder)) : s.pty.openSession() || s.terminalResumed || null;
      } else if (handoff) {
        // The session the chat last reported, chosen after any earlier step;
        // else the one its last start was handed and had not yet taken. A
        // terminal lookup it had not made yet keeps its start time, so the
        // earlier terminal's work still counts on the way back.
        const sid = s.chat.sessionId();
        const held = sid ? null : s.held;
        const lookup = held && typeof held === 'object' ? held : null;
        resume = sid || (lookup ? lookup.fallback : held);
        if (lookup) since = lookup.since;
      }
      const command = commandOf(s);
      const [{ bin, terminalEnv }] = await Promise.all([locate.locate(command, { fresh: !handoff }), s.chat.stop(), s.pty.exited()]);
      const flags = bin && command === 'codex' ? await ptyManager.codexAlone(bin, terminalEnv) : [];
      if (!current()) return { ok: false, superseded: true };
      s.terminalSince = since;
      s.terminalResumed = resume;
      s.lastView = 'terminal';
      return s.pty.start({
        cols: size && size.cols,
        rows: size && size.rows,
        // the same resolved path the chat uses, so both find the same sessions
        cwd: config.folderKey(s.folder),
        command,
        resume,
        bin,
        env: terminalEnv,
        flags,
      });
    });
  });

  // Taking over from the terminal (resume 'latest') picks up the session the
  // terminal said it has open, else the folder's newest if the terminal
  // touched one, else the one it was handed; an older conversation nobody
  // picked is never revived. Otherwise the chat starts fresh, or ('last',
  // 'trusted') goes on with the conversation it is on: the session it
  // reported, else the one its last start was handed (held through the trust
  // prompt, Restart and a start cut short). 'picked' goes on with the saved
  // conversation named by opts.session.
  ipcMain.handle('chat:start', (e, opts) => {
    const s = S(e);
    const want = opts && opts.resume;
    s.pty.kill();
    s.chat.stop();
    // A fresh start (New chat) drops the old conversation at once, so
    // Terminal chosen before the new one is ready never resumes it.
    if (!want || want === 'picked') endConversation(s);
    // Held at once, so Terminal chosen before the chat is ready takes the
    // picked conversation too.
    if (want === 'picked') s.held = String(opts.session);
    return exclusive(s, async (current) => {
      // 'latest' when the terminal never got to start (a quick reversal) is
      // the chat's own session again.
      const fromTerminal = want === 'latest' && s.lastView === 'terminal';
      const resume = fromTerminal ? terminalWork(s)
        : want ? s.chat.sessionId() || s.held : null;
      await Promise.all([s.pty.kill(), s.chat.stop()]);
      if (!current()) return { ok: false, superseded: true };
      // One resolved path is both the folder Claude would trust and the one
      // it starts in, and the one the trust prompt names.
      const cwd = config.folderKey(s.folder);
      s.lastView = 'chat';
      s.held = resume;
      const started = await s.chat.start({ assistant: commandOf(s), cwd, resume, trusted: config.isTrustedFolder(cwd) });
      if (started.sessionGone) s.held = null;
      return started;
    });
  });

  // The user's yes to Claude loading a folder's settings, for the folder the
  // prompt named; refused once this window has moved to another folder.
  ipcMain.handle('chat:trust', (e, folder) => {
    const s = S(e);
    if (typeof folder !== 'string' || folder !== config.folderKey(s.folder)) return { ok: false, stale: true };
    config.trustFolder(folder);
    return { ok: true };
  });

  ipcMain.handle('chat:stop', (e) => {
    S(e).chat.stop();
    return { ok: true };
  });

  // While the terminal has the conversation no chat runs to ask, so the
  // assistant's files answer; null for one that keeps them to itself.
  ipcMain.handle('chat:saved', (e) => {
    const s = S(e);
    const files = !s.chat.isRunning() && chat.files(commandOf(s));
    return files ? files.saved(config.folderKey(s.folder)).catch(() => null) : s.chat.saved();
  });

  // The terminal's conversation as saved so far, for the chat to show while
  // the terminal keeps it: { id, turns }, id null when nothing is saved yet;
  // or null when only the assistant itself can read it.
  ipcMain.handle('chat:peek', async (e) => {
    const s = S(e);
    const files = chat.files(commandOf(s));
    if (!files) return null;
    const cwd = config.folderKey(s.folder);
    const id = await files.resumeId(terminalWork(s), cwd);
    return { id, turns: id ? await files.history(id, cwd) : [] };
  });

  ipcMain.handle('chat:send', (e, text, opts) => {
    if (typeof text !== 'string' || !text.trim()) return { ok: false };
    const skillPath = opts && typeof opts.skillPath === 'string' ? opts.skillPath : undefined;
    const sent = S(e).chat.send(text, { skillPath });
    return { ok: Boolean(sent), queued: sent === 'queued' };
  });

  ipcMain.handle('chat:answer', (e, id, choice) => ({ ok: S(e).chat.answer(String(id), String(choice)) }));

  ipcMain.handle('chat:interrupt', async (e) => {
    await S(e).chat.interrupt();
    return { ok: true };
  });

  ipcMain.handle('pty:kill', async (e) => {
    await S(e).pty.kill();
    return { ok: true };
  });

  ipcMain.on('paper:selected', (e, info) => {
    const s = S(e);
    const selected = info && typeof info.relPath === 'string' && typeof info.base === 'string';
    s.viewState.currentPaper = selected ? `papers/${info.relPath}` : null;
    s.viewState.currentNote = selected ? `notes/${info.base}.md` : null;
    pushState(s);
  });

  ipcMain.on('pty:input', (e, data) => {
    if (typeof data === 'string') S(e).pty.write(data);
  });

  ipcMain.on('pty:resize', (e, size) => {
    if (size && Number.isInteger(size.cols) && Number.isInteger(size.rows)) S(e).pty.resize(size);
  });
}

module.exports = { register, startWatching, stopAssistant };
