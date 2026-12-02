#!/usr/bin/env python3
"""learned.py: the behaviour in
.agent/memory/project/specs/learned-groups/goldens/behaviour.md.

Run: python3 execution/tests/learned_test.py
"""
import datetime
import os
import shutil
import stat
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "execution" / "learned.py"
SANDBOX = ROOT / ".tmp" / "sandbox" / "learned-groups"
REL = Path(".agent") / "memory" / "project" / "learned.md"

BASE = (
    "# Learned Lessons\n"
    "\n"
    "Intro paragraph.\n"
    "\n"
    "## Process\n"
    "\n"
    "- **2026-11-01** Run the gate in the background.\n"
    "- Undated older entry.\n"
    "\n"
    "### Tool traps\n"
    "\n"
    "- **2026-11-02** Quote every glob.\n"
    "\n"
    "## Security\n"
    "\n"
    "```\n"
    "## Not a heading\n"
    "- not an entry of Process\n"
    "```\n"
    "- **2026-11-03** Never log a credential.\n"
)


def fresh(name, content=BASE):
    root = SANDBOX / name
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True)
    if content is not None:
        path = root / REL
        path.parent.mkdir(parents=True)
        path.write_bytes(content.encode("utf-8"))
    return root


def run(root, *args):
    return subprocess.run([sys.executable, str(SCRIPT), *args, "--root", str(root)],
                          capture_output=True, text=True, encoding="utf-8", timeout=60)


def read(root):
    return (root / REL).read_bytes().decode("utf-8")


def leftovers(root):
    return sorted(p.name for p in (root / REL).parent.iterdir() if p.name != "learned.md")


