# p2-2026-11-22-the-static-contract-gate-c

[P2] (2026-11-22) The static-contract-gate CI job now exists (PR #250, widened to 361 allowlisted assertions in PR #253); the full contract gate still does not run in CI, so source-text checks outside the allowlist can go stale unseen. Keep widening the allowlist only per the sweep-safety rule (no builds or servers).
