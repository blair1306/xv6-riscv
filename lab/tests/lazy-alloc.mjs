import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const timeoutMs = Number(process.env.LAZY_ALLOC_TIMEOUT_MS || 240_000);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const fixture = manifest.nativeFixture;
assert.equal(fixture?.passed, true, "native lazy_alloc fixture must pass (not skipped)");
assert.equal(fixture.status, "passed");
assert.equal(fixture.buildId, manifest.buildId);
assert.equal(fixture.kernelSha256, manifest.artifacts.kernel.sha256);
assert.equal(fixture.diskSha256, manifest.artifacts.disk.sha256);
assert.equal(digest(await readFile(resolve(root, "assets/kernel.bin"))), fixture.kernelSha256);
assert.equal(digest(await readFile(resolve(root, "assets/fs.img"))), fixture.diskSha256);
const fixtureLog = await readFile(resolve(root, fixture.log));
assert.equal(digest(fixtureLog), fixture.logSha256, "native fixture log digest");
const faultLine = fixtureLog.toString("utf8").split(/\r?\n/).find((line) => /cause:000000000000000f/.test(line));
assert(faultLine, "native QEMU log must contain store page fault");
const match = faultLine.match(/cause:000000000000000f, epc:0x([0-9a-f]+), tval:0x([0-9a-f]+)/);
assert(match, `unparseable native QEMU fault line: ${faultLine}`);
const nativeFault = { cause: 15, sepc: `0x${BigInt(`0x${match[1]}`).toString(16)}`, stval: `0x${BigInt(`0x${match[2]}`).toString(16)}` };
assert.deepEqual(nativeFault, fixture.referenceFault, "manifest reference must match retained native trace");
const storeContract = { mnemonic: "sd", sourceRegister: "a5", baseRegister: "a5", widthBytes: 8 };
assert.deepEqual(fixture.storeContract, storeContract, "native/browser lazy_alloc store fixture contract");
assert.match(fixture.faultInstruction || "", /\bsd\s+a5,0\(a5\)/,
  "native fault PC must decode to the pinned sd a5,0(a5) instruction in lazy_alloc");
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const path = resolve(root, pathname === "/" ? "./index.html" : `.${pathname}`);
    assert(path === root || path.startsWith(root + sep));
    res.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" })[extname(path)] || "application/octet-stream" });
    res.end(await readFile(path));
  } catch { if (!res.headersSent) res.writeHead(404); if (!res.writableEnded) res.end("not found"); }
});
let browser;
try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  console.log(`browser=${browser.version()}`);
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async ({ timeoutMs, nativeFault, storeContract, buildId }) => {
    const w = new Worker("./worker/worker.js", { type: "module" });
    let serial = 0, generation = 0, output = "";
    w.onmessage = ({ data }) => {
      if (data.type === "output" && data.bytesHex) output += (data.bytesHex.match(/../g) || []).map(x => String.fromCharCode(parseInt(x, 16))).join("");
      if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation;
    };
    const call = (type, args = {}, limit = timeoutMs) => new Promise((resolve, reject) => {
      const requestId = `lazy-${++serial}`;
      const timer = setTimeout(() => reject(new Error(`${type} timeout`)), limit);
      const receive = ({ data }) => {
        if (data.type !== "reply" || data.requestId !== requestId) return;
        w.removeEventListener("message", receive); clearTimeout(timer);
        if (!data.ok) reject(new Error(`${type}: ${data.error?.message}`));
        else { generation = data.generation ?? generation; resolve(data.result); }
      };
      w.addEventListener("message", receive); w.postMessage({ type, requestId, generation, args });
    });
    const hello = await call("hello");
    if (hello.buildId !== buildId) throw new Error("browser worker and verified native fixture build IDs differ");
    await call("reset", { confirmed: true });
    await call("boot", { mode: "shell", budget: 1_000_000_000n });
    await call("breakpoint", { addr: nativeFault.sepc, image: "usertests" });
    await call("trapFilter", { cause: 15, privMask: 1 });
    output = "";
    await call("input", { text: "usertests lazy_alloc\n" });
    const firstAttemptStop = await call("run", { budget: 2_000_000_000n }, timeoutMs);
    const beforeFault = await call("inspect", { kind: "cpu" });
    const firstWalk = await call("inspect", { kind: "walk", va: nativeFault.stval, access: "write", priv: "U" });
    await call("breakpoint", { action: "clear-all" });
    const faultStop = await call("run", { budget: 2_000_000_000n }, timeoutMs);
    const cpuAtFault = await call("inspect", { kind: "cpu" });
    const faultSnapshot = await call("inspect", { kind: "snapshot", eventLimit: 100 });
    const beforeWalk = await call("inspect", { kind: "walk", va: cpuAtFault.csrs.stval.raw, access: "write", priv: "U" });
    const faultProcess = cpuAtFault.currentProcess?.pid;
    await call("breakpoint", { addr: cpuAtFault.csrs.sepc.raw, image: "usertests" });
    await call("trapFilter", { clear: true });
    const retryStop = await call("run", { budget: 2_000_000_000n }, timeoutMs);
    const cpuBeforeRetry = await call("inspect", { kind: "cpu" });
    const retryWalk = await call("inspect", { kind: "walk", va: nativeFault.stval, access: "write", priv: "U" });
    const retryRegister = cpuBeforeRetry.registers.find(r => r.abi === storeContract.sourceRegister)?.value;
    const retryStep = await call("step");
    const retryMemory = await call("inspect", { kind: "memory", memKind: "virtual", va: nativeFault.stval, length: storeContract.widthBytes, priv: "U" });
    await call("breakpoint", { action: "clear-all" });
    await call("run", { budget: 2_000_000_000n }, timeoutMs);
    const transcript = output;
    w.terminate();
    return { buildId: hello.buildId, transcript, firstAttemptStop, beforeFault, firstWalk, faultStop, cpuAtFault, faultSnapshot, beforeWalk, faultProcess, retryStop, cpuBeforeRetry, retryWalk, retryRegister, retryStep, retryMemory };
  }, { timeoutMs, nativeFault, storeContract, buildId: manifest.buildId });
  assert.match(result.transcript, /lazy_alloc: OK/);
  assert.match(result.transcript, /ALL TESTS PASSED/);
  assert.equal(result.firstAttemptStop.reason, "breakpoint");
  assert.equal(result.beforeFault.pc, nativeFault.sepc);
  const initialStoreReg = result.beforeFault.registers.find(r => r.abi === storeContract.baseRegister)?.value;
  assert.equal(initialStoreReg, nativeFault.stval, "pinned sd base register must address the native faulting VA");
  assert.equal(result.firstWalk.walk.status, "fault");
  assert.equal(result.firstWalk.walk.levels.at(-1).flags.V, false);
  assert.equal(result.faultStop.reason, "trap_filter");
  assert.equal(result.cpuAtFault.csrs.scause.raw, "0xf");
  assert.equal(result.cpuAtFault.csrs.stval.raw, nativeFault.stval);
  assert.equal(result.cpuAtFault.csrs.sepc.raw, nativeFault.sepc);
  const currentFaultEvent = result.faultSnapshot.events.events.find((event) =>
    event.kind === "trap" && !event.interrupt && event.code === 15 &&
    event.cause === result.cpuAtFault.csrs.scause.raw &&
    event.tval === result.cpuAtFault.csrs.stval.raw &&
    event.after === result.faultSnapshot.position.cycles &&
    result.faultSnapshot.cpu.stop.reason === "trap_filter");
  assert(currentFaultEvent, "fault context must match the exact current stop event, not a latched scause alone");
  assert.equal(currentFaultEvent.fromPriv, 0, "faulting privilege must come from the observed trap event");
  assert.equal(result.cpuAtFault.currentProcess.pid, result.beforeFault.currentProcess.pid);
  assert.equal(result.beforeWalk.walk.status, "fault");
  assert.equal(result.beforeWalk.walk.levels.at(-1).flags.V, false);
  assert.equal(result.retryStop.reason, "breakpoint");
  assert.equal(result.cpuBeforeRetry.pc, nativeFault.sepc);
  assert.equal(result.cpuBeforeRetry.currentProcess.pid, result.faultProcess, "fault and retry must be same process");
  assert.equal(result.retryWalk.walk.status, "ok");
  assert.equal(result.retryWalk.walk.levels.at(-1).flags.W, true);
  assert.equal(result.retryWalk.walk.levels.at(-1).flags.U, true);
  assert.deepEqual(result.cpuBeforeRetry.registers.map(r => [r.abi, r.value]),
    result.beforeFault.registers.map(r => [r.abi, r.value]), "registers must match original faulting attempt at retry");
  assert.equal(result.retryStep.reason, "retired");
  assert.equal(result.retryMemory.available, true);
  const stored = BigInt(`0x${result.retryMemory.bytesHex.slice(0, storeContract.widthBytes * 2).match(/../g).reverse().join("")}`);
  assert.equal(stored.toString(16), result.retryRegister.slice(2), "retired store must write the original register value");
  console.log(`PASS lazy_alloc buildId=${result.buildId} nativeReference=${JSON.stringify(nativeFault)} invalidPte=${result.beforeWalk.walk.levels.at(-1).pte} retryPid=${result.faultProcess} mapping=${JSON.stringify(result.retryWalk.walk.levels.at(-1).flags)} stored=0x${stored.toString(16)}`);
  console.log(`transcript=${JSON.stringify(result.transcript)}`);
} finally { await browser?.close(); server.close(); }
