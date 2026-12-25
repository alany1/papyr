const fs = require('fs/promises');
const path = require('path');

const TMP_SUFFIX = '.papyr-tmp';

function papersDir(lib) {
  return path.join(lib, 'papers');
}

function notesDir(lib) {
  return path.join(lib, 'notes');
}

// A paper/note base name: no path separators, no leading dot.
function assertBase(base) {
  if (
    typeof base !== 'string' ||
    base.length === 0 ||
    base.startsWith('.') ||
    base.includes('/') ||
    base.includes('\\') ||
    base.includes('\0')
  ) {
    throw new Error(`Invalid name: ${JSON.stringify(base)}`);
  }
}

const byBase = (a, b) => a.base.localeCompare(b.base, undefined, { sensitivity: 'base' });

function isPdf(entry) {
  return entry.isFile() && entry.name.toLowerCase().endsWith('.pdf') && !entry.name.startsWith('.');
}

// Stars are keyed by base name (like notes and folders). The file lives in the
// library so stars travel with it and the assistant can read (or edit) them.
function starsPath(lib) {
  return path.join(lib, '.papyr', 'stars.json');
}

async function loadStars(lib) {
  try {
    const list = JSON.parse(await fs.readFile(starsPath(lib), 'utf8'));
    return new Set(Array.isArray(list) ? list.filter((s) => typeof s === 'string') : []);
  } catch {
    return new Set();
  }
}

async function saveStars(lib, stars) {
  await writeAtomic(starsPath(lib), JSON.stringify([...stars].sort(), null, 2) + '\n');
}

async function setStarred(lib, base, starred) {
  assertBase(base);
  const stars = await loadStars(lib);
  if (starred) stars.add(base);
  else stars.delete(base);
  await saveStars(lib, stars);
}

// PDFs live flat in papers/. Folders are tags: .papyr/folders.json holds
// { folders: [names], papers: { "<base>": [names] } } and is the only record of
// them, so a file that cannot be read is reported and never written over.
function foldersPath(lib) {
  return path.join(lib, '.papyr', 'folders.json');
}

// Names differing only in case (or in how an accent is encoded) are one folder,
// as they were when folders were directories on a Mac disk.
const fold = (name) => name.normalize('NFC').toLowerCase();

