// The one light/dark switch. The choice lives in the main process and is
// shared by every window; a press here asks main to save it, and only once it
// is saved does main tell every window (this one included) to repaint, so the
// windows never disagree. The PDF pages, the terminal and the panels all
// follow from Theme.onChange listeners.
const Theme = (() => {
  const button = document.getElementById('theme-toggle');
  const listeners = [];
  let current = 'light';

  function render() {
    button.classList.remove('failed');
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

  // The theme stays as it was; the button says so until the next press.
  function showFailure(error) {
    console.error('papyr: theme not saved:', error);
    const label = button.querySelector('span');
    if (label) label.textContent = 'Not saved';
    button.title = error || 'The theme could not be saved';
    button.classList.add('failed');
    window.__papyrThemeError = error || 'failed'; // diagnostics / tests
  }

  function init(theme) {
    apply(theme === 'dark' ? 'dark' : 'light');
    button.addEventListener('click', async () => {
      const next = current === 'dark' ? 'light' : 'dark';
      button.disabled = true;
      let result;
      try {
        result = await window.papyr.setTheme(next);
      } catch (err) {
        result = { ok: false, error: err.message };
      } finally {
        button.disabled = false;
      }
      if (result && result.ok) apply(result.theme);
      else showFailure(result && result.error);
    });
    window.papyr.onThemeChanged(apply);
  }

  function onChange(fn) {
    listeners.push(fn);
  }

  return { init, onChange, get: () => current };
})();
