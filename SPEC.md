# xv6 Internals Lab

**Status:** Proposed specification · **Target:** browser-based, single-hart xv6 workbench

**Source baseline:** [blair1306/xv6-riscv at `fa2ddcb7`](https://github.com/blair1306/xv6-riscv/tree/fa2ddcb7ca87a77af579380a6eafd5aff163b44f)

## 1. What a learner should be able to do

Boot xv6, type `echo hello`, and stop at the system call that prints `hello`.
Identify the calling process, find the five bytes in user memory, translate
their address through the process's page table, and follow the bytes through
the kernel to the serial port. Step backward across the trap and explain which
state the processor saved and which state xv6 saved.

This is the reference experience for v1.0. It should work from a static site
without an account, local toolchain, browser extension, or remote execution
service. A second audience, instructors, should be able to share a precise
stop and ask students to predict the next change.

### Boundaries

- Execute the fork's actual kernel and user binaries. Keep `kernel/`, `user/`,
  `mkfs/`, and the root `Makefile` unchanged. Put future lab sources, build
  wrappers, tests, and generated outputs under `lab/`. Build in a disposable
  copy of the pinned tree. Do not patch guest instructions for breakpoints.
- Start with one hardware thread (hart), the bundled filesystem, and a
  read-only debugger. The shell can write to its own disposable virtual disk.
- Defer arbitrary image uploads, browser compilation, networking, accounts,
  multicore execution, and cycle-accurate hardware modeling. No simulated
  shell responses or scripted substitute for a live run.
- Label observations, interpretations, and illustrative diagrams distinctly.
  A missing event means “unavailable” unless the trace proves its absence.

## 2. First decision: can the browser boot this kernel?

Before building the full interface, run the same boot experiment against
native QEMU and candidate browser engines. Evaluate an existing RV64 emulator
with WebAssembly support first, then a QEMU-to-WASM build if necessary.
Consider a custom interpreter only after documenting which requirements the
existing options fail and estimating the verification work.

Use the repository's [Makefile](Makefile) with `CPUS=1` for the reference run
(the default is three). Pin a working cross-toolchain and QEMU version; the
Makefile requires QEMU 7.2 or newer. Preserve the compiled `kernel/kernel`,
fresh `fs.img`, and user ELFs for both engines. Use a fresh disk copy for
each native run. Record tool versions, flags, artifact hashes, and boot logs.

| Requirement | Evidence required from a candidate |
|---|---|
| Guest compatibility | The same images boot to a responsive shell, perform disk I/O, and resume after idle. |
| Observability | Pause before a chosen PC, inspect registers and RAM without guest effects, and identify a user trap and return. |
| Replay | Control virtual time and input delivery; restore a suspended machine including devices or reproduce it from reset. |
| Browser fit | Run in a worker on a static origin without mandatory cross-origin isolation; measure download, memory, boot time, and pause latency. |
| Maintenance | Document license and redistribution obligations, upstream activity, patches, unsupported instructions, and device limitations. |

**Boot gate:** From a cold start, see `xv6 kernel is booting`, `init: starting sh`,
and `$ `. Send `echo hello` via UART, observe a separate `hello` output line
and a new prompt, then run `ls` and find `init` and `sh`. Repeat after reset.
Record the first divergent PC, mode, trap, or device transaction on failure.
If no candidate passes, pause frontend development and revisit engine scope.

### Machine contract

Match the `virt` machine used by this fork, with `-bios none`. The initial
debug stop is the kernel's `_entry` in machine mode on hart 0. If the engine
starts directly there, document the skipped QEMU reset ROM and initial register
values. Do not present skipped firmware as executed code.

| Component | Required behavior |
|---|---|
| CPU | Little-endian RV64, `-march=rv64gc` binaries, 16/32-bit instruction boundaries, atomics including reservation state, fences, M/S/U privilege, CSR access checks, trap delegation, `mret`, `sret`, and `wfi`. Document any ISA subset; never silently skip unsupported instructions. |
| Memory | 128 MiB at `[0x80000000, 0x88000000)`. Load ELF segments with zero-filled tails. Support PMP setup, bare addressing, Sv39, `sfence.vma`, and hardware accessed/dirty updates expected by [start.c](kernel/start.c). |
| Time | Provide `time`, `mcounteren`, `menvcfg.STCE`, and supervisor `stimecmp` (Sstc). Deliver timer interrupts and wake idle harts even when no instruction retires. A legacy timer-only model is insufficient. |
| Console | UART at `0x10000000`, IRQ 10. Model receive, transmit readiness, and interrupts used by [uart.c](kernel/uart.c). Preserve raw output bytes separately from terminal formatting. |
| Interrupts | PLIC at `0x0c000000`: priority, pending, enable, threshold, claim, and completion for the supervisor context. Follow [memlayout.h](kernel/memlayout.h) for device addresses. |
| Disk | Modern virtio MMIO block device at `0x10001000`, IRQ 1. Match [virtio_disk.c](kernel/virtio_disk.c)'s identity checks, feature negotiation, queue 0, descriptor chains, DMA, used ring, status, and interrupt acknowledgement. Distinguish 512-byte sectors from 1,024-byte xv6 blocks. |

## 3. Architecture and data ownership

| Layer | Responsibility |
|---|---|
| Build pipeline | Produce immutable images, matching source text, symbols, PC-to-line ranges, target ABI layouts, and a versioned manifest. |
| WASM engine | Own CPU, RAM, virtual clock, devices, and disk overlay. Provide bounded execution, side-effect-free inspection, and state capture. |
| Dedicated worker | Serialize commands, schedule inputs, manage checkpoints, decode xv6 structures, and emit consistent snapshots and event batches. |
| TypeScript/React UI | Render the selected snapshot, collect explicit user commands, and keep navigation, notes, and preferences separate from guest state. |

Use a single worker per active machine. Transfer bounded memory slices and
changes rather than copying all RAM on each step. Execution must yield between
batches so Pause and Reset can interrupt a busy loop. A hung worker can be
terminated and restarted from a clean image with a visible loss-of-state warning.

### Build identity and source fidelity

- Identify each build by source revision, compiler and linker versions, flags,
  kernel and disk digests, user executable digests, metadata schema, and engine
  version. Reject mixed artifacts before boot.
- Extract line ranges and type layouts from target DWARF and ELF symbols,
  including assembly and generated `user/usys.S`. Verify offsets against the
  target ABI. Never use host pointer sizes or hand-maintained line numbers.
- Resolve PCs using privilege, the active address space, executable identity,
  and load address. Account for the high trampoline alias and replacement of
  the program image by `kexec`. If an image cannot be identified, show raw
  instructions and addresses. Optimized or ambiguous lines may map to multiple
  ranges; expose those ranges when binding a breakpoint.

### Debugger protocol

Every request carries a request ID and session generation. Every reply includes
both, a build ID, and a position in the execution history. Reset invalidates
outstanding replies. Reject reads for an expired snapshot instead of mixing
the current CPU with historical memory. Represent 64-bit values losslessly
using `bigint` internally and hexadecimal strings in portable records.

| Command | Observable result |
|---|---|
| Boot / Reset | Paused at entry or, by explicit choice, run to shell. Reset restores the pristine disk and clears history after confirmation. |
| Run / Pause | Return the exact stop position and reason: user, breakpoint, trap filter, budget, idle, panic, or engine failure. |
| Step | Advance through one instruction attempt or intervening interrupt entry. Show whether an instruction retired, trapped, or never started. |
| Next source line / event | Run to the next distinct mapped range or matching event with a configurable execution budget. Remain interruptible. |
| Break / watch | Stop before a matched instruction or after a matched write. Report address space, width, old/new bytes, and CPU or DMA origin when available. |
| Inspect | Read registers, RAM, decoded structures, or a device snapshot. Never consume UART data, claim an interrupt, or change page-table bits. |
| Send input | Queue exact bytes for a recorded virtual boundary. Typing while paused must not resume execution. |
| Seek / reverse | Restore the requested boundary or explain why it is outside retained history. Preserve the previous state if restoration fails. |

At each stop expose the hart, privilege, PC, registers, relevant CSRs, virtual
time, retired count, process identity if known, and event cursor. Events carry
an ordered sequence number, kind, before/after positions, and evidence such as
an instruction word, CSR change, memory range, or device completion. An `ecall`
that traps must remain selectable even though it does not retire.

## 4. Workbench

Default to light mode and persist an explicit dark-mode preference. Keep
Run, Pause, Step, Back, Reset, stop reason, and live/history status visible.
Show the shell and a **Follow a system call** action on first use. Offer
**Boot from entry** alongside **Run to shell**. Opening a lesson or switching
panes never advances the guest.

On desktop, place source and disassembly beside CPU state, with a resizable
inspector below and a shared timeline. On narrow screens show one pane at a
time with a fixed transport and direct access to the terminal and lesson.
Preserve scroll, selection, and breakpoints across pane changes. Keyboard
shortcuts must yield to terminal and text input. Provide visible focus,
text equivalents for diagrams, reduced motion, and 44 px touch controls.

### Inspectors and acceptance examples

1. **CPU and source.** Show ABI and numeric register names, old/new values,
   instruction bytes, length, operands, branch target, and next PC. Decode
   `satp`, `sstatus`, `stvec`, `sepc`, `scause`, and `stval`. Distinguish a
   saved trapframe from live registers. Selecting a source line highlights
   corresponding instructions without changing the execution cursor.
2. **Physical memory and Sv39.** Select the active translation root or a
   process's saved root, virtual address, access type, and effective privilege.
   Split VPNs at bits 38:30, 29:21, 20:12 and the 12-bit offset. At each
   level show the PTE address, raw value, flags, PPN, and next table or leaf.
   Explain invalid encodings, noncanonical addresses, permission faults,
   superpage alignment, and A/D behavior. Distinguish xv6's `MAXVA` policy
   from architectural validity. Label this read-only walk separately from
   an observed hardware translation. Link the resulting bytes to physical RAM.
3. **Processes.** Display `proc[]` slots, PID, name, parent, state, channel,
   kernel stack, trapframe, saved context, and current CPU ownership. Track
   slot reuse by allocation generation. Show scheduler and process contexts
   separately across `swtch`; highlight `ra`, `sp`, and saved `s` registers.
   Mark transient states during kernel updates. Never infer a wakeup cause
   solely from two snapshots.
4. **Traps and calls.** Separate exceptions from interrupts and kernel from
   user entry. Decode the call number using [syscall.h](kernel/syscall.h).
   Associate arguments, execution, blocking, and return with the same process
   across context switches. Handle successful `exec` and `exit` without
   inventing a return to the old user PC.
5. **Files and devices.** Follow a descriptor through `ofile`, `struct file`,
   inode or device, and relevant buffers. Decode disk regions from the
   superblock; validate all block references. Display cached, logged, and
   durable bytes separately. Show virtio requests, completion interrupts,
   and UART traffic in time order. A console write must not imply a file
   data block was written.

## 5. Guided investigations

Each stop provides a question, a source link, a bounded action, a predicate
over recorded evidence, and an explanation of the result. Allow manual
exploration and return to the last verified stop. On divergence, show the
unmet predicate and offer an explicit restart. Never mark a step complete
just because its panel was opened.

### A. From reset to the first prompt

Follow `_entry` → `start` → `mret` → `main`. Compare `satp` before and
after `kvminithart`. Find `userinit`, the scheduler's first `swtch`, and
`forkret`. This revision initializes the filesystem and calls `kexec("/init", …)`
inside [forkret](kernel/proc.c). Follow `prepare_return`, `userret`, and
`sret` to user mode. Observe [init](user/init.c) opening the console,
forking, and starting `sh`. Verify the prompt from UART output.

### B. Where did `hello` go?

1. Submit `echo hello`. Identify the child that successfully executes `echo`;
   exclude shell input echo and the prompt from the match.
2. Stop before the `write` stub's `ecall`. Check `a7 = SYS_write` (16 in
   this build), `a0 = 1`, `a2 = 5`. Walk `a1` and read the five bytes.
