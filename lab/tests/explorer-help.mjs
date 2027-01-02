#!/usr/bin/env node
// Help must remain local UI, usable on desktop and touch, over a real guest.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(process.argv[2] || "lab/public");
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true, "test bundle requires native guest boot evidence");
const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const path = resolve(root, pathname === "/" ? "index.html" : `.${pathname}`);
    assert(path.startsWith(root + sep) || path === root);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream" });
    res.end(await readFile(path));
  } catch { res.writeHead(404); res.end(); }
});
let browser;
try {
  await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport, hasTouch: viewport.width === 390 });
    await page.addInitScript(() => {
      const NativeWorker = Worker;
      window.__helpRpc = 0;
      window.Worker = class extends NativeWorker {
        postMessage(message, ...rest) {
          window.__helpRpc++;
          if (window.__delayOneInspect && message?.type === "inspect") {
            window.__delayOneInspect = false;
            window.__delayedInspectStarted = true;
            setTimeout(() => super.postMessage(message, ...rest), 450);
            return;
          }
          return super.postMessage(message, ...rest);
        }
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => document.querySelector("#buildLabel")?.textContent.includes("build "), null, { timeout: 120000 });
    await page.waitForFunction(() => {
      const status = document.querySelector("#statusBadge")?.textContent?.trim();
      return status && status !== "starting";
    }, null, { timeout: 120000 });
    await page.locator("#btnWelcomeClose").click();
    const inspectorPane = page.locator('#mobilePaneSwitcher [data-pane="inspector"]');
    if (await inspectorPane.isVisible()) await inspectorPane.click();
    const expected = {
      overview: /Next line|breakpoints/,
      memory: /Effective privilege|hypothetical/,
      "page-tables": /PTE flags|hypothetical/,
      processes: /channel|samples/,
      traps: /origin mode|origin privilege/,
      files: /Buffer-cache|durable/,
      timeline: /history boundary|Branch/,
      guided: /Opening a step|evidence status/,
      recipe: /Preview|recipe text/,
    };
    const overviewSummary = page.locator("#inspectorHelpSlot summary");
    await overviewSummary.focus();
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "SUMMARY", "help summary is keyboard focusable");
    const beforeInitialHelp = await page.evaluate(() => window.__helpRpc);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#inspectorHelpSlot details").getAttribute("open"), "");
    assert.equal(await page.evaluate(() => window.__helpRpc), beforeInitialHelp, "keyboard help toggle must not call worker");
    await page.keyboard.press("Enter");
    for (const [tab, pattern] of Object.entries(expected)) {
      await page.locator(`[data-inspector="${tab}"]`).click();
      const summary = page.locator("#inspectorHelpSlot summary");
      await page.waitForFunction(() => !!document.querySelector("#inspectorHelpSlot details"));
      assert.match(await page.locator("#inspectorHelpSlot").textContent(), pattern, `${tab} help context`);
      await page.waitForTimeout(250); // let any pane-data inspection finish before measuring help-only RPCs
      const before = await page.evaluate(() => window.__helpRpc);
      if (viewport.width === 390) await summary.tap();
      else { await summary.focus(); await page.keyboard.press("Enter"); }
      assert.equal(await page.evaluate(() => window.__helpRpc), before, `${tab} help must not call worker`);
      assert.equal(await page.locator("#inspectorHelpSlot details").getAttribute("open"), "");
    }
    // After a real Walk rerender, persistent guidance remains present.
    await page.locator('[data-inspector="memory"]').click();
    await page.locator("#inspectorHelpSlot summary").click();
    await page.getByRole("button", { name: "Walk", exact: true }).click();
    await page.waitForFunction(() => !!document.querySelector("#inspectorBody .sv39-final"), null, { timeout: 30000 });
    assert.match(await page.locator("#inspectorHelpSlot").textContent(), /Effective privilege|hypothetical/);
    assert.equal(await page.locator("#inspectorHelpSlot details").getAttribute("open"), "", "help stays open through Walk's body rerender");

    // A delayed stale Memory render must not replace the current Traps guidance.
    await page.locator('[data-inspector="memory"]').click();
    await page.evaluate(() => { window.__delayOneInspect = true; });
    await page.getByRole("button", { name: "Walk", exact: true }).click();
    await page.waitForFunction(() => window.__delayedInspectStarted === true, null, { timeout: 10000 });
    await page.locator('[data-inspector="traps"]').click();
    await page.waitForTimeout(550);
    assert.match(await page.locator("#inspectorHelpSlot").textContent(), /origin mode|origin privilege/);
    if (await page.locator("#detailCpu").isVisible()) {
      await page.locator("#detailCpu").click();
      await page.locator(".cpu-view-help summary").focus();
      const before = await page.evaluate(() => window.__helpRpc);
      await page.keyboard.press("Enter");
      assert.match(await page.locator(".cpu-view-help").innerText(), /trap origin/);
      assert.equal(await page.evaluate(() => window.__helpRpc), before, "CPU help must not call worker");
    }
    await page.close();
  }
  console.log("Explorer help passed: desktop + 390px, real guest initialized, keyboard/touch details, zero help RPCs.");
} finally { await browser?.close(); server.close(); }
