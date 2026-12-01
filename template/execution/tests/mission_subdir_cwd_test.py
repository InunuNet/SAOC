#!/usr/bin/env python3
"""mission.py from a subdirectory (SAOC NOS Design, 2026-10-29): after a cd into
.tmp/sandbox/..., mission.py said "no active mission" while one was active. Run from
any subdirectory, it must report the same mission as from the project root."""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MISSION = Path(os.environ.get("MISSION_UNDER_TEST", ROOT / "execution" / "mission.py"))
sb = ROOT / ".tmp" / "sandbox" / "mission-subdir-cwd-test"
shutil.rmtree(sb, ignore_errors=True)
proj = sb / "proj"
deep = proj / "src" / "deep"
deep.mkdir(parents=True)
(proj / ".agent" / "memory" / "project" / "missions").mkdir(parents=True)


def run(cwd, *args):
    r = subprocess.run([sys.executable, str(MISSION), *args], cwd=cwd,
                       capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


rc, out = run(proj, "new", "subdir cwd probe goal", "--slug", "subdir-probe")
if rc != 0:
    print(f"FAIL setup: mission.py new exited {rc}: {out[-300:]}")
    sys.exit(1)
rc_root, out_root = run(proj, "status")
rc_deep, out_deep = run(deep, "status")
stray = (deep / ".agent").exists()
shutil.rmtree(sb, ignore_errors=True)
if rc_root != 0 or "subdir cwd probe goal" not in out_root:
    print(f"FAIL setup: status at root rc={rc_root}: {out_root[-300:]}")
    sys.exit(1)
if rc_deep != 0 or "subdir cwd probe goal" not in out_deep or stray:
    print(f"FAIL: status from a subdirectory rc={rc_deep}: {out_deep[-300:]}")
    sys.exit(1)
print("PASS: mission.py resolves the project root from any subdirectory")
