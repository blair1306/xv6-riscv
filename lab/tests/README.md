# Browser worker boot gate (SPEC §2 / milestone 0.1)

This is a real-browser smoke test of the shipped dedicated worker and generated
assets. It serves `lab/public/` from a loopback static origin, launches installed
Google Chrome (or `$CHROME_BIN`), and executes the WASM xv6 guest. It performs
two independent worker reset/boot/`echo hello`/`ls` sequences against the same
assets. Each worker reply and the whole browser journey has a 60-second default
timeout (`BOOT_GATE_TIMEOUT_MS` overrides it). Assertions require banner,
`init: starting sh`, prompt, a distinct `hello` line followed by a fresh prompt,
and `init` plus `sh` entries in the guest `ls` output.

Run:

```sh
cd lab/tests
npm ci
npm run test:boot
```

`playwright-core` is pinned; Chromium itself is intentionally externally
provided to avoid downloading or bundling a browser. Set `CHROME_BIN` when it
is not `/usr/bin/google-chrome`.

## Inline disassembly interpretation

Run `npm run test:disasm-inline` after building the public assets. The real
Chrome test boots the guest to its shell on desktop and mobile, navigates a
disassembly row with the keyboard, checks inline interpretation and retained
C-line selection, and verifies that selection/follow actions do not send
worker RPCs. It also checks the service-worker cache and offline reload of the
new explanation module on desktop.

The latest successful run's complete console output, including browser
version, both build IDs and timings, and captured UART boot/echo/ls
transcripts, is retained in [`browser-boot-gate.log`](browser-boot-gate.log).
Refresh that evidence after installing dependencies with:

```sh
npm run test:boot 2>&1 | tee browser-boot-gate.log
```

## Engine decision / evidence boundary

The selected feasibility candidate is the repository's existing browser
worker/WASM engine. It avoids introducing an unverified QEMU-to-WASM fork or
custom interpreter and can be evaluated against the reference guest images.
This is only a boot-gate decision, not a claim that the engine satisfies the
full SPEC machine contract. The automated test proves basic shell boot,
UART input/output, filesystem-backed `ls`, and reset reproduction in one
installed Chrome build. It does **not** prove observability, side-effect-free
inspection, deterministic virtual time/replay, cross-browser behavior, static
deployment without isolation, memory/latency targets, or ISA/device completeness.
No competing emulator candidate was run, so no unsupported-instruction or
first-divergence comparison is claimed.

The recorded reference build uses source revision
`69acbb35c669a2a9387d935c4c9a260fb019a8a0`, RISC-V GCC 14.2.0, GNU ld/binutils
2.44, Emscripten 3.1.69, Python 3.13.5, Make 4.4.1, and QEMU 10.0.13. Build
flags and artifact digests are in `../public/assets/manifest.json`; the native
two-run UART transcript is in `../public/assets/logs/native-boot.log`. The
browser smoke evidence was produced with Google Chrome 159.0.8154.112 and the
same build ID from the manifest. On that host each reset-to-ls sequence took
about 20.4 seconds. This single-machine timing is not a p95 performance claim.

## Guided lazy-allocation investigation C

Run the end-to-end guided UI check with `npm run test:lazy-alloc-guided`.
It verifies that a deliberately failed native-fixture gate blocks execution,
then exercises C1–C4 in the real browser workbench: fixture-bound lazy store
fault and invalid PTE, same-process retry and retired store, guest test success,
and the bundled `MAXVAplus` invalid-access termination test. The browser,
manifest build ID, and observed outcomes are retained in
[`lazy-alloc-guided-evidence.json`](lazy-alloc-guided-evidence.json). This is
focused smoke evidence for the current build, not a general replay or
cross-browser guarantee.

## Guided process investigation D

Run the end-to-end guided UI check with `npm run test:processes-guided`.
It serves `lab/public/`, selects investigation D in the real browser workbench,
verifies that opening/selecting the lesson does not mark D1 done, then runs the
bounded `echo hello | wc` action and asserts the retained predicate evidence:
real guest output (`1 1 6` and shell prompt), required pipe/fork/exec/read/write/
wait/exit syscalls, distinct echo/wc PIDs, observed pipe state changes,
at least one adjacent same-PID ordered `sleep_prepare`/`sleep`/`sched`/`swtch`
blocking chain after the pipe syscall, with increasing real ticks and real PCs,
real saved kernel-context and user-trapframe fields (including trapframe
epc/sp/a0/a7 and context ra/sp), and an
action-scoped syscall order that starts with the command's `pipe` syscall, so
boot/init and shell-input setup events before the pipeline are excluded (no
single hardcoded legal order is required after that point). Every recorded
syscall seq must exceed the event cursor captured immediately before input. The
browser, manifest build ID, and observed outcomes are retained in
[`processes-guided-evidence.json`](processes-guided-evidence.json). This is a
single-build, single-browser smoke run; it does not prove every legal scheduler
interleaving, cross-browser behavior, or full replay determinism beyond the
recorded evidence.

