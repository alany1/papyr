// The one light/dark switch. The choice lives in the main process and is
// shared by every window; a press here asks main to save it, and main tells
// every window (this one included) to repaint. The PDF pages, the terminal
// and the panels all follow from Theme.onChange listeners.
const Theme = (() => {
  const button = document.getElementById('theme-toggle');
  const listeners = [];
  let current = 'light';

  function render() {
    const dark = current === 'dark';
    const next = dark ? 'light' : 'dark';
    button.replaceChildren(Icons.el(dark ? 'sun' : 'moon'));
    const label = document.createElement('span');
    label.textContent = dark ? 'Light mode' : 'Dark mode';
    button.append(label);
    button.title = `Switch the paper and every panel to ${next} mode`;
  }

  function apply(theme) {
    if (theme !== 'light' && theme !== 'dark') return;
    const changed = theme !== current;
    current = theme;
    document.documentElement.classList.toggle('theme-dark', theme === 'dark');
    render();
    if (changed) for (const fn of listeners) fn(theme);
  }

  function init(theme) {
    apply(theme === 'dark' ? 'dark' : 'light');
    button.addEventListener('click', () => {
      const next = current === 'dark' ? 'light' : 'dark';
      apply(next); // repaint at once; the broadcast that follows is a no-op here
      window.papyr.setTheme(next).catch(console.error);
    });
    window.papyr.onThemeChanged(apply);
  }

  function onChange(fn) {
    listeners.push(fn);
  }

  return { init, onChange, get: () => current };
})();
