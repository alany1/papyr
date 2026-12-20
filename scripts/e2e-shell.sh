#!/bin/sh
# Stand-in for the login shell the assistant runs under, so the E2E run never
# starts a real assistant. Papyr calls it as `$SHELL -il -c <launch command>`;
# the arguments are ignored. Each start is logged to $PAPYR_E2E_PTY_LOG.starts
# with its process id (kept by exec below) and folder, and every byte typed
# into the terminal is appended, unchanged, to $PAPYR_E2E_PTY_LOG (raw mode:
# no line editing, no echo).
echo "start $$ $(pwd -P)" >> "$PAPYR_E2E_PTY_LOG.starts"
printf 'papyr e2e terminal\r\n'
stty raw -echo
exec cat >> "$PAPYR_E2E_PTY_LOG"
