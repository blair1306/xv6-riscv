---
description: Coordinate xv6 work under the selected orchestration scheme
agent: supervisor
subagent: false
---

Use exactly one scheme, selected by the supervisor model configured in
`.opencode/agents/supervisor.md`. Do not mix scheme rules.

## Sol Single-Lane (`openai/gpt-6.2-sol`)

- Strictly one active worker.
- Hard: `work-sol-hard` (`alibaba-token-plan-cn/qwen3.8-flash`).
- Easy: `work-iceman-easy` (`opencode-go/iceman-contributor-free`).

## Qwen Parallel Pair (`alibaba-token-plan-cn/qwen3.8-max`)

- Up to two workers concurrently, for independent tasks only.
- One hard task: `work-luna-fast` (`openai/gpt-6-luna-fast`).
- Two independent hard tasks: explicitly launch `work-luna-a` and
  `work-luna-b` concurrently (both `openai/gpt-6-luna`).
- Easy: `work-iceman-easy` (`opencode-go/iceman-contributor-free`).
- Mixed hard/easy concurrent tasks: one `work-luna-fast` plus one
  `work-iceman-easy`.

This is a hobby project and will never go upstream: be pragmatic and
proportionate, not maximally strict. First priority is a working version —
don't over-invest in performance or polish; correctness and real-guest
evidence come first. Almost any file may be touched with good
reason (no hard file bans); `lab/` is the default area and deviations just need
a rationale and review.

Every worker uses a separate disposable `/tmp/opencode` clone; workers never
write to main, share files/build outputs, commit, or push. If independence is
unclear, serialize. The supervisor reviews results; Luna owns sequential
integration and shared rebuilds. Stop `BLOCKED` if the selected model is
unavailable rather than silently substituting.

$ARGUMENTS
