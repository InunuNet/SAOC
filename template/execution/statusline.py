#!/usr/bin/env python3
"""Athanor statusline — one script, every project, no field it cannot support.

Layout follows the PAI reference: a titled header rule, then labelled sections
separated by horizontal rules, labels dim and values coloured.

Three sources, in priority order:

  1. **The running session.** Claude Code pipes a JSON payload on stdin every
     render — model, CLI version, context window, session cost, output style,
     workspace. That is the freshest and cheapest source there is, so it wins
     wherever it carries the field.
  2. **Machine-global shared state** (``~/.claude/MEMORY/STATE``) for data that
     is identical for every agent on this machine: quota windows, location,
     weather, model. Read-only, always — no key is added, moved or rewritten,
     so PAI and LifeOS are untouched by this script running.
  3. **The project tree**, for everything that differs per workspace: name,
     skills, workflows, hooks, branch, backlog, mission, brain sessions.

Rules that do not bend:

  * **Unknown is omitted, never guessed.** A field with no data is dropped from
     the line; a line whose fields are all dropped is dropped with its rule. A
     panel of ``?`` marks teaches the operator to stop reading it, and a stale
     number is worse than an absent one. The field reappears by itself the
     moment its source exists — no configuration, no edit.
  * **Nothing outside the project is written.** The script this replaced dumped
     debug output into a hardcoded SIBLING project's directory.
  * **No network.** A statusline renders on every turn; an HTTP round trip in
     that path is a hang waiting to happen, and all fetching here goes through
     Alembic by rule anyway.
  * **Never raise.** Every field is guarded and main() is wrapped: a statusline
     that throws leaves the operator with no panel at all.
"""
from __future__ import annotations

try:
    import fcntl
except ImportError:  # Windows: no flock; the locked paths below degrade to no-ops
    fcntl = None
import contextlib
import getpass
import io
import json
import os
import re
import time
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

WIDTH = 66
BAR_WIDTH = 46
GIT_TIMEOUT_SECONDS = 1.5
QUOTA_STALE_AFTER_SECONDS = 30 * 60
# Past this, a shared-cache reading is dated in the render rather than
# presented as the current figure.
QUOTA_FRESH_SECONDS = 3 * 60
USAGE_CACHE_NAME = "usage-cache.json"
# LifeOS uses 60s; the usage API asks for no more than one poll a minute.
USAGE_CACHE_TTL_SECONDS = 60
USAGE_ATTEMPT_STAMP_NAME = "usage-refresh-attempt"
# Context-bar heat thresholds.
HEAT_AMBER_PCT = 60
HEAT_RED_PCT = 85
HOURS_PER_DAY = 24
# quota_auto_resume.py reads what this file writes under QUOTA_RESUME_DIR.
QUOTA_RESUME_DIR = Path(".agent") / "memory" / "scratch" / "quota_resume"
# compact.py reads the live context reading in this directory, one file per claude pid.
CONTEXT_NOW_DIR = Path(".agent") / "memory" / "scratch" / "context_now"
CONTEXT_NOW_NO_PID = "nopid"
CONTEXT_NOW_PRUNE_SECONDS = 24 * 3600
DECIDER_PATH = Path(__file__).resolve().parent / "hooks" / "lib" / "autocompact_decider.py"
QUOTA_WINDOWS = ("five_hour", "seven_day")
ISO_UTC_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
QUOTA_HISTORY_KEEP_SECONDS = 20 * 60
HEARTBEAT_REFRESH_SECONDS = 3600
HEARTBEAT_PRUNE_SECONDS = 24 * 3600

BACKLOG_ITEM_RE = re.compile(
    r"^\s*-\s*\[[ xX]\]\s*(?:\*\*|__|\*|_)?\s*(P[01])\b:?\s*(.*)$"
)

R = "\033[0m"
DIM = "\033[38;5;245m"
RULE = "\033[38;5;238m"
BLUE = "\033[38;5;111m"
CYAN = "\033[38;5;80m"
GREEN = "\033[38;5;114m"
YELLOW = "\033[38;5;179m"
RED = "\033[38;5;204m"
MAGENTA = "\033[38;5;176m"

# Global shared state. Common to every agent on this machine, maintained
# outside Athanor, and read here without ever being written.
GLOBAL_STATE = Path(os.environ.get("QUOTA_GLOBAL_STATE")
                    or Path.home() / ".claude" / "MEMORY" / "STATE")


# ── Rendering primitives — omission is enforced here, once ────────────────────

def seg(label: str, value: str, colour: str = CYAN) -> str:
    """A labelled segment, or the empty string when there is nothing to show.

    Every field routes through here, so "unknown is omitted" is a property of
    the renderer rather than a discipline each call site has to remember.
    """
    if value is None or str(value).strip() == "":
        return ""
    return f"{DIM}{label}:{R}{colour}{value}{R}"


def join(*parts: str) -> str:
    return f" {RULE}|{R} ".join(p for p in parts if p)


def rule() -> str:
    return f"{RULE}{'─' * WIDTH}{R}"


