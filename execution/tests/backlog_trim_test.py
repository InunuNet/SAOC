#!/usr/bin/env python3
"""backlog_trim.py: whole items, full archive, one-line pointers and the line cap.

Golden: .agent/memory/project/specs/backlog-cap/goldens/behaviour.md
Every test runs the real script as a subprocess against a fixture backlog in a sandbox
directory, with a stand-in brain script that records (or refuses) each archive call.
"""
import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "execution" / "backlog_trim.py"
DOC = REPO / "docs" / "harness" / "backlog-hygiene.md"
SANDBOX = REPO / ".tmp" / "sandbox" / "backlog-trim-test"
POINTER = "→ [details](data/"

FAKE_BRAIN = '''import json, os, sys
if os.environ.get("FAKE_BRAIN_FAIL"):
    sys.exit(3)
with open(os.environ["FAKE_BRAIN_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\\n")
'''


class TrimCase(unittest.TestCase):
    def setUp(self):
        self.dir = SANDBOX / self.id().split(".")[-1]
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.dir.mkdir(parents=True)
        self.backlog = self.dir / "backlog.md"
        self.data = self.dir / "data"
        self.brain = self.dir / "fake_brain.py"
        self.brain.write_text(FAKE_BRAIN, encoding="utf-8")
        self.log = self.dir / "brain.log"

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_trim(self, text, env=None):
        self.backlog.write_bytes(text.encode("utf-8"))
        return self.rerun(env)

    def rerun(self, env=None):
        full = dict(os.environ)
        for key in ("BACKLOG_TRIM_MAX_LINES", "BACKLOG_TRIM_MAX_OPEN", "FAKE_BRAIN_FAIL"):
            full.pop(key, None)
        full.update({
            "BACKLOG_TRIM_PATH": str(self.backlog),
            "BACKLOG_TRIM_DATA_DIR": str(self.data),
            "ATHANOR_BRAIN_PY_PATH": str(self.brain),
            "FAKE_BRAIN_LOG": str(self.log),
            "PYTHONIOENCODING": "utf-8",
        })
        full.update(env or {})
        return subprocess.run([sys.executable, str(SCRIPT)], env=full, cwd=str(REPO),
                              capture_output=True, text=True, encoding="utf-8", timeout=60)

    def text(self):
        return self.backlog.read_bytes().decode("utf-8")

    def lines(self):
        return self.text().splitlines()

    def archived(self):
        if not self.log.exists():
            return []
        calls = [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]
        return [call[call.index("--summary") + 1] for call in calls]

    def sidecars(self):
        return sorted(self.data.glob("*.md")) if self.data.exists() else []


GAMMA = (
    "# Backlog\n"
    "\n"
    "## TODO\n"
    "\n"
    "- [ ] **beta** (P2): short item.\n"
    "- [x] **gamma**: closed item\n"
    "  with a continuation line.\n"
    "\n"
    "  And a paragraph after a blank line.\n"
    "- [ ] **delta**: another short item.\n"
    "\n"
    "## Notes\n"
    "\n"
    "Prose that must survive.\n"
)


