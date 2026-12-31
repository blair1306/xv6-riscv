#!/usr/bin/env node
// Repeatable browser/worker protocol checks for recipe validation/playback.
// Uses a private /tmp build public root (never shared lab/public).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const rootArg = process.argv[2];
if (!rootArg || rootArg === "-h" || rootArg === "--help") {
  console.error("Usage: node lab/tests/recipe-protocol.mjs /path/to/isolated/public");
  process.exit(rootArg ? 0 : 2);
}
const root = resolve(rootArg);
const timeoutMs = Number(process.env.RECIPE_PROTOCOL_TIMEOUT_MS || 240_000);
assert.ok(existsSync(resolve(root, "worker/worker.js")), `worker not found under ${root}`);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const meta = JSON.parse(await readFile(resolve(root, "assets/metadata.json"), "utf8"));
assert.equal(meta.buildId, manifest.buildId);

const mime = { ".html":"text/html",".js":"text/javascript",".wasm":"application/wasm",".json":"application/json",".img":"application/octet-stream",".bin":"application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const reqPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const path = resolve(root, `.${reqPath}`);
    assert(path === root || path.startsWith(root + sep));
    const body = await readFile(path);
    res.writeHead(200, { "content-type": mime[extname(path)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});

let browser;
try {
  await new Promise((r,rej)=>server.listen(0,"127.0.0.1",r).once("error",rej));
  const { port } = server.address();
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  console.log(`isolatedRoot=${root} buildId=${manifest.buildId} engineApiVersion=${manifest.engineApiVersion} nativeBootPassed=${manifest.nativeBoot?.passed} chrome=${browser.version()}`);
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load", timeout: timeoutMs });
  const result = await page.evaluate(async ({ timeoutMs, manifest }) => {
    const check = (c,m)=>{ if(!c) throw new Error(m); };
    const worker = new Worker("./worker/worker.js", { type: "module" });
    let serial=0, generation=0;
    worker.onmessage = ({data}) => { if (data.type === "reply" && Number.isInteger(data.generation)) generation = data.generation; };
    const call = (type, args = {}, limit = timeoutMs) => new Promise((resolve, reject) => {
      const requestId = `p-${++serial}`; const timer = setTimeout(()=>reject(new Error(`${type} timeout`)), limit);
      const recv = ({data}) => { if (data.type!=="reply" || data.requestId!==requestId) return; worker.removeEventListener("message",recv); clearTimeout(timer); if(Number.isInteger(data.generation)) generation=data.generation; resolve(data); };
      worker.addEventListener("message", recv); worker.postMessage({ type, requestId, generation, args });
    });
    const ok = async (type,args={},limit=timeoutMs)=>{ const r=await call(type,args,limit); if(!r.ok) throw new Error(`${type} failed: ${JSON.stringify(r.error)}`); return r.result; };
    const hello = await ok("hello");
    check(hello.buildId === manifest.buildId, "hello buildId mismatch");
    check(hello.engineApiVersion === manifest.engineApiVersion, "hello api mismatch");
    await ok("reset", { confirmed: true });
    // Boot to shell and create a real recipe.
    await ok("boot", { mode: "shell", budget: 900000000n });
    await ok("input", { text: "echo recipe-check\n" });
    await ok("run", { budget: 300000000n, untilOutput: "$ " });
    const exported = await ok("recipe", { action: "export" });
    check(exported.buildId === manifest.buildId, "export buildId mismatch");
    check(Array.isArray(exported.inputs) && exported.inputs.length > 0, "export missing inputs");
    // Real idle-skip boundary checks (deterministic from reset).
    const allEvents = (await ok("inspect", { kind: "events", limit: 100000 })).events;
    const idleSkips = allEvents.filter((e) => e.kind === "idle" && e.noEvent === false && BigInt(e.after) > BigInt(e.before));
    check(idleSkips.length > 0, "expected at least one real idle time jump during boot/shell run");
    const skip = idleSkips.find((e) => (BigInt(e.after) - BigInt(e.before)) > 1000n) || idleSkips[0];
    const skipBefore = BigInt(skip.before);
    const skipAfter = BigInt(skip.after);
    const insideSkip = skipBefore + 1n;
    const afterSkip = skipAfter + 1n; // just after the fast-forward lands
    const makeRecipeTo = (target) => ({
      format: exported.format, version: exported.version, buildId: exported.buildId, schemaVersion: exported.schemaVersion,
      machine: exported.machine, target: { position: "0x" + target.toString(16) }, inputs: [], inputCount: 0, preview: { text: "", truncated: false }
    });
    // True skipped target: must fail explicitly (overshot) with actual position.
    const skippedPlay = await call("recipe", { action: "play", confirmed: true, recipe: makeRecipeTo(insideSkip) });
    check(skippedPlay.ok === false, `play inside idle skip unexpectedly succeeded: ${JSON.stringify(skippedPlay.result)}`);
    check(skippedPlay.error?.code === "recipe_playback_failed", `inside-skip wrong code: ${JSON.stringify(skippedPlay.error)}`);
    check(String(skippedPlay.error?.detail || "").includes("overshot"), `inside-skip detail not overshot: ${JSON.stringify(skippedPlay.error)}`);
    const skippedActual = BigInt(skippedPlay.error?.position?.cycles || "0x0");
    check(skippedActual > insideSkip, `inside-skip actual position not past target: ${skippedPlay.error?.position?.cycles}`);
    // Reachable target close after the real idle jump: must land exactly.
    const afterSkipPlay = await call("recipe", { action: "play", confirmed: true, recipe: makeRecipeTo(afterSkip) });
    check(afterSkipPlay.ok === true, `play after idle skip failed: ${JSON.stringify(afterSkipPlay.error)}`);
    check(afterSkipPlay.result?.position?.cycles === "0x" + afterSkip.toString(16), `after-skip position mismatch: ${JSON.stringify(afterSkipPlay.result?.position)}`);

    // Preview/import must return structured invalid for null entries (no throw).
    const snapBeforeNull = await ok("inspect", { kind: "snapshot", eventLimit: 20 });
    const nullEntryPreview = await call("recipe", { action: "preview", recipe: { ...exported, inputs: [null] } });
    check(nullEntryPreview.ok === true && nullEntryPreview.result?.valid === false, `preview null entry not structured invalid: ${JSON.stringify(nullEntryPreview)}`);
    check((nullEntryPreview.result?.errors || []).some(e => e.includes("invalid input event")), `preview null entry missing error: ${JSON.stringify(nullEntryPreview.result)}`);
    const nullEntryImport = await call("recipe", { action: "import", recipe: { ...exported, inputs: [null] } });
    check(nullEntryImport.ok === true && nullEntryImport.result?.valid === false && nullEntryImport.result?.requiresExplicitPlayback === true, `import null entry not structured invalid: ${JSON.stringify(nullEntryImport)}`);
    const snapAfterNullPreview = await ok("inspect", { kind: "snapshot", eventLimit: 20 });
    check(snapAfterNullPreview.checkpoints.current === snapBeforeNull.checkpoints.current, "null-entry preview/import mutated position");

    const snapBeforeBadPlay = await ok("inspect", { kind: "snapshot", eventLimit: 20 });

    const badCases = [
      { name: "malformed-object", recipe: null, err: "recipe must be an object" },
      { name: "foreign-build", recipe: { ...exported, buildId: exported.buildId + "-foreign" }, err: "build identity" },
      { name: "bad-machine", recipe: { ...exported, machine: { ramBytes: 1, hart: 0, devices: exported.machine.devices } }, err: "machine RAM" },
      { name: "bad-boundary-order", recipe: { ...exported, inputs: [{ time: "0x2", byte: 65 }, { time: "0x1", byte: 66 }] }, err: "not ordered" },
      { name: "boundary-after-target", recipe: { ...exported, inputs: [{ time: "0x" + (BigInt(exported.target.position) + 1n).toString(16), byte: 65 }] }, err: "after target" },
      { name: "bad-target", recipe: { ...exported, target: { position: "not-a-number" } }, err: "invalid target position" },
      { name: "oversized-inputs", recipe: { ...exported, inputs: Array.from({length:65537}, (_,i)=>({ time: "0x0", byte: 65 })) }, err: "exceeds 65536" },
      { name: "huge-target-string", recipe: { ...exported, target: { position: "0x" + "f".repeat(200) } }, err: "invalid target position" },
    ];
    const badResults = [];
    for (const c of badCases) {
      const preview = await ok("recipe", { action: "preview", recipe: c.recipe });
      check(preview.valid === false, `${c.name} preview unexpectedly valid`);
      check(preview.errors.some(e => e.includes(c.err)), `${c.name} missing error ${c.err}: ${JSON.stringify(preview.errors)}`);
      const play = await call("recipe", { action: "play", confirmed: true, recipe: c.recipe });
      check(play.ok === false, `${c.name} play unexpectedly succeeded`);
      const detail = JSON.stringify(play.error || {});
      check(detail.includes("invalid recipe") || detail.includes(c.err), `${c.name} unexpected play error ${detail}`);
      badResults.push({ name: c.name, previewErrors: preview.errors, playError: play.error });
    }
    // Target above playback work bound: rejected before reset, no mutation/hang.
    const overBoundRecipe = { ...exported, target: { position: "0x12a05f2001" } }; // > 80B bound
    const overBoundPreview = await ok("recipe", { action: "preview", recipe: overBoundRecipe });
    // preview may be structurally valid but play must reject before reset; accept either.
    const overBoundPlay = await call("recipe", { action: "play", confirmed: true, recipe: overBoundRecipe });
    check(overBoundPlay.ok === false, `over-bound play unexpectedly succeeded`);
    check(String(overBoundPlay.error?.message || overBoundPlay.error?.detail || "").includes("playback work bound"), `over-bound wrong error: ${JSON.stringify(overBoundPlay.error)}`);
    badResults.push({ name: "target-over-bound", previewErrors: overBoundPreview.errors, previewValid: overBoundPreview.valid, playError: overBoundPlay.error });

    // No reset/mutation from rejected plays: same generation and same position/output.
    const snapAfterBadPlay = await ok("inspect", { kind: "snapshot", eventLimit: 20 });
    check(snapAfterBadPlay.checkpoints.current === snapBeforeBadPlay.checkpoints.current, "rejected play moved position");
    check(snapAfterBadPlay.checkpoints.outputBytes === snapBeforeBadPlay.checkpoints.outputBytes, "rejected play changed output bytes");
    check(JSON.stringify(snapAfterBadPlay.breakpoints) === JSON.stringify(snapBeforeBadPlay.breakpoints), "rejected play changed breakpoints");

    // Scheduled-future input: queued now but delivery boundary after target must not export silently.
    await ok("reset", { confirmed: true });
    await ok("boot", { mode: "shell", budget: 900000000n });
    const shellPos = (await ok("inspect", { kind: "cpu" })).position.cycles;
    const futureBoundary = "0x" + (BigInt(shellPos) + 1000000n).toString(16);
    const q = await ok("input", { text: "Z", boundary: futureBoundary });
    check(q.queuedBytes === 1, "future input not queued");
    const exportFuture = await call("recipe", { action: "export" });
    check(exportFuture.ok === false, `export with scheduled-future input unexpectedly succeeded: ${JSON.stringify(exportFuture.result)}`);
    check(String(exportFuture.error?.message || exportFuture.error?.detail || "").includes("queue time differs from delivery time"), `wrong scheduled-future error: ${JSON.stringify(exportFuture.error)}`);

    // After delivery boundary passes, queue/delivery mismatch must still be rejected.
    await ok("run", { budget: 5000000n });
    const afterRunPos = (await ok("inspect", { kind: "cpu" })).position.cycles;
    check(BigInt(afterRunPos) >= BigInt(futureBoundary), `did not reach delivery boundary: ${afterRunPos} < ${futureBoundary}`);
    const exportAfterDelivery = await call("recipe", { action: "export" });
    check(exportAfterDelivery.ok === false, `export after scheduled delivery unexpectedly succeeded: ${JSON.stringify(exportAfterDelivery.result)}`);
    check(String(exportAfterDelivery.error?.message || exportAfterDelivery.error?.detail || "").includes("queue time differs from delivery time"), `wrong post-delivery error: ${JSON.stringify(exportAfterDelivery.error)}`);

    // Confirmed valid playback reaches exact target.
    const play = await call("recipe", { action: "play", confirmed: true, recipe: exported });
    check(play.ok === true, `valid play failed: ${JSON.stringify(play.error)}`);
    check(play.result.played === true, "played flag missing");
    check(play.result.target === exported.target.position, "target mismatch");
    check(play.result.position.cycles === exported.target.position, "actual position != target");
    const out = await ok("inspect", { kind: "output" });
    const text = (out.bytesHex.match(/../g)||[]).map(b=>String.fromCharCode(parseInt(b,16))).join("");
    check(/echo recipe-check\r?\nrecipe-check\r?\n\$ $/.test(text), `output mismatch: ${JSON.stringify(text)}`);

    return {
      hello: { buildId: hello.buildId, engineApiVersion: hello.engineApiVersion },
      exported: { target: exported.target.position, inputCount: exported.inputs.length, buildId: exported.buildId },
      idleSkip: { before: skip.before, after: skip.after, insideTarget: "0x"+insideSkip.toString(16), afterTarget: "0x"+afterSkip.toString(16), skippedActual: skippedPlay.error?.position?.cycles, afterSkipActual: afterSkipPlay.result?.position?.cycles },
      nullEntry: { previewOk: nullEntryPreview.ok, previewValid: nullEntryPreview.result?.valid, importOk: nullEntryImport.ok, importValid: nullEntryImport.result?.valid, positionAfter: snapAfterNullPreview.checkpoints.current },
      badResults,
      noMutationOnRejectedPlay: {
        before: snapBeforeBadPlay.checkpoints.current,
        after: snapAfterBadPlay.checkpoints.current,
        outputBytesBefore: snapBeforeBadPlay.checkpoints.outputBytes,
        outputBytesAfter: snapAfterBadPlay.checkpoints.outputBytes,
      },
      scheduledFutureInput: {
        shellPos, futureBoundary,
        beforeDeliveryError: exportFuture.error?.message || exportFuture.error?.detail,
        afterDeliveryPos: afterRunPos,
        afterDeliveryError: exportAfterDelivery.error?.message || exportAfterDelivery.error?.detail,
      },
      validPlay: { played: play.result.played, target: play.result.target, actual: play.result.position.cycles, generationAfterReset: play.result.generation },
      outputTail: text.slice(-80),
    };
  }, { timeoutMs, manifest: { buildId: manifest.buildId, engineApiVersion: manifest.engineApiVersion } });
  console.log(JSON.stringify(result, null, 2));
  console.log("PASS recipe protocol regression");
} finally {
  await browser?.close();
  server.close();
}
