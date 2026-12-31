#!/usr/bin/env node
// Protocol-level replay boundary probe against an isolated API 2 bundle.
// Run only with a fresh private build, for example:
//   node lab/tests/replay-boundaries.mjs /tmp/opencode/replay-boundaries-retry-1/lab/public
// This exercises the actual guest and worker protocol. It samples forward state
// at real stops, then independently reads and compares that state after seeks.
// It does not claim full-RAM or full-device-state equivalence.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const usage = "Usage: node lab/tests/replay-boundaries.mjs /path/to/private/lab/public";
const publicArg = process.argv[2];
if (!publicArg || publicArg === "-h" || publicArg === "--help") {
  console.error(usage);
  process.exit(publicArg ? 0 : 2);
}
if (process.argv.length > 3) {
  console.error(usage);
  process.exit(2);
}

const root = resolve(publicArg);
const timeoutMs = Number(process.env.REPLAY_BOUNDARIES_TIMEOUT_MS || 600_000);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const metadata = JSON.parse(await readFile(resolve(root, "assets/metadata.json"), "utf8"));
assert.equal(manifest.engineApiVersion, 2, "private manifest must bind engine API 2");
assert.equal(manifest.nativeBoot?.passed, true, "private build must pass both native boot gates");
assert.equal(manifest.buildId, metadata.buildId, "private manifest and metadata build IDs differ");
assert.equal(metadata.engineApiVersion, 2, "private metadata must bind engine API 2");
assert.equal(manifest.nativeFixture?.buildId, manifest.buildId, "native guest fixture buildId must match the tested manifest");
assert.equal(manifest.nativeFixture?.passed, true, "fresh native lazy_alloc guest fixture must pass");
assert.equal(manifest.nativeFixture?.status, "passed", "native guest fixture status must be passed, not skipped");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const builtWorkerBytes = await readFile(resolve(root, "worker/worker.js"));
const sourceWorkerBytes = await readFile(resolve(root, "../worker/worker.js"));
assert.equal(sha256(builtWorkerBytes), sha256(sourceWorkerBytes), "private published worker must be byte-identical to its private source worker");

const mime = {
  ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm",
  ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream",
};
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const requestPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const path = resolve(root, `.${requestPath}`);
    assert(path === root || path.startsWith(root + sep), "static request escaped the private public root");
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(path));
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});

