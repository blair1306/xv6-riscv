import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const timeoutMs = Number(process.env.BOOT_GATE_TIMEOUT_MS || 60_000);
const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const path = resolve(root, `.${decodeURIComponent(new URL(req.url, "http://localhost").pathname)}`);
    assert(path === root || path.startsWith(root + sep), "path escaped public root");
    const body = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});

const deadline = (promise, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)),
]);
let browser;
try {
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  const { port } = server.address();
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox"],
  });
  console.log(`browser=${browser.version()} executable=${process.env.CHROME_BIN || "/usr/bin/google-chrome"}`);
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load", timeout: timeoutMs });
  const result = await deadline(page.evaluate(async ({ timeoutMs }) => {
    const worker = new Worker("./worker/worker.js", { type: "module" });
    let serial = 0;
    let generation = 0;
    let output = "";
    worker.onmessage = ({ data }) => {
      if (data.type === "output" && data.bytesHex) {
        const bytes = data.bytesHex.match(/../g) || [];
        output += bytes.map((byte) => String.fromCharCode(parseInt(byte, 16))).join("");
      }
      if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation;
    };
    const call = (type, args = {}, limit = timeoutMs) => new Promise((resolve, reject) => {
      const requestId = `gate-${++serial}`;
      const timer = setTimeout(() => reject(new Error(`${type} reply timed out after ${limit}ms`)), limit);
      const receive = ({ data }) => {
        if (data.type !== "reply" || data.requestId !== requestId) return;
        worker.removeEventListener("message", receive);
        clearTimeout(timer);
        if (!data.ok) reject(new Error(`${type}: ${data.error?.message || JSON.stringify(data.error)}`));
        else {
          if (Number.isInteger(data.generation)) generation = data.generation;
          resolve(data.result);
        }
      };
      worker.addEventListener("message", receive);
      worker.postMessage({ type, requestId, generation, args });
    });
    const requirePattern = (text, re, label) => {
      if (!re.test(text)) throw new Error(`${label} missing from guest UART output:\n${text}`);
    };
    const runs = [];
    for (let run = 1; run <= 2; run++) {
      const started = performance.now();
      output = "";
      const hello = await call("hello");
      if (!hello.buildId) throw new Error("worker hello omitted build identity");
      const reset = await call("reset", { confirmed: true });
      if (!reset.pristineDiskRestored || !reset.historyCleared) throw new Error(`reset did not restore baseline: ${JSON.stringify(reset)}`);
      output = "";
      const boot = await call("boot", { mode: "shell", budget: 900000000n }, timeoutMs);
      requirePattern(output, /xv6 kernel is booting/, "kernel boot banner");
      requirePattern(output, /init: starting sh/, "init shell startup");
      requirePattern(output, /\$ /, "shell prompt");

      const bootOutput = output;
      output = "";
      await call("input", { text: "echo hello\n" });
      await call("run", { budget: 300000000n, untilOutput: "$ " }, timeoutMs);
      const echoOutput = output;
      requirePattern(echoOutput, /^echo hello\r?\nhello\r?\n\$ /, "echo hello output and fresh prompt");

      output = "";
      await call("input", { text: "ls\n" });
      await call("run", { budget: 300000000n, untilOutput: "$ " }, timeoutMs);
      const lsOutput = output;
      requirePattern(lsOutput, /^ls\r?\n/, "ls command");
      requirePattern(lsOutput, /(?:^|\s)init(?:\s|$)/, "ls init entry");
      requirePattern(lsOutput, /(?:^|\s)sh(?:\s|$)/, "ls sh entry");
      requirePattern(lsOutput, /\$ $/, "ls fresh prompt");
      runs.push({ run, buildId: hello.buildId, seconds: (performance.now() - started) / 1000, boot: bootOutput, echo: echoOutput, ls: lsOutput });
    }
    worker.terminate();
    return runs;
  }, { timeoutMs }), "browser worker boot gate");
  for (const run of result) {
    console.log(`PASS browser cold run ${run.run} seconds=${run.seconds.toFixed(3)} buildId=${run.buildId}`);
    console.log(`boot=${JSON.stringify(run.boot)} echo=${JSON.stringify(run.echo)} ls=${JSON.stringify(run.ls)}`);
  }
} finally {
  await browser?.close();
  server.close();
}
