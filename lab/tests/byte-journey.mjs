import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(process.argv[2] || new URL("../public", import.meta.url).pathname);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true, "native boot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "native fixture gate must pass");
const sourceRevision = manifest.sourceRevision || manifest.revision || "unreported";
const timeoutMs = Number(process.env.BYTE_JOURNEY_TIMEOUT_MS || 300_000);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    assert(file === root || file.startsWith(root + sep), "request escaped public root");
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end("not found"); }
});
let browser;
try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(timeoutMs);
  const pageErrors = [];
  page.on("pageerror", e => pageErrors.push(e.message));
  page.on("dialog", dialog => dialog.accept()); // Explicitly confirm the fixture's disposable guest restart.
  await page.goto(`http://127.0.0.1:${server.address().port}/?labUiTest`, { waitUntil: "load" });
  await page.waitForFunction(() => /build [0-9a-f]+/i.test(document.querySelector("#buildLabel")?.textContent || "") && !document.querySelector("#btnFollow")?.disabled, null, { timeout: timeoutMs });
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("B");

  const captureStep = async label => {
    const button = page.getByRole("button", { name: new RegExp(label, "i") });
    const step = page.locator(".lesson-step").filter({ has: button });
    await button.click();
    await step.locator(".callout.ok").waitFor({ timeout: timeoutMs });
    const text = (await step.locator("pre.hexdump").textContent()).trim();
    assert(text, `${label}: verified step must retain JSON predicate evidence`);
    return JSON.parse(text);
  };

  const b1 = await captureStep("Submit echo hello and stop at echo entry");
  assert.equal(b1.current?.name, "echo", "B1 must identify the actual echo child");
  assert.notEqual(b1.current?.pid, b1.shellPid, "B1 must distinguish the echo child from shell");
  assert.equal(b1.echoed, true, "shell input echo must be present");
  assert.equal(b1.noHelloLineYet, true, "the guest hello output must not be mistaken for shell input echo");

  const b2 = await captureStep("Run to write ecall in echo");
  assert.equal(b2.ecall, true);
  assert.deepEqual([b2.registers?.a7, b2.registers?.a0, b2.registers?.a2], ["0x10", "0x1", "0x5"]);
  assert.match(String(b2.registers?.a1), /^0x[0-9a-f]+$/i);
  assert.equal(b2.memoryHex, "68656c6c6f");
  assert.equal(b2.process, "echo");

  const b3a = await captureStep("Step one instruction attempt");
  assert.equal(b3a.scause?.code, 8);
  assert.equal(b3a.sepc, b3a.ecallPc);
  assert.equal(b3a.priv, "S");
  assert.match(String(b3a.pc), /^0x3ffffff/i);

  const b3b = await captureStep("Run to usertrap epc increment");
  assert.equal(b3b.trapframeEpc, b3b.expectedEpc);
  assert.equal(BigInt(b3b.trapframeEpc), BigInt(b3b.ecallPc) + 4n);
  assert.equal(b3b.scause?.code, 8);
  assert.equal(b3b.priv, "S");

  const b4 = await captureStep("Trace write path and stop after sret");
  assert.deepEqual(b4.visited, ["syscall", "sys_write", "filewrite", "consolewrite", "uartwrite", "__return__"]);
  assert.equal(b4.a0, "0x5", "post-sret a0 must report five bytes written");
  assert.equal(b4.uartLast5, "hello");
  assert.deepEqual(b4.stageHex, {
    "user-buffer": "68656c6c6f",
    "kernel-copy": "68656c6c6f",
    "uart-tx": "68656c6c6f",
    "terminal-output": "68656c6c6f",
  });
  for (const [name, stage] of Object.entries(b4.byteStages || {})) {
    assert.equal(stage.observed, true, `${name} must be observed, not inferred`);
    assert.match(String(stage.pc), /^0x[0-9a-f]+$/i, `${name} must retain a real PC`);
    assert.match(String(stage.tick), /^0x[0-9a-f]+$/i, `${name} must retain a real tick`);
  }
  assert.match(String(b4.byteStages["uart-tx"].seq), /^0x[0-9a-f]+(?:, 0x[0-9a-f]+){4}$/i);
  assert.equal(b4.outputDeltaHex, "68656c6c6f");
  const missingJourney = await page.evaluate(() => {
    const html = window.__XV6_LAB_UI_TEST__.renderByteJourney({ stages: {
      "user-buffer": { observed: true, point: "sample", pc: "0x1000", tick: "0x10", bytesHex: "68656c6c6f" },
      "kernel-copy": { observed: true, point: "sample present, bytes missing", pc: "0x2000", tick: "0x20" },
    } });
    const root = document.createElement("div"); root.innerHTML = html;
    return [...root.querySelectorAll(".byte-stage")].map(stage => ({
      ordinal: stage.dataset.ordinal, key: stage.dataset.stage, observed: stage.dataset.observed,
      indices: [...stage.querySelectorAll(".byte-cell")].map(cell => cell.dataset.index),
      unavailable: stage.querySelectorAll('.byte-cell[data-unavailable="true"]').length,
      inferredBytes: [...stage.querySelectorAll(".byte-cell")].filter(cell => cell.dataset.byte).length,
      observedLabel: !!stage.querySelector(".label-observed"),
      note: stage.querySelector("p")?.textContent,
    }));
  });
  assert.deepEqual(missingJourney.map(x => x.ordinal), ["1", "2", "3", "4"]);
  assert.deepEqual(missingJourney.map(x => x.key), ["user-buffer", "kernel-copy", "uart-tx", "terminal-output"]);
  assert.deepEqual(missingJourney[0].indices, ["0", "1", "2", "3", "4"]);
  assert(missingJourney.slice(1).every(x => x.observed === "false" && x.unavailable === 5 && x.inferredBytes === 0 && !x.observedLabel),
    `missing stage must visibly remain unavailable, not inferred: ${JSON.stringify(missingJourney)}`);
  assert.match(missingJourney[1].note, /sample was recorded, but its byte values are unavailable/i,
    "recorded stage without values must not be labeled as observed bytes");
  const trapFixture = await page.evaluate(() => {
    const html = window.__XV6_LAB_UI_TEST__.renderTrapFilmstrip([
      { seq: "12", kind: "trap", code: 8, fromPriv: 0, toPriv: 1, before: "0x1", after: "0x2", pc: "0x1000" },
      { seq: "13", kind: "trap_return", toPriv: 0, before: "0x2", after: "0x3", target: "0x2000" },
    ], { position: { cycles: "0x3" }, stop: { reason: "trap_filter" } });
    const root = document.createElement("div"); root.innerHTML = html;
    return { text: root.textContent, roles: [...root.querySelectorAll(".trap-event-role")].map(x => x.textContent),
      seqs: [...root.querySelectorAll(".trap-event-sequence")].map(x => x.textContent),
      boundaries: [...root.querySelectorAll(".trap-event-boundary")].map(x => x.textContent) };
  });
  assert.deepEqual(trapFixture.roles, ["ENTRY", "RETURN"]);
  assert.deepEqual(trapFixture.seqs, ["Event #12 · trap", "Event #13 · trap_return"]);
  assert.deepEqual(trapFixture.boundaries, ["0x1 → 0x2", "0x2 → 0x3"]);
  assert.match(trapFixture.text, /User.*Supervisor/);
  const modeEvidence = await page.evaluate(() => ({
    machine: window.__XV6_LAB_UI_TEST__.eventBrief({ kind: "trap", code: 3, fromPriv: 3, toPriv: 0 }),
    absent: window.__XV6_LAB_UI_TEST__.eventBrief({ kind: "trap", code: 3, fromPriv: null, toPriv: 1 }),
    strip: window.__XV6_LAB_UI_TEST__.renderTrapFilmstrip([
      { seq: "20", kind: "trap", fromPriv: null, toPriv: 3, before: "0x4", after: "0x5" },
      { seq: "21", kind: "trap_return", toPriv: 3, before: "0x5", after: "0x6" },
    ], { position: { cycles: "0x6" }, stop: { reason: "trap_filter" } }),
  }));
  assert.match(modeEvidence.machine, /from M · Machine to U · User/);
  assert.match(modeEvidence.absent, /from unavailable to S · Supervisor/);
  assert.match(modeEvidence.strip, /unavailable → M · Machine/);

  const b5 = await captureStep("Rewind, replay hello, and find the separate newline write");
  assert(["position", "output", "events"].every(x => b5.restored?.verified?.includes(x)), "seek must report verified replay dimensions");
  assert.equal(b5.replay?.position?.cycles, b5.replay?.recordedReturn, "replay must reach identical recorded return boundary");
  assert.equal(b5.replay?.a0, "0x5");
  assert.equal(b5.replay?.stopReason, "breakpoint");
  assert.deepEqual(b5.replay?.lastFiveBytes, [104, 101, 108, 108, 111]);
  assert.equal(b5.newline?.stop?.reason, "breakpoint");
  assert.equal(b5.newline?.a2, "0x1");
  assert.equal(b5.newline?.bytesHex, "0a", "echo newline must be a separate one-byte write");

  await page.locator('[data-inspector="traps"]').click();
  await page.locator(".byte-journey").waitFor({ timeout: 10_000 });
  const trapOriginFilter = page.locator('select[aria-label="Trap origin privilege filter"]');
  assert.deepEqual(await trapOriginFilter.locator("option").evaluateAll(options => options.map(option => ({ value: option.value, label: option.textContent }))), [
    { value: "1", label: "From User (U)" }, { value: "2", label: "From Supervisor (S)" }, { value: "15", label: "Any origin (U/S/M)" },
  ], "contextual labels preserve the existing origin privilege mask values");
  const columns = await page.locator(".byte-stage").evaluateAll(nodes => nodes.map(n => ({ stage: n.dataset.stage, bytes: n.dataset.bytes, observed: !!n.querySelector(".label-observed") })));
  assert.deepEqual(columns.map(c => c.stage), ["user-buffer", "kernel-copy", "uart-tx", "terminal-output"]);
  assert(columns.every(c => c.bytes === "68656c6c6f" && c.observed), `all byte-journey columns must show observed hello bytes: ${JSON.stringify(columns)}`);
  const byteLayout = await page.evaluate(() => ({
    stages: [...document.querySelectorAll(".byte-stage")].map(stage => ({
      ordinal: stage.dataset.ordinal,
      indices: [...stage.querySelectorAll(".byte-cell")].map(cell => cell.dataset.index),
      bytes: [...stage.querySelectorAll(".byte-cell")].map(cell => cell.dataset.byte),
    })),
    question: document.querySelector(".byte-journey h3")?.textContent,
    width: document.querySelector(".byte-journey-grid")?.getBoundingClientRect().width,
    columns: getComputedStyle(document.querySelector(".byte-journey-grid")).gridTemplateColumns,
  }));
  assert.deepEqual(byteLayout.stages.map(x => x.ordinal), ["1", "2", "3", "4"]);
  assert(byteLayout.stages.every(x => JSON.stringify(x.indices) === JSON.stringify(["0", "1", "2", "3", "4"])));
  assert(byteLayout.stages.every(x => x.bytes.every(Boolean)));
  assert.match(byteLayout.question, /five hello bytes/);
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileByteLayout = await page.locator(".byte-journey-grid").evaluate(el => ({
    width: el.getBoundingClientRect().width,
    columns: getComputedStyle(el).gridTemplateColumns,
    stageCount: el.querySelectorAll(".byte-stage").length,
    stageRects: [...el.querySelectorAll(".byte-stage")].map(stage => stage.getBoundingClientRect().top),
  }));
  assert.equal(mobileByteLayout.stageCount, 4);
  assert(mobileByteLayout.stageRects[0] < mobileByteLayout.stageRects[1] &&
    mobileByteLayout.stageRects[1] < mobileByteLayout.stageRects[2] &&
    mobileByteLayout.stageRects[2] < mobileByteLayout.stageRects[3], `390px journey must stack stages in order: ${JSON.stringify(mobileByteLayout)}`);
  await page.setViewportSize({ width: 1440, height: 900 });
  const screenshot = process.env.BYTE_JOURNEY_SCREENSHOT || null;
  if (screenshot) await page.locator(".byte-journey").screenshot({ path: screenshot });
  assert.deepEqual(pageErrors, [], `page errors: ${JSON.stringify(pageErrors)}`);

  const evidence = {
    buildId: manifest.buildId, sourceRevision, browser: browser.version(),
    steps: {
      B1: { pid: b1.current.pid, shellPid: b1.shellPid, echoed: b1.echoed, noHelloLineYet: b1.noHelloLineYet },
      B2: { pc: b2.position, registers: b2.registers, memoryHex: b2.memoryHex },
      B3a: { ecallPc: b3a.ecallPc, scause: b3a.scause.code, sepc: b3a.sepc, privilege: b3a.priv },
      B3b: { savedEpc: b3b.trapframeEpc, expectedEpc: b3b.expectedEpc, privilege: b3b.priv },
      B4: { visited: b4.visited, returnCount: b4.a0, stageHex: b4.stageHex, outputDeltaHex: b4.outputDeltaHex },
      B5: { restored: b5.restored.verified, replayReturn: b5.replay.recordedReturn, replayA0: b5.replay.a0, replayBytes: b5.replay.lastFiveBytes, newline: b5.newline },
    },
    byteJourneyColumns: columns, missingJourney, trapFixture, byteLayout, mobileByteLayout, screenshot, pageErrors,
  };
  console.log(`PASS byte-journey B buildId=${manifest.buildId} browser=${browser.version()}`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
}
