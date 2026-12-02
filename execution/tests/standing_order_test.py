#!/usr/bin/env python3
"""Standing order and /self-review: the behaviour in
.agent/memory/project/specs/standing-order-self-review/goldens/behaviour.md.

Run: python3 execution/tests/standing_order_test.py
"""
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EXEC = ROOT / "execution"
SANDBOX = ROOT / ".tmp" / "sandbox" / "standing-order"
sys.path.insert(0, str(EXEC))

import boot_panel  # noqa: E402
import onboard_headless  # noqa: E402

DEFAULT = ("With no other steer, take the top open item in "
           ".agent/memory/project/backlog.md. When it has no open item, run "
           "/self-review and start on its first finding.")
HEADING = "## No other steer"
GOALS_REL = Path(".agent") / "memory" / "project" / "goals.md"
SKILL = ROOT / ".agent" / "skills" / "self-review.md"
SKILL_TWIN = ROOT / "template" / ".agent" / "skills" / "self-review.md"


def fresh(name):
    path = SANDBOX / name
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)
    return path


def write_goals(root, text):
    path = root / GOALS_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))
    return path


def section_body(text):
    """Body of the standing-order section, stripped; None when absent."""
    lines = text.split("\n")
    if HEADING not in lines:
        return None
    start = lines.index(HEADING) + 1
    body = []
    for line in lines[start:]:
        if line.startswith("## "):
            break
        body.append(line)
    return "\n".join(body).strip()


class DefaultText(unittest.TestCase):
    def test_constant_is_the_golden_line(self):
        self.assertEqual(boot_panel.STANDING_ORDER_DEFAULT, DEFAULT)

    def test_text_is_defined_once(self):
        needle = "With no other steer, take the top open item"
        holders = [p.name for p in sorted(EXEC.glob("*.py"))
                   if needle in p.read_text(encoding="utf-8")]
        self.assertEqual(holders, ["onboard_headless.py"])

    def test_writer_owns_it_and_never_imports_the_panel(self):
        self.assertEqual(onboard_headless.STANDING_ORDER_DEFAULT, DEFAULT)
        source = (EXEC / "onboard_headless.py").read_text(encoding="utf-8")
        self.assertNotIn("boot_panel", source)
        proc = subprocess.run(
            [sys.executable, "-c",
             "import sys; sys.path.insert(0, sys.argv[1]); import onboard_headless; "
             "print('boot_panel' in sys.modules, 'pydeps' in sys.modules)", str(EXEC)],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.stdout.strip(), "False False", proc.stderr)

    def test_panel_survives_a_writer_without_the_constant(self):
        # An older onboard_headless (no constant) is simulated by pre-seeding
        # sys.modules with an empty module of that name.
        code = ("import sys, types; sys.path.insert(0, sys.argv[1]); "
                "sys.modules['onboard_headless'] = types.ModuleType('onboard_headless'); "
                "import boot_panel as b; "
                "print(b.STANDING_ORDER_DEFAULT); "
                "print([l for l in b.render_compact({}) if l.startswith('no other steer')]); "
                "print(b.render_compact({'standing_order': 'Do X.'})"
                ".count('no other steer: Do X.'))")
        proc = subprocess.run([sys.executable, "-c", code, str(EXEC)],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.stdout.split("\n")[:3], ["None", "[]", "1"], proc.stderr)


