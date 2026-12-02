#!/usr/bin/env python3
"""Behaviour test for execution/test_cmd.py (spec test-cmd-ensure, golden behaviour.md).

Every case builds a throwaway project under .tmp/sandbox/test-cmd/ and runs the real script
against it. Exit 0 when every check passes, 1 otherwise.
"""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
EXECUTION = os.path.dirname(HERE)
REPO = os.path.dirname(EXECUTION)
SCRIPT = os.path.join(EXECUTION, "test_cmd.py")
SANDBOX = os.path.join(REPO, ".tmp", "sandbox", "test-cmd")
UNITTEST_CMD = 'python3 -m unittest discover -s tests -p "test_*.py"'
NODE_CMD = "node --test test/smoke.test.mjs"
PROFILE = {"project_name": "Probe", "autonomy": {"level": "high"}}

failures = []


def check(label, ok, detail=""):
    print("%s %s%s" % ("PASS" if ok else "FAIL", label, (" :: %s" % detail) if detail and not ok else ""))
    if not ok:
        failures.append(label)


def project(files=None, profile=PROFILE):
    """A fresh project root. `profile` None means no profile file; a str is written raw."""
    os.makedirs(SANDBOX, exist_ok=True)
    root = tempfile.mkdtemp(prefix="case-", dir=SANDBOX)
    if profile is not None:
        os.makedirs(os.path.join(root, ".agent"))
        with open(os.path.join(root, ".agent", "profile.json"), "w", encoding="utf-8") as fh:
            fh.write(profile if isinstance(profile, str) else json.dumps(profile, indent=2))
    for rel, text in (files or {}).items():
        path = os.path.join(root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
    return root


def run(root, *argv):
    return subprocess.run([sys.executable, SCRIPT] + list(argv) + ["--root", root],
                          capture_output=True, text=True, cwd=REPO)


def read_profile(root):
    with open(os.path.join(root, ".agent", "profile.json"), encoding="utf-8") as fh:
        return json.load(fh)


def listing(root):
    found = []
    for base, _dirs, names in os.walk(root):
        for name in names:
            found.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, "/"))
    return sorted(found)


def pkg(scripts=None, **extra):
    body = {"name": "probe", "version": "1.0.0"}
    if scripts is not None:
        body["scripts"] = scripts
    body.update(extra)
    return json.dumps(body, indent=2)


