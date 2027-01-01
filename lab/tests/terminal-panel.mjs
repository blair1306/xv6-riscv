#!/usr/bin/env node
// Real-browser layout + pane-switch interaction checks using the real xv6 guest worker.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const repo = resolve(new URL(".", import.meta.url).pathname, "../..");
const root = resolve(repo, "lab/public");
const shots = resolve(repo, "lab/tests/shots/terminal-panel");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream", ".webmanifest": "application/manifest+json" };
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = resolve(root, pathname === "/" ? "index.html" : `.${pathname}`);
    assert(file === root || file.startsWith(root + sep));
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { if (!res.headersSent) res.writeHead(404); res.end("not found"); }
});
await mkdir(shots, { recursive: true });
await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "networkidle" });
  const entryPosition = await page.locator("#positionLabel").innerText();
  await page.locator("#btnFollow").click();
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "inspector", "lesson shortcut opens Inspector");
  assert.equal(await page.locator("#positionLabel").innerText(), entryPosition, "opening a lesson must not advance the guest");
  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: 120_000 });
  await page.locator("#terminalToggle").click();
  await page.waitForFunction(() => document.querySelector("#toast")?.hidden, null, { timeout: 5_000 });
  assert.equal(await page.locator("#terminalInput").isVisible(), false, "desktop command input stays hidden while collapsed");
  const outputPreview = await page.locator("#terminalStatus").innerText();
  assert.match(outputPreview, /init: starting sh.*\$/i, `collapsed preview should retain the latest prompt: ${outputPreview}`);
  assert.doesNotMatch(outputPreview, /raw UART bytes/i);
  const desktop = await page.evaluate(() => {
    const box = s => { const r = document.querySelector(s).getBoundingClientRect(); return { x:r.x, y:r.y, width:r.width, height:r.height, right:r.right, bottom:r.bottom }; };
    return { source:box(".source-pane"), left:box(".left-workspace"), right:box(".right-workspace"), terminal:box(".terminal-panel"), output:getComputedStyle(document.querySelector("#terminal")).display, horizontalOverflow:document.documentElement.scrollWidth > innerWidth };
  });
  assert(!desktop.horizontalOverflow, JSON.stringify(desktop));
  assert(desktop.right.height > desktop.source.height + 45, JSON.stringify(desktop));
  assert(desktop.left.width / (desktop.left.width + desktop.right.width) >= 0.58, JSON.stringify(desktop));
  assert(desktop.terminal.height <= 56 && desktop.output === "none", JSON.stringify(desktop));
  const crashGeometry = await page.evaluate(() => {
    const banner = document.querySelector("#crashBanner");
    banner.hidden = false;
    const main = document.querySelector("#main").getBoundingClientRect();
    const rect = banner.getBoundingClientRect();
    const restart = document.querySelector("#btnRestartWorker").getBoundingClientRect();
    const result = { mainTop:main.top, mainBottom:main.bottom, top:rect.top, bottom:rect.bottom, restartTop:restart.top, restartBottom:restart.bottom };
    banner.hidden = true;
    return result;
  });
  assert(crashGeometry.top >= crashGeometry.mainTop && crashGeometry.bottom <= crashGeometry.mainBottom, `crash banner must occupy visible full-width grid row: ${JSON.stringify(crashGeometry)}`);
  assert(crashGeometry.restartTop >= crashGeometry.top && crashGeometry.restartBottom <= crashGeometry.bottom, JSON.stringify(crashGeometry));
  const cpuSummary = await page.locator("#cpuSummary").innerText();
  assert.match(cpuSummary, /PC\s+0x/i);
  assert.match(cpuSummary, /Priv\s+[MSU]/i);
  assert.match(cpuSummary, /Last-stop delta:/);
  assert(await page.locator("#cpuSummary").evaluate(el => el.getBoundingClientRect().height < 90), "summary should be compact");
  assert.equal(await page.locator("#terminalInput").isVisible(), false);
  const positionBeforeViewChanges = await page.locator("#positionLabel").innerText();
  await page.screenshot({ path: `${shots}/desktop-1280-compact.png` });
  await page.keyboard.press("/");
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "true", "/ expands terminal");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "terminalInput", "/ focuses command input");
  await page.locator("#terminalInput").fill("echo draft-kept");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "terminalToggle", "collapsing from the input restores focus to toggle");
  assert.equal(await page.locator("#terminalInput").inputValue(), "echo draft-kept");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "true");
  const expandedTerminal = await page.locator(".terminal-panel").evaluate(el => el.getBoundingClientRect().height);
  assert(expandedTerminal >= 180 && expandedTerminal <= 270, String(expandedTerminal));
  const rightAfterExpand = await page.locator(".right-workspace").evaluate(el => el.getBoundingClientRect().height);
  assert(Math.abs(rightAfterExpand - desktop.right.height) < 1, "terminal expansion must not resize right details");
  await page.screenshot({ path: `${shots}/desktop-1280-expanded.png` });

  const overviewText = await page.locator("#inspectorBody").innerText();
  await page.locator("#detailCpu").click();
  assert.equal(await page.locator("#detailCpu").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".inspector").isVisible(), false);
  assert.equal(await page.locator(".cpu-pane").isVisible(), true);
  await page.locator("#detailInspector").click();
  assert.equal(await page.locator("#detailInspector").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".inspector").isVisible(), true);
  assert.equal(await page.locator("#inspectorBody").innerText(), overviewText, "inspector DOM/state survives CPU detail tab");
  assert.equal(await page.locator("#positionLabel").innerText(), positionBeforeViewChanges, "detail switches must not advance the guest");
  await page.screenshot({ path: `${shots}/desktop-1280-inspector.png` });
  await page.keyboard.press("/");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "terminalInput");
  await page.locator("#terminalInput").fill("echo background-preview");
  await page.locator('#terminalForm button[type="submit"]').click();
  await page.waitForFunction(() => /Queued 24 bytes/i.test(document.querySelector("#toast")?.textContent || ""), null, { timeout: 10_000 });
  await page.locator("#terminalInput").focus();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".terminal-panel").getAttribute("data-terminal-collapsed"), "true");
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => /echo background-preview\r?\nbackground-preview\r?\n\$ /.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: 120_000 });
  assert.equal(await page.locator(".terminal-panel").getAttribute("data-terminal-collapsed"), "true", "new output must not auto-expand the collapsed terminal");
  assert.match(await page.locator("#terminalStatus").innerText(), /background-preview/);
  await page.locator("#detailCpu").click();
  await page.locator("#detailCpu").focus();
  await page.setViewportSize({ width: 901, height: 720 });
  const nearBreakpoint = await page.evaluate(() => ({ width:innerWidth, scrollWidth:document.documentElement.scrollWidth }));
  assert(nearBreakpoint.scrollWidth <= nearBreakpoint.width, JSON.stringify(nearBreakpoint));
  const beforeMobile = await page.evaluate(() => ({ active:document.activeElement?.outerHTML?.slice(0,120), pane:document.querySelector("#main").dataset.mobilePane, detail:document.querySelector("#main").dataset.detailMode }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(50);
  const responsiveFocus = await page.evaluate(() => ({ active:document.activeElement?.outerHTML?.slice(0,120), pane:document.activeElement?.dataset?.pane, detail:document.querySelector("#main").dataset.detailMode }));
  assert.equal(responsiveFocus.pane, "cpu", `focus transfers from hidden detail controls at responsive breakpoint: ${JSON.stringify({ beforeMobile, responsiveFocus })}`);
  const mobileNoOverflow = await page.evaluate(() => ({ width:innerWidth, scrollWidth:document.documentElement.scrollWidth }));
  assert(mobileNoOverflow.scrollWidth <= mobileNoOverflow.width, JSON.stringify(mobileNoOverflow));
  const transportScroll = await page.locator(".transport").evaluate(el => ({ scrollWidth:el.scrollWidth, clientWidth:el.clientWidth }));
  assert(transportScroll.scrollWidth > transportScroll.clientWidth, "secondary transport controls remain in a contained horizontal action row");
  await page.locator("#btnEntry").scrollIntoViewIfNeeded();
  const entryReachable = await page.locator("#btnEntry").evaluate(el => {
    const r=el.getBoundingClientRect(), nav=el.closest(".transport").getBoundingClientRect();
    return r.left >= nav.left && r.right <= nav.right;
  });
  assert(entryReachable, "horizontal transport row can reveal its secondary actions");
  await page.locator(".transport").evaluate(el => { el.scrollLeft=0; });
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "cpu", "desktop CPU detail selection transfers to matching mobile pane");
  await page.locator("#mobilePaneSwitcher [data-pane=terminal]").click();
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "terminal", "Run to shell opens Terminal on mobile");
  assert(await page.locator("#terminal").isVisible());
  assert.equal(await page.locator(".detail-mode-tabs").isVisible(), false, "desktop detail switcher is hidden on mobile");
  assert.equal(await page.locator("#terminalToggle").isVisible(), false, "dedicated mobile Terminal has no redundant output toggle");
  assert(await page.locator("#terminalInput").isVisible(), "mobile command input is available in dedicated Terminal view");
  await page.locator("#mobilePaneSwitcher [data-pane=inspector]").click();
  assert(await page.locator(".inspector").isVisible());
  assert.equal(await page.locator(".cpu-summary-wrap").isVisible(), false, "mobile Inspector view shows one selected pane");
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "inspector");
  await page.screenshot({ path: `${shots}/mobile-390-inspector.png` });
  const mobilePosition = await page.locator("#positionLabel").innerText();
  await page.locator('[data-inspector="guided"]').click();
  assert.match(await page.locator("#inspectorBody").innerText(), /Guided investigations/);
  await page.locator("#inspectorBody").evaluate(el => { el.scrollTop = Math.min(120, el.scrollHeight); });
  const lessonScroll = await page.locator("#inspectorBody").evaluate(el => el.scrollTop);
  const sourceLinks = await page.locator("#inspectorBody button.link[data-source-line]").evaluateAll(es => es.map(el => ({ file: el.dataset.sourceFile, line: Number(el.dataset.sourceLine), text: el.innerText })));
  const sourceTarget = sourceLinks.findLast(link => link.line > 50) || sourceLinks.at(-1);
  assert(sourceTarget, "lesson must expose a mapped source link");
  const sourceLink = page.locator("#inspectorBody button.link[data-source-line]").filter({ hasText: sourceTarget.text }).last();
  await page.locator("#sourceView").evaluate(el => { el.scrollTop = 0; });
  await sourceLink.click();
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "source", "source links open the Source pane");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sourceView", "source navigation moves focus into source");
  const targetGeometry = await page.locator(`#sourceView [data-source-line="${sourceTarget.line}"]`).evaluate(el => {
    const view = document.querySelector("#sourceView").getBoundingClientRect(), target = el.getBoundingClientRect();
    return { viewTop:view.top, viewBottom:view.bottom, targetTop:target.top, targetBottom:target.bottom, selected:el.classList.contains("selected-source") };
  });
  assert(targetGeometry.targetTop >= targetGeometry.viewTop && targetGeometry.targetBottom <= targetGeometry.viewBottom, `requested off-screen source target must be visible: ${JSON.stringify({ sourceTarget, targetGeometry })}`);
  assert(targetGeometry.selected, JSON.stringify({ sourceTarget, targetGeometry }));
  assert.equal(await page.locator("#positionLabel").innerText(), mobilePosition, "source navigation must not advance guest");
  const stickyNavigation = await page.evaluate(() => ({
    nav:document.querySelector("#mobilePaneSwitcher").getBoundingClientRect().toJSON(),
    topbar:document.querySelector(".topbar").getBoundingClientRect().toJSON(),
    viewportHeight:innerHeight,
  }));
  assert(stickyNavigation.nav.top >= stickyNavigation.topbar.bottom - 1, JSON.stringify(stickyNavigation));
  assert(stickyNavigation.nav.bottom <= stickyNavigation.viewportHeight, JSON.stringify(stickyNavigation));
  await page.waitForFunction(() => document.querySelector("#toast")?.hidden, null, { timeout: 5_000 });
  await page.screenshot({ path: `${shots}/mobile-390-source.png` });
  await page.keyboard.press("/");
  assert.equal(await page.locator("#main").getAttribute("data-mobile-pane"), "terminal", "mobile / reveals the dedicated Terminal pane");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "terminalInput", "mobile / focuses the guest input");
  await page.locator("#mobilePaneSwitcher [data-pane=inspector]").click();
  assert(await page.locator('[data-inspector="guided"]').evaluate(el => el.classList.contains("active")));
  assert.match(await page.locator("#inspectorBody").innerText(), /Guided investigations/);
  assert.equal(await page.locator("#inspectorBody").evaluate(el => el.scrollTop), lessonScroll, "lesson scroll location survives visiting Source");
    await page.locator("#mobilePaneSwitcher [data-pane=terminal]").focus();
   await page.keyboard.press("Space");
   assert(await page.locator("#terminal").isVisible());
  await page.locator("#terminalInput").fill("echo draft-kept");
  const mobileTerminal = await page.evaluate(() => ({
    width:innerWidth, scrollWidth:document.documentElement.scrollWidth,
     switcher:[...document.querySelectorAll("#mobilePaneSwitcher [data-pane]")].map(b=>({label:b.textContent,selected:b.getAttribute("aria-pressed"),height:b.getBoundingClientRect().height})),
     terminal:document.querySelector(".terminal-panel").getBoundingClientRect().height,
     topbar:document.querySelector(".topbar").getBoundingClientRect().toJSON(),
     brand:document.querySelector(".brand").getBoundingClientRect().toJSON(),
     statusline:document.querySelector(".statusline").getBoundingClientRect().toJSON(),
     transport:document.querySelector(".transport").getBoundingClientRect().toJSON(),
     scrollY:scrollY,
  }));
  assert(mobileTerminal.scrollWidth <= mobileTerminal.width, JSON.stringify(mobileTerminal));
   assert(mobileTerminal.terminal >= 240, JSON.stringify(mobileTerminal));
  assert(mobileTerminal.switcher.every(b => b.height >= 44), JSON.stringify(mobileTerminal));
   assert.equal(await page.locator("#terminalInput").inputValue(), "echo draft-kept");
   assert(await page.locator("#terminalInput").evaluate(el => el.getBoundingClientRect().height >= 44), "touch command field meets minimum target height");
   await page.waitForFunction(() => document.querySelector("#toast")?.hidden, null, { timeout: 5_000 });
   await page.screenshot({ path: `${shots}/mobile-390-terminal.png` });
  await page.setViewportSize({ width: 390, height: 600 });
  const shortMobile = await page.evaluate(() => {
    const input = document.querySelector("#terminalInput").getBoundingClientRect();
    return { width:innerWidth, height:innerHeight, scrollWidth:document.documentElement.scrollWidth, inputTop:input.top, inputBottom:input.bottom, inputHeight:input.height, topbarHeight:document.querySelector(".topbar").getBoundingClientRect().height };
  });
  assert(shortMobile.scrollWidth <= shortMobile.width, JSON.stringify(shortMobile));
  assert(shortMobile.inputTop >= 0 && shortMobile.inputBottom <= shortMobile.height, `command input stays reachable in short viewport: ${JSON.stringify(shortMobile)}`);
  assert(shortMobile.inputHeight >= 44, JSON.stringify(shortMobile));
  const beforeBreakpoint = await page.evaluate(() => ({
    position: document.querySelector("#positionLabel")?.textContent,
    output: document.querySelector("#terminal")?.textContent,
    input: document.querySelector("#terminalInput")?.value,
  }));
  await page.setViewportSize({ width: 901, height: 600 });
  await page.setViewportSize({ width: 900, height: 600 });
  const afterBreakpoint = await page.evaluate(() => ({
    position: document.querySelector("#positionLabel")?.textContent,
    output: document.querySelector("#terminal")?.textContent,
    input: document.querySelector("#terminalInput")?.value,
  }));
  assert.deepEqual(afterBreakpoint, beforeBreakpoint, "crossing the 900px breakpoint must preserve guest position, serial output, and draft input");
  await page.setViewportSize({ width: 390, height: 600 });
  await page.locator("#mobilePaneSwitcher [data-pane=inspector]").click();
  await page.locator("#mobilePaneSwitcher [data-pane=terminal]").click();
  assert.equal(await page.locator("#terminalInput").inputValue(), "echo draft-kept");
  assert.match(await page.locator("#terminal").textContent(), /xv6 kernel is booting/);
  await page.locator("#mobilePaneSwitcher [data-pane=terminal]").focus();
  await page.setViewportSize({ width: 901, height: 720 });
  assert.equal(await page.evaluate(() => document.activeElement?.id), "terminalToggle", "mobile Terminal focus transfers to desktop toggle");
  await page.setViewportSize({ width: 390, height: 600 });
  await page.waitForFunction(() => document.activeElement?.dataset?.pane === "terminal", null, { timeout: 2_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.pane), "terminal", "hidden desktop toggle focus transfers back to mobile pane control");
  console.log(JSON.stringify({ pass:true, desktop, expandedTerminal, mobileNoOverflow, mobileTerminal, screenshots:shots }));
} finally {
  await browser.close();
  await new Promise(ok => server.close(ok));
}
