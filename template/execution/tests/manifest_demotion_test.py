#!/usr/bin/env python3
"""Upstream non-HARNESS demotes a stale local HARNESS entry for the run."""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UPDATER = ROOT / "execution" / "update_template.py"
sb = ROOT / ".tmp" / "sandbox" / "manifest-demotion-test"
STATE = ".agent/.template_state"


def manifest(state_category):
    return f"paths:\n  - path: {STATE}\n    category: {state_category}\n"


def scenario(name, local_cat, upstream_cat):
    base = sb / name
    src, proj = base / "src", base / "proj"
    for d in (src / ".agent", proj / ".agent"):
        d.mkdir(parents=True)
    (src / ".agent/update-manifest.yaml").write_text(manifest(upstream_cat), encoding="utf-8")
    (proj / ".agent/update-manifest.yaml").write_text(manifest(local_cat), encoding="utf-8")
    (src / STATE).write_text("upstream\n", encoding="utf-8")
    (proj / STATE).write_text("local\n", encoding="utf-8")
    (proj / "WORKSPACE").write_text("proj\n", encoding="utf-8")
    (proj / ".agent/profile.json").write_text('{"project_name": "proj"}\n', encoding="utf-8")
    run = subprocess.run([sys.executable, str(UPDATER), "--apply", "--source", str(src)],
                         cwd=proj, capture_output=True, text=True)
    return run, proj


shutil.rmtree(sb, ignore_errors=True)
failures = []


def check(name, cond):
    if not cond:
        failures.append(name)
        print(f"FAIL {name}")


run, proj = scenario("demote", "HARNESS", "WORKSPACE")
out = run.stdout + run.stderr
check("demote: exit 0", run.returncode == 0)
check("demote: file untouched", (proj / STATE).read_text(encoding="utf-8") == "local\n")
check("demote: note names path and both categories",
      f"{STATE} is HARNESS locally but WORKSPACE upstream" in out)
check("demote: not withheld", "paths_withheld:   0" in out)

run, proj = scenario("control", "HARNESS", "HARNESS")
out = run.stdout + run.stderr
check("control: still withholds (exit 1)", run.returncode == 1)
check("control: file untouched", (proj / STATE).read_text(encoding="utf-8") == "local\n")
check("control: no demotion note", "HARNESS locally but" not in out)

run, proj = scenario("reverse", "WORKSPACE", "HARNESS")
out = run.stdout + run.stderr
check("reverse: local WORKSPACE wins (exit 0)", run.returncode == 0)
check("reverse: no demotion note", "HARNESS locally but" not in out)

if failures:
    sys.exit(1)
print("manifest_demotion_test: PASS")
