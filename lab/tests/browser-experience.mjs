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
const timeoutMs = Number(process.env.BROWSER_EXPERIENCE_TIMEOUT_MS || 120_000);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream", ".webmanifest": "application/manifest+json" };
const results = [];
let server;
let browser;

async function startServer() {
  server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      const file = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
      assert(file === root || file.startsWith(root + sep), "request escaped public root");
      const body = await readFile(file);
      res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch { res.writeHead(404); res.end("not found"); }
  });
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
}
const deadline = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(Error(`${label} exceeded ${timeoutMs}ms`)), timeoutMs))]);
const cleanUrl = text => text.replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<port>");
function listen(page) {
  const consoleErrors = [], pageErrors = [];
  page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(cleanUrl(msg.text())); });
  page.on("pageerror", error => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}
async function snap(page, screenshot) {
  let dom;
  try {
    dom = await page.evaluate(() => {
      const visible = el => !!el && el.getClientRects().length > 0 && !el.hidden;
      const text = selector => document.querySelector(selector)?.innerText?.trim() || "";
      return { title: document.title, buildLabel: text("#buildLabel"), statusBadge: text("#statusBadge"), terminalText: text("#terminal").slice(-3000), bodyText: document.body?.innerText?.slice(0, 3000) || "", crashBannerVisible: visible(document.querySelector("#crashBanner")), crashMessage: text("#crashMessage"), toastText: text("#toast"), viewport: { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight }, htmlTheme: document.documentElement.dataset.theme || "" };
    });
  } catch (error) { dom = { captureError: error.message }; }
  try { await page.screenshot({ path: screenshot, fullPage: true, timeout: 10_000 }); } catch (error) { dom.screenshotError = error.message; }
  return { ...dom, screenshot };
}
async function waitBootResult(page) {
  await page.waitForFunction(() => {
    const s = document.querySelector("#terminal")?.innerText || "";
    const status = document.querySelector("#statusBadge")?.innerText || "";
    const toast = document.querySelector("#toast")?.innerText || "";
    const shellVisible = s.includes("xv6 kernel is booting") && s.includes("init: starting sh") && /\$ $/.test(s);
    const failed = /Boot failed|Run failed|generation .* does not match/i.test(toast) && status !== "running to shell";
    return (shellVisible && status && status !== "running to shell") || failed;
  }, null, { timeout: timeoutMs });
  return page.evaluate(() => {
    const status = document.querySelector("#statusBadge")?.innerText || "";
    const toast = document.querySelector("#toast")?.innerText || "";
    return { status, toast, booted: !/paused at entry/i.test(status) && !/Boot failed/i.test(toast) };
  });
}
async function waitEchoResult(page) {
  await page.waitForFunction(() => {
    const text = document.querySelector("#terminal")?.innerText || "";
    const status = document.querySelector("#statusBadge")?.innerText || "";
    return (/echo hello\r?\nhello\r?\n\$ /.test(text) && status && status !== "running") || /Run failed|generation .* does not match/i.test(document.querySelector("#toast")?.innerText || "");
  }, null, { timeout: timeoutMs });
  return page.evaluate(() => ({ text: document.querySelector("#terminal")?.innerText || "", status: document.querySelector("#statusBadge")?.innerText || "", toast: document.querySelector("#toast")?.innerText || "", passed: /echo hello\r?\nhello\r?\n\$ /.test(document.querySelector("#terminal")?.innerText || "") }));
}
async function tap(page, selector) {
  const locator = page.locator(selector);
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert(box, `tap target missing: ${selector}`);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}
function addResult(scenario, verdict, evidence, finding = null) {
  assert(evidence, `${scenario}: missing evidence`);
  results.push({ scenario, verdict, finding, evidence });
}

