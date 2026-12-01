#!/usr/bin/env python3
"""remove_item retraction: a list element the harness dropped leaves project settings."""
import importlib.util
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "update_template", ROOT / "execution" / "update_template.py")
ut = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ut)

BAD = "Bash(rm -rf *)"
SETTINGS = ".claude/settings.json"
sb = ROOT / ".tmp" / "sandbox" / "retraction-remove-item-test"


def manifest(bad_value=BAD, key_path="permissions.deny"):
    entry = {"path": SETTINGS, "key_path": key_path, "action": "remove_item"}
    if bad_value is not None:
        entry["bad_value"] = bad_value
    return {"retractions": [entry]}


def project(name, settings):
    root = sb / name
    (root / ".claude").mkdir(parents=True)
    (root / SETTINGS).write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    return root


def load(root):
    return json.loads((root / SETTINGS).read_text(encoding="utf-8"))


def run(root, man, dry_run=False):
    return ut.apply_retractions(man, root, root / "backup", dry_run)


shutil.rmtree(sb, ignore_errors=True)
sb.mkdir(parents=True)
failures = []


def check(name, cond):
    if not cond:
        failures.append(name)
        print(f"FAIL {name}")


base = {"permissions": {"deny": [BAD, "Bash(sudo *)"], "allow": ["Bash(ls *)", BAD]}}

root = project("remove", base)
fired = run(root, manifest())
got = load(root)
check("deny item removed", got["permissions"]["deny"] == ["Bash(sudo *)"])
check("allow untouched", got["permissions"]["allow"] == ["Bash(ls *)", BAD])
check("one record", len(fired) == 1)
check("audit log written", (root / ut.RETRACTIONS_LOG_PATH).exists())
check("backup taken", (root / "backup" / SETTINGS).exists())

root = project("absent", {"permissions": {"deny": ["Bash(sudo *)"]}})
before = (root / SETTINGS).read_text(encoding="utf-8")
check("no match: no fire", run(root, manifest()) == [])
check("no match: file unchanged", (root / SETTINGS).read_text(encoding="utf-8") == before)

root = project("nokey", {"permissions": {}})
check("key absent: no fire", run(root, manifest()) == [])

root = project("notlist", {"permissions": {"deny": BAD}})
check("non-list: no fire", run(root, manifest()) == [])
check("non-list: untouched", load(root)["permissions"]["deny"] == BAD)

root = project("nobad", base)
check("missing bad_value: no fire", run(root, manifest(bad_value=None)) == [])
check("missing bad_value: untouched", load(root) == base)

root = project("dry", base)
before = (root / SETTINGS).read_text(encoding="utf-8")
check("dry_run: no record", run(root, manifest(), dry_run=True) == [])
check("dry_run: file unchanged", (root / SETTINGS).read_text(encoding="utf-8") == before)
check("dry_run: no log", not (root / ut.RETRACTIONS_LOG_PATH).exists())

root = project("jsoneq", {"flags": [True, 1, {"k": True}, {"k": 1}]})
run(root, manifest(bad_value=1, key_path="flags"))
run(root, manifest(bad_value={"k": 1}, key_path="flags"))
check("JSON equality: true is not 1", load(root)["flags"] == [True, {"k": True}])

for label, pin in (("exact", SETTINGS), ("glob", ".claude/*.json"), ("dir", ".claude/"),
                   ("bare dir", ".claude")):
    root = project(f"pinned-{label}", base)
    (root / ".agent").mkdir()
    (root / ".agent" / "no-update").write_text(f"# pins\n{pin}\n", encoding="utf-8")
    before = (root / SETTINGS).read_text(encoding="utf-8")
    check(f"pinned {label}: no fire", run(root, manifest()) == [])
    check(f"pinned {label}: file untouched", (root / SETTINGS).read_text(encoding="utf-8") == before)
    check(f"pinned {label}: no log", not (root / ut.RETRACTIONS_LOG_PATH).exists())

root = project("pin-other", base)
(root / ".agent").mkdir()
(root / ".agent" / "no-update").write_text("docs/\n", encoding="utf-8")
check("unrelated pin: still fires", len(run(root, manifest())) == 1)
check("unrelated pin: removed", load(root)["permissions"]["deny"] == ["Bash(sudo *)"])

shutil.rmtree(sb, ignore_errors=True)
if failures:
    sys.exit(1)
print("PASS retraction_remove_item_test")
