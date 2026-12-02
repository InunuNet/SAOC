#!/usr/bin/env python3
"""
contract.py — Validation Contract CLI for Athanor.
Usage:
  contract.py validate <contract.yaml>          — validate schema
  contract.py check <contract.yaml> --assertion A1 [--handoff <file>]
  contract.py gate <contract.yaml> [--phase N] [--run-checks]  — (--phase defaults to all); exit 0 iff all phase-N assertions pass; --run-checks auto-runs any missing checks first
  contract.py report <contract.yaml>            — print coverage table
  contract.py clear <contract.yaml>             — delete result files for this contract

Exit-code contract for `gate` on a specific phase number (not "all"/"max"):
  0 = every phase-N assertion passed (allowing skips only via --allow-skips).
  1 = reserved specifically for "a real codex_qa adversarial finding is among
      the failing assertions for this phase" — a genuine cross-model QA
      BLOCKED verdict, never anything else.
  2 = every other failure shape: plain shell/file_exists/etc assertion
      failures with no codex_qa assertion involved at all (the pre-existing
      contract every non-codex_qa mission relies on), a pure codex_qa
      wrapper/usage error with zero real fail verdicts (auth/network/usage
      failure, not a finding), or unresolved skips.
  ("all"/"max" phase gating always exits 2 on any failure and 0 on full
  success — the 1-vs-2 codex_qa distinction only applies to the specific-
  phase path above.)

Project-owned check kinds: `<project>/.agent/contract_kinds.json` registers extra
`type:` values so a project need not pin this file:
  {"schema": "athanor.contract-kinds/v1",
   "kinds": {"<name>": {"script": "execution/x.sh", "timeout_seconds": 200}}}
The project root is the nearest ancestor of the contract file holding `.agent/`.
A check of a registered type runs `<script> <target>` (check-level `script:`
overrides; relative paths resolve against the project root) under the codex_qa
wrapper protocol: 0 pass, 1 fail, 2 or anything else inconclusive (error). A
malformed registry, or a kind shadowing a built-in, fails validate (and so gate).

Project-owned gate hooks: the same registry may carry a `gate_hooks` list (`kinds` is then
optional), each {name, stage: pre|post, command: [argv...], on_error: open|closed,
timeout_seconds (default 120)}. `{contract}` in the command is replaced by the contract
path; cwd is the project root. Exit 0 clean, 1 a finding, anything else (or a timeout, or a
command that cannot start) an infrastructure error. Pre hooks run once before any
assertion (a finding refuses the gate, exit 1); post hooks run once after the phases, even
when they failed, and a finding or a closed error fails the gate. on_error open reports an
error and continues. --prove-nonvacuous runs hooks once; the base checkout runs none.

Known-broken assertions: a check may carry
  known_broken: {reason: "<>= 20 chars>", ref: "<issue/PR>", expires: "YYYY-MM-DD"}
(expiry at most KNOWN_BROKEN_MAX_DAYS after today; validate refuses anything else).
The check still runs. While unexpired, a `fail` is reported as KNOWN-BROKEN and does
not fail the gate; a `pass` reports the marker as stale; past expiry the marker is
ignored and the failure fails the gate. error/timeout are never excused, and a phase
with no genuine pass does not pass. See docs/VALIDATION_CONTRACTS.md.
"""
import argparse
import difflib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).parent / "checks"))
from pydeps import require  # noqa: E402
from bash_exe import bash_exe  # noqa: E402  Windows: Git Bash, never System32 WSL

require("yaml")

RESULTS_DIR = Path(".agent/memory/scratch/contract-results")
KINDS_REGISTRY = Path(".agent/contract_kinds.json")
KINDS_SCHEMA = "athanor.contract-kinds/v1"
DEFAULT_KIND_TIMEOUT_SECONDS = 200
DEFAULT_HOOK_TIMEOUT_SECONDS = 120
GATE_HOOK_STAGES = ("pre", "post")
GATE_HOOK_POSTURES = ("open", "closed")
BUILTIN_KINDS = {"shell", "codex_qa", "file_exists", "file_contains", "json_path",
                 "handoff_field", "agent_review"}
MAX_TIMEOUT_SECONDS = 86400  # 24h ceiling -- generous for CI, still finite
KNOWN_BROKEN_MAX_DAYS = 30
KNOWN_BROKEN_MIN_REASON_CHARS = 20
EVIDENCE_DISPLAY_MAX = 2000  # console print cap; storage caps match, so print is a no-op

# Top-level keys seen across the live 331-contract corpus (schema, goal-style
# prose fields, retirement metadata, etc). An unrecognized top-level key is
# very often an agent guessing a plausible-but-wrong field name (Omarchy
# failure 1) rather than a deliberate new field -- validate_cmd flags it and
# suggests the closest known key instead of silently ignoring it.
KNOWN_TOP_LEVEL_KEYS = {
    "acceptance", "amendment_2026_08_16", "amendment_2026_08_16b", "anti_patterns",
    "architect", "assertions", "autonomy", "classifications", "cleanup", "constraints",
    # enforcement_edits is READ BY check_autonomy.sh's route1_permit() as the
    # sanctioned, audited way to declare a floor-protected edit (F7/D26). It was
    # absent from this set, so any contract that used it failed validation --
    # and an invalid contract makes resolve_feature_contract.py return
    # "noncontract", which blocks EVERY write, including the one that would fix
    # the contract. The hatch was unusable and the deadlock was silent.
    "contract_ref", "coverage", "created_at", "description", "enforcement_edits",
    "exclusions", "exit_codes",
    "expected_failures", "feature", "features", "files", "files_changed", "gate_command",
    "gate_policy", "goal", "goldens", "id", "implementation_notes", "issue", "layer",
    "mechanism", "mission", "mission_id", "no_behaviour_reason", "notes", "pass_criteria", "phase1_scope",
    "phase3_traps", "phase4_gate", "phase_count", "phases", "preconditions",
    "premise_correction", "risks", "retired_reason", "schema", "scope", "side_effects",
    "slug", "spec", "status", "success_criteria", "summary", "title", "traps", "updated_at",
}


def _line_tracking_load(text):
    """Parse YAML with every mapping carrying its own source line number, so
    validation errors can say WHERE the problem is instead of leaving a
    60-assertion contract to be searched by hand.

    Each dict gains two synthetic keys: '__line__' (1-based line of the
    mapping's first key) and '__keylines__' (dict of key -> 1-based line for
    that mapping's own direct keys, not recursive). Both are stripped by
    callers that don't want them; normalize_contract's dict.get() calls
    simply ignore them.
    """
    import yaml

    class _LineLoader(yaml.SafeLoader):
        pass

    def _construct(loader, node, deep=False):
        mapping = {}
        keylines = {}
        for key_node, value_node in node.value:
            key = loader.construct_object(key_node, deep=deep)
            value = loader.construct_object(value_node, deep=deep)
            mapping[key] = value
            try:
                keylines[key] = key_node.start_mark.line + 1
            except Exception:
                pass
        mapping["__line__"] = node.start_mark.line + 1
        mapping["__keylines__"] = keylines
        return mapping

    _LineLoader.add_constructor(
        yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct
    )
    return yaml.load(text, Loader=_LineLoader)


def _raw_checks(raw):
    """Return the raw (pre-normalize) list of check dicts from either the
    @architect `assertions: {phase, checks: [...]}` shape or a plain
    `assertions: [...]` list, whichever the file actually uses."""
    assertions_raw = (raw or {}).get("assertions")
    if isinstance(assertions_raw, dict):
        return assertions_raw.get("checks", []) or []
    if isinstance(assertions_raw, list):
        return assertions_raw
    return []


def _project_root(contract_path) -> Path | None:
    """Nearest ancestor of the contract file that holds a `.agent/` directory."""
    start = Path(contract_path).resolve().parent
    home = Path.home().resolve()
    for d in (start, *start.parents):
        if d == home:
            return None  # ~/.agent is the user's global tree, never a project
        if (d / ".agent").is_dir():
            return d
    return None


def _parse_gate_hooks(data, where):
    """Return (hooks, error) from a registry dict's optional `gate_hooks` list."""
    raw = data.get("gate_hooks", [])
    if not isinstance(raw, list):
        return [], f"{where}: gate_hooks must be a list"
    hooks = []
    for i, h in enumerate(raw):
        label = f"gate_hooks[{i}]"
        if not isinstance(h, dict) or not isinstance(h.get("name"), str) or not h["name"].strip():
            return [], f"{where}: {label} needs a non-empty string `name`"
        label = f"gate hook {h['name']!r}"
        if h.get("stage") not in GATE_HOOK_STAGES:
            return [], f"{where}: {label} stage must be one of {', '.join(GATE_HOOK_STAGES)}"
        cmd = h.get("command")
        if not isinstance(cmd, list) or not cmd or not all(isinstance(t, str) for t in cmd) \
                or not cmd[0].strip():
            return [], f"{where}: {label} command must be a non-empty list of strings"
        if h.get("on_error") not in GATE_HOOK_POSTURES:
            return [], f"{where}: {label} on_error must be one of {', '.join(GATE_HOOK_POSTURES)}"
        ts = h.get("timeout_seconds", DEFAULT_HOOK_TIMEOUT_SECONDS)
        if isinstance(ts, bool) or not isinstance(ts, int) or ts <= 0:
            return [], f"{where}: {label} timeout_seconds must be a positive int"
        hooks.append({"name": h["name"], "stage": h["stage"], "command": cmd,
                      "on_error": h["on_error"], "timeout_seconds": ts})
    return hooks, None


def _load_gate_hooks(contract_path):
    """Return (hooks, root) for the project's registered gate hooks; validate has
    already refused a malformed registry, so a bad one yields no hooks here."""
    root = _project_root(contract_path)
    reg = root / KINDS_REGISTRY if root else None
    if reg is None or not reg.is_file():
        return [], root
    try:
        data = json.loads(reg.read_text())
    except (OSError, ValueError):
        return [], root
    if not isinstance(data, dict):
        return [], root
    hooks, error = _parse_gate_hooks(data, str(KINDS_REGISTRY))
    return ([] if error else hooks), root


def _run_hook(hook, contract_path, root):
    """Run one hook; return (state, rc) with state clean | finding | error."""
    cmd = [t.replace("{contract}", str(contract_path)) for t in hook["command"]]
    if not os.path.isabs(cmd[0]) and os.sep in cmd[0]:
        cmd[0] = str(root / cmd[0])
    print(f"--- gate hook {hook['name']} ({hook['stage']}) ---", flush=True)
    try:
        proc = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True,
                              timeout=hook["timeout_seconds"])
    except subprocess.TimeoutExpired:
        print(f"gate hook {hook['name']} timed out after {hook['timeout_seconds']}s")
        return "error", None
    except OSError as exc:
        print(f"gate hook {hook['name']} could not start: {type(exc).__name__}: {exc}")
        return "error", None
    out = (proc.stdout + proc.stderr).rstrip()
    if out:
        print(out)
    if proc.returncode == 0:
        return "clean", 0
    return ("finding" if proc.returncode == 1 else "error"), proc.returncode


def _run_hook_stage(stage, hooks, contract_path, root):
    """Run every hook of a stage once, in order. Return (findings, blocking errors)."""
    findings, blocked = [], []
    for hook in (h for h in hooks if h["stage"] == stage):
        state, rc = _run_hook(hook, contract_path, root)
        if state == "finding":
            print(f"HOOK FINDING: {hook['name']} ({stage}) reported a finding (exit 1)")
            findings.append(hook["name"])
        elif state == "error":
            if hook["on_error"] == "closed":
                print(f"HOOK ERROR: {hook['name']} ({stage}) failed (exit {rc}); "
                      "on_error is closed, so the gate is blocked")
                blocked.append(hook["name"])
            else:
                print(f"WARNING: gate hook {hook['name']} ({stage}) errored (exit {rc}); "
                      "on_error is open, continuing")
    return findings, blocked


def _load_kind_registry(contract_path):
    """Return (kinds, error, root). `kinds` maps name -> {script, timeout_seconds}
    and is empty when the registry is absent or malformed; `error` names the
    registry file and says what is wrong (None when absent or valid)."""
    root = _project_root(contract_path) if contract_path else None
    reg = root / KINDS_REGISTRY if root else None
    if reg is None or not reg.is_file():
        return {}, None, root
    where = f"{KINDS_REGISTRY}"
    try:
        data = json.loads(reg.read_text())
    except (OSError, ValueError) as e:
        return {}, f"{where}: unreadable or not JSON ({type(e).__name__})", root
    kinds = data.get("kinds", {}) if isinstance(data, dict) else None
    if not isinstance(data, dict) or data.get("schema") != KINDS_SCHEMA \
            or not isinstance(kinds, dict):
        return {}, f"{where}: expected {{\"schema\": \"{KINDS_SCHEMA}\", \"kinds\": {{...}}}}", root
    _, hooks_error = _parse_gate_hooks(data, where)
    if hooks_error:
        return {}, hooks_error, root
    parsed = {}
    for name, spec in kinds.items():
        if name in BUILTIN_KINDS:
            return {}, f"{where}: kind {name!r} collides with a built-in kind", root
        if not isinstance(spec, dict) or not isinstance(spec.get("script"), str) \
                or not spec["script"].strip():
            return {}, f"{where}: kind {name!r} needs a string `script`", root
        ts = spec.get("timeout_seconds", DEFAULT_KIND_TIMEOUT_SECONDS)
        if isinstance(ts, bool) or not isinstance(ts, int) or ts <= 0:
            return {}, f"{where}: kind {name!r} timeout_seconds must be a positive int", root
        parsed[name] = {"script": spec["script"], "timeout_seconds": ts}
    return parsed, None, root