class ItemTest(TrimCase):
    def test_closed_item_paragraph_is_archived_with_the_item(self):
        result = self.run_trim(GAMMA)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.archived(), [
            "BACKLOG ARCHIVE: **gamma**: closed item with a continuation line. "
            "And a paragraph after a blank line."])

    def test_no_line_of_a_closed_item_remains(self):
        self.run_trim(GAMMA)
        text = self.text()
        self.assertNotIn("gamma", text)
        self.assertNotIn("paragraph after a blank line", text)
        self.assertNotIn("continuation line", text)

    def test_neighbours_of_a_closed_item_stay_adjacent_and_intact(self):
        self.run_trim(GAMMA)
        lines = self.lines()
        at = lines.index("- [ ] **beta** (P2): short item.")
        self.assertEqual(lines[at + 1], "- [ ] **delta**: another short item.")
        self.assertIn("Prose that must survive.", lines)
        self.assertIn("## Notes", lines)

    def test_closed_item_at_end_of_file_takes_its_paragraph(self):
        text = "# Backlog\n\n- [ ] **keep**: stays.\n- [x] **last**: closed\n\n  trailing paragraph.\n"
        self.run_trim(text)
        self.assertEqual(self.archived(), ["BACKLOG ARCHIVE: **last**: closed trailing paragraph."])
        self.assertNotIn("trailing paragraph", self.text())
        self.assertIn("- [ ] **keep**: stays.", self.lines())

    def test_blank_run_before_column_zero_text_is_not_part_of_the_item(self):
        text = "# Backlog\n\n- [x] **done**: closed\n\nProse at column zero.\n- [ ] **open**: stays.\n"
        self.run_trim(text)
        self.assertEqual(self.archived(), ["BACKLOG ARCHIVE: **done**: closed"])
        self.assertIn("Prose at column zero.", self.lines())
        self.assertIn("- [ ] **open**: stays.", self.lines())

    def test_short_open_item_with_paragraph_is_left_as_written(self):
        item = ("- [ ] **alpha**: short open item\n"
                "  continuation.\n"
                "\n"
                "  Paragraph that belongs to alpha.\n")
        text = "# Backlog\n\n" + item + "- [ ] **beta**: next.\n"
        result = self.run_trim(text)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(item + "- [ ] **beta**: next.\n", self.text())
        self.assertEqual(self.sidecars(), [])

    def test_column_zero_wrapped_continuation_stays_in_place(self):
        text = ("# Backlog\n\n- [ ] **delta**: wrapped by hand\n"
                "because the writer did not indent.\n- [ ] **next**: item.\n")
        self.run_trim(text)
        lines = self.lines()
        at = lines.index("- [ ] **delta**: wrapped by hand")
        self.assertEqual(lines[at + 1], "because the writer did not indent.")
        self.assertEqual(lines[at + 2], "- [ ] **next**: item.")

    def test_failed_archive_leaves_the_backlog_byte_identical(self):
        self.backlog.write_bytes(GAMMA.encode("utf-8"))
        before = self.backlog.read_bytes()
        result = self.rerun({"FAKE_BRAIN_FAIL": "1"})
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.backlog.read_bytes(), before)


LONG_TAIL = "detail " * 45  # 315 characters: past the 280 limit on its own.
LONG = (
    "# Backlog\n"
    "\n"
    "- [ ] **alpha** (P1): first line of a long item that wraps\n"
    "  onto a second line before its first sentence ends. Second sentence here.\n"
    "  " + LONG_TAIL.strip() + "\n"
    "\n"
    "  A later paragraph that still belongs to alpha.\n"
    "- [ ] **beta** (P2): short item.\n"
)


class PointerTest(TrimCase):
    def pointer_lines(self):
        return [line for line in self.lines() if POINTER in line]

    def test_over_length_item_becomes_exactly_one_pointer_line(self):
        result = self.run_trim(LONG)
        self.assertEqual(result.returncode, 0, result.stderr)
        pointers = self.pointer_lines()
        self.assertEqual(len(pointers), 1, self.text())
        self.assertTrue(pointers[0].startswith("- [ ] **alpha** (P1): first line of a long item"))
        self.assertTrue(pointers[0].rstrip().endswith(".md)"))

    def test_pointer_title_is_whitespace_collapsed_and_cut_to_80(self):
        self.run_trim(LONG)
        pointer = self.pointer_lines()[0]
        title = pointer[len("- [ ] "):pointer.index(" " + POINTER)]
        body = ("**alpha** (P1): first line of a long item that wraps onto a second line "
                "before its first sentence ends")
        self.assertEqual(title, body[:80] + "…")

    def test_short_first_sentence_is_the_whole_title(self):
        text = ("# Backlog\n\n- [ ] **tiny**: short\n  sentence. " + LONG_TAIL.strip() + "\n")
        self.run_trim(text)
        pointer = self.pointer_lines()[0]
        self.assertTrue(pointer.startswith("- [ ] **tiny**: short sentence " + POINTER), pointer)

    def test_no_line_of_the_extracted_item_remains(self):
        self.run_trim(LONG)
        text = self.text()
        self.assertNotIn("later paragraph", text)
        self.assertNotIn("Second sentence here", text)
        lines = self.lines()
        at = lines.index(self.pointer_lines()[0])
        self.assertEqual(lines[at + 1], "- [ ] **beta** (P2): short item.")

    def test_sidecar_holds_the_full_body_with_the_paragraph(self):
        self.run_trim(LONG)
        sidecars = self.sidecars()
        self.assertEqual(len(sidecars), 1)
        body = sidecars[0].read_text(encoding="utf-8")
        self.assertIn("first line of a long item that wraps", body)
        self.assertIn("Second sentence here.", body)
        self.assertIn("A later paragraph that still belongs to alpha.", body)
        self.assertIn("data/" + sidecars[0].name + ")", self.pointer_lines()[0])

    def test_item_that_already_points_to_a_sidecar_is_not_extracted_again(self):
        text = ("# Backlog\n\n- [ ] **done-before** → [details](data/done-before.md). "
                + LONG_TAIL.strip() + "\n")
        self.run_trim(text)
        self.assertEqual(self.sidecars(), [])
        self.assertIn(LONG_TAIL.strip(), self.text())