class PatchStandingOrder(unittest.TestCase):
    def test_appends_default_when_section_missing(self):
        root = fresh("append")
        before = "# Goals\n\n## Mission\n\nShip the site.\n\n## Scale\n\nTwo weeks.\n"
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals))
        after = goals.read_text(encoding="utf-8")
        self.assertTrue(after.startswith(before.rstrip("\n")))
        self.assertEqual(section_body(after), DEFAULT)
        self.assertTrue(after.endswith("\n"))

    def test_creates_file_when_missing(self):
        root = fresh("nofile")
        goals = root / GOALS_REL
        goals.parent.mkdir(parents=True)
        onboard_headless.patch_standing_order(str(goals))
        self.assertEqual(section_body(goals.read_text(encoding="utf-8")), DEFAULT)

    def test_existing_body_is_kept_byte_for_byte(self):
        root = fresh("keep")
        before = ("# Goals\n\n## Mission\n\nShip the site.\n\n" + HEADING +
                  "\n\nPrefer checkout bugs over everything else.\nSecond line.\n\n"
                  "## Direction\n\n- Track A\n")
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals))
        self.assertEqual(goals.read_bytes(), before.encode("utf-8"))

    def test_blank_body_gets_the_default(self):
        root = fresh("blank")
        before = "# Goals\n\n" + HEADING + "\n\n   \n\n## Direction\n\n- Track A\n"
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals))
        after = goals.read_text(encoding="utf-8")
        self.assertEqual(section_body(after), DEFAULT)
        self.assertIn("## Direction\n\n- Track A\n", after)

    def test_given_text_replaces_an_existing_body(self):
        root = fresh("replace")
        before = ("# Goals\n\n## Mission\n\nShip the site.\n\n" + HEADING +
                  "\n\nOld order.\n\n## Direction\n\n- Track A\n")
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals), "  Fix flaky tests first.  ")
        after = goals.read_text(encoding="utf-8")
        self.assertEqual(section_body(after), "Fix flaky tests first.")
        self.assertNotIn("Old order.", after)
        self.assertIn("## Mission\n\nShip the site.\n", after)
        self.assertIn("## Direction\n\n- Track A\n", after)

    def test_blank_text_behaves_like_omitted(self):
        root = fresh("blanktext")
        before = "# Goals\n\n" + HEADING + "\n\nKeep me.\n"
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals), "   ")
        self.assertEqual(goals.read_bytes(), before.encode("utf-8"))

    def test_non_ascii_survives(self):
        root = fresh("utf8")
        before = "# Goals\n\n## Mission\n\nCafé – naïve résumé ✓\n"
        goals = write_goals(root, before)
        onboard_headless.patch_standing_order(str(goals))
        self.assertIn("Café – naïve résumé ✓", goals.read_text(encoding="utf-8"))


class WriterCli(unittest.TestCase):
    def test_flag_is_on_the_parser(self):
        args = onboard_headless.build_parser().parse_args(
            ["--role", "r", "--mission", "m", "--standing-order", "x"])
        self.assertEqual(args.standing_order, "x")

    def test_newline_in_flag_exits_before_any_write(self):
        root = fresh("cli-newline")
        proc = subprocess.run(
            [sys.executable, str(EXEC / "onboard_headless.py"),
             "--project-name", "Demo", "--role", "Maintainer",
             "--mission", "Ship it", "--standing-order", "line one\nline two"],
            cwd=str(root), capture_output=True, text=True, timeout=60)
        self.assertNotEqual(proc.returncode, 0)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual(sorted(p.name for p in root.iterdir()), [])


class PanelReader(unittest.TestCase):
    def test_default_when_file_missing(self):
        root = fresh("read-nofile")
        self.assertEqual(boot_panel._read_standing_order(root), DEFAULT)

    def test_default_when_section_missing(self):
        root = fresh("read-nosection")
        write_goals(root, "# Goals\n\n## Mission\n\nShip the site.\n")
        self.assertEqual(boot_panel._read_standing_order(root), DEFAULT)

    def test_default_when_section_blank(self):
        root = fresh("read-blank")
        write_goals(root, "# Goals\n\n" + HEADING + "\n\n\n## Direction\n\nTrack A\n")
        self.assertEqual(boot_panel._read_standing_order(root), DEFAULT)

    def test_first_non_empty_line_of_the_section(self):
        root = fresh("read-line")
        write_goals(root, "# Goals\n\n## Mission\n\nShip the site.\n\n" + HEADING +
                    "\n\n   Prefer checkout bugs.  \nSecond line.\n\n## Direction\n\nTrack A\n")
        self.assertEqual(boot_panel._read_standing_order(root), "Prefer checkout bugs.")

    def test_invalid_utf8_never_raises(self):
        root = fresh("read-bytes")
        path = root / GOALS_REL
        path.parent.mkdir(parents=True)
        path.write_bytes(b"# Goals\n\n\xff\xfe broken\n")
        self.assertEqual(boot_panel._read_standing_order(root), DEFAULT)


