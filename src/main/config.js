const fs = require('fs');
const path = require('path');
const os = require('os');

let configPath = null;
let config = null;

// Assistant CLIs the terminal pane can run. The chosen key is interpolated
// into a shell command, so only values from this list are ever accepted.
const ASSISTANTS = ['claude', 'codex'];

function init(userDataDir) {
  configPath = path.join(userDataDir, 'config.json');
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    config = {};
  }
  if (!ASSISTANTS.includes(config.assistant)) config.assistant = ASSISTANTS[0];
  if (process.env.PAPYR_LIBRARY) {
    config.libraryPath = process.env.PAPYR_LIBRARY; // test isolation
  } else if (!config.libraryPath || typeof config.libraryPath !== 'string') {
    config.libraryPath = path.join(os.homedir(), 'Papyr');
    save();
  }
  // The workspace: a second, optional folder of markdown opened in its own
  // window (PAPYR_WORKSPACE points tests at a temp dir and opens it at launch).
  if (process.env.PAPYR_WORKSPACE) {
    config.workspacePath = process.env.PAPYR_WORKSPACE;
    config.workspaceOpen = true;
  }
  if (typeof config.workspacePath !== 'string') config.workspacePath = null;
  if (!config.workspaceUi || typeof config.workspaceUi !== 'object') config.workspaceUi = {};
  migrateTheme();
  ensureLibrary();
  return config;
}

const PAPERS_MD = `- \`papers/\` — the papers, as PDFs, all directly in this folder. The user sorts
  them into folders, which are tags listed in \`.papyr/folders.json\` (see
  "Folders" below), not directories.
`;

const NOTES_MD = `- \`notes/\` — one markdown note per paper, paired by shared file name:
  \`papers/Foo.pdf\` ↔
`;

const RENAME_MD = `  \`papers/Old.pdf\` → \`New.pdf\` and \`notes/Old.md\` → \`notes/New.md\`. Rename
  its entry in \`.papyr/folders.json\` too, so it keeps its folders.
`;

const FOLDERS_MD = `## Folders

Folders are tags: a paper can be in several, and no folder holds the PDF.
\`.papyr/folders.json\` is the only record of them:

\`\`\`json
{ "folders": ["Humanoid", "RL"], "papers": { "Foo": ["Humanoid", "RL"] } }
\`\`\`

- \`folders\` lists every folder. \`papers\` gives the folders of each paper, by
  file name without \`.pdf\`. Names differing only in case are one folder.
- To file a paper, or to add, rename or remove a folder, edit this file: change
  only the entries you mean to and keep it valid JSON. The app's sidebar picks
  it up live.
- Leave every PDF directly in \`papers/\`. The app tags a PDF it finds in a
  subfolder with that name and moves it back up.
`;

const INSTRUCTIONS_MD = `# Papyr Library

This folder is a Papyr library — a research workspace the user drives from a
three-pane app: the selected paper (PDF), its markdown note, and you (an
assistant CLI session running in the library root).

## Layout

${PAPERS_MD}${NOTES_MD}  \`notes/Foo.md\`. A note is created automatically the first time its paper is
  opened. Notes are always flat in \`notes/\` and may use LaTeX math
  (\`$...$\`, \`$$...$$\`) — the user's note pane renders markdown + KaTeX.
- \`.papyr/state.json\` — maintained by the app. Its \`currentPaper\` and
  \`currentNote\` fields tell you which paper the user is looking at right now.
  Read it whenever the user says "this paper", "the current paper", or refers
  to what they're reading without naming it. Never edit this file.
- \`.papyr/stars.json\` — a JSON array of paper names (without \`.pdf\`) the
  user has starred as to-read. If asked to star or unstar a paper, edit this
  file (rewrite the whole array); the app's sidebar picks it up live.

${FOLDERS_MD}
## How to work here

- To answer questions about a paper, read its PDF in \`papers/\`.
- Write summaries and analysis directly into the paper's paired note in
  \`notes/\` — the user's note editor picks up your edits live.
- Cross-paper syntheses can be new standalone markdown files in \`notes/\`
  (they don't need a paired PDF).
- To rename a paper, rename BOTH files together so the pairing survives:
${RENAME_MD}- Never modify or delete the PDFs in \`papers/\` (renaming as above is fine).
`;

// What earlier versions wrote about subfolders, with what replaces it.
const STALE_INSTRUCTIONS = [
  [`- \`papers/\` — the papers, as PDFs. One-level subfolders of \`papers/\` are
  "collections" the user organizes papers into (e.g.
  \`papers/world-models/Foo.pdf\`). You may create collections (mkdir) or move
  PDFs between them if asked.
`, PAPERS_MD],
  [`- \`notes/\` — one markdown note per paper, paired by shared file name
  regardless of collection: \`papers/<any collection>/Foo.pdf\` ↔
`, NOTES_MD],
  [`  \`papers/<collection>/Old.pdf\` → \`New.pdf\` and \`notes/Old.md\` → \`notes/New.md\`.
`, RENAME_MD],
];

// Brings a library's own copy up to date without touching a line its owner
// wrote: only papyr's old lines, still word for word as written, are replaced.
// The section is added to a file that does not name the list yet, so once.
function updatedInstructions(text) {
  const described = text.includes('.papyr/folders.json');
  for (const [stale, current] of STALE_INSTRUCTIONS) text = text.split(stale).join(current);
  return described ? text : `${text.replace(/\n*$/, '\n')}\n${FOLDERS_MD}`;
}

