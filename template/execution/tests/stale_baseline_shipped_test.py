#!/usr/bin/env python3
"""stale-baseline regression (Alembic Win + Omarchy VM, 2026-11-22): a file whose recorded
baseline is stale (updated by a git pull, not the updater) but whose bytes are a blob the
harness shipped is provably unedited, so it is delivered, not withheld; a real local edit
under the same stale baseline is still withheld."""
import importlib.util
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "update_template", ROOT / "execution" / "update_template.py")
ut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ut)

sb = ROOT / ".tmp" / "sandbox" / "stale-baseline-test"
shutil.rmtree(sb, ignore_errors=True)
sb.mkdir(parents=True)
KEY = "execution/compact.py"
store = {}
ut.load_template_baselines = lambda *a, **k: dict(store)
ut.save_template_baselines = lambda b, *a, **k: store.update(b)


def run(local_bytes, shipped):
    src, dst = sb / "incoming.py", sb / "local.py"
    src.write_bytes(b"print('release N+1')\n")
    dst.write_bytes(local_bytes)
    store.clear()
    store[KEY] = "0" * 64  # stale: records neither the local nor the incoming bytes
    ut._INCOMING_SHIPPED_LEDGER = {f"{ut._git_blob_id(dst)} {KEY}"} if shipped else {"x " + KEY}
    verdict = ut._sync_file_with_guard(src, dst, sb / "backup", KEY)
    return verdict, dst.read_bytes() == src.read_bytes()


fail = 0
for name, local, shipped, want_verdict, want_delivered in [
    ("shipped blob under a stale baseline", b"print('release N')\n", True, "copied", True),
    ("real edit under a stale baseline", b"print('my edit')\n", False, "skipped", False),
]:
    verdict, delivered = run(local, shipped)
    if verdict != want_verdict or delivered != want_delivered:
        print(f"FAIL {name}: verdict={verdict} delivered={delivered}")
        fail = 1
shutil.rmtree(sb, ignore_errors=True)
print("PASS: stale baselines yield to shipped-blob proof, real edits stay withheld"
      if not fail else "FAIL")


def test_stale_baseline_shipped():
    # pytest imports this file: checks ran at import, so assert the result (Alembic 2026-11-30).
    assert fail == 0


if __name__ == "__main__":
    sys.exit(fail)