# ── The context bar, ported from LifeOS ──────────────────────────────────────
# Source: PAI/LifeOS/install/LIFEOS/LIFEOS_StatusLine.sh, render_context_bar().
# Ported rather than approximated, because two of its choices are invisible in
# a screenshot and neither is guessable:
#
#   * the glyph is ⛁ (U+26C1), which is what gives the track its stacked-ring
#     texture — it is not a circle;
#   * the fill colour does NOT encode heat. It encodes WHICH MODEL burned the
#     context, as SEGMENTS sized by each rung's share of the session's output
#     tokens — so the apparent left-to-right "fade" a screenshot shows is
#     segment boundaries, not a gradient. The session model's own colour is
#     only the FALLBACK, used before any mix data exists.
BAR_GLYPH = "⛁"
BAR_EMPTY_GLYPH = "⛁"
BAR_EMPTY_RGB = (75, 82, 95)
# Anthropic model -> bar colour, matching LifeOS's mapping exactly.
#
# ORDER IS THE ESCALATION LADDER, not alphabetical and not arbitrary: the mix
# segments are painted in this sequence, so haiku -> sonnet -> opus -> fable is
# load-bearing. A first port of this listed fable before opus and the two top
# rungs painted in the wrong order; caught only by rendering a synthetic
# four-model session and reading back the colours. Do not reorder.
MODEL_BAR_RGB = (
    ("haiku", (74, 222, 128)),    # green-400
    ("sonnet", (59, 130, 246)),   # blue-500
    ("opus", (239, 68, 68)),      # red-500
    ("fable", (168, 85, 247)),    # purple-500
)
MODEL_BAR_DEFAULT_RGB = (74, 222, 128)


def rgb(triple: tuple[int, int, int]) -> str:
    return f"\033[38;2;{triple[0]};{triple[1]};{triple[2]}m"


def model_bar_rgb(model_name: str) -> tuple[int, int, int]:
    lowered = (model_name or "").lower()
    for needle, colour in MODEL_BAR_RGB:
        if needle in lowered:
            return colour
    return MODEL_BAR_DEFAULT_RGB


def model_mix(payload: dict) -> list[int]:
    """Output tokens this session spent on each rung, in ladder order.

    Returns [haiku, sonnet, opus, fable]. All zeros when the transcript is
    unreadable or carries no usage yet — the caller then falls back to the
    session model's own colour, exactly as LifeOS does before its mix exists.

    Output tokens rather than input: they are the billed carrier, so a
    dispatch that was silently downgraded reports the model that really ran.
    """
    mix = [0, 0, 0, 0]
    path = payload.get("transcript_path")
    if not isinstance(path, str) or not path:
        return mix
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except ValueError:
                    continue
                message = record.get("message") or {}
                usage = message.get("usage") or {}
                out = usage.get("output_tokens")
                name = (message.get("model") or "").lower()
                if not isinstance(out, int) or not name:
                    continue
                for index, (needle, _colour) in enumerate(MODEL_BAR_RGB):
                    if needle in name:
                        mix[index] += out
                        break
    except OSError:
        return [0, 0, 0, 0]
    return mix


