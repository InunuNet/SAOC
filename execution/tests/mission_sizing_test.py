#!/usr/bin/env python3
"""mission.py validate warns above five features and never fails on size.

Golden: .agent/memory/project/specs/sizing-pins-rules/goldens/f1-mission-sizing.md
"""
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MISSION = REPO / "execution" / "mission.py"
SANDBOX = REPO / ".tmp" / "sandbox" / "mission-sizing-test"
SKILL = REPO / ".agent" / "skills" / "write-contract.md"
DOC = REPO / "docs" / "harness" / "MISSION.md"
EXPECTED = ("  WARN: %d features (more than 5): a mission is one defect or one capability; "
            "split it into missions that each close in one session.")


def mission_text(count, status="pending"):
    features = "".join(
        "- id: F%d\n  name: feature %d\n  status: pending\n  spec: specs/x/contract-f%d.yaml\n"
        % (n, n, n) for n in range(1, count + 1))
    refs = "".join("  - F%d\n" % n for n in range(1, count + 1))
    return ("---\nschema: athanor.mission/v1\nslug: sizing-fixture\ngoal: A fixture mission\n"
            "created_at: '2026-12-02T00:00:00+00:00'\nstarted_at: null\nlast_active_at: null\n"
            "status: %s\nfeatures:\n%smilestones:\n- id: M1\n  name: one milestone\n  features:\n%s"
            "---\n\n# Mission: fixture\n" % (status, features, refs))


class SizingTest(unittest.TestCase):
    def setUp(self):
        self.dir = SANDBOX / self.id().split(".")[-1]
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.dir.mkdir(parents=True)

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def validate(self, text):
        path = self.dir / "2026-12-02-sizing-fixture.md"
        path.write_text(text, encoding="utf-8")
        return subprocess.run([sys.executable, str(MISSION), "validate", str(path)],
                              cwd=str(REPO), capture_output=True, text=True, encoding="utf-8",
                              timeout=60)

    def test_six_features_warn_and_stay_valid(self):
        result = self.validate(mission_text(6))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        lines = result.stdout.splitlines()
        self.assertTrue(any(line.startswith("Valid: ") for line in lines), result.stdout)
        self.assertEqual([line for line in lines if "WARN" in line], [EXPECTED % 6])

    def test_twelve_features_name_the_count(self):
        result = self.validate(mission_text(12))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(EXPECTED % 12, result.stdout.splitlines())

    def test_five_features_do_not_warn(self):
        result = self.validate(mission_text(5))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("WARN", result.stdout + result.stderr)

    def test_one_feature_does_not_warn(self):
        result = self.validate(mission_text(1))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("WARN", result.stdout + result.stderr)

    def test_invalid_mission_still_fails_without_a_sizing_line(self):
        result = self.validate(mission_text(7, status="nonsense"))
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("more than 5", result.stdout + result.stderr)

    def test_template_twin_is_identical(self):
        twin = REPO / "template" / "execution" / "mission.py"
        self.assertEqual(MISSION.read_bytes(), twin.read_bytes())


class GuidanceTest(unittest.TestCase):
    def test_write_contract_skill_has_the_sizing_section(self):
        text = SKILL.read_text(encoding="utf-8")
        self.assertTrue("## Mission sizing" in text, "skill has no Mission sizing section")
        section = text.split("## Mission sizing", 1)[1].split("\n## ", 1)[0]
        self.assertTrue("one defect or one capability" in section, section)
        self.assertTrue("5 features" in section, section)
        self.assertLessEqual(len([line for line in section.splitlines() if line.strip()]), 6)

    def test_mission_doc_states_the_limit(self):
        text = DOC.read_text(encoding="utf-8")
        self.assertTrue("one defect or one capability" in text, "MISSION.md lacks the sizing rule")
        self.assertTrue("5 features" in text, "MISSION.md lacks the 5-feature limit")


if __name__ == "__main__":
    unittest.main()