def load_contract(path: str) -> dict:
    p = Path(path)
    if not p.exists():
        print(f"ERROR: contract file not found: {path}", file=sys.stderr)
        sys.exit(1)
    try:
        import yaml
        try:
            with open(p) as f:
                contract = yaml.safe_load(f)
            # An unquoted leading `! ` is a YAML tag, not shell negation:
            # `cmd: ! grep -q x f` loads as `grep -q x f`, silently
            # inverting the check (GH #1440). Block literals (`|`) are
            # untouched -- their content carries no tag.
            for ev in yaml.parse(p.read_text()):
                if isinstance(ev, yaml.ScalarEvent) and ev.tag == "!":
                    print(f"ERROR: {path} line {ev.start_mark.line + 1}: an unquoted "
                          f"leading '! ' is read by YAML as a tag and dropped, so "
                          f"'{ev.value[:60]}' would run WITHOUT its negation -- quote "
                          f"the whole command or use a block literal (|-)", file=sys.stderr)
                    sys.exit(1)
        except yaml.YAMLError as e:
            from yaml_safe import diagnose_scalar_break
            msg = f"ERROR: failed to parse {path}: {e}"
            hint = diagnose_scalar_break(p.read_text(), e)
            if hint:
                msg += f"\n  hint: {hint}"
            print(msg, file=sys.stderr)
            sys.exit(1)
    except Exception as e:
        print(f"ERROR: failed to parse {path}: {e}", file=sys.stderr)
        sys.exit(1)
    try:
        return normalize_contract(contract, path)
    except Exception as e:
        print(f"ERROR: failed to parse {path}: {e}", file=sys.stderr)
        sys.exit(1)


def _known_broken_error(marker, kind="shell", custom_kinds=()) -> str | None:
    """Return why a known_broken marker is malformed, or None when it is valid."""
    if kind == "codex_qa" or kind in custom_kinds:
        return (f"known_broken is not allowed on a {kind} check: an adversarial "
                "cross-model finding is never excusable")
    if not isinstance(marker, dict):
        return "known_broken must be a mapping with reason, ref and expires"
    reason = marker.get("reason")
    if not isinstance(reason, str) or len(reason.strip()) < KNOWN_BROKEN_MIN_REASON_CHARS:
        return f"known_broken.reason must be a string of at least {KNOWN_BROKEN_MIN_REASON_CHARS} chars"
    ref = marker.get("ref")
    if not isinstance(ref, str) or not ref.strip():
        return "known_broken.ref must be a non-empty string"
    expires = _known_broken_expiry(marker)
    if expires is None:
        return "known_broken.expires must be a date in YYYY-MM-DD form"
    if expires > date.today() + timedelta(days=KNOWN_BROKEN_MAX_DAYS):
        return f"known_broken.expires must be at most {KNOWN_BROKEN_MAX_DAYS} days from today"
    return None


def _known_broken_expiry(marker) -> date | None:
    raw = marker.get("expires")
    if isinstance(raw, date) and not isinstance(raw, datetime):
        return raw
    try:
        return date.fromisoformat(str(raw))
    except ValueError:
        return None


def normalize_contract(contract: dict, contract_path=None) -> dict:
    """
    Convert @architect-generated contract format to the internal format contract.py uses.

    @architect format:
      assertions:
        phase: 4
        checks:
          - id: A1
            description: ...
            command: grep -q "..." path

    Internal format:
      assertions:
        - id: A1
          description: ...
          verify:
            kind: shell
            cmd: grep -q "..." path
      phases:
        - id: 4
          assertions: [A1, A2, ...]

    Also normalizes:
      - slug -> spec (if spec missing)
      - goal -> description (if description missing at top level)
      - checks whose `type` is a project-registered kind (contract_kinds.json)
    """
    c = dict(contract)
    custom_kinds, _, kinds_root = _load_kind_registry(contract_path)

    # Normalize slug/feature -> spec
    if "spec" not in c and "slug" in c:
        c["spec"] = c["slug"]
    if "spec" not in c and "feature" in c:
        c["spec"] = c["feature"]

    # Normalize description -> goal
    if "goal" not in c and "description" in c:
        c["goal"] = c["description"]

    # Normalize phase-dict format: phases: {name: [{id, name, kind, verify}]}
    phases_raw = c.get("phases")
    if isinstance(phases_raw, dict):
        phase_list = []
        extra_assertions = []
        for phase_key, phase_items in phases_raw.items():
            m = re.match(r"(\d+)", str(phase_key))
            phase_id = int(m.group(1)) if m else phase_key
            assertion_ids = []
            for a in (phase_items or []):
                aid = a.get("id", "")
                verify = a.get("verify")
                if isinstance(verify, str):
                    verify = {"kind": a.get("kind", "shell"), "cmd": verify}
                elif verify is None:
                    verify = {"kind": a.get("kind", "shell"), "cmd": a.get("cmd", a.get("command", ""))}
                extra_assertions.append({
                    "id": aid,
                    "description": a.get("name", a.get("description", "")),
                    "verify": verify,
                })
                assertion_ids.append(aid)
            phase_list.append({"id": phase_id, "assertions": assertion_ids})
        c["phases"] = phase_list
        if not c.get("assertions"):
            c["assertions"] = extra_assertions

    assertions_raw = c.get("assertions", [])

    # Detect @architect dict format: {phase: N, checks: [...]}
    if isinstance(assertions_raw, dict) and "checks" in assertions_raw:
        phase_id = assertions_raw.get("phase", 1)
        try:
            phase_id = int(phase_id)
        except (TypeError, ValueError):
            pass
        checks = assertions_raw.get("checks", [])

        # GH #1317 / F6: if at least one check declares its own `phase:`
        # field, per-check phase routing is active for this whole checks:
        # list -- each check is routed to its own phase (falling back to
        # the block-level phase_id when a check omits the field), instead
        # of every check collapsing onto one block-level phase.
        per_check_phase_active = any("phase" in check for check in checks)

        # Convert checks to internal assertion list
        assertion_list = []
        assertion_ids = []
        phase_order = []
        phase_members = {}
        for check in checks:
            cid = check.get("id", "")
            desc = check.get("description", "")
            cmd = check.get("command", "")
            check_type = check.get("type", "shell")
            if check_type == "codex_qa":
                verify = {
                    "kind": "codex_qa",
                    "target": check.get("target", ""),
                    "script": check.get("script", "execution/codex_qa.sh"),
                    "timeout_seconds": check.get("timeout_seconds", 200),
                }
            elif check_type in custom_kinds:
                reg = custom_kinds[check_type]
                script = Path(check.get("script", reg["script"]))
                if not script.is_absolute():
                    script = kinds_root / script
                verify = {
                    "kind": check_type,
                    "target": check.get("target", ""),
                    "script": str(script),
                    "timeout_seconds": check.get("timeout_seconds", reg["timeout_seconds"]),
                }
            else:
                verify = {"kind": "shell", "cmd": cmd}
                if "timeout_seconds" in check:
                    verify["timeout_seconds"] = check["timeout_seconds"]
            assertion_list.append({
                "id": cid,
                "description": desc,
                "verify": verify,
                "required": check.get("required", False),
                **{k: check[k] for k in ("nonvacuous", "nonvacuous_reason", "known_broken") if k in check},
            })
            assertion_ids.append(cid)

            if per_check_phase_active:
                if "phase" in check:
                    resolved_phase = check.get("phase")
                    try:
                        resolved_phase = int(resolved_phase)
                    except (TypeError, ValueError):
                        pass
                else:
                    resolved_phase = phase_id
                if resolved_phase not in phase_members:
                    phase_order.append(resolved_phase)
                    phase_members[resolved_phase] = []
                phase_members[resolved_phase].append(cid)

        c["assertions"] = assertion_list

        # Synthesize phases if not present
        if "phases" not in c:
            if per_check_phase_active:
                c["phases"] = [
                    {"id": pid, "assertions": phase_members[pid]}
                    for pid in phase_order
                ]
            else:
                c["phases"] = [{"id": phase_id, "assertions": assertion_ids}]

    # Anything else is a shape this loader does not understand. Say so here,
    # once, for validate and gate alike -- the id-keyed mapping form
    # (`assertions: {A1: {check:, expected:}}`) used to crash both with an
    # AttributeError (GH #1450). Its `expected:` has no defined meaning, so it
    # is rejected rather than guessed at.
    shaped = c.get("assertions", [])
    if isinstance(shaped, dict):
        keys = ", ".join(list(map(str, shaped))[:3])
        raise ValueError(
            "assertions is a mapping keyed by id (%s); write a list instead -- "
            "`assertions:` then `- id: A1` / `description:` / `verify: {kind: shell, "
            "cmd: ...}` per item, with a command that exits 0 on success "
            "(e.g. `test \"$(grep -c X f)\" = 1` rather than `expected: \"1\"`)" % keys)
    if not isinstance(shaped, list) or not all(isinstance(a, dict) for a in shaped):
        raise ValueError("assertions must be a list of mappings")
    return c


def slug_from_spec(contract: dict) -> str:
    spec = contract.get("spec", "unknown")
    return Path(spec).stem.replace(" ", "-")


def results_dir(contract: dict) -> Path:
    return RESULTS_DIR / slug_from_spec(contract)


def result_file(contract: dict, assertion_id: str) -> Path:
    return results_dir(contract) / f"{assertion_id}.json"


def write_result(contract: dict, assertion_id: str, verdict: str, evidence: str):
    d = results_dir(contract)
    d.mkdir(parents=True, exist_ok=True)
    r = result_file(contract, assertion_id)
    r.write_text(json.dumps({
        "id": assertion_id,
        "verdict": verdict,
        "evidence": evidence,
        "ts": datetime.now(timezone.utc).isoformat()
    }, indent=2))


def _clamped_mtime(path: str) -> float | None:
    """Return path's mtime clamped to now() (guards against a future-dated
    file from clock skew, a bad `touch`, or a restored artifact that kept a
    future mtime), or None if the file can't be stat'd."""
    try:
        m = os.stat(path).st_mtime
    except OSError:
        return None
    now = datetime.now(timezone.utc).timestamp()
    return min(m, now)


def _candidate_paths_from_shell_cmd(cmd: str) -> list[str]:
    """Extract plausible file-path tokens from a shell command string: tokens
    containing '/' or ending in a file extension, excluding flag-like tokens
    (leading '-'). Only tokens that resolve to an existing file are kept by
    the caller."""
    try:
        tokens = shlex.split(cmd)
    except ValueError:
        return []
    candidates = []
    for tok in tokens:
        if tok.startswith("-"):
            continue
        has_slash = "/" in tok
        has_ext = bool(re.search(r"\.[A-Za-z0-9]{1,8}$", tok))
        if has_slash or has_ext:
            candidates.append(tok)
    return candidates


def _assertion_dependency_mtime(assertion: dict, handoff: str | None = None) -> tuple[float | None, str | None]:
    """Return (mtime, path) of the newest file referenced by this
    assertion's verify block, scoped to only what the assertion actually
    depends on -- never a repo-wide scan (GH #1327 QA round-1 false-positive
    finding: this harness has 80+ concurrent agents writing to
    .agent/memory/scratch/, backlog.md, active.json, etc., none of which a
    given assertion's command references).

    Returns (None, None) when no candidate dependency path can be
    identified, in which case the caller trusts the cache exactly as before
    -- no regression for that assertion.
    """
    verify = assertion.get("verify", {})
    kind = verify.get("kind", "")

    candidates: list[str] = []
    dir_candidates: list[str] = []
    if kind == "shell":
        for p in _candidate_paths_from_shell_cmd(verify.get("cmd", "")):
            if os.path.isfile(p):
                candidates.append(p)
            elif os.path.isdir(p):
                dir_candidates.append(p)
    elif kind in ("file_exists", "file_contains", "json_path"):
        path = verify.get("path", "")
        if path and os.path.isfile(path):
            candidates = [path]
    elif kind == "codex_qa" or kind not in BUILTIN_KINDS:
        target = verify.get("target", "")
        if target and "://" not in target and os.path.isfile(target):
            candidates = [target]
    elif kind == "handoff_field":
        if handoff and os.path.isfile(handoff):
            candidates = [handoff]

    best_mtime = None
    best_path = None
    for p in candidates:
        m = _clamped_mtime(p)
        if m is None:
            continue
        if best_mtime is None or m > best_mtime:
            best_mtime = m
            best_path = p

    # Directory-only path tokens (e.g. `pytest tests/ -q`, `grep -rlq ... dir/`)
    # are not dropped: walk the single referenced directory (scoped to that
    # one candidate, never a repo-wide scan) and fold its newest file's
    # clamped mtime into the comparison.
    for d in dir_candidates:
        for root, _dirs, files in os.walk(d):
            for fname in files:
                fpath = os.path.join(root, fname)
                m = _clamped_mtime(fpath)
                if m is None:
                    continue
                if best_mtime is None or m > best_mtime:
                    best_mtime = m
                    best_path = fpath
    return best_mtime, best_path


