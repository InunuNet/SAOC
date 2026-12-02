#!/usr/bin/env python3
"""update_template.py names no-update pins that are stale or unused.

Golden: .agent/memory/project/specs/sizing-pins-rules/goldens/f2-pin-report.md
UnitTest drives pin_report() on small fixture trees. ScaffoldTest scaffolds a real project
with init.sh and runs its own updater in --dry-run against this checkout.
"""
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SANDBOX = REPO / ".tmp" / "sandbox" / "pin-report-test"
sys.path.insert(0, str(REPO / "execution"))

MANIFEST = {"paths": [
    {"path": "execution/a.py", "category": "HARNESS"},
    {"path": "execution/hooks/", "category": "HARNESS"},
    {"path": ".agent/skills/", "category": "HARNESS"},
    {"path": ".claude/settings.json", "category": "MERGE", "strategy": "json_deep_merge"},
    {"path": "CLAUDE.md", "category": "DERIVED"},
    {"path": ".agent/memory/", "category": "WORKSPACE"},
]}
SOURCE_FILES = {
    "execution/a.py": "a = 2\n",
    "execution/hooks/same.sh": "echo same\n",
    "execution/hooks/changed.sh": "echo upstream\n",
    "execution/hooks/absent.sh": "echo absent\n",
    ".agent/skills/s.md": "# skill\n",
    ".claude/settings.json": "{}\n",
    "CLAUDE.md": "# clone\n",
}
PROJECT_FILES = dict(SOURCE_FILES)
PROJECT_FILES["execution/hooks/changed.sh"] = "echo local edit\n"
del PROJECT_FILES["execution/hooks/absent.sh"]


def write_tree(root, files):
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))


class UnitTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import update_template
        cls.ut = update_template
        cls.root = SANDBOX / "unit"
        if cls.root.exists():
            shutil.rmtree(cls.root)
        cls.source = cls.root / "source"
        cls.project = cls.root / "project"
        write_tree(cls.source, SOURCE_FILES)
        write_tree(cls.project, PROJECT_FILES)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def report(self, patterns):
        return self.ut.pin_report(patterns, MANIFEST, self.source, self.project)

    def test_identical_pinned_file_is_stale(self):
        self.assertEqual(self.report(["execution/a.py"]), [
            "  PIN STALE   execution/a.py: identical to the harness copy -- the pin protects "
            "nothing and holds back later updates; remove 'execution/a.py' from .agent/no-update"])

    def test_differing_pinned_file_is_a_real_pin(self):
        self.assertEqual(self.report(["execution/hooks/changed.sh"]), [])

    def test_pattern_matching_nothing_delivered_is_unused(self):
        self.assertEqual(self.report(["template/execution/contract.py"]), [
            "  PIN UNUSED  template/execution/contract.py: matches no file the harness delivers "
            "-- remove it from .agent/no-update"])

    def test_merge_path_pin_is_used_and_silent(self):
        self.assertEqual(self.report([".claude/settings.json"]), [])

    def test_derived_and_workspace_paths_are_not_deliverable(self):
        lines = self.report(["CLAUDE.md", ".agent/memory/"])
        self.assertEqual(len(lines), 2, lines)
        self.assertTrue(lines[0].startswith("  PIN UNUSED  CLAUDE.md: "))
        self.assertTrue(lines[1].startswith("  PIN UNUSED  .agent/memory/: "))

    def test_directory_pin_reports_each_identical_file(self):
        lines = self.report([".agent/skills/"])
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].startswith("  PIN STALE   .agent/skills/s.md: "))
        self.assertTrue(lines[0].endswith("remove '.agent/skills/' from .agent/no-update"))

    def test_glob_reports_only_the_identical_files_sorted(self):
        lines = self.report(["execution/hooks/*.sh"])
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].startswith("  PIN STALE   execution/hooks/same.sh: "))

    def test_pinned_key_with_no_project_file_is_silent(self):
        self.assertEqual(self.report(["execution/hooks/absent.sh"]), [])

    def test_duplicate_patterns_are_reported_once(self):
        lines = self.report(["execution/a.py", "template/x.py", "execution/a.py", "template/x.py"])
        self.assertEqual(len(lines), 2, lines)
        self.assertTrue(lines[0].startswith("  PIN STALE   execution/a.py: "))
        self.assertTrue(lines[1].startswith("  PIN UNUSED  template/x.py: "))

    def test_key_is_reported_under_the_first_pattern_only(self):
        lines = self.report(["execution/hooks/same.sh", "execution/hooks/*.sh"])
        self.assertEqual(len(lines), 1, lines)
        self.assertTrue(lines[0].endswith("remove 'execution/hooks/same.sh' from .agent/no-update"))

    def test_patterns_keep_file_order(self):
        lines = self.report(["template/z.py", "execution/a.py"])
        self.assertTrue(lines[0].startswith("  PIN UNUSED  template/z.py"))
        self.assertTrue(lines[1].startswith("  PIN STALE   execution/a.py"))

    def test_empty_pattern_list_reports_nothing(self):
        self.assertEqual(self.report([]), [])

    def test_missing_source_tree_does_not_raise(self):
        lines = self.ut.pin_report(["execution/a.py"], MANIFEST, self.root / "nowhere", self.project)
        self.assertEqual(lines, [])

    def test_report_writes_nothing(self):
        before = sorted(str(p) for p in self.root.rglob("*"))
        self.report(["execution/a.py", "template/x.py", ".agent/skills/"])
        self.assertEqual(sorted(str(p) for p in self.root.rglob("*")), before)

    def test_template_twin_is_identical(self):
        mine = (REPO / "execution" / "update_template.py").read_bytes()
        self.assertEqual(mine, (REPO / "template" / "execution" / "update_template.py").read_bytes())