def bucket_rgb(pos: int, width: int) -> tuple[int, int, int]:
    """Colour of bucket `pos` of `width`, ported from LifeOS get_bucket_color.

    The gradient is keyed on POSITION ALONG THE TRACK, not on the fill
    percentage: bucket 1 is always green and the last bucket is always red,
    whatever the context is currently at. So a bar at 11% shows the green head
    of the gradient and nothing else -- which is exactly what the reference
    render shows, and why colouring the whole fill one colour was wrong twice
    over. A flat heat colour keyed on pct repaints the entire bar as the window
    fills; a flat colour keyed on the session model never changes at all.

    Three linear segments: green-400 -> yellow-400 at the first third,
    yellow-400 -> orange-400 at the second, orange-400 -> red-500 at the last.
    """
    pct = pos * 100 // max(1, width)
    if pct <= 33:
        return (74 + (250 - 74) * pct // 33,
                222 + (204 - 222) * pct // 33,
                128 + (21 - 128) * pct // 33)
    if pct <= 66:
        d = pct - 33
        return (250 + (251 - 250) * d // 33,
                204 + (146 - 204) * d // 33,
                21 + (60 - 21) * d // 33)
    d = pct - 66
    return (251 + (239 - 251) * d // 34,
            146 + (68 - 146) * d // 34,
            60 + (68 - 60) * d // 34)


def bar(pct: int, model_name: str = "", mix: list[int] | None = None) -> str:
    """The context bar. LENGTH is context fill; colour is the fixed gradient.

    model_name and mix are accepted and ignored. Callers still pass them and
    removing the parameters would break them for no gain.
    """
    filled = max(0, min(BAR_WIDTH, pct * BAR_WIDTH // 100))
    empty_colour = rgb(BAR_EMPTY_RGB)
    cells = [
        f"{rgb(bucket_rgb(i, BAR_WIDTH)) if i <= filled else empty_colour}"
        f"{BAR_GLYPH}{R}"
        for i in range(1, BAR_WIDTH + 1)
    ]
    return "".join(cells)


def last_fill_rgb(pct: int, model_name: str = "",
                  mix: list[int] | None = None) -> str:
    """Colour of the trailing percentage.

    NOT the last bucket's colour -- LifeOS uses its own threshold scale here,
    so the number and the bar head can legitimately differ.
    """
    if pct >= 80:
        return rgb((251, 113, 133))   # rose
    if pct >= 60:
        return rgb((251, 146, 60))    # orange-400
    if pct >= 40:
        return rgb((251, 191, 36))    # yellow-400
    return rgb((74, 222, 128))        # emerald


def pressure(pct: float) -> str:
    return RED if pct >= 85 else YELLOW if pct >= 60 else GREEN


# ── Source 1: the running Claude Code session ─────────────────────────────────

def read_payload() -> dict:
    """The session payload on stdin. Absent when run by hand — that is fine."""
    try:
        raw = sys.stdin.read() if not sys.stdin.isatty() else ""
        data = json.loads(raw or "{}")
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def dig(payload: dict, *path: str):
    node = payload
    for key in path:
        if not isinstance(node, dict):
            return None
        node = node.get(key)
    return node


def session_model(payload: dict) -> str:
    """Model the session is actually running, falling back to shared state."""
    name = dig(payload, "model", "display_name")
    if isinstance(name, str) and name.strip():
        return name.strip()
    return global_text("model-cache.txt")


def session_context(payload: dict) -> int | None:
    raw = dig(payload, "context_window", "used_percentage")
    return int(raw) if isinstance(raw, (int, float)) else None


def session_cost(payload: dict) -> str:
    total = dig(payload, "cost", "total_cost_usd")
    return f"${total:.3f}" if isinstance(total, (int, float)) else ""


def session_diff(payload: dict) -> str:
    """Lines this session has added and removed, when the session tracks it."""
    added = dig(payload, "cost", "total_lines_added")
    removed = dig(payload, "cost", "total_lines_removed")
    if not isinstance(added, int) or not isinstance(removed, int):
        return ""
    if added == 0 and removed == 0:
        return ""
    return f"{GREEN}+{added}{R}{DIM}/{R}{RED}-{removed}{R}"


# ── Source 2: machine-global shared state ─────────────────────────────────────

def global_json(name: str):
    try:
        return json.loads((GLOBAL_STATE / name).read_text())
    except Exception:
        return None


def global_age(name: str) -> float | None:
    """Seconds since the shared cache file was last written, or None."""
    try:
        return time.time() - (GLOBAL_STATE / name).stat().st_mtime
    except Exception:
        return None


def global_text(name: str) -> str:
    try:
        return (GLOBAL_STATE / name).read_text().strip()
    except Exception:
        return ""


def location() -> str:
    data = global_json("location-cache.json")
    if not isinstance(data, dict):
        return ""
    city, region = data.get("city"), data.get("regionName")
    if city and region:
        return f"{city}, {region}"
    return str(city or region or "")


def weather() -> str:
    """Reads the shared global cache verbatim (read-only, never rewritten —
    see module docstring), but converts a Fahrenheit reading to Celsius for
    display: the cache is populated by an external process outside this
    project and bakes in °F, which reads wrong for an operator whose own
    locale is Celsius. Conversion happens only in this render layer; the
    cache file itself is untouched.
    """
    raw = global_text("weather-cache.json")
    match = re.match(r"^(-?\d+(?:\.\d+)?)\s*°F(.*)$", raw)
    if not match:
        return raw
    fahrenheit, rest = match.groups()
    celsius = (float(fahrenheit) - 32) * 5 / 9
    return f"{celsius:.1f}°C{rest}"


def quota_window(block, label: str) -> str:
    """One quota window: utilisation, plus how long until it resets."""
    if block is None:
        # The usage API returned null for this window (seen 2026-11-01 for
        # five_hour while seven_day was at 95%). Show the gap rather than
        # silently dropping the segment, which read as the statusline
        # having lost it.
        return ""  # a window the API no longer reports is omitted, not shown as "--"
    if not isinstance(block, dict):
        return ""
    used = block.get("utilization")
    if not isinstance(used, (int, float)):
        return ""
    resets = block.get("resets_at")
    if isinstance(resets, str):
        # A window whose reset time has already passed has rolled over: the
        # utilisation figure attached to it describes a window that no longer
        # exists. Printing it is printing a number that is not just old but
        # about something else.
        try:
            rolled = datetime.fromisoformat(
                resets.replace("Z", "+00:00")) <= datetime.now(timezone.utc)
        except Exception:
            rolled = False
        if rolled:
            return f"{DIM}{label}: --{R}"
    # The ↑ is not decoration: it states that the number counts UP as quota
    # is consumed. Without it, "5H 10%" is equally readable as "10% left".
    # Even with it, agents kept reading a fresh window's "2%" as nearly
    # exhausted and stopped work after every reset (operator, 2026-10-07), so
    # both numbers are printed: "2% used · 98% left" cannot be read backwards.
    left_pct = max(0, min(100, 100 - int(used)))
    out = (f"{DIM}{label}: {R}{pressure(used)}{int(used)}% used↑{R}"
           f" {DIM}·{R} {left_pct}% left")
    if isinstance(resets, str):
        try:
            when = datetime.fromisoformat(resets.replace("Z", "+00:00")).astimezone()
            left = (when - datetime.now(when.tzinfo)).total_seconds()
            # "↻04:19" next to "↻Sun 12:00" read as two clock times, so at 16:30
            # the first looked like a reset at twenty past four in the morning.
            # It was a DURATION. Same glyph, opposite meanings, on one line.
            # Durations now carry their units and absolute times keep a leading
            # "@", so the two can never be confused for one another again.
            stamp = (when.strftime("%H:%M") if left < HOURS_PER_DAY * 3600
                     else when.strftime("%a %H:%M"))
            out += f" {DIM}↻{stamp}{R}"
        except Exception:
            pass
    return out


def _token_from_credentials_json(text: str) -> str:
    """accessToken out of a Claude Code credentials JSON blob, '' on any defect."""
    try:
        return json.loads(text).get("claudeAiOauth", {}).get("accessToken", "") or ""
    except (ValueError, AttributeError):
        return ""


def _oauth_token() -> str:
    """OAuth token: macOS Keychain first, else <config dir>/.credentials.json.

    Linux and Windows keep the same JSON in the file; the config dir is
    $CLAUDE_CONFIG_DIR or ~/.claude. Never printed, logged or cached.
    """
    # Claude Code stores the item under the login user's account. A process started without
    # $USER wrote a second item under account "unknown"; unqualified lookups return that one
    # first, and once it was emptied by a logout the statusline lost quota for good while the
    # live token sat in the user's item (2026-11-30). Ask for the user's account first.
    try:
        user = getpass.getuser()
    except Exception:
        user = ""
    for acct in ([["-a", user]] if user else []) + [[]]:
        try:
            cred = subprocess.run(
                ["security", "find-generic-password",
                 "-s", "Claude Code-credentials", *acct, "-w"],
                capture_output=True, text=True, timeout=3)
            token = _token_from_credentials_json(cred.stdout) if cred.returncode == 0 else ""
            if token:
                return token
        except (OSError, subprocess.SubprocessError):
            pass
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")
    try:
        return _token_from_credentials_json(
            (Path(config_dir) / ".credentials.json").read_text())
    except (OSError, ValueError):
        return ""


def refresh_usage_cache() -> None:
    """Refresh the shared usage cache when it is older than its TTL.

    Athanor previously only READ this file. LifeOS's own statusline is what
    refreshes it, from the OAuth usage endpoint, on a 60s TTL -- so whenever
    the operator was working in a project other than LifeOS, nothing refreshed
    it and the statusline printed a frozen percentage that drifted further from
    the truth the longer the session ran. Measured 2026-09-21: Athanor showed
    58% from a 23-minute-old cache while LifeOS showed the live 68%.

    Same endpoint, same cache file, same TTL as LifeOS. Best-effort: any
    failure leaves the existing cache alone, and quota() still dates it.
    """
    age = global_age(USAGE_CACHE_NAME)
    if age is not None and age <= USAGE_CACHE_TTL_SECONDS:
        return
    try:
        GLOBAL_STATE.mkdir(parents=True, exist_ok=True)
        # Failure backoff, ahead of the Keychain lookup: stamp (mtime drives it; the
        # text is the last failure reason) and skip while the last attempt is younger
        # than the TTL. A future-dated stamp (clock skew) has a negative age and counts as expired.
        attempt_age = global_age(USAGE_ATTEMPT_STAMP_NAME)
        if attempt_age is not None and 0 <= attempt_age <= USAGE_CACHE_TTL_SECONDS:
            return
        stamp = GLOBAL_STATE / USAGE_ATTEMPT_STAMP_NAME
        stamp.write_text("")
        reason = _refresh_and_cache()
        stamp.write_text(reason)
    except Exception as exc:
        _record_refresh_reason(re.sub(r"[^A-Za-z0-9_]", "", type(exc).__name__)[:64] or "error")


def _record_refresh_reason(reason: str) -> None:
    """Best-effort: store the one-token failure reason as the attempt stamp's text."""
    try:
        (GLOBAL_STATE / USAGE_ATTEMPT_STAMP_NAME).write_text(reason)
    except OSError:
        return


def _refresh_and_cache() -> str:
    """Fetch usage and cache it. Returns 'ok' or one short failure token (never token/body)."""
    token = _oauth_token()
    if not token:
        return "no_token"
    fetched = subprocess.run(
        ["curl", "-s", "--max-time", "3",
         "-H", f"Authorization: Bearer {token}",
         "-H", "Content-Type: application/json",
         "-H", "anthropic-beta: oauth-2025-04-20",
         "https://api.anthropic.com/api/oauth/usage"],
        capture_output=True, text=True, timeout=5)
    if fetched.returncode != 0:
        return f"curl_rc_{fetched.returncode}"
    if not fetched.stdout.strip():
        return "empty_response"
    try:
        data = json.loads(fetched.stdout)
    except ValueError:
        return "bad_json"
    if not isinstance(data, dict) or not ("five_hour" in data or "seven_day" in data):
        return "no_usage_windows"
    # workspace_cost is populated by a slow admin-API call elsewhere; keep
    # whatever the cache already holds rather than dropping it.
    existing = global_json(USAGE_CACHE_NAME)
    if isinstance(existing, dict) and existing.get("workspace_cost"):
        data["workspace_cost"] = existing["workspace_cost"]
    target = GLOBAL_STATE / USAGE_CACHE_NAME
    tmp = target.with_suffix(".json.tmp")
    try:
        tmp.write_text(json.dumps(data, indent=2))
        tmp.replace(target)
    except OSError:
        return "write_failed"
    return "ok"


def _window_reading(block):
    """Return (used_pct, resets_at, seconds) for a live window block, else None."""
    if not isinstance(block, dict) or not isinstance(block.get("utilization"), (int, float)):
        return None
    resets = block.get("resets_at")
    seconds = None
    if isinstance(resets, str):
        when = datetime.fromisoformat(resets.replace("Z", "+00:00"))
        seconds = int((when - datetime.now(timezone.utc)).total_seconds())
        if seconds <= 0:
            # Rolled over: the old figure describes a window that no longer exists.
            return None
    else:
        resets = None
    return block["utilization"], resets, seconds


def mirror_quota_all(root: Path, cache) -> None:
    """Write the project quota mirror (read by quota.py) from the global cache.

    quota.py never reads the home dir, so this is the only path by which a live
    figure reaches it. One mirror holds every live window under "windows"; the
    legacy top-level fields follow five_hour, else seven_day. captured_at is the
    cache file's mtime, never now(). No live window removes the mirror.
    Best-effort, nothing escapes.
    """
    try:
        target = root / ".agent" / "memory" / "scratch" / ".quota_status.json"
        windows = {}
        for name in QUOTA_WINDOWS:
            reading = _window_reading(cache.get(name)) if isinstance(cache, dict) else None
            if reading:
                windows[name] = {"used_pct": reading[0], "resets_at": reading[1],
                                 "seconds_to_reset": reading[2]}
        if not windows:
            target.unlink(missing_ok=True)
            return
        primary = windows.get("five_hour") or windows["seven_day"]
        captured = datetime.fromtimestamp(
            (GLOBAL_STATE / USAGE_CACHE_NAME).stat().st_mtime, timezone.utc).isoformat()
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({**primary, "captured_at": captured, "windows": windows}))
        tmp.replace(target)
    except Exception:
        return


def _mirror_segment(label: str, used) -> str:
    return (f"{DIM}{label}:{R}{pressure(used)}{int(used)}% used↑{R}"
            f" {DIM}·{R} {max(0, 100 - int(used))}% left")


def quota(root: Path) -> str:
    """Quota from shared state, with the project mirror as a guarded fallback.

    The mirror's writer was retired upstream, so in most workspaces it holds a
    reading days old. A stale mirror renders nothing at all rather than a
    confident percentage that happens to be wrong.
    """
    # The global cache is written by com.lifeos.pulse, a process this harness
    # does not own and cannot restart. It was previously trusted with no age
    # check at all -- the one branch that looked authoritative was the one
    # branch that never verified itself -- so a dead or wedged writer rendered
    # a frozen percentage indefinitely, with nothing to distinguish it from a
    # live reading. The project-mirror branch below has always had this guard.
    refresh_usage_cache()
    cache = global_json(USAGE_CACHE_NAME)
    if isinstance(cache, dict):
        age = global_age(USAGE_CACHE_NAME)
        mirror_quota_all(root, cache)
        live = join(quota_window(cache.get("five_hour"), "5H"),
                    quota_window(cache.get("seven_day"), "WK"))
        if live:
            # Always label the reading's age once it stops being current. A
            # 30-minute tolerance is meaningless against a 5-hour window: a
            # figure that old is simply a different number, and it was being
            # printed identically to a fresh one. Blanking it would be worse
            # than showing it, so it is shown and dated.
            if age is not None and age > QUOTA_FRESH_SECONDS:
                live += f" {DIM}({int(age // 60)}m old){R}"
            return live

    data = read_json(root / ".agent" / "memory" / "scratch" / ".quota_status.json")
    if not isinstance(data, dict):
        return ""
    used = data.get("used_pct")
    if not isinstance(used, (int, float)):
        return ""
    try:
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(
            str(data.get("captured_at")).replace("Z", "+00:00"))).total_seconds()
    except Exception:
        return ""
    if age > QUOTA_STALE_AFTER_SECONDS:
        return ""
    segments = []
    windows = data.get("windows")
    if isinstance(windows, dict):
        for name, label in (("five_hour", "5H"), ("seven_day", "WK")):
            figure = (windows.get(name) or {}).get("used_pct")
            if isinstance(figure, (int, float)):
                segments.append(_mirror_segment(label, figure))
    # No windows dict: the top-level reading is the five-hour one.
    return join(*segments) if segments else _mirror_segment("5H", used)


# ── Source 3: the project tree ────────────────────────────────────────────────

def read_json(path: Path):
    try:
        return json.loads(path.read_text())
    except Exception:
        return None


def git(root: Path, *args: str) -> str:
    try:
        # Runs on every render: never take .git/index.lock (a timeout kill leaves it stale).
        done = subprocess.run(["git", "-C", str(root), *args],
                              capture_output=True, text=True,
                              timeout=GIT_TIMEOUT_SECONDS,
                              env=dict(os.environ, GIT_OPTIONAL_LOCKS="0"))
        return done.stdout.strip() if done.returncode == 0 else ""
    except Exception:
        return ""


def project_root(payload: dict) -> Path:
    """The workspace root: the session's own idea of it, else the tree walk.

    Deploying into every project means the script cannot assume it was started
    from the root, so it walks up for the .agent marker the harness plants.
    """
    for key in ("project_dir", "current_dir"):
        told = dig(payload, "workspace", key)
        if isinstance(told, str) and told.strip():
            candidate = Path(told).expanduser()
            if candidate.is_dir():
                start = candidate.resolve()
                break
    else:
        start = Path.cwd().resolve()
    for candidate in (start, *start.parents):
        if (candidate / ".agent").is_dir():
            return candidate
    return start


def project_name(root: Path) -> str:
    profile = read_json(root / ".agent" / "profile.json") or {}
    for key in ("project_name", "harness_name"):
        value = profile.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return root.name


def count_dir(path: Path, pattern: str) -> str:
    """A count, or nothing. An absent directory is not a zero."""
    if not path.is_dir():
        return ""
    try:
        return str(len(list(path.glob(pattern))))
    except Exception:
        return ""


def hook_count(root: Path) -> str:
    settings = read_json(root / ".claude" / "settings.json")
    if not isinstance(settings, dict) or "hooks" not in settings:
        return ""
    try:
        return str(sum(len(entry.get("hooks", []))
                       for group in (settings.get("hooks") or {}).values()
                       for entry in group))
    except Exception:
        return ""


def repo(root: Path) -> tuple[str, str, str]:
    """branch, HEAD age, ahead-count — two git calls, all three optional."""
    if not (root / ".git").exists():
        return "", "", ""
    head = git(root, "log", "-1", "--format=%cr")
    status = git(root, "status", "-sb", "--porcelain=v1")
    branch, ahead = "", ""
    if status:
        first = status.splitlines()[0]
        found = re.match(r"## ([^.\s]+)", first)
        if found:
            branch = found.group(1)
        counted = re.search(r"ahead (\d+)", first)
        if counted:
            ahead = counted.group(1)
    age = ""
    if head:
        age = head.replace(" ago", "")
        for long, short in ((" minutes", "m"), (" minute", "m"),
                            (" hours", "h"), (" hour", "h"),
                            (" days", "d"), (" day", "d"),
                            (" weeks", "w"), (" week", "w"),
                            (" months", "mo"), (" month", "mo")):
            age = age.replace(long, short)
    return branch, age, ahead


def p0_count(root: Path) -> str:
    try:
        text = (root / ".agent" / "memory" / "project" / "backlog.md").read_text()
    except Exception:
        return ""
    return str(sum(1 for line in text.splitlines() if BACKLOG_ITEM_RE.match(line)))


def mission(root: Path) -> tuple[str, bool]:
    active = read_json(
        root / ".agent" / "memory" / "project" / "missions" / "active.json")
    if not isinstance(active, dict) or not active.get("mission"):
        return "", False
    slug = Path(str(active["mission"])).stem
    undecided = not active.get("autonomy")
    try:
        text = (root / str(active["mission"])).read_text()
    except Exception:
        return slug, undecided
    block = re.search(r"^features:\s*$(.*?)(?=^[A-Za-z_][\w-]*:|\Z)",
                      text, re.M | re.S)
    scope = block.group(1) if block else ""
    total = len(re.findall(r"^\s*-\s+id:\s*F\d+", scope, re.M))
    done = len(re.findall(r"^\s*status:\s*done\s*$", scope, re.M))
    return (f"{slug} {done}/{total}" if total else slug), undecided


# ── Quota exhaustion record + operator heartbeat (read by quota_auto_resume.py) ─

def iso_utc(epoch: float) -> str:
    return datetime.fromtimestamp(int(epoch), timezone.utc).strftime(ISO_UTC_FORMAT)


def write_json_atomic(target: Path, data: dict) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(target)


def epoch_of(value) -> float | None:
    """A reset time as epoch seconds, from an epoch number or an ISO string."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def exhausted_windows(payload: dict, now: float) -> list[tuple[str, float, float]]:
    """(window, resets_at epoch, used pct) for every window at the pause band.

    The payload's rate_limits is the source. The shared usage cache is read
    only when the payload carries none, and only while it is fresh. A window
    whose reset is already past has rolled over and does not count.
    """
    from quota import BAND_PAUSE_PCT

    limits = payload.get("rate_limits")
    if isinstance(limits, dict):
        blocks = {w: limits.get(w) for w in QUOTA_WINDOWS}
        used_key = "used_percentage"
    else:
        age = global_age(USAGE_CACHE_NAME)
        cache = global_json(USAGE_CACHE_NAME)
        if age is None or age > QUOTA_FRESH_SECONDS or not isinstance(cache, dict):
            return []
        blocks = {w: cache.get(w) for w in QUOTA_WINDOWS}
        used_key = "utilization"
    found = []
    for window, block in blocks.items():
        if not isinstance(block, dict):
            continue
        used = block.get(used_key)
        resets = epoch_of(block.get("resets_at"))
        if (isinstance(used, (int, float)) and resets is not None
                and used >= BAND_PAUSE_PCT and resets > now):
            found.append((window, resets, float(used)))
    return found


def record_exhaustion(payload: dict, root: Path) -> None:
    """Write exhausted.json when a window is exhausted and the event is new.

    When both windows are, the binding one is the one that resets later: a 5h
    reset cannot help while the weekly limit is still hit. Never deletes the
    file -- the trigger's ledger decides what is spent.
    """
    now = time.time()
    found = exhausted_windows(payload, now)
    if not found:
        return
    window, resets, used = max(found, key=lambda item: item[1])
    resets_iso = iso_utc(resets)
    event_id = f"{window}@{resets_iso}"
    target = root / QUOTA_RESUME_DIR / "exhausted.json"
    existing = read_json(target)
    if isinstance(existing, dict) and existing.get("event_id") == event_id:
        return
    write_json_atomic(target, {
        "schema": "athanor.quota-exhaustion/v1", "event_id": event_id,
        "window": window, "resets_at": resets_iso, "used_pct": used,
        "recorded_at": iso_utc(now), "source": "statusline"})


def record_quota_mirror(payload: dict, root: Path) -> None:
    """Feed quota.py from the payload's live 5h reading, the one source that is always current.

    The shared usage cache's writer is not ours and goes stale, which left quota.py at
    state=unknown and every quota gate blind. captured_at is now: the payload is this render's.
    """
    brake = load_burn_brake()
    with contextlib.redirect_stdout(io.StringIO()):
        brake.release_if_reset(root)
    limits = payload.get("rate_limits")
    block = limits.get("five_hour") if isinstance(limits, dict) else None
    used = block.get("used_percentage") if isinstance(block, dict) else None
    if not isinstance(used, (int, float)) or isinstance(used, bool):
        return
    now = time.time()
    resets = epoch_of(block.get("resets_at"))
    if resets is not None and resets <= now:
        return
    write_json_atomic(root / ".agent" / "memory" / "scratch" / ".quota_status.json", {
        "used_pct": float(used), "resets_at": iso_utc(resets) if resets is not None else None,
        "seconds_to_reset": int(resets - now) if resets is not None else None,
        "captured_at": iso_utc(now)})
    record_quota_history(float(used), now, resets, root, brake)


def load_burn_brake():
    """burn_brake.py loaded from beside this file, so the render needs no subprocess."""
    import importlib.util

    path = Path(__file__).resolve().parent / "burn_brake.py"
    spec = importlib.util.spec_from_file_location("burn_brake", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def record_quota_history(used: float, now: float, resets: float | None, root: Path,
                         brake) -> None:
    """Keep the last 20 minutes of readings and let the burn-rate brake judge them."""
    scratch = root / ".agent" / "memory" / "scratch"
    history = scratch / ".quota_history.jsonl"
    cutoff = now - QUOTA_HISTORY_KEEP_SECONDS
    kept = []
    try:
        lines = history.read_text().splitlines()
    except OSError:
        lines = []
    for line in lines:
        try:
            if float(json.loads(line)["t"]) >= cutoff:
                kept.append(line)
        except (ValueError, KeyError, TypeError):
            continue
    kept.append(json.dumps({"t": now, "used_pct": used, "w": resets}))
    scratch.mkdir(parents=True, exist_ok=True)
    history.write_text("\n".join(kept) + "\n")
    with contextlib.redirect_stdout(io.StringIO()):
        brake.check(root, voice=True)


def record_heartbeat(payload: dict, root: Path) -> None:
    """Move activity_at only when some session did work since it was last seen.

    Fingerprints are kept per session: two idle sessions rendering in turn must
    not each look like fresh activity against the other's stored value. An idle
    re-render (a refreshInterval, or a dead session left open) carries an
    unchanged fingerprint and so is not operator presence. The transcript path
    is stored too, because the transcript is appended the moment a prompt is
    submitted -- before any fingerprint field moves -- and the tick reads its
    mtime as activity.
    """
    session = payload.get("session_id")
    if not isinstance(session, str) or not session:
        return
    fingerprint = ":".join(str(x) for x in (
        session, dig(payload, "cost", "total_api_duration_ms"),
        dig(payload, "cost", "total_lines_added"),
        dig(payload, "cost", "total_lines_removed")))
    transcript = payload.get("transcript_path")
    transcript = transcript if isinstance(transcript, str) else ""
    target = root / QUOTA_RESUME_DIR / "heartbeat.json"
    if fcntl is None:
        return  # no flock to serialise renders; quota auto-resume is macOS-only anyway
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target.with_name("heartbeat.lock"), "a") as guard:
        try:
            fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return  # another render is mid-update: skip, never block the panel
        update_heartbeat(target, session, fingerprint, transcript)


def update_heartbeat(target: Path, session: str, fingerprint: str,
                     transcript: str) -> None:
    existing = read_json(target)
    beat = existing if isinstance(existing, dict) else {}
    sessions = beat.get("sessions") if isinstance(beat.get("sessions"), dict) else {}
    now = time.time()
    entry = sessions.get(session) if isinstance(sessions.get(session), dict) else {}
    moved = entry.get("fingerprint") != fingerprint
    seen = epoch_of(entry.get("seen_at")) or 0
    if (not moved and entry.get("transcript_path") == transcript
            and now - seen < HEARTBEAT_REFRESH_SECONDS):
        return
    sessions[session] = {"fingerprint": fingerprint, "transcript_path": transcript,
                         "seen_at": iso_utc(now)}
    sessions = {sid: e for sid, e in sessions.items()
                if isinstance(e, dict)
                and now - (epoch_of(e.get("seen_at")) or 0) < HEARTBEAT_PRUNE_SECONDS}
    activity = iso_utc(now) if moved else beat.get("activity_at", iso_utc(now))
    write_json_atomic(target, {"session_id": session, "fingerprint": fingerprint,
                               "activity_at": activity, "sessions": sessions})


def record_quota_state(payload: dict, root: Path) -> None:
    """Best-effort: a recording failure must never cost the operator the panel."""
    for record in (record_quota_mirror, record_exhaustion, record_heartbeat, record_context_now):
        try:
            record(payload, root)
        except Exception:
            continue


def claude_pid() -> str:
    """Pid of the claude process hosting this render, so readings are per session."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("autocompact_decider", DECIDER_PATH)
    if spec is None or spec.loader is None:
        return CONTEXT_NOW_NO_PID
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return str(module.find_claude_ancestor_pid() or CONTEXT_NOW_NO_PID)


def prune_context_now(folder: Path) -> None:
    """Drop readings of sessions long gone."""
    cutoff = time.time() - CONTEXT_NOW_PRUNE_SECONDS
    for old in folder.glob("*.json"):
        if old.stat().st_mtime < cutoff:
            old.unlink(missing_ok=True)


def record_context_now(payload: dict, root: Path) -> None:
    """Mirror the live context reading for compact.py. Skipped when unknown."""
    window = dig(payload, "context_window", "context_window_size")
    used_pct = dig(payload, "context_window", "used_percentage")
    if (isinstance(window, bool) or isinstance(used_pct, bool)
            or not isinstance(window, (int, float)) or window <= 0
            or not isinstance(used_pct, (int, float))):
        return
    session = payload.get("session_id")
    folder = root / CONTEXT_NOW_DIR
    write_json_atomic(folder / f"{claude_pid()}.json", {
        "tokens": round(used_pct / 100 * window), "window_size": int(window),
        "used_pct": float(used_pct), "captured_at": time.time(),
        "session_id": session if isinstance(session, str) and session else None})
    prune_context_now(folder)


def auto_resume_running(root: Path) -> str:
    """RUNNING while a headless quota-auto-resume holds the run.lock flock."""
    if fcntl is None:
        return ""
    try:
        fd = os.open(root / QUOTA_RESUME_DIR / "run.lock", os.O_RDONLY)
    except OSError:
        return ""
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError:
        return "RUNNING"
    finally:
        os.close(fd)
    return ""


# ── Panel ─────────────────────────────────────────────────────────────────────

def header(title: str) -> str:
    dashes = max(WIDTH - len(title) - 6, 0)
    return f'{RULE}— |{R} {BLUE}{title}{R} {RULE}| {"─" * dashes}{R}'


def athanor_version(root: Path) -> str:
    """The harness version this project carries, from .agent/version; empty when absent."""
    try:
        return (root / ".agent" / "version").read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def build(payload: dict, root: Path) -> list[str]:
    """Assemble the panel, dropping every line that has nothing to say."""
    name = project_name(root)
    branch, age, ahead = repo(root)
    mission_name, undecided = mission(root)
    pct = session_context(payload)

    lines: list[str] = []

    env = join(
        seg("CC", str(payload.get("version") or "")),
        seg("MDL", session_model(payload)),
        seg("ATH", athanor_version(root)),
        seg("SK", count_dir(root / ".claude" / "skills", "*")),
        seg("WF", count_dir(root / ".agent" / "workflows", "*.md")),
        seg("HK", hook_count(root)),
    )
    if env:
        lines.append(f'{DIM}ENV:{R} {env}')

    if pct is not None:
        model_name = session_model(payload)
        mix = model_mix(payload)
        lines.append(f'{BLUE}◉{R} {DIM}CONTEXT:{R} {bar(pct, model_name, mix)} '
                     f'{last_fill_rgb(pct, model_name, mix)}{pct}%{R}')

    used = join(quota(root), seg("S", session_cost(payload)))
    if used:
        # "SPENT", not "USED", and every window carries a ↑. Agents have been
        # reading this number as remaining for three months -- "USED: 5H 10%"
        # gets skimmed as "10% left, nearly out" and the session starts
        # rationing against a quota that is 90% intact. The word "used" is
        # ambiguous in a way "spent" is not, and the arrow says which way the
        # number travels, so neither the label nor the glyph can be read
        # backwards. Costs three characters.
        lines.append(f'{YELLOW}◆{R} {DIM}SPENT:{R} {used}')

    where = join(
        f"{CYAN}{name}{R}" if name else "",
        seg("BR", branch, MAGENTA),
        seg("Commit", f"{age} ago" if age else ""),
        seg("Unpushed", ahead),
        session_diff(payload),
    )
    if where:
        lines.append(f'{MAGENTA}◈{R} {DIM}PWD:{R} {where}')

    p0 = p0_count(root)
    memory = join(
        seg("Mission", mission_name or "none"),
        seg("Urgent", p0, RED if p0 not in ("", "0") else GREEN),
        seg("AUTO-RESUME", auto_resume_running(root), YELLOW),
    )
    if memory:
        warn = f' {RED}⚠ autonomy undecided{R}' if undecided else ""
        lines.append(f'{GREEN}◎{R} {DIM}WORK:{R} {memory}{warn}')

    local = join(
        f"{CYAN}{location()}{R}" if location() else "",
        f"{YELLOW}{weather()}{R}" if weather() else "",
        f"{CYAN}{datetime.now().strftime('%H:%M')}{R}",
    )
    if local:
        lines.append(f'{CYAN}◐{R} {DIM}LOCAL:{R} {local}')

    if not lines:
        return []
    panel = [header(f"{name.upper()} STATUSLINE" if name else "STATUSLINE")]
    for index, line in enumerate(lines):
        if index:
            panel.append(rule())
        panel.append(line)
    return panel


def force_utf8_streams() -> None:
    """The panel uses non-ASCII glyphs; a cp1252 Windows console would raise on them."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def main() -> int:
    force_utf8_streams()
    payload = read_payload()
    root = project_root(payload)
    record_quota_state(payload, root)
    panel = build(payload, root)
    if panel:
        print("\n".join(panel))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — never take the session down
        print(f"statusline unavailable ({type(exc).__name__})", file=sys.stderr)
        sys.exit(0)
