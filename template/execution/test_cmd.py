#!/usr/bin/env python3
"""Give a project one recorded, working test command in .agent/profile.json (`test_cmd`).

Reads marker files only: never the mission text, the folder name or the platform, and it never
edits a project manifest (package.json, pyproject.toml, Cargo.toml, Makefile).

    test_cmd.py detect [--root DIR]
        Print the command the first matching marker implies (one line). Nothing matches: a
        reason on stderr and no stdout.
    test_cmd.py record --cmd CMD [--root DIR] [--force]
        Write test_cmd into the profile; keeps every other key, writes atomically.
    test_cmd.py ensure [--root DIR] [--no-scaffold]
        Keep a recorded test_cmd; else record the detected one (it is not run); else scaffold a
        smoke suite for a known stack, run it once and record its command only when it is green.

Exit codes:
    0  a test command is recorded (or was printed, for detect)
    1  nothing detected or scaffolded, the smoke run failed, or the profile is missing or
       unusable (nothing is written in that case)
    2  refused: a blank or multi-line command, or a different test_cmd already recorded
       (use --force)
"""

import argparse
import fnmatch
import json
import os
import stat
import subprocess
import sys
import tempfile

RC_OK = 0
RC_FAIL = 1
RC_REFUSED = 2

PROFILE_REL = os.path.join(".agent", "profile.json")
SMOKE_TIMEOUT_SECONDS = 120
SMOKE_TAIL_LINES = 15
NO_TEST_MARKER = "no test specified"
UNITTEST_TEMPLATE = 'python3 -m unittest discover -s %s -p "test_*.py"'
PYTHON_SMOKE_CMD = UNITTEST_TEMPLATE % "tests"
PYTHON_SMOKE_ARGV = ("python3", "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py")
NODE_SMOKE_CMD = "node --test test/smoke.test.mjs"
NODE_SMOKE_ARGV = ("node", "--test", "test/smoke.test.mjs")
PYTEST_TABLE = "[tool.pytest"
HARNESS_SUITE = "execution/tests/"
ENSURE_CMD = "python3 execution/test_cmd.py ensure"
RECORD_HINT = 'python3 execution/test_cmd.py record --cmd "<command>"'
TEST_FILE_PATTERNS = ("*.test.*", "*.spec.*")
NODE_SKIP_DIRS = {"node_modules", ".git", ".agent", ".tmp", "dist", "build", ".next"}
NODE_SMOKE_REL = "test/smoke.test.mjs"
PYTHON_SMOKE_REL = "tests/test_smoke.py"
PYTHON_MARKERS = ("pyproject.toml", "setup.py", "requirements.txt")

NODE_SMOKE_SOURCE = '''import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const SCRIPT_EXTENSIONS = [".js", ".cjs", ".mjs"];

test("package.json has a name", () => {
  assert.equal(typeof pkg.name, "string");
  assert.ok(pkg.name.trim().length > 0);
});

test("every existing main and bin script parses", () => {
  const files = [];
  if (typeof pkg.main === "string") files.push(pkg.main);
  if (typeof pkg.bin === "string") files.push(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === "object") {
    files.push(...Object.values(pkg.bin).filter((value) => typeof value === "string"));
  }
  for (const rel of files) {
    const file = path.join(root, rel);
    if (!SCRIPT_EXTENSIONS.includes(path.extname(file))) continue;
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const parsed = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(parsed.status, 0, `${rel} does not parse: ${parsed.stderr}`);
  }
});
'''