def _multiline_python3_c_violation(cmd: str) -> bool:
    """True iff cmd invokes python3/python with -c and the -c argument's own
    value contains an actual raw newline (chr(10)). Only the -c argument
    itself is checked -- not the whole command string -- so a literal
    backslash-n substring (e.g. inside a regex r'\\n' or string 'a\\nb') does
    not false-positive; that is normal single-line python source, not
    evidence of a multiline script."""
    if "python3" not in cmd and "python" not in cmd:
        return False
    try:
        tokens = shlex.split(cmd)
    except ValueError:
        return False
    for i, tok in enumerate(tokens):
        if tok == "-c" and i > 0 and i + 1 < len(tokens) and tokens[i - 1].split("/")[-1] in ("python3", "python"):
            return "\n" in tokens[i + 1]
    return False


def _load_assertion_lint():
    """Import the assertion_lint module. Returns (module, None) or
    (None, exception). A missing lint must never read as a clean lint, so
    callers that gate on it turn the exception into a visible refusal.

    Loaded by file path, never by module name: checks/ sits first on
    sys.path, and a stale pre-v3.8.49 checks/assertion_lint.py left in a
    downstream tree shadowed this one (MacOS Tweaks, 2026-10-25)."""
    try:
        import importlib.util
        path = Path(__file__).resolve().parent / "assertion_lint.py"
        spec = importlib.util.spec_from_file_location("assertion_lint", path)
        if spec is None or spec.loader is None:
            raise ImportError("assertion_lint not found at %s" % path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules["assertion_lint"] = module
        return module, None
    except Exception as exc:
        return None, exc


def _attributed_and_chain_script(cmd: str) -> str:
    """Rewrite a top-level `A && B && C` command so that on failure, the
    captured evidence names exactly which conjunct failed (Omarchy failure
    6) -- without changing behaviour for a chain that fully succeeds, and
    without touching a command that has no top-level `&&` at all.

    Behaviourally equivalent to running `cmd` verbatim: the rewritten script
    still stops at the first conjunct whose exit code is non-zero and exits
    with that same code; if every conjunct succeeds it exits 0, exactly what
    a real `&&` chain that reaches its end does.
    """
    lint_mod, _exc = _load_assertion_lint()
    if lint_mod is None:
        return cmd  # only affects evidence wording; the lint refusal is loud elsewhere
    parts = [t for t, _ in lint_mod._split_top_level(cmd, {"&&"})]
    if len(parts) <= 1:
        return cmd
    lines = []
    for part in parts:
        lines.append(part)
        lines.append("_ARLINT_RC=$?")
        lines.append(
            f'if [ "$_ARLINT_RC" -ne 0 ]; then printf "FAILED CONJUNCT: %s\\n" '
            f"{shlex.quote(part)} >&2; exit $_ARLINT_RC; fi"
        )
    lines.append("exit 0")
    return "\n".join(lines) + "\n"


def _timeout_seconds_error(ts) -> str | None:
    """Same rule validate_cmd already enforces at file-scan time; now also
    callable at the point check_cmd is about to consume the value."""
    # A float is accepted. subprocess.run's timeout takes one natively, and
    # sub-second timeouts are how a test asserts that a declared timeout
    # actually overrides the CLI default without sleeping for a whole second.
    # Rejecting them made that assertion fail, and because it lives in the
    # full-suite regression check it reddened the gate of EVERY feature that
    # runs the whole suite, in every project, whatever the feature touched --
    # each one paying for a pristine-worktree reproduction to establish that
    # the failure was the harness's and not theirs. Reported by alembic-39
    # 2026-09-21. bool is still rejected: True is not a timeout.
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return f"must be a number, got {type(ts).__name__}"
    if ts <= 0:
        return f"must be positive, got {ts}"
    if ts > MAX_TIMEOUT_SECONDS:
        return f"exceeds max {MAX_TIMEOUT_SECONDS}s, got {ts}"
    return None


def _profile_test_cmd() -> str:
    """`test_cmd` from .agent/profile.json under the cwd, or '' when absent or unreadable."""
    try:
        data = json.loads(Path(".agent/profile.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    value = data.get("test_cmd") if isinstance(data, dict) else None
    return value.strip() if isinstance(value, str) else ""


def _strict_behaviour_errors(contract, assertions, behavioural_count, err):
    """--strict: a contract must run something, not only inspect files."""
    reason = contract.get("no_behaviour_reason")
    reason_ok = isinstance(reason, str) and bool(reason.strip())
    if "no_behaviour_reason" in contract and not reason_ok:
        err("no_behaviour_reason must be a non-blank string explaining why no check can "
            "execute the change")
    if not assertions or behavioural_count or reason_ok:
        return
    test_cmd = _profile_test_cmd()
    hint = (f"add the project's test command as a check: {test_cmd}" if test_cmd else
            "run `python3 execution/test_cmd.py ensure` (detects or scaffolds the project's "
            "test command and records test_cmd in .agent/profile.json) and add it as a check")
    err("no behavioural assertion: every shell check only inspects files (test/grep/cat/...), "
        "so a green gate would not prove the code ran. Add a check that executes the change "
        f"(python3/bash/make/...); {hint}. For docs-only work with nothing to run, set a "
        "top-level no_behaviour_reason: <why>. test_cmd lives in .agent/profile.json")


def validate_cmd(args):
    contract = load_contract(args.contract)
    errors = []
    custom_kinds, kinds_error, _ = _load_kind_registry(args.contract)

    # Second, line-tracking parse of the same file purely for diagnostics --
    # never used for the actual schema decisions above, only to attach a
    # line number and to inspect fields normalize_contract already discarded
    # or coerced (e.g. a non-numeric phase, a `verify: {cmd: ...}` typo).
    raw_text = Path(args.contract).read_text()
    try:
        raw = _line_tracking_load(raw_text)
    except Exception:
        raw = {}
    if not isinstance(raw, dict):
        raw = {}
    root_line = raw.get("__line__", 1)
    root_keylines = raw.get("__keylines__", {})

    def err(msg, line=None):
        errors.append(f"{msg} (line {line if line is not None else root_line})")

    # Unknown top-level keys -- Omarchy failure 1. An agent guessing a
    # plausible-but-wrong field name (`contract_slug` for `slug`) previously
    # got only "Missing required field", never told what it actually wrote.
    for key in raw:
        if key in ("__line__", "__keylines__") or key in KNOWN_TOP_LEVEL_KEYS:
            continue
        suggestion = difflib.get_close_matches(key, KNOWN_TOP_LEVEL_KEYS, n=1, cutoff=0.4)
        line = root_keylines.get(key, root_line)
        if suggestion:
            err(f"Unknown top-level key {key!r} -- did you mean {suggestion[0]!r}?", line)
        else:
            err(f"Unknown top-level key {key!r}", line)

    # Required fields
    for field in ["schema", "created_at", "assertions"]:
        if field not in contract:
            err(f"Missing required field: {field}")
    if "spec" not in contract and "slug" not in contract:
        err("Missing required field: spec or slug")

    if contract.get("schema") != "athanor.contract/v1":
        err(f"Unknown schema: {contract.get('schema')}")

    assertions = contract.get("assertions", [])
    if len(assertions) == 0:
        err("assertions list is empty -- a contract must declare at least one assertion")

    # Raw (pre-normalize) checks, for line numbers, duplicate-id locations
    # and the un-coerced `phase:`/`verify:` field values normalize_contract
    # already massaged away.
    raw_checks = _raw_checks(raw)
    lines_by_id = {}       # id -> list of every line it was declared on
    raw_check_by_line = {}  # line -> raw check dict, for phase/verify lookups
    for rc in raw_checks:
        if not isinstance(rc, dict):
            continue
        rc_id = rc.get("id", "")
        rc_line = rc.get("__line__", root_line)
        lines_by_id.setdefault(rc_id, []).append(rc_line)
        raw_check_by_line[rc_line] = rc

    for rc_id, locs in lines_by_id.items():
        if len(locs) > 1:
            where = ", ".join(f"line {ln}" for ln in locs)
            err(f"Duplicate assertion ID: {rc_id} ({where})", locs[0])

    if kinds_error:
        err(kinds_error)

    ids = set()
    binary_kinds = {"shell", "file_exists", "file_contains", "json_path", "handoff_field",
                    "codex_qa", *custom_kinds}
    binary_count = 0
    behavioural_count = 0
    assertion_lint, lint_exc = _load_assertion_lint()
    if assertion_lint is None:
        err(f"assertion_lint could not be imported ({type(lint_exc).__name__}: {lint_exc}) "
            "-- refusing to validate without the assertion lint")

    for i, a in enumerate(assertions):
        aid = a.get("id", "")
        # Best-effort: match this normalized assertion back to its raw check
        # by id (falls back to positional index when ids repeat/are absent).
        occ = lines_by_id.get(aid, [])
        ln = occ[0] if occ else root_line
        raw_check = raw_check_by_line.get(ln, {})

        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9_-]*$", aid):
            err(f"Invalid assertion ID: {aid}", ln)
        ids.add(aid)
        if not a.get("description", ""):
            err(f"Assertion {aid} missing description", ln)
        if "nonvacuous" in a and not isinstance(a["nonvacuous"], bool):
            err(f"Assertion {aid}: nonvacuous must be true or false, got {a['nonvacuous']!r}", ln)
        elif a.get("nonvacuous") is False and not (
                isinstance(a.get("nonvacuous_reason"), str) and a["nonvacuous_reason"].strip()):
            err(f"Assertion {aid}: nonvacuous: false requires a non-empty nonvacuous_reason", ln)
        if "known_broken" in a:
            kb_error = _known_broken_error(a["known_broken"], a.get("verify", {}).get("kind", "shell"),
                                          custom_kinds)
            if kb_error:
                err(f"Assertion {aid}: {kb_error}", ln)
        if "verify" not in a:
            err(f"Assertion {aid} missing verify block", ln)
        elif a["verify"].get("kind") in binary_kinds:
            binary_count += 1

        verify = a.get("verify", {})
        if (verify.get("kind") == "codex_qa" or verify.get("kind") in custom_kinds) \
                and not isinstance(verify.get("target", ""), str):
            err(f"Assertion {aid}: target must be a string, got "
                f"{type(verify['target']).__name__} ({verify['target']!r})", ln)
        ts = verify.get("timeout_seconds")
        if ts is not None:
            ts_error = _timeout_seconds_error(ts)
            if ts_error:
                err(f"Assertion {aid}: timeout_seconds {ts_error}", ln)

        # Omarchy failure 2, and the sharpest of the six: `verify: {cmd: ...}`
        # under `checks:` normalizes to an EMPTY command. An empty command is
        # a bash script that exits 0 -- the gate would record a pass for an
        # assertion that runs nothing. F19 (notes-f19.md §5) widens this: a
        # check with NO `command:` key at all normalizes the exact same way
        # and was NOT caught here, so it was silently counted toward
        # "machine-verifiable" under --strict -- a check that runs nothing
        # certifying itself as verified is the presence-not-function disease
        # one layer up from boot_panel's. And a non-string `command:` (a YAML
        # list, say) crashed this function outright on cmd.strip() -- a
        # malformed contract deserves a diagnostic naming the assertion, never
        # an uncaught traceback that reads as a harness crash.
        cmd = verify.get("cmd", "")
        if verify.get("kind") == "shell" and not isinstance(cmd, str):
            err(f"Assertion {aid}: command must be a string, got "
                f"{type(cmd).__name__} ({cmd!r}) -- a non-string command "
                f"cannot be executed", ln)
            cmd = ""
        elif verify.get("kind") == "shell" and not cmd.strip():
            if isinstance(raw_check.get("verify"), dict):
                err(f"Assertion {aid}: resolved command is empty -- this check used "
                    f"`verify:` (with a nested `cmd:`) instead of the top-level "
                    f"`command:` key checks: expects; an empty command always exits 0 "
                    f"and would always record a pass", ln)
            else:
                err(f"Assertion {aid}: no command -- this check has no `command:` "
                    f"key at all and would run nothing; an empty command always "
                    f"exits 0 and must not be counted as machine-verifiable", ln)

        # Omarchy failure 3. `phase: "4"` on an individual check survives
        # today only because normalize_contract happens to int() it; a
        # non-numeric value like `phase: four` silently produces a phase no
        # `--phase N` can ever select.
        if "phase" in raw_check:
            raw_phase = raw_check.get("phase")
            try:
                int(raw_phase)
            except (TypeError, ValueError):
                err(f"Assertion {aid}: phase must be an int, got "
                    f"{type(raw_phase).__name__} {raw_phase!r}", ln)

        # Detect prohibited multiline python3 -c pattern. This prohibition is
        # correct -- nesting python source inside a YAML scalar inside a
        # shell -c string is where quoting breaks -- but must name the
        # SUPPORTED alternative (a heredoc), not advise a single-line
        # grep/test the affected contracts cannot use.
        if _multiline_python3_c_violation(cmd):
            err(
                f"Assertion {aid}: multiline 'python3 -c' is prohibited -- "
                "use a heredoc instead, which validates and executes correctly: "
                "command: |\\n  python3 - <<'PY'\\n  ...python source...\\n  PY "
                "(see docs/harness/assertion-shape.md)",
                ln,
            )

        # Two lint rules, both about a verdict that does not actually depend
        # on what the assertion claims to test (delivery-integrity M2).
        if verify.get("kind") in custom_kinds:
            behavioural_count += 1  # a registered kind runs its own code: fail open
        if assertion_lint is not None and verify.get("kind") == "shell" and cmd.strip():
            if assertion_lint.classify_command(cmd) == "behavioural":
                behavioural_count += 1
            for finding in assertion_lint.lint_command(cmd):
                err(f"Assertion {aid}: {finding['rule']} -- {finding['message']}", ln)
            for advice in assertion_lint.advise_command(cmd):
                print(f"  WARNING Assertion {aid}: {advice['rule']} -- {advice['message']}")

    strict = getattr(args, "strict", False)
    if strict and binary_count == 0 and len(assertions) > 0:
        err("No binary assertions (shell/file_exists/file_contains/json_path/handoff_field). "
            "Contracts must have at least one machine-verifiable assertion.")
    if strict:
        _strict_behaviour_errors(contract, assertions, behavioural_count, err)

    if errors:
        for e in errors:
            print(f"  x {e}")
        sys.exit(1)

    binary_pct = int(100 * binary_count / len(assertions)) if assertions else 0
    print(f"Contract valid: {len(assertions)} assertions "
          f"({binary_count} binary/{len(assertions)-binary_count} agent_review, {binary_pct}% machine-verifiable), "
          f"schema={contract['schema']}")


# Seconds a check's leftover process group gets after SIGTERM before SIGKILL.
REAP_GRACE_SECONDS = 2


# The group's leader: a do-nothing process that ignores SIGTERM, so it holds
# the group id until the final SIGKILL and the id can never be reused mid-reap.
_SENTINEL_SRC = ("import signal, time\n"
                 "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                 "signal.signal(signal.SIGHUP, signal.SIG_IGN)\n"
                 "time.sleep(86400)\n")


def _group_has_others(pgid, sentinel_pid):
    """True when some process other than the sentinel is still in the group."""
    try:
        out = subprocess.run(["pgrep", "-g", str(pgid)], capture_output=True,
                             text=True, timeout=5).stdout.split()
    except (OSError, subprocess.TimeoutExpired):
        return True
    return any(p != str(sentinel_pid) for p in out)


_GATE_REGISTRY_ENV = "ATHANOR_GUARD_REGISTRIES"  # same name as host_guard.REGISTRIES_ENV
_GATE_REGISTRY = None  # this gate's host_guard.Registry; None off POSIX or without host_guard.py


def _open_gate_registry():
    """Become a registry participant (host_guard.Registry): a guard started by a check registers
    its child group here, so the gate can reach it; the gate registers each check's group with
    every guard above it. Returns None when that is unavailable. Never raises."""
    if os.name == "nt":
        return None
    here = str(Path(__file__).resolve().parent)
    try:
        if here not in sys.path:
            sys.path.insert(0, here)
        import host_guard
        return host_guard.Registry()
    except (ImportError, OSError):
        return None


def _registered_groups():
    """Live process groups that guards under this gate's checks registered."""
    if _GATE_REGISTRY is None:
        return []
    return _GATE_REGISTRY.live_groups()


def _signal_groups(pgids, sig):
    for pgid in pgids:
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, PermissionError):
            pass


def _reap_group(sentinel):
    """Terminate every process left in a check's group, then the sentinel that
    leads it, and the groups guards below the check registered (they sit in their
    own sessions). Survivors get SIGTERM and REAP_GRACE_SECONDS before SIGKILL; an
    empty group costs no wait. Never raises."""
    import signal
    import time
    pgid = sentinel.pid
    nested = _registered_groups()
    try:
        if nested or _group_has_others(pgid, pgid):
            os.killpg(pgid, signal.SIGTERM)
            _signal_groups(nested, signal.SIGTERM)
            deadline = time.monotonic() + REAP_GRACE_SECONDS
            while time.monotonic() < deadline and (
                    _group_has_others(pgid, pgid) or _registered_groups()):
                time.sleep(0.1)
        _signal_groups(_registered_groups(), signal.SIGKILL)
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        sentinel.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _taskkill_tree(pid):
    """Windows: end a process and everything it started. Never raises."""
    try:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(pid)],
                       capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        pass


