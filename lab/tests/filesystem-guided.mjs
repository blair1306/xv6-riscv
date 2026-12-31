import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "../public");
const evidencePath = resolve(import.meta.dirname, "filesystem-guided-evidence.json");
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

const sha256Block = (hex) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
const validHex = (value) => typeof value === "string" && /^(?:[0-9a-f]{2})+$/i.test(value);
const validDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
const readLe32 = (hex, byteOffset) => {
  const bytes = Buffer.from(hex.slice(byteOffset * 2, byteOffset * 2 + 8), "hex");
  assert.equal(bytes.length, 4, `header lacks a 32-bit value at byte offset ${byteOffset}`);
  return bytes.readUInt32LE(0);
};

async function clickAndCapture(page, pattern, timeout = 900_000) {
  const button = page.getByRole("button", { name: pattern });
  const step = page.locator(".lesson-step").filter({ has: button });
  await button.click({ timeout: 30_000 });
  await step.waitFor({ state: "visible", timeout: 30_000 });
  try { await step.locator(".callout.ok").waitFor({ timeout }); }
  catch {
    const retained = await step.locator("pre.hexdump").textContent().catch(() => "<no predicate evidence>");
    throw new Error(`step predicate did not pass: ${await step.innerText()}; evidence=${retained}; toast=${await page.locator("#toast").innerText()}`);
  }
  const text = (await step.locator("pre.hexdump").textContent()).trim();
  assert(text.length > 0, `verified ${pattern} step must retain predicate evidence`);
  return JSON.parse(text);
}

function assertDiskEvent(event, cursor) {
  assert(event && /^0x[0-9a-f]+$/i.test(String(event.seq)), `disk event must have real seq: ${JSON.stringify(event)}`);
  assert(BigInt(event.seq) > BigInt(cursor), `disk event ${event.seq} must be after pre-input cursor ${cursor}`);
  assert(["disk_req", "disk_done"].includes(event.kind), `unexpected disk event kind: ${JSON.stringify(event)}`);
  assert(["read", "write"].includes(event.direction), `disk event direction missing: ${JSON.stringify(event)}`);
  for (const key of ["block", "sector", "length"]) assert(/^0x[0-9a-f]+$/i.test(String(event[key])), `disk event ${key} missing: ${JSON.stringify(event)}`);
}

function assertHeader(header, { expectedN, expectedBlocks = null, label }) {
  assert(header && Number.isInteger(header.n), `${label}: decoded on-disk header is absent`);
  assert.equal(header.n, expectedN, `${label}: unexpected decoded header n`);
  assert.equal(header.rawN, expectedN, `${label}: raw header n differs from decoded n`);
  assert(validHex(header.rawHex) && header.rawHex.length === 2048, `${label}: raw header block bytes must be retained`);
  assert.equal(readLe32(header.rawHex, 0), expectedN, `${label}: raw header bytes do not encode expected n`);
  const rawBlocks = Array.from({ length: expectedN }, (_, i) => readLe32(header.rawHex, 4 + i * 4));
  if (expectedBlocks) assert.deepEqual(rawBlocks, expectedBlocks, `${label}: raw header block list differs from expected`);
  assert.deepEqual(header.blocks.slice(0, expectedN), rawBlocks, `${label}: decoded and raw header block lists differ`);
}

