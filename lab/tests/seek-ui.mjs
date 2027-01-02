#!/usr/bin/env node
// Runs the actual workbench UI against a private, normal API-2 public bundle.
// The private source-copy pipeline emits app.js, worker, assets and manifest;
// its real build identity and native gate evidence are asserted below.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const privatePublic = process.argv[2] && resolve(process.argv[2]);
assert(privatePublic, "usage: node lab/tests/seek-ui.mjs /tmp/opencode/<private-api2>/public");
const timeoutMs = Number(process.env.SEEK_UI_TIMEOUT_MS || 180_000);
const sourceRoot = resolve(privatePublic, "../..");
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceRoot, encoding: "utf8" }).trim();
const manifest = JSON.parse(await readFile(resolve(privatePublic, "assets/manifest.json"), "utf8"));
assert.equal(manifest.engineApiVersion, 2, "private bundle must use normal engine API 2");
assert.equal(manifest.nativeBoot?.passed, true, "nativeBoot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "nativeFixture gate must pass");
assert.equal(manifest.sourceRevision, sourceRevision, "manifest must record the requested Git source identity");
assert.equal(manifest.nativeFixture?.buildId, manifest.buildId, "native fixture evidence must bind to this build");
const workerSource = await readFile(resolve(privatePublic, "../worker/worker.js"));
const workerPublished = await readFile(resolve(privatePublic, "worker/worker.js"));
const privateApp = await readFile(resolve(privatePublic, "app.js"));
const worktreeApp = await readFile(resolve(import.meta.dirname, "../public/app.js"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(sha256(workerPublished), sha256(workerSource), "published worker must match private source worker");
assert.equal(sha256(privateApp), sha256(worktreeApp), "private build must contain the current worktree UI source");

const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const rel = pathname === "/" ? "index.html" : `.${pathname}`;
    const path = resolve(privatePublic, rel);
    const sourceRoot = privatePublic;
    assert(path === sourceRoot || path.startsWith(sourceRoot + sep), "path escaped static root");
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(path));
  } catch {
    if (!res.headersSent) res.writeHead(404);
    if (!res.writableEnded) res.end("not found");
  }
});
let browser;
try {
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.__seekUiTrace = { requests: [], replies: [], errors: [], outputHex: "" };
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ({ data }) => {
          if (data?.type === "output" && typeof data.bytesHex === "string") window.__seekUiTrace.outputHex += data.bytesHex;
          if (data?.type !== "reply" || !data.requestId) return;
          const request = window.__seekUiTrace.requests.findLast((r) => r.requestId === data.requestId);
          const result = data.result || {};
          const reply = {
            requestId: data.requestId, ok: data.ok,
            error: data.error ? {
              code: data.error.code, component: data.error.component, detail: data.error.detail || data.error.message,
              cancelled: data.error.cancelled, cancelReason: data.error.cancelReason,
              preservedPreviousState: data.error.preservedPreviousState, rollbackFailed: data.error.rollbackFailed,
              rollbackDetail: data.error.rollbackDetail,
            } : null,
            result: {
              buildId: result.buildId, engineApiVersion: result.engineApiVersion,
              stopPosition: result.stop?.position?.cycles, restoredTarget: result.restored?.target,
              replayedCycles: result.restored?.replayedCycles, verified: result.restored?.verified,
              seekCancelled: result.seekCancelled, position: result.position?.cycles,
            },
          };
          window.__seekUiTrace.replies.push(reply);
          if (request) request.finished = true;
        });
        this.addEventListener("error", (event) => window.__seekUiTrace.errors.push({ message: event.message, filename: event.filename, lineno: event.lineno }));
      }
      postMessage(message, ...rest) {
        if (message?.type) {
          const args = message.args || {};
          window.__seekUiTrace.requests.push({
            type: message.type, requestId: message.requestId, position: args.position,
            text: message.type === "input" ? args.text : undefined,
          });
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: timeoutMs });
  await page.waitForFunction(() => document.querySelector("#buildLabel")?.textContent.includes("build "), null, { timeout: timeoutMs });
  const helloEvidence = await page.evaluate(() => {
    const trace = window.__seekUiTrace;
    const request = trace.requests.find((r) => r.type === "hello");
    return request && trace.replies.find((r) => r.requestId === request.requestId);
  });
  assert.equal(helloEvidence?.ok, true, "actual UI worker hello must succeed");
  assert.equal(helloEvidence.result.buildId, manifest.buildId, "actual UI worker hello build ID must match generated manifest");
  assert.equal(helloEvidence.result.engineApiVersion, manifest.engineApiVersion, "actual UI worker hello API must match generated manifest");
  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: timeoutMs });
  await page.locator("#terminalInput").fill("echo hello");
  await page.locator("#terminalForm button[type=submit]").click();
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => /echo hello\r?\nhello\r?\n\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: timeoutMs });
  if (!(await page.locator("#btnPause").isDisabled())) {
    await page.locator("#btnPause").click();
    await page.waitForFunction(() => !document.querySelector("#btnRun")?.disabled, null, { timeout: timeoutMs });
  }
  await page.locator("#detailCpu").click();
  await page.locator('[data-cpu-tab="registers"]').click();
  const cpuLegend = page.locator('#cpuDetail .changed-legend');
  assert.match(await cpuLegend.textContent(), /saved process values remain/,
    "legacy highlights must remain separate from CPU-only comparison");
  const cpuDiff = page.locator('#cpuDetail .cpu-stop-diff');
  assert(await cpuDiff.count(), "explicit CPU-only stop comparison should render");
  assert.match(await cpuDiff.textContent(), /CPU-only stop comparison/);
  assert.doesNotMatch(await cpuDiff.textContent(), /ctx\.|tf\./,
    "CPU-only comparison must not include saved process state");
  if (process.env.CPU_DIFF_SCREENSHOT) await cpuDiff.screenshot({ path: resolve(process.env.CPU_DIFF_SCREENSHOT) });
  await page.locator("#detailInspector").click();
  await page.locator('[data-inspector="timeline"]').click();
  await page.waitForFunction(() => document.querySelector("#inspectorBody h3")?.textContent.includes("Shared timeline"), null, { timeout: timeoutMs });

  const strip = page.locator("#inspectorBody .timeline-strip");
  assert(await strip.count(), "timeline strip should be present");
  assert((await strip.locator(".timeline-event").count()) > 0, "timeline strip should render observed events");
  assert.equal(await strip.getAttribute("aria-label"), "Recent observed timeline events");
  if (process.env.SEEK_UI_SCREENSHOT) {
    await strip.scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(process.env.SEEK_UI_SCREENSHOT), fullPage: false });
  }

  const rows = await page.locator("#inspectorBody table.data tbody tr").evaluateAll((trs) => trs.map((tr) => {
    const cells = [...tr.cells].map((td) => td.textContent.trim());
    const split = cells[1]?.split("→").map((s) => s.trim());
    return { seq: cells[0], kind: cells[2], before: split?.[0], after: split?.[1], text: cells.join(" | ") };
  }).filter((row) => row.kind && row.before && row.after));
  assert(rows.length >= 2, `expected multiple real timeline boundaries, observed ${rows.length}`);
  const currentPosition = await page.locator("#positionLabel").textContent();
  const currentCycles = currentPosition.match(/position\s+([0-9]+)\s+ticks/)?.[1];
  assert(currentCycles, `could not parse actual UI position: ${currentPosition}`);
  const earlier = rows.filter((row) => BigInt(row.before) < BigInt(currentCycles));
  assert(earlier.length >= 2, "timeline has no usable earlier seek targets");
  const successfulTarget = earlier[0].before;
  const cancellationTarget = earlier.at(-1).before;
  assert(BigInt(successfulTarget) < BigInt(currentCycles), "successful seek target must be nonzero history");
  assert(BigInt(cancellationTarget) < BigInt(successfulTarget), "cancellation target must be earlier than successful target");
  const stripTargets = await strip.locator(".timeline-event").evaluateAll((buttons) => buttons
    .map((button) => ({
      position: button.dataset.position,
      seq: button.querySelector(".timeline-event-seq")?.textContent.replace(/^#/, ""),
      kind: button.querySelector(".timeline-event-kind")?.textContent,
    }))
    .filter((event) => event.position != null && event.seq && event.kind));
  const stripTarget = stripTargets
    .filter((event) => BigInt(event.position) < BigInt(currentCycles) && BigInt(event.position) > BigInt(successfulTarget))
    .sort((a, b) => BigInt(a.position) < BigInt(b.position) ? 1 : -1)[0];
  stripTarget.before = rows.find((row) => row.seq === stripTarget.seq)?.before;
  assert(stripTarget, "timeline strip should contain an earlier event boundary after the later manual-seek target");
  const beforeClickPosition = await page.locator("#positionLabel").textContent();
  const beforeSelectionRequests = await page.evaluate(() => window.__seekUiTrace.requests.length);
  const stripButton = strip.getByRole("button", {
    name: `View event ${stripTarget.seq} ${stripTarget.kind}`,
    exact: true,
  });
  await stripButton.click();
  await page.waitForSelector("#inspectorBody .timeline-event-focus");
  assert.match(await page.locator("#inspectorBody .timeline-event-focus").textContent(), new RegExp(`Event #${stripTarget.seq}`));
  assert.equal(await page.locator("#positionLabel").textContent(), beforeClickPosition, "viewing an event must not move execution");
  assert.equal(await page.locator("#inspectorBody .timeline-strip").count(), 0, "focus must hide the unrelated event strip");
  assert.equal(await page.locator("#inspectorBody table.data").count(), 0, "focus must hide unrelated event table");
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeSelectionRequests,
    "viewing an event must issue no worker request");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), `Event #${stripTarget.seq} · ${stripTarget.kind}`,
    "focus should move to the selected event heading");
  if (process.env.SEMZOOM_TIMELINE_FOCUS_SCREENSHOT) await page.screenshot({ path: resolve(process.env.SEMZOOM_TIMELINE_FOCUS_SCREENSHOT), fullPage: false });
  const beforeBackRequests = await page.evaluate(() => window.__seekUiTrace.requests.length);
  await page.getByRole("button", { name: "Back to event strip" }).click();
  await page.waitForSelector("#inspectorBody .timeline-strip");
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeBackRequests,
    "returning to the overview must issue no worker request");
  assert.equal(await page.evaluate((seq) => document.activeElement?.dataset?.seq, stripTarget.seq), stripTarget.seq,
    "Back should restore focus to the initiating event");

  await page.setViewportSize({ width: 390, height: 844 });
  const beforeMobileSelect = await page.evaluate(() => window.__seekUiTrace.requests.length);
  await page.locator(`#inspectorBody .timeline-event[data-seq="${stripTarget.seq}"]`).click();
  await page.waitForSelector("#inspectorBody .timeline-event-focus");
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeMobileSelect,
    "mobile focus selection must remain local");
  const mobileFocus = await page.locator("#inspectorBody .timeline-event-focus").evaluate((node) => ({
    clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
    heading: node.querySelector(".focus-heading")?.textContent,
  }));
  assert(mobileFocus.scrollWidth <= mobileFocus.clientWidth + 1, `focused event overflows at 390px: ${JSON.stringify(mobileFocus)}`);
  if (process.env.SEMZOOM_TIMELINE_MOBILE_SCREENSHOT) await page.screenshot({ path: resolve(process.env.SEMZOOM_TIMELINE_MOBILE_SCREENSHOT), fullPage: false });
  await page.getByRole("button", { name: "Back to event strip" }).click();
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeMobileSelect,
    "mobile Back must remain local");
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.locator(`#inspectorBody .timeline-event[data-seq="${stripTarget.seq}"]`).click();
  await page.waitForSelector("#inspectorBody .timeline-event-focus");
  const focusRestoreButton = page.getByRole("button", { name: /^Restore after / }).first();
  assert(await focusRestoreButton.count(), "focused timeline event should expose its explicit after restore");
  await focusRestoreButton.click();
  await page.waitForFunction((target) => window.__seekUiTrace.requests.some((r) => r.type === "seek" && r.position === target), stripTarget.position, { timeout: timeoutMs });
  await page.waitForFunction((target) => window.__seekUiTrace.replies.some((r) => r.result?.restoredTarget === target), stripTarget.position, { timeout: timeoutMs });
  await page.getByRole("button", { name: "Back to event strip" }).click();

  const targetInput = page.locator("#inspectorBody input[type=text]").first();
  await targetInput.fill(successfulTarget);
  await page.getByRole("button", { name: "Seek / restore boundary" }).click();
  await page.waitForFunction((target) => {
    const trace = window.__seekUiTrace;
    return trace.replies.some((r) => r.result?.restoredTarget === target || r.result?.stopPosition === target);
  }, successfulTarget, { timeout: timeoutMs });
  await page.waitForFunction((target) =>
    document.querySelector("#toast")?.textContent.startsWith(`Restored ${target}`),
  successfulTarget, { timeout: timeoutMs });
  const successful = await page.evaluate(() => {
    const trace = window.__seekUiTrace;
    const request = trace.requests.findLast((r) => r.type === "seek");
    const reply = request && trace.replies.find((r) => r.requestId === request.requestId);
    return { request, reply, position: document.querySelector("#positionLabel")?.textContent, output: document.querySelector("#terminal")?.textContent, toast: document.querySelector("#toast")?.textContent };
  });
  assert.equal(successful.reply?.ok, true, `successful UI seek reply missing/failed: ${JSON.stringify(successful)}`);
  assert.equal(successful.reply.result.stopPosition, successfulTarget);
  assert.equal(successful.reply.result.restoredTarget, successfulTarget);
  assert.match(successful.toast, new RegExp(`Restored ${successfulTarget}`), "restore toast should report the exact requested stop, not checkpoint metadata");
  assert(BigInt(successful.reply.result.replayedCycles) > 0n, "successful UI seek did not replay a nonzero cycle range");
  const displayedCycles = successful.position.match(/position\s+([0-9]+)\s+ticks/)?.[1];
  const restoredCycles = BigInt(successfulTarget);
  assert(
    displayedCycles === restoredCycles.toString(10) || displayedCycles === (restoredCycles + 1n).toString(10),
    `UI cursor should show the restored boundary or its immediately following cycle: ${successful.position}`,
  );

  const beforeCancel = await page.evaluate(() => ({
    position: document.querySelector("#positionLabel")?.textContent,
    output: document.querySelector("#terminal")?.textContent,
  }));
  await targetInput.fill(cancellationTarget);
  await page.getByRole("button", { name: "Seek / restore boundary" }).click();
  await page.waitForFunction((target) => window.__seekUiTrace.requests.some((r) => r.type === "seek" && r.position === target), cancellationTarget, { timeout: timeoutMs });
  assert.equal(await page.locator("#btnPause").isDisabled(), false, "Pause must be enabled while seek is pending");
  assert.equal(await page.locator("#btnRun").isDisabled(), true, "Run must be locked while seek is pending");
  await page.locator("#btnPause").click();
  await page.waitForFunction((target) => {
    const trace = window.__seekUiTrace;
    const req = trace.requests.findLast((r) => r.type === "seek" && r.position === target);
    return req && trace.replies.some((r) => r.requestId === req.requestId) &&
      trace.replies.some((r) => trace.requests.some((p) => p.requestId === r.requestId && p.type === "pause"));
  }, cancellationTarget, { timeout: timeoutMs });
  await page.waitForFunction(() => /seek cancelled.*state preserved/i.test(document.querySelector("#statusBadge")?.textContent || ""), null, { timeout: timeoutMs });
  const cancelled = await page.evaluate(() => {
    const trace = window.__seekUiTrace;
    const seekReq = trace.requests.findLast((r) => r.type === "seek");
    const pauseReq = trace.requests.findLast((r) => r.type === "pause");
    return {
      seekRequest: seekReq,
      seekReply: seekReq && trace.replies.find((r) => r.requestId === seekReq.requestId),
      pauseRequest: pauseReq,
      pauseReply: pauseReq && trace.replies.find((r) => r.requestId === pauseReq.requestId),
      position: document.querySelector("#positionLabel")?.textContent,
      output: document.querySelector("#terminal")?.textContent,
      status: document.querySelector("#statusBadge")?.textContent,
      toast: document.querySelector("#toast")?.textContent,
    };
  });
  assert.equal(cancelled.seekReply?.ok, false, `cancelled seek did not fail through worker API: ${JSON.stringify(cancelled)}`);
  assert.equal(cancelled.seekReply.error?.cancelled, true);
  assert.equal(cancelled.seekReply.error?.cancelReason, "pause");
  assert.equal(cancelled.seekReply.error?.preservedPreviousState, true, "worker must report preserved rollback");
  assert.equal(cancelled.seekReply.error?.rollbackFailed, undefined);
  assert.equal(cancelled.pauseReply?.ok, true);
  assert.equal(cancelled.pauseReply.result?.seekCancelled, true);
  assert.equal(cancelled.pauseReply.result.position, successfulTarget, "Pause reply must identify the preserved pre-seek position");
  const beforeCancelCycles = beforeCancel.position.match(/position\s+([0-9]+)\s+ticks/)?.[1];
  const cancelledCycles = cancelled.position.match(/position\s+([0-9]+)\s+ticks/)?.[1];
  assert(beforeCancelCycles && cancelledCycles, "seek cancellation should retain a readable timeline cursor");
  assert(
    BigInt(beforeCancelCycles) >= BigInt(cancelledCycles) &&
      BigInt(beforeCancelCycles) - BigInt(cancelledCycles) <= 1n,
    "cancelled seek may normalize the displayed cursor by at most one boundary cycle",
  );
  assert.equal(
    BigInt(cancelledCycles),
    BigInt(cancelled.pauseReply.result.position),
    "displayed cursor after cancellation must match the worker's preserved position",
  );
  assert.equal(cancelled.output, beforeCancel.output, "preserved rollback must not change terminal output");
  assert.match(cancelled.status, /seek cancelled.*state preserved/i);
  assert.match(cancelled.toast, /previous stop was preserved/i);
  await page.locator('[data-inspector="traps"]').click();
  await page.waitForSelector("#inspectorBody .trap-filmstrip .trap-event-chip");
  const trapFilmEvents = page.locator("#inspectorBody .trap-filmstrip .trap-event-chip");
  const beforeTrapSelect = await page.evaluate(() => window.__seekUiTrace.requests.length);
  const trapChip = trapFilmEvents.first();
  const trapSeq = await trapChip.getAttribute("data-seq");
  await trapChip.click();
  await page.waitForSelector("#inspectorBody .trap-event-focus");
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeTrapSelect,
    "opening a real retained trap event must issue no worker request");
  assert.equal(await page.locator("#inspectorBody .trap-filmstrip").count(), 0, "trap focus must hide the unrelated episode strip");
  assert.equal(await page.locator("#inspectorBody table.data").evaluateAll((tables) => tables.filter((table) => table.offsetParent !== null).length), 0,
    "trap focus must hide unrelated event/call tables");
  assert.match(await page.locator("#inspectorBody .trap-event-focus").textContent(), new RegExp(`Event #${trapSeq}`));
  await page.waitForFunction(() => document.querySelector("#toast")?.hidden, null, { timeout: timeoutMs });
  if (process.env.SEMZOOM_TRAPS_FOCUS_SCREENSHOT) await page.screenshot({ path: resolve(process.env.SEMZOOM_TRAPS_FOCUS_SCREENSHOT), fullPage: false });
  const trapRestore = page.getByRole("button", { name: /^Restore after / }).first();
  assert(await trapRestore.count(), "focused trap event should expose explicit restore controls");
  const trapRestoreDecimal = (await trapRestore.textContent()).match(/(\d+)$/)?.[1];
  assert(trapRestoreDecimal, "focused trap event restore target should be a recorded boundary");
  const trapRestoreTarget = `0x${BigInt(trapRestoreDecimal).toString(16)}`;
  page.once("dialog", (dialog) => dialog.accept());
  await trapRestore.click();
  await page.waitForFunction((target) => {
    const request = window.__seekUiTrace.requests.findLast((entry) => entry.type === "seek" && entry.position === target);
    return request && window.__seekUiTrace.replies.some((reply) => reply.requestId === request.requestId && reply.ok);
  }, trapRestoreTarget, { timeout: timeoutMs });
  await page.waitForFunction(() => window.__seekUiTrace.requests.every((request) => request.finished), null, { timeout: timeoutMs });
  const beforeTrapBack = await page.evaluate(() => window.__seekUiTrace.requests.length);
  await page.getByRole("button", { name: "Back to event strip" }).click();
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeTrapBack,
    "Back after an explicit restore must still issue no worker request");
  assert.equal(await page.evaluate((seq) => document.activeElement?.dataset?.seq, trapSeq), trapSeq,
    "trap Back should restore focus to the initiating event");
  await page.setViewportSize({ width: 390, height: 844 });
  const beforeMobileTrapSelect = await page.evaluate(() => window.__seekUiTrace.requests.length);
  await page.locator(`#inspectorBody .trap-event-chip[data-seq="${trapSeq}"]`).click();
  await page.waitForSelector("#inspectorBody .trap-event-focus");
  const mobileTrapFocus = await page.locator("#inspectorBody .trap-event-focus").evaluate((node) => ({
    clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
  }));
  assert(mobileTrapFocus.scrollWidth <= mobileTrapFocus.clientWidth + 1, `focused trap event overflows at 390px: ${JSON.stringify(mobileTrapFocus)}`);
  await page.waitForFunction(() => document.querySelector("#toast")?.hidden, null, { timeout: timeoutMs });
  if (process.env.SEMZOOM_TRAPS_MOBILE_SCREENSHOT) await page.screenshot({ path: resolve(process.env.SEMZOOM_TRAPS_MOBILE_SCREENSHOT), fullPage: false });
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeMobileTrapSelect,
    "390px trap focus remains local");
  await page.getByRole("button", { name: "Back to event strip" }).click();
  assert.equal(await page.evaluate(() => window.__seekUiTrace.requests.length), beforeMobileTrapSelect,
    "390px trap Back remains local");
  // Pane navigation is presentation-only: verify the new responsive selector leaves
  // the real guest cursor and worker request stream untouched.
  await page.setViewportSize({ width: 390, height: 844 });
  const beforePaneSwitch = await page.evaluate(() => ({
    position: document.querySelector("#positionLabel")?.textContent,
    requests: window.__seekUiTrace.requests.length,
  }));
  for (const pane of ["source", "cpu", "inspector", "terminal"]) {
    await page.locator(`#mobilePaneSwitcher [data-pane="${pane}"]`).click();
    assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), pane);
  }
  const afterPaneSwitch = await page.evaluate(() => ({
    position: document.querySelector("#positionLabel")?.textContent,
    requests: window.__seekUiTrace.requests.length,
  }));
  assert.equal(afterPaneSwitch.position, beforePaneSwitch.position, "mobile pane changes must preserve actual guest position");
  assert.equal(afterPaneSwitch.requests, beforePaneSwitch.requests, "mobile pane changes must not issue guest worker commands");
  const summary = {
    buildId: manifest.buildId, engineApiVersion: manifest.engineApiVersion,
    sourceRevision: manifest.sourceRevision, workerSourceSha256: sha256(workerSource), workerPublishedSha256: sha256(workerPublished),
    appSha256: sha256(privateApp),
    workerHello: helloEvidence.result,
    nativeBoot: manifest.nativeBoot, nativeFixture: manifest.nativeFixture,
    currentPosition, successfulTarget, successful,
    beforeCancel, cancelled, beforePaneSwitch, afterPaneSwitch,
    workerErrors: await page.evaluate(() => window.__seekUiTrace.errors),
  };
  console.log("PASS actual workbench seek UI against private normal API-2 guest");
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await browser?.close();
  server.close();
}
