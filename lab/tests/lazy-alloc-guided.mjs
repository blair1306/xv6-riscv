import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, decodeURIComponent(new URL(req.url, "http://localhost").pathname).replace(/^\/+/, "") || "index.html");
    assert(path.startsWith(root + sep) || path === root);
    res.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" })[extname(path)] || "application/octet-stream" });
    res.end(await readFile(path));
  } catch { res.writeHead(404); res.end("missing"); }
});
let browser;
const evidence = { buildId: manifest.buildId, browser: null, negativeGate: null, positive: [] };
async function clickAndCapture(page, pattern, timeout = 120_000) {
  const button = page.getByRole("button", { name: pattern });
  const step = page.locator(".lesson-step").filter({ has: button });
  await button.click();
  await step.waitFor({ state: "visible" });
  try { await step.locator(".callout.ok").waitFor({ timeout }); }
  catch { throw new Error(`step predicate did not pass: ${await step.innerText()}; toast=${await page.locator("#toast").innerText()}`); }
  const text = (await step.locator("pre.hexdump").textContent()).trim();
  assert(text.length > 0, `verified ${pattern} step must retain predicate evidence`);
  return JSON.parse(text);
}
try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  evidence.browser = browser.version();
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.on("pageerror", e => console.error(`pageerror=${e.message}`));
  const base = `http://127.0.0.1:${server.address().port}/`;
  await page.route("**/assets/manifest.json", route => route.fulfill({ json: { ...manifest, nativeFixture: { ...manifest.nativeFixture, passed: false, status: "failed" } } }));
  await page.goto(base);
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("C");
  await page.getByRole("button", { name: /Run usertests lazy_alloc/ }).click();
  try { await page.locator("#toast:not([hidden])").waitFor({ timeout: 10_000 }); }
  catch { throw new Error(`negative fixture gate produced no visible status; page=${(await page.locator("body").innerText()).slice(-800)}`); }
  const gateToast = await page.locator("#toast").innerText();
  assert.match(gateToast, /fixture|native/i, `unexpected failed-fixture gate message: ${gateToast}`);
  evidence.negativeGate = { message: gateToast, outcome: "failed fixture rejected before guest execution" };
  await page.unrouteAll({ behavior: "wait" });
  await page.reload();
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("C");
  evidence.positive.push({ step: "C1", predicateEvidence: await clickAndCapture(page, /Run usertests lazy_alloc/, 240_000) });
  evidence.positive.push({ step: "C2", predicateEvidence: await clickAndCapture(page, /Run to retry, inspect mapping/, 240_000) });
  evidence.positive.push({ step: "C3", predicateEvidence: await clickAndCapture(page, /Run to test lazy_alloc/, 240_000) });
  const c4 = await clickAndCapture(page, /Run the real MAXVAplus/, 240_000);
  assert.equal(c4.fault?.stval, `0x${(1n << 38n).toString(16)}`);
  assert.equal(c4.exit?.pid, c4.fault?.pid);
  assert.equal(c4.exit?.a0, "0xffffffffffffffff");
  assert.equal(c4.exitStop?.reason, "breakpoint");
  evidence.positive.push({ step: "C4", predicateEvidence: c4 });
  console.log(`PASS guided lazy_alloc buildId=${evidence.buildId} browser=${evidence.browser}`);
  console.log(JSON.stringify(evidence, null, 2));
  await writeFile(resolve(import.meta.dirname, "lazy-alloc-guided-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
} finally { await browser?.close(); server.close(); }