## Guided durability investigation E

Run `npm run test:filesystem-guided` from `lab/tests`. The real Chrome test serves
`lab/public/`, selects E without marking either step done, then runs the guest
`echo hello > note` and verifies before/after disk branches for each observed
nonempty redo-log transaction (capture is bounded to four; the shell command is
not assumed to be one transaction). E1 evidence retains the pre-input event
cursor, target-ELF/DWARF-validated `write_head`/post-`bwrite` stops, completed
`disk_done` write order for log data, nonempty header commits, installed home
blocks, and header clears, plus memory/disk headers and distinct cached/logged/
durable bytes and SHA-256 values. E2 boots each branch with digest verification,
checks real recovery output and recovered block bytes, then captures real
`cat note` output and prompt. The browser, manifest build ID, observed
transaction count, and evidence are retained in
[`filesystem-guided-evidence.json`](filesystem-guided-evidence.json); the full
console transcript is in [`filesystem-guided-browser.log`](filesystem-guided-browser.log).
This is a single-build, single-browser smoke run with bounded transaction
capture, not proof of every scheduler interleaving, storage fault, or browser.

## Isolated Docker runner build + smoke (host command)

Run this on the Docker host from the directory containing `compose.yaml` and
`compose.runner.yaml` (not inside the OpenCode container). It keeps the main
checkout read-only, builds from a disposable `/tmp/opencode` clone, and leaves
main unchanged. Requires the runner image to include native `build-essential`
(for `mkfs`) and `CHROME_BIN=/usr/bin/chromium`. No Docker socket, privileged
mode, or Bubblewrap needed.

```sh
set -o pipefail
docker compose -f compose.yaml -f compose.runner.yaml --profile xv6 \
  run --rm -T xv6-runner bash -seu <<'RUNNER' 2>&1 | tee "xv6-replay-$(date +%Y%m%d-%H%M%S).log"
set -o pipefail
main=/input/xv6-riscv

test -d "$main"
findmnt -n -o OPTIONS -T "$main" | grep -Eq '(^|,)ro(,|$)' ||
  { echo "STOP: $main is not mounted read-only"; exit 1; }

mkdir -p /tmp/opencode
scratch=$(mktemp -d /tmp/opencode/xv6-replay.XXXXXXXX)
git -c safe.directory="$main" clone --no-local --no-checkout "$main" "$scratch/src"
cd "$scratch/src"
git checkout --detach HEAD

for f in lab/build.py lab/engine/engine.c lab/public/app.js \
         lab/public/lessons.js lab/worker/worker.js \
         lab/tests/replay-full-state.mjs; do
  install -m 644 "$main/$f" "$f"
done
cp -aL "$main/lab/tests/node_modules" lab/tests/

build=$(realpath lab/build.py)
test "$build" = "$scratch/src/lab/build.py"
python3 "$build"

python3 - <<'PY'
import json
from pathlib import Path
m = json.loads(Path("lab/public/assets/manifest.json").read_text())
assert m["engineApiVersion"] == 2
assert m["nativeBoot"]["passed"] is True and m["nativeBoot"]["runs"] == 2
assert m["nativeFixture"]["passed"] is True
assert m["nativeFixture"]["buildId"] == m["buildId"]
print("Native gates PASS:", m["buildId"])
PY

cmp lab/worker/worker.js lab/public/worker/worker.js
sha256sum lab/public/worker/worker.js lab/public/assets/{manifest.json,engine.js,engine.wasm}

export CHROME_BIN=/usr/bin/chromium
node lab/tests/boot-gate.mjs
node lab/tests/replay-full-state.mjs "$PWD/lab/public"
RUNNER
```

The host log is the durable evidence (includes `PASS` lines and build/worker
hashes). The runner filesystem is temporary; rerun only when you need a fresh
verification.

## Sv39 translation-walk visualization

