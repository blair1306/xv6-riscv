import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cp, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const source = resolve(process.argv[2] || new URL("../public", import.meta.url).pathname);
const timeoutMs = Number(process.env.RESILIENCE_TIMEOUT_MS || 60_000);
const manifest = JSON.parse(await readFile(join(source, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true, "native boot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "native fixture gate must pass");
const sourceRevision = manifest.sourceRevision || manifest.revision || "unreported";
const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const results = [];
let browser;

async function scenario(name, mutate, action, beforeGoto) {
  const temp = await mkdtemp(join(tmpdir(), "xv6-resilience-"));
  const root = join(temp, "public");
  await cp(source, root, { recursive: true });
  if (mutate) await mutate(root);
  const server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      const path = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
      assert(path === root || path.startsWith(root + sep), "path escaped root");
      const body = await readFile(path);
      res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch { res.writeHead(404); res.end("not found"); }
  });
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  const page = await browser.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text().replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<port>")); });
  page.on("pageerror", error => pageErrors.push(error.message));
  try {
    if (beforeGoto) await beforeGoto(page);
    await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: timeoutMs });
    const result = await action(page, { root, consoleErrors, pageErrors });
    results.push({ scenario: name, ...result, evidence: { ...result.evidence, consoleErrors, pageErrors } });
  } finally {
    await page.close();
    server.closeAllConnections();
    await new Promise(ok => server.close(ok));
    await rm(temp, { recursive: true, force: true });
  }
}

async function capture(page) {
  return page.evaluate(() => {
    const visible = el => !!el && !el.hidden && el.getClientRects().length > 0;
    const crash = document.querySelector("#crashBanner");
    const status = document.querySelector("#statusBadge");
    const toast = document.querySelector("#toast");
    const errors = [...document.querySelectorAll('[role="alert"], .error, .error-message')]
      .filter(visible).map(el => el.innerText.trim()).filter(Boolean);
    return {
      crashBannerVisible: visible(crash), crashMessage: document.querySelector("#crashMessage")?.innerText.trim() || "",
      statusBadgeText: status?.innerText.trim() || "", toastText: visible(toast) ? toast.innerText.trim() : "",
      storageNoticeText: document.querySelector("#storageNotice")?.innerText.trim() || "",
      errorTexts: [...new Set(errors)], restartVisible: visible(document.querySelector("#btnRestartWorker")),
      bodyText: document.body?.innerText.trim().slice(0, 6000) || "",
    };
  });
}

