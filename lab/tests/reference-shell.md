# Native reference shell comparison (SPEC §7)

Run `node lab/tests/reference-shell.mjs` from any working directory after the
existing lab build and Playwright dependency are available. `CHROME_BIN`,
`QEMU_BIN`, and `REFERENCE_TIMEOUT_MS` can override executable paths / timeout.
The test serves the current `lab/public` bundle on an ephemeral loopback port,
starts the shipped worker directly (no UI), and launches QEMU against a private
copy of `lab/build/artifacts/fs.img`. It never builds or changes shared outputs.

The test verifies manifest lengths and SHA-256 digests, the fresh disk digest,
native boot gate, and worker build ID. Both actual guests boot to a shell and
run `echo hello`, `ls`, `echo hello | wc`, `echo hello > note`, and `cat note`.
It checks the command-specific output (including wc's `1 1 6`, ls entries,
and file readback), prompt/idle stops, normalized output equality, and records
the raw transcript plus UTF-8 output bytes as hex. The output log/evidence from
the latest execution is in `reference-shell-evidence.json`. The temporary
native disk and runtime files under `/tmp/opencode/reference-shell-*` are
removed on exit.

This is a focused single-host native/browser shell reference, not machine-state
equivalence, timing equivalence, or a full machine-correctness test.