def _run_check_windows(argv, env, cwd, timeout):
    """_run_check_reaped for Windows, which has no process groups, setpgid or
    preexec_fn. A timeout ends the whole process tree with taskkill; a child that
    outlives a check that finished on its own is NOT reaped (a documented limit)."""
    # The check is a temp .sh with a shebang; Windows cannot execute it directly
    if isinstance(argv, (str, os.PathLike)):
        argv = [bash_exe(), os.fspath(argv)]
    proc = subprocess.Popen(argv, env=env, cwd=cwd, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        _taskkill_tree(proc.pid)
        proc.kill()
        proc.wait()
        for pipe in (proc.stdout, proc.stderr):
            pipe.close()
        raise
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)


GUARD_GATE_WAIT_DEFAULT = 300
GUARD_POLL_SECONDS = 5
GUARD_CHECK_TIMEOUT = 30
_GUARD_WAITED = 0.0  # seconds this process has already spent waiting: the budget is cumulative


def _await_host_guard():
    """Before a check: wait for host_guard.py check to pass (poll 5 s), then run anyway with a
    WARN line. ATHANOR_GUARD_GATE_WAIT (default 300 s) is one budget per process: every second
    actually waited, even when the pressure clears early, is subtracted from what later checks get.
    Silent when the host is healthy; a missing host_guard.py never blocks a gate.
    Checks run one at a time, never in parallel (#1527)."""
    global _GUARD_WAITED
    guard = Path(__file__).resolve().parent / "host_guard.py"
    if not guard.exists():
        return
    try:
        wait = int(os.environ.get("ATHANOR_GUARD_GATE_WAIT", GUARD_GATE_WAIT_DEFAULT))
    except ValueError:
        wait = GUARD_GATE_WAIT_DEFAULT
    started = time.monotonic()
    deadline = started + max(wait - _GUARD_WAITED, 0)
    try:
        while True:
            try:
                res = subprocess.run([sys.executable, str(guard), "check"], capture_output=True,
                                     text=True, timeout=GUARD_CHECK_TIMEOUT)
            except (OSError, subprocess.SubprocessError):
                return
            if res.returncode == 0:
                return
            if time.monotonic() >= deadline:
                print(f"WARN host_guard: host under pressure after waiting "
                      f"{time.monotonic() - started:.0f}s, running the check anyway: "
                      f"{res.stderr.strip()}")
                return
            time.sleep(min(GUARD_POLL_SECONDS, max(deadline - time.monotonic(), 0.05)))
    finally:
        _GUARD_WAITED += time.monotonic() - started


def _run_check_reaped(argv, env, cwd, timeout):
    """subprocess.run for one check, except that nothing the check starts
    outlives it -- pass, fail or timeout. A server a check starts and forgets
    (a `next start` whose `next-server` child survives the parent's SIGTERM)
    otherwise leaks one process and one port per gate run (saoc-nos-site-77,
    2026-10-17).

    A sentinel process leads a fresh process group and the check joins it as
    an ordinary member. The check is therefore never a group leader (its own
    setsid() still works), its exit status reaches the caller unchanged, and
    the group id stays reserved until the reap is finished. A child that
    calls setsid() leaves the group and is not reaped. On timeout the gate
    does not wait for such a child to close the output pipes.
    """
    if os.name == "nt":
        return _run_check_windows(argv, env, cwd, timeout)
    sentinel = subprocess.Popen([sys.executable, "-c", _SENTINEL_SRC],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                preexec_fn=lambda: os.setpgid(0, 0))
    pgid = sentinel.pid
    if _GATE_REGISTRY is not None:
        _GATE_REGISTRY.register(pgid)
    try:
        proc = subprocess.Popen(argv, env=env, cwd=cwd, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True,
                                preexec_fn=lambda: os.setpgid(0, pgid))
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            for pipe in (proc.stdout, proc.stderr):
                pipe.close()
            raise
    finally:
        _reap_group(sentinel)
        if _GATE_REGISTRY is not None:
            _GATE_REGISTRY.done(pgid)
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)


def _registered_kinds(contract_path) -> dict:
    return _load_kind_registry(contract_path)[0]


def _run_wrapper(name, script, target, timeout, fail_prefix, error_prefix, pass_text):
    """Run `<script> <target>` under the wrapper protocol (0 pass, 1 fail,
    2 inconclusive, anything else inconclusive). Returns (verdict, evidence)."""
    try:
        result = subprocess.run([script, target], capture_output=True,
                                text=True, timeout=timeout, cwd=_RUN_CWD)
    except subprocess.TimeoutExpired:
        return "error", (f"{name} wrapper exceeded {timeout}s supervisory timeout "
                         "(check_cmd level, independent of the wrapper's own internal timeout)")
    except OSError as e:
        return "error", f"{name} wrapper could not run {script!r}: {type(e).__name__}: {e}"
    rc = result.returncode
    if rc == 0:
        return "pass", pass_text
    if rc == 1:
        return "fail", fail_prefix + result.stdout.strip()[:EVIDENCE_DISPLAY_MAX]
    if rc == 2:
        return "error", error_prefix + (result.stdout + result.stderr).strip()[:EVIDENCE_DISPLAY_MAX]
    return "error", (f"{name} wrapper exited {rc} (neither 0, 1, nor 2) -- treated as "
                     "inconclusive, not a QA fail")


