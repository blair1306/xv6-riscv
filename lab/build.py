#!/usr/bin/env python3
"""Build the pinned xv6 tree in a disposable copy and publish lab assets.

The upstream xv6 sources (kernel/, user/, mkfs/, Makefile) are never
modified.  Artifacts, metadata, hashes and native boot observations are
written under lab/.

Usage:
    python3 lab/build.py [--no-engine] [--no-native] [--keep-temp]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

LAB = Path(__file__).resolve().parent
REPO = LAB.parent
sys.path.insert(0, str(LAB / "tools"))
import metadata  # noqa: E402

SCHEMA_VERSION = 1
ENGINE_API_VERSION = 2
SOURCE_BASELINE = "fa2ddcb7ca87a77af579380a6eafd5aff163b44f"


def run(cmd, cwd=None, check=True, env=None, capture=True):
    p = subprocess.run(cmd, cwd=cwd, check=False, env=env,
                       stdout=subprocess.PIPE if capture else None,
                       stderr=subprocess.STDOUT if capture else None,
                       text=True)
    if check and p.returncode != 0:
        sys.stderr.write("command failed: %s\n%s\n" % (" ".join(map(str, cmd)), p.stdout or ""))
        raise SystemExit(1)
    return p


def sha256_file(p: Path) -> str:
    return metadata.sha256_file(p)


def collect_source_files() -> list[Path]:
    """List tracked upstream source files (excluding lab/ and SPEC.md)."""
    out = run(["git", "ls-files", "-z"], cwd=REPO).stdout
    files = [f for f in out.split("\0") if f]
    return [REPO / rel for rel in files
            if not rel.startswith("lab/") and rel != "SPEC.md" and (REPO / rel).exists()]


def tool_version(cmd):
    try:
        p = run(cmd, check=False)
        return (p.stdout or "").splitlines()[0].strip()
    except Exception as e:
        return f"unavailable: {e}"


def extract_native_boot_log(build_dir: Path, kernel: Path, fs: Path, timeout=60):
    """Run the native QEMU boot gate against a fresh disk copy."""
    import select

    tmpdir = Path(tempfile.mkdtemp(prefix="xv6-native-", dir="/tmp/opencode"))
    disk = tmpdir / "fs.img"
    shutil.copy2(fs, disk)
    cmd = [
        "qemu-system-riscv64", "-machine", "virt", "-bios", "none",
        "-kernel", str(kernel), "-m", "128M", "-smp", "1", "-nographic",
        "-global", "virtio-mmio.force-legacy=false",
        "-drive", f"file={disk},if=none,format=raw,id=x0",
        "-device", "virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0",
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, bufsize=0)
    buf = bytearray()
    deadline = time.time() + timeout
    stage = 0
    input_sent = {1: False, 2: False}
    import fcntl
    fd = proc.stdout.fileno()
    fcntl.fcntl(fd, fcntl.F_SETFL, os.O_NONBLOCK)
    try:
        while time.time() < deadline:
            r, _, _ = select.select([fd], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(fd, 4096)
                except BlockingIOError:
                    chunk = b""
                if chunk:
                    buf.extend(chunk)
            text = buf.decode("utf-8", "replace")
            if stage == 0:
                if "xv6 kernel is booting" in text and "init: starting sh" in text and "$ " in text:
                    stage = 1
                    proc.stdin.write(b"echo hello\n")
                    proc.stdin.flush()
            elif stage == 1:
                # Require the command echo, a distinct guest output line, and
                # the prompt returned after echo completed.
                if re.search(r"\$ echo hello\r?\nhello\r?\n\$ ", text):
                    stage = 2
                    proc.stdin.write(b"ls\n")
                    proc.stdin.flush()
            elif stage == 2:
                # Restrict the listing check to output following the echoed
                # ls command and before its next prompt. This cannot pass on
                # boot diagnostics, the command echo, or unrelated output.
                listing = re.search(r"\$ ls\r?\n(.*?)\r?\n\$ ", text, re.DOTALL)
                if listing:
                    names = set(listing.group(1).split())
                    if {"init", "sh"} <= names:
                        stage = 3
                        break
            if proc.poll() is not None:
                break
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        shutil.rmtree(tmpdir, ignore_errors=True)
    log = buf.decode("utf-8", "replace")
    ok = stage == 3
    return ok, log, cmd, log


def extract_lazy_alloc_fixture(kernel: Path, fs: Path, usertest_elf: Path, objdump: str, timeout=180):
    """Run the actual lazy_alloc guest test on a fresh native QEMU disk."""
    import select
    import fcntl
    tmpdir = Path(tempfile.mkdtemp(prefix="xv6-lazy-native-", dir="/tmp/opencode"))
    disk = tmpdir / "fs.img"
    qemu_trace = tmpdir / "qemu-int.log"
    shutil.copy2(fs, disk)
    cmd = ["qemu-system-riscv64", "-machine", "virt", "-bios", "none",
           "-kernel", str(kernel), "-m", "128M", "-smp", "1", "-nographic",
           "-global", "virtio-mmio.force-legacy=false", "-d", "int",
           "-D", str(qemu_trace),
           "-drive", f"file={disk},if=none,format=raw,id=x0",
           "-device", "virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0"]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, bufsize=0)
    buf = bytearray()
    fd = proc.stdout.fileno()
    fcntl.fcntl(fd, fcntl.F_SETFL, os.O_NONBLOCK)
    deadline = time.time() + timeout
    sent = False
    try:
        while time.time() < deadline:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    chunk = os.read(fd, 4096)
                except BlockingIOError:
                    chunk = b""
                if chunk:
                    buf.extend(chunk)
            text = buf.decode("utf-8", "replace")
            if not sent and "init: starting sh" in text and "$ " in text:
                proc.stdin.write(b"usertests lazy_alloc\n")
                proc.stdin.flush()
                sent = True
            if sent and re.search(r"ALL TESTS PASSED", text):
                break
            if proc.poll() is not None:
                break
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except Exception:
            try: proc.kill()
            except Exception: pass
    trace = qemu_trace.read_text(errors="replace") if qemu_trace.exists() else ""
    store_faults = [line for line in trace.splitlines()
                    if "cause:000000000000000f" in line]
    log = (buf.decode("utf-8", "replace") +
           "\n=== QEMU store-page-fault trace (cause 15) ===\n" +
           "\n".join(store_faults) + "\n")
    first_fault = next((re.search(
        r"cause:000000000000000f, epc:0x([0-9a-f]+), tval:0x([0-9a-f]+)", line
    ) for line in store_faults if re.search(
        r"cause:000000000000000f, epc:0x([0-9a-f]+), tval:0x([0-9a-f]+)", line
    )), None)
    fault = ({"cause": 15, "sepc": "0x" + first_fault.group(1).lstrip("0"),
              "stval": "0x" + first_fault.group(2).lstrip("0")} if first_fault else None)
    disasm = run([objdump, "-d", str(usertest_elf)]).stdout
    lazy_fn = re.search(
        r"(?ms)^\s*[0-9a-f]+ <lazy_alloc>:\n(.*?)(?=^\s*[0-9a-f]+ <|\Z)",
        disasm,
    )
    fault_instruction = next((line.strip() for line in (lazy_fn.group(1).splitlines() if lazy_fn else [])
                              if fault and re.match(rf"^\s*{int(fault['sepc'], 16):x}:", line)), None)
    # This fixture intentionally pins the concrete lazy_alloc store operand
    # contract; browser-side register and memory checks use the same contract.
    is_fixture_store = bool(fault_instruction and re.search(
        r"\bsd\s+a5,0\(a5\)", fault_instruction
    ))
    expected_fault = bool(fault and is_fixture_store)
    shutil.rmtree(tmpdir, ignore_errors=True)
    return bool(sent and "lazy_alloc: OK" in log and "ALL TESTS PASSED" in buf.decode("utf-8", "replace") and expected_fault), log, cmd, fault, fault_instruction


def run_engine_build(out_dir: Path):
    script = LAB / "engine" / "build_engine.sh"
    p = run(["sh", str(script), str(out_dir)], cwd=LAB)
    return p.stdout


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-engine", action="store_true")
    ap.add_argument("--no-native", action="store_true")
    ap.add_argument("--keep-temp", action="store_true")
    args = ap.parse_args()

    tmp = Path(tempfile.mkdtemp(prefix="xv6-lab-build-", dir="/tmp/opencode"))
    print(f"[build] build dir: {tmp}  (source tree: {REPO})")
    try:
        # Record clean upstream digest before building (from source tree, not build dir).
        upstream_files = []
        for p in collect_source_files():
            upstream_files.append((str(p.relative_to(REPO)), sha256_file(p)))
        upstream_files.sort()
        upstream_digest = hashlib.sha256(
            "\n".join(f"{h}  {f}" for f, h in upstream_files).encode()
        ).hexdigest()

        # Out-of-tree build: all artifacts go into tmp, source tree stays clean.
        make_cmd = ["make", "-j4", "CPUS=1", f"O={tmp}"]
        t0 = time.time()
        make_out = run(make_cmd, cwd=REPO).stdout
        build_seconds = time.time() - t0
        print(f"[build] guest build completed in {build_seconds:.1f}s")

        kernel_elf = tmp / "kernel" / "kernel"
        fs_img = tmp / "fs.img"
        if not kernel_elf.exists() or not fs_img.exists():
            raise SystemExit("missing guest artifacts after make")

        user_elfs = {}
        for p in sorted((tmp / "user").iterdir()):
            if not p.is_file():
                continue
            if p.name.startswith("_") and not p.suffix:
                user_elfs[p.name[1:]] = p
            elif p.name.startswith("_") and p.suffix in (".o",):
                continue
        # Only include real ELF files.
        user_elfs = {k: v for k, v in user_elfs.items() if v.read_bytes()[:4] == b"\x7fELF"}
        print(f"[build] user executables: {', '.join(sorted(user_elfs))}")

        sources = metadata.collect_sources(REPO)
        # Ensure generated usys.S is captured as source text.
        if (tmp / "user" / "usys.S").exists():
            sources["user/usys.S"] = (tmp / "user" / "usys.S").read_text(errors="replace")

        objdump = tool_prefix + "objdump" if False else None
        for cand in ("riscv64-unknown-elf-objdump", "riscv64-elf-objdump",
                     "riscv64-none-elf-objdump", "riscv64-linux-gnu-objdump",
                     "riscv64-unknown-linux-gnu-objdump"):
            if shutil.which(cand):
                objdump = cand
                break
        if not objdump:
            raise SystemExit("riscv64 objdump not found")
        kernel_meta = metadata.extract_image(kernel_elf, sources, "kernel")
        kernel_meta["disasm"] = metadata.extract_disasm(kernel_elf, objdump)
        user_meta = {}
        for name, p in sorted(user_elfs.items()):
            m = metadata.extract_image(p, sources, "user")
            m.pop("structs", None)
            m.pop("enums", None)
            m["disasm"] = metadata.extract_disasm(p, objdump)
            m["path"] = f"user/_{name}"
            user_meta[name] = m

        # Add any source files referenced by line tables but not collected.
        for f in kernel_meta.get("line_files", []):
            if f not in sources and (REPO / f).exists():
                sources[f] = (REPO / f).read_text(errors="replace")
        for m in user_meta.values():
            for f in m.get("line_files", []):
                if f not in sources and (REPO / f).exists():
                    sources[f] = (REPO / f).read_text(errors="replace")

        assets = LAB / "public" / "assets"
        artifacts = LAB / "build" / "artifacts"
        assets.mkdir(parents=True, exist_ok=True)
        artifacts.mkdir(parents=True, exist_ok=True)

        # Flat kernel image for the WASM engine.
        kernel_bin = assets / "kernel.bin"
        load_addr, image_size = metadata.extract_kernel_bin(kernel_elf, kernel_bin)
        shutil.copy2(kernel_elf, artifacts / "kernel")
        shutil.copy2(fs_img, assets / "fs.img")
        shutil.copy2(fs_img, artifacts / "fs.img")
        (artifacts / "user").mkdir(exist_ok=True)
        for name, p in user_elfs.items():
            shutil.copy2(p, artifacts / "user" / f"_{name}")

        # Publish the dedicated worker alongside the static UI.
        (assets.parent / "worker").mkdir(exist_ok=True)
        shutil.copy2(LAB / "worker" / "worker.js", assets.parent / "worker" / "worker.js")

        # Build WASM engine.
        engine_info = {}
        if not args.no_engine:
            print("[build] compiling WASM engine")
            run_engine_build(assets)
        engine_js = assets / "engine.js"
        engine_wasm = assets / "engine.wasm"
        if engine_js.exists():
            engine_info = {
                "javascript": "assets/engine.js",
                "wasm": "assets/engine.wasm",
                "javascriptSha256": sha256_file(engine_js),
                "wasmSha256": sha256_file(engine_wasm),
                "apiVersion": ENGINE_API_VERSION,
            }

        # Tool versions and flags.
        cc = "riscv64-linux-gnu-gcc"
        tool_prefix = "riscv64-linux-gnu-"
        for cand in ("riscv64-unknown-elf-", "riscv64-elf-", "riscv64-none-elf-", "riscv64-linux-gnu-"):
            if shutil.which(cand + "gcc"):
                tool_prefix = cand
                cc = cand + "gcc"
                break
        toolchain = {
            "cc": tool_version([cc, "--version"]),
            "ld": tool_version([tool_prefix + "ld", "--version"]),
            "objdump": tool_version([tool_prefix + "objdump", "--version"]),
            "qemu": tool_version(["qemu-system-riscv64", "--version"]),
            "emcc": tool_version(["emcc", "--version"]),
            "python": sys.version.split()[0],
            "make": tool_version(["make", "--version"]),
        }
        flags = {
            "make": " ".join(make_cmd).replace(str(tmp), "<build-dir>"),
            "cpus": 1,
            "qemu": "-machine virt -bios none -m 128M -smp 1 -nographic -global virtio-mmio.force-legacy=false -drive file=<fresh fs.img>,if=none,format=raw,id=x0 -device virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0",
            "defines": "Makefile CFLAGS/LDFLAGS (unchanged)",
        }

        # Native boot gate observation.
        native_info = {}
        native_fixture_run = None
        if not args.no_native and shutil.which("qemu-system-riscv64"):
            print("[build] running native QEMU boot gate (two cold starts)")
            runs = []
            for i in range(2):
                ok, log, cmd, _ = extract_native_boot_log(tmp, kernel_elf, fs_img)
                runs.append({"ok": ok, "log": log, "cmd": " ".join(cmd)})
            native_dir = assets / "logs"
            native_dir.mkdir(exist_ok=True)
            combined = []
            for i, r in enumerate(runs, 1):
                combined.append(f"=== native cold boot {i}: {'PASS' if r['ok'] else 'FAIL'} ===\n{r['log']}\n")
            (native_dir / "native-boot.log").write_text("".join(combined))
            native_info = {
                "passed": all(r["ok"] for r in runs),
                "runs": len(runs),
                "log": "assets/logs/native-boot.log",
                "command": runs[0]["cmd"] if runs else "",
            }
            print(f"[build] native boot gate: {'PASS' if native_info['passed'] else 'FAIL'}")
            if not native_info["passed"]:
                sys.stderr.write("native boot gate failed; see assets/logs/native-boot.log\n")
            print("[build] running native lazy_alloc fixture")
            fixture_ok, fixture_log, fixture_cmd, fixture_fault, fixture_instruction = extract_lazy_alloc_fixture(
                kernel_elf, fs_img, user_elfs["usertests"], objdump
            )
            native_fixture_run = {"passed": fixture_ok, "logText": fixture_log,
                                  "command": " ".join(fixture_cmd),
                                  "fault": fixture_fault,
                                  "faultInstruction": fixture_instruction}
            print(f"[build] native lazy_alloc fixture: {'PASS' if fixture_ok else 'FAIL'}")

        # Build identity and metadata.
        syscalls = metadata.extract_syscall_numbers(REPO / "kernel" / "syscall.h")
        artifact_hashes = {
            "kernel.bin": sha256_file(kernel_bin),
            "fs.img": sha256_file(fs_img),
            "kernel.elf": sha256_file(kernel_elf),
            "userElfs": {k: sha256_file(v) for k, v in sorted(user_elfs.items())},
        }
        try:
            git_rev = run(["git", "rev-parse", "HEAD"], cwd=REPO).stdout.strip()
        except Exception:
            git_rev = "unknown"
        identity = {
            "schemaVersion": SCHEMA_VERSION,
            "engineApiVersion": ENGINE_API_VERSION,
            "sourceRevision": git_rev,
            "sourceBaseline": SOURCE_BASELINE,
            "upstreamTreeDigest": upstream_digest,
            "toolchain": toolchain,
            "flags": flags,
            "artifacts": artifact_hashes,
            "engine": engine_info,
            "ui": {
                path: sha256_file(LAB / path)
                for path in sorted([
                    "public/index.html",
                    "public/app.js",
                    "public/styles.css",
                    "public/terminal.js",
                    "public/lessons.js",
                    "public/sw.js",
                    "public/manifest.webmanifest",
                    "worker/worker.js",
                ])
            },
        }
        build_id = hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        native_fixture = {
            "passed": False,
            "status": "skipped",
            "reason": "native QEMU fixture was not run",
            "buildId": build_id,
        }
        if native_fixture_run is not None:
            fixture_log_path = assets / "logs" / "native-lazy-alloc.log"
            fixture_log_path.parent.mkdir(exist_ok=True)
            fixture_log_path.write_text(native_fixture_run["logText"])
            native_fixture = {
                "passed": native_fixture_run["passed"],
                "status": "passed" if native_fixture_run["passed"] else "failed",
                "test": "usertests lazy_alloc",
                "referenceFault": native_fixture_run["fault"],
                "faultInstruction": native_fixture_run["faultInstruction"],
                "storeContract": {
                    "mnemonic": "sd", "sourceRegister": "a5",
                    "baseRegister": "a5", "widthBytes": 8,
                },
                "buildId": build_id,
                "kernelSha256": artifact_hashes["kernel.bin"],
                "diskSha256": artifact_hashes["fs.img"],
                "log": "assets/logs/native-lazy-alloc.log",
                "logSha256": sha256_file(fixture_log_path),
                "command": native_fixture_run["command"],
            }

        # Privileged/trampoline constants for the debugger.
        ksym = kernel_meta["symbols"]
        abi = {
            "pointerBytes": 8,
            "longBytes": 8,
            "endian": "little",
            "pageSize": 4096,
            "machineModeXlen": 64,
            "privModes": ["U", "S", "M"],
            "ramBase": "0x80000000",
            "ramSize": 128 * 1024 * 1024,
            "trampoline": int(ksym.get("trampoline", {}).get("addr", 0x80006000)),
            "maxva": "0x40000000",
            "trapframe": "0x3ffff000",
            "kstackStride": 8192,
        }
        metadata_doc = {
            "schemaVersion": SCHEMA_VERSION,
            "engineApiVersion": ENGINE_API_VERSION,
            "buildId": build_id,
            "sourceRevision": git_rev,
            "sourceBaseline": SOURCE_BASELINE,
            "upstreamTreeDigest": upstream_digest,
            "abi": abi,
            "kernel": {
                "file": "assets/kernel.bin",
                "loadAddr": load_addr,
                "imageSize": image_size,
                "digest": artifact_hashes["kernel.bin"],
                "entry": kernel_meta["entry"],
                "segments": kernel_meta["segments"],
                "symbols": kernel_meta["symbols"],
                "disasm": kernel_meta["disasm"],
                "line_ranges": kernel_meta["line_ranges"],
                "line_files": kernel_meta["line_files"],
                "structs": kernel_meta["structs"],
                "enums": kernel_meta["enums"],
                "elfDigest": artifact_hashes["kernel.elf"],
            },
            "disk": {
                "file": "assets/fs.img",
                "fileSystem": "assets/fs.img",
                "digest": artifact_hashes["fs.img"],
                "bytes": fs_img.stat().st_size,
                "blockSize": 1024,
                "sectorSize": 512,
            },
            "userImages": user_meta,
            "syscalls": syscalls,
            "sources": sources,
            "toolchain": toolchain,
            "flags": flags,
            "engine": engine_info,
        }
        metadata_path = assets / "metadata.json"
        metadata_path.write_text(json.dumps(metadata_doc, separators=(",", ":"), sort_keys=True))

        manifest = {
            "schemaVersion": SCHEMA_VERSION,
            "engineApiVersion": ENGINE_API_VERSION,
            "buildId": build_id,
            "sourceRevision": git_rev,
            "sourceBaseline": SOURCE_BASELINE,
            "upstreamTreeDigest": upstream_digest,
            "artifacts": {
                "kernel": {"path": "assets/kernel.bin", "sha256": artifact_hashes["kernel.bin"], "bytes": kernel_bin.stat().st_size},
                "disk": {"path": "assets/fs.img", "sha256": artifact_hashes["fs.img"], "bytes": fs_img.stat().st_size},
                "metadata": {"path": "assets/metadata.json", "sha256": sha256_file(metadata_path), "bytes": metadata_path.stat().st_size},
            },
            "userElfs": artifact_hashes["userElfs"],
            "engine": engine_info,
            "toolchain": toolchain,
            "flags": flags,
            "nativeBoot": native_info,
            "nativeFixture": native_fixture,
            "buildSeconds": round(build_seconds, 3),
        }
        (assets / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True))

        # Human-readable build record for reproducibility.
        (LAB / "build" / "build-info.json").write_text(json.dumps(manifest, indent=2, sort_keys=True))
        (LAB / "build" / "make.log").write_text(make_out)
        print(f"[build] buildId {build_id}")
        print(f"[build] metadata -> {metadata_path.relative_to(REPO)}")
        print(f"[build] manifest -> {(assets / 'manifest.json').relative_to(REPO)}")
    finally:
        if args.keep_temp:
            print(f"[build] retained {tmp}")
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
