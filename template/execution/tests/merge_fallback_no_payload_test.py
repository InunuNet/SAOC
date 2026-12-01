"""GH #1481: a MERGE entry with no payload on the local template/ fallback must not abort the run."""
import importlib.util, shutil, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("update_template", ROOT / "execution" / "update_template.py")
ut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ut)

SB = ROOT / ".tmp" / "sandbox" / "merge_fallback_no_payload"
shutil.rmtree(SB, ignore_errors=True)
SB.mkdir(parents=True)
dst = SB / "dst.gitignore"
dst.write_text("local\n")
backup = SB / "backup"
missing = SB / "no-such-source"
present = SB / "src.gitignore"
present.write_text("local\nshipped\n")

fail = 0


def check(name, cond):
    global fail
    if not cond:
        print(f"FAIL {name}")
        fail += 1


def outcome(src, authoritative, strategy="line_union"):
    msg = ut.merge_entry_message(strategy, src, dst, backup, ".gitignore", authoritative)
    return ut.classify_merge_result(msg), msg


out, msg = outcome(missing, False)
check("fallback + missing source is not failed", out != "failed")
check("fallback message names the kept local file", "local kept" in msg)
out, _ = outcome(missing, True)
check("authoritative + missing source stays failed", out == "failed")
out, _ = outcome(missing, False, "json_deep_merge")
check("fallback + missing json source is not failed", out != "failed")
out, _ = outcome(present, False)
check("present source still merges", out == "changed" and "shipped" in dst.read_text())
out, _ = outcome(present, True, "bogus")
check("unknown strategy stays failed", out == "failed")

shutil.rmtree(SB, ignore_errors=True)
print("PASS: merge entries tolerate a missing fallback payload" if not fail else "FAIL")


def test_merge_fallback_no_payload():
    # pytest imports this file: checks ran at import, so assert the result (Alembic 2026-11-30).
    assert fail == 0


if __name__ == "__main__":
    sys.exit(fail)
