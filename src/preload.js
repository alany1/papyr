const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('papyr', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setUi: (partial) => ipcRenderer.send('ui:set', partial),
  setAssistant: (name) => ipcRenderer.invoke('assistant:set', name),
  pickLibrary: () => ipcRenderer.invoke('library:pick'),
  listPapers: () => ipcRenderer.invoke('library:list'),
  loadNote: (base) => ipcRenderer.invoke('note:load', base),
  saveNote: (base, content) => ipcRenderer.invoke('note:save', base, content),
  // Workspace documents (a folder of markdown opened in its own window)
  listDocs: () => ipcRenderer.invoke('docs:list'),
  loadDoc: (rel) => ipcRenderer.invoke('doc:load', rel),
  saveDoc: (rel, content) => ipcRenderer.invoke('doc:save', rel, content),
  newEntry: (opts) => ipcRenderer.invoke('entry:new', opts),
  docSelected: (rel) => ipcRenderer.send('doc:selected', rel),
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  onDocsChanged: (cb) => ipcRenderer.on('docs:changed', (_e, docs) => cb(docs)),
  onDocChangedOnDisk: (cb) => ipcRenderer.on('doc:changed-on-disk', (_e, payload) => cb(payload)),
  onFolderChanged: (cb) => ipcRenderer.on('folder:changed', (_e, payload) => cb(payload)),
  // Our bundled pdf.js viewer, loading the paper same-origin over papyr://
  pdfUrl: (relPath) => {
    const fileUrl = `papyr://app/papers/${encodeURIComponent(relPath)}`;
    return `papyr://app/pdfviewer/viewer.html?file=${encodeURIComponent(fileUrl)}`;
  },
  tagPaper: (base, folder) => ipcRenderer.invoke('paper:tag', base, folder),
  untagPaper: (base, folder) => ipcRenderer.invoke('paper:untag', base, folder),
  renamePaper: (relPath, newBase) => ipcRenderer.invoke('paper:rename', relPath, newBase),
  deletePaper: (relPath) => ipcRenderer.invoke('paper:delete', relPath),
  setStarred: (base, starred) => ipcRenderer.invoke('paper:star', base, starred),
  createCollection: (name) => ipcRenderer.invoke('collection:create', name),
  renameCollection: (oldName, newName) => ipcRenderer.invoke('collection:rename', oldName, newName),
  removeCollection: (name) => ipcRenderer.invoke('collection:remove', name),
  importFiles: (paths, collection) => ipcRenderer.invoke('import:files', paths, collection),
  importUrl: (url, collection) => ipcRenderer.invoke('import:url', url, collection),
  pickAndImport: () => ipcRenderer.invoke('import:pick'),
  setTheme: (theme) => ipcRenderer.invoke('theme:set', theme),
  onThemeChanged: (cb) => ipcRenderer.on('theme:changed', (_e, theme) => cb(theme)),
  // Application-menu commands for this window (layout presets, pane toggles)
  onMenuCommand: (cb) => ipcRenderer.on('menu:command', (_e, command) => cb(command)),
  getFilePath: (file) => webUtils.getPathForFile(file),
  paperSelected: (info) => ipcRenderer.send('paper:selected', info),
  term: {
    start: (size) => ipcRenderer.invoke('pty:start', size),
    kill: () => ipcRenderer.invoke('pty:kill'),
    running: () => ipcRenderer.invoke('pty:running'),
    input: (data) => ipcRenderer.send('pty:input', data),
    resize: (size) => ipcRenderer.send('pty:resize', size),
    onData: (cb) => ipcRenderer.on('pty:data', (_e, data) => cb(data)),
    onExit: (cb) => ipcRenderer.on('pty:exit', (_e, info) => cb(info)),
  },
  // The chat view of the same assistant (see src/main/agent/chat.js)
  chat: {
    start: (opts) => ipcRenderer.invoke('chat:start', opts),
    stop: () => ipcRenderer.invoke('chat:stop'),
    saved: () => ipcRenderer.invoke('chat:saved'),
    peek: () => ipcRenderer.invoke('chat:peek'),
    send: (text, opts) => ipcRenderer.invoke('chat:send', text, opts),
    answer: (id, choice) => ipcRenderer.invoke('chat:answer', id, choice),
    interrupt: () => ipcRenderer.invoke('chat:interrupt'),
    trust: (folder) => ipcRenderer.invoke('chat:trust', folder),
    onEvent: (cb) => ipcRenderer.on('chat:event', (_e, event) => cb(event)),
  },
  onLibraryChanged: (cb) => ipcRenderer.on('library:changed', (_e, payload) => cb(payload)),
  onNoteChangedOnDisk: (cb) => ipcRenderer.on('note:changed-on-disk', (_e, payload) => cb(payload)),
  onFlushRequest: (cb) => ipcRenderer.on('app:flush-request', () => cb()),
  flushed: () => ipcRenderer.send('app:flushed'),
});
