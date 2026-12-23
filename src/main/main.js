const { app, BrowserWindow, protocol, net, nativeTheme, Menu, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { ipcMain } = require('electron');

// Must run before app is ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'papyr',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

// Load the test observers before startup so they catch even a brief activation.
const e2e = process.env.PAPYR_E2E
  ? require(process.env.PAPYR_E2E_SUITE === 'chat' ? './e2e-chat' : './e2e')
  : null;
// The suite rewrites its config, library and workspace and types into its
// terminal; only scripts/e2e.sh (npm test) gives it throwaway folders under
// the temp folder and the stand-in shell, so refuse anything else before a
// window or terminal starts.
function e2eIsolated() {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const tmp = real(require('os').tmpdir());
  const inTmp = (p) => { const r = p && real(p); return !!(r && tmp && r.startsWith(tmp + path.sep)); };
  const standIn = real(path.join(__dirname, '..', '..', 'scripts', 'e2e-shell.sh'));
  return ['PAPYR_USER_DATA', 'PAPYR_LIBRARY', 'PAPYR_WORKSPACE'].every((k) => inTmp(process.env[k])) &&
    !!process.env.PAPYR_E2E_PTY_LOG && !!standIn && real(process.env.SHELL || '') === standIn;
}
if (e2e && !e2eIsolated()) {
  console.error('Run the end-to-end suite with npm test, which isolates its folders and terminal shell.');
  process.exit(2);
}
// Test and picture runs never put a window on screen: their windows render
// offscreen, and one that is shown all the same fails the run.
const headless = !!e2e || !!process.env.PAPYR_SCREENSHOT;
if (headless && process.platform === 'darwin') app.dock.hide();
let shownWhileHeadless = 0;
if (headless) {
  app.on('browser-window-created', (_e, w) => w.on('show', () => {
    shownWhileHeadless += 1;
    console.error(`papyr: a window was shown during a ${e2e ? 'test' : 'picture'} run`);
  }));
}

// Test isolation: point profile + library at temp dirs (see scripts/e2e.sh)
if (process.env.PAPYR_USER_DATA) {
  app.setPath('userData', process.env.PAPYR_USER_DATA);
}

const config = require('./config');
const ptyManager = require('./ptyManager');
const chat = require('./agent/chat');
const watcher = require('./watcher');
const ipc = require('./ipc');
const sessions = require('./sessions');

let quitting = false;

// Window backgrounds behind the renderer, matching the top bar of each theme
// (styles.css --top), so a resize or a new window never flashes the other one.
const WINDOW_BG = { light: '#f9f9f9', dark: '#202020' };

function broadcastTheme(theme) {
  for (const s of sessions.all()) {
    if (s.win.isDestroyed()) continue;
    s.win.setBackgroundColor(WINDOW_BG[theme]);
    s.win.webContents.send('theme:changed', theme);
  }
}

// Menu commands act on the window in front; hidden test windows are never
// focused, so they fall back to the library window.
function sendToFront(command) {
  const win = BrowserWindow.getFocusedWindow() || sessions.byKind('library')?.win;
  if (win && !win.isDestroyed()) win.webContents.send('menu:command', command);
}

const MIME = {
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.bcmap': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.ftl': 'text/plain',
  '.properties': 'text/plain',
  '.icc': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
};

// Static roots served under papyr://app/<root>/… — the bundled pdf.js viewer.
// Single host keeps everything same-origin so module imports and the PDF
// fetch work without CORS.
const STATIC_ROOTS = {
  pdfjs: path.join(__dirname, '..', '..', 'node_modules', 'pdfjs-dist'),
  pdfviewer: path.join(__dirname, '..', 'renderer', 'pdfviewer'),
};

function serveFile(abs, mime) {
  return net.fetch(pathToFileURL(abs).toString()).then((res) => {
    if (process.env.PAPYR_DEBUG) console.log('papyr:// response:', res.status, 'for', abs);
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': mime } });
  });
}

// papyr://app/papers/[<collection>/]<pdf> — PDFs from inside the library only.
// papyr://app/{pdfjs,pdfviewer}/… — the viewer's static assets.
function handlePapyrRequest(request) {
  if (process.env.PAPYR_DEBUG) console.log('papyr:// request:', request.url);
  const url = new URL(request.url);
  const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (url.host !== 'app' || segments.length < 2) {
    return new Response('Not found', { status: 404 });
  }
  const [root, ...rest] = segments;
  if (root === 'papers') {
    if (rest.length > 2) return new Response('Not found', { status: 404 });
    const papersRoot = path.join(config.get().libraryPath, 'papers');
    const abs = path.resolve(papersRoot, ...rest);
    if (!abs.startsWith(papersRoot + path.sep) || !abs.toLowerCase().endsWith('.pdf')) {
      return new Response('Forbidden', { status: 403 });
    }
    return serveFile(abs, 'application/pdf');
  }
  const staticRoot = STATIC_ROOTS[root];
  if (!staticRoot) return new Response('Not found', { status: 404 });
  const abs = path.resolve(staticRoot, ...rest);
  const mime = MIME[path.extname(abs).toLowerCase()];
  if (!abs.startsWith(staticRoot + path.sep) || !mime) {
    return new Response('Forbidden', { status: 403 });
  }
  return serveFile(abs, mime);
}

// Only web links leave the app; anything else (file:, javascript:, …) is dropped.
function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

// One window per folder. 'library' shows the reader (paper, note, assistant)
// over config.libraryPath; 'workspace' shows a folder of markdown (file tree,
// document, assistant) over config.workspacePath. Each has its own assistant
// process, watcher and on-screen state, kept in its session.
function createWindow(kind, folder) {
  if (!headless && process.platform === 'darwin') {
    app.dock.setIcon(path.join(__dirname, '..', '..', 'assets', 'icon.png'));
  }
  const win = new BrowserWindow({
    show: !headless,
    focusable: !headless,
    width: 1600,
    height: 1000,
    title: kind === 'workspace' ? `Papyr — ${path.basename(folder)}` : 'Papyr',
    backgroundColor: WINDOW_BG[config.getTheme()],
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 20, y: 20 }, // centered in the 52 px top bar
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The PDF text layer needs composited frames after zoom, even in hidden runs.
      offscreen: headless,
      // Keep terminal output and note autosaves flowing when the window is occluded
      backgroundThrottling: false,
    },
  });
  const session = sessions.add({
    kind,
    folder,
    win,
    pty: ptyManager.create(),
    chat: chat.create((event) => {
      if (!win.isDestroyed()) win.webContents.send('chat:event', event);
    }),
    watcher: watcher.create(),
    viewState: { currentPaper: null, currentNote: null, currentDoc: null },
    closeFlushed: false,
  });
  session.pty.setHandlers({
    onData: (data) => {
      if (!win.isDestroyed()) win.webContents.send('pty:data', data);
    },
    onExit: ({ exitCode }) => {
      if (!win.isDestroyed()) win.webContents.send('pty:exit', { exitCode });
    },
  });

  if (process.env.PAPYR_DEBUG) {
    win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      console.log(`[renderer:${kind}:${level}] ${message} (${sourceId}:${line})`);
    });
  }

  // Links in a paper (and anywhere else) open in the default browser; nothing
  // navigates inside the app. The paper sits in an iframe, so frame
  // navigations need guarding too, or an external link blanks the pane.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    openExternal(url);
  });
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) return; // handled by will-navigate
    if (e.url.startsWith('papyr://')) return; // the viewer iframe loading a paper
    e.preventDefault();
    openExternal(e.url);
  });

  // Give the renderer a moment to flush an unsaved note before closing.
  win.on('close', (e) => {
    if (session.closeFlushed) return;
    e.preventDefault();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      session.closeFlushed = true;
      ipc.stopAssistant(session);
      session.watcher.stop();
      win.destroy();
    };
    win.webContents.send('app:flush-request');
    ipcMain.once('app:flushed', finish);
    setTimeout(finish, 1000);
  });
  win.on('closed', () => {
    sessions.remove(session);
    // Closing the workspace window by hand means "don't reopen it next launch";
    // quitting keeps it so both windows come back.
    if (kind === 'workspace' && !quitting) config.setWorkspaceOpen(false);
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  ipc.startWatching(session);

  // Automated smoke test: npm test (scripts/e2e.sh) drives the library window
  if (kind === 'library' && e2e) {
    win.webContents.once('did-finish-load', () => e2e.run(win));
  }

  // Automated visual check: PAPYR_SCREENSHOT=out.png npm start
  // (PAPYR_SCREENSHOT_KIND=workspace captures the workspace window instead)
  if (!e2e && kind === (process.env.PAPYR_SCREENSHOT_KIND || 'library') && process.env.PAPYR_SCREENSHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        if (process.env.PAPYR_SCREENSHOT_JS) {
          const result = await win.webContents.executeJavaScript(process.env.PAPYR_SCREENSHOT_JS, true);
          if (result !== undefined) console.log('PAPYR_SCREENSHOT_JS:', JSON.stringify(result));
          await new Promise((r) => setTimeout(r, 400));
        }
        if (process.env.PAPYR_FRAME_JS) {
          const frame = win.webContents.mainFrame.frames.find((f) => f.url.includes('pdfviewer/viewer.html'));
          if (frame) {
            const result = await frame.executeJavaScript(process.env.PAPYR_FRAME_JS, true);
            console.log('PAPYR_FRAME_JS:', JSON.stringify(result));
          } else {
            console.log('PAPYR_FRAME_JS: no viewer frame');
          }
        }
        await new Promise((r) => setTimeout(r, 1000));
        const image = await win.webContents.capturePage();
        fs.writeFileSync(path.resolve(process.env.PAPYR_SCREENSHOT), image.toPNG());
        if (shownWhileHeadless || BrowserWindow.getAllWindows().some((w) => w.isVisible())) app.exit(3);
        else app.quit(); // graceful: every window flushes on close
      }, Number(process.env.PAPYR_SCREENSHOT_DELAY_MS) || 3000);
    });
  }
  return session;
}

