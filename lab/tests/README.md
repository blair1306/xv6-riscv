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