def check_cmd(args):
    contract = load_contract(args.contract)
    assertion_id = args.assertion

    assertion = next((a for a in contract.get("assertions", []) if a["id"] == assertion_id), None)
    if not assertion:
        print(f"ERROR: assertion {assertion_id} not found in contract", file=sys.stderr)
        sys.exit(1)

    verify = assertion.get("verify", {})
    kind = verify.get("kind", "")
    verdict = "fail"
    evidence = ""

    if kind == "shell":
        cmd = verify.get("cmd", "")
        expected_exit = verify.get("expect_exit", 0)
        timeout = verify.get("timeout_seconds")
        if timeout is not None:
            ts_error = _timeout_seconds_error(timeout)
            if ts_error:
                evidence = f"Invalid timeout_seconds: {ts_error}"
                write_result(contract, assertion_id, "fail", evidence)
                print(f"FAIL {assertion_id} ({kind}): FAIL")
                print(f"   {evidence[:EVIDENCE_DISPLAY_MAX]}")
                sys.exit(1)
        if timeout is None:
            timeout = getattr(args, "timeout_seconds", DEFAULT_TIMEOUT_SECONDS)

        # Defence in depth on the F8 "empty command" defect: `verify:
        # {cmd: ...}` under `checks:` normalizes to an empty command, and an
        # empty bash script always exits 0. validate_cmd rejects this at
        # authoring time, but check_cmd must never record a pass for it
        # either, in case a contract reaches `check` without having been
        # validated first.
        if not cmd.strip():
            evidence = ("empty command -- this assertion runs nothing; an empty "
                        "bash script always exits 0, refusing to record a pass")
            write_result(contract, assertion_id, "fail", evidence)
            print(f"FAIL {assertion_id} ({kind}): FAIL")
            print(f"   {evidence[:EVIDENCE_DISPLAY_MAX]}")
            sys.exit(1)

        # F5/F6: refuse to run (and never record a verdict for) an assertion
        # whose command shape cannot report a real failure -- validate alone
        # is not enough, because check/gate --run-checks never calls it.
        lint_mod, lint_exc = _load_assertion_lint()
        if lint_mod is None:
            lint_findings = [{"rule": "assertion_lint-unavailable", "message": (
                f"assertion_lint could not be imported ({type(lint_exc).__name__}) -- "
                "refusing to record a pass without the lint")}]
        else:
            lint_findings = lint_mod.lint_command(cmd)
        if lint_findings:
            evidence = ("assertion_lint rejected this command: " + "; ".join(
                f"{f['rule']}: {f['message']}" for f in lint_findings))[:EVIDENCE_DISPLAY_MAX]
            write_result(contract, assertion_id, "fail", evidence)
            print(f"FAIL {assertion_id} ({kind}): FAIL")
            print(f"   {evidence[:EVIDENCE_DISPLAY_MAX]}")
            sys.exit(1)

        _await_host_guard()
        tf_name = None
        try:
            import tempfile
            # Always execute via a temp bash script (no shell=True, no branching on
            # command content). Writes cmd verbatim -- no mutation of any kind --
            # so literal "\n" sequences inside quoted arguments are never rewritten.
            # The one exception is a top-level `&&` chain, which is rewritten to
            # attribute a failure to its specific conjunct (see
            # _attributed_and_chain_script) while remaining behaviourally
            # identical to running cmd verbatim.
            with tempfile.NamedTemporaryFile(mode="w", suffix=".sh", delete=False, newline="\n") as tf:
                tf.write("#!/usr/bin/env bash\n" + _attributed_and_chain_script(cmd))
                tf_name = tf.name
            os.chmod(tf_name, 0o755)
            # Prefer the project's own .venv for bare python3/pip PATH resolution, so
            # assertions checking installed-package/interpreter state see the venv that
            # actually runs the project, not whatever ambient PATH invoked contract.py.
            # Only affects bare-name resolution; already-hardcoded interpreter paths in
            # an assertion's own cmd string are untouched. No .venv -> no env= override.
            run_env = None
            venv_python = Path(_RUN_CWD or Path.cwd()) / ".venv" / "bin" / "python3"
            if venv_python.exists():
                run_env = os.environ.copy()
                run_env["PATH"] = str(venv_python.parent) + os.pathsep + run_env.get("PATH", "")
            # the wait above is this gate's budget: a gate nested inside a check never waits again
            run_env = dict(run_env if run_env is not None else os.environ)
            run_env["ATHANOR_GUARD_GATE_WAIT"] = "0"
            if _GATE_REGISTRY is not None:
                run_env[_GATE_REGISTRY_ENV] = os.environ[_GATE_REGISTRY_ENV]
            result = _run_check_reaped(tf_name, run_env, _RUN_CWD, timeout)
            evidence = (result.stdout + result.stderr).strip()[:EVIDENCE_DISPLAY_MAX]
            # Reserved skip exit code (autotools convention): checked BEFORE
            # comparison against expect_exit -- exit 77 always means skip,
            # regardless of what expect_exit was configured to.
            if result.returncode == 77:
                verdict = "skip"
            else:
                verdict = "pass" if result.returncode == expected_exit else "fail"
        except subprocess.TimeoutExpired:
            # Distinct RED, not FAIL (platform-scoped-delivery D8): a check
            # that never finished proved nothing about the code under test --
            # conflating it with FAIL taught the false-RED-under-load pattern
            # measured 2026-09-01. TIMEOUT is never convertible to SKIP (the
            # exit-77 branch above is untouched) and never suppressible by
            # --allow-skips (gate_cmd counts it in `failing`, same as fail).
            evidence = f"did not finish within {timeout}s (Command timed out after {timeout}s)"
            verdict = "timeout"
        finally:
            if tf_name:
                try: os.unlink(tf_name)
                except: pass

    elif kind == "codex_qa":
        verdict, evidence = _run_wrapper(
            "codex_qa", verify.get("script", "execution/codex_qa.sh"),
            verify.get("target", ""), verify.get("timeout_seconds", 200),
            "CODEX_QA_FAIL: ", "CODEX_QA_WRAPPER_ERROR: ", "codex_qa PASS")

    elif kind in _registered_kinds(args.contract):
        verdict, evidence = _run_wrapper(
            kind, verify.get("script", ""), verify.get("target", ""),
            verify.get("timeout_seconds", DEFAULT_KIND_TIMEOUT_SECONDS),
            f"{kind}: ", f"{kind} inconclusive: ", f"{kind} PASS")

    elif kind == "file_exists":
        path = verify.get("path", "")
        exists = _run_path(path).exists()
        verdict = "pass" if exists else "fail"
        evidence = f"Path {'exists' if exists else 'does not exist'}: {path}"

    elif kind == "file_contains":
        path = verify.get("path", "")
        pattern = verify.get("pattern", "")
        # Translate POSIX bracket expressions to Python regex equivalents
        posix_to_python = {
            "[:space:]": r"\s",
            "[:alpha:]": r"[a-zA-Z]",
            "[:digit:]": r"\d",
            "[:alnum:]": r"[a-zA-Z0-9]",
        }
        py_pattern = pattern
        for posix, python_equiv in posix_to_python.items():
            py_pattern = py_pattern.replace(f"[{posix}]", python_equiv)
        try:
            content = _run_path(path).read_text()
            found = bool(re.search(py_pattern, content))
            verdict = "pass" if found else "fail"
            evidence = f"Pattern {'found' if found else 'not found'}: {pattern!r} in {path}"
        except FileNotFoundError:
            verdict = "fail"
            evidence = f"File not found: {path}"

    elif kind == "json_path":
        path = verify.get("path", args.handoff or "")
        jsonpath = verify.get("jsonpath", "")
        expected = verify.get("equals")
        try:
            data = json.loads(_run_path(path).read_text())
            # Simple dot-notation traversal
            keys = jsonpath.lstrip("$.").split(".")
            val = data
            for k in keys:
                if isinstance(val, dict):
                    val = val.get(k)
                else:
                    val = None
                    break
            if expected is not None:
                verdict = "pass" if val == expected else "fail"
                evidence = f"Value at {jsonpath}: {val!r} (expected {expected!r})"
            else:
                verdict = "pass" if val is not None else "fail"
                evidence = f"Value at {jsonpath}: {val!r}"
        except Exception as e:
            verdict = "fail"
            evidence = str(e)

    elif kind == "handoff_field":
        handoff_file = args.handoff
        if not handoff_file:
            verdict = "skip"
            evidence = "No handoff file provided (--handoff)"
        else:
            jsonpath = verify.get("jsonpath", "")
            try:
                data = json.loads(Path(handoff_file).read_text())
                keys = jsonpath.lstrip("$.").split(".")
                val = data
                for k in keys:
                    if isinstance(val, dict):
                        val = val.get(k)
                    elif isinstance(val, list):
                        break
                    else:
                        val = None
                        break
                verdict = "pass" if val is not None else "fail"
                evidence = f"Field {jsonpath}: {'present' if val is not None else 'missing'}"
            except Exception as e:
                verdict = "fail"
                evidence = str(e)

    elif kind == "agent_review":
        rubric = verify.get("rubric", "")
        verdict = "skip"
        evidence = f"Agent review required. Rubric: {rubric[:200]}"
        print(f"SKIP {assertion_id}: agent_review — qa must verify manually")
        print(f"   Rubric: {rubric}")

    else:
        verdict = "fail"
        evidence = f"Unknown verify kind: {kind}"

    write_result(contract, assertion_id, verdict, evidence)
    icon = ("PASS" if verdict == "pass" else
            "SKIP" if verdict == "skip" else
            "ERROR" if verdict == "error" else
            "TIMEOUT" if verdict == "timeout" else
            "FAIL")
    print(f"{icon} {assertion_id} ({kind}): {verdict.upper()}")
    if evidence:
        print(f"   {evidence[:EVIDENCE_DISPLAY_MAX]}")
    sys.exit(0 if verdict in ("pass", "skip") else 1)


def _phase_sort_key(pid):
    """Sort key for phase ids that tolerates a mix of int and str types.

    Int-valued ids (or ints-in-string-form) sort first, in numeric order;
    any id that can't be parsed as an int sorts after, alphabetically. This
    lets `gate --phase all`/`max` order phases without ever raising
    TypeError on a contract that mixes int and str phase ids.
    """
    try:
        return (0, int(pid))
    except (TypeError, ValueError):
        return (1, str(pid))


def _phase_matches(phase_id, target_str: str) -> bool:
    if str(phase_id) == target_str:
        return True
    try:
        return int(phase_id) == int(target_str)
    except (ValueError, TypeError):
        return False


# --- structured gate report (athanor.gate-report/v1) -------------------------
# Opt-in via `gate --report-json PATH`. Nothing on stdout/stderr changes; when
# the flag is absent nothing here is written and every existing caller behaves
# byte-for-byte identically.
#
# Why this channel exists: `check_cmd` echoes up to 200 chars of every
# assertion's OWN stdout back as "evidence", both before the authoritative
# "Phase N summary:" line and (via _print_gate_errors) after it. Any tool that
# classifies a gate by searching that text is reading arbitrary, user-authored
# check output. This report is written by contract.py alone -- no check output
# can reach it -- which makes it collision-proof rather than merely harder to
# collide with. See the repo-wide-gate-sweep spec's goldens/DECISIONS.md.
GATE_REPORT_SCHEMA = "athanor.gate-report/v1"

# Worst-first, so a multi-phase run's `overall` is the most severe phase status.
_GATE_STATUS_SEVERITY = ("INVALID", "ERROR", "BLOCKED", "FAIL",
                         "INCONCLUSIVE", "PASS")

# Populated by _record_phase_result(); drained by gate_cmd's report write.
_GATE_PHASE_RECORDS = []


def _record_phase_result(phase_n, *, status=None, reason=None, pass_count=0,
                         skip_count=0, fail_count=0, error_count=0,
                         failing=(), skipped=(), errors=(), allow_skips=False,
                         assertions_by_id=None, known_broken=()):
    """Record one phase's verdict for the optional --report-json output.

    `status`, when not given explicitly, is derived from exactly the same
    locals _gate_single_phase's own print/return branches use, in the same
    order -- never re-derived from anything printed.
    """
    if status is None:
        if failing:
            codex_qa_failing = [
                aid for aid in failing
                if (assertions_by_id or {}).get(aid, {}).get("verify", {}).get("kind") == "codex_qa"
            ]
            status = "BLOCKED" if codex_qa_failing else "FAIL"
        elif errors:
            status = "ERROR"
        elif skipped and not allow_skips:
            status = "FAIL"
            reason = reason or "unresolved_skips"
        elif skipped and pass_count == 0:
            status = "INCONCLUSIVE"
            reason = reason or "nothing_verified"
        else:
            status = "PASS"
    _GATE_PHASE_RECORDS.append({
        "phase": str(phase_n),
        "status": status,
        "pass": pass_count,
        "skip": skip_count,
        "fail": fail_count,
        "error": error_count,
        "failing": list(failing),
        "errors": list(errors),
        "skipped": list(skipped),
        "allow_skips": bool(allow_skips),
        "reason": reason,
    })
    if known_broken:
        _GATE_PHASE_RECORDS[-1]["known_broken"] = list(known_broken)


def _write_gate_report(args):
    """Write the structured verdict when --report-json or --report-fd was given.

    Written with os.replace so a concurrent reader (e.g. gate_sweep.py under
    --jobs N) never observes a partial file. If no phase was ever recorded --
    the contract did not parse, `validate` refused it, or a check crashed the
    gate process outright -- NOTHING is written at all, so a consumer's
    fail-closed rule ("no report means the gate never ran") holds.

    `--report-fd N` (F5 round 5, additive) writes the same bytes to an already
    open descriptor the caller owns instead of to a path. A path is a name in a
    namespace, and when the caller confines this process together with the
    checks it runs, every grant that lets this function write the report also
    lets a check overwrite it -- so a caller that must not be lied to hands over
    a DESCRIPTOR, which the checks can neither name nor inherit. No tmp+replace
    on that branch: nothing else holds the descriptor, and the caller reads it
    only after this process has exited. `--report-json` is untouched.
    """
    fd = getattr(args, "report_fd", None)
    dest = getattr(args, "report_json", None)
    if not _GATE_PHASE_RECORDS or (fd is None and not dest):
        return
    overall = "PASS"
    for status in _GATE_STATUS_SEVERITY:
        if any(rec["status"] == status for rec in _GATE_PHASE_RECORDS):
            overall = status
            break
    payload = {
        "schema": GATE_REPORT_SCHEMA,
        "contract": str(args.contract),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "phases": list(_GATE_PHASE_RECORDS),
        "overall": overall,
    }
    blob = json.dumps(payload, indent=2) + "\n"
    if fd is not None:
        data = blob.encode("utf-8")
        while data:
            data = data[os.write(fd, data):]
        return
    dest = Path(dest)
    if dest.parent and str(dest.parent):
        dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + f".tmp.{os.getpid()}")
    tmp.write_text(blob)
    os.replace(tmp, dest)


