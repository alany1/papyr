#!/bin/sh
# Stand-in for the login shell the assistant runs under, so the E2E run never
# starts a real assistant. Papyr calls it as `$SHELL -il -c <launch command>`;
# the arguments are ignored. Each start is logged to $PAPYR_E2E_PTY_LOG.starts
# with its process id and folder, and every byte typed into the terminal is
# appended, unchanged, to $PAPYR_E2E_PTY_LOG (raw mode: no line editing, no
# echo). The suite ends a session by creating $PAPYR_E2E_PTY_LOG.stop.<pid>;
# the session then stops its own reader and exits, so no signal is ever sent
# to a process found only by number.
log="$PAPYR_E2E_PTY_LOG"
echo "start $$ $(pwd -P)" >> "$log.starts"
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