def item(n, extra_lines=3):
    head = "- [ ] **item%02d** (P2): summary of item %02d\n" % (n, n)
    return head + "".join("  detail %d for %02d\n" % (k, n) for k in range(extra_lines))


def many(count, extra_lines=3):
    return "# Backlog\n\n## TODO\n\n" + "".join(item(n, extra_lines) for n in range(1, count + 1))


class CapTest(TrimCase):
    def pointer_ids(self):
        return [line[len("- [ ] **"):len("- [ ] **item00")] for line in self.lines()
                if line.startswith("- [ ] **item") and POINTER in line]

    def assert_all_items_present(self, count):
        heads = [line for line in self.lines() if line.startswith("- [ ] **item")]
        self.assertEqual(len(heads), count, self.text())
        for n in range(1, count + 1):
            self.assertTrue(any(h.startswith("- [ ] **item%02d** (P2): summary of item %02d" % (n, n))
                                for h in heads), "item%02d missing" % n)

    def test_default_cap_extracts_until_the_file_fits(self):
        result = self.run_trim(many(30))  # 124 lines before the header line
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLessEqual(len(self.lines()), 100)
        self.assertNotIn("WARN: backlog is", result.stdout)
        self.assert_all_items_present(30)

    def test_cap_extracts_no_more_than_needed_earliest_first(self):
        self.run_trim(many(30))
        pointers = self.pointer_ids()
        self.assertGreater(len(pointers), 0)
        self.assertEqual(pointers, ["item%02d" % n for n in range(1, len(pointers) + 1)])
        # One extraction fewer (3 lines back) would not have fitted.
        self.assertGreater(len(self.lines()) + 3, 100)

    def test_cap_extraction_writes_the_body_to_a_sidecar(self):
        self.run_trim(many(30))
        first = [line for line in self.lines() if line.startswith("- [ ] **item01**")][0]
        name = first[first.index(POINTER) + len(POINTER):].rstrip(")\n")
        body = (self.data / name).read_text(encoding="utf-8")
        for k in range(3):
            self.assertIn("detail %d for 01" % k, body)
        # The one-line title may quote the start of the body; no body LINE may remain.
        for k in range(3):
            self.assertNotIn("  detail %d for 01" % k, self.lines())

    def test_largest_item_goes_first(self):
        text = ("# Backlog\n\n## TODO\n\n" + "".join(item(n, 1) for n in range(1, 11))
                + item(11, 9) + "".join(item(n, 1) for n in range(12, 16)))
        # 4 + 20 + 10 + 8 = 42 lines, 43 with the header. Cap 36: the 10-line item alone fits it.
        result = self.run_trim(text, {"BACKLOG_TRIM_MAX_LINES": "36"})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.pointer_ids(), ["item11"])
        self.assertLessEqual(len(self.lines()), 36)
        self.assert_all_items_present(15)

    def test_file_within_the_cap_is_not_extracted(self):
        text = many(5)
        result = self.run_trim(text)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sidecars(), [])
        self.assertIn("".join(item(n) for n in range(1, 6)), self.text())
        self.assertNotIn("WARN: backlog is", result.stdout)

    def test_one_line_items_over_the_cap_warn_and_stay(self):
        result = self.run_trim(many(150, 0), {"BACKLOG_TRIM_MAX_OPEN": "500"})
        self.assertEqual(result.returncode, 0, result.stderr)
        warns = [line for line in result.stdout.splitlines() if line.startswith("WARN: backlog is ")]
        self.assertEqual(len(warns), 1, result.stdout)
        self.assertIn("%d lines (cap 100)" % len(self.lines()), warns[0])
        self.assert_all_items_present(150)
        self.assertEqual(self.sidecars(), [])

    def test_env_override_sets_the_cap(self):
        result = self.run_trim(many(10), {"BACKLOG_TRIM_MAX_LINES": "20"})  # 45 lines
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLessEqual(len(self.lines()), 20, self.text())
        self.assert_all_items_present(10)

    def test_invalid_cap_values_fall_back_to_100(self):
        for value in ("abc", "0", "-5", ""):
            with self.subTest(value=value):
                if self.data.exists():
                    shutil.rmtree(self.data)
                result = self.run_trim(many(30), {"BACKLOG_TRIM_MAX_LINES": value})
                self.assertEqual(result.returncode, 0, result.stderr)
                count = len(self.lines())
                self.assertLessEqual(count, 100)
                self.assertGreater(count + 3, 100)

    def test_headings_prose_and_one_line_items_are_untouched_by_the_cap(self):
        text = (many(30) + "- [ ] **single**: a one-line item.\n\n## Waiting\n\n"
                "Prose under a heading.\n  indented prose line.\n")
        self.run_trim(text)
        lines = self.lines()
        for expected in ("## TODO", "## Waiting", "Prose under a heading.",
                         "  indented prose line.", "- [ ] **single**: a one-line item."):
            self.assertIn(expected, lines)

    def test_multi_line_item_with_a_pointer_is_not_a_cap_candidate(self):
        kept = ("- [ ] **kept** → [details](data/kept.md)\n"
                "  note one\n  note two\n  note three\n  note four\n")
        self.run_trim("# Backlog\n\n## TODO\n\n" + kept + "".join(item(n) for n in range(1, 31)))
        self.assertIn(kept, self.text())

    def test_second_run_changes_nothing(self):
        self.run_trim(many(30))
        first = self.backlog.read_bytes()
        sidecars = [p.name for p in self.sidecars()]
        result = self.rerun()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.backlog.read_bytes(), first)
        self.assertEqual([p.name for p in self.sidecars()], sidecars)

    def test_closed_items_are_removed_before_the_cap_is_measured(self):
        closed = "".join("- [x] **done%02d**: finished\n  with a body line\n" % n for n in range(40))
        result = self.run_trim(many(20) + closed)  # 84 open lines + 80 closed lines
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(self.archived()), 40)
        self.assertEqual(self.sidecars(), [])
        self.assertEqual(self.pointer_ids(), [])

    def test_crlf_file_keeps_crlf_and_fits_the_cap(self):
        result = self.run_trim(many(30).replace("\n", "\r\n"))
        self.assertEqual(result.returncode, 0, result.stderr)
        raw = self.backlog.read_bytes()
        self.assertLessEqual(raw.count(b"\n"), 100)
        self.assertIn(b"- [ ] **item30** (P2): summary of item 30\r\n", raw)


class DocsTest(unittest.TestCase):
    def test_docs_state_the_cap_and_drop_the_truncation_claims(self):
        doc = DOC.read_text(encoding="utf-8")
        self.assertIn("BACKLOG_TRIM_MAX_LINES", doc)
        self.assertIn("never removes an open item", doc)
        for stale in ("auto-truncating", "then truncated", "> Truncated", "are truncated",
                      "truncation is **skipped**"):
            self.assertNotIn(stale, doc)


if __name__ == "__main__":
    unittest.main()
