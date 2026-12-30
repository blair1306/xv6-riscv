# xv6 Internals Lab

- Follow `SPEC.md`. Keep lab changes under `lab/`; leave `kernel/`, `user/`, `mkfs/`, and the root `Makefile` unchanged. Run real guest binaries; never simulate shell output or patch instructions for breakpoints.
- `python3 lab/build.py` builds a disposable copy of tracked working-tree files. Full build: RISC-V GNU tools, `pyelftools`, `emcc`, and `qemu-system-riscv64` 7.2+.
- Edit `lab/worker/worker.js`. The build overwrites `lab/public/worker/worker.js` and generates `lab/public/assets/` and `lab/build/`.
- Check `nativeBoot.passed` is `true` in `lab/public/assets/manifest.json`. A skipped or failed QEMU gate can still exit successfully.
- In a disposable guest tree, use `make CPUS=1 qemu` (default: 3 harts). Run `./test-xv6.py lazy_alloc` for one test or `./test-xv6.py -q usertests` for the quick suite.