def _gate_single_phase(contract: dict, args) -> bool:
    """Helper function to gate a single phase.

    On failure, also sets args.gate_codex_qa_failure (bool): True iff at
    least one codex_qa-kind assertion is among the failing assertions for
    this phase (a real cross-model adversarial finding). False for every
    other failure shape, including plain shell/file_exists/etc assertion
    failures (no codex_qa involved at all) and pure codex_qa wrapper/usage
    errors with zero real fail verdicts. Callers that care about
    distinguishing a genuine codex_qa BLOCKED from every other kind of gate
    failure (contract.py gate's specific-phase exit code, currently 1 vs 2)
    read this attribute after the call; callers that don't care simply
    ignore it.
    """
    args.gate_codex_qa_failure = False
    phase_n = args.phase
    run_checks = getattr(args, "run_checks", False)

    # Find assertions for this phase
    phases = contract.get("phases", [])
    phase = next((p for p in phases if _phase_matches(p["id"], phase_n)), None)
    if not phase:
        print(f"ERROR: phase {phase_n} not found in contract", file=sys.stderr)
        _record_phase_result(phase_n, status="INVALID", reason="phase_not_found")
        return False

    phase_assertions = phase.get("assertions", [])
    if not phase_assertions:
        print(f"ERROR: phase {phase_n} has zero assertions -- nothing to gate", file=sys.stderr)
        _record_phase_result(phase_n, status="INVALID", reason="zero_assertions")
        return False
    allow_skips = getattr(args, "allow_skips", False)
    assertions_by_id = {a["id"]: a for a in contract.get("assertions", [])}

    # --run-checks always re-executes every assertion, never reads stale cache
    if run_checks:
        for aid in phase_assertions:
            check_args = argparse.Namespace(
                contract=args.contract,
                assertion=aid,
                handoff=getattr(args, "handoff", None),
                timeout_seconds=getattr(args, "timeout_seconds", DEFAULT_TIMEOUT_SECONDS),
            )
            try:
                check_cmd(check_args)
            except _GateSignal:
                raise
            except SystemExit:
                pass

    failing = []
    skipped = []
    errors = []
    pass_count = 0
    skip_count = 0
    fail_count = 0
    error_count = 0
    evidence_by_id = {}
    known_broken_ids = []

    # Cache-staleness check (GH #1327): --run-checks already re-runs every
    # assertion live above, so this only applies to the default cache-read
    # path. Scoped per-assertion to the files that assertion's own verify
    # block actually references -- never a repo-wide scan, which false-
    # positived on unrelated concurrent harness activity (QA round-1
    # finding: backlog.md, active.json, scratch notes from other agents).
    for aid in phase_assertions:
        rf = result_file(contract, aid)
        if not rf.exists():
            print(f"  WARNING: {aid}: no result file — run check first")
            failing.append(aid)
            fail_count += 1
            continue
        result = json.loads(rf.read_text())

        if not run_checks:
            dep_mtime, dep_path = _assertion_dependency_mtime(
                assertions_by_id.get(aid, {}), handoff=getattr(args, "handoff", None)
            )
            try:
                cached_ts = datetime.fromisoformat(result.get("ts", "")).timestamp()
            except (ValueError, TypeError):
                cached_ts = None
            if dep_mtime is not None and cached_ts is not None and dep_mtime > cached_ts:
                print(f"\n!!! STALE CACHE -- repo changed since {aid} was last verified "
                      f"({dep_path} modified after the cached result) -- "
                      f"re-verifying live now (re-running check, not trusting the stale result) !!!")
                check_args = argparse.Namespace(
                    contract=args.contract,
                    assertion=aid,
                    handoff=getattr(args, "handoff", None),
                    timeout_seconds=getattr(args, "timeout_seconds", DEFAULT_TIMEOUT_SECONDS),
                )
                try:
                    check_cmd(check_args)
                except _GateSignal:
                    raise
                except SystemExit:
                    pass
                result = json.loads(rf.read_text())

        verdict = result.get("verdict", "fail")
        evidence_by_id[aid] = result.get("evidence", "")
        icon = ("PASS" if verdict == "pass" else
                "SKIP" if verdict == "skip" else
                "ERROR" if verdict == "error" else
                "TIMEOUT" if verdict == "timeout" else
                "FAIL")
        print(f"  {icon} {aid}: {verdict}")
        marker = assertions_by_id.get(aid, {}).get("known_broken")
        marker_expiry = _known_broken_expiry(marker) if isinstance(marker, dict) else None
        marker_live = marker_expiry is not None and marker_expiry >= date.today()
        if marker_expiry is not None and verdict == "fail" and not marker_live:
            print(f"  {aid}: known_broken marker expired on {marker_expiry.isoformat()}"
                  " -- the failure counts")
        elif marker_expiry is not None and verdict == "pass":
            print(f"  {aid}: known_broken marker is stale -- the check now passes; "
                  "remove the marker")
        if verdict == "fail" and marker_live:
            known_broken_ids.append(aid)
            print(f"  KNOWN-BROKEN {aid}: {marker['reason'].strip()} "
                  f"(ref: {marker['ref']}, expires {marker_expiry.isoformat()})")
        elif verdict in ("fail", "timeout"):
            # TIMEOUT is a distinct red, never SKIP and never --allow-skips-
            # suppressible -- it counts as a fail here on purpose.
            failing.append(aid)
            fail_count += 1
        elif verdict == "skip":
            # required:true is a hard override -- a skip on a required check
            # is treated as a failure regardless of --allow-skips.
            required = bool(assertions_by_id.get(aid, {}).get("required", False))
            if required:
                failing.append(aid)
                fail_count += 1
            else:
                skipped.append(aid)
                skip_count += 1
        elif verdict == "error":
            errors.append(aid)
            error_count += 1
        else:
            pass_count += 1

    print(f"\nPhase {phase_n} summary: {pass_count} pass, {skip_count} skip, "
          f"{fail_count} fail, {error_count} error"
          + (f", {len(known_broken_ids)} known-broken" if known_broken_ids else ""))

    no_genuine_pass = bool(known_broken_ids) and not failing and not errors and pass_count == 0
    floor_override = {"status": "FAIL", "reason": "no_genuine_pass"} if no_genuine_pass else {}
    _record_phase_result(
        phase_n, pass_count=pass_count, skip_count=skip_count,
        fail_count=fail_count, error_count=error_count,
        failing=failing, skipped=skipped, errors=errors,
        allow_skips=allow_skips, assertions_by_id=assertions_by_id,
        known_broken=known_broken_ids, **floor_override,
    )

    def _print_gate_errors():
        for aid in errors:
            verify = assertions_by_id.get(aid, {}).get("verify", {})
            kind = verify.get("kind", "")
            if kind in BUILTIN_KINDS or not kind:
                print(f"\nGATE ERROR Phase {phase_n}: codex_qa wrapper did not produce a verdict for {aid}")
                print(f"   (QA inconclusive -- not a QA failure). {evidence_by_id.get(aid, '')}")
                print("   Fix: ensure the `codex` binary is on PATH and target/prompt is valid.")
                print("   See docs/codex_qa.md.")
            else:
                print(f"\nGATE ERROR Phase {phase_n}: {kind} wrapper did not produce a verdict for {aid}")
                print(f"   (inconclusive -- not a failure). {evidence_by_id.get(aid, '')}")
                print(f"   Fix: ensure {verify.get('script', '')} exists, is executable, and "
                      "that its tooling is available.")
                print("   See docs/VALIDATION_CONTRACTS.md (Project-owned check kinds).")

    if no_genuine_pass:
        print(f"\nFAIL Phase {phase_n} gate FAILED -- no assertion genuinely passed; every "
              f"failure was excused as known-broken: {', '.join(known_broken_ids)}")
        return False

    if failing:
        codex_qa_failing = [
            aid for aid in failing
            if assertions_by_id.get(aid, {}).get("verify", {}).get("kind") == "codex_qa"
        ]
        other_failing = [aid for aid in failing if aid not in codex_qa_failing]
        if codex_qa_failing:
            args.gate_codex_qa_failure = True
            print(f"\nBLOCKED Phase {phase_n} gate BLOCKED -- cross-model QA (GPT-5.5) reported findings.")
            for aid in codex_qa_failing:
                print(f"GPT-5.5 findings ({aid}):")
                print(f"   {evidence_by_id.get(aid, '')}")
        if other_failing:
            print(f"\nFAIL Phase {phase_n} gate FAILED. Failing: {', '.join(other_failing)}")
            print("   Resolve before proceeding to the next phase.")
        if errors:
            _print_gate_errors()
        return False
    elif errors:
        _print_gate_errors()
        return False
    elif skipped and not allow_skips:
        print(f"\nFAIL Phase {phase_n} gate FAILED. Skipped (use --allow-skips to permit): {', '.join(skipped)}")
        print("   Resolve before proceeding to the next phase.")
        return False
    elif skipped and pass_count == 0:
        # --allow-skips means "tolerate some skips alongside real passes", never
        # "tolerate a phase where nothing was verified at all". Zero passes plus
        # skips is INCONCLUSIVE -- a distinct non-zero verdict, never PASS.
        print(f"\nINCONCLUSIVE Phase {phase_n} gate INCONCLUSIVE -- every assertion skipped "
              f"({skip_count} skip, 0 pass); nothing was verified. Skipped: {', '.join(skipped)}")
        print("   --allow-skips does not permit a phase in which nothing passed.")
        return False
    elif skipped:
        print(f"\nPASS Phase {phase_n} gate PASSED (skips allowed). Proceed to next phase.")
        return True
    else:
        print(f"\nPASS Phase {phase_n} gate PASSED. Proceed to next phase.")
        return True


DELETION_WAIVER_NAME = "deletions-approved.txt"
# Trees whose deletions are bookkeeping rather than capability: memory,
# scratch, sandboxes, evidence. Everything else is treated as user-facing.
DELETION_IGNORED_PREFIXES = (
    ".agent/memory/",
    ".agent/evidence/",
    ".tmp/",
)


def _git_lines(args_list: list[str], cwd: "str | None" = None) -> list[str]:
    try:
        proc = subprocess.run(["git"] + args_list, capture_output=True,
                              text=True, timeout=30, cwd=cwd)
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    return [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]


def _contract_birth_commit(path: Path, repo: str) -> "str | None":
    """The commit that created this contract, following true renames only.

    Walks `git log --follow --name-status` newest first. A copy (C) is a birth:
    return it, since older history belongs to the copy's source. An add (A) is
    not final: a contract deleted and re-added would otherwise hide every
    deletion made before the re-add, so the walk continues and the oldest add
    wins. A rename (R) continues to the older name. None when the file has no
    committed history.
    """
    lines = _git_lines(["log", "--follow", "--name-status", "--format=@%H", "--", str(path)], cwd=repo)
    commit = None
    followed = None
    for ln in lines:
        if ln.startswith("@"):
            commit = ln[1:]
        elif commit and ln[:1] == "C":
            followed = commit
            break
        elif commit and ln[:1] == "A":
            followed = commit
    followed = followed or commit
    # A re-add in the same commit as an edit to a near-identical sibling
    # contract is reported as a copy (C100 f1 -> f2), which would stop the walk
    # at the re-add. The exact path's own oldest add is the floor: take the
    # older of the two.
    exact = _git_lines(["log", "--diff-filter=A", "--format=%H", "--", str(path)], cwd=repo)
    exact_first = exact[-1] if exact else None
    if not followed or not exact_first or followed == exact_first:
        return followed or exact_first
    try:
        exact_is_older = subprocess.run(
            ["git", "merge-base", "--is-ancestor", exact_first, followed],
            cwd=repo, capture_output=True, timeout=30).returncode == 0
    except Exception:
        exact_is_older = True  # unknown: prefer the earlier-dated, stricter marker
    return exact_first if exact_is_older else followed


def _deleted_paths(contract_path: str) -> list[str]:
    """Files this feature's work deleted, from the contract's first commit to now.

    The contract file's introducing commit is the feature's own start marker:
    it is written before @dev is dispatched, so everything from it on is this
    feature's diff. The file, not its directory: a project that keeps many
    contracts in one shared directory (Alembic: .agent/contracts/) would
    otherwise have every deletion since that directory's first commit charged
    to each new contract (Alembic, 2026-11-07).

    - The range includes the marker commit itself (`first^..HEAD`, or all of
      history for a root commit): the lean lane commits contract and code
      together.
    - The marker follows a true rename (contract.yaml -> contract-f1.yaml)
      but stops at an add or a copy: `--follow` alone links a new contract
      to a near-identical older one in the same directory as a copy (C).
    - A contract with no history of its own (not committed yet) falls back to
      its directory's first commit, so already-committed work stays visible.
    - git runs in the contract's own directory, so gating a contract in another
      repository reads that repository's history, not the caller's.
    Uncommitted and staged deletions are included, because a gate run before
    the commit must see them too.
    """
    path = Path(contract_path).resolve()
    repo = str(path.parent)
    deleted: list[str] = []
    first = _contract_birth_commit(path, repo)
    if not first:
        history = _git_lines(["log", "--format=%H", "--", str(path.parent)], cwd=repo)
        first = history[-1] if history else None
    if first:
        has_parent = _git_lines(["rev-parse", "--verify", "-q", f"{first}^"], cwd=repo)
        rev_range = f"{first}^..HEAD" if has_parent else "HEAD"
        deleted += _git_lines(
            ["log", "--diff-filter=D", "--name-only", "--format=", rev_range], cwd=repo)
    deleted += _git_lines(["diff", "--diff-filter=D", "--name-only", "HEAD"], cwd=repo)
    seen, out = set(), []
    for path in deleted:
        if path in seen or path.startswith(DELETION_IGNORED_PREFIXES):
            continue
        seen.add(path)
        out.append(path)
    return out


def _git_bytes(spec: str, cwd: str) -> "bytes | None":
    try:
        proc = subprocess.run(["git", "show", spec], capture_output=True, timeout=30, cwd=cwd)
    except Exception:
        return None
    return proc.stdout if proc.returncode == 0 else None


def _updater_retired(deleted: list[str], contract_path: str) -> set[str]:
    """Deleted paths the harness updater retired: listed in retired_paths of the project's
    .agent/update-manifest.yaml AND whose last bytes before deletion match a shipped sha256.

    Such a file was an unedited harness copy, so its removal is the update's, not this
    feature's (Mumbl AI, 2026-11-12: v3.8.92 pruned 168 checks and every in-flight gate was
    refused). A locally edited copy fails the hash and stays graded.
    """
    import hashlib
    import yaml

    repo = str(Path(contract_path).resolve().parent)
    top = _git_lines(["rev-parse", "--show-toplevel"], cwd=repo)
    root = _project_root(contract_path)
    if not top or root is None:
        return set()
    try:
        manifest = yaml.safe_load((root / ".agent/update-manifest.yaml").read_text(encoding="utf-8"))
        shipped = {e["path"]: set(e.get("sha256") or [])
                   for e in (manifest or {}).get("retired_paths") or [] if isinstance(e, dict)}
    except Exception:
        return set()
    # Paths are compared as strings, never resolved: a deleted path may run through a symlink.
    prefix = Path(os.path.relpath(root.resolve(), Path(top[0]).resolve())).as_posix()
    prefix = "" if prefix == "." else prefix + "/"
    uncommitted = set(_git_lines(["diff", "--diff-filter=D", "--name-only", "HEAD"], cwd=top[0]))
    retired = set()
    for path in deleted:
        if not path.startswith(prefix) or not shipped.get(path[len(prefix):]):
            continue
        sums = shipped[path[len(prefix):]]
        # Every removal must have taken shipped bytes: each committed deletion's parent copy,
        # plus HEAD's copy for a deletion not yet committed. One local edit among them, or a
        # removal whose bytes cannot be read, keeps the path graded.
        specs = [f"{c}^:{path}" for c in _git_lines(
            ["log", "--diff-filter=D", "--format=%H", "--", path], cwd=top[0])]
        if path in uncommitted:
            specs.append(f"HEAD:{path}")
        blobs = [_git_bytes(s, top[0]) for s in specs]
        if blobs and all(b is not None and hashlib.sha256(b).hexdigest() in sums for b in blobs):
            retired.add(path)
    return retired


