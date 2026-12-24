#!/bin/sh
# Stand-in for everything Papyr runs in its terminal, and for the login shell,
# so the E2E run never starts a real assistant.
#
# Papyr asks the login shell off screen, as `$SHELL -il -c <lookup>`, where the
# assistants are and what it exports: the lookup runs here with the stand-in
# assistants first on the PATH and $PAPYR_E2E_EXPORTED exported.
#
# In a terminal it is called by a stand-in assistant (standins/claude, codex) as
# `e2e-shell.sh <assistant> <arguments>`, or by Papyr as the login shell, whose
# command is not run. Each start is logged to $PAPYR_E2E_PTY_LOG.starts
# with its process id and folder, and to $PAPYR_E2E_PTY_LOG.cmds as
# "<pid> <assistant> <arguments>" or "<pid> shell <command>", with the value of
# $PAPYR_E2E_EXPORTED it was given to $PAPYR_E2E_PTY_LOG.exported; every byte typed into the terminal is
# appended, unchanged, to $PAPYR_E2E_PTY_LOG (raw mode: no line editing) and
# shown, as an agent shows its input line. The suite ends a session by creating $PAPYR_E2E_PTY_LOG.stop.<pid>;
# the session then stops its own reader and exits, so no signal is ever sent
# to a process found only by number. Hung up (Papyr closing the terminal), it
# logs "exit <pid>" to $PAPYR_E2E_PTY_LOG.starts as it goes, after
# $PAPYR_E2E_SHELL_EXIT_MS when set: the chat suite sets it so the shell takes
# a moment to exit, as a real agent saving its session does.
# A thread id written to $PAPYR_E2E_PTY_LOG.open.<pid> is reported as the
# conversation now open, the way Codex tells its terminal (OSC 7577, signed
# with the $OSC7577_TOKEN the terminal gave it).
if [ "$2" = "-c" ] && [ ! -t 0 ]; then
  # What the suite changes while the app runs is no export of the shell's.
  unset PAPYR_E2E_SHELL_EXIT_MS
  PATH="$(cd "$(dirname "$0")" && pwd)/standins:$PATH" PAPYR_E2E_EXPORTED="from the shell" exec /bin/sh -c "$3"
fi
log="$PAPYR_E2E_PTY_LOG"
b64() { printf '%s' "$1" | base64; }
report() {
  body="pid=$$:time=$(date +%s):argv=$(b64 /opt/codex),$(b64 resume),$(b64 "$1")"
  mac=$(printf '%s:%s' "$body" "$OSC7577_TOKEN" | shasum -a 256 | cut -d' ' -f1)
  printf '\033]7577;%s:mac=%s\033\\' "$body" "$mac"
}
linger=$(awk "BEGIN { print ${PAPYR_E2E_SHELL_EXIT_MS:-0} / 1000 }")
trap 'sleep "$linger"; echo "exit $$" >> "$log.starts"; kill "$reader" 2>/dev/null; exit 0' HUP TERM
echo "start $$ $(pwd -P)" >> "$log.starts"
[ "$2" = "-c" ] && set -- shell "$3"
echo "$$ $PAPYR_E2E_EXPORTED" >> "$log.exported"
printf '%s %s\n' "$$" "$*" >> "$log.cmds"
printf 'papyr e2e terminal\r\n'
stty raw -echo
# A background job's input is /dev/null unless given explicitly.
exec 3<&0
tee -a "$log" <&3 &
reader=$!
while [ ! -e "$log.stop.$$" ]; do
  if [ -e "$log.open.$$" ]; then
    report "$(cat "$log.open.$$")"
    rm -f "$log.open.$$"
  fi
  sleep 0.1
done
rm -f "$log.stop.$$"
kill "$reader"
exit 0
