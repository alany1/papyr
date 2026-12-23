// Outline icons drawn on a 24-unit grid with one stroke width, so every
// control shares the same weight. Markup asks for one with
// <i data-icon="name"></i>; scripts use Icons.svg(name) or Icons.el(name).
const Icons = (() => {
  const PATHS = {
    sidebar: 'M3 4h18v16H3z M9 4v16 M5.5 8h1 M5.5 11h1',
    chevLeft: 'm15 6-6 6 6 6',
    chevRight: 'm9 6 6 6-6 6',
    chevDown: 'm6 9 6 6 6-6',
    chevUp: 'm6 15 6-6 6 6',
    moon: 'M20 14A9 9 0 0 1 10 3 9 9 0 1 0 20 14z',
    sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.4 1.4 M17.6 17.6 19 19 M5 19l1.4-1.4 M17.6 6.4 19 5',
    quote: 'M4 15v-4q0-5 6-6 M4 11h6v7H4z M14 15v-4q0-5 6-6 M14 11h6v7h-6z',
    keyboard: 'M2 5h20v14H2z M5 9h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1 M5 12h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1m3.4 0h.1 M8 15h8',
    file: 'M5 3h9l5 5v13H5z M14 3v6h5 M9 13h6 M9 16h5',
    book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    pencil: 'm4 20 1-5L16 4q2-2 4 0t0 4L9 19z M14 6l4 4',
    read: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    expand: 'M9 4H4v5 M15 4h5v5 M4 15v5h5 M20 15v5h-5',
    collapse: 'M4 9h5V4 M20 9h-5V4 M4 15h5v5 M20 15h-5v5',
    terminal: 'M4 5l7 7-7 7 M13 19h7',
    minus: 'M5 12h14',
    plus: 'M5 12h14 M12 5v14',
    star: 'm12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
    trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v5 M14 11v5',
    folder: 'M3 6h6l2 2h10v11H3z',
    close: 'M6 6l12 12 M18 6 6 18',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-4-4',
    restart: 'M4 12a8 8 0 1 0 2.3-5.7 M4 4v4h4',
    calendar: 'M4 6h16v14H4z M4 10h16 M8 3v4 M16 3v4',
    import: 'M12 15V4 M7 10l5 5 5-5 M4 20h16',
    chat: 'M4 5h16v11H9l-5 4z',
    send: 'M12 19V5 M6 11l6-6 6 6',
    stop: 'M7 7h10v10H7z',
    grip: 'M9 6h.01 M15 6h.01 M9 12h.01 M15 12h.01 M9 18h.01 M15 18h.01',
  };

  function svg(name, cls = '') {
    const d = PATHS[name];
    if (!d) throw new Error(`No icon named ${name}`);
    return `<svg class="ic${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
  }

  function el(name, cls) {
    const t = document.createElement('template');
    t.innerHTML = svg(name, cls);
    return t.content.firstChild;
  }

  function hydrate(root = document) {
    for (const i of root.querySelectorAll('i[data-icon]')) i.replaceWith(el(i.dataset.icon, i.className));
  }

  hydrate();
  return { svg, el, hydrate };
})();
