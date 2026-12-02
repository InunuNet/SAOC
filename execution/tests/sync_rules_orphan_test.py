#!/usr/bin/env python3
"""sync_rules.sh keeps a copy of every rule it removes from a derived folder and says so.

Golden: .agent/memory/project/specs/sizing-pins-rules/goldens/f3-rule-rescue.md
Each test builds a small fixture project and runs the real script inside it, once with the
host's tools and once with rsync hidden (the Git Bash case).
"""
import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "execution" / "sync_rules.sh"
SANDBOX = REPO / ".tmp" / "sandbox" / "sync-rules-orphan-test"
MARK = "sync_rules: removed "


def bash_exe():
    return shutil.which("bash") or "bash"


class OrphanCase(unittest.TestCase):
    hide_rsync = False

    def setUp(self):
        self.ws = SANDBOX / (type(self).__name__ + "-" + self.id().split(".")[-1])
        if self.ws.exists():
            shutil.rmtree(self.ws)
        self.put(".agent/rules/_core/alpha.md", "# alpha core\n")
        self.put(".agent/rules/_core/beta.md", "# beta core\n")
        self.put(".agent/rules/manifest.json", "{}\n")
        self.put(".agent/rules/claude/own.md", "# project rule for claude\n")
        self.put(".agent/providers/claude-code.json",
                 json.dumps({"provider": "claude-code", "rules_dir": ".claude/rules"}))
        self.put(".agent/providers/grok-cli.json",
                 json.dumps({"provider": "grok-cli", "rules_dir": ".grok/rules"}))
        self.put(".agent/providers/codex.json", json.dumps({"provider": "codex"}))

    def tearDown(self):
        shutil.rmtree(self.ws, ignore_errors=True)

    def put(self, rel, text):
        path = self.ws / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(text.encode("utf-8"))

    def read(self, rel):
        return (self.ws / rel).read_bytes().decode("utf-8")

    def sync(self):
        env = dict(os.environ)
        if self.hide_rsync:
            shim = self.ws / "shim-bin"
            shim.mkdir(exist_ok=True)
            for tool in ("python3", "bash", "cp", "rm", "mkdir", "ls", "tr", "basename", "cat",
                         "dirname", "mv", "env", "sh"):
                found = shutil.which(tool)
                if found and not (shim / tool).exists():
                    os.symlink(found, shim / tool)
            env["PATH"] = str(shim)
        return subprocess.run([bash_exe(), str(SCRIPT)], cwd=str(self.ws), env=env,
                              capture_output=True, text=True, encoding="utf-8", timeout=120)

    def warnings(self, result):
        return [line for line in result.stdout.splitlines() if MARK in line]

    def test_clean_project_syncs_with_no_warning_and_no_removed_dir(self):
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.warnings(result), [])
        self.assertFalse((self.ws / ".agent/rules/_removed").exists())
        self.assertEqual(self.read(".claude/rules/alpha.md"), "# alpha core\n")
        self.assertEqual(self.read(".claude/rules/own.md"), "# project rule for claude\n")
        self.assertEqual(self.read(".grok/rules/beta.md"), "# beta core\n")
        self.assertFalse((self.ws / ".grok/rules/own.md").exists())
        self.assertIn("Rule sync complete", result.stdout)

    def test_orphan_is_copied_named_and_removed(self):
        self.put(".claude/rules/sweep-safety.md", "# never run parallel builds\n")
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.ws / ".claude/rules/sweep-safety.md").exists())
        self.assertEqual(self.read(".agent/rules/_removed/claude/sweep-safety.md"),
                         "# never run parallel builds\n")
        self.assertEqual(self.warnings(result), [
            "⚠️  sync_rules: removed .claude/rules/sweep-safety.md (not in .agent/rules/_core or "
            ".agent/rules/claude); copy kept at .agent/rules/_removed/claude/sweep-safety.md. "
            "A rule of your own belongs in .agent/rules/claude/sweep-safety.md."])

    def test_core_and_overlay_rules_are_never_orphans(self):
        self.sync()
        self.put(".claude/rules/extra.md", "# extra\n")
        result = self.sync()
        self.assertEqual(len(self.warnings(result)), 1, result.stdout)
        self.assertIn(".claude/rules/extra.md", self.warnings(result)[0])
        for name in ("alpha.md", "beta.md", "own.md"):
            self.assertTrue((self.ws / ".claude/rules" / name).exists(), name)

    def test_each_provider_keeps_its_own_copy(self):
        self.put(".grok/rules/grok-only.md", "# grok rule\n")
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.read(".agent/rules/_removed/grok/grok-only.md"), "# grok rule\n")
        warned = self.warnings(result)
        self.assertEqual(len(warned), 1, result.stdout)
        self.assertIn("removed .grok/rules/grok-only.md (not in .agent/rules/_core or .agent/rules/grok)",
                      warned[0])
        self.assertIn("belongs in .agent/rules/grok/grok-only.md.", warned[0])

    def test_second_run_is_quiet_and_removed_is_not_a_source(self):
        self.put(".claude/rules/mine.md", "# mine\n")
        self.sync()
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.warnings(result), [])
        self.assertFalse((self.ws / ".claude/rules/mine.md").exists())
        self.assertFalse((self.ws / ".grok/rules/mine.md").exists())
        self.assertEqual(self.read(".agent/rules/_removed/claude/mine.md"), "# mine\n")

    def test_newer_orphan_overwrites_the_older_copy(self):
        self.put(".claude/rules/mine.md", "# first\n")
        self.sync()
        self.put(".claude/rules/mine.md", "# second\n")
        result = self.sync()
        self.assertEqual(len(self.warnings(result)), 1)
        self.assertEqual(self.read(".agent/rules/_removed/claude/mine.md"), "# second\n")

    def test_retired_core_rule_is_removed_from_every_provider_with_a_copy(self):
        self.sync()
        (self.ws / ".agent/rules/_core/beta.md").unlink()
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.ws / ".claude/rules/beta.md").exists())
        self.assertFalse((self.ws / ".grok/rules/beta.md").exists())
        self.assertEqual(len(self.warnings(result)), 2, result.stdout)
        self.assertEqual(self.read(".agent/rules/_removed/grok/beta.md"), "# beta core\n")

    def test_non_markdown_files_are_left_alone(self):
        self.put(".claude/rules/notes.txt", "keep me\n")
        result = self.sync()
        self.assertEqual(self.warnings(result), [])
        self.assertEqual(self.read(".claude/rules/notes.txt"), "keep me\n")

    def test_file_name_with_a_space_is_handled(self):
        self.put(".claude/rules/my rule.md", "# spaced\n")
        result = self.sync()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.read(".agent/rules/_removed/claude/my rule.md"), "# spaced\n")
        self.assertFalse((self.ws / ".claude/rules/my rule.md").exists())


class OrphanWithoutRsync(OrphanCase):
    hide_rsync = True


class TwinTest(unittest.TestCase):
    def test_script_twin_is_identical(self):
        self.assertEqual(SCRIPT.read_bytes(),
                         (REPO / "template" / "execution" / "sync_rules.sh").read_bytes())

    def test_rule_twin_is_identical_and_names_the_overlay(self):
        rule = REPO / ".agent" / "rules" / "_core" / "athanor.md"
        twin = REPO / "template" / ".agent" / "rules" / "_core" / "athanor.md"
        self.assertEqual(rule.read_bytes(), twin.read_bytes())
        text = rule.read_text(encoding="utf-8")
        self.assertTrue(".agent/rules/claude/" in text, "rule does not name the overlay folder")
        self.assertTrue(".agent/rules/_removed/" in text, "rule does not name the kept copy")
        frontmatter = text.split("---", 2)[1]
        self.assertTrue('".claude/rules/**"' in frontmatter, "paths lacks .claude/rules/**")
        self.assertTrue('".agent/rules/**"' in frontmatter, "paths lacks .agent/rules/**")


if __name__ == "__main__":
    unittest.main()
