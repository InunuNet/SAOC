---
description: When a blocking question is allowed. Everything reversible is yours to decide.
---

# Questions

A question that blocks the run (AskUserQuestion, or ending a turn to wait for an answer) is
only for an action that is irreversible or outward-facing: deleting data that cannot be
regenerated, a force push, a production deploy, spending money, anything outside the project.

Everything else is yours to decide (Brad 2026-12-02: "If you have a job, complete it"). A
reversible operational choice (restart a dev server, free memory, pick a port, retry, choose
between two safe approaches): take the non-destructive option, act, and say what you chose in
your next update. Never stop a run to ask it.

A question nobody answers in 180 s is dismissed and you carry on by this rule. While
`.agent/memory/scratch/UNATTENDED` exists a question is refused at once: if every option is
destructive, skip that step and list it for the operator.
