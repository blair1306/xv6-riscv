#!/usr/bin/env node
// Real xv6 UI Sv39 walk: verifies rendered PTE evidence against independent guest RAM reads.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const publicDir = resolve(process.argv[2] || new URL("../public", import.meta.url).pathname);
assert(process.argv[2], "usage: node lab/tests/sv39-walker.mjs /tmp/opencode/<clone>/lab/public");
const root = resolve(publicDir, "../..");
const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const manifest = JSON.parse(await readFile(resolve(publicDir, "assets/manifest.json"), "utf8"));
assert.equal(manifest.engineApiVersion, 2);
assert.equal(manifest.nativeBoot?.passed, true);
assert.equal(manifest.nativeFixture?.passed, true);
if (process.env.SV39_ALLOW_SOURCE_REVISION_MISMATCH !== "1")
  assert.equal(manifest.sourceRevision, sourceRevision);
else
  console.warn(`WARNING using existing built assets from ${manifest.sourceRevision} with source HEAD ${sourceRevision}`);
assert.equal(manifest.nativeFixture?.buildId, manifest.buildId);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream" };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = resolve(publicDir, pathname === "/" ? "index.html" : `.${pathname}`);
    assert(file === publicDir || file.startsWith(publicDir + sep));
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { if (!res.headersSent) res.writeHead(404); if (!res.writableEnded) res.end("not found"); }
});
let browser;
try {
  await new Promise((resolveListen, reject) => server.listen(0, "127.0.0.1", resolveListen).once("error", reject));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(180_000);
  await page.addInitScript(() => {
    window.__sv39Workers = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args); this.__sv39Generation = 0; this.__sv39Serial = 0;
        this.__sv39Commands = [];
        const nativePostMessage = this.postMessage.bind(this);
        this.postMessage = (message, transfer) => {
          this.__sv39Commands.push(message?.type || "unknown");
          return nativePostMessage(message, transfer);
        };
        this.addEventListener("message", ({ data }) => { if (data.type === "reply" && Number.isInteger(data.generation)) this.__sv39Generation = data.generation; });
        window.__sv39Workers.push(this);
      }
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?labUiTest`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector("#buildLabel")?.textContent.includes("build "));
  const screenshotDir = process.env.SV39_SCREENSHOTS_DIR ? resolve(process.env.SV39_SCREENSHOTS_DIR) : null;
  const fixtureViews = await page.evaluate(() => {
    const render = window.__XV6_LAB_UI_TEST__.renderPageTables;
    const bare = render({ mode: "Bare", status: "ok", va: "0x1023", pa: "0x1023", rootPa: "0x0", source: "fixture", access: "read", priv: "U", levels: [] });
    const renderNode = window.__XV6_LAB_UI_TEST__.renderPageTablesNode;
    const va = 0x123456789n, ppn = 0x400n, mask = (1n << 21n) - 1n;
    const pa = ((ppn << 12n) & ~mask) | (va & mask);
    const superpage = render({
      mode: "Sv39", status: "ok", va: `0x${va.toString(16)}`, pa: `0x${pa.toString(16)}`, rootPa: "0x1000", source: "fixture", access: "read", priv: "U",
      levels: [
        { level: 2, vpnIndex: Number((va >> 30n) & 0x1ffn), pteAddr: "0x1000", pte: "0x401", ppn: "0x1", nextTable: "0x1000", flags: { V: true } },
        { level: 1, vpnIndex: Number((va >> 21n) & 0x1ffn), pteAddr: "0x1008", pte: "0x100007", ppn: "0x400", leaf: true, flags: { V: true, R: true, W: false, X: false, U: true, G: false, A: true, D: false } },
      ],
    });
    const permissionFault = render({
      mode: "Sv39", status: "fault", va: "0x20", rootPa: "0x1000", source: "fixture", access: "write", priv: "U", permissionFault: true, note: "permission fault",
      levels: [{ level: 0, vpnIndex: 0, pteAddr: "0x2010", pte: "0x4053", ppn: "0x10", leaf: true, error: "permission fault for write", flags: { V: true, R: true } }],
    });
    const states = (html) => {
      const root = document.createElement("div"); root.innerHTML = html;
      return {
        selected: root.querySelector(".terminal-entry")?.dataset.level || null,
        unvisited: [...root.querySelectorAll(".pt-table.unvisited")].map(el => el.dataset.level),
        heading: root.querySelector(".pt-diagram h4")?.textContent,
        noPa: !!root.querySelector(".pt-no-pa"),
        paConverge: !!root.querySelector(".pt-pa-converge"),
        overviewResult: root.querySelector(".pt-overview-result")?.innerText || "",
        unvisitedZoomDisabled: [...root.querySelectorAll(".pt-table.unvisited .pt-zoom-target")].every(el => el.tagName !== "BUTTON"),
        fieldDisabled: [...root.querySelectorAll(".sv39-bit[data-vpn-level]")].filter(el => el.disabled).map(el => el.dataset.vpnLevel),
        overviewSchematicVisible: [...root.querySelectorAll(".pt-row.schematic")].filter(el => !el.hidden).length,
        overviewEllipses: [...root.querySelectorAll(".pt-overview-ellipsis")].filter(el => !el.hidden).length,
        schematic: [...root.querySelectorAll(".pt-row.schematic")].every(el => /not inspected/.test(el.getAttribute("aria-label"))),
      };
    };
    const superNode = renderNode({
      mode: "Sv39", status: "ok", va: `0x${va.toString(16)}`, pa: `0x${pa.toString(16)}`, rootPa: "0x1000", source: "fixture", access: "read", priv: "U",
      levels: [
        { level: 2, pteAddr: "0x1000", pte: "0x401", ppn: "0x1", nextTable: "0x1000", flags: { V: true } },
        { level: 1, pteAddr: "0x18d0", pte: "0x100007", ppn: "0x400", leaf: true, flags: { V: true, R: true, U: true, A: true } },
      ],
    });
    const pick = superNode.querySelector('[data-vpn-level="1"]');
    pick.click();
    const selectedEvidence = { detail: superNode.querySelector(".pt-selection-note").innerText, pressed: pick.getAttribute("aria-pressed"), focusable: pick.tagName === "BUTTON" };
    const faultNode = renderNode({
      mode: "Sv39", status: "fault", va: "0x20", rootPa: "0x1000", access: "write", priv: "U", permissionFault: true, note: "permission fault",
      levels: [{ level: 0, pteAddr: "0x2010", pte: "0x4053", ppn: "0x10", leaf: true, error: "permission fault for write", flags: { V: true, R: true } }],
    });
    faultNode.querySelector('[data-vpn-level="0"]').click();
    const faultSelection = faultNode.querySelector(".pt-selection-note").innerText;
    return { bare, superpage, permissionFault, states: { bare: states(bare), superpage: states(superpage), permissionFault: states(permissionFault) }, expectedPa: `0x${pa.toString(16)}`, selectedEvidence, faultSelection };
  });
  assert.match(fixtureViews.bare, /Bare identity interpretation: VA 0x1023 → PA 0x1023/);
  assert.match(fixtureViews.bare, /No Sv39 VPN levels are traversed/);
  assert.equal(fixtureViews.states.bare.selected, null, "Bare has no selected Sv39 PTE level");
  assert.doesNotMatch(fixtureViews.bare, /PTE recomputation agrees/);
  assert.match(fixtureViews.superpage, /VPN\[1\]/);
  assert(fixtureViews.superpage.includes(`PA ${fixtureViews.expectedPa}`));
  assert.match(fixtureViews.superpage, /leaf reached · PPN-derived base joins VA page offset/);
  assert.equal(fixtureViews.states.superpage.selected, "1", "superpage terminal leaf is selected");
  assert.deepEqual(fixtureViews.states.superpage.unvisited, ["0"], "lower level after superpage leaf is explicitly not visited");
  assert.equal(fixtureViews.states.superpage.paConverge, true, "early superpage leaf converges PPN base and expanded offset");
  assert.equal(fixtureViews.states.superpage.unvisitedZoomDisabled, true, "an unvisited lower table cannot be zoomed into or fabricated");
  assert.deepEqual(fixtureViews.states.superpage.fieldDisabled, ["0"], "VPN control for unvisited level is disabled");
  assert.equal(fixtureViews.states.superpage.overviewSchematicVisible, 0, "overview hides surrounding schematic rows");
  assert.equal(fixtureViews.states.superpage.overviewEllipses, 3, "overview has one concise neutral marker per table");
  assert.match(fixtureViews.states.superpage.overviewResult, /PA 0x456789/);
  assert.equal(fixtureViews.states.superpage.schematic, true, "neighbor rows are explicitly schematic, never claimed inspected");
  assert.match(fixtureViews.permissionFault, /leaf reached · permission fault/);
  assert.equal(fixtureViews.states.permissionFault.selected, "0", "faulting terminal entry is selected");
  assert.equal(fixtureViews.states.permissionFault.noPa, true, "permission fault has explicit stop and no PA");
  assert.match(fixtureViews.states.permissionFault.overviewResult, /No PA/);
  assert.equal(fixtureViews.states.permissionFault.paConverge, false, "fault path never draws a fictitious PA");
  assert.doesNotMatch(fixtureViews.permissionFault, /leaf · access permitted/);
  assert.match(fixtureViews.selectedEvidence.detail, /0x1000 \+ \(282 × 8 bytes = 0x8d0\) = 0x18d0 · matches PTE address recorded by this software walk/);
  assert.match(fixtureViews.selectedEvidence.detail, /Result: 0x400000 \+ 21-bit offset 0x56789 .* = 0x456789; agrees with software-walk PA/);
  assert.match(fixtureViews.selectedEvidence.detail, /write unavailable/);
  assert.equal(fixtureViews.selectedEvidence.pressed, "true");
  assert.equal(fixtureViews.selectedEvidence.focusable, true);
  assert.match(fixtureViews.faultSelection, /No translation: software walk status fault/);
  const zoomFixture = await page.evaluate(() => {
    const render = window.__XV6_LAB_UI_TEST__.renderPageTablesNode;
    const node = render({ mode:"Sv39",status:"ok",va:"0x123456789",pa:"0x456789",rootPa:"0x1000",source:"fixture",access:"read",priv:"U",
      levels:[{level:2,vpnIndex:4,pteAddr:"0x1020",pte:"0x401",ppn:"0x2",nextTable:"0x2000",flags:{V:true}},
        {level:1,vpnIndex:282,pteAddr:"0x28d0",pte:"0x801",ppn:"0x4",nextTable:"0x4000",flags:{V:true}},
        {level:0,vpnIndex:359,pteAddr:"0x4b38",pte:"0x11cf",ppn:"0x456",leaf:true,flags:{V:true,R:true,X:true,U:true,A:true}}] });
    const table=node.querySelector('[data-level="1"] .pt-zoom-target');
    table.click();
    const level={ tables:[...node.querySelectorAll(".pt-table")].filter(x=>!x.hidden).map(x=>x.dataset.level), raw:node.querySelector(".pt-table:not([hidden])")?.innerText, crumb:node.querySelector(".pt-zoom").innerText };
    node.querySelector('[data-selected-index="282"]').click();
    const entry={ tables:[...node.querySelectorAll(".pt-table")].filter(x=>!x.hidden).map(x=>x.dataset.level), raw:[...node.querySelectorAll(".pt-entry-context")].find(x=>!x.hidden)?.innerText, crumb:node.querySelector(".pt-zoom").innerText };
    node.querySelector('.pt-zoom button').click();
    const overview={ tables:[...node.querySelectorAll(".pt-table")].filter(x=>!x.hidden).length, active:document.activeElement?.textContent };
    return {level,entry,overview,neighbor:node.querySelector('.pt-row.schematic')?.getAttribute('aria-label')};
  });
  assert.deepEqual(zoomFixture.level.tables, ["1"], "zoom to a level collapses unrelated tables");
  assert.match(zoomFixture.level.crumb, /L1/);
  assert.match(zoomFixture.level.raw, /table PA 0x2000.*512 × 8-byte PTEs/);
  assert.deepEqual(zoomFixture.entry.tables, ["1"], "entry zoom retains only its relevant level");
  assert.match(zoomFixture.entry.raw, /Raw 0x801.*PPN 0x4/);
  assert.equal(zoomFixture.overview.tables, 3, "Whole walk restores all levels");
  assert.match(zoomFixture.neighbor, /not inspected/);
  await page.locator("#btnShell").click();
  await page.waitForFunction(() => /\$ $/.test(document.querySelector("#terminal")?.textContent || ""));
  for (const [key, expected] of [["3", "processes"], ["8", "recipe"]]) {
    await page.evaluate((value) => document.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })), key);
    await page.waitForFunction((name) => document.querySelector(`[data-inspector="${name}"]`)?.classList.contains("active"), expected);
  }
  await page.evaluate(() => document.querySelector('[data-inspector="memory"]').click());
  await page.locator("#terminalInput").fill("echo hello");
  await page.locator("#terminalForm button[type=submit]").click();
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => /echo hello\r?\nhello\r?\n\$ $/.test(document.querySelector("#terminal")?.textContent || ""));
  if (!(await page.locator("#btnPause").isDisabled())) await page.locator("#btnPause").click();
  await page.waitForFunction(() => !document.querySelector("#btnRun")?.disabled);
  await page.locator('[data-inspector="memory"]').click();
  assert.equal(await page.getByRole("button", { name: "Walk this observed U-mode fault" }).count(), 0,
    "a latched CSR at an ordinary stop must not offer a fault shortcut");
  await page.locator("#inspectorBody select").first().selectOption("process");
  await page.locator("#inspectorBody input[type=number]").first().fill("0");
  const vaInput = page.locator("#inspectorBody input[type=text]").nth(1);
  await vaInput.fill("0x392");
  await page.getByRole("button", { name: "Walk", exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll(".sv39-final")].some((el) => el.textContent.includes("Computed PA")));
  const rendered = await page.evaluate(() => ({
    text: document.querySelector("#inspectorBody")?.innerText,
    rows: [...document.querySelectorAll(".sv39-level table tbody tr.sv39-walked")].map((tr) => [...tr.cells].map((c) => c.textContent.trim())),
    pa: [...document.querySelectorAll(".sv39-final")].find((el) => el.textContent.includes("Computed PA"))?.innerText,
    translation: document.querySelector('[aria-label="Translation result"]')?.innerText,
    worker: window.__sv39Workers.at(-1),
  }));
  assert.equal(rendered.rows.length, 3, `expected 3 lit walked entries, got ${rendered.rows.length}`);
  const checks = await page.evaluate(async () => {
    const worker = window.__sv39Workers.at(-1);
    const call = (type, args) => new Promise((resolve, reject) => {
      const requestId = `sv39-independent-${++worker.__sv39Serial}`;
      const onMessage = ({ data }) => {
        if (data.type !== "reply" || data.requestId !== requestId) return;
        worker.removeEventListener("message", onMessage);
        data.ok ? resolve(data.result) : reject(new Error(data.error?.message || JSON.stringify(data.error)));
      };
      worker.addEventListener("message", onMessage);
      worker.postMessage({ type, requestId, generation: worker.__sv39Generation, args });
    });
    const beforeWalk = await call("inspect", { kind: "walk", va: "0x392", access: "exec", priv: "U", rootKind: "process", procIndex: 0 });
    const beforePtes = [];
    for (const level of beforeWalk.walk.levels) {
      const read = await call("inspect", { kind: "memory", memKind: "physical", pa: level.pteAddr, length: 8 });
      beforePtes.push(read.bytesHex);
    }
    const walk = await call("inspect", { kind: "walk", va: "0x392", access: "exec", priv: "U", rootKind: "process", procIndex: 0 });
    const records = [];
    for (const level of walk.walk.levels) {
      const read = await call("inspect", { kind: "memory", memKind: "physical", pa: level.pteAddr, length: 8 });
      let value = 0n;
      for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(parseInt(read.bytesHex.slice(i * 2, i * 2 + 2), 16));
      records.push({ level: level.level, expected: level.pte, observed: `0x${value.toString(16)}`, bytesHex: read.bytesHex });
    }
    return { walk, records, beforePtes };
  });
  assert.equal(checks.walk.walk.levels.length, 3);
  for (let i = 0; i < checks.records.length; i++) {
    assert.equal(checks.records[i].observed, checks.walk.walk.levels[i].pte, `worker PTE bytes mismatch at L${checks.records[i].level}`);
    assert.equal(rendered.rows[i][1], checks.records[i].observed, `rendered raw PTE mismatch at L${checks.records[i].level}`);
    assert.equal(checks.records[i].bytesHex, checks.beforePtes[i], `read-only inspection changed PTE bytes at L${checks.records[i].level}`);
  }
  const leaf = checks.walk.walk.levels.find((x) => x.leaf);
  const expectedPa = `0x${((BigInt(leaf.ppn) << 12n) | 0x392n).toString(16)}`;
  assert.match(rendered.pa, new RegExp(expectedPa));
  assert.equal(checks.walk.walk.pa, expectedPa);
  assert.match(rendered.translation, new RegExp(`0x392.*${expectedPa}`));
  assert.match(rendered.text, /Raw PTE details/);
  assert.equal(await page.locator("#inspectorBody select").first().inputValue(), "process", "root choice must survive the completed walk");
  assert.equal(await page.getByRole("button", { name: "SP", exact: true }).count(), 1, "SP preset must use the snapshot's ABI register array");
  const handoffState = await page.evaluate(() => ({
    walk: structuredClone(window.__XV6_LAB_TEST__?.ui?.walk || null),
    position: document.querySelector("#positionLabel")?.textContent || "",
    result: document.querySelector('[aria-label="Translation result"]')?.innerText || "",
    runDisabled: document.querySelector("#btnRun")?.disabled,
    guestCommands: window.__sv39Workers.at(-1).__sv39Commands.filter((type) => /^(run|step|back|seek|reset|boot|runToShell)$/i.test(type)).length,
  }));
  await page.getByRole("button", { name: "Open dedicated Page tables visualization" }).click();
  await page.waitForFunction(() => document.querySelector("#inspectorHeading")?.textContent.includes("Page tables"));
  const dedicated = await page.evaluate(() => ({
    result: document.querySelector('[aria-label="Translation result"]')?.innerText || "",
    fields: document.querySelector(".sv39-bitfield")?.innerText || "",
    path: document.querySelector(".pt-tree")?.innerText || "",
    runDisabled: document.querySelector("#btnRun")?.disabled,
    position: document.querySelector("#positionLabel")?.textContent || "",
    guestCommands: window.__sv39Workers.at(-1).__sv39Commands.filter((type) => /^(run|step|back|seek|reset|boot|runToShell)$/i.test(type)).length,
  }));
  assert.match(dedicated.result, /0x392/);
  assert.match(dedicated.result, new RegExp(checks.walk.walk.pa));
  assert.match(dedicated.fields, /VPN\[2\].*VPN\[1\].*VPN\[0\].*Offset/s);
  assert.match(dedicated.path, /PPN .*next table|leaf reached/);
  assert.match(await page.locator(".pt-overview-result").innerText(), /PA 0x87f4f392/);
  assert.equal(await page.locator(".pt-pte-layout").isVisible(), false, "overview omits raw PTE flags");
  assert.equal(await page.locator('[aria-current="step"]').count(), 1, "overview has one current breadcrumb");
  assert.equal(await page.locator(".pt-row.schematic:visible").count(), 0, "overview keeps only selected rows");
  assert.equal(await page.locator(".pt-overview-ellipsis:visible").count(), 3, "overview summarizes table neighbors compactly");
  assert.equal(await page.locator(".pt-table.terminal-entry").count(), 1, "exactly one terminal level is visibly marked");
  assert.equal(await page.locator(".pt-diagram").count(), 1, "dedicated view must render its own diagram");
  assert.equal(await page.locator("#inspectorBody h3", { hasText: "Raw memory read" }).count(), 0, "dedicated view excludes unrelated raw memory controls");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "inspectorHeading", "handoff focuses destination heading");
  assert.equal(dedicated.runDisabled, handoffState.runDisabled, "opening Page tables must not change run state");
  assert.equal(dedicated.position, handoffState.position, "opening Page tables must not advance guest position");
  assert.equal(dedicated.guestCommands, handoffState.guestCommands, "opening Page tables sends no run/seek/reset command");
  const beforePick = await page.evaluate(() => ({
    commands: window.__sv39Workers.at(-1).__sv39Commands.length,
    position: document.querySelector("#positionLabel")?.textContent,
  }));
  const field = page.getByRole("button", { name: /VPN\[1\]/ });
  await field.focus();
  await page.keyboard.press("Enter");
  assert.equal(await field.getAttribute("aria-pressed"), "true", "keyboard selection exposes pressed state and keeps focus");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.vpnLevel), "1");
  const detail = await page.locator(".pt-selection-note").innerText();
  assert.match(detail, /table physical base.*× 8 bytes.*matches PTE address recorded by this software walk/i);
  assert.match(detail, /read .*set|read .*clear/i);
  const afterPick = await page.evaluate(() => ({
    commands: window.__sv39Workers.at(-1).__sv39Commands.length,
    position: document.querySelector("#positionLabel")?.textContent,
  }));
  assert.deepEqual(afterPick, beforePick, "field selection is local: no worker message or position change");
  await page.getByRole("button", { name: "Whole walk" }).click();
  const levelZoom = page.getByRole("button", { name: "Zoom into level 2 table" });
  await levelZoom.focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("pt-zoom-target")), true, "keyboard zoom keeps focus on the level trigger");
  assert.equal(await page.locator('[aria-current="step"]').count(), 1, "level zoom has one current breadcrumb");
  assert.equal(await page.locator(".pt-row.schematic:visible").count(), 2, "table zoom reveals only neutral schematic neighbors");
  assert.deepEqual(await page.locator(".pt-table:not([hidden])").evaluateAll(nodes => nodes.map(n => n.dataset.level)), ["2"], "real walk level zoom collapses unrelated tables");
  await page.getByRole("button", { name: /Zoom into level 2 table/ }).click();
  assert.equal(await page.locator(".pt-table:not([hidden])").count(), 1, "repeated level zoom remains local");
  await page.getByRole("button", { name: "Whole walk" }).click();
  assert.equal(await page.locator(".pt-table:not([hidden])").count(), 3, "real walk zoom out restores whole diagram");
  await page.locator('.pt-table[data-level="0"] [data-selected-index="0"]').click();
  assert.equal(await page.locator(".pt-table:not([hidden])").count(), 1, "entry drill-down retains only its causal table context");
  assert.equal(await page.locator('[aria-current="step"]').count(), 1, "entry zoom has one current breadcrumb");
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("pt-pte-layout")), true, "entry zoom focuses the selected PTE detail");
  assert.equal(await page.locator(".pt-pte-layout .pt-pte-bits").isVisible(), true, "selected leaf PTE reveals honest bit-field layout");
  assert.equal(await page.locator(".pt-overview-result").isVisible(), false, "entry depth suppresses unrelated global summary");
  assert.equal(await page.locator(".sv39-raw-details").isVisible(), false, "entry depth hides unrelated all-level raw evidence");
  assert.equal(await page.locator(".pt-global-recompute").isVisible(), false, "entry depth avoids duplicate PA result");
  assert.equal(await page.locator(".sv39-bitfield").isVisible(), false, "entry depth hides unrelated VA slices");
  assert.match(await page.locator(".pt-pte-layout").innerText(), /Reserved.*RSW/);
  assert.equal(await page.locator(".pt-row.schematic:visible").count(), 0, "entry zoom hides uninspected neighbors");
  assert.match(await page.locator(".pt-pa-converge").innerText(), /Leaf base[\s\S]*PA/);
  await page.getByRole("button", { name: "Zoom out to level" }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.selectedIndex), "0", "zoom out restores focus to the entry trigger");
  await page.getByRole("button", { name: "Whole walk" }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("pt-zoom-target")), true, "breadcrumb back restores the originating table focus");
  assert.equal(await page.locator(".pt-pte-layout").isVisible(), false, "overview hides raw PTE layout");
  assert.equal(await page.locator(".pt-overview-result").isVisible(), true, "overview restores the translation result");
  assert.equal(await page.locator(".sv39-raw-details").isVisible(), true, "whole walk restores optional raw evidence");
  assert.equal(await page.evaluate(() => window.__sv39Workers.at(-1).__sv39Commands.length), beforePick.commands, "table and PTE zoom navigation sends no worker RPC");
  assert.equal(await page.locator('[data-inspector="page-tables"]').getAttribute("aria-pressed"), await page.locator('[data-inspector="memory"]').getAttribute("aria-pressed"));
  await page.setViewportSize({ width: 390, height: 844 });
  const dedicatedMobile = await page.evaluate(() => ({
    viewport: innerWidth,
    pageWidth: document.documentElement.scrollWidth,
    diagram: document.querySelector(".pt-diagram")?.getBoundingClientRect().width || 0,
  }));
  assert.equal(dedicatedMobile.pageWidth, 390, `dedicated Page tables overflows at mobile: ${JSON.stringify(dedicatedMobile)}`);
  assert(dedicatedMobile.diagram > 0, "dedicated diagram should remain rendered on mobile");
  const mobileField = page.getByRole("button", { name: /VPN\[0\]/ });
  await mobileField.click();
  assert.equal(await mobileField.getAttribute("aria-pressed"), "true");
  await page.locator("#btnTheme").click();
  const darkMobile = await page.evaluate(() => ({
    width: document.documentElement.scrollWidth,
    background: getComputedStyle(document.querySelector(".pt-diagram")).backgroundColor,
    detail: document.querySelector(".pt-selection-note")?.innerText || "",
  }));
  assert.equal(darkMobile.width, 390, "dark page-table view fits mobile width");
  assert.match(darkMobile.detail, /12-bit offset/);
  await page.locator("#btnTheme").click();
  await page.getByRole("button", { name: "Whole walk" }).click();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await page.setViewportSize({ width: 390, height: 1800 });
    await page.locator("#inspectorBody").evaluate(body => { const el=body.querySelector(".pt-diagram"); if(el) body.scrollTop=Math.max(0,el.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop); });
    await page.screenshot({ path: resolve(screenshotDir, "page-tables-mobile.png") });
    await page.locator('.pt-table[data-level="0"] [data-selected-index="0"]').click();
    await page.locator("#inspectorBody").evaluate(body => { const el=body.querySelector(".pt-diagram"); if(el) body.scrollTop=Math.max(0,el.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop); });
    await page.screenshot({ path: resolve(screenshotDir, "page-tables-mobile-entry.png") });
    await page.getByRole("button", { name: "Whole walk" }).click();
  }
  await page.setViewportSize({ width: 1280, height: screenshotDir ? 1800 : 900 });
  if (screenshotDir) {
    await page.getByRole("button", { name: "Whole walk" }).click();
    await page.locator("#inspectorBody").evaluate(body => { const el=body.querySelector(".pt-diagram"); if(el) body.scrollTop=Math.max(0,el.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop); });
    await page.screenshot({ path: resolve(screenshotDir, "page-tables-desktop.png") });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator("#inspectorBody").evaluate(body => { const el=body.querySelector(".pt-diagram"); if(el) body.scrollTop=Math.max(0,el.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop); });
    await page.screenshot({ path: resolve(screenshotDir, "page-tables-desktop-720.png") });
    await page.setViewportSize({ width: 1280, height: 1800 });
    await page.locator('.pt-table[data-level="0"] [data-selected-index="0"]').click();
    await page.locator("#inspectorBody").evaluate(body => { const el=body.querySelector(".pt-diagram"); if(el) body.scrollTop=Math.max(0,el.getBoundingClientRect().top-body.getBoundingClientRect().top+body.scrollTop); });
    await page.screenshot({ path: resolve(screenshotDir, "page-tables-desktop-entry.png") });
    await page.getByRole("button", { name: "Whole walk" }).click();
  }
  await page.getByRole("button", { name: "Return to Memory & Sv39" }).click();
  assert.match(await page.locator('[aria-label="Translation result"]').innerText(), /0x392 → 0x87f4f392/, "view handoff preserves VA/result");
  const scrollToPanelPart = async (selector) => page.locator("#inspectorBody").evaluate((body, target) => { const el = body.querySelector(target); body.scrollTop = Math.max(0, el?.offsetTop || 0); }, selector);
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
    await scrollToPanelPart(".sv39-walk-visual");
    await page.screenshot({ path: resolve(screenshotDir, "user-walk-light.png"), fullPage: true });
    await page.locator("#btnTheme").click();
    await page.screenshot({ path: resolve(screenshotDir, "user-walk-dark.png"), fullPage: true });
    await page.locator("#btnTheme").click();
  }
  await page.locator(".sv39-level summary").first().click();
  await page.locator(".sv39-level button").first().click();
  await page.waitForFunction(() => document.querySelector(".sv39-level table tbody tr")?.parentElement?.children.length === 512);
  if (screenshotDir) {
    await scrollToPanelPart(".sv39-level");
    await page.screenshot({ path: resolve(screenshotDir, "pte-expanded-light.png"), fullPage: true });
    await page.locator("#btnTheme").click();
    await page.screenshot({ path: resolve(screenshotDir, "pte-expanded-dark.png"), fullPage: true });
    await page.locator("#btnTheme").click();
  }

  await vaInput.fill("0x100000");
  await page.getByRole("button", { name: "Walk", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".sv39-level tr.sv39-invalid"));
  const dead = await page.locator("#inspectorBody").innerText();
  assert.match(dead, /fault/i);
  assert.match(dead, /invalid PTE|V=0/);
  assert.match(dead, /0x0/);
  await page.getByRole("button", { name: "Open dedicated Page tables visualization" }).click();
  await page.waitForFunction(() => document.querySelector("#inspectorHeading")?.textContent.includes("Page tables"));
  assert.match(await page.locator(".pt-tree").innerText(), /invalid PTE|V=0/);
  assert.equal(await page.locator(".pt-diagram").count(), 1);
  await page.getByRole("button", { name: "Return to Memory & Sv39" }).click();
  if (screenshotDir) {
    await scrollToPanelPart(".sv39-walk-visual");
    await page.screenshot({ path: resolve(screenshotDir, "unmapped-light.png"), fullPage: true });
    await page.locator("#btnTheme").click();
    await page.screenshot({ path: resolve(screenshotDir, "unmapped-dark.png"), fullPage: true });
  }
  const geometry = await page.evaluate(() => ({ innerHeight, scrollHeight: document.documentElement.scrollHeight, panelClient: document.querySelector("#inspectorBody").clientHeight, panelScroll: document.querySelector("#inspectorBody").scrollHeight }));
  console.log("GEOMETRY", JSON.stringify(geometry));
  await page.setViewportSize({ width: 390, height: 844 });
  const mobile = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, inspectorVisible: !!document.querySelector("#inspectorBody")?.isConnected, translationVisible: !!document.querySelector('[aria-label="Translation result"]') }));
  assert.equal(mobile.width, 390);
  assert(mobile.inspectorVisible && mobile.translationVisible, `mobile walk UI unavailable: ${JSON.stringify(mobile)}`);
  if (screenshotDir) await page.screenshot({ path: resolve(screenshotDir, "mobile-unmapped.png"), fullPage: true });
  await page.evaluate(() => {
    const worker = window.__sv39Workers.at(-1);
    const send = worker.postMessage.bind(worker);
    worker.__holdWalk = true;
    worker.__heldWalkMessages = [];
    worker.postMessage = (message, transfer) => {
      if (worker.__holdWalk && message?.type === "inspect" && message.args?.kind === "walk") {
        worker.__heldWalkMessages.push([message, transfer]);
        return;
      }
      send(message, transfer);
    };
  });
  await page.getByRole("button", { name: "Walk", exact: true }).click();
  await page.locator('[data-inspector="overview"]').click();
  await page.evaluate(() => {
    const worker = window.__sv39Workers.at(-1);
    worker.__holdWalk = false;
    for (const [message, transfer] of worker.__heldWalkMessages) worker.postMessage(message, transfer);
    worker.__heldWalkMessages = [];
  });
  await page.waitForTimeout(100);
  assert.match(await page.locator("#inspectorBody").innerText(), /Observed stop:/);
  assert.equal(await page.locator("#inspectorBody .sv39-final").count(), 0, "late walk reply must not overwrite the newly selected inspector pane");
  console.log("MOBILE", JSON.stringify(mobile));
  console.log("SCREENSHOTS", screenshotDir || "disabled");
  assert(geometry.scrollHeight <= geometry.innerHeight, `single viewport overflow: ${JSON.stringify(geometry)}`);
  console.log("PASS real UI Sv39 walk: three observed PTEs match independent guest RAM reads; computed PA agrees");
  console.log(`PASS unmapped VA dead-end: ${dead.match(/L[0-2].{0,180}/s)?.[0] || "invalid PTE shown"}`);
  console.log(JSON.stringify({ buildId: manifest.buildId, checks, geometry }, null, 2));
} finally { await browser?.close(); server.close(); }
