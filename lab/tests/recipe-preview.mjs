import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
// Leave headroom beyond the app's 180-second worker-call timeout so an
// unresponsive playback is reported with the UI's captured timeout diagnostic.
const timeoutMs = Number(process.env.RECIPE_TEST_TIMEOUT_MS || 210_000);
const previewOnly = process.env.RECIPE_PREVIEW_ONLY === "1";
const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const path = resolve(root, pathname === "/" ? "index.html" : `.${pathname}`);
    assert(path === root || path.startsWith(root + sep), "path escaped public root");
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(path));
  } catch {
    if (!res.headersSent) res.writeHead(404);
    if (!res.writableEnded) res.end("not found");
  }
});
let browser;
try {
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  page.setDefaultTimeout(timeoutMs);
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.__recipeWorkerTrace = { requests: [], replies: [], errors: [] };
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ({ data }) => {
          if (data?.type === "reply" && data.requestId) {
            const req = window.__recipeWorkerTrace.requests.findLast((r) => r.requestId === data.requestId);
            if (req) {
              req.finished = true;
              window.__recipeWorkerTrace.replies.push({
                requestId: data.requestId, ok: data.ok, error: data.error ? { code: data.error.code, message: data.error.message } : null,
                result: data.result ? { played: data.result.played, target: data.result.target, position: data.result.position?.cycles } : null,
              });
            }
          }
        });
        this.addEventListener("error", (event) => window.__recipeWorkerTrace.errors.push({ message: event.message, filename: event.filename, lineno: event.lineno }));
      }
      postMessage(message, ...rest) {
        if (message?.type === "recipe") {
          const args = message.args || {};
          window.__recipeWorkerTrace.requests.push({
            requestId: message.requestId, action: args.action, confirmed: args.confirmed === true,
            buildId: args.recipe?.buildId, target: args.recipe?.target?.position, inputCount: args.recipe?.inputs?.length,
          });
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: timeoutMs });
  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: timeoutMs });
  await page.locator("#terminalInput").fill("echo recipe-check");
  await page.locator("#terminalForm button[type=submit]").click();
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => /recipe-check\r?\n\$ $/.test(document.querySelector("#terminal")?.textContent || ""), null, { timeout: timeoutMs });
  await page.locator('[data-inspector="recipe"]').click();

  await page.getByRole("button", { name: "Export recipe" }).click();
  await page.getByRole("heading", { name: "Recipe JSON" }).waitFor();
  const exportedText = await page.locator('textarea[aria-label="Exported recipe JSON"]').inputValue();
  const exported = JSON.parse(exportedText);
  assert.equal(exported.buildId, manifest.buildId, "export and manifest must be build-bound");
  assert(exported.inputs.length > 0, "real guest input must be represented");
  assert.match(exported.preview.text, /echo recipe-check/);

  const importBox = page.getByRole("textbox", { name: "Recipe JSON to import" });
  await importBox.fill(exportedText);
  const beforePreview = { terminal: await page.locator("#terminal").textContent(), position: await page.locator("#positionLabel").textContent() };
  await page.getByRole("button", { name: "Validate and preview import" }).click();
  await page.getByText("Recipe valid (not executed).").waitFor();
  assert.equal(await page.locator("#terminal").textContent(), beforePreview.terminal, "preview must not change guest output");
  assert.equal(await page.locator("#positionLabel").textContent(), beforePreview.position, "preview must not move guest");
  assert.equal(await page.getByRole("button", { name: "Explicitly play imported recipe" }).count(), 1);
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Explicitly play imported recipe" }).click();
  assert.equal(await page.locator("#terminal").textContent(), beforePreview.terminal, "cancel must not alter output");
  assert.equal(await page.locator("#positionLabel").textContent(), beforePreview.position, "cancel must not move guest");

  await importBox.fill("{bad json");
  assert.equal(await page.getByRole("button", { name: "Explicitly play imported recipe" }).count(), 0, "editing must immediately remove old play eligibility");
  await page.getByRole("button", { name: "Validate and preview import" }).click();
  await page.getByRole("alert").getByText(/Recipe rejected: .*JSON/).waitFor();

  const foreign = { ...exported, buildId: `${exported.buildId}-foreign` };
  await importBox.fill(JSON.stringify(foreign));
  await page.getByRole("button", { name: "Validate and preview import" }).click();
  await page.getByText(/Recipe rejected:.*build identity/i).waitFor();
  assert.equal(await page.getByRole("button", { name: "Explicitly play imported recipe" }).count(), 0);

  await importBox.fill("x".repeat(8 * 1024 * 1024 + 1));
  await page.getByRole("alert").getByText(/8 MiB UTF-8 limit/).waitFor();
  assert.equal(await importBox.inputValue(), "", "oversized code-unit input should be cleared");
  const utf8Oversize = "é".repeat(4 * 1024 * 1024 + 1);
  await importBox.fill(utf8Oversize);
  await page.getByRole("alert").getByText(/8 MiB UTF-8 limit/).waitFor();
  assert.equal(await importBox.inputValue(), "", "oversized UTF-8 input should be cleared");
  assert.equal(await page.getByRole("button", { name: "Explicitly play imported recipe" }).count(), 0);

  await importBox.fill(exportedText);
  await page.getByRole("button", { name: "Validate and preview import" }).click();
  await page.getByText("Recipe valid (not executed).").waitFor();
  if (previewOnly) {
    console.log(`PASS recipe preview-only browser=${browser.version()} buildId=${exported.buildId} inputs=${exported.inputs.length}`);
  } else {
    const beforePlay = { terminal: await page.locator("#terminal").textContent(), position: await page.locator("#positionLabel").textContent() };
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Explicitly play imported recipe" }).click();
    const readDiagnostics = () => page.evaluate(() => ({
      toast: document.querySelector("#toast")?.textContent,
      status: document.querySelector("#statusBadge")?.textContent,
      actualPosition: document.querySelector("#positionLabel")?.textContent,
      output: document.querySelector("#terminal")?.textContent,
      worker: window.__recipeWorkerTrace,
    }));
    try {
      await page.waitForFunction(() => {
        const toast = document.querySelector("#toast");
        return toast && !toast.hidden && /played to target|did not confirm the requested target|failed:/.test(toast.textContent || "");
      }, null, { timeout: timeoutMs });
    } catch (error) {
      console.error("recipe playback diagnostic timeout", JSON.stringify({
        buildId: exported.buildId, beforePlay, after: await readDiagnostics(), waitError: error.message,
      }, null, 2));
      throw error;
    }
    const diagnostics = await readDiagnostics();
    const playRequest = diagnostics.worker.requests.findLast((r) => r.action === "play");
    const playReply = playRequest && diagnostics.worker.replies.find((r) => r.requestId === playRequest.requestId);
    console.log(JSON.stringify({ buildId: exported.buildId, requested: playRequest, reply: playReply, beforePlay, diagnostics }, null, 2));
    assert(playRequest, "confirmed playback must reach the shipped worker");
    assert.equal(playRequest.confirmed, true, "worker must receive explicit confirmation");
    assert(playReply, `confirmed playback had no Worker reply before the UI timeout; captured diagnostics above (status=${diagnostics.status}, toast=${diagnostics.toast})`);
    assert.equal(playReply.ok, true, `worker playback rejected: ${JSON.stringify(playReply.error)}`);
    assert.equal(playReply.result?.played, true, "worker must report played=true");
    assert.equal(BigInt(playReply.result.position), BigInt(playReply.result.target), "worker actual position must equal requested target");
    assert.match(diagnostics.output, /recipe-check\r?\n\$ /, "confirmed playback must produce real guest output");
    console.log(`PASS recipe full browser=${browser.version()} buildId=${exported.buildId} inputs=${exported.inputs.length}`);
  }
} finally {
  await browser?.close();
  server.close();
}
