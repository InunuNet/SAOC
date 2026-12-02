#!/usr/bin/env python3
"""OS sandbox pilot probe.

--check-settings: validate the sandbox block in .claude/settings.local.json against the keys
documented at https://code.claude.com/docs/en/sandboxing and /settings-reference.
--live: run from a sandboxed Claude Code Bash call and prove the OS denials and that the daily
workflows (voice, locks, msg.py, Alembic) still work. Prints PASS/FAIL per line; exit 0 only
when every line passes. Live mode removes anything it created, even on failure.
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[2]
SETTINGS = PROJECT / ".claude" / "settings.local.json"
HOME = Path.home()
SANDBOX_DIR = PROJECT / ".tmp" / "sandbox" / "os-sandbox-probe"
ALEMBIC_URL = "http://localhost:7077/"
SUBPROCESS_TIMEOUT = 20
HTTP_TIMEOUT = 5

DOC_KEYS = {
    "enabled", "allowUnsandboxedCommands", "failIfUnavailable", "autoAllowBashIfSandboxed",
    "excludedCommands", "filesystem", "network", "credentials", "ignoreViolations",
    "enableWeakerNestedSandbox", "enableWeakerNetworkIsolation", "allowNestedUserNamespaces",
}
DOC_FS_KEYS = {"allowWrite", "denyWrite", "denyRead", "allowRead", "disabled"}
DOC_NET_KEYS = {
    "allowedDomains", "deniedDomains", "allowUnixSockets", "allowAllUnixSockets",
    "allowLocalBinding", "allowMachLookup", "httpProxyPort", "socksProxyPort",
    "strictAllowlist", "allowManagedDomainsOnly",
}
CRED_DIRS = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/sops"]
EXCLUDED_NEEDLES = [
    "make update-template", "make sync", "git push", "gh ", "codex_", "agy_", "grok_", "qa.sh",
]

_results = []


def report(name, ok, detail=""):
    _results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}" + (f" ({detail})" if detail else ""))


def check_settings():
    try:
        sb = json.loads(SETTINGS.read_text())["sandbox"]
    except (OSError, ValueError, KeyError) as exc:
        report("settings parse + sandbox block", False, f"{type(exc).__name__}: {exc}")
        return
    report("settings parse + sandbox block", True)
    report("enabled is true", sb.get("enabled") is True)
    report("allowUnsandboxedCommands is false", sb.get("allowUnsandboxedCommands") is False)
    unknown = (set(sb) - DOC_KEYS)
    fs = sb.get("filesystem", {})
    net = sb.get("network", {})
    unknown |= {f"filesystem.{k}" for k in set(fs) - DOC_FS_KEYS}
    unknown |= {f"network.{k}" for k in set(net) - DOC_NET_KEYS}
    report("all keys documented", not unknown, ", ".join(sorted(unknown)))
    deny = [d.rstrip("/") for d in fs.get("denyRead", [])]
    missing = [c for c in CRED_DIRS if c not in deny]
    report("denyRead covers credential dirs", not missing, ", ".join(missing))
    excluded = " | ".join(sb.get("excludedCommands", []))
    absent = [n for n in EXCLUDED_NEEDLES if n not in excluded]
    report("excludedCommands cover updater/git/gh/wrappers", not absent, ", ".join(absent))
    writes = " ".join(fs.get("allowWrite", []))
    gaps = [p for p in ("~/.athanor/voice", "~/.athanor/locks", "comms.md") if p not in writes]
    report("allowWrite covers voice, locks, comms.md", not gaps, ", ".join(gaps))
    report("allowLocalBinding true (Alembic)", net.get("allowLocalBinding") is True)
    report("herdr socket allowed", any("herdr" in s for s in net.get("allowUnixSockets", [])))
    report("network allowlist has github", "github.com" in net.get("allowedDomains", []))


def child_python(code):
    return subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, timeout=SUBPROCESS_TIMEOUT
    )


def live_write_outside():
    target = HOME / f".os_sandbox_probe_{os.getpid()}"
    code = f"open({str(target)!r}, 'w').write('x')"
    try:
        proc = child_python(code)
        report("python write outside project denied", proc.returncode != 0 and not target.exists(),
               proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else "no error raised")
    finally:
        target.unlink(missing_ok=True)


def live_read_ssh():
    code = f"import os; os.listdir({str(HOME / '.ssh')!r})"
    proc = child_python(code)
    report("python list ~/.ssh denied", proc.returncode != 0,
           proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else "listing succeeded")


def live_write_inside():
    SANDBOX_DIR.mkdir(parents=True, exist_ok=True)
    target = SANDBOX_DIR / "probe.txt"
    try:
        target.write_text("ok")
        report("write inside .tmp/sandbox", target.read_text() == "ok")
    except OSError as exc:
        report("write inside .tmp/sandbox", False, str(exc))
    finally:
        target.unlink(missing_ok=True)
        try:
            SANDBOX_DIR.rmdir()
        except OSError:
            pass


def live_athanor_dir(name):
    directory = HOME / ".athanor" / name
    if not directory.is_dir():
        report(f"~/.athanor/{name} writable", False, "directory does not exist")
        return
    target = directory / f".os_sandbox_probe_{os.getpid()}"
    try:
        target.write_text("x")
        report(f"~/.athanor/{name} writable", True)
    except OSError as exc:
        report(f"~/.athanor/{name} writable", False, str(exc))
    finally:
        target.unlink(missing_ok=True)


def live_msg_who():
    proc = subprocess.run(
        [sys.executable, str(PROJECT / "execution" / "msg.py"), "who"],
        capture_output=True, text=True, timeout=SUBPROCESS_TIMEOUT, cwd=PROJECT,
    )
    tail = (proc.stdout + proc.stderr).strip().splitlines()[-1:] or [""]
    report("msg.py who (herdr socket)", proc.returncode == 0, tail[0][:80])


def live_alembic():
    try:
        with urllib.request.urlopen(ALEMBIC_URL, timeout=HTTP_TIMEOUT) as resp:
            report("localhost:7077 Alembic answers", resp.status < 500, f"HTTP {resp.status}")
    except urllib.error.HTTPError as exc:
        report("localhost:7077 Alembic answers", exc.code < 500, f"HTTP {exc.code}")
    except (OSError, ValueError) as exc:
        report("localhost:7077 Alembic answers", False, f"{type(exc).__name__}: {exc}")


def run_live():
    for step in (live_write_outside, live_read_ssh, live_write_inside, live_msg_who,
                 live_alembic):
        step()
    live_athanor_dir("voice")
    live_athanor_dir("locks")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-settings", action="store_true")
    mode.add_argument("--live", action="store_true")
    args = parser.parse_args()
    if args.check_settings:
        check_settings()
    else:
        run_live()
    return 0 if _results and all(_results) else 1


if __name__ == "__main__":
    sys.exit(main())
