#!/usr/bin/env python3
"""win-update-closed-file regression (Alembic Win, 2026-11-22): on Windows, Popen.communicate()
starts a reader thread on any non-None stdout, closed or not, so closing p1.stdout in a
p1 | p2 pipeline and then calling p1.communicate() raised "ValueError: read of closed file".
This emulates the Windows check on every platform and runs the real pipeline."""
import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = Path(os.environ.get("UT_UNDER_TEST", ROOT / "execution" / "update_template.py"))
spec = importlib.util.spec_from_file_location("update_template", SRC)
ut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ut)

sb = ROOT / ".tmp" / "sandbox" / "pipe-closed-stdout-test"
shutil.rmtree(sb, ignore_errors=True)
sb.mkdir(parents=True)

closed_reads = []
real_communicate = subprocess.Popen.communicate


def windows_like_communicate(self, *a, **k):
    if self.stdout is not None and self.stdout.closed:
        closed_reads.append(self.args)
    return real_communicate(self, *a, **k)


subprocess.Popen.communicate = windows_like_communicate
head = subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"],
                      capture_output=True, text=True, check=True).stdout.strip()
ok = ut._export_local_checkout_tree(ROOT, head, sb)
subprocess.Popen.communicate = real_communicate
exported = (sb / "execution" / "update_template.py").is_file()
shutil.rmtree(sb, ignore_errors=True)

if closed_reads or not ok or not exported:
    print(f"FAIL: communicate() on a closed stdout {closed_reads}; export ok={ok} file={exported}")
    sys.exit(1)
print("PASS: piped fetches never hand a closed stdout to communicate()")