def bash_exe():
    return shutil.which("bash") or "bash"


class ScaffoldTest(unittest.TestCase):
    """One real project: scaffold, pin three paths, dry-run its own updater."""

    @classmethod
    def setUpClass(cls):
        cls.root = SANDBOX / "scaffold"
        if cls.root.exists():
            shutil.rmtree(cls.root)
        cls.root.mkdir(parents=True)
        cls.ws = cls.root / "PinReportWS"
        proc = subprocess.run(
            [bash_exe(), str(REPO / "init.sh"), "--path", str(cls.ws), "--name", "PinReportWS",
             "--no-pulse"],
            cwd=str(REPO), capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=450)
        if proc.returncode != 0:
            raise RuntimeError("init.sh failed:\n" + proc.stdout[-2000:] + proc.stderr[-2000:])
        (cls.ws / ".agent" / "no-update").write_text(
            "# test pins\nexecution/contract.py\nexecution/no_such_script.py\n"
            "execution/brain.py\n", encoding="utf-8")
        with open(cls.ws / "execution" / "brain.py", "a", encoding="utf-8") as handle:
            handle.write("\n# local edit that makes this a real pin\n")
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        cls.proc = subprocess.run(
            [sys.executable, "execution/update_template.py", "--dry-run", "--source", str(REPO)],
            cwd=str(cls.ws), env=env, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=450)
        cls.out = cls.proc.stdout.splitlines()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def test_run_did_not_crash(self):
        self.assertNotIn("Traceback", self.proc.stdout + self.proc.stderr)
        self.assertNotIn("pin report skipped", self.proc.stdout)

    def test_identical_pinned_file_is_named_stale(self):
        hits = [line for line in self.out if line.startswith("  PIN STALE   execution/contract.py: ")]
        self.assertEqual(len(hits), 1, self.proc.stdout[-3000:])

    def test_pin_on_an_undelivered_path_is_named_unused(self):
        hits = [line for line in self.out
                if line.startswith("  PIN UNUSED  execution/no_such_script.py: ")]
        self.assertEqual(len(hits), 1, self.proc.stdout[-3000:])

    def test_real_pin_is_not_reported(self):
        self.assertFalse([line for line in self.out
                          if "PIN STALE" in line and "execution/brain.py" in line])
        self.assertFalse([line for line in self.out
                          if "PIN UNUSED" in line and "execution/brain.py" in line])

    def test_summary_counts_the_report(self):
        stale = [line for line in self.out if line.strip().startswith("pins_stale:")]
        unused = [line for line in self.out if line.strip().startswith("pins_unused:")]
        self.assertEqual([line.split(":")[1].strip() for line in stale], ["1"], self.proc.stdout[-3000:])
        self.assertEqual([line.split(":")[1].strip() for line in unused], ["1"], self.proc.stdout[-3000:])

    def test_dry_run_changed_no_pinned_file(self):
        self.assertIn("local edit that makes this a real pin",
                      (self.ws / "execution" / "brain.py").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
