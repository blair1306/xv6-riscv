import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    let path = resolve(root, `.${new URL(req.url, "http://localhost").pathname}`);
    if (path === root) path = resolve(root, "index.html");
    assert(path.startsWith(root + sep), "path escaped public root");
    const body = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});

let browser;
try {
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.addInitScript(() => {
    window.__workerPosts = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      postMessage(message, ...rest) {
        window.__workerPosts.push(message?.type);
        return super.postMessage(message, ...rest);
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForSelector("#detailFocus");
  await page.locator("#btnWelcomeShell").click();
  await page.waitForFunction(() => document.querySelector("#terminal").textContent.includes("$"), null, { timeout: 180_000 });
  await page.waitForFunction(() => !document.querySelector("#btnRun").disabled, null, { timeout: 180_000 });

  const split = await page.evaluate(() => {
    const source = document.querySelector(".source-pane").getBoundingClientRect().width;
    const details = document.querySelector("#rightWorkspace").getBoundingClientRect().width;
    return source / (source + details);
  });
  assert(Math.abs(split - 0.4) < 0.025, `expected 40/60 split, got source=${(split * 100).toFixed(1)}%`);

  await page.locator("#detailFocus").focus();
  await page.keyboard.press("Enter");
  const postsBeforeLayout = await page.evaluate(() => window.__workerPosts.length);
  assert.equal(await page.locator("#detailFocus").getAttribute("aria-pressed"), "true");
  assert(await page.evaluate(() => document.querySelector("#rightWorkspace").getBoundingClientRect().width > 1000), "details did not use full workbench");
  await page.locator("#terminalToggle").click();
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "false");
  await page.locator("#terminalToggle").click();
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "true");
  assert(await page.locator("#terminal").isVisible(), "expanded terminal output hidden");
  await page.locator("#terminalToggle").click();
  assert.equal(await page.locator("#terminalToggle").getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => window.__workerPosts.length), postsBeforeLayout, "layout/terminal changes sent worker RPC");

  await page.locator("#btnLayout").click();
  assert.equal(await page.locator("#courseView").isVisible(), true);
  assert.equal(await page.locator(".left-workspace").isVisible(), false);
  assert.equal(await page.locator("#rightWorkspace").isVisible(), false);
  await page.locator("#courseChapters .chapter-link").filter({ hasText: /^4\./ }).click();
  await page.getByRole("button", { name: "Begin at question 1" }).click();
  const sourceJump = page.locator(".course-source-link").first();
  await sourceJump.waitFor({ state: "visible", timeout: 5000 });
  await sourceJump.click();
  assert.equal(await page.locator("#main").getAttribute("data-layout"), "explorer");
  assert.equal(await page.locator("#main").getAttribute("data-detail-focus"), "false");
  assert.equal(await page.evaluate(() => document.activeElement.id), "sourceView", "source jump did not move focus to visible source");
  assert(await page.locator(".code-line.selected-source").count(), "requested lesson source line was not selected");
  assert(await page.evaluate(() => {
    const view = document.querySelector("#sourceView").getBoundingClientRect();
    const line = document.querySelector("#sourceView .selected-source").getBoundingClientRect();
    return line.top >= view.top && line.bottom <= view.bottom;
  }), "lesson source line was not scrolled into view");

  await page.locator("#detailFocus").focus();
  await page.keyboard.press("Enter");
  await page.locator("#btnLayout").click();
  await page.locator("#btnExplorer").click();
  assert.equal(await page.locator("#main").getAttribute("data-detail-focus"), "true", "ordinary layout switch did not preserve focus preference");
  await page.locator("#detailFocus").click();

  await page.locator("#detailFocus").focus();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.pane), "source", "focus did not transfer to mobile pane switcher");
  assert.equal(await page.locator("#detailFocus").isVisible(), false);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => document.activeElement.id), "tabSource", "focus did not transfer back to source control");
  assert(await page.locator("#sourceView").isVisible(), "source hidden after breakpoint return");
  console.log(`layout-focus PASS: guest shell, source=${(split * 100).toFixed(1)}%, full details, no layout RPC, Course jump, mobile 390px, focus transfer`);
} finally {
  await browser?.close();
  server.close();
}