3. Step into the trap. Verify `scause = 8`, `sepc` points to `ecall`, and
   privilege changes to S. Follow `uservec` as it saves registers and
   switches page tables. Locate the saved `epc` increment by four in
   [usertrap](kernel/trap.c).
4. Follow `syscall`, `sys_write`, `filewrite`, `consolewrite`, and `uartwrite`.
   Compare the copied bytes with transmitted bytes. Allow intervening device
   interrupts and scheduling. Check the returned byte count after `sret`.
5. Find the separate newline write in [echo.c](user/echo.c). Reverse to the
   first `ecall`, replay, and verify identical bytes and return state.

### C. Why can a missing page be legal?

Run `usertests lazy_alloc` and stop at the first access to the region reserved
by `sbrklazy` in [usertests.c](user/usertests.c). Verify the fixture against
native QEMU before enabling the lesson.
Capture a load/store page fault (13/15), the fault address, prior PTE, and
`vmfault` result. Compare the installed mapping and retried instruction with
an invalid access that terminates the process. Do not allocate a page merely
by viewing it.

### D. Who runs while the shell waits?

Run `echo hello | wc`. Track pipe endpoints, children, `kfork`, `kexec`,
`kwait`, `kexit`, and reaping. Follow an observed blocking path through
`sleep_prepare`, `sleep`, `sched`, and `swtch` when present. Compare the
saved kernel context with the user trapframe. Accept different legal process
orders and identify the actual observed order.