def _uncovered_deletions(contract: dict, contract_path: str) -> list[str]:
    """Deleted files that no assertion mentions and no waiver approves."""
    deleted = _deleted_paths(contract_path)
    if deleted:
        retired = _updater_retired(deleted, contract_path)
        deleted = [d for d in deleted if d not in retired]
    if not deleted:
        return []
    haystack = []
    for a in contract.get("assertions", []):
        haystack.append(str(a.get("verify", {}).get("cmd", "")))
        haystack.append(str(a.get("command", "")))
        haystack.append(str(a.get("description", "")))
        haystack.append(str(a.get("id", "")))
    blob = "\n".join(haystack)

    waived: set[str] = set()
    waiver = Path(contract_path).parent / DELETION_WAIVER_NAME
    try:
        waived = {ln.strip() for ln in waiver.read_text().splitlines()
                  if ln.strip() and not ln.strip().startswith("#")}
    except Exception:
        pass

    return [d for d in deleted
            if d not in waived
            and d not in blob
            and Path(d).name not in blob]


GIT_ROOT_TIMEOUT_SECONDS = 30
_RUN_CWD = None  # set by gate_cmd; assertion subprocesses run here (None = caller's cwd)


def _resolve_run_cwd(contract_path, override=None):
    """Directory gate assertions run in: --cwd, else the contract's git root, else the caller's."""
    if override:
        return str(Path(override).resolve())
    parent = Path(contract_path).resolve().parent
    proc = subprocess.run(["git", "-C", str(parent), "rev-parse", "--show-toplevel"],
                          capture_output=True, text=True, timeout=GIT_ROOT_TIMEOUT_SECONDS)
    top = proc.stdout.strip()
    root = _project_root(contract_path)
    if root is not None and (not top or Path(top).resolve() in root.parents):
        return str(root)  # a project nested inside a larger repo runs in its own root
    return top if proc.returncode == 0 and top else None


def _run_path(path):
    """Resolve a relative assertion path against the gate's run cwd, when one is set."""
    p = Path(path)
    return p if p.is_absolute() or not _RUN_CWD else Path(_RUN_CWD) / p


BASE_CHECK_SLACK_SECONDS = 60  # outer margin over an assertion's own timeout at base
SIGTERM_EXIT_BASE = 128  # shell convention: 128 + signal number


def _repo_top(run_cwd):
    proc = subprocess.run(["git", "-C", str(run_cwd or "."), "rev-parse", "--show-toplevel"],
                          capture_output=True, text=True, timeout=GIT_ROOT_TIMEOUT_SECONDS)
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError("--prove-nonvacuous needs the contract inside a git repository")
    return Path(proc.stdout.strip()).resolve()


def _kill_group(proc):
    """Kill the check's whole process group so grandchildren cannot outlive it."""
    if os.name == "nt":
        _taskkill_tree(proc.pid)
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _run_at_base(wt_contract, wt_cwd, aid, timeout):
    """Run one assertion in the base checkout; returns (verdict word, verdict line)."""
    proc = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "check", str(wt_contract),
         "--assertion", aid, "--timeout-seconds", str(timeout)],
        cwd=str(wt_cwd), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        start_new_session=True)
    try:
        stdout, stderr = proc.communicate(timeout=timeout + BASE_CHECK_SLACK_SECONDS)
    except subprocess.TimeoutExpired:
        _kill_group(proc)
        proc.communicate()
        return "TIMEOUT", "check did not finish"
    finally:
        _kill_group(proc)
    # The verdict line is "<ICON> <id> (<kind>): ..."; earlier lines may be boot noise.
    prefix = re.compile(r"^(PASS|FAIL|SKIP|ERROR|TIMEOUT) " + re.escape(aid) + r" \(")
    for line in stdout.splitlines():
        found = prefix.match(line)
        if found:
            return found.group(1), line
    return "ERROR", (stdout + stderr).strip()[:120] or "no verdict line"


def _copy_spec_dir(contract_path, top, rel_contract, wt):
    """Carry the contract's spec directory into the base checkout (goldens new at HEAD)."""
    if contract_path.parent == top:
        shutil.copy2(contract_path, wt / rel_contract)  # never the whole repo
        return
    shutil.copytree(contract_path.parent, wt / rel_contract.parent, symlinks=True,
                    dirs_exist_ok=True, ignore=shutil.ignore_patterns(".git", ".tmp"))


def _prove_nonvacuous(contract, args):
    """Run the phase's assertions in a temporary checkout of --base.

    Returns (vacuous ids, ids that errored or timed out at base). The checkout is
    always removed and HEAD's tree is untouched.
    """
    top = _repo_top(_RUN_CWD)
    base = subprocess.run(["git", "-C", str(top), "rev-parse", "--verify", args.base + "^{commit}"],
                          capture_output=True, text=True, timeout=GIT_ROOT_TIMEOUT_SECONDS)
    if base.returncode != 0:
        raise RuntimeError(f"--base {args.base!r} is not a commit in {top}")
    sha = base.stdout.strip()
    short = sha[:8]
    contract_path = Path(args.contract).resolve()
    try:
        rel_contract = contract_path.relative_to(top)
        rel_cwd = Path(_RUN_CWD).resolve().relative_to(top) if _RUN_CWD else Path(".")
    except ValueError:
        raise RuntimeError(f"{contract_path} or the run directory is outside the repository {top}")
    phase = next((p for p in contract.get("phases", []) if _phase_matches(p["id"], args.phase)), None)
    by_id = {a["id"]: a for a in contract.get("assertions", [])}

    made_tmp = not (top / ".tmp").is_dir()
    sandbox = top / ".tmp" / "sandbox"
    sandbox.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix="nonvacuous-", dir=str(sandbox)))
    wt = workdir / "base"
    vacuous, inconclusive = [], []
    added = False

    def _on_sigterm(signum, _frame):
        raise SystemExit(SIGTERM_EXIT_BASE + signum)  # unwinds through the cleanup below

    old_handler = signal.signal(signal.SIGTERM, _on_sigterm)
    try:
        add = subprocess.run(["git", "-C", str(top), "worktree", "add", "--detach", str(wt), sha],
                             capture_output=True, text=True, timeout=GIT_ROOT_TIMEOUT_SECONDS * 4)
        if add.returncode != 0:
            raise RuntimeError("git worktree add failed: " + add.stderr.strip()[:300])
        added = True
        _copy_spec_dir(contract_path, top, rel_contract, wt)
        wt_contract = wt / rel_contract
        wt_cwd = wt / rel_cwd
        wt_cwd.mkdir(parents=True, exist_ok=True)
        print(f"\n--- prove-nonvacuous: running phase {args.phase} assertions at {short} ---")
        for aid in phase.get("assertions", []):
            a = by_id[aid]
            if a.get("nonvacuous") is False:
                print(f"EXEMPT {aid} (nonvacuous: false): {a.get('nonvacuous_reason', '').strip()}")
                continue
            if isinstance(a.get("known_broken"), dict):
                print(f"SKIP {aid}: known_broken, it fails at HEAD so a base run proves nothing")
                continue
            timeout = a.get("verify", {}).get("timeout_seconds") or args.timeout_seconds
            word, line = _run_at_base(wt_contract, wt_cwd, aid, timeout)
            if word == "PASS":
                print(f"VACUOUS {aid}: passes at {short} before the fix exists")
                vacuous.append(aid)
            elif word in ("ERROR", "TIMEOUT"):
                print(f"{aid}: {word.lower()} at {short}, counted as not passing ({line[:120]})")
                inconclusive.append(aid)
            else:
                print(f"{aid}: {word.lower()} at {short} (examines the change)")
    finally:
        signal.signal(signal.SIGTERM, old_handler)
        if added:
            subprocess.run(["git", "-C", str(top), "worktree", "remove", "--force", str(wt)],
                           capture_output=True, text=True, timeout=GIT_ROOT_TIMEOUT_SECONDS * 4)
        shutil.rmtree(workdir, ignore_errors=True)
        if made_tmp:
            for leftover in (sandbox, top / ".tmp"):
                try:
                    leftover.rmdir()
                except OSError:
                    pass
    return vacuous, inconclusive


def _exit_after_proof(contract, args):
    """Gate passed. With --prove-nonvacuous: exit 1 if any assertion is vacuous, 2 if the
    proof was inconclusive or could not run, else 0."""
    if getattr(args, "prove_nonvacuous", False):
        try:
            vacuous, inconclusive = _prove_nonvacuous(contract, args)
        except Exception as exc:  # exit 1 means VACUOUS, so a crash must never look like it
            print(f"ERROR: --prove-nonvacuous failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            sys.exit(2)
        if vacuous:
            print(f"\nFAIL prove-nonvacuous: {len(vacuous)} vacuous assertion(s): {', '.join(vacuous)}")
            sys.exit(1)
        if inconclusive:
            print(f"\nINCONCLUSIVE prove-nonvacuous: errored or timed out at base: "
                  f"{', '.join(inconclusive)}", file=sys.stderr)
            sys.exit(2)
        print("\nPASS prove-nonvacuous: every non-exempt assertion fails at the base")
    sys.exit(0)


class _GateSignal(SystemExit):
    """SystemExit raised by the gate's own SIGTERM/SIGHUP handler: it must stop the gate,
    unlike the sys.exit of a single check, which the phase loop swallows."""


def _exit_code(exc):
    code = exc.code
    return 0 if code is None else code if isinstance(code, int) else 1


def _record_hook_outcome(stage, findings, blocked):
    """Fold a hook stage into the --report-json record so the report cannot read PASS."""
    if findings:
        _record_phase_result(f"hooks-{stage}", status="FAIL", reason="hook_finding",
                             failing=findings, fail_count=len(findings))
    elif blocked:
        _record_phase_result(f"hooks-{stage}", status="ERROR", reason="hook_error",
                             errors=blocked, error_count=len(blocked))


def _gate_with_hooks(args):
    """Preflight, project-owned pre hooks, the phases, then post hooks (always, once a pre
    hook has let the gate start), the report, and the folded exit code."""
    contract = _gate_preflight(args)  # an invalid contract or usage error runs no hooks
    contract_abs = str(Path(args.contract).resolve())
    hooks, root = _load_gate_hooks(args.contract)
    try:
        if hooks:
            findings, blocked = _run_hook_stage("pre", hooks, contract_abs, root)
            if findings or blocked:
                _record_hook_outcome("pre", findings, blocked)
                print("\nHOOK %s block: a pre-flight hook refused the gate; no assertion ran: %s"
                      % ("FINDING" if findings else "ERROR", ", ".join(findings or blocked)))
                sys.exit(1 if findings else 2)
        code, pending = 0, None
        old_term = _install_sigterm_exit()
        try:
            _gate_run(contract, args)
        except SystemExit as exc:
            code = _exit_code(exc)
        except BaseException as exc:  # post hooks must still run; re-raised below
            pending = exc
        finally:
            _restore_signals(old_term)
        if hooks:
            findings, blocked = _run_hook_stage("post", hooks, contract_abs, root)
            _record_hook_outcome("post", findings, blocked)
            if findings:
                print("\nHOOK FINDING block: a post-flight hook reported a finding: "
                      + ", ".join(findings))
                code = code or 1
            if blocked:
                print("\nHOOK ERROR block: a fail-closed post-flight hook errored: "
                      + ", ".join(blocked))
                code = code or 2
        if pending is not None:
            raise pending
        sys.exit(code)
    finally:
        _write_gate_report_guarded(args)


GATE_SIGNALS = ("SIGTERM", "SIGHUP")


def _install_sigterm_exit():
    """Make SIGTERM and SIGHUP raise _GateSignal, so a killed gate unwinds through the reaping
    of its running check and runs post hooks; return the previous handlers to restore."""
    def _on_signal(signum, _frame):
        raise _GateSignal(SIGTERM_EXIT_BASE + signum)
    old = {}
    for name in GATE_SIGNALS:
        sig = getattr(signal, name, None)
        if sig is not None and signal.getsignal(sig) != signal.SIG_IGN:  # nohup: stay ignored
            old[sig] = signal.signal(sig, _on_signal)
    return old


def _restore_signals(old):
    for sig, handler in old.items():
        signal.signal(sig, handler)


def gate_cmd(args):
    global _RUN_CWD, _GATE_REGISTRY
    _GATE_REGISTRY = _open_gate_registry()
    try:
        _gate_with_hooks(args)
    finally:
        if _GATE_REGISTRY is not None:
            _GATE_REGISTRY.close()
            _GATE_REGISTRY = None
        _RUN_CWD = None


def _gate_preflight(args):
    """Validate the arguments and the contract; return the loaded contract. Exits on refusal."""
    global _RUN_CWD
    # One report channel or the other, never both: a caller that asked for the
    # unforgeable descriptor channel must not silently also get the path one.
    if getattr(args, "report_fd", None) is not None and getattr(args, "report_json", None):
        print("ERROR: --report-fd and --report-json are mutually exclusive.",
              file=sys.stderr)
        sys.exit(2)

    if getattr(args, "prove_nonvacuous", False):
        if not getattr(args, "base", None):
            print("ERROR: --prove-nonvacuous requires --base <sha>.", file=sys.stderr)
            sys.exit(2)
        if args.phase == "all":
            print("ERROR: --prove-nonvacuous needs a single --phase, not 'all'.", file=sys.stderr)
            sys.exit(2)

    contract = load_contract(args.contract)
    _RUN_CWD = _resolve_run_cwd(args.contract, getattr(args, "cwd", None))

    # Gate runs live by default; --cached opts into trusting prior results
    # (GH #1404: a bare gate must not print a stale cached verdict without
    # executing). --cached wins if given; otherwise every assertion re-runs.
    args.run_checks = not getattr(args, "cached", False)

    # F7: gate eligibility. A contract that fails `contract.py validate`
    # must never be able to gate green -- today neither `gate` nor `check`
    # calls validate at all, so an invalid contract (missing schema, a check
    # with no verify block, ...) can still produce a green gate.
    _validate_proc = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), "validate", args.contract],
        capture_output=True, text=True, timeout=120,
    )
    if _validate_proc.returncode != 0:
        print("ERROR: gate refuses to run -- this contract is not valid "
              "(contract.py validate failed):", file=sys.stderr)
        print((_validate_proc.stdout + _validate_proc.stderr).strip(), file=sys.stderr)
        sys.exit(1)

    # Pre-flight: a diff that DESTROYS capability cannot gate green unnoticed.
    #
    # Reported by mumbl-ai-f0 2026-09-21: commit 70436901 deleted four
    # user-facing renderers and an entire settings picker while this gate
    # reported 43/43 green. The gate was not lying -- every assertion had been
    # written for the component being built, and none existed for the
    # components being removed, so it was structurally incapable of noticing.
    # The operator paid for the same four files four times across two
    # delete/restore cycles.
    #
    # Assertions describe the intended end state, so they can only ever grade
    # added behaviour. Removed behaviour has to be graded from the diff. A
    # deletion is covered if some assertion mentions the path or its basename
    # -- proving someone thought about it -- or if the operator listed it in
    # the spec's deletions-approved.txt.
    _uncovered = _uncovered_deletions(contract, args.contract)
    if _uncovered:
        print("ERROR: gate refuses to run -- this feature deletes files that "
              "no assertion covers:", file=sys.stderr)
        for _path in _uncovered:
            print(f"  deleted, ungraded: {_path}", file=sys.stderr)
        _waiver_path = Path(args.contract).parent / DELETION_WAIVER_NAME
        print("\nEither assert on the removal (that the capability is gone on "
              "purpose, and what replaces it),", file=sys.stderr)
        print(f"or have the operator approve it by listing the paths in "
              f"{_waiver_path}.", file=sys.stderr)
        sys.exit(1)

    # Pre-flight: reject prohibited multiline python3 -c assertions before running
    for _a in contract.get("assertions", []):
        _cmd = _a.get("verify", {}).get("cmd", "")
        if _multiline_python3_c_violation(_cmd):
            print(f"ERROR: Assertion {_a['id']}: multiline 'python3 -c' is prohibited -- "
                  f"use a heredoc instead: command: |\\n  python3 - <<'PY'\\n  ...\\n  PY "
                  f"(see docs/harness/assertion-shape.md)", file=sys.stderr)
            sys.exit(1)
    return contract


