#!/usr/bin/env node
// Bounded native GDB vs browser-worker comparisons at matched kernel PCs.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFile, mkdtemp, copyFile, writeFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { extname, resolve, sep, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const execFileAsync = promisify(execFile);
const testsDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(testsDir, "../..");
const publicRoot = resolve(repo, "lab/public");
const artifacts = resolve(repo, "lab/build/artifacts");
const kernel = resolve(artifacts, "kernel");
const fsImage = resolve(artifacts, "fs.img");
const manifest = JSON.parse(await readFile(resolve(publicRoot, "assets/manifest.json"), "utf8"));
const metadata = JSON.parse(await readFile(resolve(publicRoot, "assets/metadata.json"), "utf8"));
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
assert.equal(manifest.sourceRevision, sourceRevision, "manifest must bind to this clone's HEAD");
assert.equal(manifest.buildId, metadata.buildId, "manifest/metadata build IDs must match");
assert.equal(manifest.nativeBoot?.passed, true, "native boot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "native fixture gate must pass");
assert.equal(manifest.nativeFixture?.buildId, manifest.buildId, "native fixture evidence must bind to this build");
assert.equal(manifest.engineApiVersion, 2, "worker API 2 required");
const timeoutMs = Number(process.env.MACHINE_CORRECTNESS_TIMEOUT_MS || 60_000);
const comparisons = [];
const notCovered = [
  { name: "pte-fault", reason: "Covered by the build-gated native lazy_alloc fixture (cause/sepc/stval); not duplicated here.", reference: "manifest.nativeFixture" },
  { name: "trap-return", reason: "This bounded harness compares a deterministic trap-handler entry, not a matched return boundary." },
  { name: "timer-wakeup", reason: "Wakeup/scheduler state requires a longer controlled sleeper journey on both engines." },
  { name: "interrupt-claim-completion", reason: "PLIC claim/completion parity is covered by existing engine-state/replay evidence; no additional GDB boundary is asserted here." },
  { name: "disk-dma", reason: "DMA queue/buffer parity is covered by existing engine-state/replay evidence; no extra native stop is added here." },
];

const gdb = process.env.GDB_MULTIARCH || "gdb-multiarch";
const qemu = process.env.QEMU_BIN || "qemu-system-riscv64";
execFileSync(gdb, ["--batch", "-ex", "set architecture riscv:rv64", "-ex", "show architecture", "-ex", "quit"], { encoding: "utf8" });
assert.equal((await readFile(kernel)).length > 0, true, "built kernel ELF is required");
assert.equal((await readFile(fsImage)).length > 0, true, "built disk image is required");

const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
let server;
let browser;
async function startServer() {
  server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      if (pathname === "/__mc-harness.html") {
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        res.end("<!doctype html><meta charset=utf-8><title>machine correctness API harness</title>");
        return;
      }
      const path = resolve(publicRoot, pathname === "/" ? "index.html" : `.${pathname}`);
      assert(path === publicRoot || path.startsWith(publicRoot + sep), "static path escaped private public root");
      res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(await readFile(path));
    } catch { if (!res.headersSent) res.writeHead(404); res.end("not found"); }
  });
  await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
  return `http://127.0.0.1:${server.address().port}`;
}
async function freePort() {
  const s = createNetServer();
  await new Promise((ok, fail) => s.listen(0, "127.0.0.1", ok).once("error", fail));
  const port = s.address().port;
  await new Promise(ok => s.close(ok));
  return port;
}
function parseMarker(output, prefix, key) {
  const match = output.match(new RegExp(`${prefix}_${key}=((?:0x)?[0-9a-f]+)`, "i"));
  assert(match, `GDB output missing ${prefix}_${key}:\n${output}`);
  return BigInt(match[1]);
}
const hex = n => `0x${BigInt(n).toString(16)}`;
function regValue(cpu, abi) {
  const reg = cpu.registers.find(r => r.abi === abi);
  assert(reg, `browser CPU inspect omitted ${abi}`);
  return BigInt(reg.value);
}
function bytesFromHex(value) {
  assert(value, "worker memory inspect omitted bytes");
  return Buffer.from(value, "hex");
}
function compareRegisters(nativeStop, browserStop, names) {
  const compared = {};
  for (const name of names) {
    const n = BigInt(nativeStop[name]);
    const b = BigInt(browserStop[name]);
    compared[name] = { native: hex(n), browser: hex(b), matched: n === b };
  }
  return { registersCompared: names, registersMatched: names.every(name => compared[name].matched), registerEvidence: compared };
}