function focusOrOpen(kind) {
  const s = sessions.byKind(kind);
  if (s) {
    if (!headless) {
      s.win.show();
      s.win.focus();
    }
    return s;
  }
  if (kind === 'library') return createWindow('library', config.get().libraryPath);
  return null;
}

// Open the workspace window over the configured folder, or ask for one first.
async function openWorkspace() {
  const existing = focusOrOpen('workspace');
  if (existing) return existing.folder;
  let folder = config.get().workspacePath;
  if (!folder || !fs.existsSync(folder)) folder = await chooseWorkspaceFolder();
  if (!folder) return null;
  config.setWorkspaceOpen(true);
  createWindow('workspace', folder);
  return folder;
}

async function chooseWorkspaceFolder() {
  const result = await dialog.showOpenDialog({
    title: 'Choose a workspace folder',
    message: 'A folder of markdown files: proposals, journal, ideas. Papyr opens it beside your library.',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: config.get().workspacePath || app.getPath('home'),
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const folder = result.filePaths[0];
  config.setWorkspacePath(folder);
  const s = sessions.byKind('workspace');
  if (s) {
    // Re-point the open workspace window: new folder, new watcher, fresh assistant.
    s.folder = folder;
    s.viewState = { currentPaper: null, currentNote: null, currentDoc: null };
    ipc.startWatching(s);
    ipc.stopAssistant(s);
    s.win.setTitle(`Papyr — ${path.basename(folder)}`);
    s.win.webContents.send('folder:changed', { folder });
  }
  return folder;
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open Workspace', accelerator: 'CmdOrCtrl+Shift+O', click: () => openWorkspace() },
        { label: 'Choose Workspace Folder…', click: () => chooseWorkspaceFolder().then((f) => f && openWorkspace()) },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Stacked Layout', click: () => sendToFront('layout-stack') },
        { label: 'Three-Column Layout', click: () => sendToFront('layout-columns') },
        { type: 'separator' },
        { label: 'Show or Hide Paper', click: () => sendToFront('toggle-pdf') },
        { label: 'Show or Hide Note', click: () => sendToFront('toggle-note') },
        { label: 'Show or Hide Terminal', click: () => sendToFront('toggle-term') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { label: 'Library', accelerator: 'CmdOrCtrl+1', click: () => focusOrOpen('library') },
        { label: 'Workspace', accelerator: 'CmdOrCtrl+2', click: () => openWorkspace() },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // The app draws both of its themes itself (styles.css), so the system
  // appearance never decides a color; pin it so it can't leak in either.
  nativeTheme.themeSource = 'light';
  config.init(app.getPath('userData'));
  protocol.handle('papyr', handlePapyrRequest);
  ipc.register({ openWorkspace, chooseWorkspace: chooseWorkspaceFolder, onThemeChanged: broadcastTheme });
  buildMenu();
  const cfg = config.get();
  const workspaceAvailable = !!(cfg.workspaceOpen && cfg.workspacePath && fs.existsSync(cfg.workspacePath));
  // A picture run whose target window never opens would wait forever with no
  // window and no Dock icon, so refuse it before any window exists.
  if (process.env.PAPYR_SCREENSHOT && !e2e) {
    const target = process.env.PAPYR_SCREENSHOT_KIND || 'library';
    const problem = !['library', 'workspace'].includes(target)
      ? `PAPYR_SCREENSHOT_KIND must be library or workspace, not "${target}"`
      : target === 'workspace' && !workspaceAvailable
        ? 'PAPYR_SCREENSHOT_KIND=workspace needs an open workspace whose folder exists'
        : null;
    if (problem) {
      console.error(`papyr: ${problem}`);
      app.exit(2);
      return;
    }
  }
  createWindow('library', cfg.libraryPath);
  if (workspaceAvailable) createWindow('workspace', cfg.workspacePath);
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  for (const s of sessions.all()) {
    ipc.stopAssistant(s);
    s.watcher.stop();
  }
});

module.exports = { openWorkspace, chooseWorkspaceFolder };