try {
  await new Promise((ok, no) => server.listen(0, "127.0.0.1", ok).once("error", no));
  evidence.port = server.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  evidence.browser = browser.version();
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("dialog", dialog => dialog.accept());
  page.on("pageerror", e => console.error(`pageerror=${e.message}`));

  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.locator('.tab[data-inspector="guided"]').click();
  await page.locator("select").selectOption("E");
  await page.getByRole("button", { name: /Run echo hello > note and capture commit branches/ }).waitFor();
  assert((await page.locator("#buildLabel").innerText()).includes(manifest.buildId.slice(0, 12)), "UI worker must display the manifest-bound current build");
  const doneCount = await page.locator(".lesson-step.done").count();
  const evidenceCount = await page.locator(".lesson-step pre.hexdump").count();
  assert.equal(doneCount, 0, "opening/selecting E must not mark either step done");
  assert.equal(evidenceCount, 0, "opening/selecting E must not show predicate evidence");
  evidence.lessonSelection = { selected: "E", doneCount, evidenceCount };

  const e1 = await clickAndCapture(page, /Run echo hello > note and capture commit branches/);
  assert.match(String(e1.eventCursorBeforeInput || ""), /^0x[0-9a-f]+$/i, "E1 must retain the event cursor captured before input");
  assert.equal(e1.output?.command, "echo hello > note");
  assert.equal(e1.output?.promptReturned, true, "real shell prompt must return after command");
  assert((e1.output?.tail || "").includes("echo hello > note"), "command must appear in real guest terminal output");
  assert.match((e1.output?.tail || "").trimEnd(), /\$$/, "terminal tail must end at the shell prompt");
  assert.equal(e1.metadataBinding?.symbol?.name, "write_head", "target ELF write_head symbol must be retained");
  assert(e1.metadataBinding?.bwriteRanges?.length && e1.metadataBinding?.postBwriteRange?.start === e1.metadataBinding?.postBwriteAddr,
    "write_head bwrite/brelse breakpoints must be DWARF-range validated");
  assert(e1.transactionCount > 0 && e1.transactionCount <= 4, `observed transaction count must be bounded and nonempty: ${e1.transactionCount}`);
  assert.equal(e1.observedNonemptyCommitCount, e1.transactionCount, "every observed nonempty transaction must have paired captured branches");
  assert.equal(e1.captureIssues?.length, 0, `E1 capture issues: ${JSON.stringify(e1.captureIssues)}`);
  assert.equal(e1.finalHeaders?.memory?.n, 0, "final live log header must be empty");
  assertHeader(e1.finalHeaders?.disk, { expectedN: 0, label: "E1 final shell-prompt header" });

  const cursor = e1.eventCursorBeforeInput;
  const diskEvents = e1.orderedDiskEvents || [];
  assert(diskEvents.length > 0, "E1 must retain real post-cursor disk_req/disk_done events");
  for (const event of diskEvents) assertDiskEvent(event, cursor);
  for (let i = 1; i < diskEvents.length; i++) assert(BigInt(diskEvents[i - 1].seq) < BigInt(diskEvents[i].seq), "disk event stream must be in increasing observed order");
  const commits = e1.transactions || [];
  assert.equal(commits.length, e1.transactionCount, "predicate must retain all observed transactions");
  const helloTransactions = commits.filter(tx => tx.containsHelloLineBytes);
  assert(helloTransactions.length > 0, "at least one real transaction log block must contain bytes hello\\n (68656c6c6f0a)");

  for (const tx of commits) {
    const n = tx.memoryHeaderBefore?.n;
    assert(Number.isInteger(n) && n > 0 && n <= 30, `${tx.id}: invalid nonempty transaction size ${n}`);
    assert(tx.beforeBranch?.name && tx.afterBranch?.name, `${tx.id}: before/after branch names missing`);
    assert(validDigest(tx.beforeBranch.digest) && validDigest(tx.afterBranch.digest), `${tx.id}: branch digests missing`);
    assert.notEqual(tx.beforeBranch.digest, tx.afterBranch.digest, `${tx.id}: pre/post-commit disk digests must differ`);
    assertHeader(tx.diskHeaderBefore, { expectedN: 0, label: `${tx.id} before-commit disk header` });
    assert.equal(tx.memoryHeaderBefore.n, n);
    assert.equal(tx.diskHeaderAfter?.n, n, `${tx.id}: after-commit disk header must be nonempty`);
    assert.deepEqual(tx.memoryHeaderAfter?.blocks?.slice(0, n), tx.diskHeaderAfter?.blocks, `${tx.id}: completed header blocks must match memory header`);
    assertHeader(tx.diskHeaderAfter, { expectedN: n, expectedBlocks: tx.memoryHeaderAfter.blocks.slice(0, n), label: `${tx.id} after-commit disk header` });
    assert.equal(tx.blocks?.length, n, `${tx.id}: block byte evidence must match log header count`);
    assert.equal(tx.afterHeaderBlocksMatch, true, `${tx.id}: after-commit logged/home/cached bytes must remain captured and consistent`);
    assert(tx.blocks.some(b => b.loggedDiffersFromDurableHome || b.cachedDiffersFromDurableHome), `${tx.id}: modified transaction data must distinguish logged/cached from durable home bytes`);

    for (const b of tx.blocks) {
      assert(Number.isInteger(b.homeBlock) && Number.isInteger(b.logBlock) && Number.isInteger(b.tail), `${tx.id}: mapping identity missing`);
      for (const [field, value] of [["logged", b.logBlockHex], ["durable home", b.homeBlockHex], ["cached home", b.cachedHomeBlockHex]]) {
        assert(validHex(value) && value.length === 2048, `${tx.id} ${field} block ${b.homeBlock}: exact 1024-byte payload missing`);
      }
      assert.equal(sha256Block(b.logBlockHex), b.logBlockSha256, `${tx.id}: logged block SHA-256 mismatch`);
      assert.equal(sha256Block(b.homeBlockHex), b.homeBlockSha256, `${tx.id}: durable home block SHA-256 mismatch`);
      assert.equal(sha256Block(b.cachedHomeBlockHex), b.cachedHomeBlockSha256, `${tx.id}: cached home block SHA-256 mismatch`);
      assert.equal(b.loggedMatchesCached, true, `${tx.id}: log data must match the source cached home bytes`);
    }

    const phases = [
      ...(tx.logDataWrites || []).map(e => ({ ...e, phase: "log-data" })),
      ...(tx.headerCommitEvent ? [{ ...tx.headerCommitEvent, phase: "nonempty-header-commit" }] : []),
      ...(tx.installHomeWrites || []).map(e => ({ ...e, phase: "install-home" })),
      ...(tx.clearHeaderWrite ? [{ ...tx.clearHeaderWrite, phase: "header-clear" }] : []),
    ];
    assert(phases.length > 0, `${tx.id}: completed disk write phases are missing`);
    for (const event of phases) assertDiskEvent(event, cursor);
    const logData = phases.filter(e => e.phase === "log-data");
    const header = phases.find(e => e.phase === "nonempty-header-commit");
    const install = phases.filter(e => e.phase === "install-home");
    const clear = phases.find(e => e.phase === "header-clear");
    const logStart = tx.diskHeaderAfter?.block;
    assert(logData.length >= n, `${tx.id}: expected completed log-data block writes before header commit`);
    for (const b of tx.blocks) assert(logData.some(e => Number(BigInt(e.block)) === b.logBlock), `${tx.id}: missing log-data write for block ${b.logBlock}`);
    assert(header?.kind === "disk_done" && header.direction === "write" && Number(BigInt(header.block)) === logStart,
      `${tx.id}: header commit must be a completed write to log.start`);
    assert(BigInt(header.seq) > BigInt(tx.entrySeq), `${tx.id}: completed header write must occur after write_head entry`);
    assert(BigInt(logData[0].seq) < BigInt(header.seq), `${tx.id}: log-data write must precede header commit`);
    assert(install.length >= n, `${tx.id}: completed install_trans home writes missing`);
    for (const b of tx.blocks) assert(install.some(e => Number(BigInt(e.block)) === b.homeBlock), `${tx.id}: install write missing home block ${b.homeBlock}`);
    assert(clear?.kind === "disk_done" && clear.direction === "write" && Number(BigInt(clear.block)) === logStart,
      `${tx.id}: later completed header-clear write to log.start missing`);
    assert(BigInt(header.seq) < BigInt(install[0].seq) && BigInt(install[0].seq) < BigInt(clear.seq), `${tx.id}: write phases are out of order`);
    assert.equal(tx.clearHeaders?.disk?.n, 0, `${tx.id}: final header clear must leave durable n=0`);
    assert.equal(tx.clearHeaders?.memory?.n, 0, `${tx.id}: final header clear must leave memory n=0`);
    assert(validHex(tx.clearHeaders?.disk?.rawHex) && tx.clearHeaders.disk.rawHex.length === 2048, `${tx.id}: cleared raw header block evidence missing`);
  }

  evidence.positive.push({ step: "E1", predicateEvidence: e1, summary: {
    transactionCount: e1.transactionCount,
    helloLineTransactionIds: e1.helloLineTransactionIds,
    cursor: e1.eventCursorBeforeInput,
    firstTransactionPhases: commits[0]?.phasedEvents || [],
    metadataBinding: e1.metadataBinding,
    finalHeaderN: e1.finalHeaders.disk.n,
  } });

  const e2 = await clickAndCapture(page, /Reboot branches and cat note/, 900_000);
  assert.equal(e2.observedTransactionCount, e1.transactionCount);
  assert.equal(e2.transactionPairCount, e1.transactionCount, "E2 must pair both branches for every E1 transaction");
  assert.equal(e2.allBranchDigests, true, "branch save/restore/post-recovery digests must be verified");
  assert.equal(e2.allHeadersCleared, true, "each rebooted branch must end with durable and memory header n=0");
  assert.equal(e2.beforeBlocksMatch, true, "before-commit reboot must preserve pre-commit home block bytes");
  assert.equal(e2.afterBlocksMatch, true, "after-commit recovered blocks must equal logged and cached bytes/SHA-256");
  assert.equal(e2.beforeCatValid, true, "real cat note command and shell prompt must be captured on every branch");
  assert.equal(e2.afterRecoveryValid, true, "after-commit boots must show real recovering tail/dst lines and recovered disk changes");
  assert.equal(e2.beforeBranchNoHelloLine, true, "before the hello\\n transaction cat note must not show the committed hello line");
  assert.equal(e2.beforeHelloHomeBytesUnchanged, true, "before-commit home bytes must remain unchanged and lack hello\\n");
  assert.equal(e2.afterBranchHelloLine, true, "after commit cat note must print the real hello line");

  const pairs = e2.pairs || [];
  assert.equal(pairs.length, e1.transactionCount);
  for (const tx of commits) {
    const pair = pairs.find(p => p.transactionId === tx.id);
    assert(pair?.before && pair?.after, `${tx.id}: before/after reboot results must be paired`);
    for (const [phase, r] of [["before", pair.before], ["after", pair.after]]) {
      const saved = phase === "before" ? tx.beforeBranch : tx.afterBranch;
      assert.equal(r.rebooted, true, `${tx.id} ${phase}: branch must really reboot`);
      assert.equal(r.digestMatches, true, `${tx.id} ${phase}: restored branch digest mismatch`);
      assert.equal(r.branchDigest, saved.digest);
      assert.equal(r.restoredDigest, saved.digest);
      assert(validDigest(r.postRecoveryDigest), `${tx.id} ${phase}: post-recovery digest missing`);
      assert.equal(r.filesystemAfterRecovery?.memory?.n, 0, `${tx.id} ${phase}: memory log header must be empty after recovery`);
      assert.equal(r.filesystemAfterRecovery?.disk?.n, 0);
      assert.equal(r.filesystemAfterRecovery?.disk?.rawN, 0);
      assert(validHex(r.filesystemAfterRecovery?.disk?.rawHex));
      assert.equal(readLe32(r.filesystemAfterRecovery.disk.rawHex, 0), 0, `${tx.id} ${phase}: raw durable header bytes must encode n=0`);
      assert(typeof r.bootOutput === "string" && r.bootOutput.includes("xv6 kernel is booting"), `${tx.id} ${phase}: actual branch boot transcript missing`);
      assert(r.cat.commandEchoed && r.cat.promptReturned, `${tx.id} ${phase}: real cat note output/prompt missing`);
    }
    const before = pair.before;
    const after = pair.after;
    assert.equal(before.recoveryLogSeen, false, `${tx.id}: pre-commit branch must not run recovery for this transaction`);
    assert.equal(before.recoveryLines.length, 0);
    assert.doesNotMatch(before.bootOutput, /recovering tail \d+ dst \d+/, `${tx.id}: before branch boot must not install the uncommitted transaction`);
    assert.equal(before.postRecoveryDigest, tx.beforeBranch.digest, `${tx.id}: before branch disk must remain unchanged on boot`);
    assert.equal(after.recoveryLogSeen, true, `${tx.id}: after-commit branch must print actual recovery output`);
    assert.notEqual(after.postRecoveryDigest, tx.afterBranch.digest, `${tx.id}: recovery must change the after-commit disk digest`);
    for (const b of tx.blocks) {
      const beforeBlock = before.recoveredBlocks.find(v => v.homeBlock === b.homeBlock);
      const afterBlock = after.recoveredBlocks.find(v => v.homeBlock === b.homeBlock);
      assert(beforeBlock && afterBlock, `${tx.id}: recovered block ${b.homeBlock} missing`);
      assert.equal(beforeBlock.durableHex, b.homeBlockHex, `${tx.id}: before branch installed data before commit at ${b.homeBlock}`);
      assert.equal(beforeBlock.durableSha256, b.homeBlockSha256);
      assert.equal(sha256Block(beforeBlock.durableHex), beforeBlock.durableSha256, `${tx.id}: before home-block SHA-256 must match its bytes`);
      assert.equal(afterBlock.durableHex, b.logBlockHex, `${tx.id}: recovery bytes differ from logged block ${b.logBlock}`);
      assert.equal(afterBlock.durableHex, b.cachedHomeBlockHex, `${tx.id}: recovered block differs from cached source bytes`);
      assert.equal(afterBlock.durableSha256, b.logBlockSha256);
      assert.equal(afterBlock.durableSha256, b.cachedHomeBlockSha256);
      assert.equal(sha256Block(afterBlock.durableHex), afterBlock.durableSha256, `${tx.id}: recovered home-block SHA-256 must match its bytes`);
      assert(after.recoveryLines.some(line => line.tail === b.tail && line.homeBlock === b.homeBlock), `${tx.id}: missing real recovery output for tail ${b.tail} -> ${b.homeBlock}`);
      assert(after.bootOutput.includes(`recovering tail ${b.tail} dst ${b.homeBlock}\n`) || after.bootOutput.includes(`recovering tail ${b.tail} dst ${b.homeBlock}\r\n`),
        `${tx.id}: actual boot transcript lacks recovery line for tail ${b.tail} -> ${b.homeBlock}`);
    }
    if (tx.containsHelloLineBytes) {
      assert.equal(before.cat.hasHelloLine, false, `${tx.id}: before branch cat note must not show a complete hello line`);
      assert.equal(after.cat.hasHelloLine, true, `${tx.id}: after branch cat note must show hello`);
      assert.match(after.cat.output, /(?:^|\n)hello\r?\n/);
      const helloExpectedBlocks = tx.blocks.filter(b => b.containsHelloLineBytes);
      assert(helloExpectedBlocks.length > 0, `${tx.id}: hello bytes must map to a real transaction home block`);
      for (const expected of helloExpectedBlocks) {
        const beforeBlock = before.recoveredBlocks.find(b => b.homeBlock === expected.homeBlock);
        const afterBlock = after.recoveredBlocks.find(b => b.homeBlock === expected.homeBlock);
        assert(beforeBlock && !beforeBlock.durableHex.includes("68656c6c6f0a"), `${tx.id}: before branch home block already contains committed hello\\n bytes`);
        assert(afterBlock && afterBlock.durableHex.includes("68656c6c6f0a"), `${tx.id}: recovered home block lacks committed hello\\n bytes`);
      }
    }
  }

  evidence.positive.push({ step: "E2", predicateEvidence: e2, summary: {
    observedTransactionCount: e2.observedTransactionCount,
    targetHelloTransactionId: e2.targetHelloTransactionId,
    branchDigestAndRecoveryChecks: { allBranchDigests: e2.allBranchDigests, allHeadersCleared: e2.allHeadersCleared, beforeBlocksMatch: e2.beforeBlocksMatch, afterBlocksMatch: e2.afterBlocksMatch },
    pairs: pairs.map(p => ({
      transactionId: p.transactionId,
      before: { branchDigest: p.before.branchDigest, postRecoveryDigest: p.before.postRecoveryDigest, recoveryLines: p.before.recoveryLines, cat: p.before.cat },
      after: { branchDigest: p.after.branchDigest, postRecoveryDigest: p.after.postRecoveryDigest, recoveryLines: p.after.recoveryLines, recoveredBlocks: p.after.recoveredBlocks.map(b => ({ homeBlock: b.homeBlock, durableSha256: b.durableSha256, containsHelloLineBytes: b.durableContainsHelloLineBytes })), cat: p.after.cat },
    })),
  } });

  console.log(`PASS guided filesystem E buildId=${evidence.buildId} browser=${evidence.browser} transactions=${e1.transactionCount}`);
  console.log(JSON.stringify(evidence, null, 2));
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
} finally {
  await browser?.close();
  await new Promise(resolveClose => server.close(resolveClose));
}
