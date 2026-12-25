# Papyr

A local, single-window research workspace with three panes: the paper, its note, and a
Claude Code assistant that can see every paper and note.

- **Paper pane** — the selected PDF, rendered by a bundled pdf.js viewer styled to match
  the app: no toolbar, seamless page gaps, themed scrollbars, pinch / Ctrl+scroll zoom,
  and page controls in the top bar.
- **Note pane** — the markdown note paired with that paper (`papers/foo.pdf` ↔ `notes/foo.md`).
  Notes are created on first selection and autosaved as you type. Reading mode renders
  markdown + LaTeX (KaTeX, `$…$` and `$$…$$`) Obsidian-style; toggle edit/reading with the
  Edit / Read button in its header, ⌘E, or double-click the rendered view to edit.
- **Assistant pane** — a real Claude Code (or Codex) session whose working directory is
  your library, so it can read and write across all papers and notes, and use its own web
  access. It shows as a **chat** by default: replies render as markdown with math, tool
  steps fold into one line per reply, and the agent's permission requests appear inline
  with its own choices. **Chat | Terminal** in the header hands the same conversation to
  the agent's own terminal program (`claude --resume <id>` / `codex resume <id>`) and
  back; that program stays open while you look at the chat.

The top bar carries the Library button, the open paper's folders and title, page
controls, **Dark mode / Light mode**, **Quote**, and the shortcuts button. The one theme
button switches the paper pages and every panel together, in both windows, and the choice
is remembered across papers and launches (a dark-pages setting from an earlier version
becomes the dark theme once).

## Two kinds of folder

Papyr opens two kinds of folder, each in its own window with its own assistant session:

- **Library** — your papers and their notes (`papers/`, `notes/`). The reader: paper, note, assistant.
- **Workspace** — any folder of markdown: proposals, a journal, ideas, meeting notes. The
  sidebar is the file tree (each project under `projects/` is its own group; dated folders
  list newest first), the note pane edits the selected file, and the assistant runs in that
  folder, so it loads the folder's own `CLAUDE.md`. `+ today` (⌘⇧J) opens today's
  `journal/<date>.md`; a project's `+` opens `projects/<slug>/journal/<date>.md` and links it
  from the day file. `.papyr/state.json` in the folder names the open file (`currentDoc`).

**File → Open Workspace** (⌘⇧O) opens the workspace window; **Choose Workspace Folder…**
picks or changes the folder. ⌘1 / ⌘2 switch between the library and workspace windows. Both
windows come back at the next launch if they were open. The two folders never touch: nothing
is written into the library by the workspace or the other way round.

## Setup

### As a normal Mac app (no npm after the first build)

Whoever builds needs Node ≥ 20 and Xcode Command Line Tools; after that Papyr is
a regular double-clickable app. The machine running it just needs the `claude`
(or `codex`) CLI on its PATH.

```sh
npm install     # also rebuilds node-pty for Electron via postinstall
npm run dist    # → dist/mac-arm64/Papyr.app and dist/Papyr-<version>-arm64.dmg
```

Drag `Papyr.app` into `/Applications` (or hand someone the `.dmg` along with
[GETTING_STARTED.md](GETTING_STARTED.md)) and launch it from Spotlight like any
other app. The app is unsigned, so a *downloaded* copy is quarantined and
macOS calls it "damaged"; the recipient clears that once with
`xattr -d com.apple.quarantine /Applications/Papyr.app` (a copy built on the
same machine launches without any of this).

### From source

```sh
npm install
npm start
```

## Usage

