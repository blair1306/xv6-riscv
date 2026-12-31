---
description: Coordinate xv6 lab work with supervisor review
agent: supervisor
subagent: false
---

Assign one task at a time. Two workers on the main checkout, no worktrees:

- `work` (Luna, GPT-6 Luna): harder, complex, algorithmic tasks — replay
  equivalence, replay boundary crossings, new engine logic, deterministic time
  and history mechanisms.
- `work-kilo` (Kilo Auto Free): easier, repetitive, long-running tasks — build
  verification, smoke tests, README/docs updates, log collection, evidence
  aggregation, retry loops.

Default to `work-kilo`. Escalate to `work` when a task is high-complexity or
when `work-kilo` returns `BLOCKED` due to complexity. Only one agent active at
a time. Personally review all changes and evidence before advancing. Complete
the objective automatically after PASS. If the objective is empty, request one
before delegating.

$ARGUMENTS
