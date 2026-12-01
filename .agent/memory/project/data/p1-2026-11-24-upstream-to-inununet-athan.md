# p1-2026-11-24-upstream-to-inununet-athan

[P1, 2026-11-24, upstream to InunuNet/Athanor, Brad approved A-G 24 Nov, Athanor mapping confirmed] A = Athanor#1527 F3 (deny `xargs -P2+`, `parallel -j2+`); B/D/E are follow-up Athanor issues; C is already `host_guard.py run --heavy --timeout N -- <cmd>` (wrap heavy runs after release); F approved by Brad (`.claude/settings.d/*.json` merge-in) - Athanor to ship, then SAOC moves `scripts/ops/build-sweep-guard.sh` registration into a committed `.claude/settings.d/build-sweep.json`; G unneeded (`agent_type` already in hook input).