Run `node lab/tests/sv39-walker.mjs <repo>/lab/public` to test the Memory tab
against a real xv6 guest in Chrome. The runner compares the rendered three-level
walk with independent physical PTE reads, checks the PTE-derived PA against the
walk result, and verifies an invalid-PTE dead-end. It checks semantic zoom from
the whole walk to one level and selected PTE (including keyboard and local-only
navigation), schematic rather than fabricated neighbor rows, reserved PTE
fields, early-leaf PA construction, and fault termination without a PA. It also
exercises expansion to all 512 entries, captures light/dark screenshots for
mapped, unmapped, and expanded-table views, and checks that the page fits one
viewport while the inspector scrolls internally. Fresh redesign screenshots can
be exported safely outside the repo:

```sh
SV39_SCREENSHOTS_DIR=/tmp/opencode/sv39-review-$(date +%s) \
  node lab/tests/sv39-walker.mjs /path/to/repo/lab/public
```

The fresh export includes 1280px desktop whole-walk and selected-PTE detail
views, an additional real 1280×720 viewport capture, and 390px stacked mobile
whole-walk and selected-PTE views; the runner writes nothing to
`lab/tests/shots/`.

## Observer effects

Run `node lab/tests/observer-effects.mjs <repo>/lab/public` against a private build.
It repeats the same real `echo hello | wc` shell recipe twice with inspectors
closed, then with lightweight and heavy read polling. Heavy polling includes
physical RAM windows, a kernel Sv39 walk, and device queues. The runner compares
position, output, sampled state, retained event stream, and device state; it
prints the build-bound JSON summary only after all comparisons pass.

## Scheduler lanes

Run `node lab/tests/scheduler-lanes.mjs <repo>/lab/public` against the real
workbench. The chart presents passive sample-stop observations plus D-lesson
bounded-capture samples as per-PID state lanes, with hart-0 ownership markers
and click-to-seek segments. Its panel states that only observed boundaries are
shown and missing intervals are not reconstructed; lane continuity is not
inferred between samples.

## Resilience smoke coverage (SPEC §7)

Run `node lab/tests/resilience.mjs <repo>/lab/public` to exercise missing kernel/WASM assets, stale metadata,
denied browser storage, and worker failure/recovery in fresh browser pages.
Each test serves a private temporary copy of `lab/public`; tampering never
changes the checked-in public bundle. Asset/metadata failures are observed up
to 60 seconds with a 500 ms poll, and the summary includes visible surface text,
console/page errors, observation duration, and an end-of-observation screenshot.
The worker case serves an invalid worker module, then swaps in the clean module
and clicks the real “Restart from clean image” action; it checks the recovered
build label and paused guest state. Denied-storage verifies graceful in-memory degradation with a visible notice. Unresponsive guest is
NOT-COVERED: no safe deterministic guest hang trigger is exposed. Canceled
seeks are covered by `seek-rollback.mjs`; this runner intentionally omits them.

## Browser experience smoke coverage (SPEC §7)

Run `node browser-experience.mjs` for keyboard desktop, touch layout, themes,
zoom-layout stress, reduced motion, and offline reload checks in real Chromium.
The keyboard-only scenario records focus traversal and asserts the real xv6
shell prompt, queued `echo hello`, and executed echo without pointer/focus fallbacks.
Touch/theme/zoom/motion and
offline scenarios retain computed styles, layout, cache evidence, and screenshots.
Headless Playwright cannot set browser-chrome zoom; CSS 200% zoom plus 2× device
scale is reported as layout emulation, and an attempted Ctrl+Plus probe is only called
actual browser zoom if devicePixelRatio changes. True 200% zoom remains
NOT-COVERED without a headed browser environment. Non-keyboard UI/guest boot
findings remain explicitly reported as SPEC-GAP outcomes.
Offline coverage waits for the versioned service-worker cache, then reloads and
boots with the network disabled before confirming online reload recovery.
For the complementary manual checklist, see [`manual-walkthrough.md`](manual-walkthrough.md).

## Guided byte-journey investigation B

Run `node lab/tests/byte-journey.mjs <repo>/lab/public` in real Chromium. The
runner drives every B1–B5 guided action and checks the retained predicate JSON:
child-vs-shell identity, write-stub arguments and `hello` bytes, trap state and
saved `epc + 4`, the observed kernel write path and post-`sret` count, seek/replay
identity, and the distinct newline write. After B4 it opens Traps & calls and
checks the four aligned byte-stage columns against live memory, UART event, and
raw output evidence. Kernel-copy bytes are sampled at `uartwrite` entry; any
unavailable stage is reported rather than fabricated. Run twice for the required
repeatability check; this is bounded evidence for the current build/browser.

## Machine correctness smoke coverage (SPEC §7)

