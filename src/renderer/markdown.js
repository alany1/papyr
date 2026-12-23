// The one markdown renderer for notes and chat replies: markdown-it with
// texmath and KaTeX. Notes take $…$ and $$…$$; replies also take \(…\) and
// \[…\], which Codex writes, while a note's escaped brackets stay text.
// Raw HTML in the source is not passed through, so an agent's reply or a
// note can never inject markup.
const Markdown = (() => {
  const make = (delimiters) => markdownit({ html: false, linkify: true, breaks: true }).use(texmath, {
    engine: katex,
    delimiters,
    katexOptions: { throwOnError: false },
  });
  const note = make('dollars');
  const reply = make(['dollars', 'brackets']);
  // Agents name files bare, and summary.md reads as a web address (.md is a
  // country domain), so replies do not guess links from bare domain names.
  reply.linkify.set({ fuzzyLink: false });
  return {
    render: (text) => note.render(String(text || '')),
    renderReply: (text) => reply.render(String(text || '')),
  };
})();