### E. When is a file durable?

Run `echo hello > note`, then `cat note`. Follow a regular-file write through
the buffer cache and [redo log](kernel/log.c). Identify the completed
nonempty log-header write, installation to home blocks, and header clearing.
Demonstrate recovery on disposable disk branches by cutting power immediately
before and after the commit write. Reboot with only completed disk writes
preserved. Compare recovered blocks with the transaction's expected states;
do not assume the entire shell command is a single transaction.

## 6. Deterministic time, history, and sharing

- Use a versioned virtual clock policy independent of browser frame rate.
  Order simultaneous device events by a documented stable rule. When idle,
  advance to the next eligible virtual event or wait for input. Log input
  bytes and delivery boundaries, including idle wakeups.
- Capture a reset baseline and periodic checkpoints. Include registers,
  CSRs, pending interrupts, reservations, translation state or an equivalent
  safe restoration strategy, RAM, device queues, clock, terminal state,
  disk changes, and input cursor. Track dirty pages including DMA writes.
- Bound memory by retaining a configurable checkpoint ring and compact
  event history. Show retained range, gaps, and replay cost. Reconstruct
  an earlier stop from its nearest preceding checkpoint and recorded inputs.
  Suppress duplicate terminal output and ignore ordinary breakpoints during
  restoration. A canceled seek returns to the last consistent stop.
