#!/usr/bin/env node
// Repeatable browser/guest checks for non-destructive seek, cancellation, and
// rollback. Never reads or writes shared lab/public assets.
//
// Prepare an isolated API 2 bundle under /tmp/opencode (copy lab/public and
// replace only the copy's worker/engine/metadata/manifest), then run:
//   node lab/tests/seek-rollback.mjs /tmp/opencode/seek-rollback-private/public
//
// Env:
//   CHROME_BIN                     Chrome/Chromium executable (default /usr/bin/google-chrome)
//   SEEK_ROLLBACK_TIMEOUT_MS       Per-request timeout (default 180000)

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const rootArg = process.argv[2];
if (!rootArg || rootArg === "-h" || rootArg === "--help") {
  console.error("Usage: node lab/tests/seek-rollback.mjs /path/to/isolated/public");
  process.exit(rootArg ? 0 : 2);
}
if (process.argv.length > 3) {
  console.error("Usage: node lab/tests/seek-rollback.mjs /path/to/isolated/public");
  process.exit(2);
}

const root = resolve(rootArg);
const timeoutMs = Number(process.env.SEEK_ROLLBACK_TIMEOUT_MS || 180_000);
assert.ok(existsSync(resolve(root, "worker/worker.js")), `worker not found under ${root}`);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.engineApiVersion, 2, "isolated bundle must expose engine API 2");
assert.equal(manifest.nativeBoot?.passed, true, "isolated bundle nativeBoot gate must have passed");
const meta = JSON.parse(await readFile(resolve(root, "assets/metadata.json"), "utf8"));
assert.equal(meta.buildId, manifest.buildId, "isolated metadata buildId must match manifest");

