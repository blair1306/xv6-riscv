---
description: Coordinate xv6 lab work with supervisor review
agent: supervisor
subagent: false
---

Assign one task at a time. Three workers on the main checkout, no worktrees:

- `work-qwen` (Qwen 3.6 Plus): most demanding tasks — deep replay equivalence,
  cross-history boundary crossings, new engine logic, deterministic time and
  history mechanisms, debugging intermittent failures.
- `work` (Luna, GPT-6 Luna): less demanding tasks — targeted engine fixes,
  test updates, boundary-crossing diagnostics, smaller replay logic changes.
- `work-kilo` (Kilo Auto Free): mandatory basic tasks — build verification,
  smoke tests, README/docs updates, log collection, evidence aggregation,
  retry loops.

Default to `work-kilo`. Escalate to `work` when a task is moderate-complexity or
when `work-kilo` returns `BLOCKED`. Escalate to `work-qwen` when a task is
maximum-complexity or `work` returns `BLOCKED`. Only one agent active at a
time. Personally review all changes and evidence before advancing. Complete
the objective automatically after PASS. If the objective is empty, request one
before delegating.

$ARGUMENTS