const deadline = (promise, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
};
let browser;
try {
  await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  console.log(`privatePublic=${root} buildId=${manifest.buildId} api=${manifest.engineApiVersion} workerSha256=${sha256(builtWorkerBytes)} nativeFixtureBuildId=${manifest.nativeFixture.buildId} chrome=${browser.version()}`);
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html`, { waitUntil: "load", timeout: timeoutMs });
  const result = await deadline(page.evaluate(async ({ timeoutMs, buildId, procStructBytes }) => {
    const ensure = (condition, message, observed) => {
      if (!condition) throw new Error(`${message}${observed === undefined ? "" : `; observed=${JSON.stringify(observed)}`}`);
    };
    const stable = (value) => JSON.stringify(value);
    const firstDifference = (left, right, path = "") => {
      if (stable(left) === stable(right)) return null;
      if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
        return { path: path || "$", forward: left, replay: right };
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
      for (const key of keys) {
        const diff = firstDifference(left[key], right[key], path ? `${path}.${key}` : key);
        if (diff) return diff;
      }
      return { path: path || "$", forward: left, replay: right };
    };
    const hexToBytes = (hex) => {
      const bytes = [];
      for (let i = 0; i + 1 < (hex || "").length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
      return bytes;
    };
    const asText = (hex) => String.fromCharCode(...hexToBytes(hex));
    const cpuEvidence = (cpu) => ({
      hart: cpu.hart, privilege: cpu.privilege, pc: cpu.pc, position: cpu.position,
      registers: cpu.registers.map(({ num, value }) => ({ num, value })),
      csrs: Object.fromEntries(Object.entries(cpu.csrs).map(([key, value]) => [key, value?.raw ?? value])),
      reserve: cpu.reserve,
      currentProcess: cpu.currentProcess && {
        index: cpu.currentProcess.index, pid: cpu.currentProcess.pid, name: cpu.currentProcess.name,
        state: cpu.currentProcess.state, trapframe: cpu.currentProcess.trapframe,
        savedContext: cpu.currentProcess.savedContext,
      },
    });
    const processEvidence = (processes) => ({
      cpu: processes.cpu,
      totalSlots: processes.totalSlots,
      slots: processes.slots.map((p) => ({ index: p.index, address: p.address, used: p.used, state: p.state, stateCode: p.stateCode, pid: p.pid })),
      active: processes.active.map((p) => ({
        index: p.index, address: p.address, state: p.state, stateCode: p.stateCode,
        pid: p.pid, name: p.name, parent: p.parent, chan: p.chan, killed: p.killed,
        xstate: p.xstate, kstack: p.kstack, sz: p.sz, pagetable: p.pagetable,
        trapframePointer: p.trapframePointer, trapframe: p.trapframe,
        savedContext: p.savedContext, cwd: p.cwd, ownedByHart0: p.ownedByHart0,
      })),
    });
    const worker = new Worker("./worker/worker.js", { type: "module" });
    let serial = 0;
    let generation = 0;
    let streamedOutputBytes = 0;
    let workerFailure = null;
    worker.onmessage = ({ data }) => {
      if (data.type === "output" && data.bytesHex) streamedOutputBytes += data.bytesHex.length / 2;
      if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation;
      if (data.type === "error") workerFailure = data;
    };
    const call = (type, args = {}, limit = timeoutMs) => new Promise((resolve, reject) => {
      const requestId = `replay-boundaries-${++serial}`;
      const timer = setTimeout(() => reject(new Error(`${type} request ${requestId} timed out after ${limit}ms`)), limit);
      const receive = ({ data }) => {
        if (data.type !== "reply" || data.requestId !== requestId) return;
        worker.removeEventListener("message", receive);
        clearTimeout(timer);
        if (Number.isInteger(data.generation)) generation = data.generation;
        resolve(data);
      };
      worker.addEventListener("message", receive);
      worker.postMessage({ type, requestId, generation, args });
    });
    const ok = async (type, args = {}, limit = timeoutMs) => {
      const reply = await call(type, args, limit);
      if (!reply.ok) throw new Error(`${type} failed: ${JSON.stringify(reply.error)}`);
      return reply.result;
    };
    const inspect = (kind, args = {}) => ok("inspect", { kind, ...args });
    const getEvents = () => inspect("events", { limit: 100_000 });
    const readPhysical = async (pa, length) => {
      const sample = await inspect("memory", { pa, length });
      ensure(sample.readOnly === true && sample.kind === "physical", "physical RAM inspection was not read-only", sample);
      ensure(sample.available === true && typeof sample.bytesHex === "string", "physical RAM sample unavailable", { pa, length, sample });
      ensure(sample.length === length && sample.bytesHex.length === length * 2 && /^[0-9a-f]+$/i.test(sample.bytesHex),
        "physical RAM sample is empty, truncated, or malformed", { pa, length, sampleLength: sample.length, bytesHexLength: sample.bytesHex.length });
      return { pa: sample.pa, length: sample.length, bytesHex: sample.bytesHex.toLowerCase() };
    };
    const snapshot = async (eventsAtBoundary, procStructBytes) => {
      const [cpu, processes, devices, output, events] = await Promise.all([
        inspect("cpu"), inspect("processes"), inspect("devices"), inspect("output"), getEvents(),
      ]);
      const processRam = [];
      for (const p of processes.active)
        processRam.push({ pid: p.pid, index: p.index, ...(await readPhysical(p.address, Math.min(procStructBytes, 4096))) });
      const diskRanges = [];
      const ranges = new Map();
      for (const event of eventsAtBoundary.filter((e) => e.kind === "disk_done" && e.direction === "write")) {
        const offset = Number(BigInt(event.sector) * 512n);
        const length = Math.min(Number(BigInt(event.length)), 4096);
        ranges.set(`${offset}:${length}`, { offset, length });
      }
      for (const { offset, length } of ranges.values()) {
        const disk = await inspect("memory", { memKind: "disk", offset, length });
        ensure(disk.readOnly === true && disk.kind === "disk" && disk.available !== false, "disk range inspection unavailable", disk);
        ensure(disk.length === length && typeof disk.bytesHex === "string" && disk.bytesHex.length === length * 2 && /^[0-9a-f]+$/i.test(disk.bytesHex),
          "disk sector sample is empty, truncated, or malformed", { offset, length, sample: disk });
        diskRanges.push({ offset: disk.offset, length: disk.length, bytesHex: disk.bytesHex.toLowerCase() });
      }
      const dmaRanges = [];
      const seenDma = new Set();
      for (const event of eventsAtBoundary.filter((e) => e.kind === "disk_req" && e.direction === "write")) {
        const length = Math.min(Number(BigInt(event.length)), 256);
        const key = `${event.dmaAddr}:${length}`;
        if (seenDma.has(key)) continue;
        seenDma.add(key);
        try { dmaRanges.push({ eventSeq: event.seq, ...(await readPhysical(event.dmaAddr, length)) }); }
        catch (error) { dmaRanges.push({ eventSeq: event.seq, dmaAddr: event.dmaAddr, unavailable: String(error) }); }
      }
      let usedRing = { available: false, reason: "virtio used-ring address not reported" };
      const usedAddr = devices.snapshot?.virtio?.usedAddr;
      if (usedAddr && BigInt(usedAddr) !== 0n) {
        try { usedRing = { available: true, ...(await readPhysical(usedAddr, 16)) }; }
        catch (error) { usedRing = { available: false, reason: String(error) }; }
      }
      return {
        cpu, processes, devices, output, events, normalizedCpu: cpuEvidence(cpu),
        normalizedProcesses: processEvidence(processes), processRam, diskRanges, dmaRanges, usedRing,
        boundaryWriteRequests: eventsAtBoundary.filter((e) => e.kind === "disk_req" && e.direction === "write")
          .map(({ seq, sector, length, dmaAddr }) => ({ seq, sector, length, dmaAddr })),
        boundaryCompletedWrites: eventsAtBoundary.filter((e) => e.kind === "disk_done" && e.direction === "write")
          .map(({ seq, sector, length, block }) => ({ seq, sector, length, block })),
      };
    };
    const validByteSample = (sample) => sample && Number.isInteger(sample.length) && sample.length > 0 &&
      typeof sample.bytesHex === "string" && sample.bytesHex.length === sample.length * 2 && /^[0-9a-f]+$/i.test(sample.bytesHex);
    const boundaryComparison = (label, forward, replay) => {
      const comparisons = [];
      const compare = (component, a, b, validate, statusIfAbsent = "unavailable") => {
        if (!validate(a) || !validate(b)) {
          comparisons.push({ component, status: statusIfAbsent, reason: "one or both forward/replay observations are absent, empty, or malformed" });
          return;
        }
        const difference = firstDifference(a, b);
        comparisons.push({ component, status: difference ? "mismatch" : "matched", firstDifference: difference });
      };
      compare("CPU/registers/CSRs", forward.normalizedCpu, replay.normalizedCpu,
        (v) => v && v.registers?.length === 32 && typeof v.pc === "string" && typeof v.position?.cycles === "string");
      compare("process table and saved contexts", forward.normalizedProcesses, replay.normalizedProcesses,
        (v) => v && v.slots?.length > 0 && v.slots.length === v.totalSlots);
      compare("RAM/process-structure bytes", forward.processRam, replay.processRam,
        (v) => Array.isArray(v) && v.length > 0 && v.every((sample) => validByteSample(sample)));

      const forwardWrites = forward.boundaryWriteRequests || [];
      const replayWrites = replay.boundaryWriteRequests || [];
      const forwardDmaApplicable = forwardWrites.length > 0;
      const replayDmaApplicable = replayWrites.length > 0;
      if (!forwardDmaApplicable && !replayDmaApplicable) {
        comparisons.push({ component: "RAM/DMA write-source samples", status: "not-applicable", reason: "no disk write DMA request precedes either matched stop" });
      } else if (forwardDmaApplicable !== replayDmaApplicable) {
        comparisons.push({ component: "RAM/DMA write-source samples", status: "mismatch", reason: "write DMA request presence differs", forwardRequests: forwardWrites.length, replayRequests: replayWrites.length });
      } else if (!forward.dmaRanges.length || !replay.dmaRanges.length ||
          forward.dmaRanges.some((s) => !validByteSample(s)) || replay.dmaRanges.some((s) => !validByteSample(s))) {
        comparisons.push({ component: "RAM/DMA write-source samples", status: "unavailable", reason: "expected write DMA samples were absent or not fully readable/validated", forward: forward.dmaRanges, replay: replay.dmaRanges });
      } else {
        const difference = firstDifference(forward.dmaRanges, replay.dmaRanges);
        comparisons.push({ component: "RAM/DMA write-source samples", status: difference ? "mismatch" : "matched", firstDifference: difference });
      }
      const validUsedRing = (sample) => sample?.available === true && validByteSample(sample);
      compare("virtio used-ring RAM bytes", forward.usedRing, replay.usedRing, validUsedRing);

      const forwardHasDisk = forward.diskRanges.length > 0;
      const replayHasDisk = replay.diskRanges.length > 0;
      if (!forwardHasDisk && !replayHasDisk) {
        comparisons.push({ component: "completed-write disk sectors", status: "not-applicable", reason: "no completed disk writes precede either matched stop" });
      } else if (forwardHasDisk !== replayHasDisk) {
        comparisons.push({ component: "completed-write disk sectors", status: "mismatch", reason: "completed-write sector sample presence differs" });
      } else {
        compare("completed-write disk sectors", forward.diskRanges, replay.diskRanges,
          (v) => Array.isArray(v) && v.length > 0 && v.every((sample) => validByteSample(sample)));
      }
      compare("device registers/queues", forward.devices?.snapshot, replay.devices?.snapshot,
        (v) => v && typeof v === "object" && Object.keys(v).length > 0);
      compare("raw UART output", forward.output, replay.output,
        (v) => v && Number.isInteger(v.length) && v.length > 0 && typeof v.bytesHex === "string" &&
          v.bytesHex.length === v.length * 2 && /^[0-9a-f]+$/i.test(v.bytesHex));
      const forwardHistory = forward.events?.events || [];
      const replayHistoryPrefix = (replay.events?.events || []).slice(0, forwardHistory.length);
      if (!forwardHistory.length || replayHistoryPrefix.length !== forwardHistory.length) {
        comparisons.push({ component: "retained event-history prefix", status: "unavailable", reason: "nonempty equal-length retained prefix unavailable" });
      } else {
        const difference = firstDifference(forwardHistory, replayHistoryPrefix);
        comparisons.push({ component: "retained event-history prefix", status: difference ? "mismatch" : "retained-history-matched", firstDifference: difference,
          note: "preserved timeline records, not an independently exposed replay-generated event stream" });
      }
      return { label, comparisons, firstMismatch: comparisons.find((x) => x.status === "mismatch") || null };
    };

    try {
      const hello = await ok("hello");
      ensure(hello.buildId === buildId && hello.engineApiVersion === 2, "worker hello does not match the fresh private API 2 build", hello);
      await ok("reset", { confirmed: true });
      const boot = await ok("boot", { mode: "shell", budget: 900_000_000n });
      const bootOutput = await inspect("output");
      const bootText = asText(bootOutput.bytesHex);
      ensure(bootText.includes("xv6 kernel is booting") && bootText.includes("init: starting sh") && bootText.includes("$ "),
        "real guest did not reach shell", { boot, outputTail: bootText.slice(-500), workerFailure });
      await ok("checkpoint", { config: { checkpointInterval: 1_000_000_000_000n, maxCheckpoints: 4 } });
      const shellCheckpoint = await ok("checkpoint", { create: true });
      const C = shellCheckpoint.cycles;
      ensure(Number.isInteger(procStructBytes) && procStructBytes > 0, "matching DWARF proc struct size unavailable", procStructBytes);
      const beforeEvents = await getEvents();
      const eventCursor = beforeEvents.retainedRange.lastSeq || "0x0";
      const initialProcesses = await inspect("processes");
      const currentAtShell = initialProcesses.active.find((p) => p.ownedByHart0) || null;
      const initialOwner = currentAtShell ? { pid: currentAtShell.pid, name: currentAtShell.name, proc: initialProcesses.cpu.currentProc } : null;
      await ok("trapFilter", { cause: "9", privMask: 0xf });
      const input = "echo hello > replay-boundary\n";
      await ok("input", { text: input });
      const initialOutputBytes = bootOutput.length;
      const boundarySamples = {};
      const trace = [];
      let actionEvents = [];
      const updateActionEvents = async () => {
        const all = (await getEvents()).events;
        actionEvents = all.filter((e) => BigInt(e.seq) > BigInt(eventCursor));
        return actionEvents;
      };
      const currentOutput = async () => inspect("output");
      const batchAttempts = 25_000n;
      const shellForwardState = await snapshot(await updateActionEvents(), procStructBytes);
      ensure(shellForwardState.cpu.position.cycles === C, "shell pre-input forward sample is not at the shell checkpoint", { C, actual: shellForwardState.cpu.position.cycles });
      let previousRunSample = { cycle: C, owner: initialOwner, state: shellForwardState };
      let runCalls = 0;
      let commandStop = null;
      const maxCalls = 6000;

      // Stop on an actual supervisor external interrupt when possible. The filter
      // adds no breakpoint/watch trace event, so the resulting range is eligible
      // for protocol replay (unlike a swtch breakpoint, rejected at worker.js
      // 2510-2520). If no external-interrupt filter stop occurs, a real event in a
      // bounded run interval is still captured and its actual stop boundary is
      // retained, with that coarser boundary stated explicitly.
      for (let i = 0; i < maxCalls; i++) {
        runCalls++;
        const priorSample = previousRunSample;
        const priorCycle = BigInt(priorSample.cycle);
        const stop = await ok("run", { budget: batchAttempts, maxBatches: 1, untilOutput: "\n$ " });
        const observedEvents = await updateActionEvents();
        const currentState = await snapshot(observedEvents, procStructBytes);
        const { cpu, processes, output } = currentState;
        const nowCycle = BigInt(cpu.position.cycles);
        const ownerProc = processes.active.find((p) => p.ownedByHart0) || null;
        const nowOwner = ownerProc ? { pid: ownerProc.pid, name: ownerProc.name, proc: processes.cpu.currentProc } : null;
        const newInterrupts = observedEvents.filter((e) => e.kind === "trap" && e.interrupt === true && BigInt(e.after) > priorCycle && BigInt(e.after) <= nowCycle);
        const trapFiltered = stop.reason === "trap_filter";
        if (!boundarySamples.interrupt && trapFiltered) {
          const actual = newInterrupts.find((e) => e.code === 9);
          ensure(actual, "trap_filter stopped without a matching observed supervisor external interrupt event", { stop, newInterrupts, trace: trace.slice(-8) });
          ensure(actual.after === cpu.position.cycles, "external-interrupt trap stop is not at the observed interrupt after-boundary", { stop, event: actual, cpu: cpu.position });
          boundarySamples.interrupt = {
            event: actual,
            before: { status: "unavailable", cycle: actual.before,
              reason: "protocol exposes trap_filter after entry and event oldPc/cycle, but no forward CPU/RAM stop immediately before interrupt entry" },
            after: { cycle: cpu.position.cycles, state: currentState, precision: "exact trap_filter stop after observed interrupt entry" },
          };
          await ok("trapFilter", { clear: true });
        } else if (!boundarySamples.interrupt && newInterrupts.length) {
          const actual = newInterrupts[0];
          boundarySamples.interrupt = {
            event: actual,
            before: { status: "unavailable", cycle: actual.before,
              reason: "no forward pre-interrupt state stop; only event oldPc/cycle is exposed" },
            after: { cycle: cpu.position.cycles, state: currentState,
              precision: "run stop after chunk containing interrupt, not interrupt instruction boundary" },
          };
          await ok("trapFilter", { clear: true });
        }

        if (!boundarySamples.contextSwitch && priorSample.owner && nowOwner && priorSample.owner.pid !== nowOwner.pid) {
          boundarySamples.contextSwitch = {
            details: {
              observedTransfer: "hart-0 process ownership changed between consecutive real run stops",
              previous: { cycle: priorSample.cycle, ...priorSample.owner },
              current: { cycle: cpu.position.cycles, ...nowOwner },
              evidenceLimit: "process ownership changed across this exact pair of adjacent stops; protocol has no explicit swtch event/instruction trace",
            },
            before: priorSample,
            after: { cycle: cpu.position.cycles, owner: nowOwner, state: currentState },
          };
        }

        const completedWrites = observedEvents.filter((e) => e.kind === "disk_done" && e.direction === "write" && BigInt(e.after) > priorCycle && BigInt(e.after) <= nowCycle);
        if (!boundarySamples.diskWrite && completedWrites.length) {
          const done = completedWrites[0];
          const request = [...observedEvents].reverse().find((e) => e.kind === "disk_req" && e.direction === "write" &&
            BigInt(e.seq) < BigInt(done.seq) && e.sector === done.sector && e.length === done.length);
          ensure(request, "completed write at the sampled boundary lacks a preceding matching actual disk_req", done);
          ensure(BigInt(done.before) >= priorCycle && BigInt(done.after) <= nowCycle,
            "disk completion does not lie inside the retained pair of run stops", { beforeStop: priorSample.cycle, afterStop: cpu.position.cycles, done });
          boundarySamples.diskWrite = {
            details: {
              precision: "completed disk write bracketed by adjacent real run stops; after state is sampled at chunk stop, not device instruction",
              request, completed: done,
              chunkBefore: priorSample.cycle, chunkAfter: cpu.position.cycles,
            },
            before: priorSample,
            after: { cycle: cpu.position.cycles, owner: nowOwner, state: currentState },
          };
        }

        trace.push({
          call: runCalls, reason: stop.reason, previousCycle: priorSample.cycle,
          cycle: cpu.position.cycles, owner: nowOwner, interrupts: newInterrupts.slice(0, 3),
          completedWrites: completedWrites.slice(0, 3), outputLength: output.length,
        });
        previousRunSample = { cycle: cpu.position.cycles, owner: nowOwner, state: currentState };
        const text = asText(output.bytesHex);
        if (text.slice(initialOutputBytes).includes("\n$ ")) {
          commandStop = stop;
          break;
        }
      }
      await ok("trapFilter", { clear: true });
      ensure(commandStop !== null, "bounded real-guest command did not reach a fresh prompt", { runCalls, tail: trace.slice(-20), outputTail: asText((await currentOutput()).bytesHex).slice(-500) });
      const forwardOutput = await currentOutput();
      const forwardText = asText(forwardOutput.bytesHex);
      ensure(forwardText.slice(initialOutputBytes).includes("echo hello > replay-boundary"), "real guest did not echo the submitted command", forwardText.slice(initialOutputBytes));
      ensure(/\n\$ $/.test(forwardText), "real guest command did not return a shell prompt", forwardText.slice(-400));
      const mainCommandBoundary = await snapshot(actionEvents, procStructBytes);
      const F = mainCommandBoundary.cpu.position.cycles;
      ensure(BigInt(F) > BigInt(C), "real guest command did not advance beyond its shell checkpoint", { C, F });
      ensure(boundarySamples.interrupt, "no actual interrupt boundary was captured", { eventCursor, trace: trace.slice(-30), actionEvents: actionEvents.slice(-30) });
      ensure(boundarySamples.contextSwitch, "no adjacent real run-stop hart process-owner transition was captured", {
        initialOwner, trace: trace.slice(-60), processSource: "worker.js decodeProcesses/inspect processes",
      });
      ensure(boundarySamples.diskWrite, "no completed disk write was bracketed by adjacent real run stops", { eventCursor, trace: trace.slice(-30), actionEvents: actionEvents.slice(-30) });
      const replayTargets = [
        { name: "interrupt-after", sample: boundarySamples.interrupt.after },
        { name: "context-switch-before", sample: boundarySamples.contextSwitch.before },
        { name: "context-switch-after", sample: boundarySamples.contextSwitch.after },
        { name: "disk-write-before", sample: boundarySamples.diskWrite.before },
        { name: "disk-write-after", sample: boundarySamples.diskWrite.after },
      ];
      for (const { name, sample } of replayTargets)
        ensure(BigInt(sample.cycle) > BigInt(C) && BigInt(sample.cycle) < BigInt(F), `${name} stop is not inside the recorded command history`, { C, F, sample: { cycle: sample.cycle } });
      const diskBoundaryEvent = boundarySamples.diskWrite.details.completed;
      const expectedDiskOffset = Number(BigInt(diskBoundaryEvent.sector) * 512n);
      const expectedDiskLength = Number(BigInt(diskBoundaryEvent.length));
      const expectedDiskSample = boundarySamples.diskWrite.after.state.diskRanges.find((entry) => Number(BigInt(entry.offset)) === expectedDiskOffset);
      ensure(expectedDiskSample && expectedDiskSample.length === expectedDiskLength &&
        typeof expectedDiskSample.bytesHex === "string" && expectedDiskSample.bytesHex.length === expectedDiskLength * 2 && /^[0-9a-f]+$/i.test(expectedDiskSample.bytesHex),
        "disk-write after boundary lacks nonempty validated bytes for the actual completed-write sector range",
        { event: diskBoundaryEvent, ranges: boundarySamples.diskWrite.after.state.diskRanges });

      // Run real guest binaries after the evidence boundaries to age their
      // checkpoints out of the small ring. This ensures each later seek must
      // execute from an earlier checkpoint/reset baseline rather than merely
      // loading the boundary's own checkpoint.
      const runGuestCommand = async (text, requiredOutput, label) => {
        const start = (await currentOutput()).length;
        await ok("input", { text: `${text}\n` });
        for (let i = 0; i < 1000; i++) {
          const stop = await ok("run", { budget: batchAttempts, maxBatches: 1, untilOutput: "\n$ " });
          const out = await currentOutput();
          const added = asText(out.bytesHex).slice(start);
          if (added.includes("\n$ ")) {
            ensure(added.includes(requiredOutput), `${label}: expected output missing from real guest`, { added: added.slice(-500), stop });
            return { stop, output: added, position: out.position };
          }
        }
        throw new Error(`${label}: real guest command did not return to prompt within 1000 bounded runs`);
      };
      const catResult = await runGuestCommand("cat replay-boundary", "hello", "real cat readback");
      const evictionCommands = [];
      for (let i = 0; i < 8; i++) evictionCommands.push(await runGuestCommand(`echo replay-evict-${i}`, `replay-evict-${i}`, `checkpoint-eviction guest command ${i}`));
      const latest = await inspect("checkpoints");
      const retained = latest.retained || [];
      const unretained = replayTargets.map(({ name, sample }) => ({ name, cycle: sample.cycle, retained: retained.some((cp) => BigInt(cp.cycles) === BigInt(sample.cycle)) }));
      ensure(unretained.every((item) => !item.retained), "boundary checkpoint remained retained; cannot claim positive replay across it", { unretained, retained, checkpointInfo: latest });

      const forwardEvents = (await getEvents()).events;
      const replayResults = [];
      for (const { name, sample } of replayTargets) {
        const target = sample.cycle;
        const reply = await call("seek", { position: target });
        ensure(reply.ok === true, `${name} reverse/replay seek failed; worker may have rejected the retained event range`, {
          target, error: reply.error, sourceReference: "worker.js:2510-2520 rejects non-reproduced breakpoint/watch trace records",
        });
        const restored = reply.result;
        ensure(restored.stop?.position?.cycles === target, `${name} seek landed at a different boundary`, restored);
        ensure(BigInt(restored.restored?.replayedCycles || "0") > 0n, `${name} seek restored only a checkpoint, with no guest execution`, restored.restored);
        const fromCheckpoint = restored.restored?.fromCheckpoint;
        const fromResetBaseline = fromCheckpoint === "baseline";
        ensure(fromResetBaseline || (typeof fromCheckpoint === "string" && /^0x[0-9a-f]+$/i.test(fromCheckpoint) && BigInt(fromCheckpoint) < BigInt(target)),
          `${name} seek did not execute from an earlier checkpoint/reset baseline`, restored.restored);
        ensure(restored.restored?.verified?.includes("position") && restored.restored?.verified?.includes("output") && restored.restored?.verified?.includes("events"),
          `${name} worker replay checks were not reported`, restored.restored);
        const replay = await snapshot(actionEvents.filter((e) => BigInt(e.after) <= BigInt(target)), procStructBytes);
        ensure(replay.cpu.position.cycles === target, `${name} inspection is not at the requested matched stop`, replay.cpu.position);
        if (name === "disk-write-after") {
          const expectedOffset = Number(BigInt(boundarySamples.diskWrite.details.completed.sector) * 512n);
          const expectedLength = Number(BigInt(boundarySamples.diskWrite.details.completed.length));
          const replayDisk = replay.diskRanges.find((entry) => Number(BigInt(entry.offset)) === expectedOffset);
          ensure(replayDisk && replayDisk.length === expectedLength && typeof replayDisk.bytesHex === "string" &&
            replayDisk.bytesHex.length === expectedLength * 2 && /^[0-9a-f]+$/i.test(replayDisk.bytesHex),
            "replayed disk-write after boundary lacks nonempty validated bytes for the actual completed-write sector range",
            { event: boundarySamples.diskWrite.details.completed, ranges: replay.diskRanges });
        }
        const comparison = boundaryComparison(name, sample.state, replay);
        ensure(comparison.firstMismatch === null, `${name}: first observed forward/replay mismatch`, comparison.firstMismatch);
        if (name === "interrupt-after") {
          const uartPrefix = forwardEvents.filter((e) => e.kind === "uart_tx" && BigInt(e.before) < BigInt(target))
            .map((e) => e.byte.toString(16).padStart(2, "0")).join("");
          ensure(replay.output.bytesHex === uartPrefix, "interrupt boundary raw UART output differs independently from recorded UART-event prefix", {
            replayBytes: replay.output.length, eventDerivedBytes: uartPrefix.length / 2,
          });
        }
        replayResults.push({
          boundary: name, target, fromCheckpoint: restored.restored.fromCheckpoint,
          replayedCycles: restored.restored.replayedCycles, workerVerified: restored.restored.verified,
          forwardStop: { cycle: sample.cycle, owner: sample.owner || null }, comparison,
        });
      }

      const diskWriteEvents = actionEvents.filter((e) => e.kind === "disk_done" && e.direction === "write");
      const irqEvents = actionEvents.filter((e) => e.kind === "trap" && e.interrupt === true);
      const contextEvidence = boundarySamples.contextSwitch.details;
      worker.terminate();
      return {
        buildId, engineApiVersion: 2,
        browserGuest: {
          bootTranscript: bootText.slice(-220),
          command: "echo hello > replay-boundary",
          commandOutput: forwardText.slice(initialOutputBytes),
          catReadback: catResult.output,
          evictionGuestCommands: evictionCommands.length,
          furthestOutputBytes: latest.outputBytes,
        },
        checkpoints: { shell: C, mainCommandEnd: F, later: latest },
        actionEventCursor: eventCursor,
        observed: {
          interrupt: {
            event: boundarySamples.interrupt.event,
            before: boundarySamples.interrupt.before,
            after: { cycle: boundarySamples.interrupt.after.cycle, precision: boundarySamples.interrupt.after.precision || "exact trap_filter stop" },
          },
          processOwnershipTransition: {
            details: contextEvidence,
            before: { cycle: boundarySamples.contextSwitch.before.cycle, owner: boundarySamples.contextSwitch.before.owner },
            after: { cycle: boundarySamples.contextSwitch.after.cycle, owner: boundarySamples.contextSwitch.after.owner },
          },
          completedWrites: diskWriteEvents,
          diskBoundary: {
            details: boundarySamples.diskWrite.details,
            before: { cycle: boundarySamples.diskWrite.before.cycle, owner: boundarySamples.diskWrite.before.owner },
            after: { cycle: boundarySamples.diskWrite.after.cycle, owner: boundarySamples.diskWrite.after.owner },
            forwardSectorSample: expectedDiskSample && { offset: expectedDiskSample.offset, length: expectedDiskSample.length, bytesHexLength: expectedDiskSample.bytesHex.length },
          },
          perChunkTrace: trace,
        },
        replays: replayResults,
        coverage: {
          cpu: "nonempty 32-register CPU/CSR snapshots compared at each replayed stop",
          processState: "nonempty proc[] slot data and decoded contexts compared; raw process-structure RAM compared only when at least one valid sample exists",
          ram: "nonempty active proc[] struct bytes compared; DMA source bytes compared only with validated readable samples; used-ring bytes only count as matched when a nonempty 16-byte physical sample is available; not full RAM equivalence",
          processSwitch: "both adjacent real run-stop samples before and after the observed hart-0 owner PID transition are independently replayed and compared; transition interval is bounded by those stops, not an explicit swtch instruction event",
          disk: "both adjacent real run-stop samples bracketing the actual disk_done event are independently replayed and compared; the post-side must include exact nonempty validated bytes for the completed sector; not a full disk image or exact device-instruction stop",
          interrupt: "exact trap_filter post-entry state replayed and compared; the immediate pre-entry CPU/RAM state is explicitly unavailable (only trap oldPc/cycle are present), not claimed matched",
          devices: "only nonempty exposed device snapshots are compared; hidden device internals unavailable",
          output: "only nonempty validated raw UART byte streams are compared; interrupt output is independently checked against UART event bytes",
          events: "nonempty retained event-history prefixes compared as preserved records; worker reports replay event checks, but API exposes no independently replay-generated event stream",
          unavailable: ["immediate pre-interrupt state", "full RAM equivalence", "full disk equivalence", "unreadable DMA/used-ring samples if any", "unexposed engine/device state", "independent replay-generated event stream", "explicit context-switch event kind"],
        },
        observedInterruptCount: irqEvents.length,
        observedCompletedWriteCount: diskWriteEvents.length,
      };
    } catch (error) {
      error.message = `${error.message}\ntrace-context: ${JSON.stringify({ generation, requestCount: serial, streamedOutputBytes, workerFailure })}`;
      throw error;
    } finally {
      worker.terminate();
    }
  }, { timeoutMs, buildId: manifest.buildId, procStructBytes: metadata.kernel.structs.proc?.size }), "protocol-level Chrome replay boundary test");
  console.log("PASS protocol-level Chrome replay boundary probe");
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
