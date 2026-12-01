#!/usr/bin/env python3
"""stop_timestamp golden: one valid JSON line, the time format, exit 0 always, python fallback
when `date` is broken, and empty output with exit 0 when no clock source works."""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HOOK = ROOT / "execution" / "hooks" / "stop_timestamp.sh"
SB = ROOT / ".tmp" / "sandbox" / "stop-timestamp-test"
STAMP_RE = re.compile(r"^\d{2}:\d{2} [^,]+, (Mon|Tue|Wed|Thu|Fri|Sat|Sun) [1-9]\d? [A-Z][a-z]{2}$")
failures = []


def check(name, cond, detail=""):
    if not cond:
        failures.append(name)
        print(f"FAIL {name} {detail}")


def run(path_dirs):
    bash = shutil.which("bash")
    env = dict(os.environ, PATH=os.pathsep.join(str(d) for d in path_dirs))
    done = subprocess.run([bash, str(HOOK)], env=env, capture_output=True, text=True, timeout=30)
    return done.returncode, done.stdout


def stub_dir(name, scripts):
    d = SB / name
    d.mkdir(parents=True)
    for cmd, body in scripts.items():
        f = d / cmd
        f.write_text("#!/bin/sh\n" + body + "\n")
        f.chmod(0o755)
    return d


def assert_stamp(name, rc, out):
    check(f"{name}: exit 0", rc == 0, rc)
    check(f"{name}: one line", out.count("\n") == 1, repr(out))
    try:
        data = json.loads(out)
    except ValueError:
        check(f"{name}: valid JSON", False, repr(out))
        return
    check(f"{name}: only systemMessage", list(data) == ["systemMessage"], data)
    check(f"{name}: format", bool(STAMP_RE.match(data.get("systemMessage", ""))), data)


shutil.rmtree(SB, ignore_errors=True)
SB.mkdir(parents=True)
system_path = [Path(p) for p in os.environ["PATH"].split(os.pathsep)]

assert_stamp("real date", *run(system_path))

# Coreutils the hook needs besides date/python: none (pure bash builtins), so a PATH holding only
# a broken date plus the real python still has to produce a stamp via the fallback.
py = shutil.which("python3") or shutil.which("python")
broken = stub_dir("broken_date", {"date": "exit 1"})
py_dir = SB / "py_only"
py_dir.mkdir()
(py_dir / Path(py).name).symlink_to(py)
assert_stamp("broken date, python fallback", *run([broken, py_dir]))

# A clock source printing a second line and control characters must still yield one valid JSON line.
noisy = stub_dir("noisy_date", {"date": "printf '12:34 UTC, Tue 1 Dec\\nINJECTED\\n'"})
assert_stamp("multi-line date output", *run([noisy]))
tabbed = stub_dir("tab_date", {"date": "printf '12:34 U\\tTC, Tue 1 Dec\\n'"})
assert_stamp("control characters in date output", *run([tabbed]))

# Quotes and backslashes are dropped, not escaped (bash 3.2 keeps backslashes in a replacement).
quoted = stub_dir("quoted_date", {"date": "printf '12:34 \"U\\\\TC, Tue 1 Dec\\n'"})
rc, out = run([quoted])
assert_stamp("quote and backslash in date output", rc, out)
check("quote and backslash dropped", out == '{"systemMessage": "12:34 UTC, Tue 1 Dec"}\n', repr(out))

# A non-UTF-8 byte must not reach the output (json.loads of the bytes would fail).
binary = stub_dir("binary_date", {"date": "printf '12:34 UTC, Tue 1 Dec\\377\\n'"})
assert_stamp("non-UTF-8 byte in date output", *run([binary]))

# Zone names with spaces (Windows, POSIX TZ strings) are valid stamps.
spaced = stub_dir("spaced_zone", {"date": "printf '12:34 Pacific Standard Time, Tue 1 Dec\\n'"})
assert_stamp("zone name with spaces", *run([spaced]))

rc, out = run([stub_dir("nothing", {"date": "exit 1"})])
check("no clock source: exit 0", rc == 0, rc)
check("no clock source: empty output", out == "", repr(out))

shutil.rmtree(SB, ignore_errors=True)
if failures:
    sys.exit(1)
print("PASS stop_timestamp_test")