const isNameList = (v) => Array.isArray(v) && v.every((n) => typeof n === 'string');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The parsed list, every name in its first spelling; exists: false before the
// first run writes it.
async function loadFolders(lib) {
  let data = {};
  let exists = true;
  try {
    data = JSON.parse(await fs.readFile(foldersPath(lib), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read .papyr/folders.json, so folders are off until it is fixed: ${err.message}`);
    exists = false;
  }
  const { folders = [], papers = {} } = isRecord(data) ? data : { papers: null };
  if (!isNameList(folders) || !isRecord(papers) || !Object.values(papers).every(isNameList)) {
    throw new Error('Folders are off until .papyr/folders.json is fixed: it needs a "folders" list of names and a "papers" object of name lists');
  }
  const spelling = new Map();
  for (const name of [...folders, ...Object.values(papers).flat()]) {
    if (name && !spelling.has(fold(name))) spelling.set(fold(name), name);
  }
  const canonical = (list) => [...new Set(list.filter(Boolean).map((n) => spelling.get(fold(n))))];
  const tags = Object.create(null); // no prototype: a paper may be named "constructor"
  for (const [base, list] of Object.entries(papers)) tags[base] = canonical(list);
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  return { folders: [...spelling.values()].sort(byName), papers: tags, exists };
}

// One change to the list at a time, so two never start from the same copy.
let lastChange = Promise.resolve();
function serially(fn) {
  const run = lastChange.then(fn);
  lastChange = run.catch(() => {});
  return run;
}

async function changeFolders(lib, change) {
  const { folders, papers } = await loadFolders(lib);
  const data = { folders, papers };
  change(data);
  for (const base of Object.keys(papers)) if (papers[base].length === 0) delete papers[base];
  await writeAtomic(foldersPath(lib), JSON.stringify(data, null, 2) + '\n');
}

const editFolders = (lib, change) => serially(() => changeFolders(lib, change));

const findFolder = (data, name) => data.folders.find((f) => fold(f) === fold(name));

function addFolder(data, name) {
  if (!findFolder(data, name)) data.folders.push(name);
  return findFolder(data, name);
}

function addTag(data, base, name) {
  data.papers[base] = [...new Set([...(data.papers[base] || []), addFolder(data, name)])];
}

async function tagPaper(lib, base, folder) {
  assertBase(base);
  assertBase(folder);
  await editFolders(lib, (data) => addTag(data, base, folder));
}

async function untagPaper(lib, base, folder) {
  await editFolders(lib, (data) => {
    data.papers[base] = (data.papers[base] || []).filter((f) => fold(f) !== fold(folder));
  });
}

async function dropPaperTags(lib, base) {
  if ((await loadFolders(lib)).papers[base]) await editFolders(lib, (data) => { delete data.papers[base]; });
}

// How long a subfolder is left alone after its last change. Removing it at once
// could pull it from under an assistant that is still moving PDFs in: its next
// `mv Foo.pdf papers/RL` would then rename the PDF to "RL".
const SUBFOLDER_QUIET_MS = 60 * 1000;

// Any PDF in a subfolder of papers/ (a library from when folders were
// directories, or a file put there since) gets that folder as a tag and moves
// up. Tags are written before any file moves, so a stop midway is safe to run
// again; the first run also keeps where every PDF was.
async function gatherSubfolders(lib) {
  const root = papersDir(lib);
  const entries = await fs.readdir(root, { withFileTypes: true });
  const { exists } = await loadFolders(lib);
  const names = [];
  const moves = [];
  const emptied = [];
  const taken = new Set(entries.map((e) => fold(e.name)));
  for (const { name: dir } of entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'))) {
    const abs = path.join(root, dir);
    const quiet = !exists || Date.now() - (await fs.stat(abs)).mtimeMs > SUBFOLDER_QUIET_MS;
    const inside = (await fs.readdir(abs, { withFileTypes: true })).filter((e) => e.name !== '.DS_Store');
    const pdfs = inside.filter(isPdf);
    const onlyPdfs = pdfs.length === inside.length;
    if (!exists || pdfs.length > 0 || (onlyPdfs && quiet)) names.push(dir);
    if (onlyPdfs && quiet) emptied.push(abs);
    for (const { name } of pdfs) {
      let to = name;
      for (let i = 2; taken.has(fold(to)); i++) to = `${name.slice(0, -4)} (${i}).pdf`;
      taken.add(fold(to));
      moves.push({ dir, name, to });
    }
  }
  if (exists && names.length === 0) return;
  if (!exists && moves.length > 0) {
    const before = JSON.stringify(moves.map((m) => `papers/${m.dir}/${m.name}`), null, 2) + '\n';
    await fs.writeFile(path.join(lib, '.papyr', 'folders-before.json'), before, { flag: 'wx' })
      .catch((err) => { if (err.code !== 'EEXIST') throw err; }); // an earlier first run's copy is the true one
  }
  await changeFolders(lib, (data) => {
    for (const name of names) addFolder(data, name);
    for (const m of moves) addTag(data, m.to.slice(0, -4), m.dir);
  });
  const failed = [];
  for (const m of moves) {
    try {
      await assertAbsent(path.join(root, m.to), 'its name was just taken');
      await fs.rename(path.join(root, m.dir, m.name), path.join(root, m.to));
    } catch (err) {
      failed.push(`${m.dir}/${m.name} (${err.message})`);
    }
  }
  for (const abs of emptied) await removeIfEmpty(abs);
  if (failed.length > 0) throw new Error(`Could not move out of its subfolder: ${failed.join('; ')}`);
}

// Only ever removes a directory holding nothing but Finder's own .DS_Store.
async function removeIfEmpty(dir) {
  const left = await fs.readdir(dir).catch(() => null);
  if (!left || left.some((n) => n !== '.DS_Store')) return;
  await fs.rm(path.join(dir, '.DS_Store'), { force: true });
  await fs.rmdir(dir).catch((err) => { if (err.code !== 'ENOTEMPTY' && err.code !== 'ENOENT') throw err; });
}

// Every paper with its folders, plus all folder names, including empty ones.
// Gathers stray subfolders first, so no caller sees a library half in the old
// layout. A folder problem is returned as foldersError beside the papers.
async function listPapers(lib) {
  let foldersError = null;
  const report = (err) => { foldersError = foldersError || err.message; };
  if (!(await fs.access(papersDir(lib)).then(() => true, () => false))) return { papers: [], collections: [] };
  await serially(() => gatherSubfolders(lib)).catch(report);
  const { folders, papers: tags } = await loadFolders(lib).catch((err) => {
    report(err);
    return { folders: [], papers: {} };
  });
  const stars = await loadStars(lib);
  const papers = (await fs.readdir(papersDir(lib), { withFileTypes: true })).filter(isPdf).map((entry) => {
    const base = entry.name.slice(0, -4);
    return { base, fileName: entry.name, relPath: entry.name, folders: tags[base] || [], starred: stars.has(base) };
  });
  return { papers: papers.sort(byBase), collections: folders, ...(foldersError && { foldersError }) };
}

// Resolves a renderer-supplied paper file name, guaranteed to stay inside papers/.
function paperPath(lib, relPath) {
  assertBase(relPath);
  return path.join(papersDir(lib), relPath);
}

async function assertAbsent(p, message) {
  try {
    await fs.access(p);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  throw new Error(message);
}

// Renames the PDF and its paired note together so the pairing never breaks.
async function renamePaper(lib, relPath, newBase) {
  assertBase(newBase);
  const from = paperPath(lib, relPath);
  const oldBase = path.basename(from, '.pdf');
  const newFileName = `${newBase}.pdf`;
  if (newBase === oldBase) return { relPath, base: oldBase, fileName: newFileName, noteContent: null };
  const to = path.join(path.dirname(from), newFileName);
  await assertAbsent(to, `"${newFileName}" already exists`);
  const oldNote = notePath(lib, oldBase);
  const newNote = notePath(lib, newBase);
  let noteContent = null;
  try {
    noteContent = await fs.readFile(oldNote, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (noteContent !== null) await assertAbsent(newNote, `note "${newBase}.md" already exists`);
  await loadFolders(lib); // an unreadable list stops the rename here, before anything moves
  await fs.rename(from, to);
  if (noteContent !== null) await fs.rename(oldNote, newNote);
  const stars = await loadStars(lib);
  if (stars.delete(oldBase)) {
    stars.add(newBase);
    await saveStars(lib, stars);
  }
  await editFolders(lib, (data) => {
    data.papers[newBase] = data.papers[oldBase] || [];
    delete data.papers[oldBase];
  });
  return {
    relPath: newFileName,
    base: newBase,
    fileName: newFileName,
    noteContent,
  };
}

async function createCollection(lib, name) {
  assertBase(name);
  await editFolders(lib, (data) => {
    const same = findFolder(data, name);
    if (same) throw new Error(`"${same}" already exists`);
    addFolder(data, name);
  });
}

async function renameCollection(lib, oldName, newName) {
  assertBase(newName);
  await editFolders(lib, (data) => {
    const from = findFolder(data, oldName);
    const same = findFolder(data, newName);
    if (!from) throw new Error(`No folder named "${oldName}"`);
    if (same && same !== from) throw new Error(`"${same}" already exists`);
    const swap = (list) => list.map((f) => (f === from ? newName : f));
    data.folders = swap(data.folders);
    for (const base of Object.keys(data.papers)) data.papers[base] = swap(data.papers[base]);
  });
}

// The papers stay; an empty subfolder of that name goes too, or the next
// listing would bring the folder back.
async function removeCollection(lib, name) {
  assertBase(name);
  await editFolders(lib, (data) => {
    const others = (list) => list.filter((f) => fold(f) !== fold(name));
    data.folders = others(data.folders);
    for (const base of Object.keys(data.papers)) data.papers[base] = others(data.papers[base]);
  });
  await removeIfEmpty(path.join(papersDir(lib), name));
}

function notePath(lib, base) {
  assertBase(base);
  return path.join(notesDir(lib), base + '.md');
}

async function loadNote(lib, base) {
  const p = notePath(lib, base);
  try {
    return { content: await fs.readFile(p, 'utf8'), path: p };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const content = `# ${base}\n\n`;
    await writeAtomic(p, content);
    return { content, path: p, created: true };
  }
}

async function saveNote(lib, base, content) {
  const p = notePath(lib, base);
  await writeAtomic(p, content);
  return { path: p };
}

async function readNote(lib, base) {
  return fs.readFile(notePath(lib, base), 'utf8');
}

// ---- Workspace documents ---------------------------------------------------
// A workspace is a folder of markdown (proposals, journal, ideas...) with no
// papers/ tree. Documents are addressed by path relative to the folder.
const DOC_IGNORE = new Set(['papers', 'notes', 'node_modules', 'site', 'reading-notes', 'dist', 'build']);
const DOC_MAX_DEPTH = 4;

function isDocIgnoredTop(name) {
  return name.startsWith('.') || DOC_IGNORE.has(name);
}

async function listDocs(folder) {
  const docs = [];
  async function walk(dir, rel, depth) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      if (e.isSymbolicLink()) continue; // never follow links out of the folder
      if (depth === 0 && isDocIgnoredTop(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < DOC_MAX_DEPTH) await walk(path.join(dir, e.name), r, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
        docs.push({ rel: r, name: e.name.slice(0, -3) });
      }
    }
  }
  await walk(folder, '', 0);
  docs.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { sensitivity: 'base' }));
  return docs;
}

