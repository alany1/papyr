#!/bin/sh
# Stand-in for the login shell the assistant runs under, so the E2E run never
# starts a real assistant. Papyr calls it as `$SHELL -il -c <launch command>`;
# nothing it is asked to run is run. Each start is logged to $PAPYR_E2E_PTY_LOG.starts
# with its process id and folder, and its launch command (the argument after
# -c) to $PAPYR_E2E_PTY_LOG.cmds; every byte typed into the terminal is
# appended, unchanged, to $PAPYR_E2E_PTY_LOG (raw mode: no line editing, no
# echo). The suite ends a session by creating $PAPYR_E2E_PTY_LOG.stop.<pid>;
# the session then stops its own reader and exits, so no signal is ever sent
# to a process found only by number. Hung up (Papyr closing the terminal), it
# takes a moment to exit, as a real agent saving its session does, and logs
# "exit <pid>" to $PAPYR_E2E_PTY_LOG.starts as it goes.
log="$PAPYR_E2E_PTY_LOG"
trap 'sleep 0.5; echo "exit $$" >> "$log.starts"; kill "$reader" 2>/dev/null; exit 0' HUP TERM
echo "start $$ $(pwd -P)" >> "$log.starts"
[ "$2" = "-c" ] && printf '%s %s\n' "$$" "$3" >> "$log.cmds"
printf 'papyr e2e terminal\r\n'
stty raw -echo
# A background job's input is /dev/null unless given explicitly.
exec 3<&0
cat <&3 >> "$log" &
reader=$!
while [ ! -e "$log.stop.$$" ]; do sleep 0.1; done
rm -f "$log.stop.$$"
kill "$reader"
exit 0
