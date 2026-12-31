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
- `work-kilo` (Kilo Auto Free): basic tasks — build verification,
  smoke tests, README/docs updates, log collection, evidence aggregation,
  retry loops; this specialization does not override model-preference order.

Default routing depends on the supervisor model (see `.opencode/agents/supervisor.md`):

- **Sol leader** (`gpt-6.2-sol`): prefer `work-qwen` (Qwen 3.6 Plus); fall
  back to `work` (Luna); then `work-kilo` (Kilo).
- **Qwen leader** (`alibaba-token-plan-cn/qwen3.6-plus`): prefer `work` (Luna); fall back to
  `work-kilo` (Kilo); then `work-qwen` (Qwen 3.6 Plus).

Select by task complexity, then apply the provider-preference order within the
suitable tier. Sol-led tasks try Qwen first, then Luna, then Kilo; Qwen-led
tasks try Luna first, then Kilo, then Qwen. A worker's task specialization does
not override that order. Escalate upward when a worker returns `BLOCKED` due to
complexity. Only one agent active at a time. Personally review all changes and
evidence before advancing. Complete the objective automatically after PASS. If
the objective is empty, request one before delegating.

$ARGUMENTS