PYTHON_SMOKE_SOURCE = '''"""Smoke test: every Python source file in the project compiles."""

import os
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {".git", ".agent", ".claude", ".tmp", "execution", "node_modules", ".venv", "venv",
             "env", ".tox", ".nox", ".eggs", "site-packages", "build", "dist", "__pycache__"}


def is_virtualenv(path):
    return os.path.isfile(os.path.join(path, "pyvenv.cfg"))


def source_files():
    for base, dirs, names in os.walk(ROOT):
        dirs[:] = [name for name in dirs
                   if name not in SKIP_DIRS and not is_virtualenv(os.path.join(base, name))]
        for name in names:
            if name.endswith(".py"):
                yield os.path.join(base, name)


class SmokeTest(unittest.TestCase):
    def test_every_python_file_compiles(self):
        failures = []
        for path in sorted(source_files()):
            try:
                with open(path, "rb") as fh:
                    compile(fh.read(), path, "exec")
            except (SyntaxError, ValueError) as exc:
                failures.append("%s: %s" % (os.path.relpath(path, ROOT), exc))
        self.assertEqual(failures, [], "files that do not compile")


if __name__ == "__main__":
    unittest.main()
'''


class ProfileError(Exception):
    """The project profile is missing or not a JSON object."""


def say(text):
    sys.stdout.write(text + "\n")


def warn(text):
    sys.stderr.write(text + "\n")


def load_profile(root):
    """The profile as a dict. Raises ProfileError when it is missing or unusable."""
    path = os.path.join(root, PROFILE_REL)
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        raise ProfileError("no profile at %s" % path)
    except (OSError, ValueError) as exc:
        raise ProfileError("cannot read %s (%s)" % (path, exc))
    if not isinstance(data, dict):
        raise ProfileError("%s is not a JSON object" % path)
    return data


