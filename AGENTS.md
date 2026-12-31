# xv6 Internals Lab

- Follow `SPEC.md`. Keep lab changes under `lab/`; the root `Makefile`,
  `kernel/kernel.ld`, and `mkfs/mkfs.c` were modified to support out-of-tree
  builds (`O=`). Leave `kernel/*.c`, `kernel/*.S`, `user/`, and the rest of
  `mkfs/` unchanged. Run real guest binaries; never simulate shell output or
  patch instructions for breakpoints.
- `python3 lab/build.py` builds out-of-tree using `make O=<disposable-dir>`;
  the source tree stays clean. Full build: RISC-V GNU tools, `pyelftools`,
  `emcc`, and `qemu-system-riscv64` 7.2+. No Docker runner needed.
- Edit `lab/worker/worker.js`. The build overwrites `lab/public/worker/worker.js`
  and generates `lab/public/assets/` and `lab/build/`.
- Check `nativeBoot.passed` is `true` in `lab/public/assets/manifest.json`.
  A skipped or failed QEMU gate can still exit successfully.
- For out-of-tree guest builds: `make O=/tmp/... CPUS=1 qemu` (default: 3 harts).
  Run `./test-xv6.py lazy_alloc` for one test or `./test-xv6.py -q usertests`
  for the quick suite.