class Add(unittest.TestCase):
    def test_appends_as_last_entry_of_a_level2_group_before_nested_group(self):
        root = fresh("add-l2")
        proc = run(root, "add", "--group", "process", "--text", "  Split chained commands.  ",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("Process", proc.stdout)
        expected = BASE.replace(
            "- Undated older entry.\n",
            "- Undated older entry.\n- **2026-12-02** Split chained commands.\n")
        self.assertEqual(read(root), expected)
        self.assertEqual(leftovers(root), [])

    def test_appends_into_a_level3_group(self):
        root = fresh("add-l3")
        proc = run(root, "add", "--group", "TOOL TRAPS", "--text", "Never cd.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        expected = BASE.replace(
            "- **2026-11-02** Quote every glob.\n",
            "- **2026-11-02** Quote every glob.\n- **2026-12-02** Never cd.\n")
        self.assertEqual(read(root), expected)

    def test_appends_at_end_of_file_for_the_last_group(self):
        root = fresh("add-last")
        proc = run(root, "add", "--group", "Security", "--text", "Rotate leaked keys.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), BASE + "- **2026-12-02** Rotate leaked keys.\n")

    def test_fenced_heading_is_not_a_group(self):
        root = fresh("add-fence")
        proc = run(root, "add", "--group", "Not a heading", "--text", "X.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), BASE + "\n## Not a heading\n\n- **2026-12-02** X.\n")

    def test_new_group_is_appended_with_one_blank_line(self):
        for name, content in (("new-a", BASE), ("new-b", BASE + "\n\n\n"),
                              ("new-c", BASE.rstrip("\n"))):
            root = fresh(name, content)
            proc = run(root, "add", "--group", " Environment ", "--text", "Use Git Bash.",
                       "--date", "2026-12-02")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(read(root),
                             BASE + "\n## Environment\n\n- **2026-12-02** Use Git Bash.\n")

    def test_missing_file_is_created(self):
        root = fresh("add-nofile", None)
        proc = run(root, "add", "--group", "Process", "--text", "First lesson.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root),
                         "# Learned Lessons\n\n## Process\n\n- **2026-12-02** First lesson.\n")

    def test_default_date_is_today(self):
        root = fresh("add-today")
        before = datetime.date.today().isoformat()
        proc = run(root, "add", "--group", "Security", "--text", "Dated today.")
        after = datetime.date.today().isoformat()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        last = read(root).rstrip("\n").split("\n")[-1]
        self.assertIn(last, ("- **%s** Dated today." % before, "- **%s** Dated today." % after))

    def test_duplicate_in_group_writes_nothing(self):
        root = fresh("add-dup")
        for text in ("Run the gate in the background.", "Undated older entry."):
            proc = run(root, "add", "--group", "Process", "--text", text, "--date", "2026-12-02")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("already", proc.stdout.lower())
        self.assertEqual(read(root), BASE)

    def test_same_text_in_another_group_is_not_a_duplicate(self):
        root = fresh("add-notdup")
        proc = run(root, "add", "--group", "Security", "--text", "Quote every glob.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), BASE + "- **2026-12-02** Quote every glob.\n")

    def test_rejected_input_exits_2_and_writes_nothing(self):
        root = fresh("add-reject")
        cases = (
            ("Process", "   ", "2026-12-02"),
            ("Process", "two\nlines", "2026-12-02"),
            ("Process", "cr\rhere", "2026-12-02"),
            ("  ", "Text.", "2026-12-02"),
            ("## Process", "Text.", "2026-12-02"),
            ("Pro\ncess", "Text.", "2026-12-02"),
            ("Process", "Text.", "2026-02-30"),
            ("Process", "Text.", "02-12-2026"),
            ("Process", "Text.", "2026-12-2"),
        )
        for group, text, date in cases:
            proc = run(root, "add", "--group", group, "--text", text, "--date", date)
            self.assertEqual(proc.returncode, 2, (group, text, date, proc.stderr))
            self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual(read(root), BASE)
        self.assertEqual(leftovers(root), [])

    def test_bom_is_tolerated_and_dropped(self):
        root = fresh("add-bom", "﻿" + BASE)
        proc = run(root, "add", "--group", "Security", "--text", "After a BOM.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), BASE + "- **2026-12-02** After a BOM.\n")

    def test_non_ascii_survives(self):
        content = BASE.replace("Intro paragraph.", "Café – naïve résumé ✓")
        root = fresh("add-utf8", content)
        proc = run(root, "add", "--group", "Security", "--text", "Größe prüfen → ok.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), content + "- **2026-12-02** Größe prüfen → ok.\n")

    def test_first_matching_heading_wins(self):
        content = BASE + "\n## process\n\n- **2026-11-04** Second process group.\n"
        root = fresh("add-first", content)
        proc = run(root, "add", "--group", "Process", "--text", "Goes to the first.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), content.replace(
            "- Undated older entry.\n",
            "- Undated older entry.\n- **2026-12-02** Goes to the first.\n"))

    def test_empty_group_gets_its_first_entry(self):
        content = "# Learned Lessons\n\n## Process\n\n## Security\n\n- **2026-11-03** Kept.\n"
        root = fresh("add-empty", content)
        proc = run(root, "add", "--group", "Process", "--text", "First.", "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(read(root), "# Learned Lessons\n\n## Process\n\n- **2026-12-02** First.\n"
                                     "\n## Security\n\n- **2026-11-03** Kept.\n")

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlink_is_written_through(self):
        root = fresh("add-link", None)
        target = root / "real-learned.md"
        target.write_bytes(BASE.encode("utf-8"))
        link = root / REL
        link.parent.mkdir(parents=True)
        os.symlink(str(target), str(link))
        proc = run(root, "add", "--group", "Security", "--text", "Through the link.",
                   "--date", "2026-12-02")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(link.is_symlink())
        self.assertEqual(target.read_bytes().decode("utf-8"),
                         BASE + "- **2026-12-02** Through the link.\n")
        self.assertEqual(leftovers(root), [])

    @unittest.skipIf(os.name == "nt" or (hasattr(os, "geteuid") and os.geteuid() == 0),
                     "permission bits do not bind here")
    def test_unwritable_directory_exits_1_without_traceback(self):
        root = fresh("add-ro")
        folder = (root / REL).parent
        folder.chmod(stat.S_IRUSR | stat.S_IXUSR)
        try:
            proc = run(root, "add", "--group", "Security", "--text", "Cannot land.",
                       "--date", "2026-12-02")
        finally:
            folder.chmod(stat.S_IRWXU)
        self.assertEqual(proc.returncode, 1)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual(len(proc.stderr.strip().split("\n")), 1)
        self.assertEqual(read(root), BASE)
        self.assertEqual(leftovers(root), [])


class Groups(unittest.TestCase):
    def test_lists_groups_with_own_entry_counts(self):
        root = fresh("groups")
        proc = run(root, "groups")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "2\tProcess\n1\tTool traps\n1\tSecurity\n")

    def test_missing_file_exits_1(self):
        root = fresh("groups-nofile", None)
        proc = run(root, "groups")
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(proc.stdout, "")
        self.assertEqual(len(proc.stderr.strip().split("\n")), 1)


class Show(unittest.TestCase):
    def test_level2_group_includes_nested_groups(self):
        root = fresh("show-l2")
        proc = run(root, "show", "--group", "process")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        start = BASE.index("## Process")
        end = BASE.index("## Security")
        self.assertEqual(proc.stdout.rstrip("\n"), BASE[start:end].rstrip("\n"))

    def test_level3_group_stops_at_the_next_heading(self):
        root = fresh("show-l3")
        proc = run(root, "show", "--group", "Tool traps")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.rstrip("\n"),
                         "### Tool traps\n\n- **2026-11-02** Quote every glob.")

    def test_unknown_group_exits_1_and_names_the_groups(self):
        root = fresh("show-unknown")
        proc = run(root, "show", "--group", "Nope")
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(proc.stdout, "")
        for name in ("Process", "Tool traps", "Security"):
            self.assertIn(name, proc.stderr)


class Twin(unittest.TestCase):
    def test_template_twin_is_identical(self):
        twin = ROOT / "template" / "execution" / "learned.py"
        self.assertEqual(SCRIPT.read_bytes(), twin.read_bytes())


if __name__ == "__main__":
    unittest.main(verbosity=1)
