#!/usr/bin/env bash
# Stop hook: shows the wall-clock time a turn ended, so an away operator can tell when a reply
# was written. Prints one JSON line {"systemMessage": "21:25 SAST, Tue 1 Dec"}.
# Never blocks the stop: exit 0 always, no "decision" key. Prints nothing when no clock source
# works (date first, then python3 or python).
FORMAT='%H:%M %Z, %a %-d %b'
stamp=$(date "+$FORMAT" 2>/dev/null) || stamp=""
if [ -z "$stamp" ]; then
  for py in python3 python; do
    stamp=$("$py" -c "import time; t = time.localtime(); print(time.strftime('%H:%M %Z, %a ', t) + str(t.tm_mday) + time.strftime(' %b', t))" 2>/dev/null) && [ -n "$stamp" ] && break
    stamp=""
  done
fi
[ -n "$stamp" ] || exit 0
# First line only; everything but printable ASCII (C locale: bytes 0x20-0x7e), backslashes and
# double quotes dropped (a real time stamp has none), so the line is valid JSON and valid UTF-8.
# Dropped, not escaped: bash 3.2 keeps the backslash in a ${x//pat/repl} replacement, so an
# escape would corrupt the output on stock macOS bash.
stamp=${stamp%%$'\n'*}
LC_ALL=C
stamp=${stamp//[![:print:]]/}
bs='\'
dq='"'
stamp=${stamp//"$bs"/}
stamp=${stamp//"$dq"/}
[ -n "$stamp" ] || exit 0
printf '{"systemMessage": "%s"}\n' "$stamp"
exit 0
