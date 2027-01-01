#!/usr/bin/env node
// Deterministic UI geometry audit. Screenshots are intentionally untracked evidence.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const testsDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const repo = resolve(testsDir, "../..");
const root = resolve(repo, "lab/public");
const shotsDir = resolve(testsDir, "shots");
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
assert.equal(manifest.sourceRevision, sourceRevision, "manifest sourceRevision must match current git HEAD");
assert.equal(manifest.nativeBoot?.passed, true, "nativeBoot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "nativeFixture gate must pass");
assert.equal(manifest.engineApiVersion, 2, "worker API 2 required");
const timeoutMs = Number(process.env.UI_LAYOUT_TIMEOUT_MS || 120_000);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream", ".webmanifest": "application/manifest+json" };
const checks = [];
const states = [];
let server;
let browser;

async function startServer() {
  server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      const file = resolve(root, pathname === "/" ? "index.html" : `.${pathname}`);
      assert(file === root || file.startsWith(root + sep), "request escaped public root");
      res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(await readFile(file));
    } catch { if (!res.headersSent) res.writeHead(404); res.end("not found"); }
  });
  await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
  return `http://127.0.0.1:${server.address().port}`;
}
function add(state, check, pass, evidence) { checks.push({ state, check, pass: Boolean(pass), evidenceRects: evidence }); }
function rect(r) { return r ? { x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null; }
async function waitForShell(page) {
  await page.waitForFunction(() => /xv6 kernel is booting/.test(document.querySelector("#terminal")?.innerText || "") && /init: starting sh/.test(document.querySelector("#terminal")?.innerText || "") && /\$ $/.test(document.querySelector("#terminal")?.innerText || ""), null, { timeout: timeoutMs });
}
async function capture(page, state, theme, { desktop = true, transportFired = false } = {}) {
  await page.keyboard.press("Tab");
  await page.waitForTimeout(20);
  const key = `${state}-${theme}`;
  const shot = resolve(shotsDir, `${key}.png`);
  const measured = await page.evaluate(({ desktop, transportFired }) => {
    const box = el => { if (!el) return null; const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : el; return { x: r.x, y: r.y, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const visible = el => Boolean(el && !el.hidden && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none");
    const intersect = (a, b) => Boolean(a && b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5);
    const doc = document.documentElement;
    const main = document.querySelector("main");
    const source = document.querySelector(".source-pane");
    const inspector = document.querySelector(".inspector");
    const body = document.querySelector("#inspectorBody");
    const welcome = document.querySelector("#welcomeCard");
    const welcomeRect = visible(welcome) ? box(welcome) : null;
    const sourceRect = box(source), inspectorRect = box(inspector);
    const welcomeIntersections = [
      { target: ".source-pane", rect: sourceRect, intersects: intersect(welcomeRect, sourceRect) },
      { target: ".inspector", rect: inspectorRect, intersects: intersect(welcomeRect, inspectorRect) },
    ];
    const codeLines = [...document.querySelectorAll(".code-line")].map((line, index) => {
      const children = [...line.children].map((child, childIndex) => { const range = document.createRange(); range.selectNodeContents(child); const textRects = [...range.getClientRects()].map(box); return { index: childIndex, className: child.className || "", text: (child.innerText || child.textContent || "").trim().slice(0, 100), rect: box(child), textRects }; });
      const intersections = [];
      for (let i = 0; i < children.length; i++) for (let j = i + 1; j < children.length; j++) {
        for (const a of children[i].textRects) for (const b of children[j].textRects) {
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 0.5 && overlapY > 0.5) intersections.push({ a: children[i], b: children[j], paintedTextRectA: a, paintedTextRectB: b, overlapX, overlapY });
        }
      }
      return { index, text: (line.innerText || "").trim().slice(0, 160), rect: box(line), children, intersections };
    });
    const inspectorBodyRect = box(body), mainRect = box(main);
    const workspaces = { left: box(document.querySelector(".left-workspace")), right: box(document.querySelector(".right-workspace")), terminal: box(document.querySelector(".terminal-panel")) };
    const rightColumnRect = (() => {
      const cpu = box(document.querySelector(".cpu-pane"));
      if (!cpu || !inspectorRect) return mainRect;
      return { left: Math.min(cpu.left, inspectorRect.left), right: Math.max(cpu.right, inspectorRect.right), top: mainRect?.top ?? Math.min(cpu.top, inspectorRect.top), bottom: mainRect?.bottom ?? Math.max(cpu.bottom, inspectorRect.bottom), width: Math.max(cpu.right, inspectorRect.right) - Math.min(cpu.left, inspectorRect.left), height: mainRect?.height || Math.max(cpu.bottom, inspectorRect.bottom) - Math.min(cpu.top, inspectorRect.top) };
    })();
    const panes = [...document.querySelectorAll(".pane, .inspector, .terminal-panel")].map(el => ({ selector: el.className, rect: box(el), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY, scrollable: el.scrollHeight > el.clientHeight + 1 }));
    const internalScroll = [...document.querySelectorAll("#inspectorBody, #terminal")].map(el => ({ selector: el.id ? `#${el.id}` : el.className, rect: box(el), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, overflowY: getComputedStyle(el).overflowY, scrollable: el.scrollHeight > el.clientHeight + 1 }));
    const transport = [...document.querySelectorAll(".transport button")].map(el => ({ id: el.id, label: (el.innerText || "").trim(), visible: visible(el), disabled: el.disabled, rect: box(el) }));
    const mobileButtons = [...document.querySelectorAll("#mobilePaneSwitcher [data-pane]")].map(el => ({ pane: el.dataset.pane, pressed: el.getAttribute("aria-pressed"), rect: box(el) }));
    const active = document.activeElement;
    const activeStyle = active ? getComputedStyle(active) : null;
    const focus = active ? { tag: active.tagName, id: active.id || "", className: active.className || "", outlineStyle: activeStyle.outlineStyle, outlineWidth: activeStyle.outlineWidth, outlineColor: activeStyle.outlineColor, boxShadow: activeStyle.boxShadow, rect: box(active) } : null;
    return {
      viewport: { width: innerWidth, height: innerHeight, scrollWidth: doc.scrollWidth, scrollHeight: doc.scrollHeight },
      main: mainRect,
      welcome: { visible: Boolean(welcomeRect), rect: welcomeRect, intersections: welcomeIntersections, transportFired },
      codeLines,
      workspaces,
      detailMode: main?.dataset.detailMode || "",
      mobilePane: main?.dataset.mobilePane || "",
      mobileButtons,
      inspectorBody: { rect: inspectorBodyRect, rightColumnRect, heightRatio: rightColumnRect?.height ? inspectorBodyRect.height / rightColumnRect.height : null },
      panes,
      internalScroll,
      transport,
      focus,
      theme: document.documentElement.dataset.theme || "unknown",
      status: document.querySelector("#statusBadge")?.innerText || "",
      terminalTail: (document.querySelector("#terminal")?.innerText || "").slice(-220),
    };
  }, { desktop, transportFired });
  await page.screenshot({ path: shot, fullPage: true, timeout: 20_000 });
  const horizontalPass = measured.viewport.scrollWidth <= measured.viewport.width;
  add(key, "G1-horizontal-overflow", horizontalPass, { viewport: measured.viewport, main: measured.main });
  add(key, "G2-single-viewport-desktop", !desktop || measured.viewport.scrollHeight <= measured.viewport.height, { viewport: measured.viewport, main: measured.main });
  const collisions = measured.codeLines.flatMap(line => line.intersections.map(overlap => ({ line: line.index, lineText: line.text, lineRect: line.rect, ...overlap })));
  add(key, "G3-code-column-overlap", collisions.length === 0, collisions.length ? { collisionCount: collisions.length, firstCollisions: collisions.slice(0, 5) } : { lineCount: measured.codeLines.length, sample: measured.codeLines.slice(0, 2) });
  const welcomeCollision = measured.welcome.intersections.filter(item => item.intersects);
  const welcomePass = !measured.welcome.visible || (!transportFired && state === "s1-entry-paused") || (!transportFired && welcomeCollision.length === 0);
  add(key, "G4-welcome-overlay-after-transport", welcomePass, { welcome: measured.welcome.rect, intersections: measured.welcome.intersections, transportFired });
  const { left, right, terminal } = measured.workspaces;
  const columnsValid = !desktop || Boolean(left && right && left.right <= right.left + 1 && right.height >= left.height - 1);
  add(key, "G5-desktop-workspace-columns", columnsValid, { left, right, expected: "non-overlapping source and full-height detail columns" });
  const terminalContained = !desktop || Boolean(terminal && left && terminal.left >= left.left - 1 && terminal.right <= left.right + 1 && terminal.bottom <= left.bottom + 1);
  add(key, "G6-terminal-contained-in-source-column", terminalContained, { terminal, left });
  const bodyRatio = measured.inspectorBody.heightRatio;
  add(key, "G7-inspector-body-floor", !desktop || bodyRatio === null || bodyRatio >= 0.30, { inspectorBody: measured.inspectorBody.rect, rightColumn: measured.inspectorBody.rightColumnRect, ratio: bodyRatio, minimumRatio: 0.30 });
  const internalScroll = measured.internalScroll;
  const scrollPass = internalScroll.every(p => p.overflowY === "auto" || p.overflowY === "scroll");
  add(key, "G8-contained-pane-scroll", scrollPass, { panes: measured.panes, requiredInternalScroll: internalScroll });
  if (!desktop) {
    const selectedVisible = measured.panes.filter(p => p.rect && p.rect.width > 0 && p.rect.height > 0 && /source-pane|cpu-pane|inspector|terminal-panel/.test(p.selector));
    const selectedName = measured.mobilePane;
    const oneSelected = ["source", "cpu", "inspector", "terminal"].includes(selectedName) &&
      measured.mobileButtons.filter(button => button.pressed === "true").length === 1 &&
      measured.mobileButtons.find(button => button.pane === selectedName)?.pressed === "true" &&
      selectedVisible.length <= 2;
    add(key, "G9-mobile-selected-pane", oneSelected, { selectedName, selectedVisible, buttons: measured.mobileButtons });
  }
  if (desktop) {
    const outside = measured.transport.filter(b => !b.visible || !b.rect || b.rect.left < 0 || b.rect.top < 0 || b.rect.right > measured.viewport.width || b.rect.bottom > measured.viewport.height);
    const focusPass = Boolean(measured.focus && ((measured.focus.outlineStyle !== "none" && parseFloat(measured.focus.outlineWidth) > 0) || measured.focus.boxShadow !== "none"));
    add(key, "G8-transport-visible-in-viewport", outside.length === 0, { transport: measured.transport, outside });
    add(key, "G8-tab-focus-ring", focusPass, { focus: measured.focus });
  } else {
    add(key, "G8-transport-visible-in-viewport", true, { applicable: false, reason: "desktop-only requirement" });
    add(key, "G8-tab-focus-ring", true, { applicable: false, reason: "desktop-only requirement" });
  }
  states.push({ state: key, screenshot: shot, viewport: measured.viewport, status: measured.status, theme: measured.theme, codeLineCount: measured.codeLines.length });
}
async function setTheme(page, theme) {
  const current = await page.evaluate(() => document.documentElement.dataset.theme || "light");
  if (current !== theme) await page.locator("#btnTheme").click();
  await page.waitForFunction(wanted => document.documentElement.dataset.theme === wanted, theme, { timeout: 5_000 });
}
async function tabFocusCheck(page) { await page.keyboard.press("Tab"); await page.waitForTimeout(20); }

try {
  await mkdir(shotsDir, { recursive: true });
  const baseUrl = await startServer();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  console.log(`browser=${browser.version()} buildId=${manifest.buildId} sourceRevision=${sourceRevision}`);

  const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktopContext.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.goto(baseUrl, { waitUntil: "load", timeout: timeoutMs });
  await page.waitForFunction(() => document.querySelector("#statusBadge")?.innerText && document.querySelector("#statusBadge")?.innerText !== "starting", null, { timeout: timeoutMs });
  await tabFocusCheck(page);
  await setTheme(page, "light");
  await capture(page, "s1-entry-paused", "light", { transportFired: false });
  await setTheme(page, "dark");
  await capture(page, "s1-entry-paused", "dark", { transportFired: false });
  await setTheme(page, "light");

  await page.locator("#btnWelcomeShell").click();
  await waitForShell(page);
  await page.locator("#terminalToggle").click();
  await tabFocusCheck(page);
  await capture(page, "s2-shell", "light", { transportFired: true });
  await setTheme(page, "dark");
  await capture(page, "s2-shell", "dark", { transportFired: true });
  await setTheme(page, "light");

  await page.locator("#tabDisasm").click();
  await page.waitForFunction(() => !document.querySelector("#disasmView")?.hidden && document.querySelectorAll("#disasmView .code-line").length > 0, null, { timeout: timeoutMs });
  await capture(page, "s3-disassembly", "light", { transportFired: true });
  await setTheme(page, "dark");
  await capture(page, "s3-disassembly", "dark", { transportFired: true });
  await setTheme(page, "light");

  const inspectorTabs = ["overview", "memory", "processes", "traps", "timeline", "guided", "recipe"];
  for (const tab of inspectorTabs) {
    const button = page.locator(`[data-inspector="${tab}"]`);
    await button.click();
    if (tab === "guided") {
      const selector = page.locator("#inspectorBody select").first();
      await selector.waitFor({ state: "visible" });
      await selector.selectOption("B");
      await page.waitForFunction(() => document.querySelectorAll("#inspectorBody .lesson-step").length > 0, null, { timeout: timeoutMs });
    }
    await capture(page, `s4-${tab}`, "light", { transportFired: true });
    await setTheme(page, "dark");
    await capture(page, `s4-${tab}`, "dark", { transportFired: true });
    await setTheme(page, "light");
  }
  await page.locator('[data-inspector="guided"]').click();
  await page.locator("#inspectorBody select").first().selectOption("B");
  await page.waitForFunction(() => document.querySelectorAll("#inspectorBody .lesson-step").length > 0, null, { timeout: timeoutMs });
  await capture(page, "s5-lesson-b", "light", { transportFired: true });
  await setTheme(page, "dark");
  await capture(page, "s5-lesson-b", "dark", { transportFired: true });
  await desktopContext.close();

  const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true });
  const mobile = await mobileContext.newPage();
  mobile.setDefaultTimeout(timeoutMs);
  await mobile.goto(baseUrl, { waitUntil: "load", timeout: timeoutMs });
  await mobile.waitForFunction(() => document.querySelector("#statusBadge")?.innerText && document.querySelector("#statusBadge")?.innerText !== "starting", null, { timeout: timeoutMs });
  await mobile.locator("#btnWelcomeShell").click();
  await waitForShell(mobile);
  await capture(mobile, "s6-mobile-shell", "light", { desktop: false, transportFired: true });
  await setTheme(mobile, "dark");
  await capture(mobile, "s6-mobile-shell", "dark", { desktop: false, transportFired: true });
  await mobileContext.close();

  const failed = checks.filter(check => !check.pass);
  const summary = { buildId: manifest.buildId, sourceRevision, states, checkCount: checks.length, failedCount: failed.length, checks, failed };
  console.log(failed.length ? "FAIL ui-layout-checks" : "PASS ui-layout-checks");
  console.log(JSON.stringify(summary));
  if (failed.length) process.exitCode = 1;
} finally {
  await browser?.close();
  if (server) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
}
