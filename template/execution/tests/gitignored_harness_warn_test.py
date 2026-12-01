"""update_template warns when a project's .gitignore hides a shipped harness file (fresh clones would lack it)."""
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import update_template as ut  # noqa: E402

MANIFEST = {"paths": [{"path": "execution/hooks/", "category": "HARNESS"}]}
SANDBOX = HERE.parent / ".tmp" / "sandbox" / "gitignored-warn"
fail = 0


def run_case(ignore_text, tracked, expect_hit):
    """Build a repo whose gitignore is `ignore_text`; return the warning text."""
    global fail
    SANDBOX.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=SANDBOX) as tmp:
        root = Path(tmp)
        src = root / "src"
        proj = root / "proj"
        src.mkdir()
        (proj / "execution/hooks/lib").mkdir(parents=True)
        (proj / "execution/hooks/lib/guard.py").write_text("x = 1\n")
        (proj / ".gitignore").write_text(ignore_text)
        subprocess.run(["git", "init", "-q"], cwd=proj, check=True)
        if tracked:
            subprocess.run(["git", "add", "-f", "execution/hooks/lib/guard.py"], cwd=proj, check=True)
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            ut.warn_gitignored_harness_files(MANIFEST, str(src), root=proj)
        out = err.getvalue()
        hit = "execution/hooks/lib/guard.py" in out
        label = f"ignore={ignore_text.strip()!r} tracked={tracked}"
        if hit != expect_hit:
            print(f"FAIL {label}: expected warning={expect_hit}, got:\n{out}")
            fail += 1
        return out


out = run_case("lib/\n", False, True)
if "ignored by .gitignore:1:lib/" not in out or "`!execution/hooks/lib/`" not in out:
    print(f"FAIL warning lacks rule or fix hint:\n{out}")
    fail += 1
run_case("lib/\n", True, False)          # tracked files are never reported
run_case("*.log\n", False, False)        # unrelated rule
if fail:
    sys.exit(1)
print("PASS: gitignored harness files are warned about; tracked and unrelated are not")
