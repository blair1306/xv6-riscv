import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const here = import.meta.dirname;
const repo = resolve(here, "../..");
const pub = resolve(here, "../public");
const tmp = `/tmp/opencode/reference-shell-${process.pid}`;
const manifest = JSON.parse(await readFile(resolve(pub, "assets/manifest.json"), "utf8"));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const normalize = (s) => s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const checks = [
  ["echo", /^echo hello\nhello\n\$ /],
  ["ls", /^ls\n(?=[\s\S]*\binit\b)(?=[\s\S]*\bsh\b)[\s\S]*\n\$ /],
  ["pipe", /^echo hello \| wc\n1[ \t]+1[ \t]+6[ \t]*\n\$ /],
  ["redirect", /^echo hello > note\n\$ /],
  ["readback", /^cat note\nhello\n\$ /],
];
let browser, server, native;
try {
  for (const [name, artifact] of Object.entries(manifest.artifacts)) {
    const bytes = await readFile(resolve(pub, artifact.path));
    assert.equal(bytes.length, artifact.bytes, `${name} artifact byte count`);
    assert.equal(sha(bytes), artifact.sha256, `${name} manifest digest`);
  }
  const disk = resolve(repo, "lab/build/artifacts/fs.img");
  assert.equal(sha(await readFile(disk)), manifest.artifacts.disk.sha256, "build disk matches manifest");
  assert.equal(manifest.nativeBoot?.passed, true, "manifest native boot gate");
  await mkdir(tmp, { recursive: true });

  const nativeDisk = resolve(tmp, "native-fresh.img");
  await copyFile(disk, nativeDisk);
  const nativeFreshDigest = sha(await readFile(nativeDisk));
  assert.equal(nativeFreshDigest, manifest.artifacts.disk.sha256);
  native = spawn(process.env.QEMU_BIN || "qemu-system-riscv64", [
    "-machine", "virt", "-bios", "none", "-kernel", resolve(repo, "lab/build/artifacts/kernel"),
    "-m", "128M", "-smp", "1", "-nographic", "-monitor", "none", "-serial", "stdio",
    "-global", "virtio-mmio.force-legacy=false", "-drive", `file=${nativeDisk},if=none,format=raw,id=x0`,
    "-device", "virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0",
  ], { stdio: ["pipe", "pipe", "pipe"] });
  let nativeText = "", nativeErr = "";
  native.stdout.setEncoding("utf8").on("data", (s) => { nativeText += s; });
  native.stderr.setEncoding("utf8").on("data", (s) => { nativeErr += s; });
  const waitFor = async (re, label, from = 0) => {
    const end = Date.now() + Number(process.env.REFERENCE_TIMEOUT_MS || 90000);
    while (!re.test(nativeText.slice(from))) {
      if (Date.now() > end) throw new Error(`native ${label} timed out; stderr=${nativeErr}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return nativeText.slice(from);
  };
  await waitFor(/\$ /, "boot prompt");
  const nativeResults = [{ label: "boot", raw: nativeText, normalized: normalize(nativeText), stop: "shell prompt after kernel banner/init startup" }];
  for (const [label, command] of [["echo", "echo hello"], ["ls", "ls"], ["pipe", "echo hello | wc"], ["redirect", "echo hello > note"], ["readback", "cat note"]]) {
    const start = nativeText.length;
    native.stdin.write(`${command}\n`);
    const segment = await waitFor(/\$ /, `${label} prompt`, start);
    nativeResults.push({ label, raw: segment, normalized: normalize(segment), stop: "fresh shell prompt after command completion" });
  }
  assert.equal(native.exitCode, null, "native guest remains alive at final prompt");

  const mime = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
  server = createServer(async (req, res) => {
    try {
      const path = resolve(pub, `.${decodeURIComponent(new URL(req.url, "http://localhost").pathname)}`);
      assert(path === pub || path.startsWith(pub + sep));
      const body = await readFile(path);
      res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch { res.writeHead(404).end("not found"); }
  });
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const browserResults = await page.evaluate(async (timeoutMs) => {
    const worker = new Worker("./worker/worker.js", { type: "module" });
    let serial = 0, generation = 0, output = "";
    worker.addEventListener("message", ({ data }) => {
      if (data.type === "output" && data.bytesHex) output += (data.bytesHex.match(/../g) || []).map((b) => String.fromCharCode(parseInt(b, 16))).join("");
      if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation;
    });
    const call = (type, args = {}) => new Promise((resolve, reject) => {
      const requestId = `reference-${++serial}`;
      const timer = setTimeout(() => reject(new Error(`${type} timed out`)), timeoutMs);
      const handler = ({ data }) => {
        if (data.type !== "reply" || data.requestId !== requestId) return;
        worker.removeEventListener("message", handler); clearTimeout(timer);
        if (!data.ok) reject(new Error(`${type}: ${data.error?.message || JSON.stringify(data.error)}`));
        else { generation = data.generation; resolve(data); }
      };
      worker.addEventListener("message", handler);
      worker.postMessage({ type, requestId, generation, args });
    });
    const results = [];
    const hello = await call("hello");
    if (!hello.buildId) throw new Error("worker hello omitted buildId");
    output = "";
    const bootReply = await call("boot", { mode: "shell", budget: 900000000n });
    results.push({ label: "boot", raw: output, stop: bootReply.result.stop?.reason || "shell prompt" });
    for (const [label, command] of [["echo", "echo hello"], ["ls", "ls"], ["pipe", "echo hello | wc"], ["redirect", "echo hello > note"], ["readback", "cat note"]]) {
      output = "";
      await call("input", { text: `${command}\n` });
      const reply = await call("run", { budget: 300000000n, untilOutput: "$ " });
      results.push({ label, raw: output, stop: reply.result?.reason || reply.result?.stop?.reason || "run returned at prompt" });
    }
    worker.terminate();
    return { buildId: hello.buildId, results };
  }, Number(process.env.REFERENCE_TIMEOUT_MS || 90000));
  assert.equal(browserResults.buildId, manifest.buildId, "worker build identity");
  const normBrowser = browserResults.results.map((r) => ({ ...r, normalized: normalize(r.raw) }));
  const nativeNorm = nativeResults.slice(1);
  const browserNorm = normBrowser.slice(1);
  for (let i = 0; i < checks.length; i++) {
    const [label, re] = checks[i], n = nativeNorm[i], b = browserNorm[i];
    assert.equal(n.label, label); assert.equal(b.label, label);
    assert.match(n.normalized, re, `native ${label} semantic output`);
    assert.match(b.normalized, re, `browser ${label} semantic output`);
    assert.match(n.raw, /\$ /, `native ${label} prompt stop`);
    assert.match(b.raw, /\$ /, `browser ${label} prompt stop`);
    assert.equal(n.normalized, b.normalized, `${label} normalized native/browser output`);
    assert.equal(b.stop, "idle", `browser ${label} semantic idle stop`);
  }
  const evidence = {
    buildId: manifest.buildId, artifactDigests: Object.fromEntries(Object.entries(manifest.artifacts).map(([k, v]) => [k, v.sha256])),
    browser: { version: browser.version(), executable: process.env.CHROME_BIN || "/usr/bin/google-chrome", results: normBrowser },
    native: { command: native.spawnargs.join(" "), freshDiskSha256: nativeFreshDigest, results: nativeResults },
    comparisons: checks.map(([label], i) => ({ label, normalizedEqual: nativeNorm[i].normalized === browserNorm[i].normalized,
      nativeBytesHex: Buffer.from(nativeNorm[i].normalized).toString("hex"), browserBytesHex: Buffer.from(browserNorm[i].normalized).toString("hex"),
      nativeStop: "fresh shell prompt", browserStop: browserNorm[i].stop })),
  };
  for (const c of evidence.comparisons) assert(c.nativeBytesHex && c.browserBytesHex, `${c.label} byte evidence`);
  await (await import("node:fs/promises")).writeFile(resolve(here, "reference-shell-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(`PASS reference shell buildId=${manifest.buildId} browser=${browser.version()}`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  native?.kill("SIGTERM");
  await browser?.close();
  if (server) await new Promise((resolveClose) => server.close(resolveClose));
  await rm(tmp, { recursive: true, force: true });
}