- Browsing history is read-only. Continuing with different input requires
  explicit confirmation to branch and abandon or save the old future.
  Compare CPU, RAM, disk, devices, and output at replay boundaries. On
  divergence stop and report the first mismatching component.
- Share a versioned recipe containing build identity, machine configuration,
  explicit input events, and target position. Preview included text before
  export or playback. Exclude notes, local storage, and unrelated terminal
  history. Reject incompatible versions, oversized inputs, and invalid
  positions. Imported recipes never execute automatically.

## 7. Quality and release criteria

| Check | Acceptance |
|---|---|
| Native reference | Compare fresh QEMU and browser runs of boot, `echo hello`, `ls`, a pipe, redirection, and file readback. Match normalized output, bytes, and semantic stops. Do not require identical timing or instruction counts across engines. |
| Machine correctness | Exercise compressed instructions, atomics, trap entry/return, timer wakeup, PTE faults, interrupt claim/completion, and disk DMA. Compare selected registers and memory at matched stops with QEMU/GDB. |
| Replay | Repeat each guided run three times on the same build. Reverse across an interrupt, a context switch, and a completed disk write; verify full state equivalence on replay. |
| Observer effects | Run the same recipe with inspectors closed and with repeated reads. Device queues, guest state, output, and stop positions must agree. |
| Resilience | Test missing assets, stale metadata, denied storage, an unresponsive guest, worker termination, and canceled seeks. Display the failing component and a safe recovery action. |
| Browser experience | Test keyboard-only desktop at 1440×900 and touch at 390×844, light and dark themes, zoom, reduced motion, and offline reload. Include a manual walkthrough; automated checks are practical smoke tests. |

Initial engineering targets, to validate during engine selection: on a
documented reference laptop, cached boot to prompt within 10 seconds, p95
Pause response within 100 ms, and peak single-hart memory below 512 MiB
including history. Report engine speed, tracing overhead, and checkpoint
cost separately. Publish measured values and any revised targets before v1.0.

Deploy static assets under the repository's Pages base path. Cache a complete
versioned bundle for offline use after first load; keep a running session on
its original bundle. Render terminal and guest strings as inert text. Bound
all guest-derived reads, traversal depth, and output buffers. Preserve xv6
and dependency notices. Verify a clean build leaves upstream files unchanged.

## 8. Delivery sequence

| Milestone | Exit demonstration |
|---|---|
| 0.1 · Feasibility | Record engine decision and pass the boot gate with a minimal terminal. |
| 0.2 · Devices | Inspect UART, timer, PLIC, and disk activity; record and replay shell input from reset. |
| 0.3 · Debugger | Pause, step, break, and inspect registers across a trap and compressed instructions. |
| 0.4 · Source | Resolve kernel, trampoline, and user PCs through an `exec`; complete investigation A. |
| 0.5 · Memory | Walk user and kernel mappings and complete investigation C. |
| 0.6 · System calls | Complete the forward portion of investigation B with live bytes. |
| 0.7 · Processes | Complete investigation D with actual scheduling evidence. |
| 0.8 · Filesystem | Complete investigation E with two recovery runs. |
| 0.9 · Reverse execution | Seek across traps, scheduling, and DMA; verify replay and recipe sharing. |
| 1.0 · Learning workbench | Pass all five investigations, quality checks, and online/offline deployment checks. |

After v1.0, evaluate deterministic multi-hart scheduling, lock contention,
and per-hart timelines for v1.5. Reserve v2.0 for an experiment workspace
with isolated program variants and comparable runs. Both require separate
design review once the single-hart measurements are available.
