// Dockable pane layout: columns of vertically stacked panes. Panes are dragged
// by their headers; dropping on a pane's left/right edge makes a new column,
// dropping on its top/bottom half splits that column vertically.
//
// Panes are absolutely positioned and NEVER reparented — reparenting an
// <iframe> forces Chromium to reload it, which made rearranging/minimizing
// reload the PDF. Structure changes only rebuild the cheap divider elements.
//
// Two arrangements exist at once: the saved one (`state`, persisted per
// window) and the one drawn (`view`). They differ only temporarily — a note
// expanded alone, or a window narrower than COMPACT_PX that stacks the right
// panes — and a temporary view is never written over the saved one.
const Layout = (() => {
  // Which panes this window has: the library shows paper + note + terminal,
  // a workspace window shows document + terminal (no PDF). Set by init().
  let PANE_IDS = ['pdf', 'note', 'term'];
  let LABELS = { pdf: 'paper', note: 'note', term: 'terminal' };
  const GAP = 1; // the divider is the 1 px separator line itself
  const MIN_COL_PX = 150;
  const MIN_PANE_PX = 110;
  const COMPACT_PX = 1180;

  // Starting arrangements, from the approved design's submitted defaults:
  // stacked keeps 61% for the paper and splits the rest 59:41 note over
  // terminal; three columns start at 46:27:27; a workspace splits 60:40.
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
    const minimized = Array.isArray(s.minimized) ? s.minimized : [];
    for (const id of minimized) {
      if (!PANE_IDS.includes(id) || seen.has(id)) return null;
      seen.add(id);
    }
    s.minimized = minimized;
    // Where each minimized pane came from, so restoring puts it back there.
    const slots = s.slots && typeof s.slots === 'object' ? s.slots : {};
    s.slots = {};
    for (const id of minimized) {
      const h = slots[id];
      if (h && Number.isInteger(h.col) && Number.isInteger(h.index) && Array.isArray(h.mates)) s.slots[id] = h;
    }
    return seen.size === PANE_IDS.length ? s : null;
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
    if (temporary) return; // a narrow window or an expanded note is not a saved layout
    window.papyr.setUi({ layout: clone(state) });
  }

  // ---- Saved vs drawn arrangement ----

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
    const visibleIds = state.columns.flatMap((c) => c.panes.map((p) => p.id));
    if (isolated && !visibleIds.includes(isolated)) isolated = null;
    if (isolated) {
      view = { columns: [{ size: 12, panes: [{ id: isolated, size: 1 }] }], minimized: state.minimized };
      temporary = true;
    } else if (compact && PANE_IDS.includes('pdf') && state.columns.length > 2) {
      view = stackedOf(state);
      normalize(view);
      temporary = true;
    } else {
      view = state;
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

  function trackDrag(divider, onMove) {
    divider.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      divider.classList.add('dragging');
      overlay.hidden = false;
      const startX = e.clientX;
      const startY = e.clientY;
      const move = (ev) => onMove(ev.clientX - startX, ev.clientY - startY);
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
  }

  function makeVDivider(leftIndex) {
    const div = document.createElement('div');
    div.className = 'vdivider';
    div.setAttribute('role', 'separator');
    div.setAttribute('aria-orientation', 'vertical');
    div.addEventListener('pointerdown', () => {
      const cols = view.columns;
      const colUnits = cols.reduce((a, c) => a + c.size, 0);
      const usableW = columnsEl.clientWidth - GAP * (cols.length - 1);
      div._drag = {
        left: cols[leftIndex],
        right: cols[leftIndex + 1],
        origLeft: cols[leftIndex].size,
        unitsPerPx: colUnits / usableW,
        total: cols[leftIndex].size + cols[leftIndex + 1].size,
        minUnits: MIN_COL_PX * (colUnits / usableW),
      };
    }, { capture: true });
    trackDrag(div, (dx) => {
      const d = div._drag;
      const leftSize = Math.min(d.total - d.minUnits, Math.max(d.minUnits, d.origLeft + dx * d.unitsPerPx));
      d.left.size = leftSize;
      d.right.size = d.total - leftSize;
      layoutRects();
    });
    return div;
  }

  function makeHDivider(colIndex, topIndex) {
    const div = document.createElement('div');
    div.className = 'hdivider';
    div.setAttribute('role', 'separator');
    div.setAttribute('aria-orientation', 'horizontal');
    div.addEventListener('pointerdown', () => {
      const col = view.columns[colIndex];
      const paneUnits = col.panes.reduce((a, p) => a + p.size, 0);
      const usableH = columnsEl.clientHeight - GAP * (col.panes.length - 1);
      div._drag = {
        top: col.panes[topIndex],
        bottom: col.panes[topIndex + 1],
        origTop: col.panes[topIndex].size,
        unitsPerPx: paneUnits / usableH,
        total: col.panes[topIndex].size + col.panes[topIndex + 1].size,
        minUnits: MIN_PANE_PX * (paneUnits / usableH),
      };
    }, { capture: true });
    trackDrag(div, (_dx, dy) => {
      const d = div._drag;
      const topSize = Math.min(d.total - d.minUnits, Math.max(d.minUnits, d.origTop + dy * d.unitsPerPx));
      d.top.size = topSize;
      d.bottom.size = d.total - topSize;
      layoutRects();
    });
    return div;
  }

  // ---- Sidebar width ----

  function initSidebar(savedWidth) {
    if (typeof savedWidth === 'number') root.style.setProperty('--w-sidebar', `${savedWidth}px`);
    sidebarDivider.addEventListener('pointerdown', () => {
      sidebarDivider._start = sidebarEl.getBoundingClientRect().width;
    }, { capture: true });
    trackDrag(sidebarDivider, (dx) => {
      const w = Math.min(500, Math.max(180, sidebarDivider._start + dx));
      root.style.setProperty('--w-sidebar', `${w}px`);
      window.papyr.setUi({ sidebarWidth: w });
    });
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
    const visible = state.columns.reduce((a, c) => a + c.panes.length, 0);
    if (visible <= 1) return; // never minimize the last pane
    const next = clone(state);
    const ci = next.columns.findIndex((c) => c.panes.some((p) => p.id === id));
    if (ci < 0) return;
    const col = next.columns[ci];
    const pi = col.panes.findIndex((p) => p.id === id);
    next.slots[id] = {
      col: ci,
      index: pi,
      mates: col.panes.filter((p) => p.id !== id).map((p) => p.id),
      size: col.panes[pi].size,
      colSize: col.size,
    };
    removePane(next, id);
    next.minimized.push(id);
    normalize(next);
    if (isolated === id) isolated = null;
    state = next;
    render();
    persist();
  }

  // Back where it was: into the column it shared if a mate is still there,
  // otherwise as its own column at its old position.
  function restore(id) {
    if (!state.minimized.includes(id)) return;
    const next = clone(state);
    next.minimized = next.minimized.filter((m) => m !== id);
    const hint = next.slots[id];
    delete next.slots[id];
    const home = hint && hint.mates.length > 0
      ? next.columns.find((c) => c.panes.some((p) => hint.mates.includes(p.id)))
      : null;
    if (home) {
      home.panes.splice(Math.min(hint.index, home.panes.length), 0, { id, size: hint.size });
    } else {
      const at = hint ? Math.min(hint.col, next.columns.length) : next.columns.length;
      next.columns.splice(at, 0, { size: hint ? hint.colSize : 4, panes: [{ id, size: 1 }] });
    }
    normalize(next);
    state = next;
    render();
    persist();
  }

  function initHeaderDrag(id) {
    const header = paneEls[id].querySelector('.pane-header');
    if (!header) return; // the paper has no header; the top bar carries its title
    header.addEventListener('pointerdown', (e) => {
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
    if (!state.slots) state.slots = {};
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

  // View menu presets replace the saved arrangement (all panes shown).
  function applyPreset(name) {
    const make = PANE_IDS.includes('pdf') ? PRESETS[name] : PRESETS.workspace;
    if (!make) return;
    state = make();
    state.slots = {};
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
    applyPreset,
    isolatedPane: () => isolated,
    isCompact: () => compact,
    isTemporary: () => temporary,
    columnCount: () => view.columns.length,
    savedLayout: () => clone(state),
    onModeChange: (fn) => modeListeners.push(fn),
  };
})();