function ensureLibrary(libraryPath = config.libraryPath) {
  fs.mkdirSync(path.join(libraryPath, 'papers'), { recursive: true });
  fs.mkdirSync(path.join(libraryPath, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(libraryPath, '.papyr'), { recursive: true });
  // Same workspace instructions for either assistant: claude reads CLAUDE.md,
  // codex reads AGENTS.md.
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const file = path.join(libraryPath, name);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, INSTRUCTIONS_MD);
      continue;
    }
    // A file that cannot be updated is left as it is; the library still opens.
    try {
      const text = fs.readFileSync(file, 'utf8');
      const updated = updatedInstructions(text);
      if (updated !== text) fs.writeFileSync(file, updated);
    } catch (err) {
      console.error(`Could not update ${name}:`, err.message);
    }
  }
}

function save() {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
}

function setLibraryPath(libraryPath) {
  config.libraryPath = libraryPath;
  save();
  ensureLibrary();
}

// UI state (layout, last paper, …) lives here rather than in localStorage:
// Chromium only commits DOMStorage to disk every ~5s, so writes shortly
// before quit are silently lost.
const UI_KEYS = new Set([
  'layout',
  'sidebarHidden',
  'sidebarWidth',
  'noteMode',
  'lastPaper',
  'lastDoc',
  'collapsedCollections',
  'shortcuts',
  'assistantView', // 'chat' (the default) or 'terminal', per window kind
]);

// How the chat draws replies, shared by both windows: tool steps folded to
// one summary line per reply or listed as they happen, and the answer text in
// the interface's sans or the note's serif. Only these values are accepted.
const AGENT_VIEW = {
  toolActivity: ['one-line-per-reply', 'every-step'],
  answerFont: ['sans', 'serif'],
};

function agentView() {
  const saved = config.agentView && typeof config.agentView === 'object' ? config.agentView : {};
  const out = {};
  for (const [key, allowed] of Object.entries(AGENT_VIEW)) out[key] = allowed.includes(saved[key]) ? saved[key] : allowed[0];
  return out;
}

// One light/dark theme for every window, the PDF pages included. Unset means
// the starting theme; only a press of the theme button saves a choice.
const THEMES = ['light', 'dark'];
const INITIAL_THEME = 'light';

// Earlier versions kept a per-window dark-pages switch (ui.pdfDark). A dark
// choice there becomes the shared theme once; the old keys are then dropped
// so no PDF-only override survives beside the theme.
function migrateTheme() {
  const uis = [config.ui, config.workspaceUi].filter((u) => u && typeof u === 'object' && !Array.isArray(u));
  const hadDark = uis.some((u) => u.pdfDark === true);
  const hadKey = uis.some((u) => 'pdfDark' in u);
  if (!THEMES.includes(config.theme)) {
    delete config.theme;
    if (hadDark) config.theme = 'dark';
  }
  if (hadKey) {
    for (const u of uis) delete u.pdfDark;
    // The migrated theme already holds in memory; if the file cannot be
    // written now, the next successful save carries the cleanup, and startup
    // goes on as it did before the theme existed.
    try {
      save();
    } catch (err) {
      console.error('Could not save the migrated theme:', err.message);
    }
  }
}

function getTheme() {
  return THEMES.includes(config.theme) ? config.theme : INITIAL_THEME;
}

// Throws when the choice cannot be written; the theme in memory is then left
// as it was, so no window repaints to a choice that would not survive.
function setTheme(theme) {
  if (!THEMES.includes(theme)) return false;
  const had = Object.prototype.hasOwnProperty.call(config, 'theme');
  const before = config.theme;
  config.theme = theme;
  try {
    save();
  } catch (err) {
    if (had) config.theme = before;
    else delete config.theme;
    throw err;
  }
  return true;
}

// Folders whose own Claude Code settings the chat may load. Headless,
// Claude Code does not ask whether a folder is trusted, yet the folder's
// project and local settings can run startup hooks and MCP servers, so the
// chat asks once per folder and remembers the answer here, by real path.
// Claude Code's own files are never written.
function folderKey(folder) {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

function isTrustedFolder(folder) {
  return Array.isArray(config.trustedFolders) && config.trustedFolders.includes(folderKey(folder));
}

function trustFolder(folder) {
  const key = folderKey(folder);
  const list = Array.isArray(config.trustedFolders) ? config.trustedFolders.filter((f) => typeof f === 'string') : [];
  if (!list.includes(key)) {
    config.trustedFolders = [...list, key];
    save();
  }
}

// UI state is kept per window kind: the library window and the workspace
// window each remember their own layout, sidebar, last-open file.
function uiFor(kind) {
  return (kind === 'workspace' ? config.workspaceUi : config.ui) || {};
}

function setUi(partial, kind = 'library') {
  const slot = kind === 'workspace' ? 'workspaceUi' : 'ui';
  config[slot] = { ...(config[slot] || {}) };
  for (const [key, value] of Object.entries(partial)) {
    if (!UI_KEYS.has(key)) continue;
    if (value === undefined || value === null) delete config[slot][key];
    else config[slot][key] = value;
  }
  save();
}

function setWorkspacePath(folder) {
  config.workspacePath = folder;
  save();
}

function setWorkspaceOpen(open) {
  config.workspaceOpen = !!open;
  save();
}

function setAssistant(name) {
  if (!ASSISTANTS.includes(name)) return false;
  config.assistant = name;
  save();
  return true;
}

function get() {
  return config;
}

module.exports = {
  ensureLibrary,
  agentView,
  folderKey,
  isTrustedFolder,
  trustFolder,
  init, get, setLibraryPath, setUi, uiFor, setWorkspacePath, setWorkspaceOpen, setAssistant, getTheme, setTheme, ASSISTANTS,
};