def write_profile(root, profile):
    """Atomic write through a symlink: a temp file beside the real profile, then replace.

    Raises ProfileError when the profile is read-only or any OSError occurs; no temp file is
    left behind on any path.
    """
    path = os.path.realpath(os.path.join(root, PROFILE_REL))
    if not os.access(path, os.W_OK):
        raise ProfileError("%s is not writable" % path)
    tmp = None
    try:
        mode = stat.S_IMODE(os.stat(path).st_mode)
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".profile-", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(profile, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except OSError as exc:
        raise ProfileError("cannot write %s (%s)" % (path, exc))
    finally:
        if tmp is not None and os.path.exists(tmp):
            os.unlink(tmp)


def recorded_cmd(profile):
    value = profile.get("test_cmd")
    return value.strip() if isinstance(value, str) else ""


def read_package(root):
    """package.json as a dict, or None when absent, unreadable or not an object."""
    try:
        with open(os.path.join(root, "package.json"), encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def package_manager(root):
    if os.path.exists(os.path.join(root, "pnpm-lock.yaml")):
        return "pnpm"
    if os.path.exists(os.path.join(root, "yarn.lock")):
        return "yarn"
    if os.path.exists(os.path.join(root, "bun.lockb")) or \
            os.path.exists(os.path.join(root, "bun.lock")):
        return "bun"
    return "npm"


def read_text(path):
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def _node_rule(root):
    scripts = (read_package(root) or {}).get("scripts")
    script = scripts.get("test") if isinstance(scripts, dict) else None
    if isinstance(script, str) and script.strip() and NO_TEST_MARKER not in script:
        return "%s test" % package_manager(root), "package.json"
    return None


def _pytest_rule(root):
    for name in ("pytest.ini", "conftest.py"):
        if os.path.isfile(os.path.join(root, name)):
            return "python3 -m pytest -q", name
    lines = read_text(os.path.join(root, "pyproject.toml")).splitlines()
    if any(line.lstrip().startswith(PYTEST_TABLE) for line in lines):
        return "python3 -m pytest -q", "pyproject.toml"
    return None


def _unittest_rule(root):
    for name in ("tests", "test"):
        folder = os.path.join(root, name)
        if os.path.isdir(folder) and any(
                entry.startswith("test_") and entry.endswith(".py")
                and os.path.isfile(os.path.join(folder, entry))
                for entry in os.listdir(folder)):
            return UNITTEST_TEMPLATE % name, name + "/"
    return None


def _recipe(lines, start):
    """The tab-indented recipe lines directly after the target line at index start."""
    recipe = []
    for line in lines[start + 1:]:
        if not line.startswith("\t"):
            break
        recipe.append(line)
    return recipe


def _make_rule(root):
    """`make test` for a project test target; the harness's own suite target does not count."""
    lines = read_text(os.path.join(root, "Makefile")).splitlines()
    for index, line in enumerate(lines):
        if line.startswith("test:") and not any(
                HARNESS_SUITE in step for step in _recipe(lines, index)):
            return "make test", "Makefile"
    return None


def _marker_rule(command, marker):
    def rule(root):
        return (command, marker) if os.path.isfile(os.path.join(root, marker)) else None
    return rule


DETECT_RULES = (
    _node_rule,
    _marker_rule("cargo test", "Cargo.toml"),
    _marker_rule("go test ./...", "go.mod"),
    _pytest_rule,
    _unittest_rule,
    _make_rule,
)


def detect(root):
    """(command, marker) of the first matching rule, or None."""
    for rule in DETECT_RULES:
        found = rule(root)
        if found:
            return found
    return None


def validate_cmd(cmd):
    """The stripped command, or None when it is blank or spans lines."""
    cmd = cmd.strip()
    return cmd if cmd and "\n" not in cmd and "\r" not in cmd else None


def record(root, cmd, force=False):
    """Write test_cmd. Returns (rc, message)."""
    cmd = validate_cmd(cmd)
    if cmd is None:
        return RC_REFUSED, "test_cmd must be one non-blank line"
    try:
        profile = load_profile(root)
    except ProfileError as exc:
        return RC_FAIL, str(exc)
    current = recorded_cmd(profile)
    if current == cmd:
        return RC_OK, "test_cmd already %s" % cmd
    if current and not force:
        return RC_REFUSED, ("test_cmd is already %r; pass --force to replace it with %r"
                            % (current, cmd))
    profile["test_cmd"] = cmd
    try:
        write_profile(root, profile)
    except ProfileError as exc:
        return RC_FAIL, str(exc)
    return RC_OK, "recorded test_cmd: %s" % cmd


def adopt(root):
    """Settle a test command without scaffolding or running anything.

    Returns (command, source) where source is "profile" for one already recorded or the marker
    a detected command came from (now recorded), or None when nothing is found. Raises
    ProfileError when the profile is missing or unusable.
    """
    profile = load_profile(root)
    current = recorded_cmd(profile)
    if current:
        return current, "profile"
    found = detect(root)
    if found is None:
        return None
    profile["test_cmd"] = found[0]
    write_profile(root, profile)
    return found


def is_own_node_smoke(path):
    """True when path is a regular file holding exactly the scaffold's own Node smoke source."""
    if os.path.islink(path) or not os.path.isfile(path):
        return False
    try:
        with open(path, "rb") as fh:
            return fh.read() == NODE_SMOKE_SOURCE.encode("utf-8")
    except OSError:
        return False


def has_test_files(root):
    ours = os.path.normpath(os.path.join(root, NODE_SMOKE_REL))
    for base, dirs, names in os.walk(root):
        dirs[:] = [name for name in dirs if name not in NODE_SKIP_DIRS]
        for name in names:
            path = os.path.normpath(os.path.join(base, name))
            if path == ours and is_own_node_smoke(path):
                continue
            if any(fnmatch.fnmatch(name, pattern) for pattern in TEST_FILE_PATTERNS):
                return True
    return False


def unsafe_target(root, rel):
    """A reason when the scaffold's folder exists but is not a real directory, else None."""
    folder = os.path.join(root, rel.split("/")[0])
    if os.path.islink(folder) or (os.path.lexists(folder) and not os.path.isdir(folder)):
        return ("%s exists and is not a real directory inside the root; nothing was written"
                % folder)
    return None


def scaffold_file(root, rel, source):
    """Write a scaffold file; an existing file is never overwritten."""
    path = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        with open(path, "x", encoding="utf-8", newline="\n") as fh:
            fh.write(source)
    except FileExistsError:
        return False
    return True


def plan_scaffold(root):
    """(rel, source, command, argv) for the stack at root, a string reason to stop, or None."""
    if read_package(root) is not None:
        if has_test_files(root):
            return ("test files exist but scripts.test is not set in package.json; set it to "
                    "the command that runs them, then run `%s` again" % ENSURE_CMD)
        return NODE_SMOKE_REL, NODE_SMOKE_SOURCE, NODE_SMOKE_CMD, NODE_SMOKE_ARGV
    if any(os.path.isfile(os.path.join(root, name)) for name in PYTHON_MARKERS):
        return PYTHON_SMOKE_REL, PYTHON_SMOKE_SOURCE, PYTHON_SMOKE_CMD, PYTHON_SMOKE_ARGV
    return None


def smoke_run(root, argv):
    """Run the smoke argument list once, without a shell. Returns (ok, output tail)."""
    try:
        done = subprocess.run(list(argv), cwd=root, capture_output=True, text=True,
                              encoding="utf-8", errors="replace",
                              timeout=SMOKE_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        return False, "timed out after %d s" % SMOKE_TIMEOUT_SECONDS
    except OSError as exc:
        return False, "could not start: %s" % exc
    tail = (done.stdout + done.stderr).strip().splitlines()[-SMOKE_TAIL_LINES:]
    return done.returncode == 0, "\n".join(tail)


def scaffold_and_record(root):
    plan = plan_scaffold(root)
    if plan is None:
        warn("no known test stack in %s; record your own test command with\n  %s"
             % (root, RECORD_HINT))
        return RC_FAIL
    if isinstance(plan, str):
        warn(plan)
        return RC_FAIL
    rel, source, cmd, argv = plan
    reason = unsafe_target(root, rel)
    if reason:
        warn(reason)
        return RC_FAIL
    try:
        written = scaffold_file(root, rel, source)
    except OSError as exc:
        warn("cannot write %s (%s); nothing is recorded" % (rel, exc))
        return RC_FAIL
    say("%s %s" % ("wrote" if written else "kept existing", rel))
    ok, tail = smoke_run(root, argv)
    if not ok:
        warn("the smoke run `%s` failed; %s stays, nothing is recorded. Last lines:\n%s\n"
             "Fix the cause and run `%s` again." % (cmd, rel, tail, ENSURE_CMD))
        return RC_FAIL
    rc, message = record(root, cmd)
    say(message)
    return rc


def ensure(root, scaffold=True):
    try:
        found = adopt(root)
    except ProfileError as exc:
        warn("%s; nothing was written" % exc)
        return RC_FAIL
    if found is not None:
        cmd, source = found
        say(cmd if source == "profile" else "%s (detected from %s, recorded)" % (cmd, source))
        return RC_OK
    if not scaffold:
        warn("no test command detected; `%s` scaffolds a smoke suite for a known stack"
             % ENSURE_CMD)
        return RC_FAIL
    return scaffold_and_record(root)


def cmd_detect(args):
    found = detect(os.path.abspath(args.root))
    if found is None:
        warn("no test command detected (no marker matched in %s)" % os.path.abspath(args.root))
        return RC_FAIL
    say(found[0])
    return RC_OK


def cmd_record(args):
    rc, message = record(os.path.abspath(args.root), args.cmd, args.force)
    (say if rc == RC_OK else warn)(message)
    return rc


def cmd_ensure(args):
    return ensure(os.path.abspath(args.root), scaffold=not args.no_scaffold)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    root_arg = argparse.ArgumentParser(add_help=False)
    root_arg.add_argument("--root", default=".", help="project root (default: current directory)")
    sub.add_parser("detect", parents=[root_arg], help="print the detected test command")\
        .set_defaults(func=cmd_detect)
    rec = sub.add_parser("record", parents=[root_arg], help="record test_cmd in the profile")
    rec.add_argument("--cmd", required=True, help="the test command")
    rec.add_argument("--force", action="store_true", help="replace a different recorded command")
    rec.set_defaults(func=cmd_record)
    ens = sub.add_parser("ensure", parents=[root_arg], help="detect, scaffold and record")
    ens.add_argument("--no-scaffold", action="store_true", help="never write a smoke suite")
    ens.set_defaults(func=cmd_ensure)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
