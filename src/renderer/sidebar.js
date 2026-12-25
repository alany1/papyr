const Sidebar = (() => {
  const listEl = document.getElementById('paper-list');
  const emptyEl = document.getElementById('sidebar-empty');
  const dirHintEl = document.getElementById('papers-dir-hint');
  const footerEl = document.getElementById('footer-path');
  const newBtn = document.getElementById('new-collection');
  const newInput = document.getElementById('new-collection-input');
  const searchEl = document.getElementById('paper-search');

  let papers = [];
  let collections = [];
  let selectedRelPath = null;
  let collapsed = new Set();
  let handlers = {};
  let footerTimer = null;
  let query = '';
  let rendered = []; // papers in current display order (Enter in the search box opens the first)

  // Fold-state key for the virtual Starred group; contains '/' so it can
  // never collide with a folder's name.
  const STARRED = 'starred/';

  // What is being dragged out of this list, { folder } or { paper }: a dragover
  // may read only the types of the data it carries. null for an import.
  let dragged = null;
  function makeDraggable(li, item, type, data, effect) {
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      dragged = item;
      e.dataTransfer.setData(type, data);
      e.dataTransfer.effectAllowed = effect;
      if (item.folder) handlers.onFolderDrag(item.folder);
    });
    li.addEventListener('dragend', endDrag);
  }
  function endDrag() {
    dragged = null;
    handlers.onFolderDrag(null);
  }
  // No pointer moves during a drag, so one that does means the drag ended
  // unseen: the list was rebuilt under it and the row dragged is gone.
  window.addEventListener('pointermove', () => { if (dragged) endDrag(); });

  // A group's header, or a paper's row in that group (paper given). A row takes
  // a folder as a tag. Both take imports, and papers dragged to that group;
  // Papers takes none, as a drag never removes a folder.
  function makeDropTarget(el, collection, paper = null) {
    const takes = () => {
      if (!dragged) return true;
      if (dragged.folder) return !!paper && !paper.folders.includes(dragged.folder);
      return collection !== '' && !dragged.paper.folders.includes(collection);
    };
    el.addEventListener('dragover', (e) => {
      if (!takes()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = dragged?.folder ? 'link' : 'move';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation(); // window-level drop handler must not double-handle
      el.classList.remove('drop-target');
      if (dragged?.folder) handlers.onTag(paper, dragged.folder);
      else handlers.onDrop(e.dataTransfer, collection);
    });
  }

  // Dropping a paper on the Starred header stars it (its folders stay).
  function makeStarDropTarget(el) {
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'link';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drop-target');
      const rel = (e.dataTransfer.getData('text/plain') || '').trim();
      const paper = papers.find((p) => p.relPath === rel);
      if (paper && !paper.starred) handlers.onToggleStar(paper);
    });
  }

  // Every whitespace-separated term must occur in "<folders> <name>".
  function matches(paper) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return true;
    const hay = `${paper.folders.join(' ')} ${paper.base}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  }

  // A row: file icon, a title clamped to two lines, then star and delete.
  // The open paper has a row in each of its groups: one is filled, the others
  // are only marked.
  function paperItem(paper, group, filled) {
    rendered.push(paper);
    const li = document.createElement('li');
    li.className = 'paper';
    li.title = paper.relPath;
    li.tabIndex = 0;
    if (paper.relPath === selectedRelPath) {
      li.classList.add(filled ? 'selected' : 'current-alias');
      li.setAttribute('aria-current', 'true');
    }
    li.appendChild(Icons.el('file'));
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = paper.base;
    li.appendChild(label);
    li.addEventListener('click', (e) => handlers.onSelect(paper, e));
    li.addEventListener('keydown', (e) => {
      if (e.target === li && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        handlers.onSelect(paper);
      }
    });
    makeDraggable(li, { paper }, 'text/plain', paper.relPath, 'move');
    li.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startRenameInput(li, paper.base, (name) => handlers.onRenamePaper(paper, name));
    });
    if (paper.starred) li.classList.add('starred');
    const actions = document.createElement('span');
    actions.className = 'row-actions';
    const star = document.createElement('button');
    star.className = 'paper-star icon-btn';
    star.title = paper.starred ? 'Unstar' : 'Star — mark to read';
    star.setAttribute('aria-label', star.title);
    star.setAttribute('aria-pressed', String(!!paper.starred));
    star.appendChild(Icons.el('star'));
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onToggleStar(paper);
    });
    star.addEventListener('dblclick', (e) => e.stopPropagation());
    const del = document.createElement('button');
    del.className = 'paper-delete icon-btn';
    del.title = 'Move paper and its note to the Trash';
    del.setAttribute('aria-label', del.title);
    del.appendChild(Icons.el('trash'));
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onDelete(paper);
    });
    del.addEventListener('dblclick', (e) => e.stopPropagation());
    actions.append(star, del);
    li.appendChild(actions);
    makeDropTarget(li, group === STARRED ? '' : group, paper);
    return li;
  }

  function startRenameInput(li, initialValue, commit) {
    const input = document.createElement('input');
    input.className = 'rename-input field';
    input.value = initialValue;
    li.draggable = false;
    li.textContent = '';
    li.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (ok && name && name !== initialValue) commit(name);
      else render();
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(false));
  }

  // Click folds/unfolds a group; double-click renames it (except Starred and the root group).
  function groupHeader(label, collection, count) {
    const li = document.createElement('li');
    li.className = 'collection-header';
    li.tabIndex = 0;
    li.classList.toggle('collapsed', collapsed.has(collection));
    li.setAttribute('aria-expanded', String(!collapsed.has(collection)));
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = label;
    const badge = document.createElement('span');
    badge.className = 'count';
    badge.textContent = count;
    li.append(Icons.el('chevDown', 'chev'));
    if (collection === STARRED) li.append(Icons.el('star', 'group-star'));
    li.append(name, badge);
    li.addEventListener('keydown', (e) => {
      if (e.target === li && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        handlers.onToggleCollapse(collection);
      }
    });
    if (collection === STARRED) makeStarDropTarget(li);
    else makeDropTarget(li, collection);
    // Fold on the first click, never waiting to see whether a second follows:
    // a 200 ms wait here made every fold feel slow. A double-click's second
    // click (detail 2) instead undoes that fold and opens the rename box.
    // Folding rebuilds the list, so the rename goes on the header that replaced
    // this one, and the browser's own dblclick (sent to this detached header)
    // is not used.
    const renamable = collection !== '' && collection !== STARRED;
    if (renamable) {
      makeDraggable(li, { folder: collection }, 'application/x-papyr-folder', collection, 'link');
      const remove = document.createElement('button');
      remove.className = 'folder-remove icon-btn';
      remove.title = 'Remove this folder; its papers stay';
      remove.setAttribute('aria-label', `Remove the folder ${collection}; its papers stay`);
      remove.append(Icons.el('trash'));
      remove.addEventListener('click', (e) => {
        e.stopPropagation();
        handlers.onRemoveCollection(collection);
      });
      li.append(remove);
    }
    li.dataset.collection = collection;
    li.addEventListener('click', (e) => {
      handlers.onToggleCollapse(collection);
      if (!renamable || e.detail !== 2) return;
      const header = [...listEl.querySelectorAll('li.collection-header')]
        .find((h) => h.dataset.collection === collection);
      if (header) startRenameInput(header, collection, (name) => handlers.onRenameCollection(collection, name));
    });
    return li;
  }

  function render() {
    listEl.textContent = '';
    rendered = [];
    emptyEl.hidden = papers.length > 0 || collections.length > 0;
    // While searching: only matching papers, groups with no match are skipped,
    // and fold state is ignored so a match can never hide inside a folded group.
    const filtering = query.trim().length > 0;
    const shown = filtering ? papers.filter(matches) : papers;
    const isOpen = (key) => filtering || !collapsed.has(key);
    // Virtual Starred group on top: starred papers from every folder,
    // shown only while something is starred. Items are the same papers, so
    // selection/star/delete behave identically in either place.
    const starred = shown.filter((p) => p.starred);
    const loose = shown.filter((p) => p.folders.length === 0);
    const grouped = collections.length > 0 || starred.length > 0;
    // The open paper's filled row: in the first of its groups that is open,
    // the one under Starred only when no other is.
    const open = shown.find((p) => p.relPath === selectedRelPath);
    const ownGroups = !open ? [] : open.folders.length === 0 ? [''] : collections.filter((c) => open.folders.includes(c));
    const filledGroup = ownGroups.find((g) => !grouped || isOpen(g)) ?? STARRED;
    const addRows = (group, rows) => {
      for (const paper of rows) listEl.appendChild(paperItem(paper, group, group === filledGroup));
    };
    if (starred.length > 0) {
      const header = groupHeader('Starred', STARRED, starred.length);
      header.classList.add('starred-header');
      listEl.appendChild(header);
      if (isOpen(STARRED)) addRows(STARRED, starred);
    }
    if (!grouped) addRows('', loose);
    else if (!filtering || loose.length > 0) {
      listEl.appendChild(groupHeader('Papers', '', loose.length));
      if (isOpen('')) addRows('', loose);
    }
    for (const collection of collections) {
      const inGroup = shown.filter((p) => p.folders.includes(collection));
      if (filtering && inGroup.length === 0) continue;
      listEl.appendChild(groupHeader(collection, collection, inGroup.length));
      if (isOpen(collection)) addRows(collection, inGroup);
    }
    if (filtering && shown.length === 0) {
      const li = document.createElement('li');
      li.className = 'no-results';
      li.textContent = 'No papers match';
      listEl.appendChild(li);
    }
  }

  function focusSearch() {
    searchEl.focus();
    searchEl.select();
  }

  function setCollapsed(list) {
    collapsed = new Set(list || []);
    render();
  }

  // Fold keys of the group headers currently shown (mirrors render()'s logic).
  function groupKeys() {
    const keys = [];
    const anyStarred = papers.some((p) => p.starred);
    if (anyStarred) keys.push(STARRED);
    if (collections.length > 0 || anyStarred) keys.push('');
    keys.push(...collections);
    return keys;
  }

  function setData(next) {
    papers = next.papers;
    collections = next.collections;
    render();
    if (next.foldersError) flashFooter(next.foldersError);
  }

  function setSelected(relPath) {
    selectedRelPath = relPath;
    render();
  }

  const folderName = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;

  function setLibraryPath(libraryPath) {
    footerEl.textContent = folderName(libraryPath);
    footerEl.dataset.name = folderName(libraryPath);
    footerEl.title = libraryPath;
    dirHintEl.textContent = `${libraryPath}/papers`;
  }

  // Transient status/error line at the bottom of the sidebar.
  function flashFooter(message) {
    footerEl.textContent = message;
    footerEl.classList.add('flash');
    clearTimeout(footerTimer);
    footerTimer = setTimeout(() => {
      footerEl.textContent = footerEl.dataset.name || '';
      footerEl.classList.remove('flash');
    }, 4000);
  }

  function startNewCollection() {
    newBtn.disabled = true;
    newInput.hidden = false;
    newInput.value = '';
    newInput.focus();
  }

  function endNewCollection(commit) {
    const name = newInput.value.trim();
    newInput.hidden = true;
    newBtn.disabled = false;
    if (commit && name) handlers.onCreateCollection(name);
  }

  function init(h) {
    handlers = h;
    document.getElementById('change-library').addEventListener('click', h.onChangeLibrary);
    newBtn.addEventListener('click', startNewCollection);
    newInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') endNewCollection(true);
      else if (e.key === 'Escape') endNewCollection(false);
    });
    newInput.addEventListener('blur', () => endNewCollection(false));
    searchEl.addEventListener('input', () => {
      query = searchEl.value;
      render();
    });
    searchEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (rendered.length > 0) handlers.onSelect(rendered[0]);
      } else if (e.key === 'Escape') {
        // A first Escape clears the search; on an empty one it goes on to
        // close the drawer.
        if (searchEl.value) {
          e.stopPropagation();
          searchEl.value = '';
          query = '';
          render();
        } else {
          searchEl.blur();
        }
      }
    });
  }

  const count = () => papers.length;
  const find = (relPath) => papers.find((p) => p.relPath === relPath);

  return {
    init, setData, setSelected, setLibraryPath, setCollapsed, groupKeys, focusSearch, refresh: () => render(), flashFooter, count, find,
  };
})();
