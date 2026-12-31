#!/usr/bin/env node
// Real Chrome full-state replay comparison using an independently captured
// forward reference. Run only against a fresh private API-2 build:
//   node lab/tests/replay-full-state.mjs /tmp/opencode/<private>/lab/public
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const publicRoot = process.argv[2] && resolve(process.argv[2]);
assert(publicRoot, "usage: node lab/tests/replay-full-state.mjs /tmp/opencode/<private>/lab/public");
const timeoutMs = Number(process.env.REPLAY_FULL_STATE_TIMEOUT_MS || 240_000);
const manifest = JSON.parse(await readFile(resolve(publicRoot, "assets/manifest.json"), "utf8"));
const metadata = JSON.parse(await readFile(resolve(publicRoot, "assets/metadata.json"), "utf8"));
assert.equal(manifest.engineApiVersion, 2, "private bundle must use API 2");
assert.equal(manifest.nativeBoot?.passed, true, "nativeBoot must pass");
assert.equal(manifest.nativeFixture?.passed, true, "nativeFixture must pass");
assert.equal(manifest.nativeFixture?.buildId, manifest.buildId, "native fixture evidence must bind to this build");
assert.equal(manifest.buildId, metadata.buildId, "manifest/metadata build IDs differ");
assert.equal(metadata.engineApiVersion, 2, "metadata must bind API 2");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceWorker = await readFile(resolve(publicRoot, "../worker/worker.js"));
const publishedWorker = await readFile(resolve(publicRoot, "worker/worker.js"));
assert.equal(sha256(sourceWorker), sha256(publishedWorker), "built worker differs from private source");

// Exercise the exact comparator implementation in worker.js with a pure,
// deterministic mismatch fixture. No guest bytes or public mutation hook.
const workerText = sourceWorker.toString("utf8");
const comparatorMatch = workerText.match(/^function firstByteDifference\(expected, actual, component, base = 0\) \{[\s\S]*?^\}/m);
assert(comparatorMatch, "production firstByteDifference comparator was not found");
const firstByteDifference = new Function(`${comparatorMatch[0]}; return firstByteDifference;`)();
const negative = firstByteDifference(new Uint8Array([0x11, 0x22, 0x33]), new Uint8Array([0x11, 0x99, 0x33]), "fixture");
assert.deepEqual(negative, {
  component: "fixture", location: "byte+0x1", expected: 0x22, actual: 0x99,
}, "negative comparator fixture must report the first differing byte");

const mime = {
  ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm",
  ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream",
};
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const path = resolve(publicRoot, pathname === "/" ? "index.html" : `.${pathname}`);
    assert(path === publicRoot || path.startsWith(publicRoot + sep), "static path escaped private public root");
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(path));
  } catch {
    if (!res.headersSent) res.writeHead(404);
    if (!res.writableEnded) res.end("not found");
  }
});