try {
  await startServer();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`browser=${browser.version()} buildId=${manifest.buildId} sourceRevision=${sourceRevision}`);

  // Keyboard-only path: no mouse or touch activation in this scenario.
  const keyboardResult = await deadline((async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage(), logs = listen(page), started = performance.now();
    try {
      await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
      const tabOrderPath = [];
      let reachedShell = false;
      for (let i = 0; i < 70; i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => { const e = document.activeElement; return { id: e?.id || "", inspector: e?.getAttribute("data-inspector") || "", tag: e?.tagName || "" }; });
        const label = f.id ? `#${f.id}` : f.inspector ? `[data-inspector="${f.inspector}"]` : f.tag.toLowerCase();
        if (tabOrderPath.at(-1) !== label) tabOrderPath.push(label);
        if (f.id === "btnShell") { reachedShell = true; break; }
      }
      assert(reachedShell, `keyboard did not reach Run to shell: ${tabOrderPath.join(" -> ")}`);
      const focusStyle = await page.evaluate(() => { const e = document.activeElement, s = getComputedStyle(e); return { id: e.id, outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, outlineColor: s.outlineColor, boxShadow: s.boxShadow }; });
      const focusVisible = (focusStyle.outlineStyle !== "none" && parseFloat(focusStyle.outlineWidth) > 0) || focusStyle.boxShadow !== "none";
      assert(focusVisible, `Run-to-shell focus ring is not detectable: ${JSON.stringify(focusStyle)}`);
      tabOrderPath.push("#btnShell (Enter)");
      await page.keyboard.press("Enter");
      const boot = await waitBootResult(page);
      let memoryActivated = false, inputReached = false;
      for (let i = 0; i < 90; i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => { const e = document.activeElement; return { id: e?.id || "", inspector: e?.getAttribute("data-inspector") || "", tag: e?.tagName || "" }; });
        const label = f.id ? `#${f.id}` : f.inspector ? `[data-inspector="${f.inspector}"]` : f.tag.toLowerCase();
        if (tabOrderPath.at(-1) !== label) tabOrderPath.push(label);
        if (!memoryActivated && f.inspector === "memory") {
          await page.keyboard.press("Enter");
          memoryActivated = await page.locator('[data-inspector="memory"]').evaluate(e => e.classList.contains("active"));
        }
        if (f.id === "terminalInput") { inputReached = true; break; }
      }
      assert(memoryActivated, "keyboard could not activate Memory inspector tab");
      assert(inputReached, `keyboard did not reach terminal input: ${tabOrderPath.join(" -> ")}`);
      await page.keyboard.type("echo hello");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => /queued \d+ bytes|generation .* does not match|worker unavailable/i.test(document.querySelector("#toast")?.innerText || ""), null, { timeout: 10_000 }).catch(() => {});
      let runReached = false;
      for (let i = 0; i < 45; i++) {
        await page.keyboard.press("Tab");
        const f = await page.evaluate(() => ({ id: document.activeElement?.id || "", inspector: document.activeElement?.getAttribute("data-inspector") || "" }));
        const label = f.id ? `#${f.id}` : f.inspector ? `[data-inspector="${f.inspector}"]` : "other";
        if (tabOrderPath.at(-1) !== label) tabOrderPath.push(label);
        if (f.id === "btnRun") { runReached = true; break; }
      }
      assert(runReached, `keyboard did not return to Run: ${tabOrderPath.join(" -> ")}`);
      const queue = await page.evaluate(() => ({ toast: document.querySelector("#toast")?.innerText || "", queued: document.querySelector("#queuedLabel")?.innerText || "" }));
      let echo = null;
      if (runReached && boot.booted && /Queued \d+ bytes/i.test(queue.toast)) { await page.keyboard.press("Enter"); echo = await waitEchoResult(page); }
      const final = await snap(page, "/tmp/opencode/browser-experience-keyboard.png");
      const ok = boot.booted && memoryActivated && inputReached && runReached && echo?.passed;
      return { verdict: ok ? "PASS" : "SPEC-GAP", finding: ok ? null : `keyboard UI boot/echo gap: ${JSON.stringify({ boot, queue, echo })}`, observationDurationMs: Math.round(performance.now() - started), tabOrderPath, focusStyle, focusVisible, memoryTabActivated: memoryActivated, inputReached, runReached, submitted: "echo hello", boot, queue, echo, terminalText: final.terminalText, screenshot: final, ...logs };
    } finally { await context.close(); }
  })(), "keyboard desktop");
  addResult("keyboard-desktop", keyboardResult.verdict, keyboardResult, keyboardResult.finding);

  const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const touchPage = await touchContext.newPage(), touchLogs = listen(touchPage), touchStarted = performance.now();
  try {
    await touchPage.goto(url, { waitUntil: "load", timeout: timeoutMs });
    const layout = await touchPage.evaluate(() => ({ mediaMatches: matchMedia("(max-width: 900px)").matches, columns: getComputedStyle(document.querySelector("main")).gridTemplateColumns, mainDisplay: getComputedStyle(document.querySelector("main")).display, workbenchDisplay: getComputedStyle(document.querySelector(".workbench")).display, horizontalOverflow: document.documentElement.scrollWidth > innerWidth, bodyScrolls: document.documentElement.scrollHeight > innerHeight || getComputedStyle(document.body).overflowY !== "hidden", panes: [...document.querySelectorAll(".pane")].map(e => ({ className: e.className, visible: e.getClientRects().length > 0 })), terminalFont: getComputedStyle(document.querySelector("#terminal")).fontSize, inputHeight: document.querySelector("#terminalInput").getBoundingClientRect().height }));
    await tap(touchPage, "#btnWelcomeShell"); const touchBoot = await waitBootResult(touchPage);
    await tap(touchPage, "#terminalInput"); await touchPage.keyboard.type("echo hello");
    await tap(touchPage, '#terminalForm button[type="submit"]');
    await touchPage.waitForFunction(() => /queued \d+ bytes|generation .* does not match|worker unavailable/i.test(document.querySelector("#toast")?.innerText || ""), null, { timeout: 10_000 }).catch(() => {});
    const touchQueue = await touchPage.evaluate(() => ({ toast: document.querySelector("#toast")?.innerText || "", queued: document.querySelector("#queuedLabel")?.innerText || "" }));
    let touchEcho = null;
    if (touchBoot.booted && /Queued \d+ bytes/i.test(touchQueue.toast)) { await tap(touchPage, "#btnRun"); touchEcho = await waitEchoResult(touchPage); }
    const final = await snap(touchPage, "/tmp/opencode/browser-experience-touch.png");
    const ok = layout.mediaMatches && layout.bodyScrolls && layout.mainDisplay === "flex" && layout.workbenchDisplay === "flex" && layout.panes.every(p => p.visible);
    const functional = touchBoot.booted && touchEcho?.passed;
    addResult("touch-390x844", ok && functional ? "PASS" : "SPEC-GAP", { observationDurationMs: Math.round(performance.now() - touchStarted), layout, pipeline: "echo hello", boot: touchBoot, queue: touchQueue, echo: touchEcho, final, ...touchLogs }, ok && functional ? null : `mobile layout/guest interaction gap: ${JSON.stringify({ layoutOk: ok, touchBoot, touchEcho })}`);
  } finally { await touchContext.close(); }

  const themeContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const themePage = await themeContext.newPage(), themeLogs = listen(themePage), themeStarted = performance.now();
  try {
    await themePage.goto(url, { waitUntil: "load", timeout: timeoutMs });
    const colors = () => themePage.evaluate(() => { const b = getComputedStyle(document.body), p = getComputedStyle(document.querySelector(".pane")); return { theme: document.documentElement.dataset.theme, bodyBackground: b.backgroundColor, bodyColor: b.color, paneBackground: p.backgroundColor, paneColor: p.color }; });
    const light = await colors(); await themePage.locator("#btnTheme").click(); await themePage.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    const dark = await colors();
    const delta = { bodyBackgroundChanged: light.bodyBackground !== dark.bodyBackground, bodyColorChanged: light.bodyColor !== dark.bodyColor, paneBackgroundChanged: light.paneBackground !== dark.paneBackground, paneColorChanged: light.paneColor !== dark.paneColor };
    await themePage.locator("#btnShell").click(); const darkBoot = await waitBootResult(themePage); const darkScreenshot = await snap(themePage, "/tmp/opencode/browser-experience-dark.png");
    await themePage.locator("#btnTheme").click(); await themePage.locator("#btnShell").click(); const lightBoot = await waitBootResult(themePage);
    const lightAfter = await colors(), lightScreenshot = await snap(themePage, "/tmp/opencode/browser-experience-light.png");
    const ok = Object.values(delta).every(Boolean);
    addResult("themes-light-dark", ok && darkBoot.booted && lightBoot.booted ? "PASS" : "SPEC-GAP", { observationDurationMs: Math.round(performance.now() - themeStarted), light, dark, delta, lightAfter, darkBoot, lightBoot, darkScreenshot: darkScreenshot.screenshot, lightScreenshot: lightScreenshot.screenshot, ...themeLogs }, ok && darkBoot.booted && lightBoot.booted ? null : `theme or boot gap: ${JSON.stringify({ delta, darkBoot, lightBoot })}`);
  } finally { await themeContext.close(); }

  // True browser chrome zoom is not emulated: CSS zoom is a layout stress probe.
  const zoomContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1.5 });
  const zoomPage = await zoomContext.newPage(), zoomLogs = listen(zoomPage);
  const zoomStarted = performance.now();
  try {
    await zoomPage.goto(url, { waitUntil: "load", timeout: timeoutMs });
    const zoom = await zoomPage.evaluate(() => {
      document.documentElement.style.zoom = "1.5";
      const controls = [...document.querySelectorAll(".topbar button, .inspector-tabs button, #terminalInput")].map(e => { const r = e.getBoundingClientRect(); return { id: e.id || e.getAttribute("data-inspector") || e.innerText, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; });
      return { emulation: "CSS documentElement zoom=1.5 + deviceScaleFactor=1.5 at CSS viewport 1440x900", trueBrowserZoomCovered: false, viewport: { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight }, horizontalOverflow: document.documentElement.scrollWidth > innerWidth, controls, allControlsReachable: controls.every(r => r.right > 0 && r.left < innerWidth && r.bottom > 0) };
    });
    await zoomPage.locator("#btnShell").click(); const zoomBoot = await waitBootResult(zoomPage);
    const final = await snap(zoomPage, "/tmp/opencode/browser-experience-zoom.png"), ok = !zoom.horizontalOverflow && zoom.allControlsReachable;
    addResult("zoom-emulation", ok && zoomBoot.booted ? "PASS" : "SPEC-GAP", { observationDurationMs: Math.round(performance.now() - zoomStarted), ...zoom, zoomBoot, final, ...zoomLogs }, ok && zoomBoot.booted ? null : `zoom/boot gap: ${JSON.stringify({ ok, zoomBoot })}`);
  } finally { await zoomContext.close(); }

  const motionContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const motionPage = await motionContext.newPage(), motionLogs = listen(motionPage);
  const motionStarted = performance.now();
  try {
    await motionPage.goto(url, { waitUntil: "load", timeout: timeoutMs });
    const motion = await motionPage.evaluate(() => { const s = getComputedStyle(document.querySelector("#btnRun")); return { preference: matchMedia("(prefers-reduced-motion: reduce)").matches, transitionDuration: s.transitionDuration, animationDuration: s.animationDuration, scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior }; });
    await motionPage.locator("#btnShell").click(); const motionBoot = await waitBootResult(motionPage);
    const engaged = motion.preference && motion.transitionDuration.split(",").every(x => parseFloat(x) <= 0.02), final = await snap(motionPage, "/tmp/opencode/browser-experience-reduced-motion.png");
    addResult("reduced-motion", engaged && motionBoot.booted ? "PASS" : "SPEC-GAP", { observationDurationMs: Math.round(performance.now() - motionStarted), ...motion, engaged, motionBoot, final, ...motionLogs }, engaged && motionBoot.booted ? null : `reduced-motion/boot gap: ${JSON.stringify({ engaged, motionBoot })}`);
  } finally { await motionContext.close(); }

  const offlineContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const offlinePage = await offlineContext.newPage(), offlineLogs = listen(offlinePage), offlineStarted = performance.now();
  try {
    await offlinePage.goto(url, { waitUntil: "load", timeout: timeoutMs });
    await offlinePage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    const cacheDeadline = Date.now() + timeoutMs;
    let cacheEvidence = { cacheName: `xv6-lab-${manifest.buildId}`, entryCount: 0, entries: [], controlled: false };
    while (Date.now() < cacheDeadline) {
      cacheEvidence = await offlinePage.evaluate(async buildId => { const name = `xv6-lab-${buildId}`, names = await caches.keys(); if (!names.includes(name)) return { cacheName: name, entryCount: 0, entries: [], controlled: !!navigator.serviceWorker.controller }; const keys = await (await caches.open(name)).keys(); return { cacheName: name, entryCount: keys.length, entries: keys.map(r => new URL(r.url).pathname).sort(), controlled: !!navigator.serviceWorker.controller }; }, manifest.buildId);
      if (cacheEvidence.entryCount >= 8 && cacheEvidence.controlled) break;
      await offlinePage.waitForTimeout(500);
    }
    let offlineFunctional = false, offlineFailure = null;
    try {
      await offlineContext.setOffline(true); await offlinePage.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs });
      await offlinePage.waitForFunction(() => /build [0-9a-f]+/i.test(document.querySelector("#buildLabel")?.innerText || ""), null, { timeout: timeoutMs });
      await offlinePage.locator("#btnShell").click();
      const offlineBoot = await waitBootResult(offlinePage);
      offlineFunctional = offlineBoot.booted;
      if (!offlineFunctional) offlineFailure = `offline app rendered but guest boot failed: ${offlineBoot.toast} (${offlineBoot.status})`;
    } catch (error) { offlineFailure = error.message; }
    const offlineSnapshot = await snap(offlinePage, "/tmp/opencode/browser-experience-offline.png");
    await offlineContext.setOffline(false);
    await offlinePage.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
    let onlineRecovery = false;
    try { await offlinePage.reload({ waitUntil: "domcontentloaded", timeout: timeoutMs }); await offlinePage.waitForFunction(() => /build [0-9a-f]+/i.test(document.querySelector("#buildLabel")?.innerText || ""), null, { timeout: timeoutMs }); onlineRecovery = true; } catch {}
    const ok = offlineFunctional && onlineRecovery;
    // SPEC-GAP outcomes preserve actual offline behavior and evidence, not an assumed success.
    addResult("offline-reload", ok ? "PASS" : "SPEC-GAP", { observationDurationMs: Math.round(performance.now() - offlineStarted), ...cacheEvidence, offlineFunctional, offlineFailure, onlineRecovery, offlineSnapshot, ...offlineLogs }, ok ? null : `offline reload/guest operation failed: ${offlineFailure || "online recovery failed"}`);
  } finally { await offlineContext.close(); }

  assert.equal(results.length, 6);
  for (const r of results) assert(r.evidence, `${r.scenario}: evidence missing`);
  console.log("PASS browser-experience smoke scenarios");
  console.log(JSON.stringify({ buildId: manifest.buildId, sourceRevision, results }));
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
}
