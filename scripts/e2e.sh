#!/bin/sh
# Run the E2E suite against throwaway config + library dirs, so a running
# Papyr instance and the real ~/Papyr library are never touched.
UD=$(mktemp -d)
LIB=$(mktemp -d)
WS=$(mktemp -d)
# a small workspace: root file, a project with a proposal and a dated entry, two day files
mkdir -p "$WS/projects/alpha/journal" "$WS/journal"
printf '# The question\n\nWhat now?\n' > "$WS/question.md"
printf '# Alpha proposal\n\nfirst version\n' > "$WS/projects/alpha/proposal.md"
printf -- '---\ndate: 2026-01-01\nproject: alpha\n---\nworked\n' > "$WS/projects/alpha/journal/2026-01-01.md"
printf -- '---\ndate: 2026-01-01\n---\n## Projects\n- [alpha](../projects/alpha/journal/2026-01-01.md): worked\n' > "$WS/journal/2026-01-01.md"
printf -- '---\ndate: 2026-01-02\n---\n## Projects\n' > "$WS/journal/2026-01-02.md"
# an earlier version's dark-pages switch, which must become the shared theme;
# this suite tests the terminal view, so both windows open on it
printf '{"ui":{"pdfDark":true,"assistantView":"terminal"},"workspaceUi":{"pdfDark":false,"assistantView":"terminal"}}\n' > "$UD/config.json"
OUT=${1:-/tmp/papyr-e2e-results.json}
# the chat view's suite: its own config, library, workspace and stand-in agents
CUD=$(mktemp -d)
CLIB=$(mktemp -d)
CWS=$(mktemp -d)
HUD=$(mktemp -d)
KUD=$(mktemp -d)
AGENTS=$(mktemp -d)
printf '# Notes\n' > "$CWS/notes.md"
trap 'rm -rf "$UD" "$LIB" "$WS" "$CUD" "$CLIB" "$CWS" "$HUD" "$KUD" "$AGENTS"' EXIT

SHELL="$(cd "$(dirname "$0")" && pwd)/e2e-shell.sh" PAPYR_E2E_PTY_LOG="$UD/pty.log" PAPYR_E2E_SEEDED_DARK=1 PAPYR_USER_DATA="$UD" PAPYR_LIBRARY="$LIB" PAPYR_WORKSPACE="$WS" PAPYR_E2E="$OUT" npx electron .
code=$?
summary() {
  [ -f "$1" ] && node -e "
    const rs = require('$1');
    console.log('$2: ' + rs.filter(r => r.ok).length + '/' + rs.length + ' passed');
    for (const r of rs.filter(r => !r.ok)) console.log('FAIL', r.name, '::', r.detail.slice(0, 200));
  "
}
summary "$OUT" main

# Chat view: three launches over one config, then two over their own. The first runs a conversation end
# to end and leaves the terminal view chosen; the second checks that view is
# remembered, with the chat set to list every step in the serif face; the
# third lists and picks earlier conversations with /resume.
chat() {
  SHELL="$(cd "$(dirname "$0")" && pwd)/e2e-shell.sh" PAPYR_E2E_SHELL_EXIT_MS=500 PAPYR_E2E_PTY_LOG="$AGENTS/pty-$1.log" PAPYR_STANDIN_DIR="$AGENTS/$1" \
    PAPYR_USER_DATA="${2:-$CUD}" PAPYR_LIBRARY="$CLIB" PAPYR_WORKSPACE="$CWS" PAPYR_E2E="$OUT.chat-$1.json" \
    PAPYR_E2E_SUITE=chat PAPYR_E2E_CHAT_PHASE="$1" npx electron .
}
mkdir -p "$AGENTS/first" "$AGENTS/second" "$AGENTS/resume" "$AGENTS/history" "$AGENTS/kept"
chat first
c1=$?
summary "$OUT.chat-first.json" "chat, first launch"
node -e "
  const f = '$CUD/config.json', c = JSON.parse(require('fs').readFileSync(f, 'utf8'));
  c.agentView = { toolActivity: 'every-step', answerFont: 'serif' };
  require('fs').writeFileSync(f, JSON.stringify(c));
"
chat second
c2=$?
summary "$OUT.chat-second.json" "chat, second launch"
chat resume
c3=$?
summary "$OUT.chat-resume.json" "chat, /resume"
# The launches with a config of their own: earlier messages of a conversation
# picked in the terminal, and one terminal kept across looks at Chat.
chat history "$HUD"
c4=$?
summary "$OUT.chat-history.json" "chat, history launch"
chat kept "$KUD"
c5=$?
summary "$OUT.chat-kept.json" "chat, kept terminal"
[ $code -eq 0 ] && [ $c1 -eq 0 ] && [ $c2 -eq 0 ] && [ $c3 -eq 0 ] && [ $c4 -eq 0 ] && [ $c5 -eq 0 ]