def _gate_run(contract, args):
    """Run the requested phases; the report write belongs to the caller."""
    if args.phase == "all":
        phases_data = sorted(contract.get("phases", []), key=lambda p: _phase_sort_key(p.get("id", 0)))
        if not phases_data:
            print("No phases found in contract to gate.")
            sys.exit(0)

        for phase_def in phases_data:
            phase_id = phase_def['id']
            print(f"\n--- Gating Phase {phase_id} ---")
            # Create a temporary args object for _gate_single_phase
            single_phase_args = argparse.Namespace(
                contract=args.contract,
                phase=str(phase_id),
                run_checks=getattr(args, "run_checks", False),
                handoff=getattr(args, "handoff", None),
                allow_skips=getattr(args, "allow_skips", False),
                timeout_seconds=getattr(args, "timeout_seconds", DEFAULT_TIMEOUT_SECONDS),
            )
            if not _gate_single_phase(contract, single_phase_args):
                print(f"\nFAIL: Phase {phase_id} failed. Stopping all-phase gate.")
                sys.exit(2) # Exit on first failure
        print("\nPASS All phases gated successfully.")
        sys.exit(0)
    elif args.phase == "max":
        phases = contract.get("phases", [])
        phase_n = sorted(phases, key=lambda p: _phase_sort_key(p["id"]))[-1]["id"] if phases else 1
        args.phase = str(phase_n) # Update args for _gate_single_phase
        if not _gate_single_phase(contract, args):
            if getattr(args, "prove_nonvacuous", False):
                print("prove-nonvacuous skipped: the normal gate failed.")
            sys.exit(2)
        _exit_after_proof(contract, args)
    else: # Specific phase number
        if not _gate_single_phase(contract, args):
            # Exit code contract for the specific-phase gate path:
            #   1 = reserved specifically for "a real codex_qa adversarial
            #       finding is among the failing assertions for this phase"
            #       (args.gate_codex_qa_failure is True). This is the ONLY
            #       case that exits 1.
            #   2 = every other failure shape: plain shell/file_exists/etc
            #       assertion failures with no codex_qa involved at all (the
            #       pre-existing, widely-relied-on contract for every
            #       non-codex_qa mission), a pure codex_qa wrapper/usage
            #       error with zero real fail verdicts, or unresolved skips.
            # A caller checking the exit code must never mistake a wrapper
            # crash or a plain assertion failure for an adversarial finding,
            # or vice versa (see F2's BLOCKED-vs-GATE-ERROR verdict split).
            if getattr(args, "prove_nonvacuous", False):
                print("prove-nonvacuous skipped: the normal gate failed.")
            sys.exit(1 if getattr(args, "gate_codex_qa_failure", False) else 2)
        _exit_after_proof(contract, args)


def _write_gate_report_guarded(args):
    # The --report-json write is OPTIONAL and must never be able to change
    # the gate's own verdict. Unguarded, any exception raised here (an
    # unwritable destination, a read-only or full TMPDIR, ENOSPC, a
    # serialisation error) propagates out of this `finally` and REPLACES the
    # in-flight SystemExit -- rewriting e.g. a real FAIL's exit 2 into exit
    # 1, which :1186-1198 reserves exclusively for a codex_qa adversarial
    # finding. A report that cannot be written degrades to the consumer's
    # fail-closed no-file case (see _write_gate_report's docstring); it does
    # not mutate the verdict. Exception, not BaseException: a genuine
    # KeyboardInterrupt/SystemExit here is the operator's, and must still
    # propagate. The inner guard covers a closed stderr (`2>&-`), where the
    # warning itself would otherwise raise and re-corrupt the exit path.
    try:
        _write_gate_report(args)
    except Exception as exc:
        try:
            print(f"WARNING: could not write --report-json to "
                  f"{getattr(args, 'report_json', None)!r}: "
                  f"{type(exc).__name__}: {exc}", file=sys.stderr)
        except Exception:
            pass


def report_cmd(args):
    contract = load_contract(args.contract)
    assertions = contract.get("assertions", [])
    phases = contract.get("phases", [])

    # Build phase map
    phase_map = {}
    for p in phases:
        for aid in p.get("assertions", []):
            phase_map[aid] = p["id"]

    print(f"\nValidation Contract Report")
    print(f"Spec: {contract.get('spec')}")
    print(f"{'ID':<6} {'Phase':<6} {'Kind':<16} {'Verdict':<8} Description")
    print("-" * 80)

    for a in assertions:
        aid = a["id"]
        phase_id = phase_map.get(aid, "?")
        kind = a.get("verify", {}).get("kind", "?")
        rf = result_file(contract, aid)
        verdict = json.loads(rf.read_text()).get("verdict", "pending") if rf.exists() else "pending"
        desc = a.get("description", "")[:40]
        icon = {"pass": "PASS", "fail": "FAIL", "skip": "SKIP", "error": "ERR",
                "pending": "PEND"}.get(verdict, "?")
        print(f"{aid:<6} {str(phase_id):<6} {kind:<16} {icon} {verdict:<6} {desc}")


def clear_cmd(args):
    contract = load_contract(args.contract)
    d = results_dir(contract)
    if d.exists():
        for f in d.glob("*.json"):
            f.unlink()
        print(f"Cleared results for {slug_from_spec(contract)}")
    else:
        print("Nothing to clear.")


# Default shell-assertion budget. Raised 60->180 2026-09-01 (platform-scoped-
# delivery D8): 60s produced four false REDs under load on 2026-09-01
# (contract-f5 34/34 standalone but 19/15 and 24/10 alongside anything;
# mission.py gate 29/5, every failure `Command timed out after 60s`) and
# contract-f1 itself needs 90-156s for 4 assertions on a warm box. 180 clears
# the measured worst case (156s) with headroom; slow checks keep declaring a
# larger per-check timeout_seconds (already supported, max 86400).
DEFAULT_TIMEOUT_SECONDS = 180


def build_parser() -> argparse.ArgumentParser:
    """Extracted from main() so the shipped --timeout-seconds default is
    assertable in-process (same observability move repo-wide-gate-sweep A1
    made on gate_sweep.py)."""
    parser = argparse.ArgumentParser(description="Athanor Validation Contract CLI")
    sub = parser.add_subparsers(dest="cmd")

    v = sub.add_parser("validate", help="Validate contract schema. Use --strict to require at least one binary assertion.")
    v.add_argument("contract")
    v.add_argument("--strict", action="store_true", default=False,
                   help="Fail if no binary (machine-verifiable) assertions exist, or if no shell "
                        "check executes anything beyond file inspection (escape for docs-only "
                        "work: top-level no_behaviour_reason)")

    c = sub.add_parser("check")
    c.add_argument("contract")
    c.add_argument("--assertion", required=True)
    c.add_argument("--handoff")
    c.add_argument("--timeout-seconds", type=int, default=DEFAULT_TIMEOUT_SECONDS,
                   help=f"Shell assertion timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS})")

    g = sub.add_parser("gate", help="Exit 0 iff all phase-N assertions pass. Runs every assertion live by default; --cached trusts prior results.")
    g.add_argument("contract")
    g.add_argument("--phase", type=str, default="all", choices=['all', 'max'] + [str(i) for i in range(1, 10)],
                   help="Phase id (integer), 'max' for highest phase, or 'all' for all phases in "
                        "contract (default: all, so a bare gate grades every assertion)")
    g.add_argument("--run-checks", action="store_true", default=True,
                   help="(default, kept for back-compat) re-run every assertion live before evaluating the gate")
    g.add_argument("--cached", action="store_true", default=False,
                   help="Trust cached results in .agent/memory/scratch/contract-results/ instead of "
                        "re-running each assertion. Faster, but the verdict then reflects the last run, "
                        "not the current tree, so a bare gate could report a stale green (GH #1404).")
    g.add_argument("--allow-skips", action="store_true", default=False,
                   help="Do not fail the gate when a non-required assertion is verdict=skip (default: off)")
    g.add_argument("--timeout-seconds", type=int, default=DEFAULT_TIMEOUT_SECONDS,
                   help=f"Shell assertion timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS})")
    g.add_argument("--cwd", default=None, metavar="DIR",
                   help="Directory assertions run in (default: the contract's git root, "
                        "else the caller's cwd)")
    g.add_argument("--prove-nonvacuous", action="store_true", default=False,
                   help="After a passing gate, run every phase assertion in a temporary checkout "
                        "of --base and fail (exit 1) naming each one that already passes there. "
                        "Assertions marked nonvacuous: false (with a reason) are exempt.")
    g.add_argument("--base", default=None, metavar="SHA",
                   help="Commit to check assertions against for --prove-nonvacuous (required with it)")
    g.add_argument("--report-json", default=None, metavar="PATH",
                   help="Also write the structured athanor.gate-report/v1 verdict to PATH "
                        "(opt-in; stdout/stderr are unchanged). No file is written if the "
                        "gate never ran, so consumers can fail closed on its absence.")
    g.add_argument("--report-fd", type=int, default=None, metavar="N",
                   help="Write the structured athanor.gate-report/v1 verdict to already "
                        "open descriptor N instead of to a path (mutually exclusive with "
                        "--report-json). For a caller that confines this process alongside "
                        "the checks it runs: a descriptor is authority the checks can "
                        "neither name nor inherit, whereas any path this process may write "
                        "a check's descendant may overwrite. Nothing is written if the "
                        "gate never ran, so consumers can fail closed on an empty channel.")

    r = sub.add_parser("report")
    r.add_argument("contract")

    cl = sub.add_parser("clear")
    cl.add_argument("contract")
    return parser


def main():
    _boot_check = Path(__file__).parent / "checks" / "verify_boot_ran.py"
    subprocess.run([sys.executable, str(_boot_check)], check=False)

    parser = build_parser()
    args = parser.parse_args()
    if not args.cmd:
        parser.print_help()
        sys.exit(1)

    {"validate": validate_cmd, "check": check_cmd, "gate": gate_cmd,
     "report": report_cmd, "clear": clear_cmd}[args.cmd](args)


if __name__ == "__main__":
    main()
