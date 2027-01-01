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
const evidence = { buildId: manifest.buildId, browser: null, port: null, negativeGate: null, positive: [], regression: null };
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
  evidence.port = server.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  evidence.browser = browser.version();
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__guestRpcs = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        const send = this.postMessage.bind(this);
        this.postMessage = (message, transfer) => {
          window.__guestRpcs.push({ type: message?.type, args: message?.args });
          return send(message, transfer);
        };
      }
    };
  });
  page.on("dialog", dialog => dialog.accept());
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
  await page.locator('[data-inspector="memory"]').click();
  const faultShortcut = page.getByRole("button", { name: "Walk this observed U-mode fault" });
  await faultShortcut.waitFor({ state: "visible" });
  const rpcStart = await page.evaluate(() => window.__guestRpcs.length);
  await faultShortcut.click();
  await page.locator("#inspectorBody .label-observed").filter({ hasText: "Observed U-mode page fault at current stop" }).waitFor();
  const faultWalkUi = {
    result: await page.locator('[aria-label="Translation result"]').innerText(),
    context: await page.locator("#inspectorBody .label-observed").innerText(),
    selects: await page.locator("#inspectorBody select").evaluateAll(nodes => nodes.map(node => node.value)),
    requests: await page.evaluate(start => window.__guestRpcs.slice(start), rpcStart),
  };
  assert.match(faultWalkUi.result, /No translation/);
  assert.match(faultWalkUi.context, /scause 0xf/);
  assert.match(faultWalkUi.context, /stval 0x15000/);
  assert.match(faultWalkUi.context, /PID \d+'s saved root/);
  assert.deepEqual(faultWalkUi.selects.slice(0, 3), ["process", "write", "U"]);
  assert(faultWalkUi.requests.length > 0 && faultWalkUi.requests.every(r => r.type === "inspect"),
    `fault walk must only inspect; got ${JSON.stringify(faultWalkUi.requests)}`);
  evidence.positive.push({ step: "C1 Explorer fault shortcut", faultWalkUi });
  await page.locator('.tab[data-inspector="guided"]').click();
  const c2 = await clickAndCapture(page, /Run to retry, inspect mapping/, 240_000);
  const c2Position = c2.position;
  assert.equal(c2Position, c2.retry.step.position.cycles, "C2 predicate position must equal the actual retired-step position");
  assert.match(c2.retry.storedBytesHex, /^[\da-f]+$/i);
  const storedBytes = (c2.retry.storedBytesHex.match(/../g) || []).slice(0, 8).reverse().join("");
  assert.equal(BigInt(`0x${storedBytes}`).toString(16), BigInt(c2.retry.stored).toString(16), "recorded guest bytes must equal the retired store value");
  evidence.positive.push({ step: "C2", predicateEvidence: c2 });
  const cyclesToDecimal = value => BigInt(value).toString(10);
  const posLabel = page.locator("#positionLabel");
  const verifiedLabel = `position ${cyclesToDecimal(c2Position)} ticks`;
  await page.waitForFunction(label => document.querySelector("#positionLabel").textContent.includes(label), verifiedLabel);
  await page.locator("#btnStep").click();
  await page.waitForFunction(label => !document.querySelector("#positionLabel").textContent.includes(label), verifiedLabel);
  const advancedLabel = await posLabel.innerText();
  await page.getByRole("button", { name: "Return to last verified stop" }).click();
  await page.locator("#toast").filter({ hasText: `Returned to last verified stop ${c2Position}` }).waitFor();
  await page.waitForFunction(label => document.querySelector("#positionLabel").textContent.includes(label), verifiedLabel);
  const returnedLabel = await posLabel.innerText();
  assert.match(returnedLabel, new RegExp(verifiedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const c2Step = page.locator(".lesson-step").filter({ has: page.getByRole("button", { name: /Run to retry, inspect mapping/ }) });
  assert(await c2Step.evaluate(el => el.classList.contains("done")), "C2 remains verified after returning");
  await page.locator('.tab[data-inspector="memory"]').click();
  const rawField = page.locator("#inspectorBody .field").filter({ has: page.getByRole("button", { name: "Read", exact: true }) });
  await rawField.locator("select").selectOption("virtual");
  await rawField.locator('input[type="text"]').fill(c2.firstFaultVa);
  await rawField.locator('input[type="number"]').fill("8");
  await rawField.getByRole("button", { name: "Read", exact: true }).click();
  const memoryDump = page.locator("#inspectorBody pre.hexdump");
  await memoryDump.waitFor();
  const memoryText = await memoryDump.innerText();
  const memoryMatch = memoryText.match(/^[0-9a-f]{16}\s+([0-9a-f]{16})/m);
  assert(memoryMatch, `memory re-read at ${c2.firstFaultVa} did not show eight bytes: ${memoryText}`);
  const returnedBytesHex = memoryMatch[1];
  const returnedStoredBytes = (returnedBytesHex.match(/../g) || []).slice(0, 8).reverse().join("");
  assert.equal(returnedBytesHex, c2.retry.storedBytesHex.slice(0, 16),
    "re-read guest memory after returning must still contain the retired store bytes");
  assert.equal(BigInt(`0x${returnedStoredBytes}`).toString(16), BigInt(c2.retry.stored).toString(16),
    "re-read guest memory after returning must still equal the retired store value");
  evidence.regression = { c2Position, advancedLabel, returnedLabel, storedBytesHex: c2.retry.storedBytesHex,
    returnedBytesHex, returnedStoredValue: `0x${BigInt(`0x${returnedStoredBytes}`).toString(16)}`,
    returnedBytesMatchStored: returnedBytesHex === c2.retry.storedBytesHex.slice(0, 16),
    storedValue: c2.retry.stored };
  await page.locator('.tab[data-inspector="guided"]').click();
  evidence.positive.push({ step: "C3", predicateEvidence: await clickAndCapture(page, /Run to test lazy_alloc/, 240_000) });
  const c4 = await clickAndCapture(page, /Run the real MAXVAplus/, 240_000);
  assert.equal(c4.fault?.stval, `0x${(1n << 38n).toString(16)}`);
  assert.equal(c4.exit?.pid, c4.fault?.pid);
  assert.equal(c4.exit?.a0, "0xffffffffffffffff");
  assert.equal(c4.exitStop?.reason, "breakpoint");
  evidence.positive.push({ step: "C4", predicateEvidence: c4 });
  await page.locator("#btnReset").click();
  await page.waitForFunction(() => document.querySelectorAll(".lesson-step.done").length === 0 &&
    document.querySelectorAll(".lesson-step pre.hexdump").length === 0);
  evidence.regression.resetClearedLessonEvidence = true;
  await page.getByRole("button", { name: "Return to last verified stop" }).click();
  await page.locator("#toast").filter({ hasText: /No verified stop yet/ }).waitFor();
  evidence.regression.obsoleteSeekBlockedAfterReset = true;
  await page.getByRole("button", { name: /Run usertests lazy_alloc/ }).click();
  await page.locator("#crashBanner").evaluate(el => { el.hidden = false; });
  await page.locator("#btnRestartWorker").click();
  await page.getByText(/Worker restarted from clean image/).waitFor({ timeout: 60_000 });
  await page.waitForFunction(() => document.querySelectorAll(".lesson-step.done").length === 0 &&
    document.querySelectorAll(".lesson-step pre.hexdump").length === 0);
  assert.doesNotMatch(await page.locator("#toast").innerText(), /Action failed:|Unmet condition:/,
    "an obsolete in-flight action must not toast or repopulate lesson state after worker replacement");
  evidence.regression.inFlightActionInvalidatedOnWorkerReplacement = true;
  await page.getByRole("button", { name: "Return to last verified stop" }).click();
  await page.locator("#toast").filter({ hasText: /No verified stop yet/ }).waitFor();
  evidence.regression.obsoleteSeekBlockedAfterWorkerReplacement = true;
  console.log(`PASS guided lazy_alloc buildId=${evidence.buildId} browser=${evidence.browser}`);
  console.log(JSON.stringify(evidence, null, 2));
  const evidencePath = process.env.LAZY_ALLOC_GUIDED_EVIDENCE
    ? resolve(process.env.LAZY_ALLOC_GUIDED_EVIDENCE)
    : resolve(import.meta.dirname, "lazy-alloc-guided-evidence.json");
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  console.log(`evidence=${evidencePath}`);
} finally { await browser?.close(); server.close(); }