class PanelRender(unittest.TestCase):
    IDLE = {"mission": {"slug": None, "path": None, "checkpoint": None, "status": None},
            "backlog": {"top": ["item one"]}, "standing_order": "Prefer checkout bugs."}
    ACTIVE = {"mission": {"slug": "m", "path": ".agent/memory/project/missions/m.md",
                          "checkpoint": "M1/F1", "status": "active"},
              "backlog": {"top": ["item one"]}, "standing_order": "Prefer checkout bugs."}

    def test_compact_shows_the_line_after_backlog_when_idle(self):
        lines = boot_panel.render_compact(dict(self.IDLE))
        index = [i for i, line in enumerate(lines) if line.startswith("backlog: ")]
        self.assertEqual(len(index), 1)
        self.assertEqual(lines[index[0] + 1], "no other steer: Prefer checkout bugs.")

    def test_compact_hides_the_line_when_a_mission_is_active(self):
        lines = boot_panel.render_compact(dict(self.ACTIVE))
        self.assertEqual([l for l in lines if l.startswith("no other steer")], [])

    def test_compact_uses_default_for_an_older_document(self):
        doc = {"mission": {"path": None}, "backlog": {"top": []}}
        lines = boot_panel.render_compact(doc)
        self.assertIn("no other steer: " + DEFAULT, lines)
        self.assertNotIn("None", "\n".join(l for l in lines if l.startswith("no other steer")))

    def test_compact_without_mission_key_counts_as_idle(self):
        lines = boot_panel.render_compact({})
        self.assertIn("no other steer: " + DEFAULT, lines)

    def test_report_shows_the_line_in_the_backlog_section(self):
        lines = boot_panel.render_report(dict(self.IDLE))
        start = lines.index("── BACKLOG (top P0/P1) ──")
        end = lines.index("── CHECKS ──")
        self.assertIn("no other steer: Prefer checkout bugs.", lines[start:end])
        self.assertLess(lines.index("item one"),
                        lines.index("no other steer: Prefer checkout bugs."))

    def test_report_hides_the_line_when_a_mission_is_active(self):
        lines = boot_panel.render_report(dict(self.ACTIVE))
        self.assertEqual([l for l in lines if l.startswith("no other steer")], [])

    def test_collect_carries_the_key(self):
        root = fresh("collect")
        write_goals(root, "# Goals\n\n" + HEADING + "\n\nPrefer checkout bugs.\n")
        doc = boot_panel.collect(root)
        self.assertEqual(doc.get("standing_order"), "Prefer checkout bugs.")


class Skill(unittest.TestCase):
    def test_skill_and_twin_exist_and_match(self):
        self.assertTrue(SKILL.is_file())
        self.assertEqual(SKILL.read_bytes(), SKILL_TWIN.read_bytes())

    def test_frontmatter_and_length(self):
        text = SKILL.read_text(encoding="utf-8")
        lines = text.split("\n")
        self.assertEqual(lines[0], "---")
        close = lines.index("---", 1)
        front = [l for l in lines[1:close] if l.strip()]
        self.assertEqual(len(front), 1)
        self.assertTrue(front[0].startswith("description: "))
        self.assertIn("backlog", front[0].lower())
        body = [l for l in lines[close + 1:]]
        self.assertLessEqual(len(body), 61)

    def test_body_states_every_rule(self):
        text = SKILL.read_text(encoding="utf-8")
        for needle in ("HARNESS", ".agent/update-manifest.yaml", "test_cmd",
                       "python3 execution/test_cmd.py ensure", "path:line",
                       "unverified", "## Mission", "at most 10",
                       ".agent/memory/project/backlog.md", "## TODO",
                       "(self-review YYYY-MM-DD, P", "repro:", "@analyst"):
            self.assertIn(needle, text, needle)

    def test_derived_claude_skill_matches_source(self):
        derived = ROOT / ".claude" / "skills" / "self-review" / "SKILL.md"
        self.assertTrue(derived.is_file())
        self.assertIn("(self-review YYYY-MM-DD, P", derived.read_text(encoding="utf-8"))


class Reference(unittest.TestCase):
    def test_agent_reference_names_both(self):
        text = (ROOT / "docs" / "harness" / "AGENT_REFERENCE.md").read_text(encoding="utf-8")
        self.assertIn("/self-review", text)
        self.assertIn(HEADING, text)


if __name__ == "__main__":
    unittest.main(verbosity=1)