const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".img": "application/octet-stream",
  ".bin": "application/octet-stream",
};
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const reqPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const path = resolve(root, `.${reqPath}`);
    assert(path === root || path.startsWith(root + sep), "path escaped isolated public root");
    const body = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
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
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  const { port } = server.address();
  const executablePath = process.env.CHROME_BIN || "/usr/bin/google-chrome";
  browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  console.log(
    `isolatedRoot=${root} manifestBuildId=${manifest.buildId} engineApiVersion=${manifest.engineApiVersion} chrome=${browser.version()}`,
  );
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load", timeout: timeoutMs });

  const result = await deadline(page.evaluate(async ({ timeoutMs, manifest }) => {
    const check = (condition, message) => {
      if (!condition) throw new Error(message);
    };
    const worker = new Worker("./worker/worker.js", { type: "module" });
    let serial = 0;
    let generation = 0;
    let streamOutput = "";
    worker.onmessage = ({ data }) => {
      if (data.type === "output" && data.bytesHex) {
        const bytes = data.bytesHex.match(/../g) || [];
        streamOutput += bytes.map((byte) => String.fromCharCode(parseInt(byte, 16))).join("");
      }
      if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation;
    };
    const call = (type, args = {}, limit = timeoutMs) => new Promise((resolve, reject) => {
      const requestId = `seek-test-${++serial}`;
      const timer = setTimeout(() => reject(new Error(`${type} reply timed out after ${limit}ms`)), limit);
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
      return { reply, result: reply.result };
    };
    const requirePattern = (text, re, label) => {
      check(re.test(text), `${label} missing from guest UART output: ${JSON.stringify(text)}`);
    };
    const compareState = (before, after, label) => {
      for (const key of Object.keys(before)) {
        const a = JSON.stringify(before[key]);
        const b = JSON.stringify(after[key]);
        if (a !== b) throw new Error(`${label}: ${key} changed after failed seek (${a.length} vs ${b.length} bytes)`);
      }
    };
    const expectMemory = (sample, label, expected) => {
      check(sample && typeof sample === "object", `${label} missing`);
      check(sample.readOnly === true, `${label} not read-only`);
      check(sample.kind === expected.kind, `${label} kind ${sample.kind} != ${expected.kind}`);
      check(sample.length === expected.length, `${label} length ${sample.length} != ${expected.length}`);
      if (expected.kind === "physical") {
        check(sample.pa === expected.pa, `${label} pa ${sample.pa} != ${expected.pa}`);
        check(sample.available === true, `${label} unavailable: ${JSON.stringify(sample)}`);
      }
      if (expected.kind === "disk") {
        check(sample.offset === expected.offset, `${label} offset ${sample.offset} != ${expected.offset}`);
        check(sample.available !== false, `${label} unavailable: ${JSON.stringify(sample)}`);
      }
      check(typeof sample.bytesHex === "string" && sample.bytesHex.length === expected.length * 2, `${label} bytesHex length invalid`);
      check(/^[0-9a-f]+$/.test(sample.bytesHex), `${label} bytesHex not lowercase hex`);
      return sample;
    };
    const captureState = async () => {
      const text = expectMemory((await ok("inspect", { kind: "memory", pa: "0x80000000", length: 64 })).result,
        "ram.text", { kind: "physical", pa: "0x80000000", length: 64 });
      const ram = expectMemory((await ok("inspect", { kind: "memory", pa: "0x80100000", length: 256 })).result,
        "ram.sample", { kind: "physical", pa: "0x80100000", length: 256 });
      const disk0 = expectMemory((await ok("inspect", { kind: "memory", memKind: "disk", offset: 0, length: 512 })).result,
        "disk.block0", { kind: "disk", offset: "0x0", length: 512 });
      const disk1 = expectMemory((await ok("inspect", { kind: "memory", memKind: "disk", offset: 4096, length: 512 })).result,
        "disk.block4", { kind: "disk", offset: "0x1000", length: 512 });
      return {
        snapshot: (await ok("inspect", { kind: "snapshot", eventLimit: 2000 })).result,
        events: (await ok("inspect", { kind: "events", limit: 100000 })).result,
        output: (await ok("inspect", { kind: "output" })).result,
        breakpoints: (await ok("breakpoint", { action: "list" })).result,
        watches: (await ok("watch", { action: "list" })).result,
        text,
        ram,
        disk0,
        disk1,
      };
    };
    const cancelSeek = async (position, waitMs = 25) => {
      const outputBefore = streamOutput;
      const started = performance.now();
      const seekPromise = call("seek", { position }, timeoutMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      const pauseStarted = performance.now();
      const pausePromise = call("pause", {}, 60_000);
      const [seekReply, pauseReply] = await Promise.all([seekPromise, pausePromise]);
      return {
        seekReply,
        pauseReply,
        seekMs: Math.round(performance.now() - started),
        pauseMs: Math.round(performance.now() - pauseStarted),
        streamChanged: streamOutput !== outputBefore,
      };
    };

    const hello = (await ok("hello")).result;
    check(hello.buildId === manifest.buildId, `worker hello buildId ${hello.buildId} != manifest ${manifest.buildId}`);
    check(hello.engineApiVersion === manifest.engineApiVersion, `worker hello engineApiVersion ${hello.engineApiVersion} != manifest ${manifest.engineApiVersion}`);
    await ok("reset", { confirmed: true });
    streamOutput = "";
    const bootStarted = performance.now();
    const boot = await ok("boot", { mode: "shell", budget: 900000000n });
    const bootMs = Math.round(performance.now() - bootStarted);
    requirePattern(streamOutput, /xv6 kernel is booting/, "kernel boot banner");
    requirePattern(streamOutput, /init: starting sh/, "init shell startup");
    requirePattern(streamOutput, /\$ /, "shell prompt");
    const bootOutput = streamOutput;
    const bootCycle = boot.result.stop.position.cycles;
    const cpAtBoot = await ok("checkpoint", { info: true });
    check(cpAtBoot.result.current === bootCycle, `checkpoint current ${cpAtBoot.result.current} != boot ${bootCycle}`);
    const cpCreated = await ok("checkpoint", { create: true });
    check(cpCreated.result.cycles === bootCycle, "boot-stop checkpoint was not retained at shell boundary");
    const C = bootCycle;

    streamOutput = "";
    await ok("input", { text: "echo hello\n" });
    const echoRun = await ok("run", { budget: 300000000n, untilOutput: "$ " });
    const F = echoRun.result.position.cycles;
    const echoOutput = streamOutput;
    requirePattern(echoOutput, /^echo hello\r?\nhello\r?\n\$ /, "echo hello guest output and fresh prompt");
    check(BigInt(F) > BigInt(C), "echo run did not advance past the shell checkpoint");

    // Configure all three debugger controls only after the forward run. They
    // must survive every failed seek and the successful seek.
    await ok("breakpoint", { action: "clear-all" });
    await ok("breakpoint", { action: "set", addr: "0x80000000", image: "kernel" });
    const watchSet = await ok("watch", { action: "set", kind: "physical", addr: "0x80000000", len: 4, id: 7 });
    check(watchSet.result.watches.some((w) => w.id === 7), "watch configuration was not recorded");
    await ok("trapFilter", { cause: "8", privMask: 1 });

    const beforeF = await captureState();
    const Cb = BigInt(C);
    const Fb = BigInt(F);
    const allEvents = beforeF.events.events;
    const idleEvents = allEvents.filter((e) => e.kind === "idle" && e.noEvent === false && BigInt(e.after) > BigInt(e.before));
    const insideIdleSkip = (cycle) => idleEvents.some((e) => cycle > BigInt(e.before) && cycle <= BigInt(e.after));
    const targetCandidates = allEvents.filter((e) => {
      const before = BigInt(e.before);
      return e.kind === "uart_tx" && before > Cb && before < Fb &&
        before - Cb >= 500_000n && !insideIdleSkip(before);
    });
    check(targetCandidates.length > 0, "no suitable recorded UART boundary after the shell checkpoint");
    let targetEvent = targetCandidates[0];
    for (const e of targetCandidates) if (BigInt(e.before) > BigInt(targetEvent.before)) targetEvent = e;
    const T = targetEvent.before;
    check(BigInt(T) - Cb >= 500_000n, "chosen seek target replay range is not nonzero/long enough");

    // Invalid and unavailable targets must be rejected before any guest or
    // history mutation, and must not perform a destructive pristine reset.
    const invalidCases = [
      { label: "malformed", position: "not-a-position", detail: "invalid seek position" },
      { label: "before-reset", position: "-1", detail: "target before reset" },
      { label: "beyond-furthest", position: "0x" + (Fb + 1n).toString(16), detail: "beyond the furthest recorded position" },
    ];
    const idleCandidate = idleEvents.find((e) => BigInt(e.before) >= Cb && BigInt(e.after) < Fb);
    if (idleCandidate) {
      invalidCases.push({ label: "inside-idle-skip", position: idleCandidate.after, detail: "idle time skip" });
    }
    const invalidResults = [];
    const streamAtInvalid = streamOutput;
    for (const item of invalidCases) {
      const reply = await call("seek", { position: item.position });
      check(reply.ok === false, `${item.label}: invalid seek unexpectedly succeeded`);
      check(reply.error?.code === "restore_failed", `${item.label}: wrong error code ${JSON.stringify(reply.error)}`);
      check(reply.error?.preservedPreviousState === true, `${item.label}: preflight did not claim preserved state`);
      check(reply.error?.rollback === "not_needed", `${item.label}: rejected target attempted rollback`);
      check(String(reply.error?.detail || "").includes(item.detail), `${item.label}: unexpected detail ${reply.error?.detail}`);
      invalidResults.push({ label: item.label, detail: reply.error.detail });
    }
    check(streamOutput === streamAtInvalid, "invalid seek emitted terminal output");
    const afterInvalid = await captureState();
    compareState(beforeF, afterInvalid, "invalid seek");
    check(beforeF.snapshot.checkpoints.current === F, "current position changed by invalid seek");
    check(beforeF.snapshot.checkpoints.furthest === F, "furthest position changed by invalid seek");
    check(beforeF.snapshot.checkpoints.retained.length > 0, "checkpoint ring unexpectedly empty");

    // Cancellation mid-replay from the live position must restore the exact
    // pre-seek state (including history/future/debugger configuration).
    const cancelLive = await cancelSeek(T);
    check(cancelLive.seekReply.ok === false, "cancelled live seek unexpectedly succeeded");
    check(cancelLive.seekReply.error?.code === "restore_failed", "cancelled live seek wrong error code");
    check(cancelLive.seekReply.error?.cancelled === true, "cancelled live seek missing cancelled marker");
    check(cancelLive.seekReply.error?.cancelReason === "pause", "cancelled live seek missing pause reason");
    check(cancelLive.seekReply.error?.preservedPreviousState === true, "cancelled live seek did not preserve state");
    check(!cancelLive.seekReply.error?.rollbackFailed, `cancelled live seek rollback failed: ${cancelLive.seekReply.error?.rollbackDetail}`);
    check(String(cancelLive.seekReply.error?.detail || "").includes("cancelled by pause"), "cancelled live seek detail mismatch");
    check(cancelLive.pauseReply.ok === true && cancelLive.pauseReply.result?.seekCancelled === true, "pause reply did not report seek cancellation");
    check(cancelLive.pauseReply.result?.position?.cycles === F, "pause reply position does not match pre-seek position");
    check(cancelLive.pauseReply.position?.cycles === F, "reply top-level position does not match pre-seek position");
    check(!cancelLive.streamChanged, "cancelled live seek emitted duplicate terminal output");
    const afterCancelLive = await captureState();
    compareState(beforeF, afterCancelLive, "cancelled live seek");

    // Successful non-destructive seek into history: future checkpoints,
    // events, output bytes, and debugger config stay retained while the
    // cursor moves to T and the result advertises only genuine checks.
    const streamBeforeSeek = streamOutput;
    const seekReply = await call("seek", { position: T }, timeoutMs);
    check(seekReply.ok === true, `seek to ${T} failed: ${JSON.stringify(seekReply.error)}`);
    const seekRes = seekReply.result;
    check(seekRes.stop?.position?.cycles === T, "successful seek stopped at the wrong cycle");
    check(seekRes.stop?.reason === "restore", "successful seek stop reason is not restore");
    check(seekRes.restored?.target === T, "restored target mismatch");
    check(seekRes.restored?.fromCheckpoint === Cb.toString(16), `seek did not start from nearest checkpoint ${Cb.toString(16)}: ${seekRes.restored?.fromCheckpoint}`);
    check(BigInt(seekRes.restored?.replayedCycles || "0") >= 500_000n, "seek replay range was not nonzero");
    check(["position", "output", "events"].every((v) => seekRes.restored?.verified?.includes(v)), "seek did not report genuine position/output/events verification");
    check(seekRes.restored?.browsing === true, "seek into history did not mark browsing");
    check(Number(seekRes.restored?.futureCheckpoints) >= 1, "seek did not retain future checkpoints");
    check(streamOutput === streamBeforeSeek, "successful seek emitted duplicate terminal output");

    const afterSeek = await captureState();
    check(afterSeek.snapshot.cpu.position.cycles === T, "CPU position after seek is not target");
    check(afterSeek.snapshot.checkpoints.current === T, `checkpoint cursor after seek is ${afterSeek.snapshot.checkpoints.current}`);
    check(afterSeek.snapshot.checkpoints.furthest === F, "furthest position changed after seek");
    check(afterSeek.snapshot.checkpoints.browsing === true, "checkpoint info did not mark browsing after seek");
    check(
      JSON.stringify(afterSeek.snapshot.checkpoints.retained) === JSON.stringify(beforeF.snapshot.checkpoints.retained),
      "successful seek evicted or changed retained checkpoints",
    );
    check(afterSeek.events.total === beforeF.events.total, "successful seek mutated event history size");
    check(
      JSON.stringify(afterSeek.events.retainedRange) === JSON.stringify(beforeF.events.retainedRange),
      "successful seek changed retained event range",
    );
    check(
      JSON.stringify(afterSeek.breakpoints) === JSON.stringify(beforeF.breakpoints),
      "successful seek changed breakpoint configuration",
    );
    check(
      JSON.stringify(afterSeek.watches) === JSON.stringify(beforeF.watches),
      "successful seek changed watch configuration",
    );
    const outputPrefix = beforeF.output.bytesHex.slice(0, afterSeek.output.bytesHex.length);
    check(afterSeek.output.bytesHex === outputPrefix, "seek output is not a prefix of the retained recorded output");
    check(afterSeek.output.length === afterSeek.snapshot.checkpoints.outputBytes, "seek output cursor and checkpoint output length disagree");

    // Failure while browsing: a second replay seek is cancelled while the
    // pre-seek state is a historical reading position with a live future.
    const browsingBefore = afterSeek;
    const cancelBrowsing = await cancelSeek(T);
    check(cancelBrowsing.seekReply.ok === false, "cancelled browsing seek unexpectedly succeeded");
    check(cancelBrowsing.seekReply.error?.cancelled === true && cancelBrowsing.seekReply.error?.cancelReason === "pause", "browsing cancellation markers missing");
    check(cancelBrowsing.seekReply.error?.preservedPreviousState === true, "browsing cancellation did not preserve state");
    check(!cancelBrowsing.seekReply.error?.rollbackFailed, `browsing cancellation rollback failed: ${cancelBrowsing.seekReply.error?.rollbackDetail}`);
    check(cancelBrowsing.pauseReply.result?.position?.cycles === T, "browsing pause reply position mismatch");
    check(!cancelBrowsing.streamChanged, "browsing cancellation emitted duplicate terminal output");
    const afterCancelBrowsing = await captureState();
    compareState(browsingBefore, afterCancelBrowsing, "cancelled browsing seek");

    // Preflight failure while browsing must also leave the browsing cursor
    // and retained future byte-for-byte untouched.
    const invalidBrowsingReply = await call("seek", { position: "0x" + (Fb + 1n).toString(16) });
    check(invalidBrowsingReply.ok === false, "invalid browsing seek unexpectedly succeeded");
    check(invalidBrowsingReply.error?.rollback === "not_needed", "invalid browsing seek attempted rollback");
    check(invalidBrowsingReply.error?.preservedPreviousState === true, "invalid browsing seek did not preserve state");
    const afterInvalidBrowsing = await captureState();
    compareState(browsingBefore, afterInvalidBrowsing, "invalid browsing seek");
    check(afterInvalidBrowsing.snapshot.checkpoints.current === T, "browsing invalid seek changed current position");
    check(afterInvalidBrowsing.snapshot.checkpoints.browsing === true, "browsing invalid seek cleared browsing");
    check(afterInvalidBrowsing.snapshot.checkpoints.furthest === F, "browsing invalid seek changed furthest");

    worker.terminate();
    return {
      workerHello: { buildId: hello.buildId, engineApiVersion: hello.engineApiVersion, schemaVersion: hello.schemaVersion },
      buildId: manifest.buildId,
      bootSeconds: Number((bootMs / 1000).toFixed(3)),
      bootCycle,
      checkpointCycle: C,
      furthestCycle: F,
      guestOutput: { boot: bootOutput, echo: echoOutput },
      invalidTargets: invalidResults,
      cancellation: {
        live: {
          error: cancelLive.seekReply.error,
          pauseMs: cancelLive.pauseMs,
          seekMs: cancelLive.seekMs,
          preserved: true,
        },
        browsing: {
          error: cancelBrowsing.seekReply.error,
          pauseMs: cancelBrowsing.pauseMs,
          seekMs: cancelBrowsing.seekMs,
          preserved: true,
          position: T,
        },
      },
      successfulSeek: {
        target: T,
        replayedCycles: seekRes.restored.replayedCycles,
        fromCheckpoint: seekRes.restored.fromCheckpoint,
        verified: seekRes.restored.verified,
        retainedCheckpoints: seekRes.restored.retainedCheckpoints,
        futureCheckpoints: seekRes.restored.futureCheckpoints,
        browsing: seekRes.restored.browsing,
        outputBytes: afterSeek.output.length,
        retainedEvents: afterSeek.events.total,
        retainedEventRange: afterSeek.events.retainedRange,
        checkpointsRetained: afterSeek.snapshot.checkpoints.retained.length,
      },
      debuggerConfig: {
        breakpoints: afterSeek.breakpoints.breakpoints,
        watches: afterSeek.watches.watches,
        trapFilter: { cause: "8", privMask: 1, observedVia: "preserved worker session config (no read-only trapFilter list API)" },
      },
      preservedChecks: {
        invalid: true,
        cancelledLive: true,
        cancelledBrowsing: true,
        invalidBrowsing: true,
      },
    };
  }, { timeoutMs, manifest: { buildId: manifest.buildId, engineApiVersion: manifest.engineApiVersion } }), "browser seek/rollback test");
  console.log("PASS browser seek/rollback real guest checks");
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  server.close();
}
