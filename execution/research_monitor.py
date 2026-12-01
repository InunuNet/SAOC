#!/usr/bin/env python3
"""research_monitor.py: monthly research-update monitor, no daemon, no web fetches, no spend.

  check [--detach]   at most once per 24h: record installed CLI versions (report a change) and
                     verify pinned models are still offered (agy models, grok models).
  status             at most 2 lines: last check's changes and warnings, then
                     "research: DUE (N days since last review)" when 30 days or more.
  done --note TEXT   stamp the review date.

State: .agent/memory/scratch/research_monitor.json. Every path here fails quiet: the monitor
informs boot, it never breaks it. Claude Code is on the Stable channel by choice, so its
version is recorded but never compared with the changelog head.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT_ENV = "ATHANOR_RESEARCH_MONITOR_ROOT"
CACHE_REL = Path(".agent/memory/scratch/research_monitor.json")
CLAIM_REL = Path(".agent/memory/scratch/research_monitor.claim")
CHECK_INTERVAL_SECONDS = 24 * 3600
CLAIM_STALE_SECONDS = 3600
REVIEW_DUE_DAYS = 30
SEED_REVIEW = "2026-12-01"
PROBE_TIMEOUT_SECONDS = 15
CLIS = {"claude": "claude", "codex": "codex", "agy": "agy", "grok": "grok"}
GROK_PIN_RE = re.compile(r'^(?:STANDARD|APEX)_MODEL="([^"]+)"', re.M)
GROK_LISTED_RE = re.compile(r"^\s*[-*]\s+(\S+)", re.M)


REPO_ROOT = Path(__file__).resolve().parents[1]
CACHE_TYPES = {"last_check_ts": (int, float), "versions": dict, "findings": list,
               "last_review": str, "note": str}


def root() -> Path:
    return Path(os.environ[ROOT_ENV]).resolve() if os.environ.get(ROOT_ENV) else REPO_ROOT


def override_escapes() -> bool:
    """True when the root override resolves outside this repo (symlinks and .. included)."""
    if not os.environ.get(ROOT_ENV):
        return False
    resolved = root()
    return resolved != REPO_ROOT and REPO_ROOT not in resolved.parents


def valid_field(key: str, value) -> bool:
    if isinstance(value, bool) or not isinstance(value, CACHE_TYPES[key]):
        return False
    if key == "last_check_ts":
        return math.isfinite(value)
    if key == "findings":
        return all(isinstance(item, str) for item in value)
    return True


def load_cache() -> dict:
    """The cache with every wrong-typed known field dropped, so corruption reads as stale."""
    try:
        data = json.loads((root() / CACHE_REL).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {k: v for k, v in data.items() if k not in CACHE_TYPES or valid_field(k, v)}


def save_cache(data: dict) -> None:
    path = root() / CACHE_REL
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def run_cli(name: str, *args: str) -> str | None:
    """Stdout of `name args` or None when absent, failed or timed out."""
    binary = shutil.which(name)
    if not binary:
        return None
    try:
        done = subprocess.run([binary, *args], capture_output=True, text=True,
                              timeout=PROBE_TIMEOUT_SECONDS, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def read_versions() -> dict:
    versions = {}
    for label, binary in CLIS.items():
        out = run_cli(binary, "--version")
        lines = out.strip().splitlines() if out else []
        versions[label] = lines[0].strip() if lines else None
    return versions


def version_changes(old: dict, new: dict) -> list[str]:
    return [f"{k} {old[k]} -> {new[k]}" for k in new
            if old.get(k) and new[k] and old[k] != new[k]]


def agy_pins() -> list[str]:
    try:
        cfg = json.loads((root() / ".agent/providers/antigravity.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    pins = list(cfg.get("allowed_models") or []) + list((cfg.get("model_map") or {}).values())
    return sorted(set(p for p in pins if isinstance(p, str)))


def grok_pins() -> list[str]:
    try:
        text = (root() / "execution/grok_qa.sh").read_text(encoding="utf-8")
    except OSError:
        return []
    return sorted(set(GROK_PIN_RE.findall(text)))


def model_warnings() -> list[str]:
    warnings = []
    out = run_cli("agy", "models")
    listed = {ln.split()[0] for ln in (out or "").splitlines() if ln.split()}
    pins = agy_pins()
    if pins and not listed:
        warnings.append("agy models unverified")
    warnings += [f"agy pin {p} no longer offered" for p in pins if listed and p not in listed]
    out = run_cli("grok", "models")
    pins = grok_pins()
    listed = set(GROK_LISTED_RE.findall(out)) if out and "Available models" in out else set()
    if pins and not listed:
        warnings.append("grok models unverified (logged out?)")
    warnings += [f"grok pin {p} no longer offered" for p in pins if listed and p not in listed]
    return warnings


def cache_writable() -> bool:
    path = root() / CACHE_REL
    return os.access(path if path.exists() else path.parent, os.W_OK)


def claim_run() -> bool:
    """Atomically claim the detached probe (O_EXCL); False when held or unwritable."""
    path = root() / CLAIM_REL
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if not cache_writable():
            return False
        if time.time() - path.stat().st_mtime > CLAIM_STALE_SECONDS:
            path.unlink()
    except FileNotFoundError:
        pass
    except OSError:
        return False
    try:
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
    except OSError:
        return False
    return True


def cmd_check(args) -> int:
    cache = load_cache()
    age = time.time() - cache.get("last_check_ts", 0)
    if 0 <= age < CHECK_INTERVAL_SECONDS:
        return 0
    if args.detach:
        if claim_run():
            subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "check"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        return 0
    versions = read_versions()
    cache["findings"] = version_changes(cache.get("versions") or {}, versions) + model_warnings()
    cache["versions"] = versions
    cache["last_check_ts"] = time.time()
    cache.setdefault("last_review", SEED_REVIEW)
    save_cache(cache)
    (root() / CLAIM_REL).unlink(missing_ok=True)  # a failed save keeps the claim until stale
    return 0


def days_since_review(cache: dict) -> int:
    try:
        last = dt.date.fromisoformat(cache.get("last_review") or SEED_REVIEW)
    except ValueError:
        last = dt.date.fromisoformat(SEED_REVIEW)
    return (dt.date.today() - last).days


def cmd_status(_args) -> int:
    cache = load_cache()
    if cache.get("findings"):
        print("research: " + "; ".join(cache["findings"]))
    days = days_since_review(cache)
    if days >= REVIEW_DUE_DAYS:
        print(f"research: DUE ({days} days since last review)")
    return 0


def cmd_done(args) -> int:
    cache = load_cache()
    cache["last_review"] = dt.date.today().isoformat()
    cache["note"] = args.note
    save_cache(cache)
    print(f"research review stamped {cache['last_review']}")
    return 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    check = sub.add_parser("check")
    check.add_argument("--detach", action="store_true")
    sub.add_parser("status")
    done = sub.add_parser("done")
    done.add_argument("--note", default="")
    args = parser.parse_args(argv)
    if override_escapes():
        print(f"research_monitor: {ROOT_ENV} resolves outside the project; refused",
              file=sys.stderr)
        return 2
    try:
        return {"check": cmd_check, "status": cmd_status, "done": cmd_done}[args.cmd](args)
    except Exception as exc:  # the monitor must never break boot
        print(f"research_monitor: {type(exc).__name__}", file=sys.stderr)
        return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
