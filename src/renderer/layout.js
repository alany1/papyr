// Dockable pane layout: columns of vertically stacked panes. Panes are dragged
// by their headers; dropping on a pane's left/right edge makes a new column,
// dropping on its top/bottom half splits that column vertically.
//
// Panes are absolutely positioned and NEVER reparented — reparenting an
// <iframe> forces Chromium to reload it, which made rearranging/minimizing
// reload the PDF. Structure changes only rebuild the cheap divider elements.
//
// Two arrangements exist at once: the saved one (`state`, persisted per
// window) and the one drawn (`view`). A minimized pane stays in `state` at its
// place and size and is only left out of `view`, so restoring it puts it back
// exactly. A temporary view — a note expanded alone, or a window narrower than
// COMPACT_PX that stacks the right panes — is drawn from copies, so nothing
// done to it reaches the saved arrangement.
const Layout = (() => {
  // Which panes this window has: the library shows paper + note + terminal,
  // a workspace window shows document + terminal (no PDF). Set by init().
  let PANE_IDS = ['pdf', 'note', 'term'];
  let LABELS = { pdf: 'paper', note: 'note', term: 'terminal' };
  const GAP = 1; // the divider is the 1 px separator line itself
  const MIN_COL_PX = 150;
  const MIN_PANE_PX = 110;
  const KEY_STEP_PX = 24; // one arrow-key press on a focused divider
  const COMPACT_PX = 1180;

  const PRESETS = {
    stack: () => ({
      columns: [
        { size: 61, panes: [{ id: 'pdf', size: 1 }] },
        { size: 39, panes: [{ id: 'note', size: 59 }, { id: 'term', size: 41 }] },
      ],
      minimized: [],
    }),
    columns: () => ({
      columns: [
        { size: 46, panes: [{ id: 'pdf', size: 1 }] },
        { size: 27, panes: [{ id: 'note', size: 1 }] },
        { size: 27, panes: [{ id: 'term', size: 1 }] },
      ],
      minimized: [],
    }),
    workspace: () => ({
      columns: [
        { size: 60, panes: [{ id: 'note', size: 1 }] },
        { size: 40, panes: [{ id: 'term', size: 1 }] },
      ],
      minimized: [],
    }),
  };

  const columnsEl = document.getElementById('columns');
  const sidebarEl = document.getElementById('sidebar');
  const sidebarDivider = document.getElementById('sidebar-divider');
  const overlay = document.getElementById('drag-overlay');
  const ghost = document.getElementById('pane-ghost');
  const indicator = document.getElementById('drop-indicator');
  const dockEl = document.getElementById('minimized-dock');
  const root = document.documentElement;

  let paneEls = Object.fromEntries(PANE_IDS.map((id) => [id, document.getElementById(`${id}-pane`)]));

  const defaultLayout = () => (PANE_IDS.includes('pdf') ? PRESETS.stack() : PRESETS.workspace());

  let state = defaultLayout();
  let view = state;
  let temporary = false;
  let isolated = null;
  let suppressed = []; // left out of the drawn layout for now, never saved
  let compact = false;
  const modeListeners = [];
  let vDividers = []; // index i sits between column i and i+1
  let hDividers = new Map(); // "ci:pi" -> divider between pane pi and pi+1 of column ci

  const clone = (s) => JSON.parse(JSON.stringify(s));

  function validate(s) {
    if (!s || !Array.isArray(s.columns) || s.columns.length === 0) return null;
    const seen = new Set();
    for (const col of s.columns) {
      if (typeof col.size !== 'number' || col.size <= 0) return null;
      if (!Array.isArray(col.panes) || col.panes.length === 0) return null;
      for (const p of col.panes) {
        if (!PANE_IDS.includes(p.id) || seen.has(p.id)) return null;
        if (typeof p.size !== 'number' || p.size <= 0) return null;
        seen.add(p.id);
      }
    }
    const minimized = [...new Set(Array.isArray(s.minimized) ? s.minimized : [])];
    if (minimized.some((id) => !PANE_IDS.includes(id))) return null;
    // Layouts saved before minimized panes kept their place list them outside
    // the columns: give each its own column at the end.
    for (const id of minimized) {
      if (!seen.has(id)) {
        s.columns.push({ size: 4, panes: [{ id, size: 1 }] });
        seen.add(id);
      }
    }
    if (minimized.length >= PANE_IDS.length) minimized.pop(); // one pane always shows
    delete s.slots;
    return seen.size === PANE_IDS.length ? { columns: s.columns, minimized } : null;
  }

  // flex-style grow units; keep sums stable so proportions can't collapse
  function normalize(s) {
    const colSum = s.columns.reduce((a, c) => a + c.size, 0);
    for (const col of s.columns) {
      col.size = (col.size / colSum) * 12;
      const paneSum = col.panes.reduce((a, p) => a + p.size, 0);
      for (const p of col.panes) p.size = (p.size / paneSum) * col.panes.length;
    }
  }

  function persist() {
    window.papyr.setUi({ layout: clone(state) });
  }

  // ---- Saved vs drawn arrangement ----

  // The saved arrangement without its minimized panes. Panes are the saved
  // objects themselves and each column keeps its saved one as `src`, so a
  // divider dragged here resizes the saved arrangement.
  function shownOf(s) {
    const hidden = new Set([...s.minimized, ...suppressed]);
    const columns = [];
    for (const col of s.columns) {
      const panes = col.panes.filter((p) => !hidden.has(p.id));
      if (panes.length) columns.push({ size: col.size, panes, src: col });
    }
    return { columns, minimized: s.minimized };
  }

  // A narrow window stacks the panes beside the paper into one column, in
  // their saved order, at the stacked preset's proportions.
  function stackedOf(s) {
    const ids = s.columns.flatMap((c) => c.panes.map((p) => p.id));
    const lead = ids.includes('pdf') ? 'pdf' : ids[0];
    const rest = ids.filter((id) => id !== lead);
    const share = { note: 59, term: 41 };
    return {
      columns: [
        { size: 61, panes: [{ id: lead, size: 1 }] },
        { size: 39, panes: rest.map((id) => ({ id, size: share[id] || 50 })) },
      ],
      minimized: s.minimized,
    };
  }

  function derive() {
    const shown = shownOf(state);
    if (isolated && (state.minimized.includes(isolated) || suppressed.includes(isolated))) isolated = null;
    if (isolated) {
      view = { columns: [{ size: 12, panes: [{ id: isolated, size: 1 }] }], minimized: state.minimized };
      temporary = true;
    } else if (compact && PANE_IDS.includes('pdf') && shown.columns.length > 2) {
      view = stackedOf(shown);
      normalize(view);
      temporary = true;
    } else {
      view = shown;
      temporary = false;
    }
  }

  // ---- Geometry ----

  function layoutRects() {
    const W = columnsEl.clientWidth;
    const H = columnsEl.clientHeight;
    if (W <= 0 || H <= 0) return;
    const cols = view.columns;
    const colUnits = cols.reduce((a, c) => a + c.size, 0);
    const usableW = W - GAP * (cols.length - 1);
    let x = 0;
    cols.forEach((col, ci) => {
      const w = (usableW * col.size) / colUnits;
      const paneUnits = col.panes.reduce((a, p) => a + p.size, 0);
      const usableH = H - GAP * (col.panes.length - 1);
      let y = 0;
      col.panes.forEach((pane, pi) => {
        const h = (usableH * pane.size) / paneUnits;
        Object.assign(paneEls[pane.id].style, {
          left: `${x}px`,
          top: `${y}px`,
          width: `${w}px`,
          height: `${h}px`,
        });
        if (pi < col.panes.length - 1) {
          Object.assign(hDividers.get(`${ci}:${pi}`).style, {
            left: `${x}px`,
            top: `${y + h}px`,
            width: `${w}px`,
            height: `${GAP}px`,
          });
        }
        y += h + GAP;
      });
      if (ci < cols.length - 1) {
        Object.assign(vDividers[ci].style, {
          left: `${x + w}px`,
          top: '0px',
          width: `${GAP}px`,
          height: `${H}px`,
        });
      }
      x += w + GAP;
    });
  }

  function render() {
    derive();
    for (const d of vDividers) d.remove();
    for (const d of hDividers.values()) d.remove();
    vDividers = [];
    hDividers = new Map();
    view.columns.forEach((col, ci) => {
      if (ci < view.columns.length - 1) {
        const d = makeVDivider(ci);
        vDividers.push(d);
        columnsEl.appendChild(d);
      }
      col.panes.forEach((_p, pi) => {
        if (pi < col.panes.length - 1) {
          const d = makeHDivider(ci, pi);
          hDividers.set(`${ci}:${pi}`, d);
          columnsEl.appendChild(d);
        }
      });
    });
    for (const id of PANE_IDS) {
      paneEls[id].classList.toggle('minimized', state.minimized.includes(id));
      paneEls[id].classList.toggle('isolated-out', !!isolated && id !== isolated);
      paneEls[id].classList.toggle('isolated', id === isolated);
      paneEls[id].classList.toggle('suppressed', suppressed.includes(id));
    }
    renderDock();
    layoutRects();
    for (const fn of modeListeners) fn();
  }

  function dockButton(label, title, onClick) {
    const chip = document.createElement('button');
    chip.className = 'text-btn dock-chip';
    chip.textContent = label;
    chip.title = title;
    chip.addEventListener('click', onClick);
    return chip;
  }

  function renderDock() {
    dockEl.textContent = '';
    if (isolated) {
      dockEl.appendChild(dockButton('Restore panes', 'Show the other panes again', () => setIsolated(null)));
      return;
    }
    for (const id of state.minimized) {
      dockEl.appendChild(dockButton(`Show ${LABELS[id]}`, `Show the ${LABELS[id]} again`, () => restore(id)));
    }
  }

  // ---- Resize dividers ----

  // A divider is dragged with the pointer, or focused and moved with the arrow
  // keys. `begin` reads the sizes at the start; `apply` takes the offset in px.
  function trackDrag(divider, begin, apply, axis) {
    divider.tabIndex = 0;
    divider.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      begin();
      divider.classList.add('dragging');
      overlay.hidden = false;
      const startX = e.clientX;
      const startY = e.clientY;
      const move = (ev) => apply(axis === 'x' ? ev.clientX - startX : ev.clientY - startY);
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        divider.classList.remove('dragging');
        overlay.hidden = true;
        persist();
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    divider.addEventListener('keydown', (e) => {
      const keys = axis === 'x' ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };
      if (!(e.key in keys)) return;
      e.preventDefault();
      e.stopPropagation();
      begin();
      apply(keys[e.key] * KEY_STEP_PX);
      persist();
    });
  }

  // Splits `total` among `weights` in proportion, but never below `min`: a
  // column that would fall under it is held at it and the rest share what is
  // left. Callers make sure total >= min * weights.length.
  function shareOut(total, weights, min) {
    const out = weights.map(() => 0);
    let free = weights.map((_, i) => i);
    let rem = total;
    for (;;) {
      const sum = free.reduce((a, i) => a + weights[i], 0);
      const low = free.filter((i) => (weights[i] / sum) * rem < min);
      if (low.length === 0) break;
      for (const i of low) out[i] = min;
      rem -= min * low.length;
      free = free.filter((i) => !low.includes(i));
    }
    const sum = free.reduce((a, i) => a + weights[i], 0);
    for (const i of free) out[i] = (weights[i] / sum) * rem;
    return out;
  }

  // Moving a column's right edge resizes that column. When it is the paper's
  // edge, the columns to its right split what remains evenly; otherwise they
  // share the difference in proportion to their sizes. A custom split comes
  // from the divider between those columns, and a saved one is kept on launch.
  function makeVDivider(leftIndex) {
    const div = document.createElement('div');
    div.className = 'vdivider';
    div.setAttribute('role', 'separator');
    div.setAttribute('aria-orientation', 'vertical');
    div.setAttribute('aria-label', 'Resize columns');
    let d = null;
    const begin = () => {
      const cols = view.columns;
      const colUnits = cols.reduce((a, c) => a + c.size, 0);
      const usableW = columnsEl.clientWidth - GAP * (cols.length - 1);
      const unitsPerPx = colUnits / usableW;
      const right = cols.slice(leftIndex + 1);
      const minUnits = MIN_COL_PX * unitsPerPx;
      const total = cols[leftIndex].size + right.reduce((a, c) => a + c.size, 0);
      // Too narrow for every column to keep its minimum: leave the split alone
      // rather than save a size at or below zero.
      if (total < minUnits * (right.length + 1)) { d = null; return; }
      d = {
        left: cols[leftIndex],
        right,
        weights: cols[leftIndex].panes.some((p) => p.id === 'pdf') ? right.map(() => 1) : right.map((c) => c.size),
        origLeft: cols[leftIndex].size,
        unitsPerPx,
        total,
        minUnits,
      };
    };
    const setSize = (col, size) => {
      col.size = size;
      if (col.src) col.src.size = size;
    };
    trackDrag(div, begin, (dx) => {
      if (!d) return;
      const leftMax = d.total - d.minUnits * d.right.length;
      const leftSize = Math.min(leftMax, Math.max(d.minUnits, d.origLeft + dx * d.unitsPerPx));
      setSize(d.left, leftSize);
      shareOut(d.total - leftSize, d.weights, d.minUnits).forEach((size, i) => setSize(d.right[i], size));
      layoutRects();
    }, 'x');
    return div;
  }

  function makeHDivider(colIndex, topIndex) {
    const div = document.createElement('div');
    div.className = 'hdivider';
    div.setAttribute('role', 'separator');
    div.setAttribute('aria-orientation', 'horizontal');
    div.setAttribute('aria-label', 'Resize panes');
    let d = null;
    const begin = () => {
      const col = view.columns[colIndex];
      const paneUnits = col.panes.reduce((a, p) => a + p.size, 0);
      const usableH = columnsEl.clientHeight - GAP * (col.panes.length - 1);
      d = {
        top: col.panes[topIndex],
        bottom: col.panes[topIndex + 1],
        origTop: col.panes[topIndex].size,
        unitsPerPx: paneUnits / usableH,
        total: col.panes[topIndex].size + col.panes[topIndex + 1].size,
        minUnits: MIN_PANE_PX * (paneUnits / usableH),
      };
      if (d.total < d.minUnits * 2) d = null;
    };
    trackDrag(div, begin, (dy) => {
      if (!d) return;
      const topSize = Math.min(d.total - d.minUnits, Math.max(d.minUnits, d.origTop + dy * d.unitsPerPx));
      d.top.size = topSize;
      d.bottom.size = d.total - topSize;
      layoutRects();
    }, 'y');
    return div;
  }

  // ---- Sidebar width ----

  function initSidebar(savedWidth) {
    if (typeof savedWidth === 'number') root.style.setProperty('--w-sidebar', `${savedWidth}px`);
    let start = 0;
    trackDrag(sidebarDivider, () => {
      start = sidebarEl.getBoundingClientRect().width;
    }, (dx) => {
      const w = Math.min(500, Math.max(180, start + dx));
      root.style.setProperty('--w-sidebar', `${w}px`);
      window.papyr.setUi({ sidebarWidth: w });
    }, 'x');
  }

  // ---- Pane rearranging ----

  function hitTest(x, y) {
    for (const id of PANE_IDS) {
      const r = paneEls[id].getBoundingClientRect();
      if (r.width === 0 || x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const relX = (x - r.left) / r.width;
      if (relX < 0.22) return { target: id, zone: 'left', rect: r };
      if (relX > 0.78) return { target: id, zone: 'right', rect: r };
      return { target: id, zone: (y - r.top) / r.height < 0.5 ? 'top' : 'bottom', rect: r };
    }
    return null;
  }

  function showIndicator(hit) {
    if (!hit) {
      indicator.hidden = true;
      return;
    }
    const { rect, zone } = hit;
    const half = { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
    if (zone === 'left') half.w /= 2;
    if (zone === 'right') { half.w /= 2; half.x += half.w; }
    if (zone === 'top') half.h /= 2;
    if (zone === 'bottom') { half.h /= 2; half.y += half.h; }
    Object.assign(indicator.style, {
      left: `${half.x}px`, top: `${half.y}px`, width: `${half.w}px`, height: `${half.h}px`,
    });
    indicator.hidden = false;
  }

  function removePane(s, id) {
    let removed = null;
    for (const col of s.columns) {
      const i = col.panes.findIndex((p) => p.id === id);
      if (i >= 0) removed = col.panes.splice(i, 1)[0];
    }
    s.columns = s.columns.filter((c) => c.panes.length > 0);
    return removed;
  }

  function applyMove(id, target, zone) {
    const next = clone(state);
    const dragged = removePane(next, id);
    const tci = next.columns.findIndex((c) => c.panes.some((p) => p.id === target));
    if (!dragged || tci < 0) return; // dropped onto itself
    const tcol = next.columns[tci];
    if (zone === 'left' || zone === 'right') {
      const newCol = { size: tcol.size / 2, panes: [{ id, size: 1 }] };
      tcol.size /= 2;
      next.columns.splice(zone === 'left' ? tci : tci + 1, 0, newCol);
    } else {
      const tpi = tcol.panes.findIndex((p) => p.id === target);
      const tp = tcol.panes[tpi];
      const newPane = { id, size: tp.size / 2 };
      tp.size /= 2;
      tcol.panes.splice(zone === 'top' ? tpi : tpi + 1, 0, newPane);
    }
    normalize(next);
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    render();
    persist();
  }

  // ---- Minimize / restore ----

  function minimize(id) {
    if (state.minimized.includes(id)) return;
    const shown = PANE_IDS.filter((p) => !state.minimized.includes(p) && !suppressed.includes(p));
    if (shown.length <= 1) return; // never minimize the last pane
    if (isolated === id) isolated = null;
    state = { ...state, minimized: [...state.minimized, id] };
    render();
    persist();
  }

  // The pane is still in the saved arrangement, so it returns to its column,
  // its position in it and its size there.
  function restore(id) {
    if (!state.minimized.includes(id)) return;
    state = { ...state, minimized: state.minimized.filter((m) => m !== id) };
    render();
    persist();
  }

  // A pane moves by its header; the paper, which has none, by its grip.
  function initHeaderDrag(id) {
    const handle = paneEls[id].querySelector('.pane-header, .pane-grip');
    if (!handle) return;
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      if (temporary) return; // rearranging edits the saved layout, so not from a temporary one
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;
      let hit = null;
      const move = (ev) => {
        if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 6) {
          dragging = true;
          overlay.hidden = false;
          ghost.textContent = LABELS[id][0].toUpperCase() + LABELS[id].slice(1);
          ghost.hidden = false;
          document.body.classList.add('pane-dragging');
        }
        if (!dragging) return;
        ghost.style.left = `${ev.clientX + 14}px`;
        ghost.style.top = `${ev.clientY + 10}px`;
        hit = hitTest(ev.clientX, ev.clientY);
        if (hit && hit.target === id && (hit.zone === 'top' || hit.zone === 'bottom')) hit = null;
        showIndicator(hit);
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        overlay.hidden = true;
        ghost.hidden = true;
        indicator.hidden = true;
        document.body.classList.remove('pane-dragging');
        if (dragging && hit) applyMove(id, hit.target, hit.zone);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  function init(ui, paneIds, labels) {
    if (Array.isArray(paneIds) && paneIds.length > 0) PANE_IDS = paneIds;
    if (labels) LABELS = { ...LABELS, ...labels };
    paneEls = Object.fromEntries(PANE_IDS.map((id) => [id, document.getElementById(`${id}-pane`)]));
    for (const el of document.querySelectorAll('#columns .pane')) {
      if (!PANE_IDS.includes(el.dataset.pane)) el.classList.add('absent');
    }
    state = validate(ui.layout) || defaultLayout();
    normalize(state);
    compact = window.innerWidth < COMPACT_PX;
    initSidebar(ui.sidebarWidth);
    render();
    new ResizeObserver(() => {
      const nowCompact = window.innerWidth < COMPACT_PX;
      if (nowCompact !== compact) {
        compact = nowCompact;
        render();
      } else {
        layoutRects();
      }
    }).observe(columnsEl);
    window.addEventListener('resize', () => {
      const nowCompact = window.innerWidth < COMPACT_PX;
      if (nowCompact !== compact) {
        compact = nowCompact;
        render();
      }
    });
    PANE_IDS.forEach(initHeaderDrag);
    document.querySelectorAll('.pane-min').forEach((btn) => {
      if (PANE_IDS.includes(btn.dataset.pane)) btn.addEventListener('click', () => minimize(btn.dataset.pane));
    });
  }

  const isMinimized = (id) => state.minimized.includes(id);
  function toggle(id) {
    if (!PANE_IDS.includes(id)) return;
    if (isMinimized(id)) restore(id);
    else minimize(id);
  }

  // Make sure a pane is on screen: restore it, and end an expansion hiding it.
  function reveal(id) {
    if (!PANE_IDS.includes(id)) return;
    if (isolated && isolated !== id) setIsolated(null);
    if (isMinimized(id)) restore(id);
  }

  // Show one pane alone for now (the note's Expand); null brings the rest back.
  function setIsolated(id) {
    const next = id && PANE_IDS.includes(id) && !isMinimized(id) ? id : null;
    if (next === isolated) return;
    isolated = next;
    render();
  }

  // Leave panes out of the drawn layout while the window has nothing for them
  // (the note of an empty library). The saved layout and the dock are untouched.
  function setSuppressed(ids) {
    const next = ids.filter((id) => PANE_IDS.includes(id));
    const shown = PANE_IDS.filter((id) => !state.minimized.includes(id) && !next.includes(id));
    if (shown.length === 0) next.length = 0;
    if (next.join() === suppressed.join()) return;
    suppressed = next;
    render();
  }

  // View menu presets replace the saved arrangement (all panes shown). They
  // arrange the paper, so a window without one ignores them.
  function applyPreset(name) {
    if (!PANE_IDS.includes('pdf') || !PRESETS[name]) return;
    state = PRESETS[name]();
    normalize(state);
    isolated = null;
    render();
    persist();
  }

  return {
    init,
    toggle,
    reveal,
    isMinimized,
    setIsolated,
    setSuppressed,
    applyPreset,
    isolatedPane: () => isolated,
    isShown: (id) => !isMinimized(id) && !suppressed.includes(id) && (!isolated || isolated === id),
    isCompact: () => compact,
    isTemporary: () => temporary,
    columnCount: () => view.columns.length,
    savedLayout: () => clone(state),
    onModeChange: (fn) => modeListeners.push(fn),
  };
})();