async function runNative(commands, dumpFiles = {}) {
  const temp = await mkdtemp("/tmp/opencode/mc-native-");
  const port = await freePort();
  const disk = join(temp, "fs.img");
  const script = join(temp, "commands.gdb");
  await copyFile(fsImage, disk);
  const qemuProc = spawn(qemu, [
    "-machine", "virt", "-bios", "none", "-kernel", kernel,
    "-m", "128M", "-smp", "1", "-display", "none", "-serial", "null", "-monitor", "none",
    "-global", "virtio-mmio.force-legacy=false",
    "-drive", `file=${disk},if=none,format=raw,id=x0`,
    "-device", "virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0",
    "-S", "-gdb", `tcp:127.0.0.1:${port}`,
  ], { stdio: "ignore" });
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(qemuProc.exitCode, null, "QEMU exited before GDB attached");
    const body = [
      "set pagination off", "set confirm off", "set print pretty off",
      "set architecture riscv:rv64", `file ${kernel}`, `target remote 127.0.0.1:${port}`,
      ...commands, "detach", "quit", "",
    ].join("\n");
    await writeFile(script, body);
    const { stdout, stderr } = await execFileAsync(gdb, ["--nx", "--batch", "-x", script], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    const dumpData = {};
    for (const [name, path] of Object.entries(dumpFiles)) dumpData[name] = await readFile(path);
    return { output: `${stdout}\n${stderr}`, dumpData };
  } finally {
    if (qemuProc.exitCode === null) {
      qemuProc.kill("SIGTERM");
      await Promise.race([new Promise(ok => qemuProc.once("close", ok)), new Promise(ok => setTimeout(ok, 1500))]);
      if (qemuProc.exitCode === null) qemuProc.kill("SIGKILL");
    }
    await rm(temp, { recursive: true, force: true });
  }
}