def detect_cases():
    table = [
        ("npm", {"package.json": pkg({"test": "vitest run"})}, "npm test"),
        ("pnpm", {"package.json": pkg({"test": "vitest run"}), "pnpm-lock.yaml": ""}, "pnpm test"),
        ("yarn", {"package.json": pkg({"test": "jest"}), "yarn.lock": ""}, "yarn test"),
        ("bun", {"package.json": pkg({"test": "bun test"}), "bun.lockb": ""}, "bun test"),
        ("cargo", {"Cargo.toml": "[package]\nname='p'\n"}, "cargo test"),
        ("go", {"go.mod": "module p\n"}, "go test ./..."),
        ("pytest.ini", {"pytest.ini": "[pytest]\n"}, "python3 -m pytest -q"),
        ("pyproject pytest", {"pyproject.toml": "[tool.pytest.ini_options]\n"}, "python3 -m pytest -q"),
        ("unittest tests dir", {"tests/test_a.py": "import unittest\n"}, UNITTEST_CMD),
        ("unittest test dir", {"test/test_a.py": "import unittest\n"},
         'python3 -m unittest discover -s test -p "test_*.py"'),
        ("make", {"Makefile": "build:\n\ttrue\ntest:\n\ttrue\n"}, "make test"),
        ("make, harness suite named only under another target",
         {"Makefile": "test:\n\tpytest\n\nharness:\n\tbash execution/tests/run_all.sh\n"}, "make test"),
        ("package.json beats Makefile",
         {"package.json": pkg({"test": "jest"}), "Makefile": "test:\n\ttrue\n"}, "npm test"),
        ("placeholder script falls through to Makefile",
         {"package.json": pkg({"test": 'echo "Error: no test specified" && exit 1'}),
          "Makefile": "test:\n\ttrue\n"}, "make test"),
    ]
    for label, files, expected in table:
        res = run(project(files), "detect")
        check("detect %s -> %s" % (label, expected),
              res.returncode == 0 and res.stdout.strip() == expected,
              "rc=%s out=%r" % (res.returncode, res.stdout))
    none = [
        ("empty project", {}),
        ("npm placeholder script", {"package.json": pkg({"test": 'echo "Error: no test specified" && exit 1'})}),
        ("package.json without scripts", {"package.json": pkg()}),
        ("invalid package.json", {"package.json": "{not json"}),
        ("Makefile without test target", {"Makefile": "build:\n\ttrue\nretest:\n\ttrue\n"}),
        ("pyproject without pytest", {"pyproject.toml": "[project]\nname='p'\n"}),
        ("the harness's own Makefile test target",
         {"Makefile": "test:\n\t@echo running\n\t@bash execution/tests/run_all.sh || exit 1\n\nlint:\n\ttrue\n"}),
        ("pyproject with pytest only in a comment",
         {"pyproject.toml": "[project]\nname='p'\n# [tool.pytest.ini_options]\n"}),
    ]
    for label, files in none:
        res = run(project(files), "detect")
        check("detect %s -> none" % label,
              res.returncode == 1 and res.stdout.strip() == "" and res.stderr.strip() != "",
              "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))


def record_cases():
    root = project()
    res = run(root, "record", "--cmd", "  npm test  ")
    prof = read_profile(root)
    check("record writes stripped test_cmd", res.returncode == 0 and prof.get("test_cmd") == "npm test",
          "rc=%s prof=%r" % (res.returncode, prof))
    check("record keeps other keys", prof.get("project_name") == "Probe"
          and prof.get("autonomy") == {"level": "high"})
    check("record same value again exits 0", run(root, "record", "--cmd", "npm test").returncode == 0)
    res = run(root, "record", "--cmd", "make test")
    check("record different value refused (2)", res.returncode == 2
          and read_profile(root).get("test_cmd") == "npm test", "rc=%s" % res.returncode)
    res = run(root, "record", "--cmd", "make test", "--force")
    check("record --force overwrites", res.returncode == 0
          and read_profile(root).get("test_cmd") == "make test", "rc=%s" % res.returncode)
    for label, cmd in (("blank", "   "), ("newline", "a\nb")):
        root = project()
        res = run(root, "record", "--cmd", cmd)
        check("record %s command refused (2)" % label,
              res.returncode == 2 and "test_cmd" not in read_profile(root), "rc=%s" % res.returncode)
    root = project(profile=None)
    res = run(root, "record", "--cmd", "npm test")
    check("record without a profile exits 1, creates nothing",
          res.returncode == 1 and listing(root) == [], "rc=%s files=%r" % (res.returncode, listing(root)))
    for label, raw in (("corrupt", "{oops"), ("non-object", "[1, 2]")):
        root = project(profile=raw)
        res = run(root, "record", "--cmd", "npm test")
        with open(os.path.join(root, ".agent", "profile.json"), encoding="utf-8") as fh:
            after = fh.read()
        check("record on a %s profile exits 1, bytes unchanged" % label,
              res.returncode == 1 and after == raw, "rc=%s" % res.returncode)

    root = project()
    run(root, "record", "--cmd", "npm test")
    check("record leaves no temp file beside the profile",
          sorted(os.listdir(os.path.join(root, ".agent"))) == ["profile.json"],
          repr(os.listdir(os.path.join(root, ".agent"))))

    root = project(profile="﻿" + json.dumps(PROFILE))
    res = run(root, "record", "--cmd", "npm test")
    with open(os.path.join(root, ".agent", "profile.json"), encoding="utf-8-sig") as fh:
        prof = json.load(fh)
    check("record reads a profile that starts with a BOM",
          res.returncode == 0 and prof.get("test_cmd") == "npm test"
          and prof.get("project_name") == "Probe", "rc=%s err=%r" % (res.returncode, res.stderr))

    root = project(profile=None)
    os.makedirs(os.path.join(root, ".agent"))
    target = os.path.join(root, "real-profile.json")
    with open(target, "w", encoding="utf-8") as fh:
        json.dump(PROFILE, fh)
    link = os.path.join(root, ".agent", "profile.json")
    try:
        os.symlink(target, link)
    except (OSError, NotImplementedError):
        print("SKIP symlinked profile (symlinks unavailable)")
    else:
        res = run(root, "record", "--cmd", "npm test")
        with open(target, encoding="utf-8") as fh:
            written = json.load(fh)
        check("record writes through a symlinked profile and keeps the link",
              res.returncode == 0 and os.path.islink(link) and written.get("test_cmd") == "npm test",
              "rc=%s islink=%s target=%r" % (res.returncode, os.path.islink(link), written))

    if os.name != "nt" and os.geteuid() != 0:
        root = project()
        path = os.path.join(root, ".agent", "profile.json")
        os.chmod(path, 0o444)
        res = run(root, "record", "--cmd", "npm test")
        check("record on a read-only profile exits 1, unchanged, no traceback",
              res.returncode == 1 and "test_cmd" not in read_profile(root)
              and "Traceback" not in res.stderr, "rc=%s err=%r" % (res.returncode, res.stderr[-200:]))
        os.chmod(path, 0o644)


def ensure_cases():
    root = project({"package.json": pkg({"test": "jest"})},
                   profile=dict(PROFILE, test_cmd="make check"))
    before = listing(root)
    res = run(root, "ensure")
    check("ensure keeps an existing test_cmd", res.returncode == 0 and "make check" in res.stdout
          and read_profile(root).get("test_cmd") == "make check" and listing(root) == before,
          "rc=%s out=%r" % (res.returncode, res.stdout))

    # The detected command would fail if it were run: ensure must record it without running it.
    root = project({"package.json": pkg({"test": 'node -e "process.exit(1)"'})})
    res = run(root, "ensure")
    check("ensure records a detected command without running it",
          res.returncode == 0 and read_profile(root).get("test_cmd") == "npm test"
          and "npm test" in res.stdout and "package.json" in res.stdout,
          "rc=%s out=%r" % (res.returncode, res.stdout))

    root = project({"Makefile": "all:\n\ttrue\n"})
    before = listing(root)
    res = run(root, "ensure")
    check("ensure with no known stack exits 1, writes nothing, names record --cmd",
          res.returncode == 1 and listing(root) == before and "test_cmd" not in read_profile(root)
          and "record --cmd" in (res.stdout + res.stderr),
          "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))

    root = project({"pyproject.toml": "[project]\nname='p'\n", "app.py": "X = 1\n"})
    before = listing(root)
    res = run(root, "ensure", "--no-scaffold")
    check("ensure --no-scaffold writes nothing and names ensure",
          res.returncode == 1 and listing(root) == before and "test_cmd" not in read_profile(root)
          and "test_cmd.py ensure" in (res.stdout + res.stderr),
          "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))

    for label, prof in (("missing", None), ("non-object", "[]")):
        root = project({"pyproject.toml": "[project]\nname='p'\n", "app.py": "X = 1\n"}, profile=prof)
        before = listing(root)
        res = run(root, "ensure")
        check("ensure with a %s profile exits 1 and scaffolds nothing" % label,
              res.returncode == 1 and listing(root) == before,
              "rc=%s files=%r" % (res.returncode, listing(root)))


def python_scaffold_cases():
    root = project({"pyproject.toml": "[project]\nname='p'\n", "app.py": "X = 1\n",
                    "pkg/mod.py": "def f():\n    return 2\n",
                    ".venv/lib/broken.py": "def (:\n", "node_modules/x/broken.py": "def (:\n",
                    ".tox/py/broken.py": "def (:\n", "env/lib/broken.py": "def (:\n",
                    "myenv/pyvenv.cfg": "home = /usr\n", "myenv/lib/broken.py": "def (:\n"})
    with open(os.path.join(root, "bom.py"), "wb") as fh:
        fh.write(b"\xef\xbb\xbfX = 1\n")
    with open(os.path.join(root, "latin.py"), "wb") as fh:
        fh.write(b"# -*- coding: latin-1 -*-\nNAME = '\xe9'\n")
    res = run(root, "ensure")
    smoke = os.path.join(root, "tests", "test_smoke.py")
    check("python scaffold: smoke file written, command recorded, exit 0",
          res.returncode == 0 and os.path.isfile(smoke)
          and read_profile(root).get("test_cmd") == UNITTEST_CMD,
          "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))
    argv = [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"]
    green = subprocess.run(argv, cwd=root, capture_output=True, text=True)
    check("python scaffold: recorded suite is green on a sound project",
          os.path.isfile(smoke) and green.returncode == 0, green.stderr[-300:])
    with open(os.path.join(root, "pkg", "bad.py"), "w", encoding="utf-8") as fh:
        fh.write("def broken(:\n")
    red = subprocess.run(argv, cwd=root, capture_output=True, text=True)
    check("python scaffold: suite goes red when a source file stops compiling",
          os.path.isfile(smoke) and red.returncode != 0 and "bad.py" in (red.stdout + red.stderr),
          "rc=%s" % red.returncode)
    check("python scaffold: detect now finds the suite",
          run(root, "detect").stdout.strip() == UNITTEST_CMD)

    root = project({"requirements.txt": "", "app.py": "def broken(:\n"})
    res = run(root, "ensure")
    smoke = os.path.join(root, "tests", "test_smoke.py")
    check("python scaffold on a broken project: file stays, nothing recorded, exit 1",
          res.returncode == 1 and os.path.isfile(smoke) and "test_cmd" not in read_profile(root),
          "rc=%s prof=%r" % (res.returncode, read_profile(root)))
    with open(os.path.join(root, "app.py"), "w", encoding="utf-8") as fh:
        fh.write("X = 1\n")
    res = run(root, "ensure")
    check("python scaffold: ensure after the fix records the suite",
          res.returncode == 0 and read_profile(root).get("test_cmd") == UNITTEST_CMD,
          "rc=%s" % res.returncode)

    root = project({"setup.py": "", "tests/helper.py": "KEEP = 1\n"})
    res = run(root, "ensure")
    with open(os.path.join(root, "tests", "helper.py"), encoding="utf-8") as fh:
        kept = fh.read()
    check("python scaffold: existing files in tests/ are untouched",
          res.returncode == 0 and kept == "KEEP = 1\n"
          and os.path.isfile(os.path.join(root, "tests", "test_smoke.py")), "rc=%s" % res.returncode)

    root = project({"setup.py": "", "tests": "not a directory\n"})
    before = listing(root)
    res = run(root, "ensure")
    check("python scaffold: tests as a regular file -> exit 1, nothing written, no traceback",
          res.returncode == 1 and listing(root) == before and "Traceback" not in res.stderr
          and "test_cmd" not in read_profile(root), "rc=%s err=%r" % (res.returncode, res.stderr[-200:]))

    os.makedirs(SANDBOX, exist_ok=True)
    outside = tempfile.mkdtemp(prefix="outside-", dir=SANDBOX)
    root = project({"setup.py": "", "app.py": "X = 1\n"})
    try:
        os.symlink(outside, os.path.join(root, "tests"))
    except (OSError, NotImplementedError):
        print("SKIP symlinked tests directory (symlinks unavailable)")
    else:
        res = run(root, "ensure")
        check("python scaffold: tests symlinked outside the root -> nothing written there, exit 1",
              res.returncode == 1 and os.listdir(outside) == [] and "Traceback" not in res.stderr
              and "test_cmd" not in read_profile(root),
              "rc=%s outside=%r err=%r" % (res.returncode, os.listdir(outside), res.stderr[-200:]))


def node_scaffold_cases():
    manifest = pkg({"build": "next build"}, main="index.js")
    root = project({"package.json": manifest, "index.js": "module.exports = 1;\n",
                    "pyproject.toml": "[project]\nname='p'\n"})
    res = run(root, "ensure")
    smoke = os.path.join(root, "test", "smoke.test.mjs")
    with open(os.path.join(root, "package.json"), encoding="utf-8") as fh:
        check("node scaffold: package.json is not edited", fh.read() == manifest)
    check("node scaffold: Node is chosen before Python",
          os.path.isfile(smoke) and not os.path.exists(os.path.join(root, "tests")))
    if shutil.which("node"):
        check("node scaffold: smoke file written, exact-file command recorded, exit 0",
              res.returncode == 0 and read_profile(root).get("test_cmd") == NODE_CMD,
              "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))
        with open(os.path.join(root, "index.js"), "w", encoding="utf-8") as fh:
            fh.write("function broken( {\n")
        red = subprocess.run(["node", "--test", "test/smoke.test.mjs"], cwd=root,
                             capture_output=True, text=True)
        check("node scaffold: suite goes red when the main file stops parsing", red.returncode != 0)

        # Build outputs do not exist before a build; other files under test/ are not run.
        root = project({"package.json": pkg({"build": "tsc"}, main="dist/index.js",
                                            bin={"probe": "dist/cli.js"}),
                        "test/legacy.js": "throw new Error('legacy file was run');\n"})
        res = run(root, "ensure")
        check("node scaffold: missing build outputs and stray test/ files do not turn it red",
              res.returncode == 0 and read_profile(root).get("test_cmd") == NODE_CMD,
              "rc=%s out=%r err=%r" % (res.returncode, res.stdout[-300:], res.stderr[-300:]))
    else:
        check("node scaffold without node: file stays, nothing recorded, exit 1",
              res.returncode == 1 and "test_cmd" not in read_profile(root),
              "rc=%s" % res.returncode)

    root = project({"package.json": pkg({"build": "next build"}),
                    "src/thing.test.ts": "it('x', () => {})\n",
                    "node_modules/dep/dep.test.js": ""})
    before = listing(root)
    res = run(root, "ensure")
    check("node with existing test files and no script: no scaffold, exit 1, names scripts.test",
          res.returncode == 1 and listing(root) == before and "test_cmd" not in read_profile(root)
          and "scripts.test" in (res.stdout + res.stderr),
          "rc=%s out=%r err=%r" % (res.returncode, res.stdout, res.stderr))

    root = project({"package.json": pkg({"build": "next build"}), "node_modules/dep/dep.test.js": ""})
    run(root, "ensure")
    check("node: test files inside node_modules do not block the scaffold",
          os.path.isfile(os.path.join(root, "test", "smoke.test.mjs")))

    # A foreign file at the scaffold's own path runs zero tests and exits 0: never record that.
    root = project({"package.json": pkg({"build": "next build"}), "test/smoke.test.mjs": ""})
    res = run(root, "ensure")
    with open(os.path.join(root, "test", "smoke.test.mjs"), encoding="utf-8") as fh:
        kept = fh.read()
    check("node: a foreign test/smoke.test.mjs is an existing test file, nothing recorded",
          res.returncode == 1 and kept == "" and "test_cmd" not in read_profile(root),
          "rc=%s prof=%r" % (res.returncode, read_profile(root)))

    with open(SCRIPT, encoding="utf-8") as fh:
        check("the smoke run uses no shell", "shell=True" not in fh.read())


def onboarding_cases():
    sys.path.insert(0, EXECUTION)
    try:
        import onboard_flow
    except Exception as exc:  # the import itself is the check
        check("onboard_flow imports", False, repr(exc))
        return
    note = getattr(onboard_flow, "test_command_note", None)
    check("onboard_flow.test_command_note exists", callable(note))
    if not callable(note):
        return
    root = project({"package.json": pkg({"test": "vitest run"}), "pnpm-lock.yaml": ""})
    out = io.StringIO()
    with redirect_stdout(out):
        note(root)
    check("onboarding note records and shows a detected command",
          read_profile(root).get("test_cmd") == "pnpm test" and "pnpm test" in out.getvalue(),
          out.getvalue())
    root = project({"pyproject.toml": "[project]\nname='p'\n", "app.py": "X = 1\n"})
    before = listing(root)
    out = io.StringIO()
    with redirect_stdout(out):
        note(root)
    check("onboarding note never scaffolds and names ensure",
          listing(root) == before and "test_cmd" not in read_profile(root)
          and "test_cmd.py ensure" in out.getvalue(), out.getvalue())
    steps = subprocess.run([sys.executable, os.path.join(EXECUTION, "onboard_flow.py"), "steps"],
                           capture_output=True, text=True)
    check("onboarding still has its ten step ids, panel last",
          steps.stdout.split() == ["identity", "user-profile", "comms-contract", "mission", "scale",
                                   "tech-stack", "quarantine", "write-identity", "git", "panel"],
          steps.stdout)
    with open(os.path.join(EXECUTION, "onboard_flow.py"), encoding="utf-8") as fh:
        source = fh.read()
    body = source[source.index("def cmd_run("):]
    check("cmd_run calls the note after voice_note and before the panel",
          -1 < body.find("voice_note(root)") < body.find("test_command_note(root)")
          < body.find("step_panel(root)"))


def contract_hint_case():
    root = project({"contract.yaml": (
        "schema: athanor.contract/v1\nslug: probe\ngoal: Probe.\ncreated_at: '2026-12-02'\n"
        "autonomy: high\nfeatures:\n  - id: F1\n    name: probe\n    status: pending\n"
        "goldens: []\nassertions:\n  phase: 4\n  checks:\n    - id: A1\n"
        "      description: file exists\n      command: test -f README.md\n")})
    res = subprocess.run([sys.executable, os.path.join(EXECUTION, "contract.py"), "validate",
                          "--strict", "contract.yaml"], capture_output=True, text=True, cwd=root)
    text = res.stdout + res.stderr
    check("strict refusal of a proxy-only contract names test_cmd.py ensure",
          res.returncode != 0 and "no behavioural assertion" in text
          and "python3 execution/test_cmd.py ensure" in text, text[-400:])


def main():
    if not os.path.isfile(SCRIPT):
        print("FAIL execution/test_cmd.py does not exist")
        return 1
    detect_cases()
    record_cases()
    ensure_cases()
    python_scaffold_cases()
    node_scaffold_cases()
    onboarding_cases()
    contract_hint_case()
    shutil.rmtree(SANDBOX, ignore_errors=True)
    print("%d failure(s)" % len(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