**Adding papers:** drag a PDF file (from Finder or a browser download), a direct PDF link,
or an **arXiv abs/pdf link** straight into the window — links are downloaded in the app,
arXiv papers are named by their actual title, and the imported paper opens immediately.
Drop onto a folder in the Library to add the paper to it; anywhere else imports it into no
folder.
If the paper is **already in the library** — a byte-identical PDF under any name, or the same
name with different contents (e.g. another version) — Papyr asks first: open the existing
one, add it anyway as a separate paper, or cancel.
You can also just drop PDFs into `~/Papyr/papers/` in Finder — they appear in the Library immediately (the Library button or
⇧⇥ shows and hides it; it starts hidden). With an empty library the paper pane offers
**Choose PDF…** to import the first one. Click a paper to read it; its note opens beside it.
The **search box** at the top of the sidebar filters the list as you type (matches paper
and folder names across every group; ⇧⌘F jumps to it, Enter opens the top match, Esc clears).
**Folders are tags**: a paper can be in several, and is listed and counted under each. Make one
with "+ Folder", then drag it from the Library onto the open paper, or onto any paper's row, to
add it; dragging a paper onto a folder adds it too, and it keeps its other folders. The open
paper's folders sit in a row on top of it, each with an × that takes the paper out. Click a
folder to fold/unfold it (fold state persists; ⇧⌘T folds or expands them all at once),
double-click it to rename it, and hover it for the trash button, which asks first and removes the
folder but none of its papers. A paper in no folder is listed under **Papers**.
Every PDF sits directly in `papers/`; the folders live only in `.papyr/folders.json`, which the
assistant can edit for you ("add this paper to RL"). A PDF found in a subfolder of `papers/` is
tagged with that name and moved up. That is also how a library from an earlier version, where
folders were subfolders, is brought over the first time it is opened;
`.papyr/folders-before.json` keeps where each PDF was. If `folders.json` cannot be read, Papyr
says so on the paper and leaves the file alone until it is fixed.
**Double-click a paper to rename it** — its note renames with it, so the pairing never
breaks (the assistant is told to rename in pairs too). **Hover a paper and click the trash button to
delete it** — the paper and its note move to the system Trash together (recoverable).
**Hover and click the star to star a paper** (e.g. mark it to-read) — starred papers keep
a filled star in the sidebar and gather in a virtual **Starred** group on top of the list (papers stay
in their folders; drag a paper onto the Starred header to star it). Stars live
in `.papyr/stars.json` inside the library, follow renames, and the assistant can
star/unstar for you ("star this paper"). Ask the assistant about the current paper or to
synthesize across notes (e.g. "read papers/X.pdf and draft its note", "compare the three
world-models notes and write notes/synthesis.md") — external edits to the open note flow
into the editor live, and never clobber unsaved typing (you get a Reload / Keep mine choice).

- The assistant is Papyr-aware: the app maintains a `CLAUDE.md` in the library root
  (structure + conventions, loaded automatically at session start) and `.papyr/state.json`,
  which always names the currently open paper — so "summarize this paper" just works.
- The library location is stored in `~/Library/Application Support/papyr/config.json`
  (`…/Papyr/config.json` for the packaged app); change it from the folder button at the
  bottom of the Library (the assistant restarts in the new folder).
- **The assistant pane** shows the agent as a chat by default; its **Terminal** view runs
  the agent's own terminal program on the same conversation. The View menu and the pane's
  Show button still name the whole pane "Terminal".
- **Layouts:** the library starts stacked — the paper on the left, the note over the
  assistant on the right. **View → Three-Column Layout** puts paper, note and assistant side
  by side; **View → Stacked Layout** goes back. In a window narrower than 1180 px the
  columns stack for the moment (the saved layout is kept) and the Library opens over the
  paper instead of pushing it aside; Esc or choosing a paper closes it.
- **Rearrange panes** by dragging the note's or assistant's header, or the paper by the
  grip in its top-left corner: drop on another pane's left/right edge to make a new
  column, or on its top/bottom half to stack them vertically in one column. Dividers
  resize columns and stacked panes; dragging the paper's edge in three columns splits the
  rest evenly between note and assistant (the divider between those two sets a custom split). The – button hides a pane (View → Show or
  Hide Paper / Note / Terminal does the same for any pane); a "Show …" button in the top
  bar brings it back to the same place and size. Expand in the note header shows the note
  alone for a while.
- **Keyboard:** Tab and Shift+Tab move between controls as usual whenever a button, field,
  list row, the note editor, a link in the paper or a divider has focus; elsewhere they show
  or hide the assistant and the Library. A
  focused divider moves with the arrow keys (the new size is saved).
- Layout, sidebar visibility/width, note mode, theme, and last-opened paper persist
  across launches (stored in config.json, not localStorage — Chromium's DOMStorage only
  flushes every ~5s and loses writes made just before quit).
- **⌘F** opens Find in the top bar for the open paper (bringing the paper back if it was
  hidden): matches highlight as you type,
  Enter / Shift+Enter step through them, Esc closes (a selected passage seeds the query).
- **Hover a citation** (or any in-paper link: figure, section, footnote) to peek at what
  it points to — the reference entry, read from the PDF's text. Clicking pins the card
  instead of jumping; its "Go to page" (or ⌘-click on the link) jumps there.
- **Quote** (the top-bar button, the button that appears over a selection on the page,
  or ⌘⌥K) puts the current selection (PDF or note) into the assistant without sending it,
  shows the pane if it was hidden, and focuses it — select a passage, quote, ask away. In
  the chat it becomes a chip with its page above the message box, and the message carries
  it as `"…" (paper, p.N)`; the page on the chip (and on the sent message) opens that
  paper at that page. In the terminal that text is typed into the input line. With
  nothing selected it just focuses the assistant.
- The keyboard button in the top bar opens the **shortcuts panel**: every keyboard
  shortcut, click one to rebind it (persisted in config as `ui.shortcuts`).
- The button in the assistant pane's header switches between the `claude` and `codex`
  CLIs; it asks first, since switching restarts the session (the choice is the default
  for windows opened later).
- The terminal header shows whether the session is running; if the assistant exits,
  press Restart or any key in the terminal pane to start it again. Quote waits for the
  restart: the selection stays and Restart is offered. Each window keeps the assistant
  it started with until you switch it there.
- **The chat** runs the same installed program headless — Claude Code through the Agent
  SDK, Codex through `codex app-server` — so it uses your own sign-in, settings, skills and
  MCP servers, with no API key. Approvals follow your own settings; "for this chat"
  choices last until the chat ends and are never written to a settings file. ↩ sends,
  ⇧↩ adds a line, Esc stops a reply, and sending while a request waits declines it. `/`
  lists the agent's commands; those that need its own interface are listed under "Opens
  the terminal". + starts a new chat; each launch starts a fresh one. If the program is
  missing or signed out, the chat says so and offers to open the terminal.
- **/resume** in the chat lists every saved conversation in the open folder, newest first,
  those started in the terminal and those held only in the chat; pick one with ↑ ↓ ↩ or a
  click and the chat goes on with it, its earlier messages shown. `/resume` typed in the
  terminal opens the agent's own list, with its search; Claude Code leaves conversations
  held only in the chat out of that one. Codex runs in the terminal without
  its shared background server (`--no-daemon`, where the installed version has it), which
  would otherwise keep a conversation locked for a minute after the terminal closes.
- Claude Code loads a folder's own settings, hooks and MCP servers as soon as it starts,
  before it asks anything, so the chat asks once per folder before it starts Claude there
  ("Trust this folder", with the folder's real path). The answer counts only for the
  folder it names. Trusted folders are remembered across launches in config.json
  (`trustedFolders`, by real path); the terminal keeps Claude's own trust prompt. Codex is
  started in the folder and applies its own folder rules there, as in the terminal.
- **One terminal is kept.** Showing the chat leaves the terminal's program running, a
  half-typed line and a running reply included, and showing Terminal again starts nothing.
  The first message sent in the chat ends that program, waits until it is gone and goes on
  with its conversation, so the two never run at once; if the chat cannot start, or asks
  whether you trust the folder, the message stays in the box. Terminal after that opens the
  program again on the same conversation. New chat, Restart, a conversation picked with
  `/resume`, another folder or assistant and closing the window end it too.
- The terminal runs `claude` or `codex` directly, with the PATH and the variables your login
  shell exports. Papyr reads those once per launch by running that shell off screen, and
  again on Restart in the terminal; the chat gets only the PATH. The shell itself runs in the
  terminal only when the program was not found, to say so.
- Coming back from the terminal, the chat shows the conversation the terminal was on: one
  picked there with `/resume` replaces the log with its own earlier messages, and questions
  asked there join a conversation already in the chat. After Claude Code has compacted a
  conversation, only the messages since then are shown. Scrolling up while a reply streams
  stops following it until you scroll back down; Page Up, Page Down, Home and End scroll the
  chat from the message box.
- Codex gives its saved conversations only while it runs in the chat. After the Codex
  terminal, the chat therefore shows what happened there from your first message on, and
  `/resume` in the chat ends the terminal's program to list the conversations.
- A message sent while a reply runs waits for that reply to stop; if the chat stops first
  (a switch to the terminal, for example), the message comes back to an empty message box
  with its quotes. If you have started a newer message there, the waiting one stays in the
  chat marked "Not sent", with its quotes. A slash command always goes first; quotes go
  with it only for a skill, and stay as chips for any other command, even one that takes
  words such as a model name or compaction instructions.
- Each kind of window remembers its last view (`ui.assistantView` /
  `workspaceUi.assistantView`: `chat` or `terminal`). Two optional config keys set how the
  chat draws replies: `agentView.toolActivity` (`one-line-per-reply`, the default, or
  `every-step`) and `agentView.answerFont` (`sans`, the default, or `serif`).

**Importing from the command line** (no app needed): `npm run import -- <arxiv-or-pdf-url> [folder]`
uses the same importer as drag-and-drop (arXiv title lookup, dedup) and prints the paper's
path. Agents working in other repos use this to add papers to a folder; the running
app picks the new file up through its watcher.

## Development

- No bundler: plain scripts; xterm.js is loaded from `node_modules` via script tags.
- `PAPYR_SCREENSHOT=out.png npm start` — captures the window after load and exits. The window
  renders offscreen and never appears; the run exits with status 3 if a window was shown.
  `PAPYR_SCREENSHOT_KIND=workspace` captures the workspace window instead; a run exits with
  status 2, before opening any window, when that target is unknown or no workspace is open.
- `npm test` — runs the automated E2E suite against throwaway config + library dirs
  and a stand-in login shell and terminal (safe while a real Papyr instance is running); exits
  nonzero on failure. A `PAPYR_E2E` launch is refused unless its config, library and
  workspace folders are under the system temp folder and the stand-in shell is in use.
  The chat view's suite (`src/main/e2e-chat.js`) runs after it, in five launches, against stand-in `claude`
  and `codex` programs (`scripts/standins`) that replay sessions from
  `scripts/standins/fixtures`, so no test signs in or calls a model. The fixtures are
  written by `node scripts/standins/synthetic.js`, except `claude-recorded` and
  `codex-recorded`, which `scripts/standins/record.js` recorded from the real programs in an
  empty folder (it keeps only what the replay reads, with no usage, timings or tool output,
  synthetic ids and no local paths, for reading before it is kept). It refuses to record while
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set, so a recording uses the program's own sign-in.
- If node-pty complains about `NODE_MODULE_VERSION`, run `npm run rebuild`.
