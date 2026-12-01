#!/usr/bin/env python3
"""merge-source-missing-silent regression (GH #1526): a MERGE entry whose template source is
missing must classify as a delivery failure, and a no-op merge must not count as a change."""
import importlib.util
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "update_template", ROOT / "execution" / "update_template.py")
ut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ut)

sb = ROOT / ".tmp" / "sandbox" / "merge-source-missing-test"
shutil.rmtree(sb, ignore_errors=True)
sb.mkdir(parents=True)
backup = sb / "backup"
missing = sb / "absent-source"
dst_txt = sb / "dst.gitignore"
dst_txt.write_text("a\n", encoding="utf-8")
dst_json = sb / "dst.json"
dst_json.write_text('{"a": 1}\n', encoding="utf-8")
src_txt = sb / "src.gitignore"
src_txt.write_text("a\nb\n", encoding="utf-8")

cases = [
    ("line_union, source missing", ut.merge_line_union(missing, dst_txt, backup), "failed"),
    ("json_deep_merge, source missing", ut.merge_json_deep(missing, dst_json, backup), "failed"),
    ("line_union, adds a line", ut.merge_line_union(src_txt, dst_txt, backup), "changed"),
    ("line_union, already merged", ut.merge_line_union(src_txt, dst_txt, backup), "skipped"),
    ("unknown strategy", "  WARN  unknown merge strategy 'x' for p", "failed"),
]
shutil.rmtree(sb, ignore_errors=True)

fail = 0
for name, msg, want in cases:
    got = ut.classify_merge_result(msg)
    if got != want:
        print(f"FAIL {name}: {got}, want {want}; {msg.strip()}")
        fail = 1
print("PASS: missing merge sources fail, no-op merges skip" if not fail else "FAIL")


def test_merge_source_missing():
    # pytest imports this file: checks ran at import, so assert the result (Alembic 2026-11-30).
    assert fail == 0


if __name__ == "__main__":
    sys.exit(fail)
