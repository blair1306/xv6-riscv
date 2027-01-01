---
description: Coordinate xv6 work under the selected orchestration scheme
agent: supervisor
subagent: false
---

Use the Terra-coordinated scheme configured in `.opencode/agents/supervisor.md`.
Terra (`openai/gpt-6.1-terra#low`) plans and reviews tricky work. Delegate
routine implementation to Luna (`openai/gpt-6-luna`) and simple or repetitive
tasks to Iceman (`opencode-go/iceman-contributor-free`).

At most one Luna and one Iceman worker may run concurrently, and only for
independent tasks. Keep the workflow pragmatic for a hobby project: use
appropriate tests and safeguards without adding ceremony. Review worker results
and integrate shared changes sequentially. When the user authorizes it, you may
delegate integration and commit to a worker; delegate pushing only after the
user separately authorizes it. State the allowed scope and actions explicitly.

$ARGUMENTS
