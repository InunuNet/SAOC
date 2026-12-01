---
description: Wrap any build, test fan or mass assertion batch in host_guard.py so it cannot exhaust host memory. Always loaded.
---

# Heavy Work

- Wrap every build, test fan or mass assertion batch: `python3 execution/host_guard.py run --heavy --timeout SECS -- CMD...` (exit 75 = refused, 124 = timed out).
- Never run builds in parallel; never use more than 2 workers or heavy slots host-wide.
- `host_guard.py check` before starting a fan-out; swap, pressure or disk breach means wait.
- Detail: `docs/harness/HOST_GUARD.md` (#1527: orphaned builds panicked a 36 GB Mac).
