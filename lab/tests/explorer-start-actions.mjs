#!/usr/bin/env node
// Real-guest regression for Overview navigation and the Traps → Memory fault walk.
// Writes no screenshots or evidence files.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(new URL("../public", import.meta.url).pathname);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true);
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, decodeURIComponent(new URL(req.url, "http://localhost").pathname).replace(/^\/+/, "") || "index.html");
    assert(path === root || path.startsWith(root + sep));
    res.writeHead(200, { "content-type": ({ ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" })[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(path));
  } catch { res.writeHead(404); res.end("missing"); }
});
let browser;
try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(300_000);
  await page.addInitScript(() => {
    window.__guestRpcs = [];
    window.__workerReplies = 0;
    window.__deferInspections = false;
    window.__deferredInspection = null;
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        const send = this.postMessage.bind(this);
        this.postMessage = (message, transfer) => {
          window.__guestRpcs.push({ type: message?.type, args: message?.args });
          if (window.__deferInspections && message?.type === "inspect") {
            window.__deferInspections = false;
            window.__deferredInspection = { message, transfer };
            return;
          }
          return send(message, transfer);
        };
        this.addEventListener("message", () => { window.__workerReplies++; });
        window.__releaseInspection = () => {
          const pending = window.__deferredInspection;
          if (!pending) return false;
          window.__deferredInspection = null;
          send(pending.message, pending.transfer);
          return true;
        };
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForFunction(() => /build [0-9a-f]+/i.test(document.querySelector("#buildLabel")?.textContent || ""));
  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""));
  await page.locator('[data-inspector="overview"]').click();
  await page.getByRole("button", { name: "Open Course Companion Chapter 4" }).waitFor();

  const position = await page.locator("#positionLabel").innerText();
  const rpcBeforeNav = await page.evaluate(() => window.__guestRpcs.length);
  await page.getByRole("button", { name: "Open Course Companion Chapter 4" }).click();
  await page.getByRole("heading", { name: /Chapter 4:/ }).waitFor();
  assert.match(await page.locator("#courseView").innerText(), /Begin at question 1/);
  await page.locator("#btnLayout").click();
  await page.locator('[data-inspector="overview"]').click();
  assert.equal(await page.locator("#positionLabel").innerText(), position, "opening Chapter 4 must not move the guest");
  assert.equal(await page.evaluate(() => window.__guestRpcs.length), rpcBeforeNav, "Chapter 4 navigation must not call the guest worker");

  for (const [label, pane, heading] of [
    ["Open Memory & Sv39", "memory", "Physical memory & Sv39 translation"],
    ["Open Processes", "processes", /Scheduler lanes/],
  ]) {
    const count = await page.evaluate(() => window.__guestRpcs.length);
    await page.getByRole("button", { name: label }).click();
    await page.getByRole("heading", { name: heading }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "inspectorHeading", `${label} should focus its destination heading after render`);
    assert.equal(await page.locator("#positionLabel").innerText(), position);
    assert.equal(await page.evaluate(() => window.__guestRpcs.length), count, `${label} must not issue guest RPCs`);
    assert((await page.locator(`[data-inspector="${pane}"]`).getAttribute("class")).includes("active"));
    await page.locator('[data-inspector="overview"]').click();
  }

  await page.locator('[data-inspector="guided"]').click();
  await page.locator("#inspectorBody select").first().selectOption("C");
  const step = page.locator(".lesson-step").filter({ has: page.getByRole("button", { name: /Run usertests lazy_alloc/ }) });
  await step.getByRole("button", { name: /Run usertests lazy_alloc/ }).click();
  await step.locator(".callout.ok").waitFor({ timeout: 300_000 });
  await page.locator('[data-inspector="traps"]').click();
  const jump = page.getByRole("button", { name: "Open matching fault walk in Memory" });
  await jump.waitFor({ state: "visible" });
  const rpcStart = await page.evaluate(() => window.__guestRpcs.length);
  const faultPosition = await page.locator("#positionLabel").innerText();
  await jump.click();
  await page.locator("#inspectorBody").getByText(/Observed U-mode page fault at current stop/).waitFor();
  await page.locator('[aria-label="Translation result"]').waitFor();
  const requests = await page.evaluate(start => window.__guestRpcs.slice(start), rpcStart);
  assert(requests.length > 0 && requests.every(({ type }) => type === "inspect"), `fault jump must only inspect: ${JSON.stringify(requests)}`);
  assert.equal(await page.locator("#positionLabel").innerText(), faultPosition, "fault jump must preserve trace position");
  assert.match(await page.locator('[aria-label="Translation result"]').innerText(), /No translation/);
  assert.match(await page.locator("#inspectorBody").innerText(), /process saved root|saved root/);
  await page.locator('[data-inspector="traps"]').click();
  await page.getByRole("button", { name: "Open matching fault walk in Memory" }).waitFor();
  const toastBefore = await page.locator("#toast").innerText();
  await page.evaluate(() => { window.__deferInspections = true; });
  await page.getByRole("button", { name: "Open matching fault walk in Memory" }).click();
  await page.waitForFunction(() => window.__deferredInspection !== null);
  const selectedProcesses = page.locator('[data-inspector="processes"]');
  await selectedProcesses.click();
  await page.getByRole("heading", { name: /Scheduler lanes/ }).waitFor();
  const repliesBeforeFaultRelease = await page.evaluate(() => window.__workerReplies);
  await page.evaluate(() => window.__releaseInspection());
  await page.waitForFunction(count => window.__workerReplies > count, repliesBeforeFaultRelease);
  await page.waitForTimeout(50);
  assert((await selectedProcesses.getAttribute("class")).includes("active"), "late fault walk must not steal the selected pane");
  assert.equal(await page.locator("#toast").innerText(), toastBefore, "stale fault jump must not show a stale error toast");
  assert.equal(await page.locator("#positionLabel").innerText(), faultPosition);
  console.log(`PASS Explorer start actions real guest build=${manifest.buildId} browser=${browser.version()} navigation=read-only fault-jump=inspect-only position-preserved`);
} finally {
  await browser?.close();
  server.close();
}
