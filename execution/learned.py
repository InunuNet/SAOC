#!/usr/bin/env python3
"""Keep .agent/memory/project/learned.md grouped by topic.

    learned.py add --group NAME --text TEXT [--date YYYY-MM-DD] [--root DIR]
    learned.py groups [--root DIR]
    learned.py show --group NAME [--root DIR]

A lesson is one dated line, `- **<date>** <text>`, under a `##` or `###` group heading.
stdlib only; all file I/O is UTF-8.
"""
import argparse
import datetime
import os
import re
import shutil
import sys
import tempfile

LEARNED_REL = os.path.join(".agent", "memory", "project", "learned.md")
FILE_TITLE = "# Learned Lessons"
EXIT_FAIL = 1
EXIT_USAGE = 2
FENCE = "```"
HEADING_RE = re.compile(r"^(#{2,3})[ \t]+(\S.*?)[ \t\r]*$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
ENTRY_DATE_RE = re.compile(r"^\*\*\d{4}-\d{2}-\d{2}\*\*\s+", re.ASCII)


class UsageError(Exception):
    """Rejected input: exit 2, nothing written."""


def parse(lines):
    """Return (headings, entries): headings are (index, level, name), entries are indexes."""
    headings, entries = [], []
    fenced = False
    for idx, line in enumerate(lines):
        if line.startswith(FENCE):
            fenced = not fenced
            continue
        if fenced:
            continue
        match = HEADING_RE.match(line)
        if match:
            headings.append((idx, len(match.group(1)), match.group(2)))
        elif line.startswith("- "):
            entries.append(idx)
    return headings, entries


def find_group(headings, name):
    wanted = name.strip().casefold()
    for pos, (_idx, _level, text) in enumerate(headings):
        if text.casefold() == wanted:
            return pos
    return None


def own_extent(headings, pos, total):
    start = headings[pos][0] + 1
    end = headings[pos + 1][0] if pos + 1 < len(headings) else total
    return start, end


def full_extent(headings, pos, total):
    idx, level, _text = headings[pos]
    for nxt_idx, nxt_level, _name in headings[pos + 1:]:
        if nxt_level <= level:
            return idx, nxt_idx
    return idx, total


def read_lines(path):
    with open(path, "rb") as handle:
        text = handle.read().decode("utf-8-sig")
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return lines


def write_atomic(path, lines):
    """Write through a symlink, via a temp file in the same directory, then replace."""
    target = os.path.realpath(path)
    folder = os.path.dirname(target)
    os.makedirs(folder, exist_ok=True)
    while lines and not lines[-1].strip():
        lines.pop()
    data = ("\n".join(lines) + "\n").encode("utf-8")
    fd, tmp = tempfile.mkstemp(prefix=".learned-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        if os.path.exists(target):
            shutil.copymode(target, tmp)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def entry_text(line):
    body = line[2:].strip()
    return ENTRY_DATE_RE.sub("", body, count=1).strip()


def validate_add(group, text, date):
    group, text = group.strip(), text.strip()
    if not group or "\n" in group or "\r" in group or group.startswith("#"):
        raise UsageError("--group must be a non-empty single-line name not starting with '#'")
    if not text or "\n" in text or "\r" in text:
        raise UsageError("--text must be a non-empty single line")
    if date is None:
        date = datetime.date.today().isoformat()
    else:
        try:
            if not DATE_RE.match(date):
                raise ValueError(date)
            datetime.date.fromisoformat(date)
        except ValueError:
            raise UsageError("--date must be a real calendar date as YYYY-MM-DD") from None
    return group, text, date


def add_entry(lines, group, entry, text):
    """Return (new_lines, already_recorded)."""
    headings, entries = parse(lines)
    pos = find_group(headings, group)
    if pos is None:
        while lines and not lines[-1].strip():
            lines.pop()
        if lines:
            lines.append("")
        return lines + ["## " + group, "", entry], False
    start, end = own_extent(headings, pos, len(lines))
    if any(entry_text(lines[i]) == text for i in entries if start <= i < end):
        return lines, True
    filled = [i for i in range(start, end) if lines[i].strip()]
    if filled:
        return lines[:filled[-1] + 1] + [entry] + lines[filled[-1] + 1:], False
    return lines[:start] + ["", entry, ""] + lines[end:], False


def cmd_add(args):
    group, text, date = validate_add(args.group, args.text, args.date)
    path = os.path.join(args.root, LEARNED_REL)
    lines = read_lines(path) if os.path.exists(path) else [FILE_TITLE, ""]
    entry = "- **%s** %s" % (date, text)
    headings, _entries = parse(lines)
    pos = find_group(headings, group)
    if pos is not None:
        group = headings[pos][2]
    new_lines, dup = add_entry(lines, group, entry, text)
    if dup:
        print("already recorded in %s: %s" % (group, text))
        return 0
    write_atomic(path, new_lines)
    print("added to %s: %s" % (group, entry))
    return 0


def load_existing(args):
    path = os.path.join(args.root, LEARNED_REL)
    if not os.path.exists(path):
        print("learned.py: no learned.md at %s" % path, file=sys.stderr)
        return None
    return read_lines(path)


def cmd_groups(args):
    lines = load_existing(args)
    if lines is None:
        return EXIT_FAIL
    headings, entries = parse(lines)
    for pos, (_idx, _level, name) in enumerate(headings):
        start, end = own_extent(headings, pos, len(lines))
        print("%d\t%s" % (sum(1 for i in entries if start <= i < end), name))
    return 0


def cmd_show(args):
    lines = load_existing(args)
    if lines is None:
        return EXIT_FAIL
    headings, _entries = parse(lines)
    pos = find_group(headings, args.group)
    if pos is None:
        names = ", ".join(name for _i, _l, name in headings) or "none"
        print("learned.py: unknown group %r; available: %s" % (args.group.strip(), names),
              file=sys.stderr)
        return EXIT_FAIL
    start, end = full_extent(headings, pos, len(lines))
    print("\n".join(lines[start:end]))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description="Grouped lessons in learned.md.")
    sub = parser.add_subparsers(dest="command", required=True)
    for name, func in (("add", cmd_add), ("groups", cmd_groups), ("show", cmd_show)):
        cmd = sub.add_parser(name)
        cmd.add_argument("--root", default=os.getcwd())
        cmd.set_defaults(func=func)
        if name != "groups":
            cmd.add_argument("--group", required=True)
        if name == "add":
            cmd.add_argument("--text", required=True)
            cmd.add_argument("--date")
    return parser


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", newline="\n")
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except UsageError as exc:
        print("learned.py: %s" % exc, file=sys.stderr)
        return EXIT_USAGE
    except (OSError, UnicodeDecodeError) as exc:
        message = str(exc).replace("\n", " ")
        print("learned.py: %s: %s" % (type(exc).__name__, message), file=sys.stderr)
        return EXIT_FAIL


if __name__ == "__main__":
    sys.exit(main())
