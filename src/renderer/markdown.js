// The one markdown renderer for notes and chat replies: markdown-it with
// texmath and KaTeX for $…$ and $$…$$. Raw HTML in the source is not passed
// through, so an agent's reply or a note can never inject markup.
const Markdown = (() => {
  const md = markdownit({ html: false, linkify: true, breaks: true }).use(texmath, {
    engine: katex,
    delimiters: 'dollars',
    katexOptions: { throwOnError: false },
  });
  return { render: (text) => md.render(String(text || '')) };
})();