// A document path: relative, .md, no dot segments, inside the folder.
function docPath(folder, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0') || path.isAbsolute(rel)) {
    throw new Error(`Invalid document path: ${JSON.stringify(rel)}`);
  }
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.') || s.includes('\\'))) {
    throw new Error(`Invalid document path: ${JSON.stringify(rel)}`);
  }
  if (!rel.toLowerCase().endsWith('.md') || isDocIgnoredTop(segments[0])) {
    throw new Error(`Not a workspace document: ${JSON.stringify(rel)}`);
  }
  const abs = path.resolve(folder, ...segments);
  if (!abs.startsWith(path.resolve(folder) + path.sep)) throw new Error('Path escapes the folder');
  return abs;
}

async function loadDoc(folder, rel) {
  const p = docPath(folder, rel);
  return { content: await fs.readFile(p, 'utf8'), path: p };
}

async function saveDoc(folder, rel, content) {
  const p = docPath(folder, rel);
  await writeAtomic(p, content);
  return { path: p };
}

// A dated entry, following the journal convention: the global day file
// journal/<date>.md holds one line per project entry; a project entry
// projects/<slug>/journal/<date>.md links back to its day. Existing files are
// left alone; a missing day line is added. Returns the entry's rel path.
async function newEntry(folder, { project = null, date = null } = {}) {
  const d = date || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Bad date');
  const dayRel = `journal/${d}.md`;
  const dayAbs = docPath(folder, dayRel);
  const exists = async (p) => fs.access(p).then(() => true, () => false);
  const dayHeader = `---\ndate: ${d}\n---\n\n## Projects\n\n## Other\n- \n`;
  if (!(await exists(dayAbs))) {
    await fs.mkdir(path.dirname(dayAbs), { recursive: true });
    await writeAtomic(dayAbs, dayHeader);
  }
  if (!project) return dayRel;
  if (!/^[A-Za-z0-9._-]+$/.test(project)) throw new Error('Bad project slug');
  const entryRel = `projects/${project}/journal/${d}.md`;
  const entryAbs = docPath(folder, entryRel);
  if (!(await exists(entryAbs))) {
    await fs.mkdir(path.dirname(entryAbs), { recursive: true });
    await writeAtomic(entryAbs, `---\ndate: ${d}\nproject: ${project}\nday: ../../../journal/${d}.md\n---\n\n`);
  }
  const line = `- [${project}](../projects/${project}/journal/${d}.md): `;
  let day = await fs.readFile(dayAbs, 'utf8');
  if (!day.includes(`](../projects/${project}/journal/${d}.md)`)) {
    day = day.includes('## Projects\n')
      ? day.replace('## Projects\n', `## Projects\n${line}\n`)
      : `${day.replace(/\n*$/, '\n')}\n## Projects\n${line}\n`;
    await writeAtomic(dayAbs, day);
  }
  return entryRel;
}

// Tells the claude session which paper the user is viewing (see CLAUDE.md).
async function writeState(lib, state) {
  // A workspace folder has no .papyr/ until the first selection; create it.
  await fs.mkdir(path.join(lib, '.papyr'), { recursive: true });
  await writeAtomic(path.join(lib, '.papyr', 'state.json'), JSON.stringify(state, null, 2) + '\n');
}

async function writeAtomic(p, content) {
  const tmp = p + TMP_SUFFIX;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, p);
}

module.exports = {
  assertBase,
  listPapers,
  renamePaper,
  createCollection,
  renameCollection,
  removeCollection,
  tagPaper,
  untagPaper,
  dropPaperTags,
  loadFolders,
  foldersPath,
  paperPath,
  loadNote,
  saveNote,
  readNote,
  writeState,
  listDocs,
  docPath,
  loadDoc,
  saveDoc,
  newEntry,
  isDocIgnoredTop,
  papersDir,
  notesDir,
  notePath,
  starsPath,
  loadStars,
  saveStars,
  setStarred,
  TMP_SUFFIX,
};
