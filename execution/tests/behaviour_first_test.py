#!/usr/bin/env python3
"""behaviour-first-contracts golden. Part 1: each case in goldens/cases.json is written out as a
contract and run through `contract.py validate` with and without --strict; strict must refuse a
contract whose every check only inspects files (test/grep/cat/...), unless the contract carries a
non-blank `no_behaviour_reason`. Part 2: `mission.py checkpoint --status in_progress` runs that
strict check in a throwaway project and refuses a proxy-only feature without touching the
mission file. Fixtures live under .tmp/sandbox/behaviour-first-test/ and are removed at the end."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_PY = ROOT / "execution" / "contract.py"
MISSION_PY = ROOT / "execution" / "mission.py"
SPEC = ROOT / ".agent" / "memory" / "project" / "specs" / "behaviour-first-contracts"
CASES = SPEC / "goldens" / "cases.json"
WORK = ROOT / ".tmp" / "sandbox" / "behaviour-first-test"
GOLDEN_REL = ".agent/memory/project/specs/behaviour-first-contracts/goldens/cases.json"
failures = []


def check(name, cond, detail=""):
    if not cond:
        failures.append(name)
        print("FAIL %s %s" % (name, detail))
    else:
        print("PASS %s" % name)


def contract_body(slug, checks, reason=None):
    body = {
        "schema": "athanor.contract/v1",
        "slug": slug,
        "goal": "fixture for behaviour_first_test",
        "created_at": "2026-12-01",
        "autonomy": "high",
        "features": [{"id": "F1", "name": "fixture", "status": "pending"}],
        "goldens": [GOLDEN_REL],
        "assertions": {"phase": 4, "checks": [
            {"id": "A%d" % (i + 1), "description": "check %d" % (i + 1), "command": c}
            for i, c in enumerate(checks)]},
    }
    if reason is not None:
        body["no_behaviour_reason"] = reason
    return yaml.safe_dump(body, sort_keys=False)


def validate(path, strict):
    cmd = [sys.executable, str(CONTRACT_PY), "validate", str(path)]
    if strict:
        cmd.append("--strict")
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=60, cwd=str(ROOT))
    return done.returncode, done.stdout + done.stderr


def part_validate():
    cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
    for case in cases:
        path = WORK / "contracts" / case["name"] / "contract.yaml"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contract_body(case["name"].replace("_", "-"), case["checks"],
                                      case.get("no_behaviour_reason")), encoding="utf-8")
        rc, out = validate(path, strict=False)
        check("%s plain" % case["name"], rc == case["plain"], "rc=%d out=%s" % (rc, out[-400:]))
        rc, out = validate(path, strict=True)
        check("%s strict" % case["name"], rc == case["strict"], "rc=%d out=%s" % (rc, out[-400:]))
        for needle in case["stdout_has"]:
            check("%s says %r" % (case["name"], needle), needle in out, out[-400:])


def mission_file(proj, contract_rel):
    fm = {
        "schema": "athanor.mission/v1",
        "slug": "fixture",
        "goal": "fixture",
        "created_at": "2026-12-01T00:00:00+00:00",
        "status": "active",
        "features": [{"id": "F1", "name": "fixture", "status": "pending",
                      "contract": contract_rel}],
        "milestones": [{"id": "M1", "name": "fixture", "features": ["F1"],
                        "status": "pending"}],
    }
    path = proj / ".agent" / "memory" / "project" / "missions" / "2026-12-01-fixture.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("---\n" + yaml.safe_dump(fm, sort_keys=False) + "---\n\n# fixture\n",
                    encoding="utf-8")
    return path


def checkpoint(proj, mission):
    done = subprocess.run(
        [sys.executable, str(MISSION_PY), "checkpoint", str(mission), "--feature", "F1",
         "--status", "in_progress", "--ignore-quota"],
        capture_output=True, text=True, timeout=60, cwd=str(proj))
    return done.returncode, done.stdout + done.stderr


def part_checkpoint():
    for name, checks, expect_ok in (
            ("proxy", ["test -f README.md", "grep -q x README.md"], False),
            ("behaviour", ["python3 execution/contract.py --help"], True)):
        proj = WORK / ("proj-" + name)
        golden = proj / GOLDEN_REL
        golden.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(CASES, golden)
        contract_rel = ".agent/memory/project/specs/fixture/contract.yaml"
        (proj / contract_rel).parent.mkdir(parents=True, exist_ok=True)
        (proj / contract_rel).write_text(contract_body("fixture", checks), encoding="utf-8")
        mission = mission_file(proj, contract_rel)
        before = mission.read_text(encoding="utf-8")
        rc, out = checkpoint(proj, mission)
        after = mission.read_text(encoding="utf-8")
        if expect_ok:
            check("checkpoint %s starts" % name, rc == 0, "rc=%d out=%s" % (rc, out[-400:]))
            check("checkpoint %s marks in_progress" % name, "in_progress" in after)
        else:
            check("checkpoint %s refused" % name, rc != 0, "rc=%d out=%s" % (rc, out[-400:]))
            check("checkpoint %s explains" % name, "no behavioural assertion" in out, out[-400:])
            check("checkpoint %s leaves mission unchanged" % name, before == after)


def main():
    if WORK.exists():
        shutil.rmtree(WORK)
    WORK.mkdir(parents=True)
    try:
        part_validate()
        part_checkpoint()
    finally:
        shutil.rmtree(WORK, ignore_errors=True)
    print("%d failure(s)" % len(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
