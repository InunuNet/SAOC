---
name: self-review
description: Review the project's own source for defects and refill an empty backlog with ranked findings. Use when the backlog has no open item, or the operator asks for a self-review.
---

# self-review

Find the defects a user or the mission would hit, and queue them. Do not fix anything here.

## Method
1. Scope: review the project's own source only. Never review files marked `HARNESS` in `.agent/update-manifest.yaml`, vendored code, dependencies or build output.
2. Start from executed evidence: run the recorded test command (`test_cmd` in `.agent/profile.json`). When none is recorded, run `python3 execution/test_cmd.py ensure` first. A failing test is a finding and ranks first.
3. Count only a defect a user or the mission would hit: a wrong result, a crash, lost data, an unhandled error at a system boundary, or behaviour the mission depends on that no test exercises. Style, naming and refactors do not count.
4. Give every finding a `path:line`, one sentence naming the defect, and a concrete input with the wrong result it gives.
5. Falsify first: try to disprove each finding before you list it, and reproduce it whenever a command can. Mark a finding you could not reproduce `unverified`, and rank it below every reproduced one.
6. Rank by harm to the `## Mission` in `.agent/memory/project/goals.md`. Keep at most 10 findings.
7. Write each finding to `.agent/memory/project/backlog.md` under `## TODO` as:
   `- [ ] **<slug>** (self-review YYYY-MM-DD, P<rank>): <path:line> <defect>; repro: <input → result>`
   Skip any finding already listed there. When the backlog's own intake rule is stricter, follow it.
8. Do not fix during the review. Once the list is written, start on the first finding through the normal lane: contract, dev, gate.

## Cost
Dispatch one read-only `@analyst` at most. Read its result head and tail, capped, never whole.
