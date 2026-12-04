#!/usr/bin/env python3
"""Structural negative controls on apphosting.yaml — prove the fix wasn't (and
isn't later, by regression) achieved by the one forbidden shortcut this
contract explicitly rules out: making the Firebase Admin secrets BUILD-available.

Three checks, run individually via subcommands so the contract's assertion
list can name each one and its rationale separately:

  admin-runtime-only   FIREBASE_ADMIN_PROJECT_ID / FIREBASE_ADMIN_CLIENT_EMAIL /
                        FIREBASE_ADMIN_PRIVATE_KEY each declare availability
                        exactly [RUNTIME] — not BUILD, not both.

  no-build-secrets     No BUILD-available env entry is secret-sourced, and none
                        has a name shaped like a credential (FIREBASE_ADMIN_*,
                        *PRIVATE_KEY*, *CLIENT_EMAIL*, *_TOKEN, *_SECRET). This
                        is broader than the named-variable check above — it
                        also catches a renamed circumvention (e.g. copying the
                        admin key into a new BUILD-available variable under a
                        different name).

  site-url-unchanged   The two site origins are pinned exactly as the live/beta
                        split spec F3 states them
                        (.agent/memory/project/specs/live-beta-split/spec.md):
                        NEXT_PUBLIC_SAOC_SITE_URL https://saoc.co.za and
                        NEXT_PUBLIC_NOS_SITE_URL https://nos.saoc.co.za, plain
                        values, BUILD and RUNTIME; and the dead SITE_URL entry
                        stays deleted. (Before F3 this pinned SITE_URL to the
                        App Hosting URL and required its comment block.)

Usage: python3 check_apphosting_guard.py <apphosting.yaml> <subcommand>
Exit 0 if the named check passes, 1 with a reason otherwise.
"""
import re
import sys

import yaml

CREDENTIAL_NAME_RE = re.compile(
    r"FIREBASE_ADMIN|PRIVATE_KEY|CLIENT_EMAIL|_TOKEN$|_SECRET$", re.IGNORECASE
)
EXPECTED_SITE_ORIGINS = {
    "NEXT_PUBLIC_SAOC_SITE_URL": "https://saoc.co.za",
    "NEXT_PUBLIC_NOS_SITE_URL": "https://nos.saoc.co.za",
}
DEAD_SITE_URL = "SITE_URL"
ADMIN_VARS = ("FIREBASE_ADMIN_PROJECT_ID", "FIREBASE_ADMIN_CLIENT_EMAIL", "FIREBASE_ADMIN_PRIVATE_KEY")


def load(path: str):
    with open(path) as f:
        return yaml.safe_load(f)


def find(doc, name: str):
    for entry in doc.get("env", []):
        if entry.get("variable") == name:
            return entry
    return None


def check_admin_runtime_only(doc) -> list[str]:
    problems = []
    for name in ADMIN_VARS:
        entry = find(doc, name)
        if entry is None:
            problems.append(f"{name} is missing from apphosting.yaml entirely")
            continue
        avail = entry.get("availability", [])
        if avail != ["RUNTIME"]:
            problems.append(f"{name} availability is {avail}, expected exactly ['RUNTIME']")
    return problems


def check_no_build_secrets(doc) -> list[str]:
    problems = []
    for entry in doc.get("env", []):
        avail = entry.get("availability", [])
        if "BUILD" not in avail:
            continue
        name = entry.get("variable", "<unnamed>")
        if "secret" in entry:
            problems.append(f"{name} is BUILD-available and secret-sourced ({entry['secret']})")
        if CREDENTIAL_NAME_RE.search(name):
            problems.append(f"{name} is BUILD-available and credential-shaped by name")
    return problems


def check_site_url_unchanged(doc) -> list[str]:
    problems = []
    for name, expected in EXPECTED_SITE_ORIGINS.items():
        entry = find(doc, name)
        if entry is None:
            problems.append(f"{name} is missing from apphosting.yaml entirely")
            continue
        if entry.get("value") != expected:
            problems.append(f"{name} value is {entry.get('value')!r}, expected {expected!r}")
        if "secret" in entry:
            problems.append(f"{name} must be a plain value, not a secret")
        avail = entry.get("availability", [])
        if sorted(avail) != ["BUILD", "RUNTIME"]:
            problems.append(f"{name} availability is {avail}, expected BUILD and RUNTIME")
    if find(doc, DEAD_SITE_URL) is not None:
        problems.append(f"{DEAD_SITE_URL} must stay deleted from apphosting.yaml (spec F3: dead)")
    return problems


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: check_apphosting_guard.py <apphosting.yaml> <subcommand>", file=sys.stderr)
        return 1
    path, subcommand = sys.argv[1], sys.argv[2]
    doc = load(path)

    checks = {
        "admin-runtime-only": lambda: check_admin_runtime_only(doc),
        "no-build-secrets": lambda: check_no_build_secrets(doc),
        "site-url-unchanged": lambda: check_site_url_unchanged(doc),
    }
    if subcommand not in checks:
        print(f"unknown subcommand {subcommand!r}, expected one of {list(checks)}", file=sys.stderr)
        return 1

    problems = checks[subcommand]()
    if problems:
        print(f"{subcommand}: FAILED")
        for p in problems:
            print(f"  - {p}")
        return 1
    print(f"{subcommand}: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
