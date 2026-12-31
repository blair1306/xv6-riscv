import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(process.argv[2] || new URL("../public", import.meta.url).pathname);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true, "native boot gate must pass");
assert.equal(manifest.nativeFixture?.passed, true, "native fixture gate must pass");
const sourceRevision = manifest.sourceRevision || manifest.revision || "unreported";
const timeoutMs = Number(process.env.INVESTIGATION_A_TIMEOUT_MS || 300_000);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    assert(file === root || file.startsWith(root + sep), "request escaped public root");
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end("not found"); }
});
let browser;
try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(timeoutMs);
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load" });
  await page.waitForFunction(() => /build [0-9a-f]+/i.test(document.querySelector("#buildLabel")?.textContent || "") && !document.querySelector("#btnFollow")?.disabled, null, { timeout: timeoutMs });
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("A");

  const captureStep = async label => {
    const button = page.getByRole("button", { name: new RegExp(label, "i") });
    const step = page.locator(".lesson-step").filter({ has: button });
    await button.click();
    await step.locator(".callout.ok").waitFor({ timeout: timeoutMs });
    const text = (await step.locator("pre.hexdump").textContent()).trim();
    assert(text, `${label}: verified predicate must retain JSON evidence`);
    return JSON.parse(text);
  };

  const a1 = await captureStep("Observe _entry and start in M-mode");
  assert.equal(a1.entry?.pc, "0x80000000");
  assert.equal(a1.entry?.privilege, "M");
  assert.equal(a1.entry?.satp?.raw, "0x0");
  assert.equal(a1.entry?.satp?.mode, "Bare");
  assert.equal(a1.start?.symbol, "start");
  assert.equal(a1.start?.addr, "0x80000058");
  assert.equal(a1.start?.pc, a1.start?.addr);
  assert.equal(a1.start?.privilege, "M");
  assert.equal(a1.start?.satp?.raw, "0x0");
  assert.equal(a1.start?.satp?.mode, "Bare");

  const a2 = await captureStep("Run to main");
  assert.equal(a2.privilege, "S");
  assert.equal(a2.mainAddr, "0x80000e42");
  assert.equal(a2.mretEvent?.toPriv, 1);
  assert.equal(a2.mretEvent?.target, a2.mainAddr);
  assert.equal(a2.satpBeforeKvminithart?.raw, "0x0");
  assert.equal(a2.satpAtMain?.mode, "Bare");

  const a3 = await captureStep("Run to procinit after kvminithart");
  assert.equal(a3.beforeKvminithart?.raw, "0x0");
  assert.equal(a3.afterKvminithart?.mode, "Sv39");
  assert.equal(a3.afterKvminithart?.modeCode, 8);
  assert.notEqual(a3.rootPpn, "0x0");
  assert.equal(a3.ppnMatchesRoot, true);

  const a4 = await captureStep("Observe userinit, first swtch, and forkret");
  assert.equal(a4.userinit?.symbol, "userinit");
  assert.equal(a4.userinit?.pc, a4.userinit?.addr);
  assert.equal(a4.firstSwtch?.symbol, "swtch");
  assert.equal(a4.firstSwtch?.pc, a4.firstSwtch?.addr);
  assert.equal(a4.firstSwtch?.current?.pid, 1);
  assert.equal(a4.forkret?.symbol, "forkret");
  assert.equal(a4.forkret?.pc, a4.forkret?.addr);
  assert.equal(a4.forkret?.current?.pid, 1);
  assert.equal(a4.forkret?.current?.state, "RUNNING");

  const a5 = await captureStep("Trace kexec, prepare_return, userret, and init sret");
  assert.equal(a5.kexec?.pathBytesHex, "2f696e697400", "kexec argument must be observed as /init\0");
  assert.equal(a5.prepareReturn?.privilege, "S");
  assert.equal(a5.userret?.pc, a5.userret?.addr);
  assert.match(a5.userret?.pc || "", /^0x3ffffff/i);
  assert.equal(a5.initEntry?.pc, a5.sret?.target);
  assert.equal(a5.initEntry?.privilege, "U");
  assert.equal(a5.initEntry?.current?.name, "init");
  assert.equal(a5.sret?.toPriv, 0);

  const a6 = await captureStep("Run to shell prompt");
  const names = new Set(a6.observedSyscalls.map(s => s.name));
  for (const name of ["open", "fork", "exec"]) assert(names.has(name), `missing named init syscall ${name}`);
  assert(a6.observedSyscalls.every(s => /^0x[0-9a-f]+$/i.test(s.seq)), "syscall records must retain event sequence numbers");
  assert.equal(a6.consolePathHex, "636f6e736f6c6500", "the first init open must resolve to the real console path");
  assert(a6.processEvidence.some(p => p.name === "init"), "init process evidence missing");
  assert(a6.processEvidence.some(p => p.name === "sh"), "sh process evidence missing");
  assert.equal(a6.promptBytesHex, "2420", "final UART_TX events must be '$ '");
  assert(a6.outputBytesHex.endsWith("2420"), "raw UART output inspection must end with '$ '");
  assert(a6.promptText.endsWith("$ "));
  assert.deepEqual(pageErrors, [], `page errors: ${JSON.stringify(pageErrors)}`);

  const evidence = {
    buildId: manifest.buildId, sourceRevision, browser: browser.version(),
    steps: {
      A1: { entry: a1.entry, start: a1.start },
      A2: { mainAddr: a2.mainAddr, privilege: a2.privilege, mretEvent: a2.mretEvent, satpBeforeKvminithart: a2.satpBeforeKvminithart, satpAtMain: a2.satpAtMain },
      A3: { beforeKvminithart: a3.beforeKvminithart, afterKvminithart: a3.afterKvminithart, ppnMatchesRoot: a3.ppnMatchesRoot },
      A4: { userinit: a4.userinit, firstSwtch: a4.firstSwtch, forkret: a4.forkret },
      A5: { kexec: a5.kexec, prepareReturn: a5.prepareReturn, userret: a5.userret, initEntry: a5.initEntry, sret: a5.sret },
      A6: { observedSyscalls: a6.observedSyscalls, processEvidence: a6.processEvidence, consoleOpen: a6.consoleOpen, consolePathHex: a6.consolePathHex, outputTailHex: a6.outputBytesHex.slice(-96), promptBytesHex: a6.promptBytesHex, promptText: a6.promptText },
    },
    pageErrors,
  };
  console.log(`PASS investigation A buildId=${manifest.buildId} browser=${browser.version()}`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(ok => server.close(ok));
}
