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
const evidence = {
  buildId: manifest.buildId,
  browser: null,
  port: null,
  lessonSelection: null,
  positive: [],
};

async function clickAndCapture(page, pattern, timeout = 300_000) {
  const button = page.getByRole("button", { name: pattern });
  const step = page.locator(".lesson-step").filter({ has: button });
  await button.click();
  await step.waitFor({ state: "visible" });
  try { await step.locator(".callout.ok").waitFor({ timeout }); }
  catch {
    const text = (await step.locator("pre.hexdump").textContent()).trim();
    throw new Error(`step predicate did not pass: ${await step.innerText()}; evidence=${text}; toast=${await page.locator("#toast").innerText()}`);
  }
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
  page.on("dialog", dialog => dialog.accept());
  page.on("pageerror", e => console.error(`pageerror=${e.message}`));

  const base = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(base);
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("D");
  await page.getByRole("button", { name: /Trace echo hello \| wc/ }).waitFor({ timeout: 30_000 });

  const doneCount = await page.locator(".lesson-step.done").count();
  const evidenceCount = await page.locator(".lesson-step pre.hexdump").count();
  assert.equal(doneCount, 0, "opening/selecting lesson D must not mark steps done");
  assert.equal(evidenceCount, 0, "opening/selecting lesson D must not show predicate evidence");
  evidence.lessonSelection = { selected: "D", doneCount, evidenceCount };

  const d1 = await clickAndCapture(page, /Trace echo hello \| wc/, 300_000);

  // Real guest output contains 1 1 6 and shell prompt.
  assert.equal(d1.output?.wcOutputLine, "1 1 6", "real guest output must contain wc line 1 1 6");
  assert.equal(d1.output?.sawPrompt, true, "real guest output must include shell prompt");
  assert.match(d1.output?.tail || "", /\n\s*1\s+1\s+6\s*\r?\n/, "output tail must contain 1 1 6 line");
  assert.equal((d1.output?.tail || "").trimEnd().endsWith("$"), true, "output tail must end with shell prompt");

  // Observed syscalls include pipe, fork, exec, read, write, wait, exit.
  const requiredSyscalls = ["pipe", "fork", "exec", "read", "write", "wait", "exit"];
  for (const name of requiredSyscalls) {
    assert(d1.observedSyscalls?.includes(name), `missing syscall evidence: ${name}`);
  }

  // Both echo and wc process identities appear with distinct PIDs.
  assert(Array.isArray(d1.echoPids) && d1.echoPids.length > 0, "echo PID evidence missing");
  assert(Array.isArray(d1.wcPids) && d1.wcPids.length > 0, "wc PID evidence missing");
  const overlap = d1.echoPids.filter(pid => d1.wcPids.includes(pid));
  assert.deepEqual(overlap, [], `echo and wc PIDs must be distinct, overlap=${JSON.stringify(overlap)}`);
  assert.equal(d1.distinctEchoWc, true, "predicate must report distinct echo/wc PIDs");

  // Pipe endpoint evidence is nonempty and reflects real pipe state.
  assert(Array.isArray(d1.pipes) && d1.pipes.length > 0, "pipe endpoint evidence must be nonempty");
  for (const p of d1.pipes) {
    assert(p && typeof p.pipe === "object" && Object.keys(p.pipe).length > 0, `pipe evidence must reflect real pipe state: ${JSON.stringify(p)}`);
  }
  const pipeStates = new Set(d1.pipes.map(p => [p.pipe.address, p.pipe.nread, p.pipe.nwrite, p.pipe.readopen, p.pipe.writeopen, p.pipe.bufferedBytes].join(":")));
  assert(pipeStates.size > 1 && d1.pipes.some(p => Number(p.pipe.nread) > 0 || Number(p.pipe.nwrite) > 0 || Number(p.pipe.bufferedBytes) > 0),
    "pipe evidence must retain real state changes while echo writes and wc reads");

  // Ordered blocking evidence includes sleep_prepare, sleep, sched, swtch from real stops.
  const requiredBlocking = ["sleep_prepare", "sleep", "sched", "swtch"];
  const blockingNames = (d1.blocking || []).map(b => b.name);
  for (const name of requiredBlocking) {
    assert(blockingNames.includes(name), `missing blocking stop: ${name}`);
  }
  assert(Array.isArray(d1.blockingChains) && d1.blockingChains.length > 0, "ordered blocking chains must be retained");
  const chain = d1.blockingChain;
  assert(Array.isArray(chain) && chain.length === 4, "D1 must retain one explicit four-stop blocking chain");
  assert.equal(chain.map(b => b.name).join("->"), "sleep_prepare->sleep->sched->swtch", "blocking chain must follow the real sleep path");
  assert(chain.every((b, i) => b && b.pid != null && typeof b.processName === "string" && b.processName.length > 0 && /^0x[0-9a-f]+$/i.test(String(b.tick)) && /^0x800[0-9a-f]+$/i.test(String(b.pc)) && (i === 0 || BigInt(b.tick) > BigInt(chain[i - 1].tick))),
    `blocking chain must have increasing real ticks, kernel PCs, and process context: ${JSON.stringify(chain)}`);
  assert(chain.every((b, i) => b.pid === chain[0].pid && b.processName === chain[0].processName && (i === 0 || b.order === chain[i - 1].order + 1)), "blocking chain must use one PID/process and adjacent observed stops");
  const pipeEvent = (d1.retainedSyscalls || []).find(s => s.name === "pipe");
  assert(pipeEvent, "the action-scoped blocking chain must follow the real pipe syscall");
  assert(BigInt(chain[0].tick) > BigInt(pipeEvent.tick), "blocking chain must follow pipe action, not a pre-action swtch or shell-startup stop");
  for (const b of d1.blocking || []) {
    assert.match(String(b.tick || ""), /^0x[0-9a-f]+$/i, `blocking stop must have real tick: ${JSON.stringify(b)}`);
    assert.match(String(b.pc || ""), /^0x[0-9a-f]+$/i, `blocking stop must have real PC: ${JSON.stringify(b)}`);
    assert(b.pid != null, `blocking stop must have PID/process context: ${JSON.stringify(b)}`);
    assert(typeof b.processName === "string" && b.processName.length > 0, `blocking stop must have process name: ${JSON.stringify(b)}`);
  }

  // Saved kernel context and user trapframe fields are captured and compared from real process inspection.
  assert(Array.isArray(d1.contextVsTrapframeComparisons) && d1.contextVsTrapframeComparisons.length > 0,
    "saved kernel context vs user trapframe comparisons must be present");
  const compared = d1.contextVsTrapframeComparisons.filter(c =>
    c?.trapframe?.epc != null && c?.trapframe?.sp != null && c?.trapframe?.a0 != null && c?.trapframe?.a7 != null &&
    c?.savedContext?.ra != null && c?.savedContext?.sp != null && c?.distinction?.savedKernelContextRa === c.savedContext.ra &&
    c?.distinction?.savedKernelContextSp === c.savedContext.sp);
  assert(compared.length > 0, "at least one real trapframe-vs-context comparison with epc/sp/a0/a7 and context ra/sp must exist");
  const userVa = value => typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) > 1n && BigInt(value) < (1n << 38n);
  const distinct = compared.find(c =>
    userVa(c.trapframe.epc) && userVa(c.trapframe.sp) &&
    /^0x[0-9a-f]+$/i.test(c.trapframe.a0) && /^0x[0-9a-f]+$/i.test(c.trapframe.a7) &&
    /^0x800[0-9a-f]+$/i.test(c.savedContext.ra) &&
    (/^0x800[0-9a-f]+$/i.test(c.savedContext.sp) || /^0x3fffff[0-9a-f]+$/i.test(c.savedContext.sp)) &&
    c.trapframe.epc !== c.savedContext.ra && c.distinction.addressesDiffer);
  assert(distinct, `saved kernel context must contain plausible kernel ra/sp distinct from non-null user trapframe epc/sp/a0/a7: ${JSON.stringify(compared.slice(0, 4))}`);

  // The retained syscall/order evidence starts at the requested pipe action, not boot/init setup.
  assert(Array.isArray(d1.actualObservedOrder) && d1.actualObservedOrder.length > 0,
    "action-scoped observed order data must be present");
  assert.equal(d1.actualObservedOrder[0], "pipe", "action-scoped order must start at the command's pipe syscall; pre-action boot/init syscalls must be excluded");
  assert.equal(d1.syscallCursorValid, true, "predicate must verify every recorded syscall is after the pre-input event cursor and order starts at the action");
  assert.match(String(d1.eventCursorBeforeInput || ""), /^0x[0-9a-f]+$/i, "pre-input event cursor must be retained");
  const retainedSyscalls = d1.retainedSyscalls || d1._retainedSyscalls || [];
  const postCursorSyscalls = d1.postCursorSyscalls || [];
  assert(Array.isArray(retainedSyscalls) && retainedSyscalls.length > 0, "action-scoped syscall evidence with seq values must be present");
  assert(Array.isArray(postCursorSyscalls) && postCursorSyscalls.length >= retainedSyscalls.length, "all post-cursor syscall evidence must be retained");
  for (const s of [...postCursorSyscalls, ...retainedSyscalls]) {
    assert.match(String(s.seq || ""), /^0x[0-9a-f]+$/i, `recorded syscall/order event must have a real seq: ${JSON.stringify(s)}`);
    assert(BigInt(s.seq) > BigInt(d1.eventCursorBeforeInput), `syscall seq ${s.seq} must be after pre-input cursor ${d1.eventCursorBeforeInput}`);
  }
  assert.equal(retainedSyscalls[0].name, "pipe", "action order must not retain pre-action boot/init syscall events");
  assert.deepEqual(d1.actualObservedOrder, retainedSyscalls.map(s => s.name), "actual observed order must exactly match action-scoped syscall events");
  for (const name of requiredSyscalls) {
    assert(d1.actualObservedOrder.includes(name), `actual action order missing ${name}`);
  }

  evidence.positive.push({
    step: "D1",
    predicateEvidence: d1,
    summary: {
      wcOutputLine: d1.output.wcOutputLine,
      sawPrompt: d1.output.sawPrompt,
      syscallCount: (d1.actualObservedOrder || []).length,
      echoPids: d1.echoPids,
      wcPids: d1.wcPids,
      blockingOrder: blockingNames,
      pipeCount: d1.pipes.length,
      pipeStates: [...pipeStates],
      comparisonCount: d1.contextVsTrapframeComparisons.length,
      blockingChain: chain,
      blockingChainContext: chain.map(b => ({ name: b.name, pid: b.pid, processName: b.processName, tick: b.tick, pc: b.pc, trapframeEpc: b.trapframeEpc, contextRa: b.contextRa, contextSp: b.contextSp })),
      contextComparison: distinct,
      eventCursorBeforeInput: d1.eventCursorBeforeInput,
      retainedSyscallCount: d1.retainedSyscalls.length,
      actualObservedOrder: d1.actualObservedOrder,
    },
  });

  console.log(`PASS guided processes D buildId=${evidence.buildId} browser=${evidence.browser}`);
  console.log(JSON.stringify(evidence, null, 2));
  await writeFile(resolve(import.meta.dirname, "processes-guided-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
} finally {
  await browser?.close();
  server.close();
}