Requires gdb-multiarch (or set GDB_MULTIARCH) and qemu-system-riscv64.
Run `node lab/tests/machine-correctness.mjs` after `python3 lab/build.py`.
The bounded runner compares single-hart QEMU/GDB and browser-worker stops at
kernel entry, `main`, a compressed instruction, an atomic swap, and a timer
trap entry, including selected registers and memory windows. It also records
explicit NOT-COVERED items: PTE faults reference the native lazy_alloc fixture;
trap return, timer wakeup, PLIC claim/completion, and disk DMA are not duplicated
by this smoke runner. This is a practical comparison subset, not full SPEC §7
coverage.

## Guided investigation A: reset to first prompt

Run `node lab/tests/investigation-a.mjs <repo>/lab/public` in real Chromium.
The runner checks each A1–A6 predicate's retained JSON, including M-mode/Bare
at `_entry` and `start`, mret to S-mode `main`, the before/after `satp` values,
`userinit`/first `swtch`/`forkret`, `kexec("/init")` and the `prepare_return` /
trampoline `userret` / `sret` path, named init syscalls and init/sh process
observations, and the raw UART/output prompt bytes `24 20`. This is bounded
single-build browser evidence; run twice for the requested repeatability check.

### Milestone 1.0 release check (SPEC §7 evidence driver)
- Run: `node lab/tests/release-check.mjs <repo>/lab/public [--guided-reps 3] [--quick] [--out report.md]` (sequential; one browser/QEMU run at a time).
- Default guided reps = 3 (lazy-alloc/processes/filesystem/byte-journey/investigation-a); replay/quality runners run once (replay 3× evidence is already durably recorded in logs).
- `--quick` runs 1 guided rep and skips `replay-full-state`, `browser-experience`, `lazy-alloc-guided`, `machine-correctness` (marked `SKIPPED-QUICK`). `machine-correctness` is `NOT-COVERED` when `gdb-multiarch` is missing; `investigation-a` is `SKIPPED-NOT-YET-LANDED` if absent.
- PASS rule: exit 0 AND a runner-specific PASS marker in output; reported buildIds must all match manifest buildId (mismatch/no-missing-evidence-as-pass => FAIL). Per-run logs go to `/tmp/opencode/release-check-<ts>/`; the markdown table includes log paths and wall times.
- The script restores tracked `lab/tests/` evidence files on exit (`git checkout -- lab/tests/`) and never commits/pushes.

## UI layout audit (deterministic geometry + vision self-review)

Run `node lab/tests/ui-layout-checks.mjs` after a build. It captures 24 canonical
states (entry, shell, disassembly, every inspector tab, lesson B, mobile; light
and dark) into untracked `lab/tests/shots/`, asserts geometry invariants
(no horizontal overflow, desktop single-viewport, code-column text-range
non-intersection, welcome-overlay dismissal after transport actions, non-overlap
and full-height desktop workspaces, terminal containment in the source column,
inspector body ≥30% of its column, contained pane scrolling, mobile selected-pane
and pressed state, transport visibility, Tab focus ring), and exits nonzero with a
findings JSON when any check fails. The capturing worker then visually inspects
every screenshot (overlap, clipping, misalignment, floating overlays, unreadable
text, dead affordances) and reports findings; geometry and vision layers are
complementary. Run at every UI integration; findings feed the bug queue.

## Course Companion (focused real-guest check)

From `lab/tests`, build the current bundle and run the Course Companion check:

```sh
cd ../..
python3 lab/build.py
cd lab/tests
npm ci
npm run test:course-companion
```

The test launches the built browser worker and real xv6 guest, checks the
Fall 2020 official chapter/assignment links, and executes each of the four
Course Companion live predicates (Investigation B1, B2, B3a, B3b). It verifies
that chapter/question/view selection sends no worker RPCs; holds a real worker
request to exercise navigation while an action is in flight; checks the exact
guest stop, terminal output, and Explorer inspector survive view switches;
checks source-link behavior, desktop scroll reachability, compact mobile
navigation, dark mode, explicit reset, and the worker-error recovery path. It
writes no screenshots or generated evidence files. B4/B5 are intentionally not
shown as live Course Companion steps and are not covered by this test.

## All Course Companion chapters

Run `node course-chapters.mjs` from `lab/tests` for all eight advertised chapter
routes against a real guest. The run checks chapter shell/progress/accessibility
and the route-specific live observations, including Chapters 1, 5, and 6.
Screenshots are disabled by default. For a separate visual review, choose a
new, empty output directory under `/tmp/opencode`:

```sh
COURSE_REVIEW_DIR=/tmp/opencode/course-review-$(date +%s) node course-chapters.mjs
```

The runner refuses an existing directory and paths outside `/tmp/opencode`;
it never writes to `lab/tests/shots/`.
