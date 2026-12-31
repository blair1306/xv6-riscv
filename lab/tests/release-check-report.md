# Release Check Report

- Verdict: **RELEASE-CHECK PASS 2169e6ef86e1f99c3ec55781827f3ee081aafe63bb3ec6f7e919bbafce204863 (21/21 rows green)**
- Manifest buildId: `2169e6ef86e1f99c3ec55781827f3ee081aafe63bb3ec6f7e919bbafce204863`
- Public dir: `/home/zhen/workspace/xv6-riscv/lab/public`
- Repo: `/home/zhen/workspace/xv6-riscv`
- Generated: 2026-12-31T22:48:09.224Z
- Mode: full
- Guided reps: 3
- Log dir: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z`

| Runner | Category | Reps req | Passes | Fails | BuildId match | Wall times | Status | Note |
|---|---:|---:|---:|---:|---|---|---|---|
| lazy-alloc-guided | guided | 3 | 3 | 0 | yes | 186.9s, 184.3s, 185.0s | PASS |  |
| processes-guided | guided | 3 | 3 | 0 | yes | 15.5s, 15.2s, 15.2s | PASS |  |
| filesystem-guided | guided | 3 | 3 | 0 | yes | 85.9s, 86.8s, 85.3s | PASS |  |
| byte-journey | guided | 3 | 3 | 0 | yes | 16.1s, 15.9s, 16.0s | PASS |  |
| investigation-a | guided | 3 | 3 | 0 | yes | 17.4s, 17.5s, 17.3s | PASS |  |
| replay-full-state | replay | 1 | 1 | 0 | yes | 271.6s | PASS |  |
| replay-boundaries | replay | 1 | 1 | 0 | yes | 168.4s | PASS |  |
| seek-rollback | replay | 1 | 1 | 0 | yes | 15.9s | PASS |  |
| seek-ui | replay | 1 | 1 | 0 | yes | 19.4s | PASS |  |
| boot-gate | quality | 1 | 1 | 0 | yes | 61.3s | PASS |  |
| reference-shell | quality | 1 | 1 | 0 | yes | 17.2s | PASS |  |
| lazy-alloc | quality | 1 | 1 | 0 | yes | 157.5s | PASS |  |
| observer-effects | quality | 1 | 1 | 0 | yes | 51.2s | PASS |  |
| resilience | quality | 1 | 1 | 0 | yes | 6.8s | PASS |  |
| browser-experience | quality | 1 | 1 | 0 | yes | 271.7s | PASS |  |
| sv39-walker | quality | 1 | 1 | 0 | yes | 20.1s | PASS |  |
| scheduler-lanes | quality | 1 | 1 | 0 | yes | 16.4s | PASS |  |
| machine-correctness | quality | 1 | 1 | 0 | yes | 19.5s | PASS |  |
| engine-state | quality | 1 | 1 | 0 | n/a (no buildId reported) | 0.3s | PASS | no buildId in output; engine binary copied from manifest build |
| recipe-protocol | quality | 1 | 1 | 0 | yes | 95.6s | PASS |  |
| recipe-preview | quality | 1 | 1 | 0 | yes | 212.4s | PASS |  |

## Per-run logs

- lazy-alloc-guided rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/lazy-alloc-guided.rep1.1798754923599.log`
- lazy-alloc-guided rep 2: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/lazy-alloc-guided.rep2.1798755110524.log`
- lazy-alloc-guided rep 3: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/lazy-alloc-guided.rep3.1798755294784.log`
- processes-guided rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/processes-guided.rep1.1798755479824.log`
- processes-guided rep 2: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/processes-guided.rep2.1798755495374.log`
- processes-guided rep 3: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/processes-guided.rep3.1798755510587.log`
- filesystem-guided rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/filesystem-guided.rep1.1798755525751.log`
- filesystem-guided rep 2: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/filesystem-guided.rep2.1798755611677.log`
- filesystem-guided rep 3: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/filesystem-guided.rep3.1798755698461.log`
- byte-journey rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/byte-journey.rep1.1798755783728.log`
- byte-journey rep 2: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/byte-journey.rep2.1798755799800.log`
- byte-journey rep 3: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/byte-journey.rep3.1798755815655.log`
- investigation-a rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/investigation-a.rep1.1798755831612.log`
- investigation-a rep 2: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/investigation-a.rep2.1798755848968.log`
- investigation-a rep 3: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/investigation-a.rep3.1798755866488.log`
- replay-full-state rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/replay-full-state.rep1.1798755883750.log`
- replay-boundaries rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/replay-boundaries.rep1.1798756155324.log`
- seek-rollback rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/seek-rollback.rep1.1798756323762.log`
- seek-ui rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/seek-ui.rep1.1798756339616.log`
- boot-gate rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/boot-gate.rep1.1798756359040.log`
- reference-shell rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/reference-shell.rep1.1798756420335.log`
- lazy-alloc rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/lazy-alloc.rep1.1798756437509.log`
- observer-effects rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/observer-effects.rep1.1798756595050.log`
- resilience rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/resilience.rep1.1798756646265.log`
- browser-experience rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/browser-experience.rep1.1798756653038.log`
- sv39-walker rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/sv39-walker.rep1.1798756924771.log`
- scheduler-lanes rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/scheduler-lanes.rep1.1798756944882.log`
- machine-correctness rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/machine-correctness.rep1.1798756961445.log`
- engine-state rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/engine-state.rep1.1798756980984.log`
- recipe-protocol rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/recipe-protocol.rep1.1798756981244.log`
- recipe-preview rep 1: `/tmp/opencode/release-check-2026-12-31T22-08-43-596Z/recipe-preview.rep1.1798757076798.log`

## Verdict

RELEASE-CHECK PASS 2169e6ef86e1f99c3ec55781827f3ee081aafe63bb3ec6f7e919bbafce204863 (21/21 rows green)
