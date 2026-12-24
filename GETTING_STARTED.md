# Getting started with Papyr

Papyr is a reading workspace with three panes: the **paper** (PDF), its
**note** (markdown, autosaved), and an **assistant** (a real Claude Code or
Codex session that can see every paper and note in your library). The assistant
opens as a chat; **Terminal** in its header shows the same conversation in the
agent's own terminal interface, and **Chat** brings it back. The terminal stays
open while you look at the chat; the first message you send there closes it and
goes on with its conversation.

## 1. Install the app

Open the `.dmg` and drag **Papyr** into `Applications`.

Because the app is unsigned, macOS will claim the downloaded copy is
**"damaged and can't be opened"** — it isn't; that's Gatekeeper's wording for
"not signed by a paid Apple developer account". Fix it once in Terminal:

```sh
xattr -d com.apple.quarantine /Applications/Papyr.app
```

After that it opens normally, forever.

## 2. Install the assistant CLI

The assistant pane runs a command-line agent that you install separately —
this is the only prerequisite.

**Claude Code** (default):

```sh
curl -fsSL https://claude.ai/install.sh | bash
```

or `brew install --cask claude-code`. You'll need an Anthropic account with
Claude access.

**Codex** (optional alternative): install the `codex` CLI from OpenAI and use
the switch button in the assistant pane's header to select it.

Until a CLI is installed, the assistant pane tells you exactly that; after
installing, press **+** (New chat) in its header to retry.

## 3. First launch

- If you've never used the CLI before, the chat says it is not signed in and
  offers **Open terminal**: the CLI's **login flow appears right in the
  assistant pane** (it opens a browser to authenticate). One-time; then press
  **Chat** to come back.
- The first time Claude Code starts in a folder, the chat shows the folder's
  full path and asks whether you **trust this folder**, because Claude Code
  runs that folder's own startup hooks and MCP servers before it asks you
  anything. Trust a folder you made yourself, such as your library, or one
  whose `.claude` settings you have read; otherwise use the terminal, which
  asks in Claude Code's own words. Papyr remembers each folder you trust, so
  it asks once per folder, also after a relaunch; a workspace folder is asked
  about on its own.
- Papyr creates its library at `~/Papyr` automatically (`papers/` and
  `notes/`). You can move it later with the folder button at the bottom of the
  Library.

## 4. Daily use

- **Add papers** by dragging in a PDF file, a direct PDF link, or an arXiv
  link — arXiv papers are named by their actual title. You can also drop PDFs
  straight into `~/Papyr/papers/` in Finder. If a paper is already in your
  library (same file, or same name), Papyr asks whether to open the existing
  one or add this as a separate paper.
- The **Library** button at the top left (or **⇧⇥**, Shift+Tab) shows the paper list;
  click a paper to read it — its note opens beside it and autosaves as you type. The
  search box at the top of the list filters papers as you type (**⇧⌘F** jumps to it;
  Enter opens the top match). Hover a paper and click the **trash** button to delete
  it (paper + note go to the Trash, so it's recoverable), or click the **star** to star
  it — e.g. to mark papers you still want to read. Starred papers gather in a
  **Starred** group at the top of the list (you can also drag a paper onto that
  header to star it). **⌘E** flips the note between editing
  and rendered reading view (markdown + LaTeX). **⌘F** opens Find in the top bar
  for the open paper (Enter / Shift+Enter jump between matches, Esc closes).
  Hover a citation like [5] to see the reference it points to (⌘-click to jump there).
- **Ask the assistant** about what you're reading: it always knows which paper
  is open, so "summarize this paper" or "draft this paper's note" just works.
  Select a passage in the PDF or note and press **Quote** in the top bar (or the
  Quote button over the selection, or **⌘⌥K**) to put it in the assistant input
  without sending; in the chat it shows as a chip with its page, which you can
  click to jump back to it. **Shift+Enter** makes a newline; **Enter** sends;
  **Esc** stops a reply. When the agent asks to run a command or edit a file,
  the chat shows the request with the agent's own choices. Type **/** for the
  agent's commands; ones that need its own interface open the terminal.
  **/resume** lists this folder's earlier conversations to go on with.
- The **keyboard button at the right of the top bar** lists all shortcuts and lets you rebind
  them (click a shortcut, press the new keys). Handy one: **⇧⌘T** folds or
  expands every group in the paper list at once.
- Drag pane headers (or the paper's corner grip) to rearrange the layout; **–**
  hides a pane (a "Show …" button in the top bar brings it back). **View →
  Three-Column Layout** puts the panes side by side. **Tab** shows or hides the
  assistant; the note pane has a toggle too, unbound until you give it a key in
  the shortcuts panel. **Dark mode** in the top bar switches the paper and every
  panel together.

## If something looks stuck

- *"Claude Code is not installed, or Papyr cannot find it on your PATH"* in the
  chat → do step 2, then press **+** (New chat). In the terminal the same
  thing reads *"papyr: claude CLI not found on PATH."*; press any key there to
  retry.
- *"Stopped"* or *"Exited"* in the assistant pane's header → press **Restart**
  there to start the session again (in the terminal, any key does it too).
- The assistant name in the assistant pane's header switches to the other CLI;
  it asks first, because switching restarts the session and discards the
  current conversation.