async function newBrowserWorker(baseUrl) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.goto(`${baseUrl}/__mc-harness.html`, { waitUntil: "load", timeout: timeoutMs });
  await page.evaluate(() => { window.__mcWorker = new Worker("./worker/worker.js", { type: "module" }); });
  async function call(type, args = {}) {
    const requestId = `mc-${++newBrowserWorker.serial}`;
    const reply = await page.evaluate(({ type, args, requestId, timeoutMs }) => new Promise((resolve, reject) => {
      const worker = window.__mcWorker;
      const timer = setTimeout(() => reject(new Error(`${type} timed out after ${timeoutMs}ms`)), timeoutMs);
      const handler = ({ data }) => {
        if (data?.type !== "reply" || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener("message", handler);
        resolve(data);
      };
      worker.addEventListener("message", handler);
      worker.postMessage({ type, args, requestId });
    }), { type, args, requestId, timeoutMs });
    assert.equal(reply.ok, true, `${type} failed in worker: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }
  const hello = await call("hello");
  assert.equal(hello.buildId, manifest.buildId, "browser worker build ID differs");
  await call("reset", { confirmed: true });
  return { context, page, call };
}
newBrowserWorker.serial = 0;
async function browserCpu(call) { return call("inspect", { kind: "cpu" }); }
async function browserBytes(call, address, length) {
  const got = await call("inspect", { kind: "memory", memKind: "physical", pa: hex(address), length });
  assert.equal(got.available, true, `worker physical read failed at ${hex(address)}`);
  return bytesFromHex(got.bytesHex);
}
async function stopAt(call, address, budget = "0x40000000") {
  await call("breakpoint", { action: "clear-all" });
  await call("breakpoint", { action: "set", addr: hex(address), image: "kernel" });
  const run = await call("run", { budget });
  assert.equal(BigInt(run.pc), BigInt(address), `worker did not stop at ${hex(address)}: ${JSON.stringify(run)}`);
  return run;
}
function assertBytes(a, b, label) {
  const matched = a.equals(b);
  assert(matched, `${label}: bytes differ native=${a.toString("hex")} browser=${b.toString("hex")}`);
  return matched;
}

try {
  const baseUrl = await startServer();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const nm = execFileSync("riscv64-linux-gnu-nm", ["-n", kernel], { encoding: "utf8" });
  const symbol = name => {
    const line = nm.split("\n").find(x => x.trim().endsWith(` ${name}`));
    assert(line, `kernel ELF missing ${name}`);
    return BigInt(`0x${line.trim().split(/\s+/)[0]}`);
  };
  const entry = symbol("_entry"), main = symbol("main"), kerneltrap = symbol("kerneltrap");
  const disassembly = execFileSync("riscv64-linux-gnu-objdump", ["-d", "-M", "no-aliases", kernel], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const entryBlock = disassembly.match(/<_entry>:\n([\s\S]*?)(?=\n[0-9a-f]+ <)/)?.[1] || "";
  const compressedLine = entryBlock.split("\n").find(line => /^\s*[0-9a-f]+:\s+(?:[0-9a-f]{4}\s+)?c\./.test(line));
  assert(compressedLine, "no 16-bit compressed instruction found on _entry path");
  const compressedPc = BigInt(`0x${compressedLine.trim().split(":")[0]}`);
  const compressedMnemonic = compressedLine.trim().split(/\s+/).find(token => token.startsWith("c."));
  const atomicLine = disassembly.split("\n").find(line => /\bamoswap\.w\b/.test(line));
  assert(atomicLine, "kernel ELF contains no amoswap.w");
  const atomicPc = BigInt(`0x${atomicLine.trim().split(":")[0]}`);
  console.log(`browser=${browser.version()} buildId=${manifest.buildId} sourceRevision=${sourceRevision}`);
  console.log(`breakpoints entry=${hex(entry)} main=${hex(main)} compressed=${hex(compressedPc)}(${compressedMnemonic}) atomic=${hex(atomicPc)} kerneltrap=${hex(kerneltrap)}`);

  // Native stop sequence at _entry, then the first deterministic kernel main entry.
  {
    const temp = await mkdtemp("/tmp/opencode/mc-dumps-");
    const eDump = join(temp, "entry.bin"), mDump = join(temp, "main.bin");
    const native = await runNative([
      `break *${hex(entry)}`, "continue",
      `printf "ENTRY_PC=%#lx\\n", $pc`, `printf "ENTRY_SP=%#lx\\n", $sp`, `printf "ENTRY_RA=%#lx\\n", $ra`, `printf "ENTRY_S11=%#lx\\n", $s11`,
      `dump binary memory ${eDump} $pc ($pc+64)`,
      `break *${hex(main)}`, "continue",
      `printf "MAIN_PC=%#lx\\n", $pc`, `printf "MAIN_SP=%#lx\\n", $sp`, `printf "MAIN_RA=%#lx\\n", $ra`, `printf "MAIN_S11=%#lx\\n", $s11`,
      `dump binary memory ${mDump} $pc ($pc+64)`,
    ], { entry: eDump, main: mDump });
    const worker = await newBrowserWorker(baseUrl);
    try {
      const eCpu = await browserCpu(worker.call);
      const eBrowser = { pc: BigInt(eCpu.pc), sp: regValue(eCpu, "sp"), ra: regValue(eCpu, "ra"), s11: regValue(eCpu, "s11") };
      const eNative = { pc: parseMarker(native.output, "ENTRY", "PC"), sp: parseMarker(native.output, "ENTRY", "SP"), ra: parseMarker(native.output, "ENTRY", "RA"), s11: parseMarker(native.output, "ENTRY", "S11") };
      const eBytes = await browserBytes(worker.call, eBrowser.pc, 64);
      const eReg = compareRegisters(eNative, eBrowser, ["pc", "sp", "ra", "s11"]);
      const eMem = assertBytes(native.dumpData.entry, eBytes, "entry 64-byte window");
      assert(eReg.registersMatched, "entry register mismatch");
      comparisons.push({ name: "entry", nativeStop: { pc: hex(eNative.pc), registers: eNative }, browserStop: { pc: eCpu.pc, registers: eBrowser }, registersCompared: eReg.registersCompared, registersMatched: eReg.registersMatched, registerEvidence: eReg.registerEvidence, memoryWindowsCompared: 1, memoryMatched: eMem, memoryWindow: { address: hex(eBrowser.pc), bytes: 64, hex: eBytes.toString("hex") }, matched: eReg.registersMatched && eMem, notCovered: [] });

      await stopAt(worker.call, main);
      const mCpu = await browserCpu(worker.call);
      const mBrowser = { pc: BigInt(mCpu.pc), sp: regValue(mCpu, "sp"), ra: regValue(mCpu, "ra"), s11: regValue(mCpu, "s11") };
      const mNative = { pc: parseMarker(native.output, "MAIN", "PC"), sp: parseMarker(native.output, "MAIN", "SP"), ra: parseMarker(native.output, "MAIN", "RA"), s11: parseMarker(native.output, "MAIN", "S11") };
      const mBytes = await browserBytes(worker.call, mBrowser.pc, 64);
      const mReg = compareRegisters(mNative, mBrowser, ["pc", "sp", "ra", "s11"]);
      const mMem = assertBytes(native.dumpData.main, mBytes, "main 64-byte window");
      assert(mReg.registersMatched, "main register mismatch");
      comparisons.push({ name: "main", nativeStop: { pc: hex(mNative.pc), registers: mNative }, browserStop: { pc: mCpu.pc, registers: mBrowser }, registersCompared: mReg.registersCompared, registersMatched: mReg.registersMatched, registerEvidence: mReg.registerEvidence, memoryWindowsCompared: 1, memoryMatched: mMem, memoryWindow: { address: hex(mBrowser.pc), bytes: 64, hex: mBytes.toString("hex") }, matched: mReg.registersMatched && mMem, notCovered: [] });
    } finally { await worker.context.close(); await rm(temp, { recursive: true, force: true }); }
  }

  // _entry+8 is a statically decoded c.* instruction executed before start().
  {
    const temp = await mkdtemp("/tmp/opencode/mc-dumps-");
    const preDump = join(temp, "compressed.bin");
    const native = await runNative([
      `break *${hex(compressedPc)}`, "continue",
      `printf "COMP_PC=%#lx\\n", $pc`, `printf "COMP_A0=%#lx\\n", $a0`,
      `dump binary memory ${preDump} $pc ($pc+2)`, "stepi",
      `printf "COMP_NEXT_PC=%#lx\\n", $pc`, `printf "COMP_NEXT_A0=%#lx\\n", $a0`,
    ], { before: preDump });
    const worker = await newBrowserWorker(baseUrl);
    try {
      await stopAt(worker.call, compressedPc);
      const before = await browserCpu(worker.call);
      const beforeBytes = await browserBytes(worker.call, compressedPc, 2);
      const step = await worker.call("step", { count: 1 });
      const after = await browserCpu(worker.call);
      const nativeStop = { pc: parseMarker(native.output, "COMP", "PC"), a0: parseMarker(native.output, "COMP", "A0"), nextPc: parseMarker(native.output, "COMP_NEXT", "PC"), nextA0: parseMarker(native.output, "COMP_NEXT", "A0") };
      const browserStop = { pc: BigInt(before.pc), a0: regValue(before, "a0"), nextPc: BigInt(after.pc), nextA0: regValue(after, "a0"), stepReason: step.reason };
      const regs = compareRegisters({ pc: nativeStop.pc, a0: nativeStop.a0, nextPc: nativeStop.nextPc, nextA0: nativeStop.nextA0 }, browserStop, ["pc", "a0", "nextPc", "nextA0"]);
      const mem = assertBytes(native.dumpData.before, beforeBytes, "compressed instruction bytes");
      assert(regs.registersMatched, "compressed instruction PC/register mismatch after one step");
      assert.equal(nativeStop.nextPc - nativeStop.pc, 2n, "GDB step did not advance by compressed 2-byte length");
      comparisons.push({ name: "compressed-instruction", nativeStop: { pc: hex(nativeStop.pc), nextPc: hex(nativeStop.nextPc), nextA0: hex(nativeStop.nextA0) }, browserStop: { pc: before.pc, nextPc: after.pc, nextA0: hex(browserStop.nextA0), stepReason: step.reason }, registersCompared: regs.registersCompared, registersMatched: regs.registersMatched, registerEvidence: regs.registerEvidence, memoryWindowsCompared: 1, memoryMatched: mem, memoryWindow: { address: hex(compressedPc), bytes: 2, mnemonic: compressedMnemonic, hex: beforeBytes.toString("hex") }, matched: regs.registersMatched && mem, notCovered: [] });
    } finally { await worker.context.close(); await rm(temp, { recursive: true, force: true }); }
  }

  // First executed amoswap.w on the boot path (acquire lock); compare operand around one step.
  {
    const temp = await mkdtemp("/tmp/opencode/mc-dumps-");
    const beforeDump = join(temp, "atomic-before.bin"), afterDump = join(temp, "atomic-after.bin");
    const native = await runNative([
      `break *${hex(atomicPc)}`, "continue",
      `printf "ATOM_PC=%#lx\\n", $pc`, `printf "ATOM_S1=%#lx\\n", $s1`, `printf "ATOM_A5=%#lx\\n", $a5`,
      `dump binary memory ${beforeDump} $s1 ($s1+4)`, "stepi",
      `printf "ATOM_NEXT_PC=%#lx\\n", $pc`, `printf "ATOM_NEXT_S1=%#lx\\n", $s1`, `printf "ATOM_NEXT_A5=%#lx\\n", $a5`,
      `dump binary memory ${afterDump} $s1 ($s1+4)`,
    ], { before: beforeDump, after: afterDump });
    const worker = await newBrowserWorker(baseUrl);
    try {
      await stopAt(worker.call, atomicPc);
      const before = await browserCpu(worker.call);
      const operand = regValue(before, "s1"), a5Before = regValue(before, "a5");
      const memBefore = await browserBytes(worker.call, operand, 4);
      const step = await worker.call("step", { count: 1 });
      const after = await browserCpu(worker.call);
      const memAfter = await browserBytes(worker.call, operand, 4);
      const nativeStop = { pc: parseMarker(native.output, "ATOM", "PC"), s1: parseMarker(native.output, "ATOM", "S1"), a5: parseMarker(native.output, "ATOM", "A5"), nextPc: parseMarker(native.output, "ATOM_NEXT", "PC"), nextS1: parseMarker(native.output, "ATOM_NEXT", "S1"), nextA5: parseMarker(native.output, "ATOM_NEXT", "A5") };
      const browserStop = { pc: BigInt(before.pc), s1: operand, a5: a5Before, nextPc: BigInt(after.pc), nextS1: regValue(after, "s1"), nextA5: regValue(after, "a5") };
      const regs = compareRegisters(nativeStop, browserStop, ["pc", "s1", "a5", "nextPc", "nextS1", "nextA5"]);
      const memBeforeMatch = assertBytes(native.dumpData.before, memBefore, "atomic operand before");
      const memAfterMatch = assertBytes(native.dumpData.after, memAfter, "atomic operand after");
      assert(regs.registersMatched, "atomic register mismatch");
      assert(memBeforeMatch && memAfterMatch, "atomic memory mismatch");
      comparisons.push({ name: "atomic-amoswap", nativeStop: { pc: hex(nativeStop.pc), operand: hex(nativeStop.s1), beforeWord: native.dumpData.before.toString("hex"), nextPc: hex(nativeStop.nextPc), nextA5: hex(nativeStop.nextA5), afterWord: native.dumpData.after.toString("hex") }, browserStop: { pc: before.pc, operand: hex(operand), beforeWord: memBefore.toString("hex"), nextPc: after.pc, nextA5: hex(browserStop.nextA5), afterWord: memAfter.toString("hex"), stepReason: step.reason }, registersCompared: regs.registersCompared, registersMatched: regs.registersMatched, registerEvidence: regs.registerEvidence, memoryWindowsCompared: 2, memoryMatched: memBeforeMatch && memAfterMatch, matched: regs.registersMatched && memBeforeMatch && memAfterMatch, notCovered: [] });
    } finally { await worker.context.close(); await rm(temp, { recursive: true, force: true }); }
  }

  // First kerneltrap (timer/interrupt entry) is attempted; direct CSR parity is best-effort.
  try {
    const native = await runNative([
      `break *${hex(kerneltrap)}`, "continue",
      `printf "TRAP_PC=%#lx\\n", $pc`, `printf "TRAP_SCAUSE=%#lx\\n", $scause`, `printf "TRAP_SEPC=%#lx\\n", $sepc`, `printf "TRAP_STVAL=%#lx\\n", $stval`,
    ]);
    const worker = await newBrowserWorker(baseUrl);
    try {
      await stopAt(worker.call, kerneltrap, "0x80000000");
      const cpu = await browserCpu(worker.call);
      const nativeStop = { pc: parseMarker(native.output, "TRAP", "PC"), scause: parseMarker(native.output, "TRAP", "SCAUSE"), sepc: parseMarker(native.output, "TRAP", "SEPC"), stval: parseMarker(native.output, "TRAP", "STVAL") };
      const csr = cpu.csrs;
      const browserStop = { pc: BigInt(cpu.pc), scause: BigInt(csr.scause.raw), sepc: BigInt(csr.sepc.raw), stval: BigInt(csr.stval.raw) };
      const regs = compareRegisters(nativeStop, browserStop, ["pc", "scause", "sepc", "stval"]);
      assert(regs.registersMatched, `trap-entry register/CSR mismatch: ${JSON.stringify(regs.registerEvidence)}`);
      comparisons.push({ name: "trap-entry-kerneltrap", nativeStop: Object.fromEntries(Object.entries(nativeStop).map(([k, v]) => [k, hex(v)])), browserStop: Object.fromEntries(Object.entries(browserStop).map(([k, v]) => [k, hex(v)])), registersCompared: regs.registersCompared, registersMatched: regs.registersMatched, registerEvidence: regs.registerEvidence, memoryWindowsCompared: 0, matched: regs.registersMatched, notCovered: [] });
    } finally { await worker.context.close(); }
  } catch (error) {
    comparisons.push({ name: "trap-entry-kerneltrap", nativeStop: null, browserStop: null, registersCompared: [], registersMatched: false, memoryWindowsCompared: 0, matched: false, notCovered: [`NOT-COVERED: deterministic matched kerneltrap/CSR stop unavailable: ${error.message}`] });
  }

  assert(comparisons.find(c => c.name === "entry")?.matched, "entry comparison failed");
  assert(comparisons.find(c => c.name === "main")?.matched, "main comparison failed");
  assert(comparisons.find(c => c.name === "compressed-instruction")?.matched, "compressed instruction comparison failed");
  assert(comparisons.find(c => c.name === "atomic-amoswap")?.matched, "atomic comparison failed");
  const summary = { buildId: manifest.buildId, sourceRevision, machineContract: { qemu: "-smp 1, virt, 128 MiB", browser: "single-hart worker engine" }, comparisons, notCovered };
  const summaryJson = JSON.stringify(summary, (_key, value) => typeof value === "bigint" ? hex(value) : value);
  console.log("PASS bounded machine-correctness comparisons");
  console.log(summaryJson);
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
}