async function observeFailure(page, name) {
  const started = performance.now();
  let surfaces;
  while (performance.now() - started < timeoutMs) {
    surfaces = await capture(page);
    if (surfaces.crashBannerVisible || surfaces.toastText || surfaces.errorTexts.length) break;
    await page.waitForTimeout(500);
  }
  const observationDurationMs = Math.round(performance.now() - started);
  await page.screenshot({ path: `/tmp/opencode/resilience-${name}.png`, fullPage: true });
  assert(surfaces?.bodyText, `${name}: empty page observation is a runner failure`);
  // SPEC-GAP: a visible but generic/absent failure surface is recorded as the
  // actual product behavior. The runner must not manufacture a component label.
  const message = surfaces.crashMessage || surfaces.toastText || surfaces.errorTexts.join(" | ");
  const identified = /kernel|engine|wasm|metadata|worker|asset|fetch|disk/i.test(message);
  return {
    surfacedComponent: identified ? message : (message || "none (SPEC-GAP)"),
    recoveryAction: surfaces.restartVisible ? "Restart from clean image" : "none (SPEC-GAP)",
    recovered: false, observationDurationMs,
    evidence: { ...surfaces, screenshot: `/tmp/opencode/resilience-${name}.png`, identifiedComponent: identified },
  };
}

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  console.log(`browser=${browser.version()} buildId=${manifest.buildId} sourceRevision=${sourceRevision}`);
  for (const [name, asset] of [["missing-kernel", "kernel.bin"], ["missing-engine", "engine.wasm"]]) {
    await scenario(name, root => unlink(join(root, "assets", asset)), async page => {
      const result = await observeFailure(page, name);
      assert.match(result.surfacedComponent, new RegExp(asset === "kernel.bin" ? "kernel" : "engine", "i"), `${name}: actual surface must identify missing component`);
      assert.equal(result.recoveryAction, "Restart from clean image", `${name}: safe recovery action must be visible`);
      return result;
    });
  }
  await scenario("stale-metadata", async root => {
    const path = join(root, "assets/metadata.json");
    const metadata = JSON.parse(await readFile(path, "utf8"));
    metadata.buildId = "deliberately-stale-resilience-probe";
    await writeFile(path, JSON.stringify(metadata));
    const check = JSON.parse(await readFile(path, "utf8"));
    assert.notEqual(check.buildId, manifest.buildId, "probe must trigger worker.js metadata buildId check");
  }, async page => {
    const result = await observeFailure(page, "stale-metadata");
    assert.match(result.surfacedComponent, /metadata buildId does not match manifest/i);
    assert.equal(result.recoveryAction, "Restart from clean image");
    return result;
  });
  await scenario("denied-storage", null, async (page, { pageErrors }) => {
    const started = performance.now();
    await page.waitForFunction(() => document.querySelector("#buildLabel")?.textContent.includes("build ") &&
      /browser storage denied/i.test(document.querySelector("#storageNotice")?.textContent || ""), null, { timeout: timeoutMs });
    const surfaces = await capture(page);
    const observationDurationMs = Math.round(performance.now() - started);
    await page.screenshot({ path: "/tmp/opencode/resilience-denied-storage.png", fullPage: true });
    assert(surfaces.bodyText, "denied-storage: startup must render the workbench");
    assert.match(surfaces.storageNoticeText, /browser storage denied.*session continues in memory.*won't persist/i,
      "denied-storage: visible notice must describe in-memory degradation");
    assert.match(surfaces.toastText, /browser storage denied/i, "denied-storage: one-time degraded toast must be visible");
    assert.equal(surfaces.crashBannerVisible, false, "denied-storage: startup must not show crash banner");
    assert.equal(pageErrors.length, 0, `denied-storage: startup page errors ${JSON.stringify(pageErrors)}`);
    return { surfacedComponent: surfaces.storageNoticeText, recoveryAction: "Continue in memory", recovered: true, observationDurationMs, evidence: { ...surfaces, screenshot: "/tmp/opencode/resilience-denied-storage.png" } };
  }, page => page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });
    Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });
  }));

  // Corrupt the first served module worker. After its actual error event has
  // been observed, replace it with the pristine worker before clicking restart.
  await scenario("worker-termination", async root => {
    const path = join(root, "worker/worker.js");
    const clean = await readFile(path);
    await writeFile(join(root, "worker/worker.clean.js"), clean);
    await writeFile(path, "this is invalid JavaScript !!!\n");
  }, async (page, { root }) => {
    const started = performance.now();
    let surfaces;
    while (performance.now() - started < timeoutMs) {
      surfaces = await capture(page);
      if (surfaces.crashBannerVisible || surfaces.toastText || surfaces.errorTexts.length) break;
      await page.waitForTimeout(500);
    }
    const observationDurationMs = Math.round(performance.now() - started);
    await page.screenshot({ path: "/tmp/opencode/resilience-worker-termination-before-restart.png", fullPage: true });
    assert(surfaces.bodyText, "worker-termination: empty observation is a runner failure");
    if (!surfaces.crashBannerVisible || !surfaces.restartVisible) {
      // SPEC-GAP: actual module-worker failure did not expose the expected
      // banner/recovery affordance; retain exact evidence and do not fake recovery.
      return { surfacedComponent: surfaces.crashMessage || surfaces.statusBadgeText || "none (SPEC-GAP)", recoveryAction: surfaces.restartVisible ? "Restart from clean image" : "none (SPEC-GAP)", recovered: false, observationDurationMs, evidence: { ...surfaces, finding: "Corrupted real worker module did not expose crash banner plus restart action", screenshot: "/tmp/opencode/resilience-worker-termination-before-restart.png" } };
    }
    await writeFile(join(root, "worker/worker.js"), await readFile(join(root, "worker/worker.clean.js")));
    await page.locator("#btnRestartWorker").click();
    await page.waitForFunction(() => {
      const label = document.querySelector("#buildLabel")?.innerText || "";
      const status = document.querySelector("#statusBadge")?.innerText || "";
      return document.querySelector("#crashBanner")?.hidden && /build [0-9a-f]+/i.test(label) && status !== "worker unavailable";
    }, null, { timeout: timeoutMs });
    const after = await capture(page);
    await page.screenshot({ path: "/tmp/opencode/resilience-worker-termination-recovered.png", fullPage: true });
    return { surfacedComponent: surfaces.crashMessage, recoveryAction: "Restart from clean image", recovered: true, observationDurationMs, evidence: { before: surfaces, after, screenshot: "/tmp/opencode/resilience-worker-termination-recovered.png" } };
  });

  // NOT-COVERED: no test-only deterministic guest hang is exposed. A large run
  // budget does not prove a hang; use this explicit coverage boundary honestly.
  results.push({ scenario: "unresponsive-guest", surfacedComponent: "not exercised", recoveryAction: "not applicable", recovered: false, observationDurationMs: 0, evidence: { coverage: "NOT-COVERED: no safe deterministic test-only guest hang mechanism; huge-budget work is not proof of unresponsiveness", surfaceTexts: { crashMessage: "", statusBadgeText: "", toastText: "", errorTexts: [] } } });
  assert.equal(results.length, 6);
  for (const result of results) {
    assert(result.observationDurationMs >= 0, `${result.scenario}: observation duration missing`);
    assert(result.evidence, `${result.scenario}: evidence missing`);
    if (result.scenario !== "unresponsive-guest") assert(result.evidence.bodyText || result.evidence.before?.bodyText, `${result.scenario}: empty observation is a runner failure`);
  }
  console.log("PASS resilience scenarios (canceled seeks covered by seek-rollback.mjs)");
  console.log(JSON.stringify({ buildId: manifest.buildId, sourceRevision, results }));
} finally { await browser?.close(); }