let browser;
try {
  await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    headless: true, args: ["--no-sandbox"],
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.__fullStateTrace = { requests: [], replies: [], errors: [] };
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        window.__fullStateWorker = this;
        this.addEventListener("message", ({ data }) => {
          if (data?.type === "reply" && data.requestId) {
            const request = window.__fullStateTrace.requests.find((r) => r.requestId === data.requestId);
            if (request?.type === "hello" && window.__fullStateHello === undefined) {
              window.__fullStateHello = data;
            } else {
              window.__fullStateTrace.replies.push({
                requestId: data.requestId, ok: data.ok, error: data.error || null,
              });
            }
          }
        });
        this.addEventListener("error", (event) => window.__fullStateTrace.errors.push(event.message));
      }
      postMessage(message, ...rest) {
        if (message?.type) window.__fullStateTrace.requests.push({
          type: message.type, requestId: message.requestId,
        });
        return super.postMessage(message, ...rest);
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: timeoutMs });
  await page.waitForFunction(() => document.querySelector("#buildLabel")?.textContent.includes("build "), null, { timeout: timeoutMs });
  const hello = await page.evaluate(() => {
    return window.__fullStateHello;
  });
  assert.equal(hello?.ok, true, "real UI worker hello failed");
  assert.equal(hello.buildId, manifest.buildId, "worker hello build ID differs from generated manifest");
  assert.equal(hello.result.engineApiVersion, manifest.engineApiVersion, "worker hello API differs from generated manifest");

  const request = async (type, args = {}) => page.evaluate(({ type, args, id }) => new Promise((resolve, reject) => {
    const worker = window.__fullStateWorker;
    if (!worker) return reject(new Error("actual workbench Worker is unavailable"));
    const timer = setTimeout(() => reject(new Error(`${type} request timed out`)), 180_000);
    const handler = ({ data }) => {
      if (data?.type !== "reply" || data.requestId !== id) return;
      clearTimeout(timer);
      worker.removeEventListener("message", handler);
      resolve(data);
    };
    worker.addEventListener("message", handler);
    worker.postMessage({ type, args, requestId: id });
  }), { type, args, id: `full-state-${Date.now()}-${Math.random().toString(16).slice(2)}` });

  const runGuest = async (command, output) => {
    await page.locator("#terminalInput").fill(command);
    await page.locator("#terminalForm button[type=submit]").click();
    await page.locator("#btnRun").click();
    await page.waitForFunction((expected) => {
      const text = document.querySelector("#terminal")?.textContent || "";
      return text.endsWith(`${expected}\n$ `) || text.endsWith(`${expected}\r\n$ `);
    }, output, { timeout: timeoutMs });
  };

  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: timeoutMs });
  await runGuest("echo initial-forward", "initial-forward");

  // Follow the real replay-boundary probe's bounded guest journey: one shell
  // redirection causes process ownership changes and a completed disk write,
  // while the trap filter records a real external interrupt. Keep one explicit
  // checkpoint before input so the later seek must replay across all of them.
  const checkpointConfig = await request("checkpoint", {
    config: { checkpointInterval: "0x100000000000", maxCheckpoints: 4 },
  });
  assert.equal(checkpointConfig.ok, true, JSON.stringify(checkpointConfig.error));
  const shellCheckpoint = await request("checkpoint", { create: true });
  assert.equal(shellCheckpoint.ok, true, JSON.stringify(shellCheckpoint.error));
  const replayStart = BigInt(shellCheckpoint.result.cycles);
  const eventCursorReply = await request("inspect", { kind: "events", limit: 1 });
  assert.equal(eventCursorReply.ok, true, JSON.stringify(eventCursorReply.error));
  let eventCursor = BigInt(eventCursorReply.result.retainedRange.lastSeq || "0x0");
  const processReply = await request("inspect", { kind: "processes" });
  assert.equal(processReply.ok, true, JSON.stringify(processReply.error));
  const initialOwner = processReply.result.active.find((p) => p.ownedByHart0) || null;

  const command = "echo forward-reference > replay-full-state-boundary";
  const initialOutputReply = await request("inspect", { kind: "output" });
  assert.equal(initialOutputReply.ok, true, JSON.stringify(initialOutputReply.error));
  const initialOutputLength = initialOutputReply.result.length;
  const filterReply = await request("trapFilter", { cause: "9", privMask: 0xf });
  assert.equal(filterReply.ok, true, JSON.stringify(filterReply.error));
  const inputReply = await request("input", { text: `${command}\n` });
  assert.equal(inputReply.ok, true, JSON.stringify(inputReply.error));

  const cycleValue = (value) => BigInt(value);
  const sampled = { interrupt: null, ownership: null, diskWrite: null };
  const journeyEvents = [];
  let previous = { cycle: replayStart, owner: initialOwner };
  let targetOutput;
  const maxBatches = 6000;
  for (let batch = 0; batch < maxBatches; batch++) {
    const ran = await request("run", { budget: "0x61a8", maxBatches: 1 });
    assert.equal(ran.ok, true, JSON.stringify(ran.error));
    const [cpuReply, eventsReply, processesNow, outputReply] = await Promise.all([
      request("inspect", { kind: "cpu" }),
      request("inspect", {
        kind: "events", sinceSeq: `0x${eventCursor.toString(16)}`, limit: 100_000,
      }),
      request("inspect", { kind: "processes" }),
      request("inspect", { kind: "output" }),
    ]);
    for (const reply of [cpuReply, eventsReply, processesNow, outputReply])
      assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const now = cycleValue(cpuReply.result.position.cycles);
    const owner = processesNow.result.active.find((p) => p.ownedByHart0);
    assert(BigInt(eventsReply.result.retainedRange.droppedBefore) <= eventCursor,
      "event history dropped unseen events (compaction outran incremental fetch)");
    journeyEvents.push(...eventsReply.result.events);
    if (eventsReply.result.events.length)
      eventCursor = BigInt(eventsReply.result.events.at(-1).seq);
    const events = journeyEvents;
    const inChunk = (event) => BigInt(event.after) > previous.cycle && BigInt(event.after) <= now;

    if (!sampled.interrupt) {
      const interrupt = events.find((event) => event.kind === "trap" &&
        event.interrupt === true && event.code === 9 && inChunk(event));
      if (interrupt) sampled.interrupt = interrupt;
    }
    if (!sampled.ownership && previous.owner && owner && previous.owner.pid !== owner.pid) {
      sampled.ownership = {
        beforeCycle: previous.cycle,
        beforePid: previous.owner.pid,
        afterCycle: now,
        afterPid: owner.pid,
        evidence: "hart-0 ownership differed at adjacent real worker run/inspect stops; no explicit swtch event is exposed",
      };
    }
    if (!sampled.diskWrite) {
      const completed = events.find((event) => event.kind === "disk_done" &&
        event.direction === "write" && inChunk(event));
      if (completed) {
        const requestEvent = [...events].reverse().find((event) => event.kind === "disk_req" &&
          event.direction === "write" && BigInt(event.seq) < BigInt(completed.seq) &&
          event.sector === completed.sector && event.length === completed.length);
        assert(requestEvent, "completed disk write has no preceding matching observed disk_req");
        sampled.diskWrite = { request: requestEvent, completed };
      }
    }

    const outputText = Buffer.from(outputReply.result.bytesHex, "hex").toString("latin1");
    if (outputReply.result.length > initialOutputLength &&
        /(?:^|\r?\n)\$ $/.test(outputText) &&
        outputText.includes(command)) {
      targetOutput = outputReply.result;
      break;
    }
    previous = { cycle: now, owner };
  }
  const clearFilter = await request("trapFilter", { clear: true });
  assert.equal(clearFilter.ok, true, JSON.stringify(clearFilter.error));
  assert(targetOutput, `bounded real guest command did not return to a prompt within ${maxBatches} batches`);
  assert(sampled.interrupt, "journey did not observe a real supervisor external interrupt (cause 9)");
  assert(sampled.ownership, "journey did not observe a hart-0 process ownership transition");
  assert(sampled.diskWrite, "journey did not observe a completed disk write");
  const targetCycle = BigInt(targetOutput.position.cycles);
  assert(targetCycle > replayStart, "real guest journey did not advance beyond its pre-input checkpoint");
  assert(BigInt(sampled.interrupt.before) > replayStart && BigInt(sampled.interrupt.after) < targetCycle,
    "interrupt was not strictly between replay start and independently captured target");
  assert(sampled.ownership.beforeCycle > replayStart && sampled.ownership.afterCycle < targetCycle,
    "ownership transition was not strictly between replay start and target stops");
  assert(BigInt(sampled.diskWrite.completed.before) > replayStart &&
    BigInt(sampled.diskWrite.completed.after) < targetCycle,
  "completed disk write was not strictly between replay start and independently captured target");

  // Capture the independently observed forward reference only after the real
  // guest has completed the command and all three transitions are behind it.
  const captured = await request("inspect", { kind: "replay_reference", action: "capture" });
  assert.equal(captured.ok, true, JSON.stringify(captured.error));
  assert.equal(captured.result.captured, true);
  assert(captured.result.retainedBytes >= 128 * 1024 * 1024, "reference must retain a full guest RAM copy plus disk/state");
  const referencePosition = captured.result.position;
  assert.equal(referencePosition, targetOutput.position.cycles, "forward reference was not captured at the completed-command stop");
  const forwardRun = await request("run", { budget: "0x100000" });
  assert.equal(forwardRun.ok, true, JSON.stringify(forwardRun.error));
  const advanced = await request("inspect", { kind: "cpu" });
  assert(BigInt(advanced.result.position.cycles) > BigInt(referencePosition), "forward guest did not advance beyond reference");

  // Evict all intermediate checkpoints so replay must start from the pinned
  // reset baseline (cycle 0), guaranteeing it begins strictly before every
  // observed interrupt, ownership transition, and disk write.
  const evictConfig = await request("checkpoint", { config: { maxCheckpoints: 1 } });
  assert.equal(evictConfig.ok, true, JSON.stringify(evictConfig.error));

  const restored = await request("seek", { position: referencePosition });
  assert.equal(restored.ok, true, JSON.stringify({ error: restored.error, referencePosition, advanced: advanced.result.position }));
  assert(BigInt(restored.result.restored.replayedCycles) > 0n, "full-state seek did not replay a nonzero cycle range");
  assert.equal(restored.result.restored.fullStateComparison.status, "matched", JSON.stringify(restored.result.restored.fullStateComparison));
  assert.deepEqual(restored.result.restored.fullStateComparison.compared, [
    "cpu-csrs-reservation", "ram", "disk", "devices/pending-queues", "output", "events",
  ]);
  const fromCheckpoint = restored.result.restored.fromCheckpoint;
  const replayStartedAt = fromCheckpoint === "baseline"
    ? 0n
    : BigInt(`0x${String(fromCheckpoint).replace(/^0x/i, "")}`);
  assert(replayStartedAt <= replayStart, "full-state replay began after the pre-journey checkpoint");
  assert(replayStartedAt < BigInt(sampled.interrupt.before) &&
    BigInt(referencePosition) > BigInt(sampled.interrupt.after),
  "full-state replay did not cross the observed interrupt");
  assert(replayStartedAt < sampled.ownership.beforeCycle &&
    BigInt(referencePosition) > sampled.ownership.afterCycle,
  "full-state replay did not bracket the observed ownership transition");
  assert(replayStartedAt < BigInt(sampled.diskWrite.completed.before) &&
    BigInt(referencePosition) > BigInt(sampled.diskWrite.completed.after),
  "full-state replay did not cross the completed disk write");
  assert.equal(restored.position.cycles, referencePosition, "worker reply position does not equal captured boundary");

  // Reset invalidates the reference. A baseline seek can succeed but must not
  // advertise any full-state comparison when no forward reference exists.
  const reset = await request("reset", { confirmed: true });
  assert.equal(reset.ok, true, JSON.stringify(reset.error));
  const noReferenceSeek = await request("seek", { position: reset.result.position.cycles });
  assert.equal(noReferenceSeek.ok, true, JSON.stringify(noReferenceSeek.error));
  assert.equal(noReferenceSeek.result.restored.fullStateComparison.status, "unavailable");
  assert(!noReferenceSeek.result.restored.verified.includes("ram"));
  assert(!noReferenceSeek.result.restored.verified.includes("disk"));

  assert.deepEqual(await page.evaluate(() => window.__fullStateTrace.errors), [], "browser Worker reported errors");

  const summary = {
    buildId: manifest.buildId,
    engineApiVersion: manifest.engineApiVersion,
    workerSha256: sha256(publishedWorker),
    chrome: browser.version(),
    workerHello: { buildId: hello.buildId, engineApiVersion: hello.result.engineApiVersion },
    noReference: {
      position: reset.result.position.cycles,
      replayedCycles: noReferenceSeek.result.restored.replayedCycles,
      status: noReferenceSeek.result.restored.fullStateComparison.status,
      verified: noReferenceSeek.result.restored.verified,
    },
    forwardReference: captured.result,
    advancedPosition: advanced.result.position.cycles,
    fullStateReplay: {
      target: referencePosition,
      replayStartedAt: `0x${replayStartedAt.toString(16)}`,
      replayedCycles: restored.result.restored.replayedCycles,
      comparison: restored.result.restored.fullStateComparison,
      verified: restored.result.restored.verified,
      crossed: {
        interrupt: { before: sampled.interrupt.before, after: sampled.interrupt.after, cause: sampled.interrupt.code },
        processOwnership: {
          ...sampled.ownership,
          beforeCycle: `0x${sampled.ownership.beforeCycle.toString(16)}`,
          afterCycle: `0x${sampled.ownership.afterCycle.toString(16)}`,
        },
        completedDiskWrite: {
          before: sampled.diskWrite.completed.before,
          after: sampled.diskWrite.completed.after,
          sector: sampled.diskWrite.completed.sector,
          length: sampled.diskWrite.completed.length,
        },
      },
      limitations: [
        "context switch is established by different hart-0 process owners at adjacent observed stops, not an explicit swtch instruction event",
        "one captured target spans all three observed transitions; this is not three separately captured boundary snapshots",
        "full-state comparator excludes transient TLB/cache/debugger state",
      ],
    },
    negativeComparator: negative,
    nativeBoot: manifest.nativeBoot.passed,
    nativeFixture: manifest.nativeFixture.passed,
  };
  const summaryJson = JSON.stringify(summary, null, 2);
  console.log("PASS full-state replay reference Chrome guest test");
  console.log(summaryJson);
} finally {
  await browser?.close();
  server.close();
}
