import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(new URL("../public", import.meta.url).pathname);
const mime = { ".html":"text/html", ".js":"text/javascript", ".css":"text/css", ".wasm":"application/wasm", ".json":"application/json", ".img":"application/octet-stream", ".bin":"application/octet-stream", ".webmanifest":"application/manifest+json" };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = resolve(root, `.${path === "/" ? "/index.html" : path}`);
    assert(file.startsWith(root + sep));
    res.writeHead(200, { "content-type":mime[extname(file)] || "application/octet-stream", "cache-control":"no-store" });
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
const browser = await chromium.launch({ executablePath:process.env.CHROME_BIN || "/usr/bin/google-chrome", headless:true, args:["--no-sandbox"] });
const results = [];
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport:{ width, height:850 }, isMobile:width < 500, hasTouch:width < 500 });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", e => pageErrors.push(e.message));
    await page.addInitScript(() => {
      window.workerRpcCount = 0;
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(...args) { window.workerRpcCount++; return post.apply(this, args); };
    });
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.locator("#btnWelcomeShell").click();
      await page.waitForFunction(() => {
        const text = document.querySelector("#terminal")?.innerText || "";
        return text.includes("xv6 kernel is booting") && text.includes("init: starting sh") && /\$ $/.test(text);
      }, null, { timeout:120_000 });
      const csrNote = await page.evaluate(async () => {
        const { explainInstruction } = await import("./disasm-explain.js");
        return explainInstruction("csrr a5,mcounteren");
      });
      assert.match(csrNote, /^Interpretation: Reads mcounteren into a5 without changing it\./, "the browser-loaded explanation module provides the CSR interpretation");
      if (width < 500) await page.locator('#mobilePaneSwitcher [data-pane="source"]').click();
      await page.locator("#tabSource").click();
      await page.waitForFunction(() => document.querySelectorAll("#sourceView .code-line").length > 0);
      const sourceRow = page.locator("#sourceView .code-line").first();
      await sourceRow.click();
      const sourceSelection = await page.locator("#sourceView .selected-source").getAttribute("data-source-line");
      const sourceFile = await page.locator("#sourceView .selected-source").innerText();
      await page.locator("#tabDisasm").click();
      const firstTabStop = page.locator("#disasmView .code-line[tabindex='0']");
      await firstTabStop.waitFor();
      const baseline = await page.evaluate(() => window.workerRpcCount);
      await firstTabStop.focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      const selected = page.locator("#disasmView .selected-source");
      await selected.waitFor();
      const address = await selected.locator(".ln").innerText();
      const note = await page.locator(".disasm-explanation").innerText();
      assert.match(note, /^Interpretation:/);
      assert.equal(await page.evaluate(() => window.workerRpcCount), baseline, "row navigation/activation must not call worker");
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("selected-source")), true, "activation preserves focus");
      assert.equal(await selected.getAttribute("aria-pressed"), "true");

      await page.locator("#tabSource").click();
      assert.equal(await page.locator("#sourceView .selected-source").getAttribute("data-source-line"), sourceSelection, "selected C line survives instruction selection");
      assert.equal(await page.locator("#sourceView .selected-source").innerText(), sourceFile);
      await page.locator("#tabDisasm").click();
      assert.equal(await page.locator("#disasmView .selected-source .ln").innerText(), address, "selected address survives Source/Disassembly switching");
      await page.locator("#followInstruction").click();
      assert.equal(await page.locator("#followInstruction").isVisible(), false);
      assert.equal(await page.locator("#disasmView .current").getAttribute("aria-pressed"), "true", "Follow returns selection to the live PC");
      const interactionRpcAfter = await page.evaluate(() => window.workerRpcCount);
      assert.equal(interactionRpcAfter, baseline, "follow-current must not call worker");
      if (pageErrors.length) assert.fail(pageErrors.join("\n"));

      if (width === 1280) {
        await page.evaluate(() => navigator.serviceWorker.ready);
        await page.waitForFunction(() => !!navigator.serviceWorker.controller);
        const cached = await page.evaluate(async () => {
          const names = await caches.keys();
          for (const name of names) {
            const cache = await caches.open(name);
            const hit = await cache.match(new URL("disasm-explain.js", location.href));
            if (hit) return true;
          }
          return false;
        });
        assert(cached, "offline shell must cache imported disassembly explanation module");
        await context.setOffline(true);
        await page.reload();
        await page.waitForFunction(() => !!document.querySelector("#tabDisasm") && document.querySelector("#buildLabel")?.innerText);
        const offlineModule = await page.evaluate(async () => (await fetch("./disasm-explain.js")).ok);
        assert(offlineModule, "imported explanation module is available after offline reload");
        await context.setOffline(false);
      }
      const result = { width, guest:"real xv6 shell", selectedCLine:sourceSelection, selectedAddress:address, note, interactionRpcBefore:baseline, interactionRpcAfter, offlineReload:width === 1280 ? "passed" : "not run", pageErrors };
      results.push(result);
      console.log(JSON.stringify(result));
    } finally { await context.close(); }
  }
} finally { await browser.close(); server.close(); }
console.log("inline disassembly browser checks passed");
