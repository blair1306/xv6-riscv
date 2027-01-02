import { TerminalText } from "./terminal.js";
import { LESSONS } from "./lessons.js";
import { COURSE_EDITION, BOOK_CHAPTERS, OFFICIAL_LABS, COURSE_WALKTHROUGHS } from "./course.js";
import { tokenizeCWindow, tokenizeDisasm, appendTokens } from "./syntax.js";
import { explainInstruction } from "./disasm-explain.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const INSPECTOR_SHORTCUT_ORDER = Object.freeze([
  "overview", "memory", "processes", "traps", "files", "timeline", "guided", "recipe",
]);

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k === "html") node.innerHTML = v; // static, non-guest markup only
    else if (k === "onclick") node.addEventListener("click", v);
    else if (k === "onkeydown") node.addEventListener("keydown", v);
    else if (k === "onchange") node.addEventListener("change", v);
    else if (k === "onsubmit") node.addEventListener("submit", v);
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "style") node.style.cssText = v;
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return node;
}

const hx = (v) => "0x" + BigInt(v).toString(16);
const hxToDec = (v) => {
  try { return BigInt(v).toString(10); } catch { return String(v); }
};
const hexToBytes = (hex) => {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const asciiSafe = (bytes) => [...bytes].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
const GLOSSARY = {
  satp: "The supervisor address-translation register selects the active page-table mode and root.",
  pte: "A page-table entry records whether a virtual page is mapped and how it may be accessed.",
  sv39: "Sv39 is RISC-V's three-level virtual-memory scheme using 39-bit virtual addresses.",
  trapframe: "A trapframe is the saved user register state used while the kernel handles a trap.",
  swtch: "swtch saves one kernel execution context and restores another during a context switch.",
  ecall: "ecall is an instruction that requests a service and transfers control to a privilege handler.",
  sret: "sret returns from a supervisor trap using the saved supervisor exception state.",
  mret: "mret returns from a machine-mode trap using the saved machine exception state.",
  uservec: "uservec is the trampoline entry that saves user registers when control enters the kernel.",
  "trap return": "A trap return is an observed privilege transition back from a trap handler.",
  uart: "UART is the serial device used by xv6's console for byte input and output.",
  plic: "The PLIC is the platform interrupt controller that routes external device interrupts.",
  virtio: "virtio is the virtual-device interface used here for block storage.",
  zombie: "A zombie is an exited process whose parent has not yet collected its status.",
  chan: "chan is a kernel wait-channel address associated with a sleeping process.",
  "fence.i": "fence.i synchronizes instruction fetch with prior writes to executable memory.",
  kexec: "kexec is this xv6 fork's kernel routine for replacing a process image with an executable."
};
let glossaryId = 0;
const glossaryPattern = /\b(satp|pte|sv39|trapframe|swtch|ecall|sret|mret|uservec|trap[ _]return|uart|plic|virtio|zombie|chan|fence\.i|kexec)\b/gi;
function glossaryFragment(text) {
  const fragment = document.createDocumentFragment();
  const source = String(text ?? "");
  let offset = 0;
  for (const match of source.matchAll(glossaryPattern)) {
    fragment.append(document.createTextNode(source.slice(offset, match.index)));
    const shown = match[0];
    const key = shown.toLowerCase().replace("_", " ");
    const tipId = `glossary-tip-${++glossaryId}`;
    const term = h("span", { class: "gloss", tabindex: "0", role: "term", "aria-describedby": tipId }, shown,
      h("span", { class: "gloss-tip", id: tipId, role: "tooltip", text: GLOSSARY[key] }));
    const placeTip = () => {
      term.removeAttribute("data-dismissed");
      const rect = term.getBoundingClientRect();
      term.classList.toggle("gloss-align-right", rect.right + Math.min(280, window.innerWidth - 32) > window.innerWidth - 12);
    };
    term.addEventListener("pointerenter", placeTip);
    term.addEventListener("focus", placeTip);
    term.addEventListener("blur", () => term.setAttribute("data-dismissed", "true"));
    fragment.append(term);
    offset = match.index + shown.length;
  }
  fragment.append(document.createTextNode(source.slice(offset)));
  return fragment;
}
function hexDump(bytes, base = 0n, width = 16) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += width) {
    const chunk = bytes.slice(i, i + width);
    const addr = BigInt(base) + BigInt(i);
    lines.push(`${addr.toString(16).padStart(16, "0")}  ${bytesToHex(chunk).padEnd(width * 2 + 1)} ${asciiSafe(chunk)}`);
  }
  return lines.join("\n");
}
function table(headers, rows, opts = {}) {
  const tbl = h("table", { class: "data" });
  const thead = h("thead", {}, h("tr", {}, headers.map((x) => h("th", { text: x }))));
  const tbody = h("tbody", {});
  for (const row of rows) {
    const tr = h("tr", { class: row?.__class || "" });
    const cells = row?.cells || row;
    for (const c of cells) {
      const td = h("td", {});
      if (c instanceof Node) td.appendChild(c);
      else td.textContent = c === null || c === undefined ? "" : String(c);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  tbl.append(thead, tbody);
  if (opts.caption) {
    const cap = h("caption", { text: opts.caption, class: "small muted", style: "text-align:left;padding:4px 0" });
    tbl.prepend(cap);
  }
  return tbl;
}

// ------------------------------------------------------------------ worker client

class WorkerClient {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.generation = 0;
    this.buildId = null;
    this.onOutput = null;
    this.onNotice = null;
    this.onCrash = null;
    this.crashed = false;
    this.start();
  }
  start() {
    try {
      this.worker = new Worker("./worker/worker.js", { type: "module" });
    } catch (e) {
      this.crashed = true;
      this.onCrash?.(`could not start worker: ${e}`);
      return;
    }
    this.crashed = false;
    this.worker.onmessage = (ev) => this.handle(ev.data);
    this.worker.onerror = (ev) => {
      this.crashed = true;
      const msg = ev.message || "worker script error";
      for (const [, p] of this.pending) p.reject(new Error(msg));
      this.pending.clear();
      this.onCrash?.(msg);
    };
    this.worker.onmessageerror = () => this.onCrash?.("worker message could not be deserialized");
  }
  terminate() {
    try { this.worker?.terminate(); } catch {}
    this.worker = null;
    for (const [, p] of this.pending) p.reject(new Error("worker terminated"));
    this.pending.clear();
  }
  handle(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "output") {
      this.onOutput?.(msg);
      return;
    }
    if (msg.type === "notice") {
      this.onNotice?.(msg);
      return;
    }
    if (msg.type === "reply") {
      if (msg.generation && msg.generation >= this.generation) this.generation = msg.generation;
      if (!this.buildId && msg.buildId) this.buildId = msg.buildId;
      const p = this.pending.get(msg.requestId);
      if (!p) return;
      this.pending.delete(msg.requestId);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result ?? msg);
      else {
        const err = msg.error || { code: "unknown", message: "request failed" };
        const detail = err.detail ? `: ${err.component ? `${err.component}: ` : ""}${err.detail}` : "";
        const e = new Error(`${err.message || err.code || "request failed"}${detail}`);
        e.code = err.code;
        e.reply = msg;
        p.reject(e);
      }
    }
  }
  call(type, args = {}, opts = {}) {
    if (this.crashed || !this.worker) return Promise.reject(new Error("worker unavailable"));
    const requestId = `r${this.nextId++}`;
    const gen = opts.generation !== undefined ? opts.generation : this.generation;
    return new Promise((resolve, reject) => {
      const timer = opts.timeoutMs ? setTimeout(() => {
        if (this.pending.delete(requestId)) {
          const e = new Error(`request ${type} timed out`);
          e.code = "timeout";
          reject(e);
        }
      }, opts.timeoutMs) : null;
      this.pending.set(requestId, { resolve, reject, timer });
      this.worker.postMessage({ type, requestId, generation: gen, args });
    });
  }
}

// ------------------------------------------------------------------ UI state

const ui = {
  client: null,
  manifest: null,
  meta: null,
  snapshot: null,
  outputText: new TerminalText(),
  running: false,
  live: false,
  history: [],
  historyPos: -1,
  selectedFile: null,
  selectedLine: null,
  sourceSelection: null,
  selectedDisasm: null,
  focusedDisasm: null,
  sourceMode: "source",
  cpuTab: "registers",
  inspectorTab: "overview",
  walk: null,
  walkResult: null,
  memoryRenderSeq: 0,
  memoryRequestSeq: 0,
  trapsRenderSeq: 0,
  trapsFaultRequestSeq: 0,
  timelineFocus: null,
  trapFocus: null,
  timelineRenderSeq: 0,
  memResult: null,
  memKind: "physical",
  memAddr: "0x80000000",
  memLen: "256",
  fsBlock: "2",
  fsResult: null,
  devResult: null,
  filesResult: null,
  eventsResult: null,
  checkpoints: null,
  lessonId: null,
  layoutMode: "explorer",
  courseChapter: "start",
  courseStepIndices: {},
  courseWalkthroughActive: {},
  courseUiVersion: 0,
  lessonActionInFlight: null,
  courseActionStatus: null,
  lessonState: {},
  lessonEvidence: {},
  lessonEpoch: 0,
  lastVerifiedStop: null,
  pendingRecipe: null,
  recipePreview: null,
  recipeExportError: "",
  recipeExportRevision: 0,
  recipeImportText: "",
  recipeImportError: "",
  recipeImportRevision: 0,
  recipeImportPreview: null,
  recipeImportRecipe: null,
  inputCount: 0,
  queuedBytesLocal: null,
  lastError: null,
  workerGeneration: 0,
  schedulerSamples: [],
  schedulerCaptureStartedAt: null,
  schedulerSelected: null,
  schedulerFocus: null,
  schedulerZoom: 0,
  schedulerReturnIdentity: null,
  schedulerLastClient: null,
  schedulerLastGeneration: null,
  schedulerLastTick: null,
  initReady: false,
  initPromise: null,
  previousCpuValues: null,
  previousCpuPosition: null,
  cpuChanges: {},
  cpuStopDiff: { status: "baseline", changes: {}, unavailable: [] },
  cpuChangeClient: null,
  cpuChangeGeneration: null,
  cpuChangeClearPending: false,
  storageUnavailable: false,
  storageNoticeShown: false,
  byteJourney: null,
};

function positionToast() {
  const topbar = $(".topbar");
  const welcome = $("#welcomeCard");
  const topbarBottom = topbar?.getBoundingClientRect().bottom || 0;
  const welcomeBottom = welcome && !welcome.hidden ? welcome.getBoundingClientRect().bottom : 0;
  const paneHeaderBottom = $(".source-pane .pane-header")?.getBoundingClientRect().bottom || 0;
  $("#toast").style.top = `${Math.ceil(Math.max(topbarBottom, welcomeBottom, paneHeaderBottom) + 8)}px`;
}

function toast(text, ms = 3000) {
  const t = $("#toast");
  t.textContent = text;
  positionToast();
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, ms);
}

function setStatus(text, cls = "") {
  const badge = $("#statusBadge");
  badge.textContent = text;
  badge.className = "badge " + cls;
}

function hideWelcomeCard() {
  const card = $("#welcomeCard");
  if (card) card.hidden = true;
}

function compactTicks(hex) {
  let n;
  try { n = BigInt(hex); } catch { return "—"; }
  const tiers = [[1_000_000_000n, "G", 2], [1_000_000n, "M", 1], [1_000n, "k", 0]];
  for (const [unit, suffix, decimals] of tiers) {
    if (n >= unit) {
      const scaled = Number(n) / Number(unit);
      const amount = decimals === 2 ? scaled.toFixed(2) : scaled.toFixed(decimals).replace(/\.0$/, "");
      return `${amount}${suffix}`;
    }
  }
  return `${n}`;
}

function updatePositionLabel() {
  const snap = ui.snapshot;
  const pos = snap?.cpu?.position;
  const browsing = snap?.checkpoints?.browsing;
  const label = pos ? `position ${hxToDec(pos.cycles)} ticks (${compactTicks(pos.cycles)}) · retired ${hxToDec(pos.retired)} · ${browsing ? "history (read-only)" : (ui.running ? "live" : "paused")}` : "position —";
  $("#positionLabel").textContent = label;
}

function stopReasonLabel(reason) {
  const map = {
    reset: "paused at entry",
    user: "paused by user",
    breakpoint: "breakpoint",
    watch: "watchpoint",
    trap_filter: "trap filter",
    budget: "budget",
    idle: "idle",
    panic: "panic",
    engine_failure: "engine failure",
    restore: "restored history",
    next: "next source line",
    next_event: "next event",
    step_retired: "step retired",
    retired: "retired",
    trapped: "trapped",
    interrupt: "interrupt entry",
    shell: "shell prompt",
  };
  return map[reason] || reason || "unknown";
}

// ------------------------------------------------------------------ worker event/output hooks

function feedOutputHex(hex) {
  if (!hex) return;
  ui.outputText.feedBytes(hexToBytes(hex));
  renderTerminalOutput();
  if (ui.running) updatePositionLabel();
}

function renderTerminalOutput() {
  ui.outputText.render($("#terminal"));
  const meaningful = ui.outputText.text().split("\n").map((line) => line.trim()).filter(Boolean).slice(-2);
  $("#terminalStatus").textContent = meaningful.length ? meaningful.join(" · ").slice(-160) : "No output yet";
}

async function syncOutputFromWorker() {
  const res = await ui.client.call("inspect", { kind: "output" });
  ui.outputText.reset();
  ui.outputText.feedBytes(hexToBytes(res.bytesHex || ""));
  renderTerminalOutput();
}

async function refreshSnapshot({ preserveSourceSelection = true, refreshInspector = true } = {}) {
  ui.memoryRenderSeq++;
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 100 });
  const tick = snap.cpu?.position?.cycles ?? null;
  const discontinuity = (ui.schedulerLastClient !== null && ui.schedulerLastClient !== ui.client) ||
    (ui.schedulerLastGeneration !== null && ui.schedulerLastGeneration !== ui.client.generation) ||
    ["reset", "restore"].includes(snap.cpu?.stop?.reason) ||
    (ui.schedulerLastTick != null && tick != null && toBN(tick) < toBN(ui.schedulerLastTick));
  if (discontinuity) {
    ui.schedulerSamples = [];
    ui.schedulerCaptureStartedAt = null;
    ui.schedulerSelected = null;
    ui.schedulerFocus = null;
    ui.schedulerZoom = 0;
    ui.schedulerReturnIdentity = null;
  }
  ui.schedulerLastClient = ui.client;
  ui.schedulerLastGeneration = ui.client.generation;
  ui.schedulerLastTick = tick;
  ui.snapshot = snap;
  updateCpuChangeComparison(snap);
  if (ui.inspectorTab === "processes" && !ui.running) await captureSchedulerSample(snap);
  ui.queuedBytesLocal = null;
  ui.workerGeneration = ui.client.generation;
  updateHeaderFromSnapshot(snap);
  updateCourseObservationStatus();
  renderCpu(snap.cpu);
  renderSourceAndDisasm(snap.cpu);
  if ((ui.inspectorTab === "memory" || ui.inspectorTab === "page-tables") && ui.walk && refreshInspector) {
    const context = ui.walk.faultContext;
    const slot = context ? snap.processes?.slots?.[context.processIndex] : null;
    const sameFaultProcess = !context || (slot?.used && Number(slot.pid) === context.processPid &&
      slot.pagetable === context.savedRoot);
    if (sameFaultProcess) {
      try {
        const nextResult = await ui.client.call("inspect", walkRequest(ui.walk));
        if (ui.snapshot === snap && ui.walk?.faultContext === context) {
          ui.walkResult = nextResult;
          if (context) context.walkPosition = snap.position.cycles;
        }
      }
      catch (e) { if (ui.snapshot === snap && ui.walk?.faultContext === context) ui.walkResult = { error: e.message }; }
    }
  }
  if (refreshInspector) await renderInspector();
  return snap;
}

function retainSchedulerObservation(tick, result, source = "passive stop") {
  if (tick == null || !result) return;
  if (ui.schedulerCaptureStartedAt == null) ui.schedulerCaptureStartedAt = tick;
  const sample = { tick, source, processes: (result.active || []).map(p => ({
    pid: p.pid, name: p.name || "", state: p.state, chan: p.chan ?? null,
    slot: p.index ?? null, address: p.address ?? null,
    allocationGeneration: p.allocationGeneration ?? null,
    ownedByHart0: !!p.ownedByHart0, trapframeEpc: p.trapframe?.epc ?? null,
    savedContext: p.savedContext ? { ...p.savedContext } : null,
  })) };
  if (ui.schedulerSamples.at(-1)?.tick !== tick) {
    ui.schedulerSamples.push(sample);
    if (ui.schedulerSamples.length > 2000) {
      const dropped = ui.schedulerSamples.splice(0, ui.schedulerSamples.length - 2000);
      if (dropped.some(s => s.tick === ui.schedulerSelected?.tick)) {
        ui.schedulerSelected = null; ui.schedulerZoom = 0; ui.schedulerFocus = null; ui.schedulerReturnIdentity = null;
      }
    }
  }
}

async function captureSchedulerSample(snap = ui.snapshot) {
  if (!snap || !ui.client || ui.running) return;
  const tick = snap.cpu?.position?.cycles;
  if (tick == null) return;
  try { retainSchedulerObservation(tick, await ui.client.call("inspect", { kind: "processes" })); }
  catch (e) { ui.schedulerSampleError = e.message; }
}

function cpuStopValues(cpu) {
  const values = { pc: String(cpu.pc), privilege: String(cpu.privilege) };
  for (const r of cpu.registers || []) values[`reg.${r.abi}`] = String(r.value);
  const visit = (prefix, value) => {
    if (value === undefined) return;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      values[prefix] = JSON.stringify(value);
      for (const [key, child] of Object.entries(value)) visit(`${prefix}.${key}`, child);
    } else values[prefix] = String(value);
  };
  visit("csr", cpu.csrs);
  visit("tf", cpu.currentProcess?.trapframe);
  visit("ctx", cpu.currentProcess?.savedContext);
  return values;
}

function cpuOnlyValues(values) {
  const entries = Object.entries(values || {}).filter(([key]) =>
    key === "pc" || key === "privilege" || key.startsWith("reg.") || key.startsWith("csr."));
  return Object.fromEntries(entries.filter(([key]) =>
    !key.startsWith("csr.") || !entries.some(([other]) => other.startsWith(`${key}.`))));
}

function compareValues(previous, current) {
  const changes = {}, unavailable = [];
  const before = previous || {}, after = current || {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, key)) { unavailable.push(`${key} (previous stop)`); continue; }
    if (!Object.hasOwn(after, key)) { unavailable.push(`${key} (current stop)`); continue; }
    if (before[key] !== after[key]) changes[key] = { old: before[key], value: after[key] };
  }
  return { changes, unavailable };
}

function compareCpuStops(previous, current) {
  return compareValues(cpuOnlyValues(previous), cpuOnlyValues(current));
}

function updateCpuChangeComparison(snap) {
  const cpu = snap.cpu;
  const position = cpu.position?.cycles ?? null;
  const generation = ui.client?.generation ?? 0;
  const discontinuity = ui.cpuChangeClearPending || ui.cpuChangeClient !== ui.client ||
    ui.cpuChangeGeneration !== generation || ["reset", "restore"].includes(cpu.stop?.reason);
  if (discontinuity || ui.previousCpuValues == null) {
    ui.cpuChanges = {};
    ui.cpuStopDiff = { status: "baseline", changes: {}, unavailable: [] };
    ui.previousCpuValues = cpuStopValues(cpu);
    ui.previousCpuPosition = position;
  } else if (position !== ui.previousCpuPosition) {
    const current = cpuStopValues(cpu);
    const comparison = compareValues(ui.previousCpuValues, current);
    ui.cpuChanges = { ...comparison.changes, __unavailable: comparison.unavailable };
    const cpuCompared = compareCpuStops(ui.previousCpuValues, current);
    ui.cpuStopDiff = {
      status: cpuCompared.unavailable.length ? "unavailable" : Object.keys(cpuCompared.changes).length ? "changed" : "unchanged",
      changes: cpuCompared.changes, unavailable: cpuCompared.unavailable,
    };
    ui.previousCpuValues = current;
    ui.previousCpuPosition = position;
  }
  ui.cpuChangeClient = ui.client;
  ui.cpuChangeGeneration = generation;
  ui.cpuChangeClearPending = false;
}

function clearCpuChangeBaseline() {
  ui.previousCpuValues = null;
  ui.previousCpuPosition = null;
  ui.cpuChanges = {};
  ui.cpuStopDiff = { status: "baseline", changes: {}, unavailable: [] };
  ui.cpuChangeClearPending = true;
}

function updateHeaderFromSnapshot(snap) {
  const stop = snap.cpu.stop;
  const privilege = String(snap.cpu.privilege || "").toLowerCase();
  document.body.dataset.priv = privilege;

  const reason = stop?.reason || "paused";
  if (reason !== "reset" || snap.cpu.pc !== "0x80000000") hideWelcomeCard();
  let cls = "badge";
  if (["panic", "engine_failure"].includes(reason)) cls = "badge error";
  else if (["breakpoint", "watch", "trap_filter", "restore"].includes(reason)) cls = "badge warn";
  else if (["reset", "idle", "user"].includes(reason)) cls = "badge ok";
  setStatus(`${ui.running ? "running · " : ""}${stopReasonLabel(reason)}`, cls.replace("badge ", ""));
  updatePositionLabel();
  $("#buildLabel").textContent = `build ${ui.manifest?.buildId?.slice(0, 12) || "—"} · single hart · RV64GC`;
}

// ------------------------------------------------------------------ CPU panel

function renderCpu(cpu) {
  const summary = $("#cpuSummary");
  summary.replaceChildren();
  const delta = ui.cpuStopDiff;
  let deltaText;
  if (delta.status === "baseline") deltaText = "Last-stop delta: baseline";
  else if (delta.status === "unchanged") deltaText = "Last-stop delta: no CPU changes";
  else if (delta.status === "unavailable") deltaText = `Last-stop delta: incomplete (${delta.unavailable.length} unavailable)`;
  else {
    const changes = delta.changes;
    const pieces = [];
    if (changes.pc) pieces.push(`PC ${changes.pc.old}→${changes.pc.value}`);
    if (changes.privilege) pieces.push(`priv ${changes.privilege.old}→${changes.privilege.value}`);
    const otherCount = Object.keys(changes).length - Number(Boolean(changes.pc)) - Number(Boolean(changes.privilege));
    if (otherCount) pieces.push(`+${otherCount} CPU field${otherCount === 1 ? "" : "s"}`);
    deltaText = `Last-stop delta: ${pieces.join(" · ") || "changed CPU state"}`;
  }
  summary.append(
    h("div", { class: "cpu-summary-primary" },
      h("span", {}, h("strong", { text: "PC " }), cpu.pc || "—"),
      h("span", { "aria-label": `Current CPU privilege: ${privilegeLabel(cpu.privilege)}` },
        h("strong", { text: "Current privilege " }), `${String(cpu.privilege || "—").toUpperCase()} · ${privilegeLabel(cpu.privilege)} (${cpu.privilegeCode ?? "?"})`)),
    h("div", { class: "cpu-summary-delta", title: deltaText, text: deltaText }),
  );

  const detail = $("#cpuDetail");
  if (ui.cpuTab === "registers") {
    const rows = cpu.registers.map((r) => ({
      __class: ui.cpuChanges[`reg.${r.abi}`] ? "changed" : "",
      cells: [`x${r.num}`, r.abi, pointerValueCell(r.value), ui.cpuChanges[`reg.${r.abi}`]?.old ?? "—", ui.cpuChanges[`reg.${r.abi}`] ? "changed" : ""],
    }));
    const cpuDiff = ui.cpuStopDiff;
    const diffRows = Object.entries(cpuDiff.changes).map(([key, change]) => [key, change.old, change.value]);
    const cpuSummary = h("section", { class: "cpu-stop-diff", "aria-label": "CPU-only stop comparison" });
    cpuSummary.append(h("h4", { text: "CPU-only stop comparison" }));
    if (cpuDiff.status === "baseline") cpuSummary.append(h("p", { class: "note label-observed", text: "Baseline stop captured; no prior stop is available for comparison (PC, privilege, live registers, and CSRs)." }));
    else if (cpuDiff.status === "unchanged") cpuSummary.append(h("p", { class: "note label-observed", text: "No PC, privilege, live register, or CSR values changed between these observed stops." }));
    else if (cpuDiff.status === "unavailable") cpuSummary.append(h("p", { class: "note label-observed", text: `Comparison incomplete: ${cpuDiff.unavailable.join(", ")} unavailable in prior stop data.` }));
    else cpuSummary.append(h("p", { class: "note label-observed", text: "Observed CPU changes between consecutive stops (PC, privilege, live registers, and CSRs)." }));
    if (diffRows.length) cpuSummary.append(table(["CPU field", "previous stop", "current stop"], diffRows));
    const process = cpu.currentProcess;
    const context = table(["Snapshot field", "Value"], [
      ["Next PC", cpu.instruction?.disasm?.nextPc || "—"],
      ["Current process", process ? `slot ${process.index} pid ${process.pid} ${process.name || "(unnamed)"} ${process.state}` : "none"],
      ["satp", `${cpu.csrs.satp.mode} root ${cpu.csrs.satp.rootPa}`],
      ["Ticks / retired", `${hxToDec(cpu.position.cycles)} / ${hxToDec(cpu.position.retired)}`],
      ["Stop", cpu.stop ? `${stopReasonLabel(cpu.stop.reason)}${cpu.stop.pc ? " @ " + cpu.stop.pc : ""}` : "—"],
    ]);
    detail.replaceChildren(cpuSummary, h("h4", { text: "Current snapshot" }), context, table(["#", "ABI", "value (hex)", "old (previous stop)", "delta"], rows));
    const registerChanges = cpu.registers.map(r => ({ name: r.abi, ...ui.cpuChanges[`reg.${r.abi}`] })).filter(c => c.old !== undefined);
    if (registerChanges.length) detail.prepend(h("div", { class: "callout" }, `Observed CPU register changes since previous stop: ${registerChanges.map(c => `${c.name}: ${c.old} → ${c.value}`).join("; ")}`));
    else detail.prepend(h("p", { class: "note label-observed", text: "Observed live register file (64-bit values shown losslessly in hexadecimal)." }));
  } else if (ui.cpuTab === "csrs") {
    const c = cpu.csrs;
    const parts = [
      h("h4", { text: "satp" }),
      kvBlock({ mode: c.satp.mode, asid: c.satp.asid, ppn: c.satp.ppn, rootPa: c.satp.rootPa, raw: c.satp.raw }, "csr.satp.", true),
      h("h4", { text: "sstatus" }),
      kvBlock(c.sstatus, "csr.sstatus.", true),
      h("h4", { text: "Trap CSRs" }),
      kvBlock({ stvec: `${c.stvec.base} mode ${c.stvec.mode}`, sepc: c.sepc.raw, scause: `${c.scause.name} (code ${c.scause.code})`, stval: c.stval.raw, sie: c.sie.raw, sip: c.sip.raw }, "csr.", true),
      h("h4", { text: "Timer / env" }),
      kvBlock({ time: c.time.raw, stimecmp: c.stimecmp.raw, timerPending: c.stimecmp.pending, menvcfg: c.menvcfg.raw, STCE: c.menvcfg.STCE, ADUE: c.menvcfg.ADUE, mcounteren: c.mcounteren.raw }, "csr.", true),
      h("h4", { text: "Machine CSRs" }),
      kvBlock({ mstatus: c.mstatus.raw, mepc: c.mepc.raw, mcause: c.mcause.raw, mtval: c.mtval.raw, mtvec: c.mtvec.raw, medeleg: c.medeleg.raw, mideleg: c.mideleg.raw, mie: c.mie.raw, mip: c.mip.raw, pmpaddr0: c.pmpaddr0.raw, pmpcfg0: c.pmpcfg0.raw, misa: c.misa.raw, mhartid: c.mhartid }, "csr.", true),
    ];
    detail.replaceChildren(...parts);
  } else if (ui.cpuTab === "trapframe") {
    const tf = cpu.currentProcess?.trapframe;
    if (!tf) {
      detail.replaceChildren(h("p", { class: "note", text: "No saved trapframe for the current hart." }));
    } else {
      detail.replaceChildren();
      detail.append(h("div", { class: "callout" }, h("strong", { text: "Saved trapframe (user state) vs live registers" }), h("div", { class: "small", text: "Trapframe is saved user state; the live CPU state above may be kernel code after the trap. epc = " + tf.epc + ", kernel_satp = " + tf.kernelSatp + ", kernel_sp = " + tf.kernelSp + ", kernel_trap = " + tf.kernelTrap })));
      const tfRows = Object.entries({ epc: tf.epc, ...tf.regs }).map(([k, v]) => ({
        __class: ui.cpuChanges[`tf.${k === "epc" ? "epc" : `regs.${k}`}`] ? "changed" : "",
        cells: [`tf.${k}`, v, ui.cpuChanges[`tf.${k === "epc" ? "epc" : `regs.${k}`}`]?.old ?? "—"],
      }));
      detail.append(table(["Saved field", "hex", "previous stop"], tfRows, { caption: "Observed trapframe contents at " + tf.address }));
      const ctx = cpu.currentProcess?.savedContext;
      if (ctx) {
        detail.append(h("h4", { text: "Saved kernel context (swtch)" }));
        const ctxRows = Object.entries(ctx).map(([k, v]) => ({
          __class: ui.cpuChanges[`ctx.${k}`] ? "changed" : "",
          cells: [`ctx.${k}`, v, ui.cpuChanges[`ctx.${k}`]?.old ?? "—"],
        }));
        detail.append(table(["Context field", "hex", "previous stop"], ctxRows));
      }
      detail.append(h("p", { class: "note label-interpretation", text: "The trapframe and kernel context are separate saved states; context switches save the kernel context, not the user trapframe." }));
    }
  } else {
    const ins = cpu.instruction;
    detail.replaceChildren();
    if (!ins) detail.append(h("p", { text: "No instruction information." }));
    else {
      const d = ins.disasm || {};
      detail.append(kvBlock({
        pc: ins.pc, imageKind: ins.image.kind, imageName: ins.image.name || "—",
        path: ins.image.path || "unavailable", digest: ins.image.digest || "—",
        bytes: d.bytesHex || "unavailable", length: d.length ?? "—",
        mnemonic: d.mnemonic || d.asm || "unavailable", operands: d.operands || "—",
        branchTarget: d.target || (d.branch ? "dynamic register" : "—"), nextPc: d.nextPc || "—",
        line: ins.line ? `${ins.line.file}:${ins.line.line}` : "unmapped",
        sourceText: ins.line?.text ?? "—",
        note: ins.image.note || "—",
      }));
      detail.append(h("p", { class: "note label-observed", text: "Instruction bytes come from the resolved target ELF image; an unidentified image would be shown as raw address/bytes." }));
      if (ins.line) {
        detail.append(h("button", { class: "btn small", text: "Open source line", onclick: () => openSource(ins.line.file, ins.line.line) }));
      }
    }
  }
  detail.prepend(h("p", { class: "note changed-legend", "aria-label": "Changed-value highlight legend", text: "Highlighted = value differs from previous observed snapshot; saved process values remain part of these legacy highlights." }));
}
function privilegeLabel(mode) {
  return ({ u: "User", s: "Supervisor", m: "Machine" })[String(mode || "").toLowerCase()] || "unknown mode";
}
function kvBlock(obj, changePrefix = "", pointerValues = false) {
  const wrap = h("div", { class: "grid2" });
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "object" && v !== null) continue;
    const change = ui.cpuChanges[`${changePrefix}${k}`];
    wrap.append(h("div", { class: `kv${change ? " changed" : ""}`, title: change ? `Previous stop: ${change.old}` : "" }, h("span", { text: k }), pointerValues ? pointerValueCell(String(v)) : h("span", { text: String(v) })));
  }
  return wrap;
}

let closePointerPopover = null;
function pointerAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  let n;
  try { n = BigInt(value); } catch { return null; }
  if (n >= 0x80000000n && n < 0x88000000n) return { kind: "kernel", value: `0x${n.toString(16)}` };
  if (n > 0x1000n && n < (1n << 38n)) return { kind: "process", value: `0x${n.toString(16)}` };
  return null;
}

function pointerValueCell(value) {
  const target = pointerAddress(String(value));
  if (!target) return h("span", { text: String(value) });
  const cell = h("span", { class: "ptr-walkable", tabindex: "0", role: "button", "aria-haspopup": "dialog", title: "click to translate & read", text: String(value) });
  const open = () => openPointerPopover(cell, target);
  cell.addEventListener("click", open);
  cell.addEventListener("keydown", (ev) => {
    if (ev.key === " " || ev.key === "Enter") { ev.preventDefault(); open(); }
  });
  return cell;
}

async function openPointerPopover(anchor, target) {
  if (closePointerPopover) closePointerPopover();
  const proc = ui.snapshot?.cpu?.currentProcess;
  const rootKind = target.kind;
  const priv = rootKind === "kernel" ? "S" : "U";
  const pop = h("section", { class: "walk-popover", role: "dialog", "aria-modal": "false", "aria-label": `Read-only walk for ${target.value}` });
  const close = h("button", { class: "btn small", type: "button", "aria-label": "Close address walk", text: "×" });
  pop.append(h("div", { class: "walk-popover-head" }, h("strong", { text: `${target.value} · ${rootKind} address` }), close));
  const content = h("div", { class: "walk-popover-content", text: "Reading observed page-table and byte state…" });
  pop.append(content);
  document.body.append(pop);
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(380, window.innerWidth - 24);
  pop.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
  pop.style.top = `${Math.max(12, Math.min(rect.bottom + 6, window.innerHeight - 240))}px`;
  const closePopover = () => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", escape);
    pop.remove();
    if (closePointerPopover === closePopover) closePointerPopover = null;
    if (anchor.isConnected) anchor.focus();
  };
  const outside = (ev) => { if (!pop.contains(ev.target) && ev.target !== anchor) closePopover(); };
  const escape = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closePopover(); } };
  closePointerPopover = closePopover;
  close.addEventListener("click", closePopover);
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", escape);
  close.focus();
  if (rootKind === "process" && !proc) {
    content.replaceChildren(h("p", { class: "note", text: "No current process is observed; a process-root translation and virtual read are unavailable at this stop." }));
    return;
  }
  const rootArgs = rootKind === "kernel" ? { rootKind: "kernel" } : { rootKind: "process", procIndex: proc.index };
  const [walkResult, memoryResult] = await Promise.allSettled([
    ui.client.call("inspect", { kind: "walk", va: target.value, access: "read", priv, ...rootArgs }),
    ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: target.value, length: 32, priv, ...rootArgs }),
  ]);
  if (!pop.isConnected) return;
  const nodes = [h("h4", { text: "Read-only Sv39 walk" })];
  if (walkResult.status === "rejected") nodes.push(h("p", { class: "note label-interpretation", text: `Walk failed: ${walkResult.reason?.message || String(walkResult.reason)}` }));
  else {
    const walk = walkResult.value.walk || walkResult.value;
    nodes.push(h("p", { class: "note label-observed", text: `Observed result: ${walk.status || "status unavailable"}${walk.pa ? ` · PA ${walk.pa}` : ""}` }));
    nodes.push(h("pre", { class: "hexdump small", text: JSON.stringify(walk, null, 2) }));
  }
  nodes.push(h("h4", { text: "Virtual bytes (up to 32)" }));
  if (memoryResult.status === "rejected") nodes.push(h("p", { class: "note label-interpretation", text: `Read failed: ${memoryResult.reason?.message || String(memoryResult.reason)}` }));
  else if (memoryResult.value.bytesHex) {
    const bytes = hexToBytes(memoryResult.value.bytesHex);
    const base = memoryResult.value.pa ? toBN(memoryResult.value.pa) : toBN(target.value);
    nodes.push(h("pre", { class: "hexdump", text: hexDump(bytes.slice(0, 32), base) }));
  } else nodes.push(h("p", { class: "note label-interpretation", text: memoryResult.value.note || memoryResult.value.error || "The worker returned no byte payload for this read." }));
  content.replaceChildren(...nodes);
}

// ------------------------------------------------------------------ source/disassembly

function currentImage() {
  if (ui.selectedDisasm) {
    const name = ui.selectedDisasm.image;
    if (name === "kernel") return { name, img: ui.meta.kernel, lookupBase: 0n };
    if (ui.meta.userImages[name]) return { name, img: ui.meta.userImages[name], lookupBase: 0n };
  }
  const ins = ui.snapshot?.cpu?.instruction;
  if (!ins) return null;
  if (ins.image.kind === "kernel" || ins.image.kind === "trampoline") return { name: "kernel", img: ui.meta.kernel, lookupBase: 0n };
  if (ins.image.kind === "user" && ins.image.name && ui.meta.userImages[ins.image.name]) return { name: ins.image.name, img: ui.meta.userImages[ins.image.name], lookupBase: 0n };
  return null;
}

function openSource(file, line) {
  setDetailFocus(false);
  ui.selectedFile = file;
  ui.selectedLine = Number(line);
  ui.sourceMode = "source";
  setWorkbenchPane("source");
  renderSourceAndDisasm(ui.snapshot?.cpu, false);
  $("#sourceView").focus({ preventScroll: true });
}

function findLineRangesInImage(file, line, imgName = null) {
  const out = [];
  const check = (name, img) => {
    for (const r of img.line_ranges || []) if (r.file === file && r.line === line) out.push({ ...r, image: name });
  };
  if (imgName) {
    if (imgName === "kernel") check("kernel", ui.meta.kernel);
    else if (ui.meta.userImages[imgName]) check(imgName, ui.meta.userImages[imgName]);
  } else {
    check("kernel", ui.meta.kernel);
    for (const [n, img] of Object.entries(ui.meta.userImages)) check(n, img);
  }
  return out;
}

function renderSourceAndDisasm(cpu, keepSelection = true) {
  if (!ui.meta) return;
  const cur = cpu?.instruction || null;
  const selectedFile = ui.selectedFile || cur?.line?.file || null;
  const selectedLine = ui.selectedLine || cur?.line?.line || null;
  const sourceView = $("#sourceView");
  const disasmView = $("#disasmView");
  const disasmHadFocus = disasmView.contains(document.activeElement);
  const isDisasm = ui.sourceMode === "disasm";
  sourceView.hidden = isDisasm;
  disasmView.hidden = !isDisasm;
  $("#tabSource").classList.toggle("active", !isDisasm);
  $("#tabDisasm").classList.toggle("active", isDisasm);
  $("#tabSource").setAttribute("aria-selected", String(!isDisasm));
  $("#tabDisasm").setAttribute("aria-selected", String(isDisasm));
  $("#sourceLocation").textContent = cur
    ? `${cur.pc} · ${cur.image.kind}${cur.image.name ? ":" + cur.image.name : ""}${cur.line ? " · " + cur.line.file + ":" + cur.line.line : " · unmapped"}`
    : "no live instruction available";

  if (selectedFile && ui.meta.sources[selectedFile]) {
    const lines = ui.meta.sources[selectedFile].split("\n");
    const frag = document.createDocumentFragment();
    const currentFile = cur?.line?.file === selectedFile;
    const currentLine = cur?.line?.line;
    const start = Math.max(1, (selectedLine || 1) - 160);
    const end = Math.min(lines.length, (selectedLine || 1) + 160);
    const isCSource = /\.(?:c|h)$/i.test(selectedFile);
    const sourceTokens = isCSource
      ? tokenizeCWindow(lines, start - 1, end - 1)
      : lines.slice(start - 1, end).map((text) => [{ kind: "", text }]);
    for (let i = start; i <= end; i++) {
      const code = document.createElement("span");
      appendTokens(code, sourceTokens[i - start]);
      const lineNode = h("div", {
        class: "code-line selectable" + (i === currentLine && currentFile ? " current" : "") + (i === selectedLine ? " selected-source" : ""),
        "data-source-line": String(i),
        onclick: () => selectSourceLine(selectedFile, i),
        title: "Click to highlight corresponding instructions without moving the execution cursor",
      }, h("span", { class: "ln", text: i }), code);
      frag.append(lineNode);
    }
    sourceView.replaceChildren(frag);
  } else {
    sourceView.replaceChildren(h("p", { class: "note", text: "No source mapping is available for the selected instruction; raw addresses and instructions remain visible." }));
  }

  // Disassembly window around current instruction from the resolved image.
  const imgInfo = currentImage();
  const liveName = cur
    ? (cur.image.kind === "user" ? cur.image.name : (cur.image.kind === "kernel" || cur.image.kind === "trampoline" ? "kernel" : null))
    : null;
  const isOtherImage = !!ui.selectedDisasm && !!liveName && ui.selectedDisasm.image !== liveName;
  $("#followInstruction").hidden = !ui.selectedDisasm || !isDisasm;
  $("#disasmContext").textContent = !isDisasm ? "" : isOtherImage
    ? `Viewing ${ui.selectedDisasm.image} image · live PC is ${cur.pc} in ${liveName}`
    : (ui.selectedDisasm ? "Pinned disassembly selection" : "Following live instruction");
  if (imgInfo) {
    const img = imgInfo.img;
    let currentKey = cur?.pc || null;
    if (cur?.image.kind === "trampoline" && cur.lookupPc) currentKey = cur.lookupPc;
    const selection = ui.selectedDisasm || (currentKey ? { address: currentKey, image: imgInfo.name } : null);
    const key = selection?.image === imgInfo.name ? selection.address : currentKey;
    const allKeys = Object.keys(img.disasm || {}).sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
    let idx = key ? allKeys.findIndex((k) => toBN(k) >= toBN(key)) : 0;
    if (idx < 0) idx = allKeys.length - 1;
    const startIdx = Math.max(0, idx - 28);
    const endIdx = Math.min(allKeys.length, idx + 42);
    const focusRanges = [];
    if (selectedFile && selectedLine) {
      for (const r of findLineRangesInImage(selectedFile, selectedLine, imgInfo.name === "kernel" ? "kernel" : imgInfo.name)) focusRanges.push([toBN(r.start), toBN(r.end)]);
    }
    const frag = document.createDocumentFragment();
    for (let i = startIdx; i < endIdx; i++) {
      const k = allKeys[i];
      const entry = img.disasm[k];
      const addr = toBN(k);
      const isCur = !!currentKey && addr === toBN(currentKey) && imgInfo.name === liveName;
      const isFocus = focusRanges.some(([s, e]) => addr >= s && addr < e);
      const isSelected = !!selection && k === selection.address && selection.image === imgInfo.name;
      const explanation = isSelected ? explainInstruction(entry[1]) : null;
      const line = h("div", {
        class: "code-line disasm selectable" + (isCur ? " current" : "") + (isFocus ? " focus-insn" : "") + (isSelected ? " selected-source" : ""),
        tabindex: (k === (ui.focusedDisasm || selection?.address || currentKey)) ? "0" : "-1",
        role: "button",
        "aria-pressed": String(isSelected),
        "aria-label": `${hx(k)} ${entry[1]}${isSelected ? explanation ? ". " + explanation : ". No explanation available." : ""}`,
        onclick: () => {
          ui.selectedDisasm = { address: k, image: imgInfo.name };
          ui.focusedDisasm = k;
          ui.sourceSelection = k;
          renderSourceAndDisasm(ui.snapshot.cpu, false);
        },
        onkeydown: (event) => {
          const rows = [...disasmView.querySelectorAll(".code-line.disasm")];
          const at = rows.indexOf(event.currentTarget);
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const next = Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)));
            ui.focusedDisasm = rows[next]?.dataset.address || null;
            rows.forEach((row, index) => row.tabIndex = index === next ? 0 : -1);
            rows[next]?.focus();
          } else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.currentTarget.click(); }
        },
      }, h("span", { class: "ln", text: hx(k) }), (() => { const code = document.createElement("span"); const raw = `${entry[0].padEnd(10)} ${entry[1]}`; appendTokens(code, tokenizeDisasm(raw)); return code; })(),
      isSelected ? h("span", { class: "note label-interpretation disasm-explanation", text: explanation || "Interpretation unavailable for this instruction form; raw disassembly is shown without guessing." }) : null);
      line.dataset.address = k;
      frag.append(line);
    }
    disasmView.replaceChildren(frag);
  } else {
    disasmView.replaceChildren(h("p", { class: "note", text: "Image identity unavailable; showing raw addresses only." }));
  }
  const activeView = isDisasm ? disasmView : sourceView;
  const requestedSource = !isDisasm && selectedFile === ui.selectedFile && selectedLine
    ? sourceView.querySelector(`[data-source-line="${Number(selectedLine)}"]`)
    : null;
  const current = requestedSource || (isDisasm ? activeView.querySelector(".selected-source") : null) || activeView.querySelector(".current");
  if (current) {
    current.scrollIntoView({ block: "nearest", behavior: "instant" });
    if (isDisasm && disasmHadFocus) current.focus({ preventScroll: true });
    const viewRect = activeView.getBoundingClientRect();
    const currentRect = current.getBoundingClientRect();
    const visibleTop = viewRect.top + activeView.clientTop;
    const visibleBottom = visibleTop + activeView.clientHeight;
    if (currentRect.top < visibleTop) activeView.scrollTop -= visibleTop - currentRect.top + 1;
    else if (currentRect.bottom > visibleBottom) activeView.scrollTop += currentRect.bottom - visibleBottom + 1;
  }
}
function toBN(v) { try { return BigInt(v); } catch { return 0n; } }

function selectSourceLine(file, line) {
  ui.selectedFile = file;
  ui.selectedLine = line;
  const ranges = findLineRangesInImage(file, line);
  ui.sourceSelection = ranges;
  toast(`Selected ${file}:${line} (${ranges.length} mapped range${ranges.length === 1 ? "" : "s"}); execution cursor unchanged`);
  renderSourceAndDisasm(ui.snapshot?.cpu, false);
}

// ------------------------------------------------------------------ inspectors

function walkRequest(st) {
  const common = { kind: "walk", va: st.va, access: st.access || "read", priv: st.priv || "U" };
  if (st.rootKind === "active" || st.rootKind === "kernel") return { ...common, rootKind: st.rootKind };
  if (st.rootKind === "process") return { ...common, rootKind: "process", procIndex: st.procIndex };
  const raw = st.satpInput || "0";
  const explicitSatp = /^satp\s*:/i.test(raw);
  const value = explicitSatp ? raw.replace(/^satp\s*:/i, "").trim() : raw;
  return { ...common, root: explicitSatp || (toBN(value) >> 60n) === 8n ? { satp: value, label: "explicit satp" } : { pagetable: value, label: "explicit root PA" } };
}

function currentObservedUmodeFault(snapshot) {
  const fault = snapshot?.cpu?.csrs;
  const stop = snapshot?.cpu?.stop;
  return snapshot?.events?.events?.find((event) =>
    event.kind === "trap" && !event.interrupt &&
    event.after === snapshot?.position?.cycles &&
    stop?.reason === "trap_filter" &&
    event.cause === fault?.scause?.raw && event.tval === fault?.stval?.raw &&
    [12, 13, 15].includes(event.code) && event.fromPriv === 0) || null;
}

async function inspectObservedFault(snapshot, event, client = ui.client) {
  const current = snapshot?.cpu?.currentProcess;
  if (!current || current.index === undefined) throw new Error("No current process is verified for this fault.");
  const slot = snapshot.processes?.slots?.[current.index];
  if (!slot?.used || Number(slot.pid) !== current.pid || !slot.pagetable)
    throw new Error("The current process slot or saved page-table root did not validate.");
  const context = {
    kind: "current-observed-fault", eventSeq: event.seq, stopPosition: snapshot.position.cycles,
    cause: event.cause, stval: event.tval, fromPriv: "U", processIndex: current.index,
    processPid: Number(slot.pid), savedRoot: slot.pagetable,
  };
  const st = {
    kind: "walk", rootKind: "process", procIndex: current.index, va: event.tval,
    access: event.code === 12 ? "exec" : (event.code === 15 ? "write" : "read"),
    priv: "U", faultContext: context,
  };
  const result = await client.call("inspect", {
    kind: "walk", va: st.va, access: st.access, priv: st.priv,
    rootKind: "process", procIndex: st.procIndex,
  });
  context.walkPosition = context.stopPosition;
  return { st, result };
}

async function switchInspector(tab, { focusHeading = false } = {}) {
  ui.inspectorTab = tab;
  setWorkbenchPane("inspector");
  for (const b of $$("[data-inspector]")) b.classList.toggle("active", b.dataset.inspector === tab);
  const client = ui.client, worker = ui.client?.worker, generation = ui.client?.generation, snapshot = ui.snapshot;
  await renderInspector();
  if (focusHeading && ui.inspectorTab === tab && ui.client === client &&
      ui.client?.worker === worker && ui.client?.generation === generation &&
      ui.snapshot === snapshot && ui.layoutMode === "explorer")
    $("#inspectorHeading")?.focus({ preventScroll: true });
}

function pageTableDisposition(w, level) {
  if (!level) return w.levels?.length ? "not visited (walk stopped earlier)" : "not visited";
  if (level.nextTable) return `pointer to next table ${level.nextTable}`;
  if (level.leaf) {
    if (w.superpageAlignmentFault || /misaligned superpage/i.test(level.error || "")) return "leaf encoding reached · superpage alignment fault";
    if (w.permissionFault || /permission|U-mode|S-mode/i.test(level.error || "")) return `leaf reached · permission fault (${level.error})`;
    if (level.error) return `leaf reached · fault (${level.error})`;
    if (w.status === "ok") return "leaf · access permitted by read-only interpretation";
    return "leaf reached · access not established";
  }
  return level.error || "invalid/stopped PTE";
}

function renderPageTablesView(w, wrap) {
  let recompute = null;
  let evidence = null;
  const va = toBN(w.va);
  const vpn = [2, 1, 0].map((level) => Number((va >> BigInt(30 - 9 * (2 - level))) & 0x1ffn));
  const offset = va & 0xfffn;
  const byLevel = new Map((w.levels || []).map((entry) => [entry.level, entry]));
  const summary = h("section", { class: `sv39-final ${w.status === "ok" ? "ok" : "fault"}`, "aria-label": "Translation result" });
  summary.append(
    h("strong", { text: w.status === "ok" && w.pa ? `${w.va} → ${w.pa}` : `No PA · ${w.note || w.causeName || "translation unavailable"}` }),
    h("span", { text: `Root ${w.rootPa || "unavailable"} · ${w.mode || "mode unknown"} · ${w.access || "access unknown"} · effective ${w.priv || "privilege unknown"}` }),
  );
  wrap.append(summary);
  wrap.append(h("p", { class: "note label-readonly", text: "Read-only software interpretation of this selected root and VA. It does not establish that hardware used this mapping or that an access occurred." }));
  const observedFault = ui.walk?.faultContext;
  if (observedFault) wrap.append(h("p", { class: "callout warn label-observed", text: `Captured U-mode page-fault event ${observedFault.eventSeq} (scause ${observedFault.cause}, stval ${observedFault.stval}) at stop ${observedFault.stopPosition}. The diagram interprets a saved-root read-only walk; it does not replay the event or prove which PTE hardware used.` }));
  else if (w.status === "fault") wrap.append(h("p", { class: "callout warn label-interpretation", text: "Hypothetical read-only interpretation only: no captured hardware fault is implied by this result." }));

  const diagram = h("section", { class: "pt-diagram", "aria-label": "Page-table walk diagram" });
  diagram.append(h("h4", { text: "Virtual-address field → selected level → terminal result" }),
    h("p", { class: "note", text: "Reference: official MIT xv6 RISC-V online book, Fig. 3.2, “RISC-V address translation details”." },
      h("a", { href: "https://mit-pdos.github.io/xv6-riscv-book/mem.html#fig:riscv_pagetable", target: "_blank", rel: "noopener noreferrer", text: "Open the official figure" })));
  if (w.mode === "Sv39") {
    const explanation = h("div", { class: "pt-selection-note", "aria-live": "polite" },
      h("p", { text: "Choose a VPN field to inspect its level. This local selection does not inspect or change the guest." }));
    let fieldButtons = [];
    const updateSelection = (levelNo, button) => {
      fieldButtons.forEach((el) => el.setAttribute("aria-pressed", String(el === button)));
      diagram.querySelectorAll(".pt-table").forEach((el) => el.classList.toggle("picked", Number(el.dataset.level) === levelNo));
      const level = byLevel.get(levelNo);
      if (!level) {
        explanation.replaceChildren(h("strong", { text: `VPN[${levelNo}] · index ${vpn[2 - levelNo]}` }),
          h("p", { text: `L${levelNo} was not visited. No PTE address, entry, flags, or availability is inferred.` }));
        return;
      }
      levelTriggers.set(levelNo, button);
      explanation.replaceChildren();
      explanation.append(h("strong", { text: `VPN[${levelNo}] · index ${vpn[2 - levelNo]}` }));
      const prev = byLevel.get(levelNo + 1);
      const tableBase = levelNo === 2 ? (w.rootPa ? toBN(w.rootPa) : null) : (prev?.nextTable ? toBN(prev.nextTable) : null);
      const byteOffset = BigInt(vpn[2 - levelNo]) * 8n;
      const calculated = tableBase === null ? null : tableBase + byteOffset;
      const observed = level.pteAddr ? toBN(level.pteAddr) : null;
      if (tableBase === null || observed === null) {
        explanation.append(h("p", { text: `PTE address calculation unavailable: ${tableBase === null ? "the selected table base is not evidenced" : "the PTE address recorded by this software walk is unavailable"}${observed === null ? "" : `; recorded PTE address ${hx(observed)}`}.` }));
      } else {
        explanation.append(h("p", { class: "mono", text: `Table physical base ${hx(tableBase)} + (${vpn[2 - levelNo]} × 8 bytes = ${hx(byteOffset)}) = ${hx(calculated)}${calculated === observed ? " · matches PTE address recorded by this software walk" : ` · MISMATCH: walk recorded ${hx(observed)}`}` }));
      }
      explanation.append(h("p", { class: "mono", text: `Entry recorded by software walk: ${level.pte || "raw PTE unavailable"} · PPN ${level.ppn || "unavailable"}` }));
      const f = level.flags || {};
      const names = { V: "valid", R: "read", W: "write", X: "execute", U: "user", G: "global", A: "accessed", D: "dirty" };
      explanation.append(h("p", { text: `Decoded flags: ${Object.entries(names).map(([bit, name]) => `${name} ${typeof f[bit] === "boolean" ? (f[bit] ? "set" : "clear") : "unavailable"}`).join(" · ")}` }));
      if (level.leaf) {
        const offsetBits = 12 + 9 * levelNo;
        const offsetMask = (1n << BigInt(offsetBits)) - 1n;
        const leafBase = level.ppn ? (toBN(level.ppn) << 12n) & ~offsetMask : null;
        const actualOffset = va & offsetMask;
        const computedPa = leafBase === null ? null : leafBase + actualOffset;
        const walkSucceeded = w.status === "ok" && !level.error && !!w.pa;
        const addressResult = !walkSucceeded
          ? `No translation: software walk status ${w.status || "unavailable"}${level.error || w.note ? ` (${level.error || w.note})` : ""}.`
          : computedPa === null
            ? "Resulting PA unavailable: leaf PPN is unavailable."
            : computedPa === toBN(w.pa)
              ? `Result: ${hx(leafBase)} + ${offsetBits}-bit offset ${hx(actualOffset)} (VA bits ${offsetBits - 1}:0) = ${hx(computedPa)}; agrees with software-walk PA ${w.pa}.`
              : `Result mismatch: computed ${hx(computedPa)} does not agree with software-walk PA ${w.pa}.`;
        explanation.append(h("p", { class: "mono", text: `Leaf PA parts: ${walkSucceeded ? `PPN-derived base ${leafBase === null ? "unavailable" : hx(leafBase)}` : "no translated PA established"}; ${addressResult}` }));
      } else if (level.nextTable) explanation.append(h("p", { class: "mono", text: `Non-leaf next table base: ${level.nextTable}.` }));
      const terminal = (w.levels || []).find((entry) => entry.leaf || entry.error)?.level ?? (w.levels || []).at(-1)?.level ?? null;
      explanation.append(h("p", { text: levelNo === terminal ? "Role: true terminal/fault level." : "Role: selected level; not the walk terminal/fault level." }));
      zoom = { kind: "level", level: levelNo };
      paintZoom(button);
    };
    const fields = h("div", { class: "sv39-bitfield", role: "group", "aria-label": "Sv39 virtual address fields" },
      ...[
        ["VPN[2]", "38:30", vpn[0], "vpn2"],
        ["VPN[1]", "29:21", vpn[1], "vpn1"],
        ["VPN[0]", "20:12", vpn[2], "vpn0"],
        ["Offset", "11:0", `0x${offset.toString(16)}`, "offset"],
      ].map(([name, range, value, cls]) => h(cls.startsWith("vpn") ? "button" : "div", { class: `sv39-bit ${cls}`, type: cls.startsWith("vpn") ? "button" : undefined, disabled: cls.startsWith("vpn") && !byLevel.has(Number(cls.slice(-1))), "aria-label": cls.startsWith("vpn") && !byLevel.has(Number(cls.slice(-1))) ? `${name} index ${value} not visited; drill-down unavailable` : undefined, "aria-pressed": cls.startsWith("vpn") ? "false" : undefined, "data-vpn-level": cls.startsWith("vpn") ? cls.slice(-1) : undefined, onclick: cls.startsWith("vpn") ? (event) => updateSelection(Number(cls.slice(-1)), event.currentTarget) : undefined },
        h("strong", { text: name }), h("span", { text: `bits ${range}` }), h("code", { text: typeof value === "number" ? `index ${value}` : value }))));
    fieldButtons = [...fields.querySelectorAll("button")];
    diagram.append(fields);
    const terminalLevel = (w.levels || []).find((entry) => entry.leaf || entry.error)?.level ?? (w.levels || []).at(-1)?.level ?? null;
    const path = h("div", { class: "pt-tree", "aria-label": "Directed Sv39 table walk" });
    let zoom = { kind: "overview" };
    const zoomBar = h("nav", { class: "pt-zoom", "aria-label": "Page-table diagram zoom" });
    const levelNodes = new Map();
    const entryViews = new Map();
    const levelTriggers = new Map();
    const entryTriggers = new Map();
    let overviewResult = null;
    let overviewNote = null;
    const paintZoom = (focusTarget = null) => {
      zoomBar.replaceChildren();
      const crumb = (label, kind, level) => h("button", { class: "btn small", text: label, "aria-current": zoom.kind === kind && (level === undefined || level === zoom.level) ? "step" : undefined, onclick: () => {
        const priorLevel = zoom.level;
        const focus = kind === "overview" ? levelTriggers.get(priorLevel) : kind === "level" ? entryTriggers.get(level) : null;
        zoom = { kind, level };
        paintZoom(focus);
      } });
      zoomBar.append(crumb("Whole walk", "overview"));
      if (zoom.kind !== "overview") {
        zoomBar.append(h("span", { "aria-hidden": "true", text: "›" }), crumb(`L${zoom.level}`, "level", zoom.level));
        if (zoom.kind === "entry") zoomBar.append(h("span", { "aria-hidden": "true", text: "›" }), h("span", { class: "pt-zoom-current", "aria-current": "step", text: "Selected PTE" }));
      }
      for (const [n, node] of levelNodes) node.hidden = zoom.kind !== "overview" && zoom.level !== n;
      for (const row of diagram.querySelectorAll(".pt-row.schematic,.pt-gap")) row.hidden = zoom.kind !== "level";
      for (const marker of diagram.querySelectorAll(".pt-overview-ellipsis")) marker.hidden = zoom.kind !== "overview";
      for (const edge of diagram.querySelectorAll(".pt-edge")) {
        const n = Number(edge.dataset.edgeLevel);
        edge.hidden = zoom.kind !== "overview" && n !== zoom.level && n !== zoom.level + 1;
      }
      for (const edge of diagram.querySelectorAll(".pt-index-edge")) edge.hidden = zoom.kind !== "overview" && Number(edge.dataset.indexLevel) !== zoom.level;
      for (const [n, node] of entryViews) node.hidden = zoom.kind !== "entry" || zoom.level !== n;
      if (overviewResult) overviewResult.hidden = zoom.kind !== "overview";
      explanation.hidden = zoom.kind !== "level";
      fields.hidden = zoom.kind === "entry";
      summary.hidden = zoom.kind === "entry";
      recompute?.toggleAttribute("hidden", zoom.kind === "entry");
      evidence?.toggleAttribute("hidden", zoom.kind === "entry");
      if (overviewNote) overviewNote.hidden = zoom.kind === "entry";
      diagram.dataset.zoom = zoom.kind;
      diagram.setAttribute("aria-label", zoom.kind === "overview" ? "Whole directed Sv39 table walk" : zoom.kind === "entry" ? `Selected PTE at level ${zoom.level}` : `Zoomed to level ${zoom.level}`);
      focusTarget?.focus?.({ preventScroll: true });
    };
    diagram.append(zoomBar);
    path.append(h("div", { class: "pt-root", text: `satp root · ${w.source || "selected root"} · physical base ${w.rootPa || "unavailable"} · 4 KiB table / 512 entries` }));
    for (const levelNo of [2, 1, 0]) {
      const level = byLevel.get(levelNo);
      const selected = levelNo === terminalLevel;
      const base = levelNo === 2 ? w.rootPa : byLevel.get(levelNo + 1)?.nextTable;
      path.append(h("div", { class: "pt-index-edge", "data-index-level": String(levelNo), "aria-label": `VA VPN ${levelNo} selects row index ${vpn[2-levelNo]} in level ${levelNo} table` }, h("span", { text: `VA VPN[${levelNo}] = ${vpn[2-levelNo]} selects row [${vpn[2-levelNo]}]` }), h("b", { "aria-hidden": "true", text: "↓" })));
      const table = h("article", { class: `pt-table vpn${levelNo} ${level ? (level.error ? "fault" : "visited") : "unvisited"}${selected ? " terminal-entry" : ""}`, "data-level": String(levelNo), "data-vpn-index": String(vpn[2 - levelNo]), "aria-label": `Level ${levelNo} page table, selected index ${vpn[2 - levelNo]}` });
      levelNodes.set(levelNo, table);
      const zoomTarget = h(base ? "button" : "div", { class: "pt-zoom-target", type: base ? "button" : undefined, "aria-label": base ? `Zoom into level ${levelNo} table` : `Level ${levelNo} table unavailable because the preceding walk stage was not visited`, "aria-disabled": base ? undefined : "true", onclick: base ? (event) => { levelTriggers.set(levelNo, event.currentTarget); zoom = { kind: "level", level: levelNo }; paintZoom(event.currentTarget); } : undefined },
        h("h5", { text: `L${levelNo} · VPN[${levelNo}] = ${vpn[2 - levelNo]}` }),
        h("span", { class: "mono", text: `table PA ${base || "unavailable"} · 512 × 8-byte PTEs${base ? " · zoom ↗" : " · not reached"}` }));
      table.append(h("header", {}, zoomTarget));
      const rows = h("div", { class: "pt-rows", role: "list", "aria-label": `Schematic rows around selected index ${vpn[2 - levelNo]}` });
      const index = vpn[2 - levelNo];
      const neighbors = [...new Set([Math.max(0,index-2),Math.max(0,index-1),index,Math.min(511,index+1),Math.min(511,index+2)])].sort((a,b)=>a-b);
      let last = null;
      for (const n of neighbors) {
        if (last !== null && n > last + 1) rows.append(h("div", { class: "pt-gap", text: `⋯ entries ${last + 1}–${n - 1} not shown ⋯` }));
        last = n;
        const chosen = n === index;
        const row = h(chosen && level ? "button" : "div", { class: `pt-row ${chosen ? (level?.error ? "chosen fault" : level ? "chosen" : "chosen unvisited") : "schematic"}`, type: chosen && level ? "button" : undefined, role: chosen && level ? undefined : "listitem", "aria-label": chosen ? `Selected index ${n}, ${level ? "observed by software walk; zoom to PTE" : "not visited"}` : `Index ${n}, schematic neighbor; not inspected`, "data-selected-index": chosen ? String(n) : undefined, onclick: chosen && level ? (event) => { entryTriggers.set(levelNo, event.currentTarget); levelTriggers.set(levelNo, table.querySelector(".pt-zoom-target")); zoom = { kind: "entry", level: levelNo }; paintZoom(entryViews.get(levelNo)); } : undefined });
        row.append(h("b", { text: `[${n}]` }), h("span", { text: chosen ? (level ? `PTE @ ${level.pteAddr}` : "selected entry not visited; no PTE evidence") : "neighbor · not inspected" }));
        if (chosen && level) row.append(h("span", { class: "pt-row-result", text: level.nextTable ? `PPN ${level.ppn} → next table ${level.nextTable}` : level.leaf ? `PPN ${level.ppn} → leaf${level.error ? ` · ${level.error}` : ""}` : pageTableDisposition(w, level) }));
        rows.append(row);
      }
      rows.append(h("div", { class: "pt-overview-ellipsis", role: "listitem", text: "⋯ other entries not inspected ⋯", "aria-label": "Other entries in this 512-entry table are not shown or inspected" }));
      table.append(rows);
      path.append(table);
      if (level) {
        const entryView = h("section", { class: "pt-entry-context", tabindex: "-1", hidden: true, "aria-label": `Selected level ${levelNo} PTE details` },
          h("h5", { text: `Selected PTE · L${levelNo} · address ${level.pteAddr}` }),
          h("p", { class: "mono", text: `Raw ${level.pte} · PPN ${level.ppn} · ${pageTableDisposition(w, level)}` }),
          h("p", { text: `Flags: ${Object.entries(level.flags || {}).map(([name,value])=>`${name} ${value === true ? "set" : value === false ? "clear" : "unavailable"}`).join(" · ") || "unavailable"}` }));
        const rawEntry = level.pte ? toBN(level.pte) : null;
        const fields = [["Reserved","63:54","reserved",rawEntry === null ? null : `0x${((rawEntry >> 54n) & 0x3ffn).toString(16)}`],
          ["PPN","53:10","physical page number",level.ppn || null],
          ["RSW","9:8","reserved for supervisor software",rawEntry === null ? null : `0x${((rawEntry >> 8n) & 3n).toString(16)}`],
          ...[["D",7,"dirty"],["A",6,"accessed"],["G",5,"global"],["U",4,"user"],["X",3,"execute"],["W",2,"write"],["R",1,"read"],["V",0,"valid"]].map(([name,bit,meaning]) => [name,String(bit),meaning,rawEntry === null ? null : String(Number((rawEntry >> BigInt(bit)) & 1n))])];
        const bitgrid = h("div", { class: "pt-pte-bits" });
        for (const [name,range,meaning,value] of fields) bitgrid.append(h("div", { class: `pt-pte-bit ${name === "Reserved" || name === "RSW" ? "reserved" : ""}` }, h("b", { text: range }), h("strong", { text: name }), h("code", { text: value === null ? "not available" : value }), h("small", { text: meaning })));
        entryView.append(bitgrid, h("p", { class: "note", text: "Reserved fields are not decoded as supported extensions; RSW is reserved for supervisor software." }));
        entryViews.set(levelNo, entryView);
        path.append(entryView);
      }
      if (level?.nextTable) path.append(h("div", { class: "pt-edge", "data-edge-level": String(levelNo), "aria-label": `Directed edge from level ${levelNo} selected PTE PPN to next table base` }, h("span", { text: `PPN ${level.ppn} × 4096 → next base ${level.nextTable}` }), h("b", { "aria-hidden": "true", text: "↓" })));
      else if (level?.leaf) path.append(h("div", { class: `pt-edge ${level.error ? "stopped" : "leaf-edge"}`, "data-edge-level": String(levelNo), "aria-label": level.error ? "Walk terminates at leaf with fault; no physical address" : "Leaf PPN and page offset form physical address" }, h("span", { text: level.error ? `leaf reached · ${level.error} · no translated PA` : "leaf reached · PPN-derived base joins VA page offset" }), h("b", { "aria-hidden": "true", text: level.error ? "⊣" : "↓" })));
    }
    diagram.append(path, explanation);
    const leaf = (w.levels || []).find((entry) => entry.leaf);
    if (leaf) {
      const raw = leaf.pte ? toBN(leaf.pte) : null;
      const bits = [
        ["Reserved", "63:54", "reserved / not interpreted", raw === null ? null : Number((raw >> 54n) & 0x3ffn).toString(16)],
        ["PPN", "53:10", "physical page number", leaf.ppn || null],
        ["RSW", "9:8", "reserved for supervisor software", raw === null ? null : Number((raw >> 8n) & 3n).toString(16)],
        ...[["D",7],["A",6],["G",5],["U",4],["X",3],["W",2],["R",1],["V",0]].map(([name,bit]) => [name,`${bit}`,name === "D" ? "dirty" : name === "A" ? "accessed" : name === "G" ? "global" : name === "U" ? "user" : name === "X" ? "execute" : name === "W" ? "write" : name === "R" ? "read" : "valid",raw === null ? null : String(Number((raw >> BigInt(bit)) & 1n))]),
      ];
      const layout = h("section", { class: `pt-pte-layout ${leaf.error ? "fault" : ""}`, "aria-label": "Selected leaf PTE bit layout" });
      layout.append(h("h5", { text: `Selected leaf PTE · ${leaf.pte}` }));
      const bitgrid = h("div", { class: "pt-pte-bits" });
      for (const [name,range,meaning,value] of bits) bitgrid.append(h("div", { class: `pt-pte-bit ${name === "Reserved" || name === "RSW" ? "reserved" : ""}` }, h("b", { text: range }), h("strong", { text: name }), h("code", { text: value === null ? "not available" : value }), h("small", { text: meaning })));
      layout.append(bitgrid, h("p", { class: "note", text: "Reserved bits are shown as reserved, not decoded as supported features. RSW is reserved for supervisor software; extension-specific meaning is not inferred." }));
      entryViews.set(leaf.level, layout);
      layout.setAttribute("tabindex", "-1");
      layout.append(h("button", { class: "btn small", text: "Zoom out to level", onclick: () => { zoom = { kind: "level", level: leaf.level }; paintZoom(entryTriggers.get(leaf.level)); } }));
      path.append(layout);
    }
    if (w.status === "ok" && w.pa) {
      const offsetBits = leaf ? 12 + 9 * leaf.level : 12;
      const mask = (1n << BigInt(offsetBits)) - 1n;
      const base = leaf ? (toBN(leaf.ppn) << 12n) & ~mask : null;
      const pageOffset = va & mask;
      const paNode = h("section", { class: "pt-pa-converge", "aria-label": "Physical address construction" },
        h("div", { class: "pt-pa-input" }, h("strong", { text: `Leaf base ${base === null ? "unavailable" : hx(base)}` }), h("span", { text: `from PPN ${leaf?.ppn || "unavailable"}` })),
        h("b", { class: "pt-plus", "aria-hidden": "true", text: "+" }),
        h("div", { class: "pt-pa-input" }, h("strong", { text: hx(pageOffset) }), h("span", { text: `VA page-offset bits ${offsetBits - 1}:0${offsetBits > 12 ? ` (includes lower VPN bits for L${leaf.level} superpage)` : ""}` })),
        h("b", { class: "pt-equals", "aria-hidden": "true", text: "=" }),
        h("div", { class: "pt-pa-output", text: `PA ${w.pa}` }));
      entryViews.get(leaf?.level)?.append(paNode);
      if (!leaf) diagram.append(paNode);
    } else {
      const noPa = h("div", { class: "pt-no-pa", role: "note", text: `No physical address: ${w.note || (terminalLevel === null ? "walk did not inspect a PTE" : "walk stopped or faulted before a permitted translation")}. No leaf/PA is inferred.` });
      entryViews.get(leaf?.level)?.append(noPa);
      if (!leaf) diagram.append(noPa);
    }
    diagram.append(path);
    if (w.status === "ok" && w.pa && leaf) {
      const offsetBits = 12 + 9 * leaf.level;
      const mask = (1n << BigInt(offsetBits)) - 1n;
      const base = (toBN(leaf.ppn) << 12n) & ~mask;
      overviewResult = h("div", { class: "pt-overview-result", "aria-label": "Walk result" },
        h("strong", { text: `Leaf PPN base ${hx(base)} + VA offset ${hx(va & mask)} = PA ${w.pa}` }),
        h("span", { text: `offset bits ${offsetBits - 1}:0${offsetBits > 12 ? ` include lower VPN bits for the L${leaf.level} superpage` : ""} · read-only ${w.access} interpretation permitted` }));
    } else {
      const stop = (w.levels || []).find((entry) => entry.error || entry.leaf);
      overviewResult = h("div", { class: "pt-overview-result fault", role: "note", "aria-label": "Walk result" },
        h("strong", { text: `No PA · walk stops at ${stop ? `L${stop.level}` : "root / unavailable entry"}` }),
        h("span", { text: `${stop?.error || w.note || "no leaf translation established"} · no physical address is inferred` }));
    }
    diagram.append(overviewResult);
    overviewNote = h("p", { class: "note pt-overview-note", text: "VPN[2], VPN[1], and VPN[0] select L2, L1, and L0. At a superpage leaf, lower VPN bits join the page offset; unvisited tables are not invalid PTE observations." });
    diagram.append(overviewNote);
    paintZoom();
  } else {
    diagram.append(h("p", { class: "note", text: "No Sv39 VPN levels are traversed in this mode; the result below is the mode-specific interpretation." }));
    const identity = w.mode === "Bare" && w.status === "ok" && w.pa
      ? `Bare identity interpretation: VA ${w.va} → PA ${w.pa}.`
      : `${w.mode || "Unknown mode"}: ${w.note || "no translation interpretation available."}`;
    diagram.append(h("p", { class: `callout ${w.status === "ok" ? "ok" : "warn"}`, text: identity }));
  }
  wrap.append(diagram);
  if (w.status === "ok" && w.pa) {
    const leaf = w.levels?.find((entry) => entry.leaf);
    if (leaf) {
      const leafMask = (1n << BigInt(12 + 9 * leaf.level)) - 1n;
      const computed = hx(((toBN(leaf.ppn) << 12n) & ~leafMask) | (va & leafMask));
      recompute = h("div", { class: "sv39-final pt-global-recompute", "aria-label": "PTE-derived address check" },
        h("strong", { text: `PTE-derived PA ${computed}` }),
        h("span", { text: `Worker interpretation PA ${w.pa}` }),
        computed === w.pa ? h("span", { class: "badge ok", text: "PTE recomputation agrees" }) : h("strong", { class: "callout error", text: "PTE-derived PA mismatch" }));
      wrap.append(recompute);
    }
  }
  evidence = h("details", { class: "sv39-raw-details" }, h("summary", { text: `Raw PTE / flags evidence (${(w.levels || []).length} visited entries)` }));
  const flags = (level) => "VRWXUGAD".split("").map((name) => h("span", { class: `sv39-flag ${level.flags?.[name] ? "set" : "clear"}`, text: `${name} ${level.flags?.[name] ? 1 : 0}` }));
  for (const level of (w.levels || [])) {
    evidence.append(h("article", { class: `sv39-pte-card ${level.error ? "invalid" : ""}` },
      h("strong", { text: `L${level.level} · PTE @ ${level.pteAddr} · ${pageTableDisposition(w, level)}` }),
      h("code", { class: "sv39-raw", text: level.pte || "unavailable" }),
      h("div", { class: "sv39-flags" }, ...flags(level)),
      h("span", { class: "mono", text: `PPN ${level.ppn} · raw flags ${level.rawFlags || "unavailable"}` })));
  }
  wrap.append(evidence);
  wrap.append(h("button", { class: "btn small", text: "Return to Memory & Sv39", onclick: () => switchInspector("memory") }));
}

if (new URLSearchParams(location.search).has("labUiTest")) {
  globalThis.__XV6_LAB_UI_TEST__ = {
    renderByteJourney: (journey) => renderByteJourney(journey).outerHTML,
    renderTrapFilmstrip: (events, cpu) => {
      const container = h("div");
      renderTrapFilmstrip(events, cpu, container);
      return container.outerHTML;
    },
    eventBrief,
    renderPageTables: (walk) => {
      const container = h("div");
      renderPageTablesView(walk, container);
      return container.outerHTML;
    },
    renderPageTablesNode: (walk) => {
      const container = h("div");
      renderPageTablesView(walk, container);
      return container;
    },
  };
}

async function renderInspector() {
  ui.memoryRenderSeq++;
  const body = $("#inspectorBody");
  if (!ui.snapshot) return;
  const tab = ui.inspectorTab;
  updateInspectorHelp(tab);
  try {
    if (tab === "overview") renderOverview(body);
    else if (tab === "memory" || tab === "page-tables") await renderMemory(body);
    else if (tab === "processes") renderProcesses(body);
    else if (tab === "traps") await renderTraps(body);
    else if (tab === "files") await renderFilesDevices(body);
    else if (tab === "timeline") await renderTimeline(body);
    else if (tab === "guided") renderGuided(body);
    else if (tab === "recipe") renderRecipe(body);
  } catch (e) {
    body.replaceChildren(h("div", { class: "callout error", text: `Inspector unavailable: ${e.message}` }));
  }
}

let inspectorHelpKey = null;
function updateInspectorHelp(tab) {
  if (inspectorHelpKey === tab) return;
  inspectorHelpKey = tab;
  const slot = $("#inspectorHelpSlot");
  if (!slot) return;
  slot.replaceChildren(inspectorHelp(tab));
}

// Explanations are local UI only: native <details> works with keyboard and touch,
// and deliberately makes no debugger/worker request.
function inspectorHelp(tab) {
  const explanations = {
    overview: ["Overview controls", "Run/Pause and stepping change execution; navigation does not. Step attempts one instruction or interrupt entry; Next line runs until a mapped line/event or budget stop. Breakpoints stop before a match; watches stop after a matching write. Trap filters match selected cause and origin privilege. Reset discards this run and disk overlay and returns to _entry. Checkpoints are retained restore points, not guaranteed exact samples of every event."],
    memory: ["Memory & Sv39", "Root selects the translation table; access is the hypothetical read, write, or execute. Effective privilege is the mode assumed for this read-only permission walk, not necessarily the CPU's current mode. The walk is an interpretation, not proof hardware used that translation. A/D are accessed/dirty; inspection does not set them."],
    "page-tables": ["Page-table walk", "Root supplies the first table. Access and effective privilege are inputs to a hypothetical read-only permission check, not historical hardware evidence. PTE flags: V valid, R/W/X read/write/execute, U user, G global, A accessed, D dirty. Invalid encodings and permissions can prevent a leaf."],
    processes: ["Processes", "State and CPU ownership are recorded observations. A channel is a sleep/wakeup key address, not a decoded wake cause. Samples are saved UI observations; clearing them clears samples. Restore is a separate history operation to a retained checkpoint; it does not mean ‘restore this sample’."],
    traps: ["Traps & calls", "Current CPU privilege is the mode at this stop. ‘From privilege’ is the origin mode recorded for a trap/filter match and may differ after trap entry. Before/after are event boundaries, not inferred intermediate states; filters use origin mode."],
    files: ["Files & devices", "Buffer-cache bytes are in-memory cached data; logged data belongs to a pending filesystem transaction. ‘Durable’ means the engine reports completed disk writes, not a universal guarantee beyond this modeled device/run. Disk requests, completions, UART, and log are distinct evidence. Reboot starts anew using the selected disk state."],
    timeline: ["Timeline controls", "Position identifies a history boundary. Seek restores a retained boundary; branch changes the future and may discard it after confirmation. Event rows describe recorded transitions and before/after boundaries; not every range is retained, and no slider movement simulates missing history."],
    guided: ["Guided investigations", "Opening a step is navigation only. An explicit Run/Step/Walk action does work; evidence status comes from recorded predicates, not simply opening a panel. Returning to a prior verified stop is a history action."],
    recipe: ["Share recipe", "Preview displays included recipe text and does not execute it. Export shares the recipe; playback is explicit and imported recipes never execute automatically. Reset is a separate destructive guest/disk action, not recipe preview."],
  };
  const [title, text] = explanations[tab] || ["Understand this view", "This view presents recorded guest state and read-only interpretations unless a control explicitly says it runs, seeks, resets, or changes the guest."];
  const details = h("details", { class: "view-help" });
  details.append(h("summary", { text: `Understand this view: ${title}` }), h("p", { class: "note", text }));
  return details;
}

function renderOverview(body) {
  const snap = ui.snapshot;
  const cpu = snap.cpu;
  const procs = snap.processes;
  const cur = cpu.currentProcess;
  const wrap = h("div", {});
  wrap.append(
    h("h3", { text: "A practical first route" }),
    h("p", { class: "note", text: "Chapter 4’s live walkthrough follows a real system call through the saved user trapframe; it ends there, not at syscall return. Investigation B (Guided) continues the hello-byte journey. Open Memory to walk a virtual address, or Processes to compare retained scheduler samples. These links only change panes." }),
    h("div", { class: "field", "aria-label": "Suggested starting points" },
      h("button", { class: "btn small", text: "Open Course Companion Chapter 4", onclick: () => {
        setLayoutMode("course", { focus: false });
        selectCourseChapter(4, { focus: true });
      } }),
      h("button", { class: "btn small", text: "Open Memory & Sv39", onclick: async () => {
        setLayoutMode("explorer", { focus: false });
        const client = ui.client, worker = ui.client?.worker, generation = ui.client?.generation;
        await switchInspector("memory");
        if (ui.layoutMode === "explorer" && ui.inspectorTab === "memory" &&
            document.querySelector("main")?.dataset.mobilePane === "inspector" &&
            ui.client === client && ui.client?.worker === worker && ui.client?.generation === generation)
          $("#inspectorHeading")?.focus({ preventScroll: true });
      } }),
      h("button", { class: "btn small", text: "Open Processes", onclick: async () => {
        setLayoutMode("explorer", { focus: false });
        const client = ui.client, worker = ui.client?.worker, generation = ui.client?.generation;
        await switchInspector("processes");
        if (ui.layoutMode === "explorer" && ui.inspectorTab === "processes" &&
            document.querySelector("main")?.dataset.mobilePane === "inspector" &&
            ui.client === client && ui.client?.worker === worker && ui.client?.generation === generation)
          $("#inspectorHeading")?.focus({ preventScroll: true });
      } })),
    h("div", { class: "callout label-observed" },
      h("strong", { text: "Observed stop: " }),
      `${stopReasonLabel(cpu.stop?.reason)} at ${cpu.pc} (${cpu.privilege}) · build ${ui.manifest.buildId.slice(0, 16)}`),
    h("div", { class: "grid2" },
      h("div", {},
        h("h3", { text: "Current source / instruction" }),
        cpu.instruction?.line
          ? h("p", {}, h("button", { class: "link", text: `${cpu.instruction.line.file}:${cpu.instruction.line.line}`, "data-source-file": cpu.instruction.line.file, "data-source-line": String(cpu.instruction.line.line), onclick: () => openSource(cpu.instruction.line.file, cpu.instruction.line.line) }))
          : h("p", { class: "note", text: "Instruction is unmapped; raw PC and bytes are shown in the CPU pane." }),
        h("pre", { class: "mono small", text: cpu.instruction?.disasm?.asm || "unavailable" }),
        h("p", { class: "note label-observed", text: "Live machine state; observations are separated from interpretations below." })),
      h("div", {},
        h("h3", { text: "Process / scheduler context" }),
        cur ? kvBlock({ slot: cur.index, pid: cur.pid, name: cur.name || "(unnamed)", state: cur.state, hart: "0", allocationGeneration: cur.allocationGeneration, pagetable: cur.pagetable, trapframe: cur.trapframePointer, chan: cur.chan || "none" })
          : h("p", { class: "note", text: "No current user process (M/S entry or idle)." }),
        h("p", { class: "note label-interpretation", text: "Wait channel address is shown as an address only; a wakeup cause is never inferred from two snapshots." }))),
    h("div", { class: "callout" },
      h("strong", { text: "Read-only inspector promise: " }),
      "inspecting registers, RAM, structures, or devices never consumes UART data, claims interrupts, or changes page-table A/D bits."),
  );
  const recent = snap.events?.events?.slice(-8).reverse() || [];
  if (recent.length) {
    wrap.append(h("h3", { text: "Recent recorded evidence" }));
    wrap.append(table(["seq", "kind", "before", "after", "detail"], recent.map((e) => [e.seq, e.kind, e.before, e.after, eventBrief(e)]), { caption: `retained events: ${snap.events.retainedRange.firstSeq || "—"} .. ${snap.events.retainedRange.lastSeq || "—"}` }));
  }
  wrap.append(debugControls());
  body.replaceChildren(wrap);
}

function debugControls() {
  const cfg = ui.snapshot?.checkpoints || {};
  const box = h("div", { class: "callout" });
  box.append(h("h3", { text: "Debugger controls (read-only guest inspection; stop conditions are explicit)" }));
  const bpFile = h("input", { type: "text", placeholder: "file, e.g. kernel/trap.c", value: ui.bpFile || "kernel/trap.c", style: "min-width:160px" });
  const bpLine = h("input", { type: "number", placeholder: "line", value: ui.bpLine || "65", style: "width:90px" });
  const bpAddr = h("input", { type: "text", placeholder: "or address 0x…", value: ui.bpAddr || "", style: "min-width:150px" });
  const bpBtn = h("button", { class: "btn small", text: "Set breakpoint", onclick: async () => {
    ui.bpFile = bpFile.value; ui.bpLine = bpLine.value; ui.bpAddr = bpAddr.value;
    try {
      const args = bpAddr.value.trim() ? { action: "set", addr: bpAddr.value.trim() } : { action: "set", file: bpFile.value.trim(), line: Number(bpLine.value), confirmAmbiguous: true };
      const res = await ui.client.call("breakpoint", args);
      toast(`Breakpoints: ${res.breakpoints.map((b) => b.addr).join(", ") || "none"}`);
      await refreshSnapshot();
    } catch (e) { toast(`Breakpoint error: ${e.message}`, 5000); }
  }});
  const clearBp = h("button", { class: "btn small", text: "Clear breakpoints", onclick: async () => { await ui.client.call("breakpoint", { action: "clear-all" }); await refreshSnapshot(); } });
  box.append(h("div", { class: "field" }, h("label", { text: "Source breakpoint:" }), bpFile, h("label", { text: "line" }), bpLine, bpAddr, bpBtn, clearBp));

  const wKind = h("select", {}, h("option", { value: "physical", text: "physical" }), h("option", { value: "virtual", text: "virtual" }));
  const wAddr = h("input", { type: "text", placeholder: "watch address 0x…", value: ui.wAddr || "0x80000000", style: "min-width:150px" });
  const wLen = h("input", { type: "number", value: ui.wLen || "1", min: "1", max: "8", style: "width:70px" });
  const wBtn = h("button", { class: "btn small", text: "Add watch", onclick: async () => {
    ui.wAddr = wAddr.value; ui.wLen = wLen.value;
    try { await ui.client.call("watch", { action: "set", kind: wKind.value, addr: wAddr.value.trim(), len: Number(wLen.value) }); toast("Watch added"); }
    catch (e) { toast(e.message, 5000); }
  }});
  const wClear = h("button", { class: "btn small", text: "Clear watches", onclick: async () => { await ui.client.call("watch", { action: "clear-all" }); toast("Watches cleared"); } });
  box.append(h("div", { class: "field" }, h("label", { text: "Watch:" }), wKind, wAddr, h("label", { text: "bytes" }), wLen, wBtn, wClear));

  const tfCause = h("input", { type: "text", placeholder: "8 or any", value: ui.tfCause || "8", style: "width:100px" });
  const tfPriv = h("select", { "aria-label": "Trap origin privilege filter" }, h("option", { value: "1", text: "U · User" }), h("option", { value: "2", text: "S · Supervisor" }), h("option", { value: "4", text: "M · Machine" }), h("option", { value: "15", text: "Any U/S/M" }));
  const tfBtn = h("button", { class: "btn small", text: "Set trap filter", onclick: async () => {
    ui.tfCause = tfCause.value;
    try { const res = await ui.client.call("trapFilter", { cause: tfCause.value.trim() === "any" ? "any" : tfCause.value.trim(), privMask: Number(tfPriv.value) }); toast(`Trap filter: ${res.trapFilter ? res.trapFilter.cause : "cleared"}`); }
    catch (e) { toast(e.message, 5000); }
  }});
  const tfClear = h("button", { class: "btn small", text: "Clear filter", onclick: async () => { await ui.client.call("trapFilter", { clear: true }); toast("Trap filter cleared"); } });
  box.append(h("div", { class: "field" }, h("label", { text: "Trap filter cause:" }), tfCause, h("label", { text: "From (origin) privilege:" }), tfPriv, tfBtn, tfClear));
  box.append(h("p", { class: "note", text: `Checkpoints retained: ${cfg.retained?.length || 0}/${cfg.maxCheckpoints || "?"} · interval ${cfg.interval || "—"} · browsing history is read-only until explicit branch confirmation.` }));
  return box;
}

async function renderMemory(body) {
  const renderSeq = ++ui.memoryRenderSeq;
  const renderClient = ui.client, renderWorker = ui.client?.worker;
  const renderGeneration = ui.client?.generation, renderSnapshot = ui.snapshot;
  const renderPosition = ui.snapshot?.position?.cycles;
  const stillOwned = () => renderSeq === ui.memoryRenderSeq && ui.client === renderClient &&
    ui.client?.worker === renderWorker && ui.client?.generation === renderGeneration &&
    ui.snapshot === renderSnapshot && ui.snapshot?.position?.cycles === renderPosition &&
    (ui.inspectorTab === "memory" || ui.inspectorTab === "page-tables") && ui.layoutMode === "explorer";
  const wrap = h("div", {});
  const pageTables = ui.inspectorTab === "page-tables";
  wrap.append(h("h3", { id: "inspectorHeading", tabindex: "-1", text: pageTables ? "Page tables · read-only translation walk" : "Physical memory & Sv39 translation" }));
  if (pageTables) wrap.append(h("p", { class: "callout label-readonly", text: "Dedicated page-table view. This is a software interpretation of the selected root and VA, not proof of a hardware translation; viewing it does not run or reset the guest." }));
  wrap.append(h("p", { class: "note", text: pageTables
    ? "Select root, VA, access, and effective privilege; Walk updates this view without advancing the guest."
    : "Choose a page-table root, virtual address, access, and effective privilege, then Walk. A process’s saved root is not necessarily the currently active satp root. Use Current PC or SP as a starting address; a walk is inspection, not execution." }));
  if (!pageTables) {
    const walkNote = h("p", { class: "note label-readonly" });
    walkNote.append(glossaryFragment("The Sv39 walk below is a read-only software walk; it is not an observed hardware translation and never sets A/D bits. Observed page faults appear in the timeline with scause/stval evidence."));
    wrap.append(walkNote);
  }
  const rootSel = h("select", {},
    h("option", { value: "active", text: "active satp", selected: (ui.walk?.rootKind || "active") === "active" ? true : undefined }),
    h("option", { value: "kernel", text: "kernel_pagetable", selected: ui.walk?.rootKind === "kernel" ? true : undefined }),
    h("option", { value: "process", text: "current process saved root", selected: ui.walk?.rootKind === "process" ? true : undefined }),
    h("option", { value: "satp", text: "explicit satp/root", selected: ui.walk?.rootKind === "satp" ? true : undefined }));
  const procIdx = h("input", { type: "number", placeholder: "slot", value: ui.walk?.procIndex ?? "", style: "width:80px" });
  const satpIn = h("input", { type: "text", placeholder: "satp or root PA hex (Bare: satp:0x0)", value: ui.walk?.satpInput || "", style: "min-width:190px" });
  const vaIn = h("input", { type: "text", value: ui.walk?.va || ui.snapshot?.cpu?.pc || "0x0", style: "min-width:160px", "aria-label": "Virtual address" });
  const accessSel = h("select", {}, ...["read", "write", "exec"].map((x) => h("option", { value: x, text: x, selected: (ui.walk?.access || "read") === x ? true : undefined })));
  const privSel = h("select", { "aria-label": "Hypothetical effective privilege for read-only walk" }, ...[["U", "User"], ["S", "Supervisor"], ["M", "Machine"]].map(([mode, name]) => h("option", { value: mode, text: `${mode} · ${name}`, selected: (ui.walk?.priv || "U") === mode ? true : undefined })));
  const walkBtn = h("button", { class: "btn primary small", text: "Walk", onclick: async () => {
    const requestSeq = ++ui.memoryRequestSeq;
    const kind = rootSel.value;
    const st = { kind: "walk", rootKind: kind, procIndex: procIdx.value !== "" ? Number(procIdx.value) : undefined, satpInput: satpIn.value.trim(), va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value };
    try {
      let args;
      if (kind === "active") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "active" };
      else if (kind === "kernel") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "kernel" };
      else if (kind === "process") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "process", procIndex: procIdx.value !== "" ? Number(procIdx.value) : undefined };
      else {
        const raw = satpIn.value.trim();
        const explicitSatp = /^satp\s*:/i.test(raw);
        const value = explicitSatp ? raw.replace(/^satp\s*:/i, "").trim() : raw;
        const isSatp = explicitSatp || (toBN(value) >> 60n) === 8n;
        args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, root: isSatp ? { satp: value, label: "explicit satp" } : { pagetable: value, label: "explicit root PA" } };
      }
      const res = await ui.client.call("inspect", args);
      if (!stillOwned() || requestSeq !== ui.memoryRequestSeq) return;
      ui.walk = st;
      ui.walkResult = res;
      await renderMemory(body);
    } catch (e) { if (stillOwned() && requestSeq === ui.memoryRequestSeq) toast(`Walk failed: ${e.message}`, 5000); }
  }});
  const faultEvent = currentObservedUmodeFault(ui.snapshot);
  if (faultEvent && ui.snapshot?.cpu?.currentProcess?.index !== undefined) {
    const faultBtn = h("button", { class: "btn small", text: "Walk this observed U-mode fault", onclick: async () => {
      const requestSeq = ++ui.memoryRequestSeq;
      const snapshot = ui.snapshot;
      try {
        const { st, result } = await inspectObservedFault(snapshot, faultEvent);
        if (!stillOwned() || requestSeq !== ui.memoryRequestSeq) return;
        ui.walk = st;
        ui.walkResult = result;
        await renderMemory(body);
      } catch (e) { if (stillOwned() && requestSeq === ui.memoryRequestSeq) toast(`Fault walk failed: ${e.message}`, 5000); }
    }});
    wrap.append(faultBtn);
  }
  const preset = (label, value) => h("button", { class: "btn small", text: label, onclick: () => { vaIn.value = value; } });
  const currentPc = ui.snapshot?.cpu?.pc || "0x0";
  const currentSp = ui.snapshot?.cpu?.registers?.find?.((reg) => reg.abi === "sp")?.value || ui.snapshot?.cpu?.regs?.sp || null;
  const walkControls = [h("label", { text: "Root:" }), rootSel, procIdx, satpIn,
    h("label", { text: "VA:" }), vaIn, preset("Current PC", currentPc)];
  if (currentSp) walkControls.push(preset("SP", currentSp));
  walkControls.push(h("label", { text: "Access to check:" }), accessSel, h("label", { text: "Effective privilege (hypothetical):" }), privSel, walkBtn);
  wrap.append(h("div", { class: "field" }, ...walkControls));

  if (pageTables) {
    if (ui.walkResult?.walk) renderPageTablesView(ui.walkResult.walk, wrap);
    else {
      wrap.append(h("p", { class: "note", text: "Set the root, VA, access, and privilege above, then Walk to render the page-table diagram. No guest execution is required." }));
      wrap.append(h("button", { class: "btn small", text: "Return to Memory & Sv39", onclick: () => switchInspector("memory") }));
    }
    if (stillOwned()) body.replaceChildren(wrap);
    return;
  }

  if (ui.walkResult?.walk) {
    const w = ui.walkResult.walk;
    if (ui.walk?.faultContext) {
      const current = ui.snapshot?.position?.cycles === ui.walk.faultContext.stopPosition &&
        ui.snapshot?.cpu?.stop?.reason === "trap_filter";
      wrap.append(h("p", { class: "callout warn label-observed", text: current
        ? `Observed U-mode page fault at current stop (event ${ui.walk.faultContext.eventSeq}): scause ${ui.walk.faultContext.cause}, stval ${ui.walk.faultContext.stval}. Read-only walk of PID ${ui.walk.faultContext.processPid}'s saved root ${ui.walk.faultContext.savedRoot}; it does not replay the access or prove that hardware used this mapping.`
        : `Historical observed U-mode page fault (event ${ui.walk.faultContext.eventSeq}, stop ${ui.walk.faultContext.stopPosition}): scause ${ui.walk.faultContext.cause}, stval ${ui.walk.faultContext.stval}. The software walk was sampled at ${ui.walk.faultContext.walkPosition || ui.walk.faultContext.stopPosition}, using PID ${ui.walk.faultContext.processPid}'s saved root ${ui.walk.faultContext.savedRoot}; this is not current privilege/active-root evidence and does not replay the fault.` }));
    }
    const summary = h("section", { class: `sv39-final ${w.status === "ok" ? "ok" : "fault"}`, "aria-label": "Translation result" });
    summary.append(h("strong", { text: w.status === "ok" ? `${w.va} → ${w.pa}` : `No translation: ${w.note || w.causeName || "walk failed"}` }),
      h("span", { text: `Root: ${w.source} (${w.rootPa}) · ${w.mode} · ${w.access} · effective ${w.priv}` }));
    wrap.append(summary);
    wrap.append(h("button", { class: "btn primary small", text: "Open dedicated Page tables visualization", onclick: () => switchInspector("page-tables", { focusHeading: true }) }));
    wrap.append(h("div", { class: "callout " + (w.status === "ok" ? "ok" : "warn") },
      h("strong", { text: `Read-only walk: ${w.status.toUpperCase()} ` }),
      `${w.mode} · root ${w.rootPa} · va ${w.va} · access ${w.access} · effective priv ${w.priv}`,
      h("div", { class: "small", text: `canonical=${w.canonical} · xv6 MAXVA policy=${w.xv6MaxvaPolicy} · ${w.note || ""}` })));
    const rows = (w.levels || []).map((l) => ({
      __class: l.leaf ? "changed" : "",
      cells: [
        l.level, l.vpnIndex, l.pteAddr, l.pte,
        `V${+l.flags.V} R${+l.flags.R} W${+l.flags.W} X${+l.flags.X} U${+l.flags.U} G${+l.flags.G} A${+l.flags.A} D${+l.flags.D}`,
        l.ppn, l.leaf ? "LEAF" : (l.nextTable ? "table → " + l.nextTable : "invalid"),
        l.error || "",
      ],
    }));
    const rawDetails = h("details", { class: "sv39-raw-details" }, h("summary", { text: `Raw PTE details (${rows.length} walked entries)` }));
    if (rows.length) rawDetails.append(table(["level", "VPN idx", "PTE address", "raw PTE", "flags", "PPN", "next/leaf", "fault note"], rows));
    const pteCards = h("div", { class: "sv39-pte-cards" });
    for (const level of (w.levels || [])) {
      const flags = "VRWXUGAD".split("").map((name) => h("span", { class: `sv39-flag ${level.flags?.[name] ? "set" : "clear"}`, text: `${name} ${level.flags?.[name] ? 1 : 0}` }));
      pteCards.append(h("article", { class: `sv39-pte-card ${level.flags?.V ? "" : "invalid"}` }, h("strong", { text: `L${level.level} · PTE @ ${level.pteAddr}` }), h("code", { class: "sv39-raw", text: level.pte }), h("div", { class: "sv39-flags" }, ...flags), h("span", { class: "mono", text: `PPN ${level.ppn}` })));
    }
    if (pteCards.childNodes.length) rawDetails.append(pteCards);
    wrap.append(rawDetails);
    const va = toBN(w.va), vpnParts = [Number((va >> 30n) & 0x1ffn), Number((va >> 21n) & 0x1ffn), Number((va >> 12n) & 0x1ffn)], offset = va & 0xfffn;
    const bitPart = (name, range, value, cls) => h("div", { class: `sv39-bit ${cls}` }, h("strong", { text: name }), h("span", { text: `bits ${range}` }), h("code", { text: value }));
    const isSv39 = w.mode === "Sv39";
    const walkedByLevel = new Map((w.levels || []).map((level) => [level.level, level]));
    const pathSteps = isSv39
      ? [2, 1, 0].map((level) => {
          const entry = walkedByLevel.get(level);
          const state = entry?.leaf ? "leaf · permissions checked" : entry?.nextTable ? "pointer to next table" :
            entry ? (entry.error || "stopped here") : (w.levels?.length ? "not visited" : "not started");
          return h("span", { class: `sv39-step ${entry ? (entry.leaf ? "lit" : (entry.nextTable ? "lit" : "dead")) : ""}`, text: `L${level} · VPN[${level}] ${entry ? `index ${entry.vpnIndex} · ${state}` : state}` });
        }).concat(h("span", { class: `sv39-step ${w.status === "ok" ? "lit" : ""}`, text: w.status === "ok" ? `PA ${w.pa}` : "physical address unavailable" }))
      : [h("span", { class: "sv39-step lit", text: w.mode === "Bare" ? "Bare: VA is used as PA" : `${w.mode}: no Sv39 levels traversed` })];
    wrap.append(h("section", { class: "sv39-walk-visual", "aria-label": "Sv39 translation walk" },
      h("h4", { text: isSv39 ? "Virtual address fields" : "Address interpretation" }),
      isSv39 ? h("div", { class: "sv39-bitfield", role: "img", "aria-label": `VPN 2 ${vpnParts[0]}, VPN 1 ${vpnParts[1]}, VPN 0 ${vpnParts[2]}, offset ${offset}` },
        bitPart("VPN[2]", "38:30", `0x${vpnParts[0].toString(16)}`, "vpn2"), bitPart("VPN[1]", "29:21", `0x${vpnParts[1].toString(16)}`, "vpn1"), bitPart("VPN[0]", "20:12", `0x${vpnParts[2].toString(16)}`, "vpn0"), bitPart("Offset", "11:0", `0x${offset.toString(16)}`, "offset")) : h("p", { class: "note", text: `VA ${w.va} · ${w.note || "address interpretation unavailable"}` }),
      h("div", { class: "sv39-path", "aria-label": "Root to PTE path" }, ...pathSteps)));
    wrap.append(h("p", { class: "note", text: "Level fields follow the actual visited root → PTE path. A leaf may terminate early (superpage); later VPN fields are then part of the page offset. Missing rows were not visited, not observed invalid." }));
    if (w.status === "fault") wrap.append(h("p", { class: "callout error label-interpretation", text: w.levels?.length ? `${w.levels.at(-1).error || w.note} — this read-only interpretation stops here; it is not an observed hardware outcome.` : `Hypothetical interpretation: ${w.note || "walk did not reach a page-table entry"}; no hardware outcome is asserted.` }));
    const gridHost = h("div", { class: "sv39-levels" });
    for (const level of (w.levels || [])) {
      const idx = Number(level.vpnIndex), tablePa = toBN(level.pteAddr) - BigInt(idx * 8), start = Math.max(0, idx - 8), count = Math.min(17, 512 - start);
      try {
        const read = await ui.client.call("inspect", { kind: "memory", memKind: "physical", pa: hx(tablePa + BigInt(start * 8)), length: count * 8 });
        if (!stillOwned()) return;
        const raw = read.bytesHex || "";
        const cells = [];
        for (let i = 0; i < count; i++) {
          let pte = 0n;
          for (let b = 7; b >= 0; b--) pte = (pte << 8n) | BigInt(parseInt(raw.slice((i * 8 + b) * 2, (i * 8 + b + 1) * 2) || "00", 16));
          const n = start + i, active = n === idx, flags = "VRWXUGAD".split("").map((f, bit) => `${f}${(pte & (1n << BigInt(bit))) ? 1 : 0}`).join(" ");
          cells.push({ __class: active ? (level.flags?.V ? "sv39-walked" : "sv39-invalid") : "", cells: [n, hx(pte), flags, hx((pte >> 10n) & ((1n << 44n) - 1n))] });
        }
        const windowTable = table(["index", "raw PTE", "V R W X U G A D", "PPN"], cells);
        const fullBtn = h("button", { class: "btn small", text: "Expand to all 512 entries", onclick: async () => {
          try {
            const full = await ui.client.call("inspect", { kind: "memory", memKind: "physical", pa: hx(tablePa), length: 4096 });
            if (!stillOwned()) return;
            const all = [];
            for (let n = 0; n < 512; n++) {
              let pte = 0n;
              for (let b = 7; b >= 0; b--) pte = (pte << 8n) | BigInt(parseInt(full.bytesHex.slice((n * 8 + b) * 2, (n * 8 + b + 1) * 2) || "00", 16));
              all.push({ __class: n === idx ? (level.flags?.V ? "sv39-walked" : "sv39-invalid") : "", cells: [n, hx(pte), "VRWXUGAD".split("").map((f, bit) => `${f}${(pte & (1n << BigInt(bit))) ? 1 : 0}`).join(" "), hx((pte >> 10n) & ((1n << 44n) - 1n))] });
            }
            details.replaceChild(table(["index", "raw PTE", "V R W X U G A D", "PPN"], all), windowTable);
            fullBtn.textContent = "Full table loaded"; fullBtn.disabled = true;
          } catch (e) { toast(`Full table read failed: ${e.message}`, 5000); }
        }});
        const details = h("details", { class: "sv39-level" }, h("summary", { text: `L${level.level} page-table · PA ${hx(tablePa)} · walked index ${idx} · entries ${start}–${start + count - 1}` }), fullBtn, windowTable);
        gridHost.append(details);
      } catch (e) { gridHost.append(h("p", { class: "note", text: `L${level.level} entry window unavailable: ${e.message}` })); }
    }
    if (gridHost.childNodes.length) wrap.append(gridHost);
    if (w.status === "ok" && w.pa) {
      const leaf = w.levels?.find((l) => l.leaf);
      if (leaf) {
        const leafMask = (1n << BigInt(12 + 9 * leaf.level)) - 1n;
        const computed = hx(((toBN(leaf.ppn) << 12n) & ~leafMask) | (va & leafMask));
        wrap.append(h("div", { class: "sv39-final" }, h("strong", { text: `Computed PA ${computed}` }), h("span", { text: `Worker PA ${w.pa}` }), computed !== w.pa ? h("strong", { class: "callout error", text: "MISMATCH: PTE-derived PA disagrees with worker result" }) : h("span", { class: "badge ok", text: "PTE recomputation agrees" })));
      } else {
        wrap.append(h("p", { class: "note", text: `No leaf PTE was traversed; PA ${w.pa} is shown as the walk result without PTE recomputation.` }));
      }
    }
    if (w.status === "ok" && w.pa) {
      wrap.append(kvBlock({ pa: w.pa, physicalPage: w.physicalPage, offset: w.offset, leafLevel: w.leafLevel, cause: w.cause, aBit: w.aBit, dBit: w.dBit, adUpdate: w.adBehavior?.note }));
      const readBtn = h("button", { class: "btn small", text: "Read physical bytes at resulting PA", onclick: async () => {
        ui.memKind = "physical"; ui.memAddr = w.pa; ui.memLen = "64";
        const res = await ui.client.call("inspect", { kind: "memory", memKind: "physical", pa: w.pa, length: 64 });
        if (!stillOwned()) return;
        ui.memResult = res;
        await renderMemory(body);
      }});
      wrap.append(readBtn);
    } else {
      wrap.append(kvBlock({ cause: w.cause, causeName: w.causeName, permissionFault: w.permissionFault ?? false, superpageAlignmentFault: w.superpageAlignmentFault ?? false }));
    }
  }

  wrap.append(h("h3", { text: "Raw memory read (read-only)" }));
  const mKind = h("select", {}, ...["physical", "virtual", "disk"].map((x) => h("option", { value: x, text: x, selected: ui.memKind === x ? true : undefined })));
  const mAddr = h("input", { type: "text", value: ui.memAddr, style: "min-width:160px" });
  const mLen = h("input", { type: "number", value: ui.memLen, style: "width:90px" });
  const mBtn = h("button", { class: "btn small", text: "Read", onclick: async () => {
    ui.memKind = mKind.value; ui.memAddr = mAddr.value.trim(); ui.memLen = mLen.value;
    try {
      const res = await ui.client.call("inspect", mKind.value === "virtual"
        ? { kind: "memory", memKind: "virtual", va: mAddr.value.trim(), length: Number(mLen.value), rootKind: "active", priv: "U" }
        : { kind: "memory", memKind: mKind.value, ...(mKind.value === "disk" ? { offset: mAddr.value.trim() } : { pa: mAddr.value.trim() }), length: Number(mLen.value) });
      if (!stillOwned()) return;
      ui.memResult = res;
      await renderMemory(body);
    } catch (e) { toast(`Read failed: ${e.message}`, 5000); }
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Source:" }), mKind, h("label", { text: "address/offset:" }), mAddr, h("label", { text: "bytes:" }), mLen, mBtn));
  if (ui.memResult) {
    if (ui.memResult.bytesHex) {
      const bytes = hexToBytes(ui.memResult.bytesHex);
      const base = ui.memResult.pa ? toBN(ui.memResult.pa) : (ui.memResult.offset ? toBN(ui.memResult.offset) : 0n);
      wrap.append(h("pre", { class: "hexdump", text: hexDump(bytes, base) }));
    } else wrap.append(h("p", { class: "note", text: ui.memResult.note || ui.memResult.error || "no bytes available" }));
    if (ui.memResult.readOnlyWalk) wrap.append(h("p", { class: "note label-readonly", text: "Virtual read used a read-only walk: " + (ui.memResult.readOnlyWalk.note || ui.memResult.readOnlyWalk.status) }));
  }
  if (stillOwned()) body.replaceChildren(wrap);
}

function schedulerIdentity(p, tick) {
  if (p.allocationGeneration != null) {
    const location = p.slot != null ? `slot${p.slot}` : (p.address != null ? `addr${p.address}` : "slot-unavailable");
    return `${p.pid}:g${p.allocationGeneration}:${location}`;
  }
  return `${p.pid}:unknown:${tick}:${p.slot ?? "slot-?"}:${p.address ?? "address-?"}`;
}
function focusSchedulerTarget(selector) {
  const target = $(selector), body = $("#inspectorBody");
  if (!target) return;
  target.focus({ preventScroll: true });
  if (!body) return;
  const viewport = body.getBoundingClientRect(), rect = target.getBoundingClientRect();
  if (rect.top < viewport.top) body.scrollTop -= viewport.top - rect.top;
  else if (rect.bottom > viewport.bottom) body.scrollTop += rect.bottom - viewport.bottom;
}
async function redrawScheduler(focusSelector) {
  const body = $("#inspectorBody"), top = body?.scrollTop ?? 0;
  const current = body?.querySelector(".scheduler-lanes");
  if (current) {
    current.replaceWith(schedulerLaneChart());
    const raw = body.querySelector(".process-raw-disclosure");
    if (raw) raw.hidden = ui.schedulerZoom !== 0;
  } else await renderInspector();
  if (body) body.scrollTop = top;
  if (focusSelector) focusSchedulerTarget(focusSelector);
}
function schedulerLaneChart() {
  const box = h("section", { class: "scheduler-lanes", "aria-label": "Scheduler process lanes" });
  const samples = ui.schedulerSamples;
  const clear = h("button", { class: "btn small", text: "Clear samples", onclick: async () => {
    ui.schedulerSamples = []; ui.schedulerCaptureStartedAt = ui.snapshot?.cpu?.position?.cycles ?? null;
    ui.schedulerSelected = null; ui.schedulerFocus = null; ui.schedulerZoom = 0; ui.schedulerReturnIdentity = null;
    await captureSchedulerSample(ui.snapshot); await redrawScheduler(".scheduler-lanes-controls button");
  } });
  box.append(h("div", { class: "scheduler-lanes-controls" }, clear));
  let focus = ui.schedulerFocus;
  const focusedSamples = focus ? samples.flatMap(s => s.processes.filter(p => schedulerIdentity(p, s.tick) === focus.key).map(p => ({ sample: s, process: p }))) : [];
  if (ui.schedulerZoom > 0 && !focusedSamples.length) {
    ui.schedulerFocus = null; ui.schedulerSelected = null; ui.schedulerZoom = 0; ui.schedulerReturnIdentity = null; focus = null;
    box.append(h("p", { class: "note label-interpretation", role: "status", text: "Focused process/sample is unavailable in retained observations or after reset; focus cleared." }));
  }
  const back = (label, nextZoom, focusSelector) => h("button", { class: "btn small", text: label, onclick: () => {
    ui.schedulerZoom = nextZoom;
    if (nextZoom === 0) { ui.schedulerFocus = null; ui.schedulerSelected = null; }
    else if (nextZoom === 1) ui.schedulerSelected = null;
    redrawScheduler(focusSelector);
  } });
  if (ui.schedulerZoom === 2) {
    const sample = samples.find(s => s.tick === ui.schedulerSelected?.tick);
    const selected = sample?.processes.find(p => schedulerIdentity(p, sample.tick) === focus?.key);
    if (!sample || !selected) {
      ui.schedulerZoom = 0; ui.schedulerFocus = null; ui.schedulerSelected = null;
      box.append(h("p", { class: "note label-interpretation", role: "status", text: "Selected sample is no longer retained; detail cleared as unavailable." }));
    } else {
      const backProcess = back("Back to process", 1, `.scheduler-segment[data-pid="${selected.pid}"][data-tick="${sample.tick}"]`);
      backProcess.className = "btn small scheduler-back-process";
      box.append(backProcess);
      const detail = h("section", { class: "scheduler-selection", "data-selected-tick": sample.tick, "data-selected-pid": String(selected.pid), "aria-labelledby": "scheduler-sample-heading" });
      detail.append(h("h4", { id: "scheduler-sample-heading", tabindex: "-1", text: `Observed sample · ${selected.name || "proc"} · PID ${selected.pid}` }));
      detail.append(h("p", { class: "note label-observed", text: `At tick ${sample.tick}: ${selected.state}. Wait channel ${selected.chan == null ? "none recorded" : selected.chan}; hart 0 ownership ${selected.ownedByHart0 ? "yes" : "no"}; stop source: ${sample.source}.` }));
      detail.append(h("p", { class: "note label-interpretation", text: selected.allocationGeneration == null
        ? `Allocation generation unavailable. Slot ${selected.slot ?? "unavailable"} · address ${selected.address ?? "unavailable"} are observed hints only; reuse cannot be excluded.`
        : `Allocation ${selected.allocationGeneration} · slot ${selected.slot ?? "unavailable"} · address ${selected.address ?? "unavailable"}.` }));
      detail.append(h("p", { class: "note", text: selected.savedContext ? `Saved kernel context captured: ${Object.entries(selected.savedContext).map(([k,v])=>`${k}=${v}`).join(", ")}.` : "Saved kernel context was not captured at this sample." }));
      const neighbors = focusedSamples.filter(x => x.sample.tick !== sample.tick).slice(-4);
      detail.append(h("h5", { text: "Other retained observations for this process" }));
      if (neighbors.length) detail.append(h("ul", {}, ...neighbors.map(x => h("li", { text: `${x.sample.tick}: ${x.process.state}${x.process.ownedByHart0 ? " · hart 0 owner" : ""}${x.process.chan == null ? "" : ` · channel ${x.process.chan}`}` }))));
      else detail.append(h("p", { class: "note", text: "No other sample is available for this process identity." }));
      const restore = h("button", { class: "btn small", type: "button", text: `Restore execution to observed tick ${sample.tick}`, onclick: () => restoreObservedBoundary(sample.tick, `scheduler sample ${sample.tick}`) });
      detail.append(restore); box.append(detail);
      requestAnimationFrame(() => focusSchedulerTarget("#scheduler-sample-heading"));
    }
  }
  if (ui.schedulerZoom !== 2) {
    const currentOwner = ui.snapshot?.processes?.active?.find(p => p.ownedByHart0);
    if (!ui.running) box.append(h("p", { class: "scheduler-current-owner", "aria-live": "polite", text: `At the last observed stop, hart 0 owner: ${currentOwner ? `${currentOwner.name || "proc"} · pid ${currentOwner.pid} · ${currentOwner.state}` : "none observed"}` }));
    if (!samples.length) { box.append(h("p", { class: "note label-observed", text: "No lane samples yet. Samples begin when this tab is opened and the guest reaches a stop." })); return box; }
    const first = samples[0].tick, last = samples.at(-1).tick, firstN = toBN(first), span = toBN(last) - firstN || 1n;
    box.append(h("p", { class: "note label-observed scheduler-boundary", text: `Recording since ${first} ticks (Processes tab capture); ${samples.length} retained stop samples${samples.length === 2000 ? " · oldest samples dropped at the 2000-sample cap" : ""}.` }));
    box.append(h("p", { class: "note scheduler-gap-note", text: "Each marker is one observed point, never a state span. Dashed gaps are unobserved; no state or wakeup cause is inferred between stops. ◆ marks hart-0 ownership separately from process state." }));
    const identities = new Map();
    for (const s of samples) for (const p of s.processes) {
      const key = schedulerIdentity(p, s.tick);
      if (!identities.has(key)) identities.set(key, { key, pid: p.pid, generation: p.allocationGeneration ?? null, name: p.name, slot: p.slot, address: p.address });
    }
    const lanes = [...identities.values()].sort((a,b) => a.pid - b.pid || String(a.key).localeCompare(String(b.key)));
    const plot = h("div", { class: "scheduler-plot", role: "group", "aria-label": "Process state lanes over observed ticks" });
    for (const lane of lanes) {
      if (ui.schedulerZoom === 1 && lane.key !== focus?.key) continue;
      const laneSamples = samples.flatMap(s => s.processes.filter(p => schedulerIdentity(p, s.tick) === lane.key).map(process => ({ tick:s.tick, process, sample:s })));
      if (!laneSamples.length) continue;
      const row = h("div", { class: "scheduler-lane", "data-lane-pid": String(lane.pid), "data-lane-generation": lane.generation == null ? "" : String(lane.generation), "data-lane-key": lane.key, role: "group", "aria-label": `PID ${lane.pid} ${lane.name} lane` });
      const focusButton = h("button", { type: "button", class: "scheduler-lane-focus", "data-lane-key": lane.key,
        text: `${lane.name || "proc"} · pid ${lane.pid} · ${lane.generation == null ? "allocation generation unavailable" : `alloc gen ${lane.generation}`}${lane.generation == null ? ` · slot ${lane.slot ?? "?"}` : ""}`,
        "aria-label": `Focus ${lane.name || "process"} PID ${lane.pid}, ${lane.generation == null ? `allocation generation unavailable, slot ${lane.slot ?? "unknown"}` : `allocation ${lane.generation}`}`,
        onclick: () => { ui.schedulerFocus = lane; ui.schedulerReturnIdentity = lane.key; ui.schedulerSelected = null; ui.schedulerZoom = 1; redrawScheduler("#scheduler-process-heading"); } });
      row.append(focusButton);
      const track = h("div", { class: "scheduler-track" });
      for (const entry of laneSamples) {
        const x = Number((toBN(entry.tick) - firstN) * 10000n / span) / 100, p = entry.process;
        const marker = h("button", { type: "button", class: `scheduler-segment state-${String(p.state).toLowerCase()}`, style: `left:${Math.min(99.2,x)}%`,
          "data-pid": String(p.pid), "data-tick": entry.tick, "data-state": p.state, "data-generation": p.allocationGeneration == null ? "" : String(p.allocationGeneration),
          "data-source": entry.sample.source, "data-owned": String(p.ownedByHart0), "data-chan": p.chan == null ? "" : String(p.chan),
          title: `${p.name} PID ${p.pid} · ${p.state} at ${entry.tick}${p.chan == null ? "" : ` · channel ${p.chan}`}${p.ownedByHart0 ? " · hart 0 owner" : ""}`,
          "aria-label": `Open PID ${p.pid} ${p.state} sample at ${entry.tick}`, "aria-pressed": String(ui.schedulerZoom === 2 && ui.schedulerSelected?.tick === entry.tick && focus?.key === lane.key),
          onclick: () => { ui.schedulerFocus = lane; ui.schedulerReturnIdentity = ui.schedulerReturnIdentity || lane.key; ui.schedulerSelected = { pid:p.pid, tick:entry.tick }; ui.schedulerZoom = 2; redrawScheduler("#scheduler-sample-heading"); } });
        track.append(marker);
        if (p.ownedByHart0) track.append(h("span", { class: "scheduler-owner", style: `left:${Math.min(99.2,x)}%`, "data-pid":String(p.pid), "data-tick":entry.tick, "data-owned":"true", "aria-label": `Hart 0 owns PID ${p.pid} at ${entry.tick}`, text:"◆" }));
      }
      row.append(track); plot.append(row);
    }
    if (ui.schedulerZoom === 1) {
      const backOverview = back("Back to process overview", 0, `.scheduler-lane-focus[data-lane-key="${CSS.escape(ui.schedulerReturnIdentity || "")}"]`);
      backOverview.className = "btn small scheduler-back-overview";
      box.append(backOverview);
      box.append(h("h3", { id:"scheduler-process-heading", tabindex:"-1", text:`Process focus · ${focus?.name || "proc"} · PID ${focus?.pid}` }));
      box.append(h("p", { class:"note label-observed", text: focus?.generation == null
        ? `Allocation generation unavailable. Slot ${focus?.slot ?? "unavailable"} · address ${focus?.address ?? "unavailable"} are hints only; PID/slot reuse cannot be excluded. This view contains this single observed sample identity only.`
        : `Allocation ${focus.generation}; samples below are grouped only by PID and recorded allocation generation.` }));
      const samplePicker = h("select", { class:"scheduler-sample-picker", "aria-label":`Choose an observed sample for PID ${focus?.pid}`, onchange:event => {
        ui.schedulerSelected = { pid:focus.pid, tick:event.target.value }; ui.schedulerZoom = 2; redrawScheduler("#scheduler-sample-heading");
      } });
      samplePicker.append(h("option", { value:"", text:"Choose an observed stop sample…" }));
      for (const entry of focusedSamples) samplePicker.append(h("option", { value:entry.sample.tick, text:`${entry.sample.tick} · ${entry.process.state}${entry.process.chan == null ? "" : ` · channel ${entry.process.chan}`}` }));
      box.append(h("label", { text:"Open a recorded sample: ", }, samplePicker));
    } else {
      box.append(h("p", { class:"note", text:"Choose a process identity to focus its recorded samples, or choose any marker to open that one observed sample directly." }));
    }
    box.append(plot);
    if (ui.schedulerZoom === 0) box.append(h("div", { class:"scheduler-axis", text:`first ${first} → last ${last} ticks` }));
  }
  return box;
}

function renderProcesses(body) {
  const procs = ui.snapshot.processes;
  const wrap = h("div", {});
  wrap.append(h("h3", { id: "inspectorHeading", tabindex: "-1", text: ui.schedulerZoom === 2 ? "One observed process sample" : ui.schedulerZoom === 1 ? "Focused process observations" : "Scheduler lanes · observed sample stops" }));
  if (ui.schedulerZoom === 0) wrap.append(h("p", { class: "note", text: "Select a process identity to focus its retained stop samples; select a point for its recorded state, wait channel, ownership, provenance, and saved context when captured. A sleeping process’s channel address is not a measured wakeup cause. Raw slot details remain in the disclosure below." }));
  wrap.append(schedulerLaneChart());
  if (ui.schedulerZoom === 0) wrap.append(h("p", { class: "note label-interpretation", text: "Debugger chain tracing is not enabled here. The D lesson can install function breakpoints; these lanes remain passive sample-stop observations only." }));
  const raw = h("details", { class: "process-raw-disclosure" }, h("summary", { text: `Raw process table, contexts, and trapframes (${procs.totalSlots} slots)` }));
  raw.hidden = ui.schedulerZoom !== 0;
  raw.append(h("p", { class: "note label-observed", text: "Decoded proc[] slots from the live guest kernel structures. Slot allocation generation is tracked by the worker across snapshots." }));
  raw.append(kvBlock({
    "hart 0 current proc": procs.cpu.currentProc || "none",
    "cpu.noff / intena": `${procs.cpu.noff} / ${procs.cpu.intena}`,
    "scheduler context": procs.cpu.schedulerContext ? `ra=${procs.cpu.schedulerContext.ra} sp=${procs.cpu.schedulerContext.sp}` : "—",
  }));
  const activeRows = procs.active.map((p) => ({
    __class: p.ownedByHart0 ? "changed" : "",
    cells: [p.index, p.pid, p.allocationGeneration, p.name || "(unnamed)", p.state, p.parent || "—", p.chan || "—", p.kstack, p.sz, p.pagetable || "—", p.trapframePointer || "—", p.ownedByHart0 ? "hart 0 owner" : "not currently running", p.lockLocked ? "lock held" : ""],
  }));
  const processTable = h("div", { class: "process-table-scroll", tabindex: "0", role: "region", "aria-label": "Process table; horizontally scrollable on narrow screens" });
  processTable.append(table(["slot", "pid", "alloc gen", "name", "state", "parent", "wait chan", "kstack", "sz", "pagetable", "trapframe", "CPU ownership", "lock/transient"], activeRows));
  raw.append(processTable);
  if (!procs.active.length) wrap.append(h("p", { class: "note", text: "No active process slots currently." }));
  if (procs.cpu.schedulerContext) {
    const ctxRows = Object.entries(procs.cpu.schedulerContext).map(([k, v]) => ({ __class: ["ra", "sp", "s0", "s1"].includes(k) ? "changed" : "", cells: ["scheduler", k, v] }));
    raw.append(h("h4", { text: "Scheduler context (separate from process context)" }));
    raw.append(table(["owner", "field", "value"], ctxRows));
  }
  for (const p of procs.active) {
    const det = h("details", {}, h("summary", { text: `slot ${p.index} · pid ${p.pid} · ${p.name || "(unnamed)"} · ${p.state}` }));
    if (p.savedContext) {
      const rows = Object.entries(p.savedContext).map(([k, v]) => ({ __class: ["ra", "sp", "s0", "s1"].includes(k) ? "changed" : "", cells: [`ctx.${k}`, v, ["ra", "sp", "s0", "s1"].includes(k) ? "highlighted saved register" : ""] }));
      det.append(h("h4", { text: "Saved kernel context across swtch" }), table(["field", "hex", ""], rows));
    }
    if (p.trapframe) {
      const rows = Object.entries(p.trapframe.regs).map(([k, v]) => [`tf.${k}`, v]);
      det.append(h("h4", { text: "Saved user trapframe" }), kvBlock({ epc: p.trapframe.epc, kernel_satp: p.trapframe.kernelSatp, kernel_sp: p.trapframe.kernelSp, kernel_trap: p.trapframe.kernelTrap, kernel_hartid: p.trapframe.kernelHartid }), table(["trapframe reg", "hex"], rows));
    } else det.append(h("p", { class: "note", text: "No trapframe (unused/invalid slot)." }));
    det.append(h("p", { class: "note", text: `Open file descriptors: ${p.ofiles.filter((f) => f.pointer).map((f) => `fd${f.fd}=${f.pointer}`).join(", ") || "none"}` }));
    raw.append(det);
  }
  if (ui.schedulerZoom === 0) {
    const processNote = h("p", { class: "note label-interpretation" });
    processNote.append(glossaryFragment("States can be transient while the kernel updates a locked proc slot. Wait channels are addresses; wakeup causes are not inferred from snapshots."));
    wrap.append(processNote);
  }
  if (ui.schedulerZoom === 0) wrap.append(raw);
  body.replaceChildren(wrap);
}

function eventBoundaryMatches(event, position) {
  return [event.before, event.after].some((boundary) => boundary != null && toBN(boundary) === toBN(position));
}

function renderTrapFilmstrip(events, cpu, wrap, setOverviewVisible = () => {}) {
  const position = cpu.position?.cycles;
  const atStop = events.filter((event) => ["trap", "trap_return", "ecall", "breakpoint"].includes(event.kind) && eventBoundaryMatches(event, position));
  const currentAnchor = atStop.findLast((event) => event.kind === "breakpoint" && (!event.address || event.address === cpu.pc)) || atStop.at(-1);
  const anchor = currentAnchor || events.findLast((event) => ["trap", "trap_return", "ecall", "breakpoint"].includes(event.kind));
  if (!anchor) {
    wrap.append(h("h3", { text: "Observed trap episode" }),
      h("p", { class: "note label-interpretation", text: "No retained trap-transition event is available; no episode or return is inferred." }));
    return;
  }
  wrap.append(h("h3", { text: currentAnchor ? "Observed trap episode at this stop" : "Recent retained trap episode" }));
  if (!currentAnchor) wrap.append(h("p", { class: "note label-interpretation", text: "This recorded episode is not matched to the current execution marker; selecting it only opens retained evidence." }));
  const anchorIndex = events.indexOf(anchor);
  let startIndex = events.findLastIndex((event, index) => index < anchorIndex && event.kind === "trap_return");
  if (startIndex < 0) startIndex = 0;
  const episode = events.slice(startIndex, anchorIndex + 1).filter((event) => ["trap", "trap_return", "ecall", "breakpoint"].includes(event.kind)).slice(-24);
  const generation = ui.client?.generation;
  let selectedSeq = ui.trapFocus?.generation === generation ? ui.trapFocus.seq : null;
  const focusUnavailable = ui.trapFocus != null &&
    (ui.trapFocus.generation !== generation || !episode.some((event) => String(event.seq) === String(selectedSeq)));
  if (focusUnavailable) {
    selectedSeq = null;
    ui.trapFocus = null;
    wrap.append(h("p", { class: "note label-interpretation", role: "status", text: "Selected trap event is unavailable in retained history or this session generation; selection cleared." }));
  }
  if (episode.length < 2) {
    wrap.append(h("p", { class: "note label-interpretation", text: "Fewer than two retained trap-transition events are available in this observed window; no strip is shown." }));
    return;
  }
  const film = h("section", { class: "trap-semantic-zoom" });
  wrap.append(film);
  const paint = (returnSeq = null) => {
    film.replaceChildren();
    const focused = episode.find((event) => String(event.seq) === String(selectedSeq));
    setOverviewVisible(!focused);
    if (focused) {
      const back = h("button", { class: "btn small", type: "button", text: "Back to event strip", onclick: () => { selectedSeq = null; ui.trapFocus = null; paint(focused.seq); } });
      const section = h("section", { class: "trap-event-focus", "aria-label": `Focused trap event ${focused.seq}` },
        h("h3", { tabindex: "-1", class: "focus-heading", text: `Event #${focused.seq} · ${focused.kind}` }),
        h("p", { class: "note label-observed", text: eventBrief(focused) }),
        h("p", { class: "note", text: `Recorded boundary: ${focused.before ?? "unavailable"} → ${focused.after ?? "unavailable"} · PC ${focused.pc || focused.address || focused.target || "unavailable"}` }));
      for (const edge of ["before", "after"]) if (focused[edge] != null)
        section.append(h("button", { class: "btn small", type: "button", text: `Restore ${edge} ${hxToDec(focused[edge])}`, onclick: () => restoreObservedBoundary(focused[edge], `event ${focused.seq} ${edge}`) }));
      film.append(back, section);
      film.querySelector(".focus-heading")?.focus({ preventScroll: true });
      return;
    }
    film.append(h("h3", { text: "Where did control enter, and where did it return?" }),
      h("p", { class: "note", text: "Ordered recorded events; spacing is not proportional to elapsed time. Sequence numbers and before/after boundaries are evidence, not inferred intermediate execution." }),
      h("p", { class: "note label-interpretation", text: "Observed organization: user-side call or trap → recorded kernel entry and saved-state evidence (when present) → recorded return. Missing links stay unavailable; an ECALL or trap entry alone does not prove a return." }));
    const strip = h("div", { class: "trap-filmstrip", role: "group", "aria-label": "Ordered recorded trap and return events (not time proportional)" });
    for (const event of episode) {
      const active = !!currentAnchor && event === anchor;
      const mode = privilegeModeLabel;
      const priv = event.kind === "trap" ? `${mode(event.fromPriv)} → ${mode(event.toPriv)}` : event.kind === "ecall" ? (event.syscallName || `syscall ${event.syscall ?? "unavailable"}`) : event.kind === "trap_return" ? `return to ${mode(event.toPriv)}` : "breakpoint stop";
      const role = event.kind === "trap" ? "ENTRY" : event.kind === "trap_return" ? "RETURN" : event.kind === "ecall" ? "ECALL" : "STOP";
      const pc = event.pc || event.address || event.target || "unavailable";
      strip.append(h("button", { class: `trap-event-chip kind-${event.kind}${active ? " current" : ""}`, type: "button", "aria-label": `View event ${event.seq} ${event.kind}`, dataset: { seq: event.seq || "", kind: event.kind, current: String(active) }, onclick: () => {
        selectedSeq = event.seq;
        ui.trapFocus = { seq: event.seq, generation };
        paint();
      } },
      h("span", { class: "trap-event-role", text: role }),
      h("strong", { class: "trap-event-sequence", text: `Event #${event.seq ?? "unavailable"} · ${event.kind}` }),
      h("span", { class: "trap-event-privilege", text: priv }),
      h("span", { class: "trap-event-boundary", text: `${event.before ?? "before unavailable"} → ${event.after ?? "after unavailable"}` }),
      h("code", { text: `PC ${pc}` })));
    }
    film.append(strip);
    if (returnSeq != null) strip.querySelector(`[data-seq="${CSS.escape(String(returnSeq))}"]`)?.focus({ preventScroll: true });
  };
  paint();
}

function eventBrief(e) {
  if (e.kind === "trap") return `${e.interrupt ? "IRQ" : "EXC"} ${e.code} ${e.description || ""} from ${privilegeModeLabel(e.fromPriv)} to ${privilegeModeLabel(e.toPriv)}${e.tval && e.tval !== "0x0" ? " tval=" + e.tval : ""}`;
  if (e.kind === "ecall") return `${e.syscallName}(${e.syscall}) args=[${(e.args || []).join(", ")}]`;
  if (e.kind === "trap_return") return `return to ${privilegeModeLabel(e.toPriv)} pc=${e.target}`;
  if (e.kind === "uart_tx" || e.kind === "uart_rx") return `${e.kind === "uart_tx" ? "TX" : "RX"} '${e.char === "\n" ? "\\n" : (e.char === "\r" ? "\\r" : e.char)}' (0x${Number(e.byte).toString(16)})`;
  if (e.kind === "disk_req" || e.kind === "disk_done") return `${e.kind} ${e.direction} block ${e.block} sector ${e.sector} len ${e.length}`;
  if (e.kind === "watch") return `${e.space} ${e.origin} watch ${e.address} size ${e.size} old ${e.oldBytes} new ${e.newBytes}`;
  if (e.kind === "breakpoint") return `breakpoint at ${e.address}`;
  if (e.kind === "timer") return `timer interrupt cause ${e.code ?? ""}`;
  if (e.kind === "input_queued") return `input queued`;
  if (e.kind === "idle") return `idle ${e.noEvent ? "no eligible event" : "wakeup boundary"}`;
  if (e.kind === "reset") return "reset";
  return "";
}

function reportRestoreFailure(error) {
  if (error.reply?.error?.cancelled && error.reply.error.preservedPreviousState) {
    setStatus("seek cancelled — state preserved at last consistent stop", "warn");
    toast("Seek cancelled; previous stop was preserved");
  } else toast(`Seek failed: ${error.message}`, 6000);
}

async function restoreObservedBoundary(position, label) {
  if (ui.running || ui.lessonActionInFlight || !ui.client) return;
  const client = ui.client;
  const generation = client?.generation;
  const stillOwnsSession = () => ui.client === client && client?.generation === generation;
  setRunning(true);
  try {
    let result;
    try {
      result = await client.call("seek", { position });
    } catch (error) {
      if (error.code !== "needs_branch_confirmation") throw error;
      if (!stillOwnsSession() || !confirm(`Restore ${label} at ${position}?\nThis position is in history; continuing will branch and abandon the old future. Continue?`)) return;
      result = await client.call("seek", { position, confirmBranch: true });
    }
    if (!result || !stillOwnsSession()) return;
    ui.outputText.reset();
    await syncOutputFromWorker();
    if (!stillOwnsSession()) return;
    await refreshSnapshot();
    if (!stillOwnsSession()) return;
    toast(`Restored ${result.stop?.position?.cycles ?? result.restored?.target ?? position}`);
  } catch (error) {
    if (stillOwnsSession()) reportRestoreFailure(error);
  } finally {
    if (stillOwnsSession()) setRunning(false);
  }
}

function privilegeModeLabel(value) {
  if (value === null || value === undefined || value === "") return "unavailable";
  const key = typeof value === "string" && /^[USM]$/i.test(value) ? value.toUpperCase() : Number(value);
  return ({ 0: "U · User", 1: "S · Supervisor", 3: "M · Machine", U: "U · User", S: "S · Supervisor", M: "M · Machine" })[key] || `unknown mode (${value})`;
}

function renderByteJourney(journey = ui.byteJourney) {
  const wrap = h("section", { class: "byte-journey", "aria-label": "Observed hello byte journey" });
  wrap.append(h("h3", { text: "Where did the five hello bytes go?" }));
  wrap.append(h("p", { class: "callout label-interpretation", text: "Four ordered snapshots, not continuous tracing. Each row is sampled evidence at a distinct stage; an unavailable stage is not filled in from the others." }));
  wrap.append(h("p", { class: "note", text: "The kernel bytes are sampled at uartwrite entry; source identifies the buffer as consolewrite's copied stack buffer. Compare byte index 0–4 across these observations." }));
  const stages = journey?.stages || {};
  const grid = h("div", { class: "byte-journey-grid" });
  const journeyStages = [["user-buffer", "User buffer at a1"], ["kernel-copy", "Kernel copy at uartwrite"], ["uart-tx", "UART transmit"], ["terminal-output", "Terminal output"]];
  for (const [ordinal, [key, label]] of journeyStages.entries()) {
    const stage = stages[key];
    const isObserved = !!stage?.observed && !!stage?.bytesHex;
    const column = h("section", { class: `byte-stage${stage?.bytesHex === "68656c6c6f" ? " bytes-match" : ""}${isObserved ? "" : " stage-unavailable"}`, dataset: { stage: key, ordinal: String(ordinal + 1), bytes: stage?.bytesHex || "", observed: String(isObserved) } });
    column.append(h("h4", {}, h("span", { class: "byte-stage-number", text: String(ordinal + 1).padStart(2, "0") }), ` ${label}`));
    const sampleNote = isObserved
      ? `${stage.point || "sampled"} · ${stage.pc || "PC unavailable"} · tick ${stage.tick || "unavailable"}${stage.seq ? ` · seq ${stage.seq}` : ""}`
      : stage?.observed ? "A sample was recorded, but its byte values are unavailable." : (stage?.gap || "Not observed at this stage.");
    column.append(h("p", { class: `note ${isObserved ? "label-observed" : "label-interpretation"}`, text: sampleNote }));
    const bytes = isObserved ? hexToBytes(stage.bytesHex) : [];
    const cells = h("div", { class: "byte-cells", role: "list", "aria-label": `${label} byte indices 0 through 4` });
    for (let i = 0; i < 5; i++) {
      const byte = bytes[i];
      cells.append(byte == null
        ? h("span", { class: "byte-cell byte-unavailable", role: "listitem", dataset: { index: String(i), unavailable: "true" }, "aria-label": `index ${i}: ${isObserved ? "not present in this sampled value" : "observation unavailable"}` }, h("small", { text: `i${i}` }), "—")
        : h("span", { class: "byte-cell hello-byte", role: "listitem", dataset: { index: String(i), byte: byte.toString(16).padStart(2, "0") } }, h("small", { text: `i${i}` }), `${byte.toString(16).padStart(2, "0")} ${asciiSafe([byte])}`));
    }
    column.append(cells);
    grid.append(column);
  }
  wrap.append(grid);
  return wrap;
}

async function renderTraps(body) {
  const renderToken = ++ui.trapsRenderSeq;
  const renderSnapshot = ui.snapshot;
  const renderClient = ui.client;
  const renderGeneration = ui.client?.generation;
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Traps and system calls" }));
  wrap.append(h("p", { class: "note", text: "ECALL rows are observed user/kernel call boundaries, not a scripted transcript. Select a call’s PC and arguments, then compare the same process across later stops; blocking and return are only established when the recording contains that evidence." }));
  const trapNote = h("p", { class: "note label-observed" }); trapNote.append(glossaryFragment("Exceptions and interrupts are separated by scause bit 63; user and kernel entries are separated by recorded privilege before/after trap. ECALL events retain the trapping instruction even though it does not retire.")); wrap.append(trapNote);
  const overview = h("section", { class: "trap-episode-overview" });
  wrap.append(overview);
  const faultEvent = currentObservedUmodeFault(renderSnapshot);
  if (faultEvent) overview.append(h("button", { class: "btn small", text: "Open matching fault walk in Memory", onclick: async () => {
    const snapshot = renderSnapshot;
    const client = ui.client;
    const worker = client?.worker;
    const generation = client?.generation;
    const position = snapshot?.position?.cycles;
    const requestToken = ++ui.trapsFaultRequestSeq;
    const stillOwnsTraps = () => requestToken === ui.trapsFaultRequestSeq &&
      renderToken === ui.trapsRenderSeq && ui.layoutMode === "explorer" &&
      ui.inspectorTab === "traps" && ui.snapshot === snapshot &&
      document.querySelector("main")?.dataset.mobilePane === "inspector" &&
      ui.snapshot?.position?.cycles === position && ui.client === client &&
      ui.client?.worker === worker && ui.client?.generation === generation;
    try {
      if (!stillOwnsTraps()) return;
      const { st, result } = await inspectObservedFault(snapshot, faultEvent, client);
      if (!stillOwnsTraps()) return;
      ui.walk = st;
      ui.walkResult = result;
      await switchInspector("memory");
      if (requestToken === ui.trapsFaultRequestSeq && ui.layoutMode === "explorer" &&
          ui.inspectorTab === "memory" && document.querySelector("main")?.dataset.mobilePane === "inspector" &&
          ui.snapshot === snapshot &&
          ui.client === client && ui.client?.worker === worker && ui.client?.generation === generation)
        $("#inspectorHeading")?.focus({ preventScroll: true });
    } catch (e) { if (stillOwnsTraps()) toast(`Fault walk unavailable: ${e.message}`, 5000); }
  } }));
  const causeIn = h("input", { type: "text", placeholder: "cause (8, 13, 15, any)", value: ui.trapCause || "8", style: "width:180px" });
  const privSel = h("select", { "aria-label": "Trap origin privilege filter" }, h("option", { value: "1", text: "From User (U)" }), h("option", { value: "2", text: "From Supervisor (S)" }), h("option", { value: "15", text: "Any origin (U/S/M)" }));
  const setBtn = h("button", { class: "btn small", text: "Stop on matching trap", onclick: async () => {
    ui.trapCause = causeIn.value;
    const c = causeIn.value.trim() === "any" ? "any" : causeIn.value.trim();
    await ui.client.call("trapFilter", { cause: c, privMask: Number(privSel.value) });
    toast("Trap filter set; press Run to continue");
  }});
  const clearBtn = h("button", { class: "btn small", text: "Clear trap filter", onclick: async () => { await ui.client.call("trapFilter", { clear: true }); toast("Trap filter cleared"); } });
  const evRes = await renderClient.call("inspect", { kind: "events", limit: 500 });
  if (renderToken !== ui.trapsRenderSeq || ui.client !== renderClient || ui.client?.generation !== renderGeneration ||
      ui.snapshot !== renderSnapshot || ui.inspectorTab !== "traps" || !body.isConnected) return;
  renderTrapFilmstrip(evRes.events, renderSnapshot.cpu, wrap, (visible) => { overview.hidden = !visible; });
  if (ui.byteJourney) overview.append(renderByteJourney());
  overview.append(h("div", { class: "field trap-filter-controls" }, h("label", { text: "Trap filter:" }), causeIn, privSel, setBtn, clearBtn));
  const all = evRes.events.filter((e) => ["trap", "trap_return", "ecall", "timer", "watch", "breakpoint"].includes(e.kind));
  const rows = all.slice(-150).reverse().map((e) => [e.seq, e.kind, e.before, e.after, e.pc, eventBrief(e)]);
  overview.append(table(["seq", "kind", "before", "after", "pc", "evidence"], rows));
  const ecalls = evRes.events.filter((e) => e.kind === "ecall");
  overview.append(h("h3", { text: "Observed calls (from recorded ECALL evidence)" }));
  overview.append(table(["seq", "time", "priv", "number", "name", "args a0..a4", "return evidence"], ecalls.slice(-60).reverse().map((e) => {
    const notable = ["exec", "exit"].includes(e.syscallName);
    return [e.seq, e.before, ["U", "S", "M"][e.priv] || e.priv, e.syscall, e.syscallName, (e.args || []).join(", "), notable ? "no return to old user PC inferred" : "see later sret/stop evidence"];
  })));
  overview.append(h("p", { class: "note label-interpretation", text: "Successful exec replaces the process image; exit terminates it. The workbench does not invent a return to the old user PC. Arguments are associated when observed at the trapping ECALL; blocking and return require recorded stops across the context switch." }));
  body.replaceChildren(wrap);
  body.querySelector(".trap-event-focus .focus-heading")?.focus({ preventScroll: true });
}

async function renderFilesDevices(body) {
  if (!ui.fsResult) ui.fsResult = await ui.client.call("inspect", { kind: "filesystem", blockNo: Number(ui.fsBlock) });
  if (!ui.devResult) ui.devResult = await ui.client.call("inspect", { kind: "devices" });
  const fs = ui.fsResult;
  const dev = ui.devResult.snapshot;
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Filesystem, descriptors, and devices" }));
  wrap.append(h("p", { class: "note", text: "Begin with the current process’s descriptor chain to identify a file, pipe, or device. Inspect a disk block only after checking its range and distinguish cached, logged, and durable views; saving or booting a disk branch is an explicit state-changing action." }));
  wrap.append(h("p", { class: "note label-observed", text: "Filesystem structure is decoded from the live disposable fs.img and live kernel structures. Cached, logged, and durable bytes are shown separately; a console write does not imply a file data block write." }));
  if (fs.superblock) {
    wrap.append(h("h4", { text: "Superblock (disk block 1)" }));
    wrap.append(kvBlock(fs.superblock.raw));
    wrap.append(table(["validation", "result"], Object.entries(fs.superblock.checks).map(([k, v]) => [k, v ? "ok" : "INVALID"])));
  }
  if (fs.log) {
    wrap.append(h("h4", { text: "Redo log state" }));
    wrap.append(kvBlock({ start: fs.log.start, size: fs.log.size, outstanding: fs.log.outstanding, committing: fs.log.committing, headerN: fs.log.headerN, headerBlocks: fs.log.headerBlocksHex.join(", ") || "none" }));
  }
  wrap.append(h("h4", { text: "Current process descriptors → file → inode/pipe/device" }));
  if (fs.fileDescriptors.length) {
    wrap.append(table(["fd", "file type", "ref", "readable", "writable", "offset", "target chain"], fs.fileDescriptors.map(({ fd, file }) => {
      if (!file) return [fd, "unknown"];
      let target = "";
      if (file.type === "pipe" && file.pipeInfo) target = `pipe ${file.pipeInfo.address} buffered=${file.pipeInfo.bufferedBytes} readopen=${file.pipeInfo.readopen} writeopen=${file.pipeInfo.writeopen}`;
      else if (file.type === "inode" && file.inodeInfo) target = `inode inum=${file.inodeInfo.inum} type=${file.inodeInfo.type} size=${file.inodeInfo.size} nlink=${file.inodeInfo.nlink} addrs=${file.inodeInfo.addrsHex.join(",")}`;
      else if (file.type === "device") target = file.device;
      return [fd, file.type, file.ref, file.readable, file.writable, file.off, target];
    })));
  } else wrap.append(h("p", { class: "note", text: "No open descriptors for the current process." }));

  const blockIn = h("input", { type: "text", value: ui.fsBlock, style: "width:100px" });
  const btn = h("button", { class: "btn small", text: "Inspect disk block", onclick: async () => {
    ui.fsBlock = blockIn.value.trim();
    ui.fsResult = await ui.client.call("inspect", { kind: "filesystem", blockNo: Number(ui.fsBlock) });
    await renderFilesDevices(body);
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Block number:" }), blockIn, btn));
  if (fs.blockViews?.length) {
    for (const bv of fs.blockViews) {
      const det = h("details", {}, h("summary", { text: `block ${bv.blockNo}${bv.inRange ? "" : " (out of range)"} — cached / logged / durable` }));
      for (const [label, hex] of [["Cached (buffer cache)", bv.cachedHex], ["Logged (redo log)", bv.loggedHex], ["Durable (disk image)", bv.durableHex]]) {
        det.append(h("h4", { text: label }));
        if (hex) det.append(h("pre", { class: "hexdump", text: hexDump(hexToBytes(hex), BigInt(bv.blockNo) * 1024n) }));
        else det.append(h("p", { class: "note", text: "not present in this view" }));
      }
      wrap.append(det);
    }
  }
  wrap.append(h("h4", { text: "Buffer cache entries" }));
  wrap.append(table(["idx", "valid", "disk I/O", "blockno", "refcnt", "lock held"], fs.buffers.map((b) => [b.index, b.valid, b.diskIO, b.blockno, b.refcnt, b.lockLocked])));
  wrap.append(h("h4", { text: "Disposable disk branches (power-cut simulation)" }));
  const brName = h("input", { type: "text", placeholder: "branch name", value: ui.branchName || "branch-" + Date.now(), style: "min-width:150px" });
  const brSave = h("button", { class: "btn small", text: "Save disk branch", onclick: async () => {
    ui.branchName = brName.value.trim();
    try {
      const res = await ui.client.call("diskBranch", { action: "save", name: ui.branchName, description: "saved from Files & devices" });
      toast(`Saved disk branch ${res.saved}`);
      ui.devResult = null;
      await renderFilesDevices(body);
    } catch (e) { toast(e.message, 5000); }
  }});
  const brList = await ui.client.call("diskBranch", { action: "list" });
  wrap.append(h("div", { class: "field" }, brName, brSave));
  if (brList.branches.length) {
    wrap.append(table(["name", "position", "bytes", "action"], brList.branches.map((b) => {
      const bootBtn = h("button", { class: "btn small", text: "Reboot with only completed writes", onclick: async () => {
        if (!confirm(`Reboot with disk branch "${b.name}"? CPU/RAM/history will reset to entry with this disk snapshot.`)) return;
        try {
          setStatus("rebooting branch", "warn");
          await ui.client.call("diskBranch", { action: "boot", name: b.name }, { timeoutMs: 120000 });
          ui.outputText.reset(); await syncOutputFromWorker();
          await refreshSnapshot();
          ui.fsResult = null; ui.devResult = null;
          toast(`Rebooted with disk branch ${b.name}`);
        } catch (e) { toast(e.message, 5000); }
      }});
      return [b.name, b.position, b.bytes, bootBtn];
    })));
  }

  wrap.append(h("h4", { text: "Device snapshot (UART, PLIC, virtio-mmio block, Sstc timer)" }));
  wrap.append(kvBlock({
    uart_ier: dev.uart.ier, uart_lcr: dev.uart.lcr, uart_rxCount: dev.uart.rxCount, uart_txIrqPending: dev.uart.txIrqPending,
    plic_pending: dev.plic.pending, plic_senable: dev.plic.senable, plic_threshold: dev.plic.threshold, plic_claims: dev.plic.claims, plic_completions: dev.plic.completions,
    virtio_status: dev.virtio.status, virtio_queueNum: dev.virtio.queueNum, virtio_lastAvail: dev.virtio.lastAvailIdx, virtio_lastUsed: dev.virtio.lastUsedIdx, virtio_txRequests: dev.virtio.txRequests, virtio_completed: dev.virtio.completedRequests,
    timer_time: dev.timer.time, timer_stimecmp: dev.timer.stimecmp, timer_pending: dev.timer.pending,
  }));
  const devEv = (await ui.client.call("inspect", { kind: "events", limit: 400 })).events.filter((e) => ["uart_tx", "uart_rx", "disk_req", "disk_done", "timer"].includes(e.kind));
  wrap.append(h("h4", { text: "Device traffic in time order (recent first)" }));
  wrap.append(table(["seq", "time before→after", "kind", "evidence"], devEv.slice(-100).reverse().map((e) => [e.seq, `${e.before} → ${e.after}`, e.kind, eventBrief(e)])));
  body.replaceChildren(wrap);
}

async function renderTimeline(body) {
  const token = ++ui.timelineRenderSeq;
  const client = ui.client;
  const generation = client?.generation;
  const snapshot = ui.snapshot;
  const [evRes, cpInfo] = await Promise.all([
    client.call("inspect", { kind: "events", limit: 400 }),
    client.call("inspect", { kind: "checkpoints" }),
  ]);
  if (token !== ui.timelineRenderSeq || ui.client !== client || client?.generation !== generation ||
      ui.snapshot !== snapshot || ui.inspectorTab !== "timeline" || !body.isConnected) return;
  let selectedSeq = ui.timelineFocus?.generation === generation ? ui.timelineFocus.seq : null;
  const selectionUnavailable = ui.timelineFocus != null &&
    (ui.timelineFocus.generation !== generation || !evRes.events.some((event) => String(event.seq) === String(selectedSeq)));
  if (selectionUnavailable) {
    selectedSeq = null;
    ui.timelineFocus = null;
  }
  const paint = (returnSeq = null) => {
    const selectedEvent = evRes.events.find((event) => String(event.seq) === String(selectedSeq));
    const view = h("div", {});
    if (selectedEvent) {
      const back = h("button", { class: "btn small", type: "button", text: "Back to event strip", onclick: () => {
        const seq = selectedEvent.seq;
        selectedSeq = null;
        ui.timelineFocus = null;
        paint(seq);
      } });
      const detail = h("section", { class: "timeline-event-focus", "aria-label": `Focused event ${selectedEvent.seq}` },
        h("h3", { class: "focus-heading", tabindex: "-1", text: `Event #${selectedEvent.seq} · ${selectedEvent.kind}` }),
        h("p", { class: "note label-observed", text: eventBrief(selectedEvent) }),
        h("p", { class: "note", text: `Observed boundary ${selectedEvent.before ?? "unavailable"} → ${selectedEvent.after ?? "unavailable"} · PC ${selectedEvent.pc || selectedEvent.address || "unavailable"}` }));
      for (const edge of ["before", "after"]) if (selectedEvent[edge] != null)
        detail.append(h("button", { class: "btn small", type: "button", text: `Restore ${edge} ${hxToDec(selectedEvent[edge])}`, onclick: () => restoreObservedBoundary(selectedEvent[edge], `event ${selectedEvent.seq} ${edge}`) }));
      view.append(back, detail);
      body.replaceChildren(view);
      body.querySelector(".focus-heading")?.focus({ preventScroll: true });
      return;
    }
    view.append(h("h3", { text: "Shared timeline, history, and checkpoints" }),
      h("p", { class: "note", text: "The ordered strip is view-only: select one event to focus its recorded evidence. Restore before/after is an explicit history operation; confirm branch before continuing from history, because that abandons the recorded future." }),
      h("p", { class: "note label-observed", text: "Events carry ordered sequence numbers, before/after execution positions, and evidence. Browsing history is read-only; continuing with new input requires explicit branch confirmation." }),
      kvBlock({
        retainedEvents: `${evRes.retainedRange.firstSeq || "none"} .. ${evRes.retainedRange.lastSeq || "none"} (dropped before ${evRes.retainedRange.droppedBefore})`,
        retainedRange: `${cpInfo.retainedRange.from} .. ${cpInfo.retainedRange.to}`,
        currentPosition: cpInfo.current, furthestPosition: cpInfo.furthest,
        retainedCheckpoints: `${cpInfo.retained.length}/${cpInfo.maxCheckpoints}`, checkpointInterval: cpInfo.interval,
        replayCostHint: cpInfo.replayCostHint, browsing: cpInfo.browsing, inputEvents: cpInfo.inputEvents, outputBytes: cpInfo.outputBytes,
      }));
    if (selectionUnavailable) view.append(h("p", { class: "note label-interpretation", role: "status", text: "Selected event is unavailable in retained history or this session generation; selection cleared to the event overview." }));
    const strip = h("div", { class: "timeline-strip", role: "group", "aria-label": "Recent observed timeline events" });
    const stripEvents = evRes.events.slice(-120);
    if (!stripEvents.length) strip.append(h("p", { class: "note", text: "No retained events are available for the timeline strip." }));
    for (const event of stripEvents) {
      const atCurrent = String(cpInfo.current) === String(event.after);
      const selected = String(selectedSeq) === String(event.seq);
      strip.append(h("button", {
        class: `timeline-event${atCurrent ? " current" : ""}`,
        type: "button", title: `Event ${event.seq}: ${event.kind}, ${event.before} to ${event.after}`,
        "data-position": event.after, "data-seq": event.seq,
        "aria-label": `View event ${event.seq} ${event.kind}${atCurrent ? ", current execution event" : ""}`,
        "aria-current": atCurrent ? "step" : undefined,
        "aria-pressed": selected ? "true" : "false",
        onclick: () => {
          selectedSeq = event.seq;
          ui.timelineFocus = { seq: event.seq, generation };
          paint();
        },
      }, h("span", { class: "timeline-event-seq", text: `#${event.seq}` }), h("span", { class: "timeline-event-kind", text: event.kind })));
    }
    view.append(h("h4", { text: "Recent ordered event strip (sequence, not time-proportional)" }),
      h("p", { class: "note", text: "Events are arranged by recorded sequence number; spacing does not represent elapsed guest time. Gaps are unobserved." }), strip);
    const targetIn = h("input", { type: "text", placeholder: "target position (hex or decimal)", value: ui.seekTarget || "", style: "min-width:190px" });
    const seekBtn = h("button", { class: "btn small", text: "Seek / restore boundary", onclick: () => {
      ui.seekTarget = targetIn.value.trim();
      restoreObservedBoundary(ui.seekTarget, "manual timeline boundary");
    } });
    const branchBtn = h("button", { class: "btn small", text: "Confirm branch (abandon future)", onclick: async () => {
      const requestClient = ui.client;
      const requestGeneration = requestClient?.generation;
      if (!confirm("Branch from this historical position and abandon the old future?")) return;
      await requestClient.call("branch", {});
      if (ui.client !== requestClient || requestClient?.generation !== requestGeneration || !body.isConnected || ui.inspectorTab !== "timeline") return;
      await refreshSnapshot();
      toast("Branched: old future abandoned");
    } });
    view.append(h("div", { class: "field" }, h("label", { text: "Seek target:" }), targetIn, seekBtn, branchBtn));
    const rows = evRes.events.slice(-220).reverse().map((event) => {
      const before = h("button", { class: "link", text: "before", onclick: () => restoreObservedBoundary(event.before, `event ${event.seq} before`) });
      const after = h("button", { class: "link", text: "after", onclick: () => restoreObservedBoundary(event.after, `event ${event.seq} after`) });
      return [event.seq, `${event.before} → ${event.after}`, event.kind, eventBrief(event), h("span", {}, before, " / ", after)];
    });
    view.append(table(["seq", "position", "kind", "evidence", "restore"], rows));
    const counts = {};
    for (const event of evRes.events) counts[event.kind] = (counts[event.kind] || 0) + 1;
    view.append(h("p", { class: "note", text: "Timeline counts (text equivalent of diagram): " + Object.entries(counts).map(([kind, count]) => `${kind}=${count}`).join(", ") }));
    body.replaceChildren(view);
    if (returnSeq != null) strip.querySelector(`[data-seq="${CSS.escape(String(returnSeq))}"]`)?.focus({ preventScroll: true });
  };
  paint();
}

function renderRecipe(body) {
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Share a deterministic recipe" }));
  wrap.append(h("p", { class: "note", text: "A recipe contains build identity, machine configuration, explicit input events, and target position. Notes, local storage, and unrelated terminal history are excluded. Imported recipes never execute automatically." }));
  wrap.append(kvBlock({ buildId: ui.manifest.buildId, schemaVersion: ui.manifest.schemaVersion, sourceRevision: ui.manifest.sourceRevision, sourceBaseline: ui.manifest.sourceBaseline }));
  const targetIn = h("input", { type: "text", placeholder: "target position (default current)", value: ui.recipeTarget || "", style: "min-width:190px" });
  const exportBtn = h("button", { class: "btn small", text: "Export recipe", onclick: async () => {
    ui.recipeTarget = targetIn.value.trim();
    const revision = ++ui.recipeExportRevision;
    ui.pendingRecipe = null;
    ui.recipePreview = null;
    ui.recipeExportError = "";
    renderRecipe(body);
    try {
      const recipe = await ui.client.call("recipe", { action: "export", target: ui.recipeTarget || undefined });
      if (revision !== ui.recipeExportRevision) return;
      const preview = await ui.client.call("recipe", { action: "preview", recipe });
      if (revision !== ui.recipeExportRevision) return;
      ui.pendingRecipe = recipe;
      ui.recipePreview = preview;
      await renderRecipe(body);
    } catch (e) {
      if (revision !== ui.recipeExportRevision) return;
      ui.recipeExportError = e.message;
      await renderRecipe(body);
    }
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Target position:" }), targetIn, exportBtn));
  if (ui.recipeExportError) wrap.append(h("div", { class: "callout warn", role: "alert", text: `Export rejected: ${ui.recipeExportError}` }));
  if (ui.pendingRecipe && ui.recipePreview?.valid) {
    wrap.append(h("h4", { text: "Preview (included input text)" }));
    wrap.append(h("pre", { class: "hexdump", text: JSON.stringify({ preview: ui.recipePreview?.previewText, inputCount: ui.recipePreview?.inputCount, target: ui.recipePreview?.target, buildId: ui.recipePreview?.buildId }, null, 2) }));
    wrap.append(h("h4", { text: "Recipe JSON" }));
    const ta = h("textarea", { readonly: true, "aria-label": "Exported recipe JSON" });
    ta.value = JSON.stringify(ui.pendingRecipe, null, 2);
    wrap.append(ta);
    const exportedRecipe = ui.pendingRecipe;
    const exportPreview = ui.recipePreview;
    const playBtn = h("button", { class: "btn small danger", text: "Explicitly reset and play recipe", onclick: async () => {
      if (!confirm("Play this recipe? It will reset the current machine and replay the included inputs to the target position.")) return;
      if (ui.pendingRecipe !== exportedRecipe || ui.recipePreview !== exportPreview || !exportPreview.valid) return;
      await playRecipeFromUI(exportedRecipe, exportPreview, "Exported recipe");
    }});
    wrap.append(playBtn);
  } else if (ui.recipePreview && !ui.recipePreview.valid) {
    wrap.append(h("div", { class: "callout warn", text: `Export preview rejected: ${(ui.recipePreview?.errors || ["preview unavailable"]).join("; ")}` }));
  }
  wrap.append(h("h4", { text: "Import / validate recipe" }));
  wrap.append(h("p", { class: "note", text: "Recipe JSON is limited to 8 MiB of UTF-8 text; oversized input is rejected before parsing." }));
  const importTa = h("textarea", { placeholder: "Paste recipe JSON to validate and preview. Validation never executes the recipe.", "aria-label": "Recipe JSON to import" });
  importTa.value = ui.recipeImportText;
  const importResult = h("div", {});
  const importCap = 8 * 1024 * 1024;
  importTa.addEventListener("input", () => {
    const text = importTa.value;
    ui.recipeImportRevision++;
    ui.recipeImportPreview = null;
    ui.recipeImportRecipe = null;
    ui.recipeImportError = "";
    importResult.replaceChildren();
    if (text.length > importCap || new TextEncoder().encode(text).byteLength > importCap) {
      // Do not retain a pasted over-limit payload in UI state or the textarea.
      ui.recipeImportText = "";
      importTa.value = "";
      ui.recipeImportError = "Recipe text exceeds the 8 MiB UTF-8 limit; oversized text was cleared.";
      importResult.append(h("div", { class: "callout warn", role: "alert", text: ui.recipeImportError }));
      return;
    }
    ui.recipeImportText = text;
  });
  const importBtn = h("button", { class: "btn small", text: "Validate and preview import", onclick: async () => {
    const text = ui.recipeImportText;
    const revision = ++ui.recipeImportRevision;
    ui.recipeImportPreview = null;
    ui.recipeImportRecipe = null;
    ui.recipeImportError = "";
    importResult.replaceChildren();
    try {
      // Fast upper bound avoids scanning/encoding a huge paste. UTF-8 bytes are
      // checked before JSON.parse so multibyte input follows the documented cap.
      if (text.length > importCap) throw new Error("Recipe text exceeds the 8 MiB UTF-8 limit.");
      if (new TextEncoder().encode(text).byteLength > importCap) throw new Error("Recipe text exceeds the 8 MiB UTF-8 limit.");
      const recipe = JSON.parse(text);
      const prev = await ui.client.call("recipe", { action: "import", recipe });
      if (revision !== ui.recipeImportRevision || text !== ui.recipeImportText) return;
      ui.recipeImportRecipe = recipe;
      ui.recipeImportPreview = prev;
      if (!prev.valid) {
        ui.recipeImportRecipe = null;
        importResult.append(h("div", { class: "callout warn", role: "alert", text: `Recipe rejected: ${(prev.errors || []).join("; ")}` }));
        return;
      }
      const result = h("div", { class: "callout ok" },
        h("strong", { text: "Recipe valid (not executed)." }),
        ` Inputs: ${prev.inputCount}, target ${prev.target}, preview text: ${JSON.stringify(prev.previewText)}`);
      const playBtn = h("button", { class: "btn small danger", text: "Explicitly play imported recipe", onclick: async () => {
        if (!confirm("Play the imported recipe? The machine will reset and inputs will be delivered.")) return;
        if (revision !== ui.recipeImportRevision || ui.recipeImportPreview !== prev || ui.recipeImportRecipe !== recipe) return;
        await playRecipeFromUI(recipe, prev, "Imported recipe");
      }});
      result.append(playBtn);
      importResult.append(result);
    } catch (e) {
      if (revision !== ui.recipeImportRevision || text !== ui.recipeImportText) return;
      ui.recipeImportError = e.message;
      importResult.append(h("div", { class: "callout warn", role: "alert", text: `Recipe rejected: ${e.message}` }));
    }
  }});
  wrap.append(importTa, h("div", { class: "field" }, importBtn), importResult);
  body.replaceChildren(wrap);
}

async function playRecipeFromUI(recipe, preview, label) {
  const target = preview?.target;
  const refresh = async () => {
    ui.outputText.reset();
    await syncOutputFromWorker();
    await refreshSnapshot();
  };
  setStatus("playing recipe", "warn");
  try {
    const result = await ui.client.call("recipe", { action: "play", recipe, confirmed: true }, { timeoutMs: 180000 });
    await refresh();
    const actual = result?.position?.cycles;
    let matches = false;
    try { matches = BigInt(actual) === BigInt(target); } catch {}
    if (result?.played !== true || !matches) {
      setStatus("recipe playback incomplete", "warn");
      toast(`${label}: worker did not confirm the requested target (played=${String(result?.played)}, requested=${String(target)}, actual=${String(actual)}). Machine view refreshed.`, 9000);
      return;
    }
    toast(`${label} played to target ${target}`);
  } catch (e) {
    setStatus("recipe playback failed", "error");
    toast(`${label} failed: ${e.message}. The guest may have reset or moved; refresh is being attempted.`, 9000);
    // A timed-out playback can leave the worker busy. Report the failure first;
    // do not make UI feedback depend on a follow-up worker request completing.
    void refresh().then(() => toast(`${label} failed: ${e.message}. Machine view refreshed; check actual position/output.`, 9000))
      .catch((refreshError) => console.error("recipe playback refresh failed", refreshError));
  }
}

async function callMaybeBranch(type, args, promptText) {
  try {
    const res = await ui.client.call(type, args);
    return res;
  } catch (e) {
    if (e.code === "needs_branch_confirmation") {
      if (confirm(promptText + "\nThis position is in history; continuing will branch and abandon the old future. Continue?")) {
        try {
          const res = await ui.client.call(type, { ...args, confirmBranch: true });
          return res;
        } catch (e2) { toast(e2.message, 5000); return null; }
      }
      return null;
    }
    if (type === "seek" && e.reply?.error?.cancelled) throw e;
    toast(e.message, 6000);
    return null;
  }
}

// ------------------------------------------------------------------ transport actions

function refreshCourseAfterGuestAction() {
  if (ui.layoutMode !== "course") return;
  const restoreCourseFocus = $("#courseView")?.contains(document.activeElement);
  renderCourse({ focus: false });
  if (restoreCourseFocus) $("#courseHeading")?.focus({ preventScroll: true });
}

function setRunning(running) {
  ui.running = running;
  $("#btnRun").disabled = running || !ui.initReady;
  $("#btnPause").disabled = !running;
  $("#btnStep").disabled = running;
  $("#btnBack").disabled = running;
  $("#btnNext").disabled = running;
  $("#btnReset").disabled = false;
  $("#btnShell").disabled = running;
  updatePositionLabel();
  if (!running && ui.snapshot) updateHeaderFromSnapshot(ui.snapshot);
  updateLessonActionControls();
  updateCourseObservationStatus();
}

function setTransportReady(ready) {
  ui.initReady = ready;
  for (const id of ["btnRun", "btnEntry", "btnWelcomeEntry", "btnFollow"]) {
    const button = $(`#${id}`);
    if (button) button.disabled = !ready || (id === "btnRun" && ui.running);
  }
  const submit = $('#terminalForm button[type="submit"]');
  if (submit) submit.disabled = !ready;
  updateLessonActionControls();
  updateCourseObservationStatus();
}

async function doResetFromUI(quiet = false, context = null) {
  const courseResetPrompt = "Reset xv6 to _entry? This restores the pristine disk, discards current live state and disk changes, clears timeline/history, and clears recorded Course results.";
  const resetPrompt = ui.layoutMode === "course" ? courseResetPrompt : "Reset to _entry, restore the pristine disk, and clear history?";
  if (!quiet && ui.snapshot && ui.snapshot.cpu.position.cycles !== "0x0" && !confirm(resetPrompt)) return;
  if (context) assertLessonActionCurrent(context);
  invalidateLessonProgress(context);
  ui.courseStepIndices = {};
  const client = ui.client;
  setRunning(false);
  clearCpuChangeBaseline();
  const res = await client.call("reset", { confirmed: true }, { timeoutMs: 30000 });
  if (context) {
    if (client !== ui.client || context.epoch !== ui.lessonEpoch) throw new Error("Reset was interrupted by worker replacement or a newer reset.");
    context.generation = client.generation;
  }
  ui.workerGeneration = client.generation;
  ui.outputText.reset(); renderTerminalOutput();
  ui.selectedFile = null; ui.selectedLine = null; ui.sourceSelection = null;
  ui.walk = null; ui.walkResult = null; ui.memResult = null; ui.fsResult = null; ui.devResult = null; ui.eventsResult = null;
  ui.history = []; ui.historyPos = 0;
  ui.history.push({ position: res.position.cycles, reason: "reset" });
  await refreshSnapshot();
  setRunning(false);
  updateQueuedLabel();
  if (!quiet) toast("Reset: paused at _entry, pristine disk restored, history cleared");
  if (ui.layoutMode === "course") renderCourse({ focus: false });
}

async function doBootEntry() {
  if (ui.lessonActionInFlight) return;
  await ui.initPromise;
  if (!ui.initReady) return;
  await doResetFromUI(true);
  toast("Paused at _entry in machine mode");
}

async function doRunToShell() {
  if (ui.lessonActionInFlight) return;
  setWorkbenchPane("terminal", { expandTerminal: true });
  await ui.initPromise;
  if (!ui.initReady || ui.running) return;
  invalidateLessonProgress();
  setRunning(true);
  setStatus("running to shell", "accent");
  try {
    // Clean boot from reset for the boot-gate experience.
    clearCpuChangeBaseline();
    await ui.client.call("reset", { confirmed: true });
    ui.outputText.reset(); renderTerminalOutput();
    ui.history = []; ui.historyPos = 0;
    ui.fsResult = null; ui.devResult = null;
    const res = await ui.client.call("boot", { mode: "shell", budget: 800000000n }, { timeoutMs: 180000 });
    setRunning(false);
    await refreshSnapshot();
    if (res.promptSeen) toast("Boot gate: reached shell prompt");
    else toast("Stopped before shell prompt; see status/events", 5000);
  } catch (e) {
    setRunning(false);
    toast(`Boot failed: ${e.message}`, 7000);
  } finally {
    refreshCourseAfterGuestAction();
  }
}

async function doRun() {
  if (ui.lessonActionInFlight) return;
  if (ui.running) return;
  setRunning(true);
  setStatus("running", "accent");
  try {
    let res;
    try {
      res = await ui.client.call("run", { budget: 1500000000n }, { timeoutMs: 0 });
    } catch (e) {
      if (e.code === "needs_branch_confirmation") {
        if (!confirm("Continue from this history position and branch, abandoning the old future?")) { setRunning(false); return; }
        await ui.client.call("branch", {});
        res = await ui.client.call("run", { budget: 1500000000n }, { timeoutMs: 0 });
      } else throw e;
    }
    setRunning(false);
    if (res?.reason === "panic") toast("Guest panic observed; see terminal/timeline", 6000);
    await refreshSnapshot();
    ui.history.push({ position: res.position.cycles, reason: res.reason });
    ui.historyPos = ui.history.length - 1;
    await syncOutputFromWorker();
  } catch (e) {
    setRunning(false);
    toast(`Run failed: ${e.message}`, 6000);
  } finally {
    refreshCourseAfterGuestAction();
  }
}

async function doPause() {
  if (!ui.running) return;
  try {
    const res = await ui.client.call("pause", {}, { timeoutMs: 10000 });
    if (res.seekCancelled) {
      setStatus("seek cancelled — state preserved at last consistent stop", "warn");
      toast("Seek cancelled; previous stop was preserved");
    }
  } catch (e) { toast(e.message, 4000); }
}

async function doStep() {
  if (ui.lessonActionInFlight) return;
  if (ui.running) return;
  try {
    const res = await callMaybeBranch("step", { count: 1 }, "Step from this history position?");
    if (!res) return;
    await refreshSnapshot();
    ui.history.push({ position: res.position.cycles, reason: res.reason || res.step?.reason || "step" });
    ui.historyPos = ui.history.length - 1;
    await syncOutputFromWorker();
  } catch (e) { toast(`Step failed: ${e.message}`, 6000); }
  finally { refreshCourseAfterGuestAction(); }
}

async function doNext() {
  if (ui.lessonActionInFlight) return;
  if (ui.running) return;
  try {
    const res = await callMaybeBranch("next", { budget: 5000000n }, "Continue from this history position?");
    if (!res) return;
    await refreshSnapshot();
    await syncOutputFromWorker();
  } catch (e) { toast(`Next failed: ${e.message}`, 5000); }
}

async function doBack() {
  if (ui.lessonActionInFlight) return;
  if (ui.running) return;
  try {
    const cur = ui.snapshot?.cpu?.position?.cycles;
    // Choose previous recorded history stop or nearest earlier checkpoint.
    let target = null;
    for (let i = ui.history.length - 2; i >= 0; i--) {
      if (toBN(ui.history[i].position) < toBN(cur)) { target = ui.history[i].position; break; }
    }
    if (!target) {
      const cps = (await ui.client.call("inspect", { kind: "checkpoints" })).retained;
      for (let i = cps.length - 1; i >= 0; i--) {
        if (toBN(cps[i].cycles) < toBN(cur)) { target = cps[i].cycles; break; }
      }
    }
    if (!target) { toast("No earlier retained boundary is available"); return; }
    const res = await ui.client.call("seek", { position: target });
    ui.outputText.reset(); await syncOutputFromWorker();
    await refreshSnapshot();
    updateQueuedLabel();
    toast(`Restored ${res.restored?.target || target}`);
  } catch (e) { toast(`Back failed: ${e.message}`, 6000); }
}

async function doFollowSystemCall() {
  ui.lessonId = "B";
  switchInspector("guided");
  toast("Guided investigation B: start from its bounded actions; nothing advances just by opening the lesson");
}

function updateQueuedLabel() {
  const label = $("#queuedLabel");
  const snap = ui.snapshot;
  if (!snap) { label.textContent = ""; return; }
  const pending = ui.queuedBytesLocal !== null ? ui.queuedBytesLocal : (snap.cpu.inputPending ?? 0);
  label.textContent = pending > 0
    ? `${pending} queued byte${pending === 1 ? "" : "s"} at the recorded boundary — ${ui.running ? "guest is running" : "guest is paused; press Run to execute"} (typing does not resume execution)`
    : "No queued input.";
}

// ------------------------------------------------------------------ terminal

function setupTerminal() {
  const form = $("#terminalForm");
  const input = $("#terminalInput");
  const panel = $(".terminal-panel");
  const toggle = $("#terminalToggle");
  toggle.addEventListener("click", () => setTerminalExpanded(panel.dataset.terminalCollapsed !== "false"));
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !window.matchMedia("(max-width: 900px)").matches) {
      ev.preventDefault();
      setTerminalExpanded(false, { restoreToggle: true });
    }
  });
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!ui.initReady || ui.lessonActionInFlight) return;
    const raw = input.value;
    if (!raw.length) return;
    const text = raw + "\n";
    input.value = "";
    try {
      if (ui.snapshot?.checkpoints?.browsing && !ui.running) {
        if (!confirm("Deliver input at this history position and branch, abandoning the old future?")) return;
        await ui.client.call("branch", {});
      }
      const res = await ui.client.call("input", { text, confirmBranch: ui.snapshot?.checkpoints?.browsing || undefined });
      ui.inputCount += res.queuedBytes || 0;
      ui.queuedBytesLocal = (ui.queuedBytesLocal ?? (ui.snapshot?.cpu?.inputPending ?? 0)) + (res.queuedBytes || 0);
      updateQueuedLabel();
      toast(`Queued ${res.queuedBytes} byte${res.queuedBytes === 1 ? "" : "s"} at ${res.boundary}; execution not resumed`);
    } catch (e) { toast(e.message, 6000); }
  });
}

function setTerminalExpanded(expanded, { restoreToggle = false } = {}) {
  const panel = $(".terminal-panel");
  const toggle = $("#terminalToggle");
  panel.dataset.terminalCollapsed = String(!expanded);
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.textContent = expanded ? "Hide output" : "Show output";
  if (!expanded && (restoreToggle || $("#terminalForm").contains(document.activeElement))) {
    toggle.focus({ preventScroll: true });
  }
}

function setWorkbenchPane(name, { expandTerminal = false } = {}) {
  const main = document.querySelector("main");
  main.dataset.mobilePane = name;
  const mobile = window.matchMedia("(max-width: 900px)").matches;
  $(".terminal-panel").dataset.mobileSelected = String(mobile && name === "terminal");
  for (const button of $$("#mobilePaneSwitcher [data-pane]")) {
    const selected = button.dataset.pane === name;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  if (name === "cpu" || name === "inspector") {
    const mode = name === "cpu" ? "cpu" : "inspector";
    main.dataset.detailMode = mode;
    $("#detailCpu").classList.toggle("active", mode === "cpu");
    $("#detailCpu").setAttribute("aria-pressed", String(mode === "cpu"));
    $("#detailInspector").classList.toggle("active", mode === "inspector");
    $("#detailInspector").setAttribute("aria-pressed", String(mode === "inspector"));
  }
  if (name === "terminal" && (expandTerminal || mobile)) setTerminalExpanded(true);
}

function setupMobilePaneSwitcher() {
  const bar = $(".topbar");
  let lastPaneFocus = null;
  document.addEventListener("focusin", (event) => {
    if (event.target?.closest?.(".detail-mode-tabs, #terminalToggle, #mobilePaneSwitcher [data-pane]")) lastPaneFocus = event.target;
    else if (event.target !== document.body) lastPaneFocus = null;
  }, true);
  const update = () => document.documentElement.style.setProperty("--topbar-height", `${bar.getBoundingClientRect().height}px`);
  update();
  if (typeof ResizeObserver === "function") new ResizeObserver(update).observe(bar);
  else window.addEventListener("resize", update);
  const breakpoint = window.matchMedia("(max-width: 900px)");
  breakpoint.addEventListener?.("change", (event) => {
    const active = document.activeElement;
    const focusedControl = active?.closest?.(".detail-mode-tabs, #detailFocus, #terminalToggle, #mobilePaneSwitcher [data-pane]") ? active : lastPaneFocus;
    const selected = document.querySelector("main").dataset.mobilePane;
    $(".terminal-panel").dataset.mobileSelected = String(event.matches && selected === "terminal");
    if (event.matches && selected === "terminal") setTerminalExpanded(true);
    if (event.matches && focusedControl?.id === "detailFocus") {
      $(`#mobilePaneSwitcher [data-pane="${selected}"]`)?.focus({ preventScroll: true });
    } else if (event.matches && focusedControl?.closest?.(".detail-mode-tabs")) {
      $(`#mobilePaneSwitcher [data-pane="${document.querySelector("main").dataset.detailMode}"]`)?.focus({ preventScroll: true });
    } else if (event.matches && focusedControl?.id === "terminalToggle") {
      setWorkbenchPane("terminal", { expandTerminal: true });
      $('#mobilePaneSwitcher [data-pane="terminal"]')?.focus({ preventScroll: true });
    } else if (!event.matches && focusedControl?.closest?.("#mobilePaneSwitcher")) {
      const pane = focusedControl.dataset.pane;
      const next = pane === "cpu" || pane === "inspector" ? $(`#detail${pane === "cpu" ? "Cpu" : "Inspector"}`)
        : pane === "terminal" ? $("#terminalToggle") : $("#tabSource");
      next?.focus({ preventScroll: true });
    }
  });
}

function setupDetailFocus() {
  const button = $("#detailFocus");
  button.addEventListener("click", () => {
    setDetailFocus(document.querySelector("main").dataset.detailFocus !== "true");
  });
}

function setDetailFocus(expanded) {
  const main = $("#main");
  const button = $("#detailFocus");
  main.dataset.detailFocus = String(expanded);
  button.setAttribute("aria-pressed", String(expanded));
  button.textContent = expanded ? "Restore split view" : "Expand details";
}

// ------------------------------------------------------------------ guided investigations

function lessonById(id) { return LESSONS.find((l) => l.id === id); }

function lessonStateFor(lessonId, stepId) {
  ui.lessonState[lessonId] ||= {};
  ui.lessonState[lessonId][stepId] ||= { done: false, evidence: null, message: null };
  return ui.lessonState[lessonId][stepId];
}

function invalidateLessonProgress(context = null) {
  ui.lessonEpoch++;
  ui.lessonState = {};
  ui.lessonEvidence = {};
  ui.lastVerifiedStop = null;
  if (!context) ui.courseActionStatus = null;
  if (context?.store) {
    for (const key of Object.keys(context.store)) delete context.store[key];
    ui.lessonEvidence[context.lessonId] = context.store;
    context.epoch = ui.lessonEpoch;
  }
}

function assertLessonActionCurrent(context) {
  if (context.client !== ui.client || context.epoch !== ui.lessonEpoch ||
      context.generation !== ui.client?.generation) {
    throw new Error("Lesson action became stale after reset or worker replacement; restart the lesson action.");
  }
}

function renderGuided(body) {
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Guided investigations" }));
  wrap.append(h("p", { class: "note label-interpretation", text: "Each step has a question, a source link, a bounded action, and a predicate over recorded evidence. A step is complete only when its predicate is satisfied by live evidence; opening a panel never marks it complete. Manual exploration is allowed; return to the last verified stop or restart on divergence." }));
  const sel = h("select", { onchange: (e) => { ui.lessonId = e.target.value; renderGuided(body); } });
  for (const l of LESSONS) {
    const opt = h("option", { value: l.id, text: `${l.id}. ${l.title}` });
    if (ui.lessonId === l.id) opt.selected = true;
    sel.append(opt);
  }
  const returnBtn = h("button", {
    class: "btn small",
    text: "Return to last verified stop",
    onclick: async () => {
      const target = ui.lastVerifiedStop;
      const client = ui.client;
      const epoch = ui.lessonEpoch;
      const generation = client?.generation;
      if (!target || target.epoch !== epoch || target.generation !== generation) {
        ui.lastVerifiedStop = null;
        toast("No verified stop yet; reset or restart cleared stale lesson state");
        return;
      }
      try {
        if (client !== ui.client || epoch !== ui.lessonEpoch || generation !== client.generation) {
          toast("Verified stop expired after reset or worker replacement; restart the lesson");
          return;
        }
        await client.call("seek", { position: target.position });
        if (client !== ui.client || epoch !== ui.lessonEpoch || generation !== client.generation) return;
        ui.outputText.reset();
        await syncOutputFromWorker();
        if (client !== ui.client || epoch !== ui.lessonEpoch || generation !== client.generation) return;
        await refreshSnapshot();
        if (client !== ui.client || epoch !== ui.lessonEpoch || generation !== client.generation) return;
        toast(`Returned to last verified stop ${target.position}`);
      } catch (e) {
        if (client === ui.client && epoch === ui.lessonEpoch && generation === client.generation) toast(e.message, 5000);
      }
    },
  });
  wrap.append(h("div", { class: "field" }, h("label", { text: "Investigation:" }), sel, returnBtn));
  if (!ui.lessonId) ui.lessonId = LESSONS[0].id;
  const lesson = lessonById(ui.lessonId);
  if (!lesson) { body.replaceChildren(wrap); return; }
  wrap.append(h("h4", { text: lesson.title }));
  wrap.append(h("p", { text: lesson.summary }));
  for (const [idx, step] of lesson.steps.entries()) {
    const st = lessonStateFor(lesson.id, step.id);
    const box = h("div", { class: "lesson-step" + (st.done ? " done" : "") + (idx === (ui.lessonState[lesson.id].activeIndex ?? 0) && !st.done ? " active" : "") });
    box.append(h("h4", { text: `${idx + 1}. ${step.title} ${st.done ? "✓ verified" : ""}` }));
    const question = h("p", {}); question.append(glossaryFragment(step.question)); box.append(question);
    if (step.source) {
      box.append(h("p", {}, h("button", { class: "link", text: `source: ${step.source.file}:${step.source.line}`, "data-source-file": step.source.file, "data-source-line": String(step.source.line), onclick: () => { setLayoutMode("explorer"); openSource(step.source.file, step.source.line); } })));
    }
    const actions = h("div", { class: "lesson-actions" });
    for (const action of step.actions || []) {
      const btn = h("button", { class: "btn small", "data-guided-action": "true", disabled: Boolean(ui.lessonActionInFlight), text: action.label, onclick: async () => {
        if (ui.lessonActionInFlight) return;
        ui.lessonState[lesson.id].activeIndex = idx;
        const context = { client: ui.client, generation: ui.client.generation, epoch: ui.lessonEpoch, lessonId: lesson.id };
        const token = Symbol(`${lesson.id}.${step.id}`);
        ui.lessonActionInFlight = token;
        updateLessonActionControls();
        try {
          const actionResult = await runLessonAction(lesson, step, action, context);
          assertLessonActionCurrent(context);
          const current = await verifyLessonStep(lesson, step, context);
          assertLessonActionCurrent(context);
          if (current.done) { if (actionResult?.toast) toast(actionResult.toast, 4000); }
          else toast(`Unmet condition: ${current.message || "the action did not satisfy this step's evidence predicate"}`, 6000);
        } catch (error) {
          if (context.client === ui.client && context.epoch === ui.lessonEpoch && context.generation === ui.client?.generation) toast(`Action failed: ${error.message}`, 6000);
        } finally {
          if (ui.lessonActionInFlight === token) ui.lessonActionInFlight = null;
          updateLessonActionControls();
          if (ui.layoutMode === "explorer" && ui.inspectorTab === "guided") renderGuided($("#inspectorBody"));
          else if (ui.layoutMode === "course") renderCourse({ focus: false });
        }
      }});
      actions.append(btn);
    }
    box.append(actions);
    if (st.message) box.append(h("div", { class: "callout " + (st.done ? "ok" : "warn"), text: st.message }));
    if (st.evidence) {
      const det = h("details", {}, h("summary", { text: "Recorded evidence for this predicate" }));
      det.append(h("pre", { class: "hexdump", text: JSON.stringify(st.evidence, null, 2) }));
      box.append(det);
    }
    const explanation = h("p", { class: "note" }); explanation.append(document.createTextNode("Explanation: "), glossaryFragment(step.explanation)); box.append(explanation);
    wrap.append(box);
  }
  if (lesson.fixture) {
    wrap.append(h("div", { class: "callout warn", text: `Fixture verification: ${lesson.fixture}` }));
  }
  body.replaceChildren(wrap);
}

async function verifyLessonStep(lesson, step, context) {
  assertLessonActionCurrent(context);
  const st = lessonStateFor(lesson.id, step.id);
  let res = await evaluateLessonPredicate(lesson, step);
  assertLessonActionCurrent(context);
  await refreshSnapshot({ refreshInspector: false });
  assertLessonActionCurrent(context);
  if (res.met && res.evidence?.position !== ui.snapshot?.cpu?.position?.cycles) {
    res = { met: false, message: "The current UI stop moved after predicate evaluation; return to the observed boundary or rerun this bounded action.", evidence: { ...(res.evidence || {}), renderedPosition: ui.snapshot?.cpu?.position?.cycles } };
  }
  st.done = !!res.met;
  st.evidence = res.evidence || null;
  st.message = res.met ? "Predicate met by live recorded evidence. " + (res.message || "") : "Unmet predicate: " + (res.message || "required evidence is not present at the current stop. Explore or restart the bounded action.");
  if (st.done) {
    ui.lastVerifiedStop = { position: res.evidence.position, generation: context.generation, epoch: context.epoch, lessonId: lesson.id, stepId: step.id };
    const idx = lesson.steps.indexOf(step);
    ui.lessonState[lesson.id].activeIndex = Math.min(lesson.steps.length - 1, idx + 1);
  }
  return st;
}

async function ensureAtShellPrompt(context = null) {
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 1 });
  const out = await ui.client.call("inspect", { kind: "output" });
  const text = new TextDecoder().decode(hexToBytes(out.bytesHex));
  // Only a prompt at the very end of current output is accepted; a prompt
  // earlier in the transcript may belong to a finished shell session.
  if (text.endsWith("$ ") && snap.cpu.stop?.reason !== "reset") return true;
  // A route may need a pristine shell. Never silently discard a live guest.
  const prompt = ui.layoutMode === "course"
    ? "This question needs the shell prompt. Restart xv6 from a clean disk? This restores the pristine disk, discards current live state and disk changes, clears timeline/history and recorded Course results, and does not restore an earlier checkpoint."
    : "This action needs a shell prompt. Restart the guest and discard its current state/history?";
  if (!confirm(prompt)) {
    const error = new Error("Restart cancelled before reset; xv6 was not changed.");
    error.courseStateUnchanged = true;
    throw error;
  }
  if (context) assertLessonActionCurrent(context);
  invalidateLessonProgress(context);
  const client = ui.client;
  clearCpuChangeBaseline();
  await client.call("reset", { confirmed: true });
  if (context) {
    if (client !== ui.client || context.epoch !== ui.lessonEpoch) throw new Error("Shell preparation was interrupted by reset or worker replacement.");
    context.generation = client.generation;
  }
  ui.outputText.reset(); renderTerminalOutput();
  const res = await client.call("boot", { mode: "shell", budget: 800000000n }, { timeoutMs: 180000 });
  if (context) assertLessonActionCurrent(context);
  await syncOutputFromWorker();
  await refreshSnapshot();
  return !!res.promptSeen;
}

async function currentEcallSnapshot() {
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 10 });
  return snap;
}

function findEcallAddress(imageName, symbolName) {
  const img = ui.meta.userImages[imageName];
  if (!img) return null;
  const s = img.symbols?.[symbolName];
  let candidates = [];
  if (s && s.addr) {
    const start = toBN(s.addr);
    const end = start + BigInt(s.size || 32);
    for (const [addr, entry] of Object.entries(img.disasm || {})) {
      const a = toBN(addr);
      if (a >= start && a < end && entry[1].startsWith("ecall")) candidates.push({ addr: "0x" + a.toString(16), asm: entry[1], numeric: a });
    }
    candidates.sort((a, b) => a.numeric < b.numeric ? -1 : 1);
    if (candidates.length) return { symbol: symbolName, region: { addr: "0x" + start.toString(16), size: s.size }, candidates, chosen: candidates[0] };
  }
  // Fallback: search all ecall instructions after `li a7, 16`? Return all ecalls with line mapping.
  for (const [addr, entry] of Object.entries(img.disasm || {})) {
    if (entry[1].startsWith("ecall")) candidates.push({ addr, asm: entry[1] });
  }
  return candidates.length ? { symbol: symbolName, candidates, chosen: candidates[0] } : null;
}

function lineForSourceText(file, needle, afterLine = 1) {
  const src = ui.meta.sources[file];
  if (!src) return null;
  const lines = src.split("\n");
  for (let i = afterLine - 1; i < lines.length; i++) {
    if (lines[i].includes(needle)) return i + 1;
  }
  return null;
}

async function setBreakpointsAndRun(addresses, runOpts = {}) {
  await ui.client.call("breakpoint", { action: "clear-all" });
  for (const addr of addresses) await ui.client.call("breakpoint", { action: "set", addr });
  return await ui.client.call("run", { budget: runOpts.budget ?? 900000000n, ...runOpts }, { timeoutMs: 180000 });
}

async function withTemporaryBreakpoints(context, addresses, action) {
  assertLessonActionCurrent(context);
  const client = context.client;
  const generation = context.generation;
  const listed = await client.call("breakpoint", { action: "list" });
  const before = new Set((listed.breakpoints || []).map((bp) => "0x" + toBN(bp.addr).toString(16)));
  const added = [];
  try {
    for (const addr of [...new Set(addresses.map((value) => "0x" + toBN(value).toString(16)))]) {
      assertLessonActionCurrent(context);
      if (before.has(addr)) continue;
      await client.call("breakpoint", { action: "set", addr, image: "kernel" });
      added.push(addr);
    }
    assertLessonActionCurrent(context);
    return await action();
  } finally {
    // A reset may invalidate the lesson epoch while this cleanup is pending;
    // still remove our own breakpoints if this is the same live worker.
    if (client === ui.client && client.generation === generation) {
      const cleanupErrors = [];
      for (const addr of added) {
        try { await client.call("breakpoint", { action: "remove", addr }); }
        catch (error) { cleanupErrors.push(`${addr}: ${error.message}`); }
      }
      if (cleanupErrors.length) throw new Error(`Temporary breakpoint cleanup failed (${cleanupErrors.join("; ")}).`);
    }
  }
}

function courseKernelSymbol(name) {
  const symbol = ui.meta?.kernel?.symbols?.[name];
  if (!symbol?.addr) throw new Error(`Matching kernel metadata is missing symbol ${name}.`);
  return { ...symbol, address: toBN(symbol.addr), end: toBN(symbol.addr) + BigInt(symbol.size || 0) };
}

function resolveClockintrStops() {
  const kernel = ui.meta?.kernel;
  const clock = courseKernelSymbol("clockintr");
  const ticks = courseKernelSymbol("ticks");
  const lock = courseKernelSymbol("tickslock");
  const source = String(ui.meta?.sources?.["kernel/trap.c"] || "").split(/\r?\n/);
  const inside = kernel.line_ranges.filter((range) => range.file === "kernel/trap.c" && toBN(range.start) >= clock.address && toBN(range.start) < clock.end);
  const exactLine = (text) => {
    const line = source.findIndex((item) => item.trim() === text) + 1;
    if (!line || !inside.some((range) => range.line === line)) throw new Error(`clockintr source/line metadata did not bind ${text}`);
    return line;
  };
  const instructions = (line) => {
    const ranges = inside.filter((range) => range.line === line);
    return Object.entries(kernel.disasm || {}).map(([addr, words]) => ({ address: toBN(addr), words, text: String(words?.[1] || "") }))
      .filter((item) => ranges.some((range) => item.address >= toBN(range.start) && item.address < toBN(range.end)))
      .sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
  };
  const insnLength = (item) => {
    const encoded = String(item.words?.[0] || "");
    if (encoded.length !== 4 && encoded.length !== 8) throw new Error(`unknown instruction encoding length at 0x${item.address.toString(16)}`);
    return encoded.length === 4 ? 2n : 4n;
  };
  const acquireLine = exactLine("acquire(&tickslock);");
  const ticksLine = exactLine("ticks++;");
  const releaseLine = exactLine("release(&tickslock);");
  const acquireCall = instructions(acquireLine).find((item) => /^jal\s/.test(item.text) && item.text.includes("<acquire>"));
  const releaseCall = instructions(releaseLine).find((item) => /^jal\s/.test(item.text) && item.text.includes("<release>"));
  const ticksInstructions = instructions(ticksLine);
  const ticksPointerResolved = ticksInstructions.some((item) => item.text.includes(`<${ticks.name}>`) || item.text.toLowerCase().includes(`0x${ticks.address.toString(16)}`));
  const tickStores = ticksInstructions.filter((item) => /^sw\s/.test(item.text));
  const tickStore = tickStores.length === 1 && ticksPointerResolved ? tickStores[0] : null;
  if (!acquireCall || !releaseCall || !tickStore) throw new Error("clockintr acquire, ticks pointer/store, or release call was not resolved in matching DWARF line ranges and disassembly");
  const stops = {
    beforeAcquire: acquireCall.address,
    afterAcquire: acquireCall.address + insnLength(acquireCall),
    afterStore: tickStore.address + insnLength(tickStore),
    afterRelease: releaseCall.address + insnLength(releaseCall),
  };
  for (const [label, address] of Object.entries(stops)) {
    if (address < clock.address || address >= clock.end || !kernel.disasm?.["0x" + address.toString(16)]) throw new Error(`resolved ${label} is outside clockintr disassembly`);
  }
  const spinlock = kernel.structs?.spinlock;
  const lockedMember = spinlock?.members?.find((member) => member.name === "locked");
  if (!lockedMember || Number(lockedMember.size) !== 4) throw new Error("target DWARF metadata is missing the 32-bit spinlock.locked layout");
  return { stops, clock, ticks, lock, lockedOffset: BigInt(lockedMember.offset), lines: { acquireLine, ticksLine, releaseLine }, encodings: { acquire: acquireCall.text, store: tickStore.text, release: releaseCall.text } };
}

async function readCoursePhysicalU32(context, address) {
  assertLessonActionCurrent(context);
  const result = await context.client.call("inspect", { kind: "memory", memKind: "physical", pa: "0x" + toBN(address).toString(16), length: 4 });
  assertLessonActionCurrent(context);
  if (!result.available || !/^[0-9a-f]{8}$/i.test(result.bytesHex || "")) throw new Error(`Read-only physical memory sample unavailable at 0x${toBN(address).toString(16)}`);
  const hex = result.bytesHex;
  return Number.parseInt(hex.slice(6, 8) + hex.slice(4, 6) + hex.slice(2, 4) + hex.slice(0, 2), 16);
}

async function runToCourseBreakpoint(context, expectedAddress, budget = 200000000n) {
  assertLessonActionCurrent(context);
  const stop = await context.client.call("run", { budget }, { timeoutMs: 180000 });
  assertLessonActionCurrent(context);
  const cpu = await context.client.call("inspect", { kind: "cpu" });
  assertLessonActionCurrent(context);
  const pc = toBN(cpu.pc);
  if (stop.reason !== "breakpoint" || pc !== expectedAddress) throw new Error(`Expected verified temporary stop at 0x${expectedAddress.toString(16)}; observed ${stop.reason} at 0x${pc.toString(16)}. Restart explicitly if prerequisites diverged.`);
  return { stop, cpu };
}

async function resetCourseGuestToShell(context, confirmationText) {
  const client = context.client;
  const listed = await client.call("breakpoint", { action: "list" });
  assertLessonActionCurrent(context);
  const savedBreakpoints = listed.breakpoints || [];
  if (savedBreakpoints.some((bp) => bp.enabled === false)) throw new Error("Cannot safely preserve a disabled user breakpoint across a clean boot; enable/remove it first.");
  if (!confirm(`${confirmationText} Reset xv6 from a clean disk? This restores the pristine disk, discards current live state and disk changes, clears timeline/history and recorded Course results, and does not restore an earlier checkpoint. Existing breakpoints will be restored.`)) {
    const error = new Error("Clean boot cancelled before reset; xv6 was not changed.");
    error.courseStateUnchanged = true;
    throw error;
  }
  await doResetFromUI(true, context);
  const generation = context.generation;
  let bootError = null;
  try {
    const boot = await client.call("boot", { mode: "shell", budget: 800000000n }, { timeoutMs: 180000 });
    assertLessonActionCurrent(context);
    if (!boot.promptSeen) bootError = new Error("Clean boot did not reach the shell prompt; existing breakpoints were restored.");
  } catch (error) {
    bootError = error;
  } finally {
    // Restore only into the same still-valid guest; a worker replacement or
    // subsequent reset owns its own breakpoint state.
    if (client === ui.client && client.generation === generation) {
      for (const bp of savedBreakpoints) {
        const source = /^(.+):(\d+)$/.exec(bp.source || "");
        await client.call("breakpoint", { action: "set", addr: bp.addr, image: bp.image || undefined, ...(source ? { file: source[1], line: Number(source[2]) } : {}) });
      }
      const restored = await client.call("breakpoint", { action: "list" });
      const normalize = (bp) => ({ addr: "0x" + toBN(bp.addr).toString(16), image: bp.image || null, source: bp.source || null, enabled: bp.enabled !== false });
      const expected = savedBreakpoints.map(normalize).sort((a, b) => a.addr.localeCompare(b.addr));
      const actual = (restored.breakpoints || []).map(normalize).sort((a, b) => a.addr.localeCompare(b.addr));
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Pre-existing breakpoints were not restored with matching address, image, source, and enabled state.");
    }
  }
  if (bootError) throw bootError;
  assertLessonActionCurrent(context);
  await syncOutputFromWorker();
  await refreshSnapshot();
}

async function observeF51(context, store, id) {
  await resetCourseGuestToShell(context, "Chapter 5 needs a clean boot to the shell before capturing fresh UART input.");
  const uart = courseKernelSymbol("uartintr");
  const eventResult = await context.client.call("inspect", { kind: "events", limit: 1 });
  assertLessonActionCurrent(context);
  const cursor = eventResult.retainedRange?.lastSeq ?? eventResult.events?.at(-1)?.seq ?? "0x0";
  await withTemporaryBreakpoints(context, [uart.address], async () => {
    if (ui.snapshot?.checkpoints?.browsing) {
      if (!confirm("Queue this newline from history and branch, abandoning the old future?")) throw new Error("Branch cancelled before queueing; no input was sent.");
      await context.client.call("branch", {});
    }
    const queued = await context.client.call("input", { text: "\n" });
    assertLessonActionCurrent(context);
    const { stop, cpu } = await runToCourseBreakpoint(context, uart.address);
    const fresh = await context.client.call("inspect", { kind: "events", sinceSeq: cursor, limit: 2000 });
    assertLessonActionCurrent(context);
    const events = (fresh.events || []).filter((event) => toBN(event.seq || "0x0") > toBN(cursor));
    const rx = events.find((event) => event.kind === "uart_rx" && Number(event.byte) === 10);
    const scause = cpu.csrs?.scause;
    store[id] = { cursor, queued, stop, uartPc: cpu.pc, scause: { raw: scause?.raw, name: scause?.name, interrupt: scause?.interrupt, code: scause?.code }, rx, events: events.map((event) => ({ seq: event.seq, kind: event.kind, byte: event.byte, before: event.before, after: event.after, cause: event.code ?? event.cause })) , position: cpu.position.cycles };
  });
}

async function observeF52(context, store, id) {
  const prior = store["F5.F51"];
  if (!prior?.rx || prior.scause?.code !== 9 || toBN(prior.uartPc) !== courseKernelSymbol("uartintr").address) throw new Error("Chapter 5 question 1 live UART evidence is missing; restart the route.");
  const cpuBefore = await context.client.call("inspect", { kind: "cpu" });
  assertLessonActionCurrent(context);
  if (toBN(cpuBefore.pc) !== toBN(prior.uartPc) || cpuBefore.position.cycles !== prior.position) throw new Error("Guest moved since the verified F51 uartintr stop; restart Chapter 5 to capture a fresh newline.");
  const consoleintr = courseKernelSymbol("consoleintr");
  await withTemporaryBreakpoints(context, [consoleintr.address], async () => {
    const { stop, cpu } = await runToCourseBreakpoint(context, consoleintr.address);
    const a0 = toBN(cpu.registers.find((register) => register.abi === "a0")?.value || "0x0");
    store[id] = { stop, pc: cpu.pc, a0: "0x" + a0.toString(16), a0Decimal: Number(a0), scause: cpu.csrs?.scause, position: cpu.position.cycles };
  });
}

async function observeF61(context, store, id) {
  await resetCourseGuestToShell(context, "Chapter 6 needs a clean boot to the shell for a fresh single-hart lock observation.");
  const resolved = resolveClockintrStops();
  const addresses = [resolved.stops.beforeAcquire, resolved.stops.afterAcquire, resolved.stops.afterStore];
  const samples = {};
  await withTemporaryBreakpoints(context, addresses, async () => {
    for (const label of ["beforeAcquire", "afterAcquire", "afterStore"]) {
      const target = resolved.stops[label];
      const { stop, cpu } = await runToCourseBreakpoint(context, target);
      const ticks = await readCoursePhysicalU32(context, resolved.ticks.address);
      const locked = await readCoursePhysicalU32(context, resolved.lock.address + resolved.lockedOffset);
      samples[label] = { pc: cpu.pc, position: cpu.position.cycles, stop: stop.reason, ticks, locked };
    }
  });
  store[id] = { resolved: { clockintr: "0x" + resolved.clock.address.toString(16), ticks: "0x" + resolved.ticks.address.toString(16), tickslock: "0x" + resolved.lock.address.toString(16), lockedOffset: "0x" + resolved.lockedOffset.toString(16), lines: resolved.lines, disassembly: resolved.encodings, stops: Object.fromEntries(Object.entries(resolved.stops).map(([name, addr]) => [name, "0x" + addr.toString(16)])) }, samples };
}

async function observeF62(context, store, id) {
  const critical = store["F6.F61"];
  if (!critical?.samples?.afterStore || !critical.resolved?.stops?.afterRelease) throw new Error("Chapter 6 acquire/store evidence is missing; restart the route.");
  const expectedStart = toBN(critical.samples.afterStore.pc);
  const cpuBefore = await context.client.call("inspect", { kind: "cpu" });
  assertLessonActionCurrent(context);
  if (toBN(cpuBefore.pc) !== expectedStart || cpuBefore.position.cycles !== critical.samples.afterStore.position) throw new Error("Guest moved since the verified after-store stop; explicitly restart Chapter 6.");
  const target = toBN(critical.resolved.stops.afterRelease);
  await withTemporaryBreakpoints(context, [target], async () => {
    const { stop, cpu } = await runToCourseBreakpoint(context, target);
    const ticks = await readCoursePhysicalU32(context, toBN(critical.resolved.ticks));
    const locked = await readCoursePhysicalU32(context, toBN(critical.resolved.tickslock) + toBN(critical.resolved.lockedOffset));
    store[id] = { pc: cpu.pc, position: cpu.position.cycles, stop: stop.reason, ticks, locked };
  });
}

async function runLessonAction(lesson, step, action, context) {
  assertLessonActionCurrent(context);
  const id = `${lesson.id}.${step.id}`;
  const store = (ui.lessonEvidence[lesson.id] ||= {});
  context.lessonId = lesson.id;
  context.store = store;
  const actions = actionHandlers;
  if (!actions[action.kind]) throw new Error(`unsupported lesson action ${action.kind}`);
  const res = await actions[action.kind]({ lesson, step, action, store, id, context });
  assertLessonActionCurrent(context);
  await syncOutputFromWorker();
  assertLessonActionCurrent(context);
  return res || {};
}

const actionHandlers = {
  async observeF51({ store, id, context }) {
    await observeF51(context, store, id);
    await refreshSnapshot();
    return { toast: "Observed fresh UART input at uartintr" };
  },
  async observeF52({ store, id, context }) {
    await observeF52(context, store, id);
    await refreshSnapshot();
    return { toast: "Observed the received byte at consoleintr" };
  },
  async observeF61({ store, id, context }) {
    await observeF61(context, store, id);
    await refreshSnapshot();
    return { toast: "Observed tickslock across acquire and tick update" };
  },
  async observeF62({ store, id, context }) {
    await observeF62(context, store, id);
    await refreshSnapshot();
    return { toast: "Observed tickslock released after the same update" };
  },
  async resetEntry({ context }) {
    await doResetFromUI(true, context);
    return { toast: "Paused at _entry" };
  },
  async runToBreakpoint({ action, store, id }) {
    const res = await setBreakpointsAndRun(action.addresses || [], { budget: action.budget ?? 900000000n });
    await refreshSnapshot();
    store[id] = { stop: res, addresses: action.addresses || [] };
    return {};
  },
  async runToSymbol({ action, store, id }) {
    const sym = ui.meta.kernel.symbols[action.symbol] || ui.meta.userImages[action.image]?.symbols?.[action.symbol];
    if (!sym) throw new Error(`symbol ${action.symbol} not found`);
    const addr = "0x" + BigInt(sym.addr).toString(16);
    const bpImage = action.image || "kernel";
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr, image: bpImage });
    const res = await ui.client.call("run", { budget: action.budget ?? 900000000n }, { timeoutMs: 180000 });
    const snapshot = await refreshSnapshot();
    store[id] = { symbol: action.symbol, addr, stop: res, snapshot };
    return {};
  },
  async runToOutput({ action, store, id }) {
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { clear: true });
    const res = await ui.client.call("run", { budget: action.budget ?? 50000000n, untilOutput: action.untilOutput }, { timeoutMs: 180000 });
    await refreshSnapshot();
    store[id] = { stop: res, untilOutput: action.untilOutput };
    return {};
  },
  async sendInput({ action, store, id }) {
    const text = typeof action.text === "function" ? action.text({ store }) : action.text;
    const res = await ui.client.call("input", { text, confirmBranch: false });
    store[id] = { input: text, queued: res };
    return {};
  },
  async stepOnce({ action, store, id }) {
    const res = await ui.client.call("step", { count: action.count || 1 });
    await refreshSnapshot();
    store[id] = { step: res };
    return {};
  },
  async clearAndRunOutput({ action, store, id }) {
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { clear: true });
    const res = await ui.client.call("run", { budget: action.budget ?? 100000000n, untilOutput: action.untilOutput }, { timeoutMs: 180000 });
    const snapshot = await refreshSnapshot();
    const output = await ui.client.call("inspect", { kind: "output" });
    const eventResult = await ui.client.call("inspect", { kind: "events", limit: 800 });
    store[id] = { stop: res, snapshot, outputBytesHex: output.bytesHex || "", syscallEvents: eventResult.events.filter((e) => e.kind === "ecall") };
    return {};
  },
  async observeA1({ store, id, context }) {
    await doResetFromUI(true, context);
    const entry = await ui.client.call("inspect", { kind: "cpu" });
    const startSym = ui.meta.kernel.symbols.start;
    if (!startSym) throw new Error("kernel symbol start is unavailable");
    const startAddr = "0x" + BigInt(startSym.addr).toString(16);
    const stop = await setBreakpointsAndRun([startAddr], { budget: 1000000n });
    const snapshot = await refreshSnapshot();
    store[id] = {
      entry: { pc: entry.pc, privilege: entry.privilege, satp: entry.csrs.satp, position: entry.position },
      start: { addr: startAddr, pc: snapshot.cpu.pc, privilege: snapshot.cpu.privilege, satp: snapshot.cpu.csrs.satp, position: snapshot.cpu.position, stop },
    };
    return { toast: "Observed _entry and start in M-mode" };
  },
  async traceA4({ action, store, id }) {
    const stopAt = async symbol => {
      const sym = ui.meta.kernel.symbols[symbol];
      if (!sym) throw new Error(`kernel symbol ${symbol} is unavailable`);
      const addr = "0x" + BigInt(sym.addr).toString(16);
      await ui.client.call("breakpoint", { action: "clear-all" });
      await ui.client.call("breakpoint", { action: "set", addr, image: "kernel" });
      const stop = await ui.client.call("run", { budget: action.budget ?? 900000000n }, { timeoutMs: 180000 });
      const snapshot = await refreshSnapshot({ refreshInspector: false });
      const current = snapshot.processes.active.find(p => p.ownedByHart0) || null;
      return { symbol, addr, pc: snapshot.cpu.pc, privilege: snapshot.cpu.privilege, tick: snapshot.cpu.position.cycles, stop, current };
    };
    const userinit = await stopAt("userinit");
    const firstSwtch = await stopAt("swtch");
    const forkret = await stopAt("forkret");
    store[id] = { userinit, firstSwtch, forkret };
    return { toast: "Observed userinit, first swtch, and forkret" };
  },
  async traceA5({ action, store, id }) {
    const stopAt = async (symbol, addrOverride = null, image = "kernel") => {
      const sym = ui.meta.kernel.symbols[symbol];
      const addr = addrOverride || (sym ? "0x" + BigInt(sym.addr).toString(16) : null);
      if (!addr) throw new Error(`kernel symbol ${symbol} is unavailable`);
      await ui.client.call("breakpoint", { action: "clear-all" });
      await ui.client.call("breakpoint", { action: "set", addr, ...(image ? { image } : {}) });
      const stop = await ui.client.call("run", { budget: action.budget ?? 50000000n }, { timeoutMs: 120000 });
      const snapshot = await refreshSnapshot({ refreshInspector: false });
      return { symbol, addr, stop, pc: snapshot.cpu.pc, privilege: snapshot.cpu.privilege, tick: snapshot.cpu.position.cycles, cpu: snapshot.cpu, current: snapshot.processes.active.find(p => p.ownedByHart0) || null };
    };
    const kexec = await stopAt("kexec");
    const kexecRegs = Object.fromEntries(kexec.cpu.registers.map(r => [r.abi, r.value]));
    let pathBytesHex = "";
    try {
      const pathRead = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: kexecRegs.a0, length: 6, rootKind: "kernel", priv: "S" });
      pathBytesHex = pathRead.bytesHex || "";
    } catch {}
    kexec.pathPointer = kexecRegs.a0;
    kexec.pathBytesHex = pathBytesHex;
    const prepareReturn = await stopAt("prepare_return");
    const trampoline = ui.meta.kernel.symbols.trampoline;
    const userret = ui.meta.kernel.symbols.userret;
    if (!trampoline || !userret) throw new Error("trampoline/userret symbols are unavailable");
    const userretAlias = "0x" + (0x3ffffff000n + BigInt(userret.addr) - BigInt(trampoline.addr)).toString(16);
    const userretStop = await stopAt("userret", userretAlias, null);
    const entry = "0x" + BigInt(ui.meta.userImages.init.entry).toString(16);
    const initEntry = await stopAt("init-entry", entry, "init");
    const eventResult = await ui.client.call("inspect", { kind: "events", limit: 800 });
    const sret = eventResult.events.filter(e => e.kind === "trap_return" && e.toPriv === 0 && e.target === entry).at(-1) || null;
    store[id] = { kexec, prepareReturn, userret: userretStop, initEntry, sret };
    return { toast: `Observed kexec(/init), userret, and sret to init ${entry}` };
  },
  async prepareB2({ action, store, id, context }) {
    // B: submit echo hello and stop at echo entry
    const atShell = await ensureAtShellPrompt(context);
    const snapBefore = await ui.client.call("inspect", { kind: "processes" });
    const sh = snapBefore.active.find((p) => p.name === "sh");
    store.shellPid = sh?.pid ?? null;
    const img = ui.meta.userImages.echo;
    const entry = "0x" + BigInt(img.entry).toString(16);
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: entry, image: "echo" });
    await ui.client.call("input", { text: "echo hello\n" });
    const res = await ui.client.call("run", { budget: 20000000n }, { timeoutMs: 120000 });
    await refreshSnapshot();
    store[id] = { shellPid: sh?.pid ?? null, echoEntry: entry, stop: res };
    return { toast: "Stopped at echo entry" };
  },
  async prepareB3({ action, store, id }) {
    // Stop before echo write stub ecall
    const img = ui.meta.userImages.echo;
    const info = findEcallAddress("echo", "write");
    if (!info?.chosen) throw new Error("could not locate write ecall in echo image");
    const ecallAddr = info.chosen.addr;
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: ecallAddr, image: "echo" });
    const res = await ui.client.call("run", { budget: 10000000n }, { timeoutMs: 60000 });
    await refreshSnapshot();
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    const regs = Object.fromEntries(cpu.registers.map((r) => [r.abi, r.value]));
    const memory = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: regs.a1, length: 5, rootKind: "process", priv: "U" });
    const userStage = { observed: !!memory.bytesHex, bytesHex: memory.bytesHex || "", point: `process VA ${regs.a1}`, pc: cpu.pc, tick: cpu.position.cycles, seq: null, pid: cpu.currentProcess?.pid ?? null, va: regs.a1 };
    store.echoEcall = ecallAddr;
    store[id] = { ecallAddr, candidates: info.candidates, stop: res, registers: { a7: regs.a7, a0: regs.a0, a1: regs.a1, a2: regs.a2 }, userStage };
    return { toast: `Stopped before write ecall at ${ecallAddr}` };
  },
  async stepIntoEcall({ action, store, id }) {
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    const ecallPc = cpu.pc;
    const res = await ui.client.call("step", { count: 1 });
    await refreshSnapshot();
    store.echoEcall = ecallPc;
    store.b3aEcall = ecallPc;
    store[id] = { fromPc: ecallPc, step: res };
    return { toast: "Stepped into trap entry" };
  },
  async runToUsertrapIncrement({ action, store, id }) {
    // Find the line `p->trapframe->epc += 4;` in kernel/trap.c and break there.
    const src = ui.meta.sources["kernel/trap.c"] || "";
    const lines = src.split("\n");
    const incIdx = lines.findIndex((l) => l.includes("trapframe->epc += 4"));
    if (incIdx < 0) throw new Error("could not find epc increment line in trap.c");
    const incLine = incIdx + 1;
    const incRanges = ui.meta.kernel.line_ranges.filter((r) => r.file === "kernel/trap.c" && r.line === incLine);
    if (!incRanges.length) throw new Error("no mapped range for trap.c epc increment line");
    const incEnd = BigInt(Math.max(...incRanges.map((r) => r.end)));
    const nextRange = ui.meta.kernel.line_ranges
      .filter((r) => r.file === "kernel/trap.c" && r.line > incLine && BigInt(r.start) >= incEnd)
      .sort((a, b) => BigInt(a.start) < BigInt(b.start) ? -1 : 1)[0];
    if (!nextRange) throw new Error("no mapped instruction after epc increment line");
    const lineNo = nextRange.line;
    const addr = "0x" + BigInt(nextRange.start).toString(16);
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr, image: "kernel" });
    const res = await ui.client.call("run", { budget: 5000000n }, { timeoutMs: 60000 });
    await refreshSnapshot();
    store[id] = { lineNo, addr, stop: res };
    return { toast: "Stopped at usertrap epc increment" };
  },
  async traceWritePath({ action, store, id }) {
    // Trace sys_write -> filewrite -> consolewrite -> uartwrite and return PC
    const ecall = toBN(store.echoEcall || "0x0");
    const returnPc = "0x" + (ecall + 4n).toString(16);
    const symbols = ["syscall", "sys_write", "filewrite", "consolewrite", "uartwrite"];
    const bps = [];
    const addrs = new Map();
    for (const s of symbols) {
      const sym = ui.meta.kernel.symbols[s];
      if (!sym) continue;
      const addr = "0x" + BigInt(sym.addr).toString(16);
      bps.push({ name: s, addr });
      addrs.set(addr, s);
    }
    addrs.set(returnPc, "__return__");
    bps.push({ name: "__return__", addr: returnPc });
    await ui.client.call("breakpoint", { action: "clear-all" });
    for (const b of bps) await ui.client.call("breakpoint", { action: "set", addr: b.addr, image: b.name === "__return__" ? "echo" : "kernel" });
    await ui.client.call("trapFilter", { clear: true });
    const visited = [];
    const beforeOutput = await ui.client.call("inspect", { kind: "output" });
    const beforeEvents = await ui.client.call("inspect", { kind: "events", limit: 800 });
    const eventCursor = beforeEvents.retainedRange?.lastSeq || "0x0";
    let kernelStage = null;
    const activeBps = new Set(bps.map((b) => b.addr));
    let last = null;
    for (let i = 0; i < 60; i++) {
      const res = await ui.client.call("run", { budget: 10000000n }, { timeoutMs: 120000 });
      last = res;
      if (res.reason === "breakpoint") {
        const cpuNow = await ui.client.call("inspect", { kind: "cpu" });
        const pc = cpuNow.pc;
        const name = addrs.get(pc) || `breakpoint(${pc})`;
        visited.push({ name, pc, tick: cpuNow.position?.cycles || null });
        if (name === "uartwrite" && !kernelStage) {
          const regsNow = Object.fromEntries(cpuNow.registers.map((r) => [r.abi, r.value]));
          try {
            const n = Math.max(0, Math.min(5, Number(BigInt(regsNow.a1 || "0x0"))));
            const mem = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: regsNow.a0, length: n, rootKind: "kernel", priv: "S" });
            const txStopEvents = await ui.client.call("inspect", { kind: "events", limit: 800 });
            const bpEvent = txStopEvents.events.filter((e) => e.kind === "breakpoint" && e.pc === pc).at(-1);
            kernelStage = { observed: !!mem.bytesHex, bytesHex: mem.bytesHex || "", point: `kernel virtual RAM at uartwrite(a0=${regsNow.a0}, a1=${regsNow.a1})`, pc, tick: cpuNow.position?.cycles || null, seq: bpEvent?.seq || null, address: regsNow.a0 };
          } catch (e) { kernelStage = { observed: false, bytesHex: "", gap: `Kernel buffer read unavailable at uartwrite entry: ${e.message}`, pc, tick: cpuNow.position?.cycles || null }; }
        }
        if (name === "__return__") break;
        // remove hit breakpoint so we continue past it
        await ui.client.call("breakpoint", { action: "remove", addr: pc });
        activeBps.delete(pc);
        continue;
      }
      if (res.reason !== "budget") break;
    }
    await ui.client.call("breakpoint", { action: "clear-all" });
    await refreshSnapshot();
    const afterOutput = await ui.client.call("inspect", { kind: "output" });
    const afterEvents = await ui.client.call("inspect", { kind: "events", limit: 800 });
    const afterHex = afterOutput.bytesHex || "";
    const beforeHex = beforeOutput.bytesHex || "";
    const outputDeltaHex = afterHex.startsWith(beforeHex) ? afterHex.slice(beforeHex.length) : "";
    const uartEvents = afterEvents.events.filter((e) => e.kind === "uart_tx" && BigInt(e.seq || "0x0") > BigInt(eventCursor));
    const helloEvents = uartEvents.slice(-5);
    const uartHex = bytesToHex(helloEvents.map((e) => Number(e.byte)));
    const terminalHex = outputDeltaHex.includes("68656c6c6f") ? "68656c6c6f" : "";
    const b2 = store["B.B2"];
    const journey = {
      stages: {
        "user-buffer": b2?.userStage || { observed: false, gap: "B2 user-buffer read not retained." },
        "kernel-copy": kernelStage || { observed: false, gap: "No readable uartwrite buffer was observed." },
        "uart-tx": { observed: helloEvents.length === 5, bytesHex: uartHex, point: "five UART_TX event bytes", pc: helloEvents.at(-1)?.pc || null, tick: helloEvents.at(-1)?.after || null, seq: helloEvents.map((e) => e.seq).join(", ") || null },
        "terminal-output": { observed: !!terminalHex, bytesHex: terminalHex, point: "output inspect delta after B4", pc: returnPc, tick: last?.position?.cycles || null, seq: null },
      },
      eventCursor, outputBeforeHex: beforeHex, outputAfterHex: afterHex, outputDeltaHex,
    };
    ui.byteJourney = journey;
    store[id] = { returnPc, visited, stop: last, byteJourney: journey };
    store.b4ReturnPc = returnPc;
    return { toast: `Traced ${visited.map((v) => v.name).join(" → ")}` };
  },
  async prepareB5({ action, store, id }) {
    const res = await ui.client.call("seek", { position: action.target({ store }) });
    if (!res.ok) throw new Error(res.error?.detail || "seek failed");
    store.echoEcall = action.target({ store });
    await syncOutputFromWorker();
    await refreshSnapshot();
    store[id] = { seek: res };
    return { toast: `Restored ${res.stop.position.cycles}; replay verified ${res.restored.verified.join(", ")}` };
  },
  async replayWrite({ action, store, id }) {
    const returnPc = store.b4ReturnPc;
    if (!returnPc) throw new Error("no recorded return PC from step B4");
    const before = await ui.client.call("inspect", { kind: "events", limit: 400 });
    const uartBefore = before.events.filter((e) => e.kind === "uart_tx").map((e) => e.byte);
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: returnPc, image: "echo" });
    const res = await ui.client.call("run", { budget: 5000000n, confirmBranch: true }, { timeoutMs: 60000 });
    await refreshSnapshot();
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    store[id] = { returnPc, stop: res, a0: cpu.registers[10].value, position: cpu.position };
    return { toast: "Replayed write to return PC" };
  },
  async prepareC1({ action, store, id, context }) {
    const manifest = await fetch("./assets/manifest.json", { cache: "no-store" }).then((r) => {
      if (!r.ok) throw new Error(`Fixture gate unavailable (HTTP ${r.status}); rebuild assets and restart.`);
      return r.json();
    });
    const fixture = manifest.nativeFixture;
    const actualBuild = ui.meta.buildId || manifest.buildId;
    if (!fixture || fixture.passed !== true || fixture.status !== "passed" ||
        fixture.buildId !== manifest.buildId || actualBuild !== manifest.buildId ||
        fixture.kernelSha256 !== manifest.artifacts?.kernel?.sha256 ||
        fixture.diskSha256 !== manifest.artifacts?.disk?.sha256 ||
        !fixture.log || !fixture.logSha256) {
      throw new Error("Native lazy_alloc fixture is absent, failed, or stale for these artifacts. Rebuild and verify native QEMU evidence, then restart the lesson.");
    }
    const digest = async (buf) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map(x => x.toString(16).padStart(2, "0")).join("");
    const [kernel, disk, log] = await Promise.all([
      fetch("./assets/kernel.bin", { cache: "no-store" }).then(r => { if (!r.ok) throw Error("kernel artifact missing"); return r.arrayBuffer(); }),
      fetch("./assets/fs.img", { cache: "no-store" }).then(r => { if (!r.ok) throw Error("disk artifact missing"); return r.arrayBuffer(); }),
      fetch(`./${fixture.log}`, { cache: "no-store" }).then(r => { if (!r.ok) throw Error("native fixture log missing"); return r.arrayBuffer(); }),
    ]);
    if (await digest(kernel) !== fixture.kernelSha256 || await digest(disk) !== fixture.diskSha256 || await digest(log) !== fixture.logSha256) {
      throw new Error("Native lazy_alloc fixture digest mismatch (stale/corrupt evidence). Rebuild and restart.");
    }
    const ok = await ensureAtShellPrompt(context);
    store.c1ShellReady = ok;
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { addr: fixture.referenceFault.sepc, image: "usertests" });
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("input", { text: "usertests lazy_alloc\n" });
    const attempt = await ui.client.call("run", { budget: 2000000000n }, { timeoutMs: 240000 });
    if (attempt.reason !== "breakpoint") throw new Error(`Expected fixture store breakpoint; got ${attempt.reason}. Restart from a clean shell.`);
    const atStore = await ui.client.call("inspect", { kind: "cpu" });
    if (atStore.pc !== fixture.referenceFault.sepc) throw new Error("Stopped at a different instruction than the verified native fixture; restart.");
    const beforeWalk = await ui.client.call("inspect", { kind: "walk", va: fixture.referenceFault.stval, access: "write", priv: "U" });
    if (beforeWalk.walk?.status === "ok" || beforeWalk.walk?.levels?.at(-1)?.flags?.V) throw new Error("Fixture page was already mapped; restart from pristine guest.");
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { cause: 15, privMask: 1 });
    const res = await ui.client.call("run", { budget: 2000000000n }, { timeoutMs: 240000 });
    await refreshSnapshot();
    store[id] = { stop: res };
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    if (res.reason !== "trap_filter" || cpu.csrs.scause.code !== 15 || cpu.csrs.sepc.raw !== fixture.referenceFault.sepc || cpu.csrs.stval.raw !== fixture.referenceFault.stval) {
      throw new Error(`Native fixture gate passed, but live guest did not match its store fault (stop=${res.reason}). Explicitly reset and restart.`);
    }
    store.c1FaultVa = cpu.csrs.stval.raw;
    store.c1FaultPc = cpu.csrs.sepc.raw;
    store.c1Pid = cpu.currentProcess?.pid;
    store.c1BeforeWalk = beforeWalk.walk;
    store.c1ReferenceBuild = fixture.buildId;
    store.c1OriginalRegisters = atStore.registers.map(r => [r.abi, r.value]);
    store.c1OriginalPid = atStore.currentProcess?.pid;
    return { toast: `Verified native fixture ${fixture.buildId.slice(0, 12)}; stopped at live store fault` };
  },
  async continueC2({ action, store, id }) {
    if (!store.c1FaultPc || !store.c1Pid) throw new Error("No verified C1 evidence. Restart investigation C.");
    const vmfault = ui.meta.kernel.symbols.vmfault;
    if (!vmfault?.addr) throw new Error("vmfault symbol missing from matching build metadata; rebuild and restart C.");
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    const vmfaultEntry = `0x${BigInt(vmfault.addr).toString(16)}`;
    await ui.client.call("breakpoint", { addr: vmfaultEntry, image: "kernel" });
    const entryStop = await ui.client.call("run", { budget: 2000000000n }, { timeoutMs: 240000 });
    const entryCpu = await ui.client.call("inspect", { kind: "cpu" });
    const returnPc = entryCpu.registers.find(r => r.abi === "ra")?.value;
    if (entryStop.reason !== "breakpoint" || entryCpu.pc !== vmfaultEntry || entryCpu.currentProcess?.pid !== store.c1Pid || !returnPc) {
      throw new Error(`Did not reach vmfault entry in the faulting process (stop=${entryStop.reason}); reset and restart C.`);
    }
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { addr: returnPc, image: "kernel" });
    const returnStop = await ui.client.call("run", { budget: 2000000000n }, { timeoutMs: 240000 });
    const returnedCpu = await ui.client.call("inspect", { kind: "cpu" });
    if (returnStop.reason !== "breakpoint" || returnedCpu.pc !== returnPc || returnedCpu.currentProcess?.pid !== store.c1Pid) {
      throw new Error(`vmfault return boundary not observed in same process (stop=${returnStop.reason}); reset and restart C.`);
    }
    const pa = returnedCpu.registers.find(r => r.abi === "a0")?.value;
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { addr: store.c1FaultPc, image: "usertests" });
    const res = await ui.client.call("run", { budget: 2000000000n }, { timeoutMs: 240000 });
    await refreshSnapshot();
    if (res.reason !== "breakpoint") throw new Error(`Retry breakpoint not reached (stop=${res.reason}); restart from C1.`);
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    const walk = await ui.client.call("inspect", { kind: "walk", va: store.c1FaultVa, access: "write", priv: "U" });
    const original = store.c1OriginalRegisters;
    const regs = cpu.registers.map(r => [r.abi, r.value]);
    if (cpu.pc !== store.c1FaultPc || cpu.currentProcess?.pid !== store.c1OriginalPid ||
        cpu.currentProcess?.pid !== store.c1Pid || walk.walk?.status !== "ok" ||
        JSON.stringify(regs) !== JSON.stringify(original) || walk.walk.physicalPage !== pa) {
      throw new Error("Retry differs from original process/registers or vmfault returned PA does not match installed page; reset and restart C.");
    }
    const step = await ui.client.call("step");
    const mem = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: store.c1FaultVa, length: 8, priv: "U" });
    const val = BigInt(`0x${(mem.bytesHex.match(/../g) || []).slice(0, 8).reverse().join("")}`).toString(16);
    const a5 = cpu.registers.find(r => r.abi === "a5")?.value;
    if (step.reason !== "retired" || val !== BigInt(a5).toString(16)) throw new Error("Retried store did not retire with its original a5 value; restart investigation C.");
    store[id] = { stop: res, pid: cpu.currentProcess.pid, pc: cpu.pc, registers: regs, walk: walk.walk, step, stored: `0x${val}`,
      storedBytesHex: mem.bytesHex, originalRegisters: original,
      vmfault: { entry: vmfaultEntry, entryRa: returnPc, returnPc: returnedCpu.pc, returnA0: pa, returnStop, entryStop } };
    return { toast: "vmfault returned its mapped PA; original process/registers retried and store retired" };
  },
  async finishC3({ action, store, id }) {
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    const res = await ui.client.call("run", { budget: 500000000n, untilOutput: "test lazy_alloc: OK", confirmBranch: true }, { timeoutMs: 240000 });
    if (!(await outputTextLive()).includes("test lazy_alloc: OK")) {
      await ui.client.call("run", { budget: 500000000n, untilOutput: "test lazy_alloc: OK", confirmBranch: true }, { timeoutMs: 240000 });
    }
    await refreshSnapshot();
    store[id] = { stop: res };
    return {};
  },
  async compareC4({ action, store, id, context }) {
    const ready = await ensureAtShellPrompt(context);
    if (!ready) throw new Error("Could not reach a real shell prompt; reset and restart investigation C.");
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("input", { text: "usertests MAXVAplus\n" });
    const before = await outputTextLive();
    await ui.client.call("trapFilter", { cause: 15, privMask: 1 });
    const faultStop = await ui.client.call("run", { budget: 10000000000n }, { timeoutMs: 600000 });
    const faultCpu = await ui.client.call("inspect", { kind: "cpu" });
    // This fork's Sv39 MAXVA is 1 << 38 (the ABI summary field has a
    // historical value that is too small for this architectural boundary).
    const maxva = `0x${(1n << 38n).toString(16)}`;
    if (faultStop.reason !== "trap_filter" || faultCpu.csrs.scause.code !== 15 ||
        faultCpu.csrs.stval.raw !== maxva || faultCpu.currentProcess?.name !== "usertests") {
      throw new Error(`MAXVAplus did not produce its real out-of-range child store fault (stop=${faultStop.reason}, stval=${faultCpu.csrs.stval.raw}); reset and restart.`);
    }
    const pid = faultCpu.currentProcess.pid;
    const kexit = ui.meta.kernel.symbols.kexit;
    if (!kexit?.addr) throw new Error("kexit symbol missing from matching build metadata; rebuild and restart C.");
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    const kexitEntry = `0x${BigInt(kexit.addr).toString(16)}`;
    await ui.client.call("breakpoint", { addr: kexitEntry, image: "kernel" });
    const exitStop = await ui.client.call("run", { budget: 1000000000n }, { timeoutMs: 240000 });
    const exitCpu = await ui.client.call("inspect", { kind: "cpu" });
    const exitCode = exitCpu.registers.find(r => r.abi === "a0")?.value;
    if (exitStop.reason !== "breakpoint" || exitCpu.pc !== kexitEntry ||
        exitCpu.currentProcess?.pid !== pid || exitCode !== "0xffffffffffffffff") {
      throw new Error(`Invalid-access child did not reach same-PID kexit(-1) (stop=${exitStop.reason}, pid=${exitCpu.currentProcess?.pid}, a0=${exitCode}); reset and restart.`);
    }
    const transcript = (await outputTextLive()).slice(before.length);
    store[id] = { faultStop, fault: { pid, process: faultCpu.currentProcess.name, cause: faultCpu.csrs.scause.raw, sepc: faultCpu.csrs.sepc.raw, stval: faultCpu.csrs.stval.raw }, exitStop,
      exit: { pid, pc: exitCpu.pc, a0: exitCode }, transcript, sourceContract: "MAXVAplus forks, stores at MAXVA, waits, and requires xstatus == -1 (user/usertests.c:2242-2258)" };
    return { toast: "Observed real MAXVAplus child fault and same-process kexit(-1)" };
  },
  async runToUserEntry({ action, store, id }) {
    const img = ui.meta.userImages[action.image];
    if (!img) throw new Error(`user image ${action.image} not found`);
    const entry = "0x" + BigInt(img.entry).toString(16);
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "set", addr: entry, image: action.image });
    const res = await ui.client.call("run", { budget: action.budget ?? 50000000n }, { timeoutMs: 120000 });
    await refreshSnapshot();
    store[id] = { image: action.image, entry, stop: res };
    return { toast: `Stopped at ${action.image} entry ${entry}` };
  },
  async rewindReplayWrite({ action, store, id }) {
    // echoEcall is the user virtual PC. Replay seeks by the engine's
    // deterministic instruction-boundary position, captured at B2.
    const target = store["B.B2"]?.stop?.position?.cycles;
    if (!target) throw new Error("no recorded write ecall boundary; complete B2 first");
    const seekRes = await ui.client.call("seek", { position: target }, { timeoutMs: 120000 });
    if (seekRes.ok === false) throw new Error(`${seekRes.error?.code || "restore_failed"}: ${seekRes.error?.detail || "restore failed"}`);
    const seekStop = seekRes.stop;
    const returnPc = store.b4ReturnPc;
    const recordedReturn = store["B.B4"]?.stop?.position?.cycles || null;
    const beforeEv = await ui.client.call("inspect", { kind: "events", limit: 800 });
    const uartBefore = beforeEv.events.filter((e) => e.kind === "uart_tx").map((e) => e.byte);
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: returnPc, image: "echo" });
    const res = await ui.client.call("run", { budget: 5000000n, confirmBranch: true }, { timeoutMs: 60000 });
    await refreshSnapshot();
    const cpu = await ui.client.call("inspect", { kind: "cpu" });
    await syncOutputFromWorker();
    const afterEv = await ui.client.call("inspect", { kind: "events", limit: 800 });
    const uartAfter = afterEv.events.filter((e) => e.kind === "uart_tx").map((e) => e.byte);
    const replay = { returnPc, stop: res, position: cpu.position, a0: cpu.registers[10].value, recordedReturn, uartBefore, uartAfter };
    const ecallAddr = store.echoEcall;
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: ecallAddr, image: "echo" });
    const newlineStop = await ui.client.call("run", { budget: 1000000n }, { timeoutMs: 30000 });
    await refreshSnapshot();
    const newlineCpu = await ui.client.call("inspect", { kind: "cpu" });
    const newlineRegs = Object.fromEntries(newlineCpu.registers.map((r) => [r.abi, r.value]));
    let newlineHex = "";
    if (newlineRegs.a2 === "0x1") {
      const newlineMem = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: newlineRegs.a1, length: 1, rootKind: "process", priv: "U" });
      newlineHex = newlineMem.bytesHex || "";
    }
    store[id] = {
      seek: { stop: seekStop, restored: seekRes.restored }, replay,
      newline: { stop: newlineStop, pc: newlineCpu.pc, tick: newlineCpu.position?.cycles, a1: newlineRegs.a1, a2: newlineRegs.a2, bytesHex: newlineHex },
    };
    return { toast: `Restored ${target}, replayed hello, and found the separate newline write` };
  },
  async prepareD1({ action, store, id, context }) {
    await ensureAtShellPrompt(context);
    await ui.client.call("trapFilter", { cause: "8", privMask: 1 });
    await ui.client.call("breakpoint", { action: "clear-all" });
    const blockingSyms = ["sleep_prepare", "sleep", "sched", "swtch"];
    const blockingBps = [];
    for (const s of blockingSyms) {
      const sym = ui.meta.kernel.symbols[s];
      if (sym) {
        const addr = "0x" + BigInt(sym.addr).toString(16);
        blockingBps.push({ name: s, addr });
        await ui.client.call("breakpoint", { action: "set", addr });
      }
    }
    const cursorRes = await ui.client.call("inspect", { kind: "events", limit: 1 });
    const eventCursorBeforeInput = cursorRes.retainedRange?.lastSeq || "0x0";
    await ui.client.call("input", { text: "echo hello | wc\n" });
    const syscalls = [];
    const processObs = [];
    const blocking = [];
    const pipes = [];
    const contextVsTrapframeComparisons = [];
    let lastSeq = eventCursorBeforeInput;
    let outputDone = false;
    const capturePipes = async (tick, procRes) => {
      if (!syscalls.some((s) => s.name === "pipe")) return;
      try {
        const fsr = await ui.client.call("inspect", { kind: "filesystem" });
        for (const fd of fsr.fileDescriptors || []) {
          if (fd.file?.type === "pipe") {
            pipes.push({ tick, ownerPid: procRes.active.find((p) => p.ownedByHart0)?.pid ?? null, fd: fd.fd, pipe: fd.file.pipeInfo || null });
          }
        }
      } catch {}
    };
    for (let i = 0; i < 120; i++) {
      const res = await ui.client.call("run", { budget: 5000000n }, { timeoutMs: 120000 });
      const procRes = await ui.client.call("inspect", { kind: "processes" });
      retainSchedulerObservation(res.position.cycles, procRes, "D lesson bounded capture");
      for (const p of procRes.active) {
        const obs = {
          tick: res.position.cycles, pid: p.pid, name: p.name, state: p.state,
          allocationGeneration: p.allocationGeneration ?? null,
          chan: p.chan ? "set" : null, slot: p.index,
          trapframeEpc: p.trapframe?.epc || null,
          trapframeSp: p.trapframe?.regs?.sp ?? p.trapframe?.raw?.sp ?? null,
          trapframeA0: p.trapframe?.regs?.a0 ?? p.trapframe?.raw?.a0 ?? null,
          trapframeA7: p.trapframe?.regs?.a7 ?? p.trapframe?.raw?.a7 ?? null,
          ctxSp: p.savedContext?.sp || null,
          ctxRa: p.savedContext?.ra || null,
        };
        if (!processObs.some((x) => x.tick === obs.tick && x.pid === obs.pid && x.allocationGeneration === obs.allocationGeneration && x.state === obs.state)) processObs.push(obs);
      }
      const evRes = await ui.client.call("inspect", { kind: "events", sinceSeq: lastSeq, limit: 200 });
      if (evRes.events.length) {
        lastSeq = evRes.events[evRes.events.length - 1].seq;
        for (const e of evRes.events) {
          if (e.kind === "ecall" && BigInt(e.seq) > BigInt(eventCursorBeforeInput)) {
            syscalls.push({ seq: e.seq, tick: e.before, name: e.syscallName, args: e.args });
          }
        }
      }
      if (res.reason === "breakpoint") {
        const cpu = await ui.client.call("inspect", { kind: "cpu" });
        const hit = blockingBps.find((b) => b.addr === cpu.pc);
        if (hit) {
          const cur = cpu.currentProcess || null;
          const procDetail = cur ? procRes.active.find((p) => p.pid === cur.pid) || null : null;
          const trapframe = procDetail?.trapframe || cur?.trapframe || null;
          const savedContext = procDetail?.savedContext || cur?.savedContext || null;
          const comparison = {
            tick: res.position.cycles,
            stop: hit.name,
            pid: cur?.pid ?? null,
            name: cur?.name ?? null,
            trapframe: trapframe ? {
              epc: trapframe.epc ?? trapframe.raw?.epc ?? null,
              sp: trapframe.regs?.sp ?? trapframe.raw?.sp ?? null,
              a0: trapframe.regs?.a0 ?? trapframe.raw?.a0 ?? null,
              a7: trapframe.regs?.a7 ?? trapframe.raw?.a7 ?? null,
              raw: trapframe.raw || null,
            } : null,
            savedContext: savedContext ? {
              ra: savedContext.ra ?? null,
              sp: savedContext.sp ?? null,
              s0: savedContext.s0 ?? null,
              s1: savedContext.s1 ?? null,
              s2: savedContext.s2 ?? null,
              s3: savedContext.s3 ?? null,
              s4: savedContext.s4 ?? null,
              s5: savedContext.s5 ?? null,
              s6: savedContext.s6 ?? null,
              s7: savedContext.s7 ?? null,
              s8: savedContext.s8 ?? null,
              s9: savedContext.s9 ?? null,
              s10: savedContext.s10 ?? null,
              s11: savedContext.s11 ?? null,
            } : null,
          };
          comparison.distinction = {
            kind: "real inspected process state",
            userTrapframeEpc: comparison.trapframe?.epc ?? null,
            userTrapframeSp: comparison.trapframe?.sp ?? null,
            savedKernelContextRa: comparison.savedContext?.ra ?? null,
            savedKernelContextSp: comparison.savedContext?.sp ?? null,
            addressesDiffer: !!(comparison.trapframe?.epc && comparison.savedContext?.ra && comparison.trapframe.epc !== comparison.savedContext.ra),
          };
          contextVsTrapframeComparisons.push(comparison);
          blocking.push({
            order: blocking.length + 1,
            name: hit.name,
            pc: cpu.pc,
            tick: res.position.cycles,
            pid: cur?.pid ?? null,
            processName: cur?.name ?? null,
            trapframeEpc: comparison.trapframe?.epc ?? null,
            contextRa: comparison.savedContext?.ra ?? null,
            contextSp: comparison.savedContext?.sp ?? null,
          });
        }
        continue;
      }
      if (res.reason === "trap_filter") {
        await capturePipes(res.position.cycles, procRes);
        const text = await outputTextLive();
        if (/\n\s*1\s+1\s+6\s*(\n|\r)/.test(text) && text.trimEnd().endsWith("$")) { outputDone = true; break; }
        continue;
      }
      await capturePipes(res.position.cycles, procRes);
      const text = await outputTextLive();
      if (/\n\s*1\s+1\s+6\s*(\n|\r)/.test(text) && text.trimEnd().endsWith("$")) { outputDone = true; break; }
      if (res.reason === "idle") break;
      if (res.reason === "budget") continue;
      break;
    }
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { clear: true });
    await refreshSnapshot();
    const output = await outputTextLive();
    const wcLineMatch = output.match(/\n(\s*1\s+1\s+6\s*)\r?\n/);
    const requiredBlockingNames = ["sleep_prepare", "sleep", "sched", "swtch"];
    const pipeTick = syscalls.find((s) => s.name === "pipe")?.tick;
    const blockingChains = [];
    for (let i = 0; i + requiredBlockingNames.length <= blocking.length; i++) {
      const chain = blocking.slice(i, i + requiredBlockingNames.length);
      const exactOrder = chain.map((b) => b.name).join("->") === requiredBlockingNames.join("->");
      const sameProcess = chain.every((b) => b.pid === chain[0]?.pid && b.processName === chain[0]?.processName);
      const increasing = chain.every((b, idx) => idx === 0 || BigInt(b.tick) > BigInt(chain[idx - 1].tick));
      const afterPipeAction = pipeTick && BigInt(chain[0].tick) > BigInt(pipeTick);
      if (exactOrder && sameProcess && increasing && afterPipeAction) blockingChains.push(chain);
    }
    const firstPipeIndex = syscalls.findIndex((s) => s.name === "pipe");
    const actionSyscalls = firstPipeIndex >= 0 ? syscalls.slice(firstPipeIndex) : [];
    store[id] = {
      eventCursorBeforeInput,
      syscalls,
      actionSyscalls,
      actualObservedOrder: actionSyscalls.map((s) => s.name),
      processObs: processObs.slice(-160),
      blocking,
      blockingOrder: blocking.map((b) => b.name),
      blockingChains,
      pipes,
      contextVsTrapframeComparisons,
      outputTail: output.slice(-400),
      wcOutputLine: wcLineMatch ? wcLineMatch[1].trim() : null,
      sawPrompt: output.trimEnd().endsWith("$"),
      outputDone,
    };
    return { toast: `Observed ${syscalls.length} syscalls, blocking hits: ${blocking.map((b) => b.name).join(",") || "none"}` };
  },
  async prepareE1({ store, id, context }) {
    await ensureAtShellPrompt(context);
    const kernelMeta = ui.meta.kernel;
    const writeHead = kernelMeta.symbols?.write_head;
    if (!writeHead || !writeHead.size) throw new Error("target metadata is missing the sized kernel write_head ELF symbol");
    const writeHeadStart = BigInt(writeHead.addr);
    const writeHeadEnd = writeHeadStart + BigInt(writeHead.size);
    const sourceLines = String(ui.meta.sources?.["kernel/log.c"] || "").split(/\r?\n/);
    const bwriteLine = 114;
    const postBwriteLine = 115;
    if (sourceLines[bwriteLine - 1]?.trim() !== "bwrite(buf);" || sourceLines[postBwriteLine - 1]?.trim() !== "brelse(buf);") {
      throw new Error("kernel/log.c source contract changed: expected bwrite(buf) followed by brelse(buf) in write_head");
    }
    const inWriteHeadLine = (line) => kernelMeta.line_ranges
      .filter((r) => r.file === "kernel/log.c" && r.line === line)
      .map((r) => ({ ...r, startBig: BigInt(r.start), endBig: BigInt(r.end) }))
      .filter((r) => r.startBig >= writeHeadStart && r.startBig < writeHeadEnd && r.endBig <= writeHeadEnd)
      .sort((a, b) => a.startBig < b.startBig ? -1 : a.startBig > b.startBig ? 1 : 0);
    const bwriteRanges = inWriteHeadLine(bwriteLine);
    const postBwriteRanges = inWriteHeadLine(postBwriteLine);
    const postBwriteRange = postBwriteRanges.find((r) => bwriteRanges.some((b) => r.startBig >= b.endBig));
    if (!bwriteRanges.length || !postBwriteRange) {
      throw new Error("target DWARF line ranges do not bind bwrite(buf) and its following brelse(buf) inside write_head");
    }
    const writeHeadAddr = "0x" + writeHeadStart.toString(16);
    const postBwriteAddr = "0x" + postBwriteRange.startBig.toString(16);
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: writeHeadAddr, image: "kernel" });
    await ui.client.call("breakpoint", { action: "set", addr: postBwriteAddr, image: "kernel" });

    const cursorRes = await ui.client.call("inspect", { kind: "events", limit: 1 });
    const eventCursorBeforeInput = cursorRes.retainedRange?.lastSeq ?? cursorRes.events?.at(-1)?.seq ?? "0x0";
    const cursorBig = BigInt(eventCursorBeforeInput);
    let lastSeq = eventCursorBeforeInput;
    const outputBefore = await outputTextLive();
    const outputStart = outputBefore.length;
    await ui.client.call("input", { text: "echo hello > note\n" });

    const maxCommits = 4;
    const commits = [];
    const diskEvents = [];
    const captureIssues = [];
    let observedNonemptyCommits = 0;
    let overCommitBound = false;
    let pending = null;
    let awaitingClear = null;
    let previousBoundarySeq = eventCursorBeforeInput;
    let commandOutput = "";
    let promptReturned = false;
    const blockNumber = (value) => {
      try { return Number(BigInt(value)); } catch { return null; }
    };
    const inspectFs = async (blockNo = undefined) => ui.client.call("inspect", {
      kind: "filesystem", includeBlockData: true, ...(blockNo === undefined ? {} : { blockNo }),
    });
    const collectEvents = async () => {
      const evRes = await ui.client.call("inspect", { kind: "events", sinceSeq: lastSeq, limit: 1000 });
      let newest = BigInt(lastSeq);
      for (const e of evRes.events || []) {
        const seq = BigInt(e.seq);
        if (seq > cursorBig && (e.kind === "disk_req" || e.kind === "disk_done")) diskEvents.push(portableDiskEvidence(e));
        if (seq > newest) newest = seq;
      }
      lastSeq = "0x" + newest.toString(16);
    };
    const memoryEntries = (fs) => (fs.logEntries || []).filter((e) => e.source === "memory").sort((a, b) => a.tail - b.tail);
    const matchingWriteDone = (afterSeq, block) => diskEvents
      .filter((e) => e.kind === "disk_done" && e.direction === "write" && blockNumber(e.block) === block && BigInt(e.seq) > BigInt(afterSeq))
      .sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1).at(-1) || null;

    for (let i = 0; i < 220; i++) {
      const runRes = await ui.client.call("run", { budget: 20000000n }, { timeoutMs: 120000 });
      await collectEvents();
      const cpu = await ui.client.call("inspect", { kind: "cpu" });
      if (runRes.reason === "breakpoint" && cpu.pc === writeHeadAddr) {
        const fs = await inspectFs();
        const headers = filesystemHeaderEvidence(fs);
        const memoryN = Number(headers.memory.n || 0);
        if (memoryN > 0) {
          observedNonemptyCommits++;
          if (observedNonemptyCommits > maxCommits) {
            overCommitBound = true;
            captureIssues.push(`observed more than the bounded ${maxCommits} nonempty commits`);
            await ui.client.call("breakpoint", { action: "clear-all" });
            pending = null;
            awaitingClear = null;
            continue;
          }
          if (pending || awaitingClear) captureIssues.push("write_head entered a new nonempty transaction before the prior header clear was observed");
          if (headers.disk?.n !== 0) captureIssues.push(`pre-commit disk header was not empty (n=${headers.disk?.n ?? "unavailable"})`);
          const entries = memoryEntries(fs).slice(0, memoryN).map(transactionBlockEvidence);
          if (entries.length !== memoryN) captureIssues.push(`memory header has ${memoryN} blocks but only ${entries.length} block byte records were returned`);
          const txId = `tx-${observedNonemptyCommits}`;
          const beforeName = `e-before-${observedNonemptyCommits}`;
          const beforeSave = await ui.client.call("diskBranch", {
            action: "save", name: beforeName,
            description: `before nonempty write_head ${txId}; memory header n=${memoryN}, disk header n=${headers.disk?.n}`,
          });
          const entrySeq = lastSeq;
          pending = {
            id: txId, startSeq: previousBoundarySeq, entrySeq, writeHeadStop: runRes.position?.cycles || cpu.position?.cycles || null,
            logStart: headers.logStart, before: {
              branch: { name: beforeSave.saved, digest: beforeSave.digest || null },
              headers, blocks: entries,
            },
            memoryBlocks: headers.memory.blocks.slice(0, memoryN),
          };
        } else if (awaitingClear) {
          awaitingClear.clearEntrySeq = lastSeq;
          awaitingClear.clearEntryHeaders = headers;
        }
        continue;
      }
      if (runRes.reason === "breakpoint" && cpu.pc === postBwriteAddr) {
        const fs = await inspectFs();
        const headers = filesystemHeaderEvidence(fs);
        if (pending) {
          const headerEvent = matchingWriteDone(pending.entrySeq, pending.logStart);
          if (!headerEvent) captureIssues.push(`${pending.id}: no completed disk_done write to log.start=${pending.logStart} after write_head entry`);
          const memoryN = Number(headers.memory.n || 0);
          const blocksMatch = JSON.stringify(headers.memory.blocks.slice(0, memoryN)) === JSON.stringify(headers.disk?.blocks || []);
          if (headers.disk?.n !== memoryN || !blocksMatch) captureIssues.push(`${pending.id}: completed header does not match the live memory log header`);
          const entries = memoryEntries(fs).slice(0, memoryN).map(transactionBlockEvidence);
          const afterName = `e-after-${pending.id}`;
          const afterSave = await ui.client.call("diskBranch", {
            action: "save", name: afterName,
            description: `after completed nonempty log header write ${pending.id}; disk header n=${headers.disk?.n}`,
          });
          const lower = BigInt(pending.startSeq);
          const upper = headerEvent ? BigInt(headerEvent.seq) : BigInt(lastSeq);
          const logBlockNos = pending.before.blocks.map((b) => b.logBlock).filter(Number.isSafeInteger);
          const logDataWrites = diskEvents.filter((e) => e.kind === "disk_done" && e.direction === "write" && logBlockNos.includes(blockNumber(e.block)) && BigInt(e.seq) > lower && BigInt(e.seq) < upper);
          const commit = {
            id: pending.id, startSeq: pending.startSeq, entrySeq: pending.entrySeq,
            writeHeadStop: pending.writeHeadStop, headerCommitSeq: headerEvent?.seq || null,
            before: pending.before,
            after: { branch: { name: afterSave.saved, digest: afterSave.digest || null }, headers, blocks: entries },
            logDataWrites, headerCommitEvent: headerEvent,
            installHomeWrites: [], clearHeaderWrite: null,
          };
          if (!logDataWrites.length) captureIssues.push(`${pending.id}: no completed log-data writes preceded the header commit`);
          commits.push(commit);
          awaitingClear = commit;
          pending = null;
        } else if (awaitingClear?.clearEntrySeq) {
          const clearEvent = matchingWriteDone(awaitingClear.headerCommitSeq, awaitingClear.before.headers.logStart);
          if (!clearEvent || BigInt(clearEvent.seq) <= BigInt(awaitingClear.clearEntrySeq)) {
            captureIssues.push(`${awaitingClear.id}: no completed header-clear disk write after install_trans`);
          }
          if (headers.disk?.n !== 0 || Number(headers.memory.n) !== 0) captureIssues.push(`${awaitingClear.id}: header clear stop did not show memory and durable n=0`);
          const homeBlocks = awaitingClear.before.blocks.map((b) => b.homeBlock).filter(Number.isSafeInteger);
          const commitSeq = awaitingClear.headerCommitSeq ? BigInt(awaitingClear.headerCommitSeq) : BigInt(awaitingClear.entrySeq);
          const clearSeq = clearEvent ? BigInt(clearEvent.seq) : BigInt(lastSeq);
          awaitingClear.installHomeWrites = diskEvents.filter((e) => e.kind === "disk_done" && e.direction === "write" && homeBlocks.includes(blockNumber(e.block)) && BigInt(e.seq) > commitSeq && BigInt(e.seq) < clearSeq);
          const seenHomes = new Set(awaitingClear.installHomeWrites.map((e) => blockNumber(e.block)));
          for (const home of homeBlocks) if (!seenHomes.has(home)) captureIssues.push(`${awaitingClear.id}: no observed install_trans write completed for home block ${home}`);
          awaitingClear.clearHeaderWrite = clearEvent;
          awaitingClear.clearHeaders = headers;
          awaitingClear.phasedEvents = [
            ...awaitingClear.logDataWrites.map((e) => ({ ...e, phase: "log-data", transactionId: awaitingClear.id })),
            ...(awaitingClear.headerCommitEvent ? [{ ...awaitingClear.headerCommitEvent, phase: "nonempty-header-commit", transactionId: awaitingClear.id }] : []),
            ...awaitingClear.installHomeWrites.map((e) => ({ ...e, phase: "install-home", transactionId: awaitingClear.id })),
            ...(clearEvent ? [{ ...clearEvent, phase: "header-clear", transactionId: awaitingClear.id }] : []),
          ].sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1);
          previousBoundarySeq = clearEvent?.seq || lastSeq;
          awaitingClear = null;
        }
        continue;
      }

      const currentOutput = await outputTextLive();
      commandOutput = currentOutput.slice(outputStart);
      promptReturned = commandOutput.includes("echo hello > note") && commandOutput.trimEnd().endsWith("$");
      if (promptReturned && !pending && !awaitingClear) break;
      if (runRes.reason === "idle") break;
    }

    await ui.client.call("breakpoint", { action: "clear-all" });
    let fullOutput = await outputTextLive();
    commandOutput = fullOutput.slice(outputStart);
    promptReturned = commandOutput.includes("echo hello > note") && commandOutput.trimEnd().endsWith("$");
    if (!promptReturned) {
      const runRes = await ui.client.call("run", { budget: 300000000n, untilOutput: "$ " }, { timeoutMs: 180000 });
      await collectEvents();
      fullOutput = await outputTextLive();
      commandOutput = fullOutput.slice(outputStart);
      promptReturned = commandOutput.includes("echo hello > note") && commandOutput.trimEnd().endsWith("$");
      if (runRes.reason === "engine_error") captureIssues.push("guest run stopped with engine_error while waiting for the shell prompt");
    }
    const finalFs = await inspectFs();
    const finalHeaders = filesystemHeaderEvidence(finalFs);
    if (!promptReturned) captureIssues.push("real shell prompt did not return after echo hello > note");
    if (pending) captureIssues.push(`${pending.id}: action ended before its nonempty header write completed`);
    if (awaitingClear) captureIssues.push(`${awaitingClear.id}: action ended before the durable header clear was observed`);
    if (finalHeaders.disk?.n !== 0 || Number(finalHeaders.memory.n) !== 0) captureIssues.push("final shell-prompt filesystem state did not show memory and durable header n=0");

    const phaseWrites = [];
    for (const tx of commits) {
      for (const e of tx.logDataWrites) phaseWrites.push({ ...e, phase: "log-data", transactionId: tx.id });
      if (tx.headerCommitEvent) phaseWrites.push({ ...tx.headerCommitEvent, phase: "nonempty-header-commit", transactionId: tx.id });
      for (const e of tx.installHomeWrites) phaseWrites.push({ ...e, phase: "install-home", transactionId: tx.id });
      if (tx.clearHeaderWrite) phaseWrites.push({ ...tx.clearHeaderWrite, phase: "header-clear", transactionId: tx.id });
    }
    phaseWrites.sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1);
    const helloLineTransactions = commits.filter((tx) => tx.before.blocks.some((b) => b.containsHelloLineBytes));
    store[id] = {
      eventCursorBeforeInput, observedNonemptyCommitCount: observedNonemptyCommits,
      maxCommitBound: maxCommits, overCommitBound, commits, helloLineTransactionIds: helloLineTransactions.map((tx) => tx.id),
      diskEvents, phasedDiskWrites: phaseWrites, captureIssues,
      metadataBinding: {
        symbol: { name: writeHead.name, addr: writeHeadAddr, size: writeHead.size, end: "0x" + writeHeadEnd.toString(16) },
        bwriteLine, bwriteRanges: bwriteRanges.map((r) => ({ start: "0x" + r.startBig.toString(16), end: "0x" + r.endBig.toString(16) })),
        postBwriteLine, postBwriteAddr, postBwriteRange: { start: "0x" + postBwriteRange.startBig.toString(16), end: "0x" + postBwriteRange.endBig.toString(16) },
      },
      output: { command: "echo hello > note", tail: commandOutput.slice(-1000), promptReturned },
      finalHeaders,
    };
    await refreshSnapshot();
    return { toast: `Captured ${commits.length}/${observedNonemptyCommits} nonempty redo-log transactions and their completed header/install/clear writes` };
  },
  async verifyRecovery({ store, id, context }) {
    const e1 = store["E.E1"] || {};
    const commits = Array.isArray(e1.commits) ? e1.commits : [];
    const results = [];
    for (const tx of commits) {
      for (const phase of ["before", "after"]) {
        const branch = tx[phase]?.branch;
        if (!branch?.name) throw new Error(`${tx.id}: missing ${phase}-commit disk branch`);
        const boot = await ui.client.call("diskBranch", { action: "boot", name: branch.name }, { timeoutMs: 240000 });
        context.generation = ui.client.generation;
        const bootOutput = typeof boot.outputText === "string" ? boot.outputText : "";
        // Keep the worker-returned cold-boot transcript before syncing the UI terminal.
        await syncOutputFromWorker();
        const filesystem = await ui.client.call("inspect", { kind: "filesystem", includeBlockData: true });
        const recoveredBlocks = [];
        for (const expected of tx.before.blocks || []) {
          const blockFs = await ui.client.call("inspect", {
            kind: "filesystem", includeBlockData: true, blockNo: expected.homeBlock,
          });
          const view = (blockFs.blockViews || []).find((v) => Number(v.blockNo) === Number(expected.homeBlock));
          recoveredBlocks.push({
            tail: expected.tail, homeBlock: expected.homeBlock, logBlock: expected.logBlock,
            expectedLoggedHex: expected.logBlockHex, expectedLoggedSha256: expected.logBlockSha256,
            expectedCachedHomeHex: expected.cachedHomeBlockHex, expectedCachedHomeSha256: expected.cachedHomeBlockSha256,
            expectedBeforeHomeHex: expected.homeBlockHex, expectedBeforeHomeSha256: expected.homeBlockSha256,
            durableHex: view?.durableHex || null, durableSha256: view?.durableSha256 || null,
            cachedHex: view?.cachedHex || null, cachedSha256: view?.cachedSha256 || null,
            durableMatchesBeforeHome: !!view?.durableHex && view.durableHex === expected.homeBlockHex,
            durableMatchesExpectedLog: !!view?.durableHex && view.durableHex === expected.logBlockHex,
            durableContainsHelloLineBytes: !!view?.durableHex && view.durableHex.includes("68656c6c6f0a"),
          });
        }
        const outputBeforeCat = await outputTextLive();
        await ui.client.call("input", { text: "cat note\n" });
        const runRes = await ui.client.call("run", { budget: 300000000n, untilOutput: "$ " }, { timeoutMs: 240000 });
        const fullOutputAfterCat = await outputTextLive();
        const catOutput = fullOutputAfterCat.slice(outputBeforeCat.length);
        const recoveryMatches = [...bootOutput.matchAll(/recovering tail (\d+) dst (\d+)\r?\n/g)].map((m) => ({ tail: Number(m[1]), homeBlock: Number(m[2]) }));
        results.push({
          transactionId: tx.id, phase, branchName: branch.name,
          branchDigest: boot.branchDigest || branch.digest || null,
          savedBranchDigest: branch.digest || null,
          restoredDigest: boot.restoredDigest || null,
          postRecoveryDigest: boot.diskDigest || null,
          digestMatches: boot.digestMatches === true,
          rebooted: boot.rebooted === true,
          bootStop: boot.stop || null,
          recoveryLogSeen: boot.recoveryLogSeen === true,
          bootOutput,
          recoveryLines: recoveryMatches,
          filesystemAfterRecovery: filesystemHeaderEvidence(filesystem),
          recoveredBlocks,
          cat: {
            command: "cat note", stopReason: runRes.reason || null,
            output: catOutput.slice(-400), commandEchoed: catOutput.includes("cat note"),
            promptReturned: catOutput.trimEnd().endsWith("$ ") || catOutput.trimEnd().endsWith("$"),
            hasHelloLine: /(?:^|\n)hello\r?\n/.test(catOutput),
            reportsMissingFile: /cat: cannot open note/.test(catOutput),
          },
        });
      }
    }
    await refreshSnapshot();
    store[id] = { results, observedTransactionCount: commits.length, sourceEventCursor: e1.eventCursorBeforeInput || null };
    return { toast: `Rebooted before/after branches for ${commits.length} observed transactions (${results.length} branch runs)` };
  },
};

async function outputTextLive() {
  const res = await ui.client.call("inspect", { kind: "output" });
  return new TextDecoder().decode(hexToBytes(res.bytesHex || ""));
}

function filesystemHeaderEvidence(fs) {
  const log = fs?.log || {};
  const disk = fs?.diskHeader || null;
  return {
    logStart: log.start ?? disk?.block ?? fs?.superblock?.raw?.logstart ?? null,
    memory: {
      n: log.headerN ?? null,
      blocks: (log.headerBlocks || []).slice(0, 30),
      blocksHex: (log.headerBlocksHex || []).slice(0, 30),
      diskHeaderN: log.diskHeaderN ?? null,
      diskHeaderBlocks: (log.diskHeaderBlocks || []).slice(0, 30),
    },
    disk: disk ? {
      block: disk.block ?? null, n: disk.n ?? null, rawN: disk.rawN ?? null,
      blocks: (disk.blocks || []).slice(0, 30), rawHex: disk.rawHex || null,
    } : null,
  };
}

function transactionBlockEvidence(entry) {
  const logHex = entry?.logBlockHex || null;
  const homeHex = entry?.homeBlockHex || null;
  const cachedHex = entry?.cachedHomeBlockHex || null;
  const helloLineHex = "68656c6c6f0a";
  return {
    tail: entry?.tail ?? null,
    homeBlock: entry?.homeBlock ?? null,
    logBlock: entry?.logBlock ?? null,
    logBlockHex: logHex,
    logBlockSha256: entry?.logBlockSha256 || null,
    homeBlockHex: homeHex,
    homeBlockSha256: entry?.homeBlockSha256 || null,
    cachedHomeBlockHex: cachedHex,
    cachedHomeBlockSha256: entry?.cachedHomeBlockSha256 || null,
    loggedMatchesCached: !!logHex && logHex === cachedHex,
    loggedDiffersFromDurableHome: !!logHex && !!homeHex && logHex !== homeHex,
    cachedDiffersFromDurableHome: !!cachedHex && !!homeHex && cachedHex !== homeHex,
    containsHelloLineBytes: !!logHex && logHex.includes(helloLineHex),
    helloLineByteOffset: logHex ? logHex.indexOf(helloLineHex) / 2 : -1,
  };
}

function portableDiskEvidence(e) {
  return {
    seq: e?.seq ?? null, kind: e?.kind ?? null, direction: e?.direction ?? null,
    block: e?.block ?? null, sector: e?.sector ?? null, length: e?.length ?? null,
    before: e?.before ?? null, after: e?.after ?? null, pc: e?.pc ?? null,
  };
}

async function evaluateLessonPredicate(lesson, step) {
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 10 });
  const cpu = snap.cpu;
  const evRes = await ui.client.call("inspect", { kind: "events", limit: 800 });
  const events = evRes.events;
  const store = ui.lessonEvidence[lesson.id] || {};
  const evid = { recentEvents: events.slice(-4).map((e) => ({ seq: e.seq, kind: e.kind, code: e.code, fromPriv: e.fromPriv, toPriv: e.toPriv, before: e.before, after: e.after, pc: e.pc })) };
  const out = await outputTextLive();
  evid.position = cpu.position.cycles;
  evid.pc = cpu.pc;
  evid.priv = cpu.privilege;
  const met = (cond, message, extra = {}) => ({ met: !!cond, message, evidence: { ...evid, ...extra } });
  const fn = lessonPredicates[step.id];
  if (!fn) return met(false, "no predicate implemented");
  return await fn({ snap, cpu, events, out, store, evid, met, step });
}

const lessonPredicates = {
  async "F51"({ cpu, store, met }) {
    const evidence = store["F5.F51"] || {};
    const uartintr = courseKernelSymbol("uartintr");
    const freshRx = evidence.rx && toBN(evidence.rx.seq) > toBN(evidence.cursor) && evidence.rx.kind === "uart_rx" && Number(evidence.rx.byte) === 10;
    const current = toBN(cpu.pc) === uartintr.address && cpu.position.cycles === evidence.position;
    const interrupt = evidence.scause?.interrupt === true && Number(evidence.scause?.code) === 9;
    return met(Boolean(freshRx && current && interrupt),
      "Expected a fresh UART_RX byte 10 after the captured event cursor and a live uartintr stop with supervisor external interrupt cause 9.",
      { cursor: evidence.cursor || null, freshRx: evidence.rx || null, uartintr: evidence.uartPc || null, scause: evidence.scause || null, currentStop: cpu.pc, currentPosition: cpu.position.cycles, matched: { freshRx: !!freshRx, interrupt, current } });
  },
  async "F52"({ cpu, store, met }) {
    const evidence = store["F5.F52"] || {};
    const consoleintr = courseKernelSymbol("consoleintr");
    const a0 = toBN(evidence.a0 || "0x0");
    const current = toBN(cpu.pc) === consoleintr.address && cpu.position.cycles === evidence.position;
    return met(current && a0 === 10n,
      "Expected a current consoleintr stop with a0=10 (the queued newline).",
      { consoleintr: evidence.pc || null, a0: evidence.a0 || null, a0Decimal: evidence.a0Decimal ?? null, currentStop: cpu.pc, currentPosition: cpu.position.cycles, matched: current && a0 === 10n });
  },
  async "F61"({ cpu, store, met }) {
    const evidence = store["F6.F61"] || {};
    const samples = evidence.samples || {};
    const resolved = evidence.resolved || {};
    const before = samples.beforeAcquire, acquired = samples.afterAcquire, stored = samples.afterStore;
    const pcOk = before && acquired && stored && [before.pc, acquired.pc, stored.pc].every((pc) => pc) &&
      toBN(before.pc) === toBN(resolved.stops?.beforeAcquire || "0x0") &&
      toBN(acquired.pc) === toBN(resolved.stops?.afterAcquire || "0x0") &&
      toBN(stored.pc) === toBN(resolved.stops?.afterStore || "0x0");
    const valuesOk = before?.locked === 0 && acquired?.locked === 1 && stored?.locked === 1 &&
      acquired?.ticks === before?.ticks && stored?.ticks === acquired?.ticks + 1;
    const current = stored && toBN(cpu.pc) === toBN(stored.pc) && cpu.position.cycles === stored.position;
    return met(Boolean(pcOk && valuesOk && current),
      "Expected DWARF/disassembly-resolved clockintr stops to show locked 0→1→1 and ticks increasing by one while held, at the current after-store stop.",
      { resolved, samples, currentStop: cpu.pc, currentPosition: cpu.position.cycles, matched: { pcOk: !!pcOk, valuesOk: !!valuesOk, current: !!current }, noContentionClaim: true });
  },
  async "F62"({ cpu, store, met }) {
    const held = store["F6.F61"] || {};
    const evidence = store["F6.F62"] || {};
    const afterStore = held.samples?.afterStore;
    const releaseAddress = held.resolved?.stops?.afterRelease;
    const current = evidence.pc && toBN(cpu.pc) === toBN(evidence.pc) && cpu.position.cycles === evidence.position;
    const ok = afterStore && releaseAddress && toBN(evidence.pc || "0x0") === toBN(releaseAddress) && evidence.locked === 0 && evidence.ticks === afterStore.ticks && current;
    return met(Boolean(ok),
      "Expected the same critical section to return from release with locked=0, ticks unchanged, and the current stop at the resolved after-release boundary.",
      { beforeReleaseSample: afterStore || null, afterReleaseSample: evidence, resolvedAfterRelease: releaseAddress || null, currentStop: cpu.pc, currentPosition: cpu.position.cycles, matched: !!ok, noContentionClaim: true });
  },
  async "A1"({ cpu, store, met }) {
    const rec = store["A.A1"] || {};
    const entryOk = rec.entry?.pc === "0x80000000" && rec.entry?.privilege === "M" && rec.entry?.satp?.raw === "0x0" && rec.entry?.satp?.mode === "Bare";
    const startOk = rec.start?.pc === rec.start?.addr && rec.start?.privilege === "M" && rec.start?.satp?.raw === "0x0" && rec.start?.satp?.mode === "Bare";
    return met(entryOk && startOk && cpu.pc === rec.start?.pc,
      "Expected observed M-mode at _entry and start, with satp=0/Bare at both boundaries.",
      { entry: rec.entry || null, start: rec.start ? { symbol: "start", addr: rec.start.addr, pc: rec.start.pc, privilege: rec.start.privilege, satp: rec.start.satp, position: rec.start.position } : null });
  },
  async "A2"({ cpu, events, store, met }) {
    const main = ui.meta.kernel.symbols.main;
    const mainAddr = main ? "0x" + BigInt(main.addr).toString(16) : null;
    const mretEv = events.find((e) => e.kind === "trap_return" && e.target === mainAddr && e.toPriv === 1);
    const before = store["A.A1"]?.start?.satp || null;
    const after = cpu.csrs.satp;
    return met(cpu.pc === mainAddr && cpu.privilege === "S" && !!mretEv && before?.mode === "Bare" && before?.raw === "0x0" && after.mode === "Bare" && after.raw === "0x0",
      "Expected M→S mret into main with satp still Bare; retain the pre-kvminithart satp value for comparison.",
      { mainAddr, privilege: cpu.privilege, mretEvent: mretEv || null, satpBeforeKvminithart: before, satpAtMain: after });
  },
  async "A3"({ cpu, store, met }) {
    const before = store["A.A2"]?.snapshot?.cpu?.csrs?.satp || null;
    const after = cpu.csrs.satp;
    const ppnMatchesRoot = after.rootPa === "0x" + (BigInt(after.ppn) * 4096n).toString(16);
    return met(before?.mode === "Bare" && before?.raw === "0x0" && after.mode === "Sv39" && after.modeCode === 8 && after.ppn !== "0x0" && ppnMatchesRoot,
      "Expected satp to change from Bare/zero at main to Sv39 mode 8 with a nonzero root PPN after kvminithart.",
      { beforeKvminithart: before, afterKvminithart: after, rootPpn: after.ppn, ppnMatchesRoot });
  },
  async "A4"({ cpu, store, met }) {
    const rec = store["A.A4"] || {};
    const sameInitPid = rec.firstSwtch?.current?.pid === 1 && rec.forkret?.current?.pid === 1;
    const ok = rec.userinit?.pc === rec.userinit?.addr && rec.firstSwtch?.pc === rec.firstSwtch?.addr && rec.forkret?.pc === rec.forkret?.addr && sameInitPid && rec.forkret?.current?.state === "RUNNING" && cpu.pc === rec.forkret.pc;
    return met(ok, "Expected real stops at userinit, the first scheduler swtch, and forkret with pid 1 running at forkret.",
      { userinit: rec.userinit || null, firstSwtch: rec.firstSwtch || null, forkret: rec.forkret || null });
  },
  async "A5"({ cpu, store, met }) {
    const rec = store["A.A5"] || {};
    const init = "0x" + BigInt(ui.meta.userImages.init.entry).toString(16);
    const kexecPath = rec.kexec?.pathBytesHex === "2f696e697400";
    const ok = kexecPath && rec.kexec?.symbol === "kexec" && rec.prepareReturn?.symbol === "prepare_return" && rec.userret?.pc === rec.userret?.addr && rec.initEntry?.pc === init && rec.initEntry?.privilege === "U" && rec.initEntry?.current?.name === "init" && rec.sret?.target === init && rec.sret?.toPriv === 0 && cpu.pc === init;
    return met(ok, "Expected observed kexec('/init'), prepare_return, trampoline userret, and sret to init's U-mode entry.",
      { kexec: rec.kexec ? { pc: rec.kexec.pc, privilege: rec.kexec.privilege, pathPointer: rec.kexec.pathPointer, pathBytesHex: rec.kexec.pathBytesHex } : null, prepareReturn: rec.prepareReturn ? { pc: rec.prepareReturn.pc, privilege: rec.prepareReturn.privilege } : null, userret: rec.userret ? { pc: rec.userret.pc, addr: rec.userret.addr, privilege: rec.userret.privilege } : null, initEntry: rec.initEntry ? { pc: rec.initEntry.pc, privilege: rec.initEntry.privilege, current: rec.initEntry.current } : null, sret: rec.sret || null });
  },
  async "A6"({ cpu, snap, events, out, store, met }) {
    const rec = store["A.A6"] || {};
    const syscalls = rec.syscallEvents || events.filter(e => e.kind === "ecall");
    const required = ["open", "fork", "exec"];
    const observed = syscalls.filter(e => required.includes(e.syscallName)).map(e => ({ name: e.syscallName, syscall: e.syscall, args: e.args, seq: e.seq, before: e.before, after: e.after }));
    const names = new Set(observed.map(e => e.name));
    const consoleOpen = syscalls.find(e => e.syscallName === "open") || null;
    let consolePathHex = "";
    if (consoleOpen?.args?.[0]) {
      try {
        const path = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: consoleOpen.args[0], length: 8, rootKind: "process", pid: 1, priv: "U" });
        consolePathHex = path.bytesHex || "";
      } catch {}
    }
    const processes = snap.processes.active.filter(p => p.name === "init" || p.name === "sh").map(p => ({ pid: p.pid, name: p.name, state: p.state, ownedByHart0: p.ownedByHart0 }));
    const outputHex = rec.outputBytesHex || "";
    const uartPrompt = events.filter(e => e.kind === "uart_tx").slice(-2).map(e => Number(e.byte));
    const promptBytesHex = bytesToHex(uartPrompt);
    const hasPrompt = out.includes("init: starting sh") && out.endsWith("$ ") && outputHex.endsWith("2420") && promptBytesHex === "2420";
    const missing = required.filter(n => !names.has(n));
    return met(hasPrompt && missing.length === 0 && consolePathHex === "636f6e736f6c6500" && processes.some(p => p.name === "sh"),
      hasPrompt ? (missing.length ? `Prompt observed; missing named init syscalls: ${missing.join(", ")}` : (consolePathHex !== "636f6e736f6c6500" ? "The first init open path was not observed as console." : "Observed init open(\"console\"), fork, exec, init/sh process state, and raw UART prompt bytes 24 20.")) : "Shell prompt not verified in raw output and UART event bytes.",
      { observedSyscalls: observed, consoleOpen: consoleOpen ? { seq: consoleOpen.seq, args: consoleOpen.args } : null, consolePathHex, processEvidence: processes, outputBytesHex: outputHex.slice(-96), promptBytesHex, promptText: out.slice(-48), currentPc: cpu.pc, currentPrivilege: cpu.privilege });
  },
  async "B1"({ snap, cpu, out, store, met }) {
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const ev = store["B.b1"] || {};
    const shellPid = store.shellPid ?? ev.shellPid;
    const echoed = out.includes("echo hello");
    const noHelloLineYet = !/\nhello\r?\n/.test(out);
    const hasShellPid = shellPid !== null && shellPid !== undefined;
    return met(cur?.name === "echo" && cur?.state === "RUNNING" && hasShellPid && cur?.pid !== shellPid && echoed && noHelloLineYet,
      "Expected child process named echo (not shell pid) stopped at echo entry, with shell input echo present and output hello not yet written.",
      { current: cur || null, shellPid, hasShellPid, echoed, noHelloLineYet });
  },
  async "B2"({ cpu, snap, events, met }) {
    const regs = Object.fromEntries(cpu.registers.map((r) => [r.abi, r.value]));
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const ecall = cpu.instruction?.disasm?.mnemonic === "ecall";
    const num = Number(BigInt(regs.a7));
    let bytes = null;
    try {
      const mem = await ui.client.call("inspect", { kind: "memory", memKind: "virtual", va: regs.a1, length: 5, rootKind: "process", priv: "U" });
      bytes = mem.bytesHex;
    } catch {}
    const hello = bytes === "68656c6c6f";
    return met(ecall && num === 16 && regs.a0 === "0x1" && regs.a2 === "0x5" && cur?.name === "echo" && hello,
      "Expected echo before ecall with a7=SYS_write(16), a0=1, a2=5, and five bytes 'hello' at a1.", { registers: { a7: regs.a7, a0: regs.a0, a1: regs.a1, a2: regs.a2 }, ecall, memoryHex: bytes, process: cur?.name });
  },
  async "B3a"({ cpu, snap, events, store, met }) {
    const ecallPc = store.b3aEcall || store.echoEcall;
    const inTrampoline = cpu.instruction?.image?.kind === "trampoline" || (toBN(cpu.pc) >= toBN("0x3ffffff000") && toBN(cpu.pc) < toBN("0x4000000000"));
    const trapEv = events.find((e) => e.kind === "trap" && e.code === 8 && e.fromPriv === 0 && e.toPriv === 1);
    // The trap entry is directly observable in privilege/CSR/PC state. Event
    // history may be absent at an exact single-step boundary, so it is
    // supplemental evidence rather than a gate.
    return met(cpu.privilege === "S" && cpu.csrs.scause.code === 8 && cpu.csrs.sepc.raw === ecallPc && inTrampoline,
      "Expected S-mode at uservec in trampoline high alias with scause=8 and sepc equal to the ecall PC.", { ecallPc, pc: cpu.pc, privilege: cpu.privilege, scause: cpu.csrs.scause, sepc: cpu.csrs.sepc.raw, trapEvent: trapEv || null });
  },
  async "B3b"({ cpu, snap, events, store, met }) {
    const ecallPc = store.b3aEcall || store.echoEcall;
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const tf = cur?.trapframe;
    const trapEv = events.find((e) => e.kind === "trap" && e.code === 8 && e.fromPriv === 0 && e.toPriv === 1);
    const incremented = tf && ecallPc && tf.epc === "0x" + (BigInt(ecallPc) + 4n).toString(16);
    return met(cpu.privilege === "S" && cpu.csrs.scause.code === 8 && incremented && cur?.name === "echo",
      "Expected usertrap epc increment: saved trapframe.epc = ecall+4 with scause=8 after uservec switched to the kernel page table.", { ecallPc, trapframeEpc: tf?.epc, expectedEpc: ecallPc ? "0x" + (BigInt(ecallPc) + 4n).toString(16) : null, privilege: cpu.privilege, scause: cpu.csrs.scause, kernelSatp: tf?.kernelSatp, kernelTrap: tf?.kernelTrap, trapEvent: trapEv || null });
  },
  async "B4"({ cpu, events, store, met }) {
    const visited = store["B.B4"]?.visited || [];
    const names = visited.map((v) => v.name);
    const required = ["syscall", "sys_write", "filewrite", "consolewrite", "uartwrite", "__return__"];
    const missing = required.filter((x) => !names.includes(x));
    const regs = Object.fromEntries(cpu.registers.map((r) => [r.abi, r.value]));
    const tx = events.filter((e) => e.kind === "uart_tx").slice(-5).map((e) => e.char).join("");
    const journey = store["B.B4"]?.byteJourney;
    const stages = journey?.stages || {};
    const stageHex = Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, v.bytesHex || null]));
    const allStagesMatch = ["user-buffer", "kernel-copy", "uart-tx", "terminal-output"].every((k) => stages[k]?.observed && stages[k]?.bytesHex === "68656c6c6f");
    const helloBytes = tx === "hello" && allStagesMatch;
    return met(missing.length === 0 && regs.a0 === "0x5" && helloBytes,
      missing.length ? `Missing observed kernel path points: ${missing.join(", ")}` : (!allStagesMatch ? "Expected five matching hello bytes at each observed user, kernel-copy, UART_TX, and terminal-output stage." : "Expected observed kernel path and a0=5 after sret, with matching UART_TX and terminal output bytes."),
      { visited: names, a0: regs.a0, uartLast5: tx, byteStages: stages, stageHex, outputDeltaHex: journey?.outputDeltaHex || null });
  },
  async "B5"({ cpu, events, store, met }) {
    const rec = store["B.B5"] || {};
    const seek = rec.seek;
    const replay = rec.replay;
    const verified = seek?.restored?.verified?.includes("output") && seek?.restored?.verified?.includes("events") && seek?.restored?.verified?.includes("position");
    const sameReturn = replay && replay.recordedReturn && replay.position?.cycles === replay.recordedReturn && replay.a0 === "0x5";
    const uartBytes = replay?.uartAfter || events.filter((e) => e.kind === "uart_tx").map((e) => e.byte);
    const lastFive = uartBytes.slice(-5);
    const helloBytes = lastFive.length === 5 && lastFive.every((b, i) => b === "hello".charCodeAt(i));
    const stopAtReturn = replay?.stop?.reason === "breakpoint";
    const newline = rec.newline;
    const newlineFound = newline?.stop?.reason === "breakpoint" && newline.a2 === "0x1" && newline.bytesHex === "0a";
    return met(verified && sameReturn && helloBytes && stopAtReturn && newlineFound,
      "Expected seek verification and identical hello return state, then a separate one-byte newline write at the next write-stub ecall.",
      { restored: seek?.restored || null, seekStop: seek?.stop?.position || null, replay: replay ? { position: replay.position, recordedReturn: replay.recordedReturn, a0: replay.a0, stopReason: replay.stop?.reason, lastFiveBytes: lastFive } : null, newline: newline || null });
  },
  async "C1"({ cpu, snap, events, store, met }) {
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const va = cpu.csrs.stval.raw;
    const invalidPte = store.c1BeforeWalk && store.c1BeforeWalk.status !== "ok" && !store.c1BeforeWalk.permissionFault &&
      store.c1BeforeWalk.levels?.at(-1)?.flags?.V === false;
    const fixtureMatches = store.c1ReferenceBuild === ui.meta.buildId && cpu.csrs.sepc.raw === store.c1FaultPc &&
      cpu.csrs.scause.code === 15 && va === store.c1FaultVa && cur?.pid === store.c1Pid;
    return met(cpu.privilege === "S" && fixtureMatches && cur?.name === "usertests" && invalidPte,
      fixtureMatches ? "Verified live U-mode store fault against the build-bound native fixture; preceding side-effect-free walk found an invalid PTE." : "Missing/mismatched build-bound fixture, live fault, process identity, or invalid-PTE evidence. Explicitly reset and restart C.",
      { stval: va, scause: cpu.csrs.scause, process: cur?.name, pid: cur?.pid, priorWalk: store.c1BeforeWalk, fixtureBuild: store.c1ReferenceBuild });
  },
  async "C2"({ cpu, store, met }) {
    const rec = store["C.C2"] || {};
    const flags = rec.walk?.pteFlags || rec.walk?.levels?.at(-1)?.flags;
    const mapped = rec.walk?.status === "ok" && flags?.W && flags?.R && flags?.U;
    const same = rec.pid === store.c1Pid && rec.pc === store.c1FaultPc;
    const sameRegisters = JSON.stringify(rec.registers) === JSON.stringify(store.c1OriginalRegisters);
    const returned = rec.vmfault?.returnPc === rec.vmfault?.entryRa && rec.vmfault?.returnStop?.reason === "breakpoint";
    const paMatches = rec.vmfault?.returnA0 === rec.walk?.physicalPage;
    const stored = rec.stored && rec.registers?.find(r => r[0] === "a5")?.[1] === rec.stored;
    const retired = rec.step?.reason === "retired";
    const atRetiredPosition = rec.step?.position?.cycles === cpu.position.cycles;
    return met(mapped && same && sameRegisters && returned && paMatches && stored && retired && atRetiredPosition,
      mapped && same && sameRegisters && returned && paMatches && stored && retired && atRetiredPosition ? "Observed vmfault entry and its actual return boundary; returned a0 matches the installed physical page. Original registers/process retried at the same PC and the store retired with its value." : "Retry evidence incomplete: require same-process vmfault entry/return, returned PA matching installed mapping, unchanged original registers, and retired store at the current UI position. Reset and restart C after divergence/budget stop.",
      { firstFaultVa: store.c1FaultVa, originalRegisters: store.c1OriginalRegisters, retry: { pid: rec.pid, pc: rec.pc, registers: rec.registers, flags, vmfault: rec.vmfault, step: rec.step, stored: rec.stored, storedBytesHex: rec.storedBytesHex }, livePcAfterStep: cpu.pc });
  },
  async "C3"({ out, met }) {
    return met(out.includes("test lazy_alloc: OK"), "Expected usertests lazy_alloc to print test lazy_alloc: OK.", { tail: out.slice(-300) });
  },
  async "C4"({ out, store, met }) {
    const rec = store["C.C4"];
    const killed = !!rec && rec.fault?.cause === "0xf" && rec.fault?.stval === `0x${(1n << 38n).toString(16)}` &&
      rec.exit?.pid === rec.fault?.pid && rec.exit?.a0 === "0xffffffffffffffff" && rec.exitStop?.reason === "breakpoint";
    return met(killed,
      killed ? "The real MAXVAplus child faulted at MAXVA and reached same-PID kexit(-1), the failure path whose wait status the guest test asserts." : "Run the bounded real MAXVAplus fault-to-kexit action; reset and restart C if the fault, PID, or -1 exit evidence is missing.",
      { guestRun: !!rec, fault: rec?.fault || null, exit: rec?.exit || null, exitStop: rec?.exitStop || null, transcript: rec?.transcript || out.slice(-300), sourceContract: rec?.sourceContract || "user/usertests.c:2242-2258" });
  },
  async "D1"({ store, met }) {
    const ev = store["D.D1"] || {};
    const syscalls = ev.syscalls || [];
    const actionSyscalls = ev.actionSyscalls || [];
    const names = new Set(actionSyscalls.map((s) => s.name));
    const missingSyscalls = ["pipe", "fork", "exec", "read", "write", "wait", "exit"].filter((n) => !names.has(n));
    const processes = ev.processObs || [];
    const echoPids = [...new Set(processes.filter((p) => p.name === "echo" && p.pid != null).map((p) => p.pid))];
    const wcPids = [...new Set(processes.filter((p) => p.name === "wc" && p.pid != null).map((p) => p.pid))];
    const distinctEchoWc = echoPids.length > 0 && wcPids.length > 0 && !echoPids.some((pid) => wcPids.includes(pid));
    const blocking = ev.blocking || [];
    const blockingNames = blocking.map((b) => b.name);
    const chains = ev.blockingChains || [];
    const pipeTick = actionSyscalls.find((s) => s.name === "pipe")?.tick;
    const blockingChain = chains.find((chain) =>
      Array.isArray(chain) && chain.length === 4 &&
      chain.map((b) => b.name).join("->") === "sleep_prepare->sleep->sched->swtch" &&
      chain.every((b, i) => b && b.pid != null && b.processName && typeof b.tick === "string" && /^0x[0-9a-f]+$/i.test(b.tick) && /^0x800[0-9a-f]+$/i.test(b.pc || "") && (i === 0 || BigInt(b.tick) > BigInt(chain[i - 1].tick)) && (i === 0 || b.order === chain[i - 1].order + 1)) &&
      chain.every((b) => b.pid === chain[0].pid && b.processName === chain[0].processName) && !!pipeTick && BigInt(chain[0].tick) > BigInt(pipeTick)
    );
    const orderedBlocking = !!blockingChain;
    const pipes = ev.pipes || [];
    const pipeEvidence = pipes.filter((p) => p && p.pipe && typeof p.pipe === "object" && Object.keys(p.pipe).length > 0);
    const pipeStates = new Set(pipeEvidence.map((p) => [p.pipe.address, p.pipe.nread, p.pipe.nwrite, p.pipe.readopen, p.pipe.writeopen, p.pipe.bufferedBytes].join(":")));
    const pipeStateChanges = pipeStates.size > 1 && pipeEvidence.some((p) => Number(p.pipe.nread) > 0 || Number(p.pipe.nwrite) > 0 || Number(p.pipe.bufferedBytes) > 0);
    const comparisons = ev.contextVsTrapframeComparisons || [];
    const compared = comparisons.filter((c) => c && c.trapframe && c.savedContext && c.trapframe.epc && c.trapframe.sp && c.trapframe.a0 != null && c.trapframe.a7 != null && c.savedContext.ra && c.savedContext.sp && c.distinction?.savedKernelContextRa && c.distinction?.savedKernelContextSp);
    const userVa = (value) => typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) > 1n && BigInt(value) < (1n << 38n);
    const kernelPc = (value) => typeof value === "string" && /^0x800[0-9a-f]+$/i.test(value);
    const kernelStack = (value) => typeof value === "string" && (/^0x800[0-9a-f]+$/i.test(value) || /^0x3fffff[0-9a-f]+$/i.test(value));
    const validTrapframe = (c) => userVa(c.trapframe.epc) && userVa(c.trapframe.sp) && [c.trapframe.a0, c.trapframe.a7].every((value) => typeof value === "string" && /^0x[0-9a-f]+$/i.test(value));
    const hasRealComparison = compared.length > 0 && compared.some((c) => validTrapframe(c) && kernelPc(c.savedContext.ra) && kernelStack(c.savedContext.sp) && c.distinction.savedKernelContextRa === c.savedContext.ra && c.distinction.savedKernelContextSp === c.savedContext.sp && c.distinction.addressesDiffer && c.trapframe.epc !== c.savedContext.ra);
    const actualOrder = ev.actualObservedOrder || actionSyscalls.map((s) => s.name);
    const hasActualOrder = Array.isArray(actualOrder) && actualOrder.length > 0 && actualOrder[0] === "pipe" && actualOrder.length === actionSyscalls.length && actualOrder.every((n, i) => typeof n === "string" && n === actionSyscalls[i]?.name);
    const eventCursorBeforeInput = ev.eventCursorBeforeInput;
    const syscallCursorValid = typeof eventCursorBeforeInput === "string" && syscalls.length > 0 && syscalls.every((s) => typeof s.seq === "string" && BigInt(s.seq) > BigInt(eventCursorBeforeInput)) && actionSyscalls.length > 0 && actionSyscalls.every((s) => typeof s.seq === "string" && BigInt(s.seq) > BigInt(eventCursorBeforeInput)) && actionSyscalls[0]?.name === "pipe" && actionSyscalls[0]?.seq === syscalls.find((s) => s.name === "pipe")?.seq;
    const outputOk = ev.wcOutputLine === "1 1 6" && ev.sawPrompt === true && typeof ev.outputTail === "string" && /\n\s*1\s+1\s+6\s*\r?\n/.test(ev.outputTail) && ev.outputTail.trimEnd().endsWith("$");
    const ok = missingSyscalls.length === 0 && distinctEchoWc && pipeEvidence.length > 0 && pipeStateChanges && orderedBlocking && hasRealComparison && hasActualOrder && syscallCursorValid && outputOk;
    const problems = [];
    if (!outputOk) problems.push("missing real output '1 1 6' and/or shell prompt");
    if (missingSyscalls.length) problems.push(`missing syscalls: ${missingSyscalls.join(", ")}`);
    if (!distinctEchoWc) problems.push(`missing distinct echo/wc PIDs (echo=${echoPids.join(",") || "none"} wc=${wcPids.join(",") || "none"})`);
    if (!pipeEvidence.length) problems.push("missing real pipe endpoint evidence");
    if (!pipeStateChanges) problems.push("missing observed pipe state changes");
    if (!orderedBlocking) problems.push("missing ordered same-PID chain: sleep_prepare -> sleep -> sched -> swtch");
    if (!hasRealComparison) problems.push("missing trapframe-vs-saved-context comparison from real process inspection");
    if (!hasActualOrder) problems.push("missing actual observed order");
    if (!syscallCursorValid) problems.push("recorded syscalls are missing the pre-input cursor or include pre-action events");
    return met(ok,
      ok ? "Observed real echo hello | wc output, pipe/fork/exec/read/write/wait/exit syscalls, distinct echo/wc processes, pipe endpoints, ordered blocking stops, and trapframe-vs-kernel-context comparison." : `Unmet D1 evidence: ${problems.join("; ")}.`,
      {
        output: { wcOutputLine: ev.wcOutputLine || null, sawPrompt: !!ev.sawPrompt, tail: ev.outputTail || "" },
        observedSyscalls: [...names].sort(),
        retainedSyscalls: actionSyscalls,
        postCursorSyscalls: syscalls,
        eventCursorBeforeInput: eventCursorBeforeInput || null,
        syscallCursorValid,
        actualObservedOrder: actualOrder,
        echoPids,
        wcPids,
        distinctEchoWc,
        pipes: pipeEvidence.slice(-20),
        pipeStateChanges,
        blocking: blocking,
        blockingOrder: blockingNames,
        blockingChains: chains,
        blockingChain: blockingChain || null,
        contextVsTrapframeComparisons: compared.slice(-20),
        processSamples: processes.slice(-40),
      });
  },
  async "E1"({ store, met }) {
    const ev = store["E.E1"] || {};
    const commits = Array.isArray(ev.commits) ? ev.commits : [];
    const problems = [...(ev.captureIssues || [])];
    const isSha = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
    const isHex = (value) => typeof value === "string" && value.length === 2048 && /^(?:[0-9a-f]{2}){1024}$/i.test(value);
    const isEvent = (e) => e && typeof e.seq === "string" && /^0x[0-9a-f]+$/i.test(e.seq) &&
      [e.block, e.sector, e.length].every((v) => typeof v === "string" && /^0x[0-9a-f]+$/i.test(v)) &&
      (e.direction === "write" || e.direction === "read");
    const cursorValid = typeof ev.eventCursorBeforeInput === "string" && /^0x[0-9a-f]+$/i.test(ev.eventCursorBeforeInput);
    const cursor = cursorValid ? BigInt(ev.eventCursorBeforeInput) : null;
    const diskEvents = Array.isArray(ev.diskEvents) ? ev.diskEvents : [];
    const orderedDiskEvents = cursorValid && diskEvents.every((e, i) => isEvent(e) && BigInt(e.seq) > cursor && (i === 0 || BigInt(e.seq) > BigInt(diskEvents[i - 1].seq)));
    const blockNumber = (value) => {
      try { return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) ? Number(BigInt(value)) : null; } catch { return null; }
    };
    const observedDone = (e) => isEvent(e) && e.kind === "disk_done" && diskEvents.some((d) =>
      d.seq === e.seq && d.kind === e.kind && d.direction === e.direction && d.block === e.block && d.sector === e.sector && d.length === e.length);
    const outputOk = ev.output?.promptReturned === true && typeof ev.output.tail === "string" &&
      ev.output.tail.includes("echo hello > note") && ev.output.tail.trimEnd().endsWith("$");
    const finalHeaderOk = ev.finalHeaders?.memory?.n === 0 && ev.finalHeaders?.disk?.n === 0 &&
      ev.finalHeaders?.disk?.rawN === 0 && typeof ev.finalHeaders?.disk?.rawHex === "string";
    const binding = ev.metadataBinding || {};
    const metadataOk = binding.symbol?.name === "write_head" && binding.symbol?.addr && binding.symbol?.size > 0 &&
      binding.bwriteLine === 114 && binding.postBwriteLine === 115 && binding.bwriteRanges?.length > 0 &&
      binding.postBwriteAddr && binding.postBwriteRange?.start === binding.postBwriteAddr;
    if (!cursorValid) problems.push("missing valid pre-input event cursor");
    if (!orderedDiskEvents) problems.push("post-cursor disk request/completion evidence is malformed, unordered, or includes pre-action events");
    if (!metadataOk) problems.push("write_head/bwrite source breakpoints are not validated against target ELF/DWARF metadata");
    if (!outputOk) problems.push("real echo hello > note command output/prompt was not retained");
    if (!finalHeaderOk) problems.push("final shell-prompt state does not prove memory and durable log header n=0");
    if (ev.overCommitBound || ev.observedNonemptyCommitCount > (ev.maxCommitBound || 4)) problems.push("nonempty transaction count exceeded the bounded capture limit");
    if (commits.length === 0 || commits.length !== ev.observedNonemptyCommitCount) problems.push("no complete before/after evidence for every observed nonempty transaction");
    const transactionSummaries = [];
    let anyModified = false;
    for (const tx of commits) {
      const before = tx.before || {};
      const after = tx.after || {};
      const preH = before.headers || {};
      const postH = after.headers || {};
      const n = Number(preH.memory?.n);
      const blocks = Array.isArray(before.blocks) ? before.blocks : [];
      const beforeBranch = before.branch || {};
      const afterBranch = after.branch || {};
      const logstart = Number(preH.logStart);
      const commitEvent = tx.headerCommitEvent;
      const logData = Array.isArray(tx.logDataWrites) ? tx.logDataWrites : [];
      const installs = Array.isArray(tx.installHomeWrites) ? tx.installHomeWrites : [];
      const clear = tx.clearHeaderWrite;
      const beforeHeaderOk = n > 0 && preH.disk?.n === 0 && preH.disk?.rawN === 0 && typeof preH.disk?.rawHex === "string";
      const afterHeaderOk = postH.disk?.n === n && postH.disk?.rawN === n && postH.memory?.n === n &&
        JSON.stringify(postH.disk?.blocks || []) === JSON.stringify(postH.memory?.blocks || []) && typeof postH.disk?.rawHex === "string";
      const digestsOk = isSha(beforeBranch.digest) && isSha(afterBranch.digest) && beforeBranch.digest !== afterBranch.digest;
      const completeBlocks = blocks.length === n && blocks.every((b) => Number.isSafeInteger(b.homeBlock) && Number.isSafeInteger(b.logBlock) &&
        isHex(b.logBlockHex) && isHex(b.homeBlockHex) && isHex(b.cachedHomeBlockHex) && isSha(b.logBlockSha256) &&
        isSha(b.homeBlockSha256) && isSha(b.cachedHomeBlockSha256) && b.loggedMatchesCached);
      const afterBlocks = Array.isArray(after.blocks) ? after.blocks : [];
      const afterBlockSnapshotOk = afterBlocks.length === blocks.length && blocks.every((b) => {
        const a = afterBlocks.find((x) => x.tail === b.tail && x.homeBlock === b.homeBlock && x.logBlock === b.logBlock);
        return a && a.logBlockHex === b.logBlockHex && a.logBlockSha256 === b.logBlockSha256 && a.cachedHomeBlockHex === b.cachedHomeBlockHex && a.homeBlockHex === b.homeBlockHex;
      });
      const changed = blocks.some((b) => b.loggedDiffersFromDurableHome || b.cachedDiffersFromDurableHome);
      anyModified ||= changed;
      const expectedLogBlocks = blocks.map((b) => b.logBlock);
      const expectedHomes = blocks.map((b) => b.homeBlock);
      const logDataOk = logData.length >= n && logData.every(observedDone) && expectedLogBlocks.every((block) => logData.some((e) => e.direction === "write" && blockNumber(e.block) === block));
      const validCommitSeq = observedDone(commitEvent) && /^0x[0-9a-f]+$/i.test(tx.entrySeq || "");
      const commitOk = validCommitSeq && commitEvent.direction === "write" && blockNumber(commitEvent.block) === logstart &&
        BigInt(commitEvent.seq) > BigInt(tx.entrySeq) && logData.every((e) => isEvent(e) && BigInt(e.seq) < BigInt(commitEvent.seq));
      const installOk = validCommitSeq && installs.length >= n && installs.every(observedDone) && expectedHomes.every((block) => installs.some((e) => e.direction === "write" && blockNumber(e.block) === block)) &&
        installs.every((e) => BigInt(e.seq) > BigInt(commitEvent.seq));
      const clearOk = observedDone(clear) && clear.direction === "write" && blockNumber(clear.block) === logstart &&
        Number(tx.clearHeaders?.disk?.n) === 0 && Number(tx.clearHeaders?.memory?.n) === 0 && installs.every((e) => isEvent(e) && BigInt(e.seq) < BigInt(clear.seq));
      if (!beforeHeaderOk) problems.push(`${tx.id}: before branch lacks a nonempty memory header over durable n=0`);
      if (!afterHeaderOk) problems.push(`${tx.id}: after branch does not prove completed nonempty disk header matching memory header`);
      if (!digestsOk) problems.push(`${tx.id}: before/after branch digests are missing or do not differ`);
      if (!completeBlocks) problems.push(`${tx.id}: separate log/home/cached block bytes and SHA-256 evidence is incomplete`);
      if (!afterBlockSnapshotOk) problems.push(`${tx.id}: after-header block bytes/hashes do not match the captured logged/home/cached transaction blocks`);
      if (!changed) problems.push(`${tx.id}: no modified block differs between durable home and logged/cached bytes`);
      if (!logDataOk) problems.push(`${tx.id}: completed log-data writes do not precede the nonempty header write`);
      if (!commitOk) problems.push(`${tx.id}: missing completed disk_done write to log.start for the nonempty header commit`);
      if (!installOk) problems.push(`${tx.id}: missing install_trans home-block writes after commit`);
      if (!clearOk) problems.push(`${tx.id}: missing later completed header-clearing write with durable n=0`);
      transactionSummaries.push({
        id: tx.id, startSeq: tx.startSeq, entrySeq: tx.entrySeq, logStart: preH.logStart,
        beforeBranch, afterBranch, memoryHeaderBefore: preH.memory, diskHeaderBefore: preH.disk,
        memoryHeaderAfter: postH.memory, diskHeaderAfter: postH.disk,
        blocks, afterHeaderBlocks: afterBlocks, afterHeaderBlocksMatch: afterBlockSnapshotOk,
        logDataWrites: logData, headerCommitEvent: commitEvent,
        installHomeWrites: installs, clearHeaderWrite: clear, clearHeaders: tx.clearHeaders || null,
        orderedPhases: tx.phasedEvents || [], containsHelloLineBytes: blocks.some((b) => b.containsHelloLineBytes),
      });
    }
    const helloLineTransactions = commits.filter((tx) => (tx.before?.blocks || []).some((b) => b.containsHelloLineBytes));
    if (!helloLineTransactions.length) problems.push("no transaction block evidence contains the real hello\\n bytes");
    const phaseWrites = Array.isArray(ev.phasedDiskWrites) ? ev.phasedDiskWrites : [];
    const requiredPhases = ["log-data", "nonempty-header-commit", "install-home", "header-clear"];
    const phasePresence = Object.fromEntries(requiredPhases.map((phase) => [phase, phaseWrites.some((e) => e.phase === phase && e.kind === "disk_done" && e.direction === "write")]));
    if (requiredPhases.some((phase) => !phasePresence[phase])) problems.push(`missing ordered completed disk-write phase(s): ${requiredPhases.filter((p) => !phasePresence[p]).join(", ")}`);
    const phasesOrdered = commits.every((tx) => {
      const firstData = tx.logDataWrites?.[0];
      const commit = tx.headerCommitEvent;
      const firstInstall = tx.installHomeWrites?.[0];
      const clear = tx.clearHeaderWrite;
      return observedDone(firstData) && observedDone(commit) && observedDone(firstInstall) && observedDone(clear) &&
        BigInt(firstData.seq) < BigInt(commit.seq) && BigInt(commit.seq) < BigInt(firstInstall.seq) && BigInt(firstInstall.seq) < BigInt(clear.seq);
    });
    if (!phasesOrdered) problems.push("observed write phases are not ordered log-data -> nonempty header commit -> home install -> header clear");
    const ok = problems.length === 0 && anyModified && outputOk && finalHeaderOk && commits.length > 0 && commits.length <= 4;
    return met(ok,
      ok ? `Captured ${commits.length} real nonempty redo-log transactions, their completed log/header/install/clear writes, and before/after disk branches; the shell prompt returned.` : `Unmet E1 evidence: ${[...new Set(problems)].join("; ")}`,
      {
        transactionCount: commits.length, observedNonemptyCommitCount: ev.observedNonemptyCommitCount,
        eventCursorBeforeInput: ev.eventCursorBeforeInput || null, metadataBinding: binding,
        output: ev.output || null, finalHeaders: ev.finalHeaders || null, captureIssues: ev.captureIssues || [],
        orderedDiskEvents: diskEvents, phasedDiskWrites: phaseWrites, phasePresence, phasesOrdered,
        modifiedBlockDifferenceObserved: anyModified, helloLineTransactionIds: helloLineTransactions.map((tx) => tx.id),
        transactions: transactionSummaries,
      });
  },
  async "E2"({ store, met }) {
    const e1 = store["E.E1"] || {};
    const ev = store["E.E2"] || {};
    const commits = Array.isArray(e1.commits) ? e1.commits : [];
    const results = Array.isArray(ev.results) ? ev.results : [];
    const problems = [];
    const isSha = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
    const targetTx = commits.find((tx) => (tx.before?.blocks || []).some((b) => b.containsHelloLineBytes));
    if (!commits.length || ev.observedTransactionCount !== commits.length || results.length !== commits.length * 2) {
      problems.push("before/after recovery evidence is not paired for every observed transaction");
    }
    const pairs = commits.map((tx) => ({
      transactionId: tx.id,
      before: results.find((r) => r.transactionId === tx.id && r.phase === "before") || null,
      after: results.find((r) => r.transactionId === tx.id && r.phase === "after") || null,
    }));
    let allBranchDigests = pairs.length > 0;
    let allHeadersCleared = pairs.length > 0;
    let beforeBlocksMatch = pairs.length > 0;
    let afterBlocksMatch = pairs.length > 0;
    let beforeCatValid = pairs.length > 0;
    let afterRecoveryValid = pairs.length > 0;
    for (const pair of pairs) {
      const tx = commits.find((t) => t.id === pair.transactionId);
      for (const [phase, r] of [["before", pair.before], ["after", pair.after]]) {
        const saved = tx?.[phase]?.branch;
        const branchValid = !!r && r.rebooted === true && r.digestMatches === true && isSha(saved?.digest) &&
          r.branchDigest === saved.digest && r.savedBranchDigest === saved.digest && r.restoredDigest === saved.digest && isSha(r.postRecoveryDigest);
        if (!branchValid) allBranchDigests = false;
        const h = r?.filesystemAfterRecovery;
        const headerValid = h?.memory?.n === 0 && h?.disk?.n === 0 && h?.disk?.rawN === 0 && typeof h.disk.rawHex === "string";
        if (!headerValid) allHeadersCleared = false;
        const catValid = r?.cat?.command === "cat note" && r.cat.commandEchoed === true && r.cat.promptReturned === true;
        if (!catValid) beforeCatValid = false;
        if (phase === "before") {
          if (r?.recoveryLogSeen || (r?.recoveryLines || []).length !== 0 || r?.postRecoveryDigest !== saved?.digest) allBranchDigests = false;
          const blocks = r?.recoveredBlocks || [];
          const blockOk = blocks.length === (tx?.before?.blocks || []).length && blocks.every((b) =>
            typeof b.durableHex === "string" && b.durableHex === b.expectedBeforeHomeHex && isSha(b.durableSha256) && b.durableSha256 === b.expectedBeforeHomeSha256 && b.durableMatchesBeforeHome);
          if (!blockOk) beforeBlocksMatch = false;
        } else {
          const expectedBlocks = tx?.before?.blocks || [];
          const blocks = r?.recoveredBlocks || [];
          const blockOk = blocks.length === expectedBlocks.length && blocks.every((b) =>
            typeof b.durableHex === "string" && b.durableHex === b.expectedLoggedHex && b.durableHex === b.expectedCachedHomeHex &&
            isSha(b.durableSha256) && b.durableSha256 === b.expectedLoggedSha256 && b.durableSha256 === b.expectedCachedHomeSha256 && b.durableMatchesExpectedLog);
          if (!blockOk) afterBlocksMatch = false;
          const linesMatch = expectedBlocks.every((b) => (r?.recoveryLines || []).some((line) => line.tail === b.tail && line.homeBlock === b.homeBlock));
          if (!r?.recoveryLogSeen || !linesMatch || r?.postRecoveryDigest === saved?.digest) afterRecoveryValid = false;
        }
      }
    }
    const targetBefore = targetTx ? pairs.find((p) => p.transactionId === targetTx.id)?.before : null;
    const targetAfter = targetTx ? pairs.find((p) => p.transactionId === targetTx.id)?.after : null;
    const targetBeforeNoHello = !!targetBefore?.cat && !targetBefore.cat.hasHelloLine;
    const helloBlocks = targetTx?.before?.blocks?.filter((b) => b.containsHelloLineBytes) || [];
    const targetBeforeHomeNoHello = !!targetTx && helloBlocks.length > 0 && helloBlocks.every((expected) => {
      const recovered = targetBefore?.recoveredBlocks?.find((b) => b.homeBlock === expected.homeBlock);
      return !!recovered && typeof recovered.durableHex === "string" && !recovered.durableHex.includes("68656c6c6f0a") &&
        recovered.durableHex === expected.homeBlockHex;
    });
    const targetAfterHello = !!targetAfter?.cat && targetAfter.cat.hasHelloLine;
    if (!allBranchDigests) problems.push("branch save/restore/post-recovery digests do not prove a matching before snapshot and a distinct recovered after disk");
    if (!allHeadersCleared) problems.push("a rebooted branch does not show memory and durable header n=0 with raw header bytes");
    if (!beforeBlocksMatch) problems.push("before-commit reboot installed or changed a captured transaction home block");
    if (!afterBlocksMatch) problems.push("after-commit recovered home bytes/SHA-256 do not equal expected durable logged bytes");
    if (!beforeCatValid) problems.push("cat note did not produce a real echoed command and shell prompt on every before/after branch");
    if (!afterRecoveryValid) problems.push("after-commit boot lacks transaction-specific recovering tail/dst lines or a post-recovery digest change");
    if (!targetTx) problems.push("no transaction with committed hello\\n bytes was paired for recovery");
    if (!targetBeforeNoHello || !targetBeforeHomeNoHello) problems.push("before-commit branch for the hello\\n transaction shows a committed hello line or changed its pre-commit home block");
    if (!targetAfterHello) problems.push("after-commit branch for the hello\\n transaction did not print real hello plus newline");
    const ok = problems.length === 0;
    return met(ok,
      ok ? `Verified ${pairs.length} paired before/after transaction branches: uncommitted home bytes remain unchanged, committed log bytes recover to home, and cat note prints hello after the transaction containing hello\\n.` : `Unmet E2 evidence: ${[...new Set(problems)].join("; ")}`,
      {
        observedTransactionCount: ev.observedTransactionCount ?? commits.length,
        transactionPairCount: pairs.length, targetHelloTransactionId: targetTx?.id || null,
        beforeBranchNoHelloLine: targetBeforeNoHello, beforeHelloHomeBytesUnchanged: targetBeforeHomeNoHello, afterBranchHelloLine: targetAfterHello,
        allBranchDigests, allHeadersCleared, beforeBlocksMatch, afterBlocksMatch,
        beforeCatValid, afterRecoveryValid, pairs,
      });
  },
};

// ------------------------------------------------------------------ theme/init/keys/service worker

function showStorageDegradedNotice() {
  if (ui.storageNoticeShown) return;
  ui.storageNoticeShown = true;
  const text = "Browser storage denied — session continues in memory; recipes/notes won't persist.";
  const notice = h("span", { id: "storageNotice", class: "storage-notice small", role: "status", text });
  $("#statusBadge").after(notice);
  toast(text, 7000);
}

function initTheme() {
  let saved = null;
  try { saved = window.localStorage.getItem("xv6-lab-theme"); }
  catch { ui.storageUnavailable = true; }
  const theme = saved === "dark" || (saved !== "light" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  $("#btnTheme").textContent = theme === "dark" ? "Light" : "Dark";
  if (ui.storageUnavailable) showStorageDegradedNotice();
}

function toggleTheme() {
  const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { window.localStorage.setItem("xv6-lab-theme", next); }
  catch { ui.storageUnavailable = true; showStorageDegradedNotice(); }
  $("#btnTheme").textContent = next === "dark" ? "Light" : "Dark";
}

function toggleShortcutHelp(force) {
  const dialog = $("#shortcutHelp");
  const opening = force ?? dialog.hidden;
  dialog.hidden = !opening;
  if (opening) $("#btnShortcutClose").focus();
  else $("#btnHelp").focus();
}

let commandPalettePreviousFocus = null;
let commandPaletteVisibleCommands = [];
let commandPaletteActiveIndex = 0;
const INSPECTOR_COMMANDS = [
  ["overview", "Overview"], ["memory", "Memory & Sv39"], ["processes", "Processes"],
  ["traps", "Traps & calls"], ["files", "Files & devices"], ["timeline", "Timeline"],
  ["guided", "Guided investigations"], ["recipe", "Share"]
];
const COMMAND_PALETTE_COMMANDS = [
  { id: "run", label: "Run", category: "Transport", shortcut: "Space", run: () => doRun() },
  { id: "pause", label: "Pause", category: "Transport", shortcut: "Space", run: () => doPause() },
  { id: "step", label: "Step", category: "Transport", shortcut: "S", run: () => doStep() },
  { id: "back", label: "Back", category: "Transport", shortcut: "B", run: () => doBack() },
  { id: "next-line", label: "Next line", category: "Transport", shortcut: "N", run: () => doNext() },
  { id: "reset", label: "Reset", category: "Transport", shortcut: "R", run: () => doResetFromUI(false) },
  { id: "boot-entry", label: "Boot from entry", category: "Transport", shortcut: "E", run: () => doBootEntry() },
  { id: "run-shell", label: "Run to shell", category: "Transport", shortcut: "G", run: () => doRunToShell() },
  ...INSPECTOR_COMMANDS.map(([id, label], i) => ({ id: `inspector-${id}`, label: `Inspector: ${label}`, category: "Navigation", shortcut: String(i + 1), run: () => switchInspector(id) })),
  { id: "source-view", label: "Source", category: "Navigation", run: () => $("#tabSource").click() },
  { id: "disassembly-view", label: "Disassembly", category: "Navigation", run: () => $("#tabDisasm").click() },
  ...LESSONS.map((lesson) => ({ id: `lesson-${lesson.id.toLowerCase()}`, label: `Lesson ${lesson.id}`, category: "Lessons", run: () => { ui.lessonId = lesson.id; switchInspector("guided"); } })),
  { id: "toggle-theme", label: "Toggle theme", category: "Appearance & help", shortcut: "T", run: () => toggleTheme() },
  { id: "keyboard-help", label: "Keyboard shortcuts help", category: "Appearance & help", shortcut: "?", run: () => { toggleShortcutHelp(true); return "preserve-focus"; } },
  { id: "close-palette", label: "Close palette", category: "Appearance & help", shortcut: "Esc", run: () => closeCommandPalette() }
];
function isPaletteSubsequence(needle, haystack) {
  let at = 0;
  for (const ch of haystack) if (ch === needle[at]) at++;
  return at === needle.length;
}
function paletteMatches(command, query) {
  const words = `${command.label} ${command.category} ${command.shortcut || ""}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean).every((token) => words.some((word) => word.includes(token) || isPaletteSubsequence(token, word)));
}
function renderCommandPaletteResults(preferredId = null) {
  const list = $("#commandPaletteResults");
  const query = $("#commandPaletteInput").value;
  commandPaletteVisibleCommands = COMMAND_PALETTE_COMMANDS.filter((command) => paletteMatches(command, query));
  const preservedIndex = preferredId ? commandPaletteVisibleCommands.findIndex((command) => command.id === preferredId) : -1;
  commandPaletteActiveIndex = preservedIndex >= 0 ? preservedIndex : Math.min(commandPaletteActiveIndex, Math.max(0, commandPaletteVisibleCommands.length - 1));
  list.replaceChildren();
  commandPaletteVisibleCommands.forEach((command, index) => {
    const option = h("div", { id: `command-option-${command.id}`, class: "command-palette-option", role: "option", "aria-selected": String(index === commandPaletteActiveIndex), dataset: { commandId: command.id } },
      h("span", { class: "command-palette-option-label", text: command.label }),
      h("span", { class: "command-palette-option-meta", text: command.shortcut ? `${command.category} · ${command.shortcut}` : command.category }));
    option.addEventListener("click", () => activatePaletteCommand(index));
    list.append(option);
  });
  const empty = $("#commandPaletteEmpty");
  empty.hidden = commandPaletteVisibleCommands.length !== 0;
  const active = commandPaletteVisibleCommands[commandPaletteActiveIndex];
  for (const owner of [$("#commandPaletteInput"), list]) {
    if (active) owner.setAttribute("aria-activedescendant", `command-option-${active.id}`);
    else owner.removeAttribute("aria-activedescendant");
  }
}
function setCommandPaletteActive(index) {
  if (!commandPaletteVisibleCommands.length) return;
  commandPaletteActiveIndex = (index + commandPaletteVisibleCommands.length) % commandPaletteVisibleCommands.length;
  renderCommandPaletteResults(commandPaletteVisibleCommands[commandPaletteActiveIndex].id);
  const active = $("#command-option-" + commandPaletteVisibleCommands[commandPaletteActiveIndex].id);
  active?.scrollIntoView({ block: "nearest" });
}
function activatePaletteCommand(index = commandPaletteActiveIndex) {
  const command = commandPaletteVisibleCommands[index];
  if (!command) return;
  const preserveFocus = command.run() === "preserve-focus";
  if (!$("#commandPalette").hidden) closeCommandPalette(!preserveFocus);
}
function openCommandPalette() {
  const dialog = $("#commandPalette");
  if (!dialog.hidden) return;
  commandPalettePreviousFocus = document.activeElement;
  dialog.hidden = false;
  const input = $("#commandPaletteInput");
  input.value = "";
  input.setAttribute("aria-expanded", "true");
  commandPaletteActiveIndex = 0;
  renderCommandPaletteResults();
  input.focus();
}
function closeCommandPalette(restoreFocus = true) {
  const dialog = $("#commandPalette");
  if (dialog.hidden) return;
  dialog.hidden = true;
  $("#commandPaletteInput").setAttribute("aria-expanded", "false");
  const restore = commandPalettePreviousFocus;
  commandPalettePreviousFocus = null;
  if (restoreFocus && restore?.isConnected) restore.focus();
}
function handleCommandPaletteKeydown(ev) {
  const dialog = $("#commandPalette");
  if (dialog.hidden) return false;
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "k") { ev.preventDefault(); return true; }
  if (ev.key === "Escape") { ev.preventDefault(); closeCommandPalette(); return true; }
  const input = $("#commandPaletteInput");
  const list = $("#commandPaletteResults");
  const close = $("#commandPaletteClose");
  if (ev.key === "Tab") {
    const cycle = [input, list, close];
    const at = cycle.indexOf(document.activeElement);
    const next = (at + (ev.shiftKey ? cycle.length - 1 : 1)) % cycle.length;
    ev.preventDefault(); cycle[next].focus(); return true;
  }
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    const delta = ev.key === "ArrowDown" ? 1 : -1;
    setCommandPaletteActive(commandPaletteActiveIndex + delta); return true;
  }
  if (ev.key === "Enter" && (document.activeElement === input || document.activeElement === list)) {
    ev.preventDefault(); activatePaletteCommand(); return true;
  }
  return true;
}

function setLayoutMode(mode, { focus = true } = {}) {
  ui.memoryRenderSeq++;
  ui.layoutMode = mode;
  ui.courseUiVersion++;
  const course = mode === "course";
  const main = $("#main");
  main.dataset.layout = course ? "course" : "explorer";
  $("#courseView").hidden = !course;
  $("#mobilePaneSwitcher").hidden = course;
  $(".left-workspace").hidden = course;
  $("#rightWorkspace").hidden = course;
  const toggle = $("#btnLayout");
  toggle.setAttribute("aria-pressed", String(course));
  toggle.setAttribute("aria-label", course ? "Switch to Explorer layout" : "Switch to Course Companion layout");
  toggle.textContent = course ? "Explorer" : "Course Companion";
  if (course) {
    renderCourse({ focus: false });
    main.scrollTop = 0;
    if (focus) $("#courseHeading").focus({ preventScroll: true });
  } else if (focus) toggle.focus({ preventScroll: true });
}

function courseChapterByNumber(number) { return BOOK_CHAPTERS.find((chapter) => chapter.number === number); }
function courseWalkthrough() { return COURSE_WALKTHROUGHS[ui.courseChapter]; }
function courseLesson() { return lessonById(courseWalkthrough()?.lessonId); }
function courseStepIndex() { return ui.courseStepIndices[ui.courseChapter] || 0; }
function courseStep() { return courseWalkthrough()?.steps[courseStepIndex()]; }

function focusCourseQuestion() {
  const main = $("#main");
  const heading = $("#courseLesson .course-step h2");
  if (!heading) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  const mainRect = main.getBoundingClientRect();
  const headingRect = heading.getBoundingClientRect();
  const margin = 16;
  if (headingRect.top < mainRect.top + margin) main.scrollTop -= mainRect.top + margin - headingRect.top;
  else if (headingRect.bottom > mainRect.bottom - margin) main.scrollTop += headingRect.bottom - (mainRect.bottom - margin);
}

function courseLink(link, label = link.title) {
  return h("a", { class: "course-link", href: link.url, target: "_blank", rel: "noopener noreferrer", text: label });
}

function renderCourse({ focus = false } = {}) {
  const nav = $("#courseChapters"), article = $("#courseLesson");
  const previousLiveStatus = article.querySelector(".course-live-status");
  const previousRailScrollLeft = nav.querySelector("#chapterRail")?.scrollLeft || 0;
  nav.replaceChildren(h("h2", { text: "Book chapters" }));
  const rail = h("div", { id: "chapterRail", class: "course-chapter-rail" });
  rail.append(h("button", { class: `chapter-link${ui.courseChapter === "start" ? " active" : ""}`, "aria-current": ui.courseChapter === "start" ? "page" : undefined, text: "Course overview", onclick: () => selectCourseChapter("start") }));
  for (const chapter of BOOK_CHAPTERS) {
    rail.append(h("button", { class: `chapter-link${ui.courseChapter === chapter.number ? " active" : ""}`, "aria-current": ui.courseChapter === chapter.number ? "page" : undefined, text: `${chapter.number}. ${chapter.title}`, onclick: () => selectCourseChapter(chapter.number) }));
  }
  nav.append(rail);
  rail.scrollLeft = previousRailScrollLeft;
  article.replaceChildren();
  article.append(h("p", { class: "eyebrow", text: COURSE_EDITION.name }), h("h2", { id: "courseHeading", tabindex: "-1", text: ui.courseChapter === "start" ? "Course Companion" : `Chapter ${ui.courseChapter}: ${courseChapterByNumber(ui.courseChapter)?.title || ""}` }));
  if (ui.client?.crashed) article.append(h("p", { class: "callout error", role: "alert", text: "The xv6 worker is unavailable, so its previous live state is lost. Open Explorer (the full workbench) and choose “Restart from clean image” to start again." }));

  if (ui.courseChapter === "start") {
    article.append(h("p", { class: "course-lead", text: "Use the chapter index to read the book in order. Each chapter has a short set of questions with a live check in xv6; the check records only the events and values named in that question. Opening a question does not run or move xv6. Here, “guest” means xv6 running in this page." }));
    article.append(h("p", { text: `${COURSE_EDITION.book}. The chapter list and lab names below are from this specific MIT offering and book edition.` }));
    article.append(courseLink({ url: COURSE_EDITION.courseUrl, title: "Official course home" }, "Official MIT 6.S081 Fall 2020 course site"), courseLink({ url: COURSE_EDITION.bookUrl, title: "Official xv6 book" }, "Official xv6 RISC-V rev. 1 book PDF (August 31, 2020)"));
    article.append(h("h2", { text: "Live walkthroughs" }), h("p", { text: "Each check runs real xv6 and shows the evidence it recorded. You can move between questions without changing the guest." }));
    article.append(h("p", { class: "callout note", text: "Chapter 4 follows a write system call from the echo program into the kernel and through xv6's saved return address. It stops there; it does not trace the later console output or offer replay steps." }));
    article.append(h("button", { class: "btn primary", text: "Open Chapter 4 live walkthrough", onclick: () => { selectCourseChapter(4, { focus: false }); ui.courseWalkthroughActive[4] = true; ui.courseStepIndices[4] = 0; renderCourse({ focus: true }); } }));
    renderOfficialLabIndex(article);
    if (focus) $("#courseHeading").focus({ preventScroll: true });
    return;
  }

  const chapter = courseChapterByNumber(ui.courseChapter);
  if (!chapter) return;
  article.append(h("p", { class: "course-goal", text: `Reading goal: ${chapter.goal}` }));
  article.append(courseLink({ url: COURSE_EDITION.bookUrl, title: "Official book PDF" }, `Read Chapter ${chapter.number} · book pages ${chapter.pages}`));
  const related = OFFICIAL_LABS.filter((lab) => lab.chapter === chapter.number);
  const walkthroughConfig = COURSE_WALKTHROUGHS[chapter.number];
  if (walkthroughConfig) {
    const walkthrough = h("section", { class: "course-walkthrough" },
      h("div", { class: "course-walkthrough-head" }, h("div", {}, h("p", { class: "course-kicker", text: "Course Companion · live investigation" }), h("h2", { text: walkthroughConfig.title })),
        h("p", { class: "course-progress", role: "progressbar", "aria-label": "Questions checked with xv6", "aria-valuemin": "0", "aria-valuemax": String(walkthroughConfig.steps.length), "aria-valuenow": String(courseObservedCount(walkthroughConfig)), text: courseProgressLabel(walkthroughConfig) })),
      h("p", { class: "course-walkthrough-intro", text: "Work through these questions in order. Opening a question only changes the lesson view; xv6 runs only when you choose its check." }),
      renderCourseMap(walkthroughConfig));
    if (!ui.courseWalkthroughActive[chapter.number]) walkthrough.append(h("button", { class: "btn primary", text: "Begin at question 1", onclick: () => { ui.courseWalkthroughActive[chapter.number] = true; ui.courseStepIndices[chapter.number] = 0; ui.courseUiVersion++; renderCourse(); focusCourseQuestion(); } }));
    article.append(walkthrough);
    if (ui.courseWalkthroughActive[chapter.number]) renderCourseStep(article, previousLiveStatus);
  } else {
    article.append(h("p", { class: "callout warn", text: "Reading and official assignment links only. This chapter has no live xv6 questions or checked results in this companion." }));
  }
  if (related.length) {
    const section = h("section", { class: "course-assignments" });
    section.append(h("h2", { text: "Official assignment links · separate from the walkthrough" }), h("p", { text: `These are assignments from ${COURSE_EDITION.name}; this companion does not implement them.` }));
    for (const lab of related) section.append(h("div", { class: "course-assignment" }, courseLink(lab, `MIT Lab: ${lab.title}`), h("p", { text: lab.topic })));
    article.append(section);
  } else {
    article.append(h("section", { class: "course-assignments" },
      h("h2", { text: "Official assignment links · separate from the walkthrough" }),
      h("p", { text: `No official lab is listed for this chapter in ${COURSE_EDITION.name}. This companion walkthrough is not an assignment.` })));
  }
  if (focus) $("#courseHeading").focus({ preventScroll: true });
}

function selectCourseChapter(number, { focus = true } = {}) {
  ui.courseChapter = number;
  ui.courseUiVersion++;
  renderCourse({ focus });
  if (focus) $("#main").scrollTop = 0;
  if (innerWidth <= 760) $("#courseChapters .chapter-link.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderOfficialLabIndex(root) {
  const section = h("section", { class: "course-assignments" });
  section.append(h("h2", { text: "Official assignment directory" }), h("p", { text: "Each link opens the specific Fall 2020 MIT lab. Links are not claims of live support." }));
  for (const lab of OFFICIAL_LABS) {
    const chapter = courseChapterByNumber(lab.chapter);
    section.append(h("div", { class: "course-assignment" }, courseLink(lab, `Lab: ${lab.title} · related to Chapter ${lab.chapter} (${chapter.title})`), h("p", { text: lab.topic })));
  }
  root.append(section);
}

function renderCourseStep(article, previousLiveStatus = null) {
  const walkthrough = courseWalkthrough();
  const lesson = courseLesson();
  const config = courseStep();
  const step = lesson?.steps.find((candidate) => candidate.id === config.stepId);
  if (!lesson || !step || !config) return;
  const st = lessonStateFor(lesson.id, step.id);
  const actions = step.actions || [];
  const controls = h("div", { class: "course-action-controls" });
  const liveStatus = courseActionStatusFor(ui.courseChapter, lesson.id, step.id, actionIdentity(actions));
  if (!st.done) {
    for (const action of actions) controls.append(h("button", { class: "btn primary", "data-course-action": "true", disabled: !canRunCourseAction(), text: "Run this check in xv6", "aria-label": `Run check in xv6: ${config.action}`, onclick: () => runCourseLessonAction(lesson, step, action) }));
  }
  const livePosition = ui.snapshot?.cpu?.position?.cycles;
  const evidencePosition = st.evidence?.position;
  const stillAtEvidence = Boolean(st.done && evidencePosition && livePosition === evidencePosition && !ui.running && !ui.client?.crashed);
  const courseStepSection = h("section", { class: "course-step" },
    h("p", { class: "course-step-count", text: `Question ${courseStepIndex() + 1} of ${walkthrough.steps.length}` }),
    h("h2", { text: config.title }),
    h("p", { class: "course-question", text: config.question }),
    h("p", { class: "course-action", text: config.action }),
    !st.done ? controls : null,
    !st.done ? h("p", { class: "course-action-blocked", "data-course-action-blocked": "true", hidden: !courseActionBlockedReason(), role: "status", text: courseActionBlockedReason() }) : null,
    st.done ? h("div", { class: `course-observation${stillAtEvidence ? " current" : " historical"}` },
      h("h3", { text: "What xv6 showed" }),
      h("p", { "data-course-observation-status": "true", class: "course-observation-status", text: courseObservationStatus(st, evidencePosition) }),
      h("p", { text: courseObservationHow(config) }),
      h("p", { text: courseObservation(config, st) })) : null,
    st.done ? renderCourseEvidence(config, st) : null,
    st.evidence ? h("details", { class: "course-raw" }, h("summary", { text: st.done ? config.rawLabel : "Technical evidence details" }), h("pre", { class: "hexdump", text: JSON.stringify(st.evidence, null, 2) })) : null,
    h("p", { class: "course-interpretation" }, h("strong", { text: "How to read this · " }), document.createTextNode(config.meaning)),
  );
  if (liveStatus) {
    const statusNode = previousLiveStatus || h("p", { role: "status", "aria-live": "polite", "aria-atomic": "true", tabindex: "-1" });
    statusNode.className = `course-live-status ${liveStatus.kind}`;
    statusNode.textContent = liveStatus.text;
    const next = st.done ? courseStepSection.querySelector(".course-observation") : courseStepSection.querySelector(".course-interpretation");
    courseStepSection.insertBefore(statusNode, next);
    if (liveStatus.details) courseStepSection.insertBefore(
      h("details", { class: "course-raw course-action-error" }, h("summary", { text: "Technical details" }), h("pre", { class: "hexdump", text: liveStatus.details })),
      statusNode.nextSibling,
    );
  }
  article.append(courseStepSection);
  article.append(
    h("p", { class: "course-explorer-help", text: step.source ? "Explorer is the full workbench. Open the matching code line or inspect xv6’s current position; switching views does not run or move xv6." : "Explorer is the full workbench. Inspect xv6’s current position there; switching views does not run or move xv6." }),
    step.source
      ? h("button", { class: "link course-source-link", text: `Show ${step.source.file}:${step.source.line} in Explorer`, onclick: () => { setLayoutMode("explorer"); openSource(step.source.file, step.source.line); } })
      : null,
    h("button", { class: "btn course-open-explorer", text: "Open Explorer (full workbench)", onclick: () => setLayoutMode("explorer") }),
  );
  if (st.message && !st.done) article.append(h("details", { class: "course-raw course-check-details" }, h("summary", { text: "Check details" }), h("pre", { class: "hexdump", text: st.message })));
  if (st.done && courseStepIndex() < walkthrough.steps.length - 1) {
    article.append(h("button", { class: "btn primary course-next-button", text: "Next question", onclick: () => { ui.courseStepIndices[ui.courseChapter] = courseStepIndex() + 1; ui.courseUiVersion++; renderCourse(); focusCourseQuestion(); } }));
  }
  if (ui.lastVerifiedStop?.lessonId === lesson.id) {
    const lastStepState = lessonStateFor(lesson.id, ui.lastVerifiedStop.stepId);
    const moved = ui.running || ui.client?.crashed || ui.snapshot?.cpu?.position?.cycles !== ui.lastVerifiedStop.position || ui.snapshot?.cpu?.position?.cycles !== lastStepState.evidence?.position;
    const lastConfig = Object.values(COURSE_WALKTHROUGHS).flatMap((route) => route.steps).find((item) => item.stepId === ui.lastVerifiedStop.stepId);
    article.append(h("section", { class: `course-stop ${moved ? "historical" : "current"}` },
      h("h3", { "data-course-stop-status": "true", text: ui.running ? "xv6 is running; this earlier evidence is historical" : ui.client?.crashed ? "Worker unavailable; this evidence is historical" : moved ? "Earlier evidence — xv6 has moved" : "xv6 is paused here" }),
      h("p", { "data-course-stop-summary": "true", text: `${lastConfig?.title || "Walkthrough question"}: ${ui.lastVerifiedStop.position}. ${moved ? "This evidence is historical; switching views does not rewind xv6." : "This is the current live position."}` }),
      moved ? h("p", { text: "To repeat this question, restart from a clean shell. That discards current xv6 state and disk changes, clears timeline/history and recorded Course results, and does not restore an earlier checkpoint." }) : null,
      h("p", { class: "course-explorer-help", "data-course-stop-handoff": "true", text: moved ? "Explorer is the full workbench and opens at xv6’s current position, not this earlier evidence. It does not run or rewind xv6." : "Explorer is the full workbench. It opens at this same paused position and does not run xv6." }),
      h("button", { class: "btn", text: "Explore this position in Explorer", onclick: () => setLayoutMode("explorer") }),
      moved ? h("button", { class: "btn", text: "Restart walkthrough from shell…", disabled: Boolean(ui.lessonActionInFlight), onclick: () => restartCourseWalkthrough() }) : null,
    ));
  }
  if (courseStepIndex() === walkthrough.steps.length - 1) article.append(h("p", { class: "course-end-note", text: ui.courseChapter === 4 ? "This chapter's questions end at xv6's saved return address. They do not trace later console output or provide replay." : "This chapter's questions end here; they do not claim to cover the rest of the topic." }));
}

function courseObservedCount(route) {
  const states = route.steps.map((item) => lessonStateFor(route.lessonId, item.stepId));
  return states.filter((state) => state.done).length;
}

function courseProgressLabel(route) {
  const observed = courseObservedCount(route);
  const states = route.steps.length;
  return `${observed} of ${states} checked · ${states - observed} not checked`;
}

function renderCourseMap(route) {
  const chapter = Number(ui.courseChapter);
  const steps = route.steps;
  const current = courseStepIndex();
  const paths = {
    1: [["Boot → init → shell prompt", 0]],
    2: [["User program", 0], ["Request registers", 1]],
    3: [["Reserved address faults", 0], ["Mapping installed; store retry", 1]],
    4: [["Echo process", 0], ["Write request", 1], ["Trap entry", 2], ["Saved return address", 3]],
    5: [["UART byte → interrupt handler", 0], ["Console input", 1]],
    6: [["Acquire → protected tick update", 0], ["Lock released", 1]],
    7: [["Pipeline → processes → observed blocking path", 0]],
    8: [["Observed log commits", 0], ["Recovery branches", 1]],
  }[chapter] || steps.map((step, index) => [step.title, index]);
  const nodes = paths.map(([name, stepIndex], index) => {
    const step = steps[stepIndex];
    const state = lessonStateFor(route.lessonId, step.stepId);
    const selected = Boolean(ui.courseWalkthroughActive[chapter] && index === current);
    const status = state.done ? "Checked with xv6" : selected ? "Current question · not checked yet" : "Not checked yet";
    return h("li", { class: `course-map-node${state.done ? " observed" : ""}${selected ? " selected" : ""}`, "aria-current": selected ? "step" : undefined },
      h("span", { class: "course-map-index", "aria-hidden": "true", text: String(index + 1).padStart(2, "0") }),
      h("span", { class: "course-map-name", text: name }),
      h("span", { class: "course-map-status", text: status }));
  });
  return h("ol", { class: "course-map", "aria-label": `Chapter ${chapter} questions` }, nodes);
}

function renderCourseEvidence(config, state) {
  const e = state.evidence || {};
  const hex = (value) => value === null || value === undefined || value === "" ? "Not recorded" : String(value);
  const rows = [];
  const add = (label, value) => rows.push([label, hex(value)]);
  const step = config.stepId;
  if (step === "A6") {
    add("Init calls", (e.observedSyscalls || []).map((call) => `${call.name} (#${call.syscall})`).join(" → ") || "Not recorded");
    add("Init / shell", (e.processEvidence || []).map((proc) => `${proc.name} PID ${proc.pid} · ${proc.state}`).join("; ") || "Not recorded");
    add("Console path bytes", e.consolePathHex);
    add("UART prompt bytes", e.promptBytesHex);
  } else if (step === "B1") {
    add("Echo process", e.current ? `PID ${e.current.pid} · ${e.current.state}` : null);
    add("Shell process", e.shellPid === null || e.shellPid === undefined ? null : `PID ${e.shellPid}`);
  } else if (step === "B2") {
    add("Syscall", e.registers ? `a7=${e.registers.a7} · fd=${e.registers.a0} · count=${e.registers.a2}` : null);
    add("User address / bytes", e.registers ? `${e.registers.a1} · ${e.memoryHex || "Not recorded"}` : null);
  } else if (step === "B3a") {
    add("Privilege / cause", `${hex(e.privilege)} · ${hex(e.scause?.code ?? e.scause)}`);
    add("sepc / trap PC", `${hex(e.sepc)} · ${hex(e.pc)}`);
  } else if (step === "B3b") {
    add("Original ecall", e.ecallPc);
    add("Saved trapframe.epc", e.trapframeEpc);
  } else if (step === "C1") {
    const leaf = e.priorWalk?.levels?.at(-1);
    add("Process", e.process ? `${e.process} PID ${e.pid}` : null);
    add("Fault address / cause", `${hex(e.stval)} · ${hex(e.scause?.code ?? e.scause)}`);
    add(leaf?.leaf ? `Prior leaf PTE · level ${leaf.level}` : `Prior invalid PTE · level ${leaf?.level ?? "not recorded"}`,
      leaf ? `${hex(leaf.pte)} · V=${leaf.flags?.V === false ? "0" : hex(leaf.flags?.V)}` : "Not recorded");
  } else if (step === "C2") {
    const retry = e.retry || {};
    add("Fault address", e.firstFaultVa);
    add("Installed flags", retry.flags ? Object.entries(retry.flags).map(([key, value]) => `${key}=${value ? 1 : 0}`).join(" ") : "Not recorded");
    add("vmfault return PC", retry.vmfault?.returnPc);
    add("Returned physical page (a0)", retry.vmfault?.returnA0);
    add("Retry PC / store", `${hex(retry.pc)} · ${hex(retry.stored)}`);
  } else if (step === "F51") {
    add("Received byte", e.freshRx ? `${e.freshRx.byte} (newline)` : null);
    add("Interrupt / handler", e.scause ? `cause ${e.scause.code} · ${hex(e.uartintr)}` : null);
  } else if (step === "F52") {
    add("consoleintr argument", e.a0Decimal === undefined ? null : `a0=${e.a0} (${e.a0Decimal})`);
    add("Handler PC", e.consoleintr);
  } else if (step === "F61") {
    const s = e.samples || {};
    for (const [label, key] of [["Before acquire", "beforeAcquire"], ["After acquire", "afterAcquire"], ["After tick update", "afterStore"]]) {
      const sample = s[key];
      rows.push([label, sample ? `locked=${sample.locked} · ticks=${sample.ticks}` : "Not recorded"]);
    }
  } else if (step === "F62") {
    add("After release", e.afterReleaseSample ? `locked=${e.afterReleaseSample.locked} · ticks=${e.afterReleaseSample.ticks}` : null);
    add("Held sample ticks", e.beforeReleaseSample?.ticks);
  } else if (step === "D1") {
    const processes = e.processSamples || [];
    const summaries = [...new Map(processes.filter((p) => p?.pid != null).map((p) => [
      `${p.pid}:${p.allocationGeneration ?? "unknown"}`,
      `${p.name || "process"} PID ${p.pid}${p.allocationGeneration == null ? "" : ` · generation ${p.allocationGeneration}`} · ${p.state || "state not recorded"}`,
    ])).values()];
    add("Observed processes", summaries.join("; ") || "Not recorded");
    add("Observed output", e.output?.wcOutputLine);
    add("Blocking chain", e.blockingChain?.map((item) => `${item.name} · PID ${item.pid}`).join(" → "));
  } else if (step === "E1") {
    add("Transactions", e.transactionCount);
    add("Write order", e.phasesOrdered ? "log data → header commit → home install → header clear" : "Not confirmed");
    add("Hello-line transaction", (e.helloLineTransactionIds || []).join(", ") || "Not recorded");
  } else if (step === "E2") {
    add("Paired branches", e.transactionPairCount);
    add("Before commit", e.beforeBranchNoHelloLine && e.beforeHelloHomeBytesUnchanged ? "no hello line; home bytes unchanged" : "Not confirmed");
    add("After commit", e.afterBranchHelloLine && e.afterBlocksMatch ? "recovered logged bytes; hello line present" : "Not confirmed");
    add("Headers cleared", e.allHeadersCleared ? "yes" : "Not verified");
  }
  return h("section", { class: "course-evidence-values", "aria-label": "Recorded xv6 values" },
    h("h3", { text: "Recorded values" }),
    h("p", { class: "course-evidence-note", text: "These values were recorded for this question. When the check compares multiple moments, the samples or write order are labeled; they are not all from one stop." }),
    h("dl", { class: "course-evidence-grid" }, rows.map(([label, value]) => h("div", {}, h("dt", { text: label }), h("dd", { text: value })))));
}

function courseObservation(config, st) {
  const evidence = st.evidence || {};
  if (config.stepId === "F51" && evidence.freshRx) return `Fresh UART_RX event ${evidence.freshRx.seq} carried byte ${evidence.freshRx.byte}; uartintr was observed at ${evidence.uartintr} with supervisor external interrupt cause ${evidence.scause?.code}.`;
  if (config.stepId === "F52") return `consoleintr was observed at ${evidence.consoleintr} with a0=${evidence.a0} (${evidence.a0Decimal}).`;
  if (config.stepId === "F61" && evidence.samples) return `Read-only samples: locked ${evidence.samples.beforeAcquire?.locked}→${evidence.samples.afterAcquire?.locked}→${evidence.samples.afterStore?.locked}; ticks ${evidence.samples.beforeAcquire?.ticks}→${evidence.samples.afterAcquire?.ticks}→${evidence.samples.afterStore?.ticks}.`;
  if (config.stepId === "F62" && evidence.afterReleaseSample) return `At ${evidence.afterReleaseSample.pc}: locked=${evidence.afterReleaseSample.locked}, ticks=${evidence.afterReleaseSample.ticks}; the preceding held sample had ticks=${evidence.beforeReleaseSample?.ticks}.`;
  if (config.stepId === "B1" && evidence.current) {
    const process = evidence.current;
    const shellPid = evidence.shellPid;
    const distinction = shellPid === null || shellPid === undefined ? "The shell PID was not observed, so its distinction is not claimed." : `distinct from observed shell PID ${shellPid}`;
    return `Observed echo child PID ${process.pid}, ${distinction}, stopped at the echo program's entry. The typed command is present in shell input; the separate hello output line has not been written yet.`;
  }
  if (config.stepId === "B2" && evidence.registers) {
    const r = evidence.registers;
    return `At the real write ecall: a7=${r.a7} (SYS_write 16), a0=${r.a0} (terminal), a2=${r.a2} bytes, and a1=${r.a1}. The read-only user-memory inspection found bytes ${evidence.memoryHex} ("hello").`;
  }
  if (config.stepId === "B3a") return `At the trap entry, privilege is ${evidence.privilege}, scause is ${evidence.scause?.code ?? evidence.scause}, sepc is ${evidence.sepc}, and execution is at ${evidence.pc}.`;
  if (config.stepId === "B3b") return `At usertrap, scause is ${evidence.scause?.code ?? evidence.scause}; trapframe.epc is ${evidence.trapframeEpc}, four bytes after the original ecall at ${evidence.ecallPc}.`;
  if (config.stepId === "C1") return "At the live store fault, the prior page-table entry was invalid. The read-only lookup did not change the mapping.";
  if (config.stepId === "C2") return "xv6 handled the fault, installed a valid mapping, and the original store finished for the same process at the same instruction address.";
  if (config.stepId === "E2") return "The paired disk copies differed as expected: the before-commit copy kept its old home-block bytes, while the after-commit copy replayed committed data and `cat note` printed hello.";
  return st.message.replace(/^Predicate met by live recorded evidence\.\s*/, "");
}

function courseObservationHow(config) {
  const explanations = {
    A6: "The check matched the real UART shell prompt and recorded open, fork, and exec system-call events.",
    B1: "The live run submitted `echo hello` and stopped at echo’s entry; it compared the observed child PID with the shell PID.",
    B2: "xv6 paused just before the write system call. The check read the program’s registers for the buffer address and length, then read those bytes from its memory.",
    B3a: "The check attempted the write `ecall` once, then read the CPU’s privilege, `scause`, and `sepc` at trap entry.",
    B3b: "The check continued from `uservec` to `usertrap`’s saved-`epc` update, then compared the saved address with the original `ecall` address.",
    C1: "The check matched the saved native-QEMU fault to this kernel and disk, then stopped at the live store fault and read its cause, address, process, and prior PTE without changing the page table.",
    C2: "The check continued through `vmfault`, inspected the mapping, and verified the original store retired for the same process and PC.",
    F51: "The check queued a fresh newline and matched its recorded UART receive event to the observed interrupt cause and `uartintr` handler.",
    F52: "Continuing from that UART handler, the check read the `a0` argument at the observed `consoleintr` call.",
    F61: "At three `clockintr` code locations identified from this build’s source and disassembly, the check read the lock and tick fields; these are samples, not a continuous trace.",
    F62: "The check sampled the fields at the resolved return from release and compared them with the earlier held sample; it does not claim what happened between samples.",
    D1: "The check ran the real pipeline and inspected recorded process, pipe, system-call, output, and blocking-stop evidence; it reports only events actually captured.",
    E1: "The check captured completed nonempty log transactions and compared their recorded data, header-commit, home-install, and header-clear writes.",
    E2: "The check rebooted real disk branches from before and after commit and read back the resulting file and home-block evidence.",
  };
  return explanations[config.stepId] || "The live check inspected the specific evidence named by this question and its recorded values below.";
}

function courseObservationStatus(st, evidencePosition = st.evidence?.position) {
  if (ui.client?.crashed) return "Worker unavailable — this evidence is from an earlier stop";
  if (ui.running) return "xv6 is running — this evidence is from an earlier stop";
  return evidencePosition && ui.snapshot?.cpu?.position?.cycles === evidencePosition
    ? "xv6 is paused here"
    : "Recorded earlier — xv6 has moved";
}

function updateCourseObservationStatus() {
  if (ui.layoutMode !== "course") return;
  const heading = $("#courseLesson [data-course-observation-status]");
  const blocked = $("#courseLesson [data-course-action-blocked]");
  if (blocked) {
    blocked.textContent = courseActionBlockedReason();
    blocked.hidden = !blocked.textContent;
  }
  if (!heading) return;
  const state = lessonStateFor(courseWalkthrough()?.lessonId, courseStep()?.stepId);
  const status = courseObservationStatus(state);
  heading.textContent = status;
  const observation = heading.closest(".course-observation");
  observation?.classList.toggle("current", status === "xv6 is paused here");
  observation?.classList.toggle("historical", status !== "xv6 is paused here");
  const stop = $("#courseLesson .course-stop");
  if (stop && ui.lastVerifiedStop) {
    const lastState = lessonStateFor(ui.lastVerifiedStop.lessonId, ui.lastVerifiedStop.stepId);
    const moved = ui.running || ui.client?.crashed || ui.snapshot?.cpu?.position?.cycles !== ui.lastVerifiedStop.position || ui.snapshot?.cpu?.position?.cycles !== lastState.evidence?.position;
    const heading = stop.querySelector("[data-course-stop-status]");
    const summary = stop.querySelector("[data-course-stop-summary]");
    const handoff = stop.querySelector("[data-course-stop-handoff]");
    if (heading) heading.textContent = ui.running ? "xv6 is running; this earlier evidence is historical" : ui.client?.crashed ? "Worker unavailable; this evidence is historical" : moved ? "Earlier evidence — xv6 has moved" : "xv6 is paused here";
    const lastConfig = Object.values(COURSE_WALKTHROUGHS).flatMap((route) => route.steps).find((item) => item.stepId === ui.lastVerifiedStop.stepId);
    if (summary) summary.textContent = `${lastConfig?.title || "Walkthrough question"}: ${ui.lastVerifiedStop.position}. ${moved ? "This evidence is historical; switching views does not rewind xv6." : "Explorer can inspect this current position."}`;
    if (handoff) handoff.textContent = moved ? "Explorer is the full workbench and opens at xv6’s current position, not this earlier evidence. It does not run or rewind xv6." : "Explorer is the full workbench. It opens at this same paused position and does not run xv6.";
    stop.classList.toggle("current", !moved);
    stop.classList.toggle("historical", moved);
  }
}

function canRunCourseAction() {
  return Boolean(ui.client && ui.initReady && !ui.client.crashed && !ui.running && !ui.lessonActionInFlight);
}

function courseActionBlockedReason() {
  if (ui.client?.crashed) return "The xv6 worker is unavailable. Open Explorer (the full workbench) and choose “Restart from clean image”; the previous live state was lost.";
  if (!ui.initReady) return "xv6 is still starting. Wait for its initial stop before running this check.";
  if (ui.lessonActionInFlight) return "Another Course check is already running. Wait for it to finish.";
  if (ui.running) return "xv6 is running. Pause it before running this question’s check.";
  return "";
}

function actionIdentity(actions) {
  return (actions || []).map((action) => action.id || action.label || action.type || "action").join("|");
}

function courseActionStatusFor(chapter, lessonId, stepId, identity) {
  const status = ui.courseActionStatus;
  return status?.chapter === chapter && status?.lessonId === lessonId && status?.stepId === stepId && status?.identity === identity ? status : null;
}

async function runCourseLessonAction(lesson, step, action) {
  if (!canRunCourseAction()) return;
  const context = { client: ui.client, generation: ui.client.generation, epoch: ui.lessonEpoch, lessonId: lesson.id };
  const token = Symbol(`${lesson.id}.${step.id}`);
  const viewVersion = ui.courseUiVersion;
  const expectedChapter = ui.courseChapter;
  const expectedStepIndex = courseStepIndex();
  const identity = actionIdentity([action]);
  const main = $("#main");
  const startScrollTop = main?.scrollTop;
  const actionHadFocus = document.activeElement?.matches("[data-course-action]");
  let requestStatusNode = null;
  ui.lessonActionInFlight = token;
  ui.courseActionStatus = { chapter: expectedChapter, lessonId: lesson.id, stepId: step.id, identity, kind: "running", text: "Running this check in xv6… waiting for the guest to respond." };
  updateLessonActionControls();
  if (ui.layoutMode === "course" && viewVersion === ui.courseUiVersion) {
    renderCourse({ focus: false });
    const statusNode = $("#courseLesson .course-live-status");
    requestStatusNode = statusNode;
    if (actionHadFocus) statusNode?.focus({ preventScroll: true });
    if (main && main.scrollTop === startScrollTop) main.scrollTop = startScrollTop;
  }
  try {
    await runLessonAction(lesson, step, action, context);
    assertLessonActionCurrent(context);
    const state = await verifyLessonStep(lesson, step, context);
    assertLessonActionCurrent(context);
    if (state.done) {
      ui.courseActionStatus = { chapter: expectedChapter, lessonId: lesson.id, stepId: step.id, identity, kind: "success", text: "Check complete. The recorded result is shown with this question." };
    } else {
      ui.courseActionStatus = { chapter: expectedChapter, lessonId: lesson.id, stepId: step.id, identity, kind: "failure", text: "This check did not confirm the requested result." };
    }
  } catch (error) {
    if (context.client === ui.client && context.epoch === ui.lessonEpoch && context.generation === ui.client?.generation) {
      const cancelled = /cancelled/i.test(error.message || "");
      ui.courseActionStatus = {
        chapter: expectedChapter, lessonId: lesson.id, stepId: step.id, identity, kind: cancelled ? "cancelled" : "failure",
        text: cancelled
          ? (error.courseStateUnchanged ? "Restart declined; xv6 was not changed." : "Check cancelled before completion. Its current state is not confirmed; inspect xv6 in Explorer before continuing.")
          : "Check did not complete. Inspect xv6 in Explorer before deciding whether to try again or reset.",
        details: error.message || String(error),
      };
    } else if (ui.lessonActionInFlight === token) {
      ui.courseActionStatus = { chapter: expectedChapter, lessonId: lesson.id, stepId: step.id, identity, kind: "cancelled", text: "Check cancelled because xv6 was reset or its worker was replaced. Its earlier live state is no longer available; start the check again from its setup." };
    }
  } finally {
    if (ui.lessonActionInFlight === token) ui.lessonActionInFlight = null;
    updateLessonActionControls();
    if (ui.layoutMode === "course" && expectedChapter === ui.courseChapter && expectedStepIndex === courseStepIndex()) {
      renderCourse({ focus: false });
      const samePosition = main?.scrollTop === startScrollTop;
      const focusStillOwned = document.activeElement === requestStatusNode || document.activeElement === document.body;
      if (actionHadFocus && samePosition && focusStillOwned) {
        const statusNode = $("#courseLesson .course-live-status");
        (statusNode || $("#courseLesson .course-step h2"))?.focus({ preventScroll: true });
      }
    }
    else if (ui.layoutMode === "explorer" && ui.inspectorTab === "guided") renderGuided($("#inspectorBody"));
  }
}

function updateLessonActionControls() {
  const busy = Boolean(ui.lessonActionInFlight);
  for (const button of $$('[data-course-action]')) button.disabled = !canRunCourseAction();
  for (const button of $$('[data-guided-action]')) button.disabled = busy || !ui.initReady || ui.running || !ui.client || ui.client.crashed;
  const input = $("#terminalInput"), submit = $('#terminalForm button[type="submit"]');
  if (input) input.disabled = busy || !ui.initReady;
  if (submit) submit.disabled = busy || !ui.initReady;
}

async function restartCourseWalkthrough() {
  if (ui.lessonActionInFlight) return;
  if (!confirm("Restart xv6 from a clean disk and run to the shell? This restores the pristine disk, discards current live state and disk changes, clears timeline/history and all recorded Course results, and does not restore an earlier checkpoint.")) return;
  const chapter = ui.courseChapter;
  ui.courseWalkthroughActive[chapter] = true;
  ui.courseStepIndices[chapter] = 0;
  ui.courseUiVersion++;
  await doRunToShell();
  if (ui.layoutMode === "course") renderCourse({ focus: true });
}

function setupEvents() {
  $("#btnLayout").addEventListener("click", () => setLayoutMode(ui.layoutMode === "explorer" ? "course" : "explorer"));
  $("#btnExplorer").addEventListener("click", () => setLayoutMode("explorer"));
  $("#btnWelcomeClose").addEventListener("click", hideWelcomeCard);
  for (const id of ["btnRun", "btnShell", "btnEntry", "btnFollow", "btnWelcomeShell", "btnWelcomeEntry"]) {
    $(`#${id}`)?.addEventListener("click", hideWelcomeCard, { capture: true });
  }
  $("#btnRun").addEventListener("click", doRun);
  $("#btnPause").addEventListener("click", doPause);
  $("#btnStep").addEventListener("click", doStep);
  $("#btnBack").addEventListener("click", doBack);
  $("#btnNext").addEventListener("click", doNext);
  $("#btnReset").addEventListener("click", () => doResetFromUI(false));
  $("#btnEntry").addEventListener("click", doBootEntry);
  $("#btnShell").addEventListener("click", doRunToShell);
  $("#btnWelcomeShell").addEventListener("click", doRunToShell);
  $("#btnWelcomeEntry").addEventListener("click", doBootEntry);
  $("#btnFollow").addEventListener("click", doFollowSystemCall);
  $$("#mobilePaneSwitcher [data-pane]").forEach((button) => button.addEventListener("click", () => {
    setWorkbenchPane(button.dataset.pane, { expandTerminal: button.dataset.pane === "terminal" });
  }));
  $("#detailInspector").addEventListener("click", () => {
    setWorkbenchPane("inspector");
  });
  $("#detailCpu").addEventListener("click", () => {
    setWorkbenchPane("cpu");
  });
  $("#btnTheme").addEventListener("click", toggleTheme);
  $("#btnRestartWorker").addEventListener("click", restartWorker);
  $("#tabSource").addEventListener("click", () => { ui.sourceMode = "source"; renderSourceAndDisasm(ui.snapshot?.cpu, false); });
  $("#tabDisasm").addEventListener("click", () => { ui.sourceMode = "disasm"; renderSourceAndDisasm(ui.snapshot?.cpu, false); });
  $("#followInstruction").addEventListener("click", () => {
    ui.selectedDisasm = null;
    ui.focusedDisasm = null;
    renderSourceAndDisasm(ui.snapshot?.cpu, false);
    $("#disasmView .current")?.focus({ preventScroll: true });
  });
  $$("[data-cpu-tab]").forEach((b) => b.addEventListener("click", () => {
    ui.cpuTab = b.dataset.cpuTab;
    for (const x of $$("[data-cpu-tab]")) { x.classList.toggle("active", x === b); x.setAttribute("aria-selected", String(x === b)); }
    if (ui.snapshot) renderCpu(ui.snapshot.cpu);
  }));
  $$("[data-inspector]").forEach((b) => b.addEventListener("click", () => {
    // Opening an inspector never advances the guest.
    switchInspector(b.dataset.inspector);
  }));
  $("#btnHelp").addEventListener("click", () => toggleShortcutHelp());
  $("#btnShortcutClose").addEventListener("click", () => toggleShortcutHelp(false));
  $("#shortcutHelp").addEventListener("click", (ev) => { if (ev.target === ev.currentTarget) toggleShortcutHelp(false); });
  $("#commandPaletteInput").addEventListener("input", () => { commandPaletteActiveIndex = 0; renderCommandPaletteResults(); });
  $("#commandPaletteClose").addEventListener("click", closeCommandPalette);
  $("#commandPalette").addEventListener("click", (ev) => { if (ev.target === ev.currentTarget) closeCommandPalette(); });
  // Shortcuts yield to editable controls. While help is open only Escape is active.
  document.addEventListener("keydown", (ev) => {
    const help = $("#shortcutHelp");
    const t = ev.target;
    const tag = (t?.tagName || "").toLowerCase();
    if (closePointerPopover) {
      if (ev.key === "Escape") { ev.preventDefault(); closePointerPopover(); }
      return;
    }
    if (handleCommandPaletteKeydown(ev)) return;
    if (ev.key === "Escape" && t?.closest?.(".gloss")) {
      const term = t.closest(".gloss"); term.setAttribute("data-dismissed", "true"); term.blur(); ev.preventDefault(); return;
    }
    if (ev.key === "Escape" && help && !help.hidden) { ev.preventDefault(); toggleShortcutHelp(false); return; }
    if (help && !help.hidden) return;
    if (ev.key === "/" && t?.id !== "terminalInput" && !t?.closest?.("#terminalForm")) {
      ev.preventDefault();
      setWorkbenchPane("terminal", { expandTerminal: true });
      $("#terminalInput").focus({ preventScroll: true });
      return;
    }
    if (t?.id === "terminal") {
      return;
    }
    if (t?.closest?.("#terminalForm")) {
      return;
    }
    const interactive = ["button", "a", "summary", "select"].includes(tag) || t?.matches?.('[role="button"], [role="tab"]');
    if ((ev.key === " " || ev.key === "Enter") && interactive) return;
    if (["input", "textarea", "select"].includes(tag) || t?.isContentEditable) return;
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "k") { ev.preventDefault(); openCommandPalette(); return; }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const key = ev.key.toLowerCase();
    if (ev.key === " ") { ev.preventDefault(); ui.running ? doPause() : doRun(); }
    else if (key === "s") { ev.preventDefault(); doStep(); }
    else if (key === "b") { ev.preventDefault(); doBack(); }
    else if (key === "n") { ev.preventDefault(); doNext(); }
    else if (key === "r") { ev.preventDefault(); doResetFromUI(false); }
    else if (key === "e") { ev.preventDefault(); doBootEntry(); }
    else if (key === "g") { ev.preventDefault(); doRunToShell(); }
    else if (key === "t") { ev.preventDefault(); toggleTheme(); }
    else if (ev.key === "?") { ev.preventDefault(); toggleShortcutHelp(); }
    else if (/^[1-8]$/.test(ev.key)) {
      const tabName = INSPECTOR_SHORTCUT_ORDER[Number(ev.key) - 1];
      const tab = tabName && $(`[data-inspector="${tabName}"]`);
      if (tab) { ev.preventDefault(); switchInspector(tabName); }
    }
  });
}

async function restartWorker() {
  setTransportReady(false);
  clearCpuChangeBaseline();
  invalidateLessonProgress();
  ui.courseStepIndices = {};
  if (ui.running) { try { await ui.client.call("pause", {}, { timeoutMs: 5000 }); } catch {} }
  ui.client.terminate();
  ui.memoryRenderSeq++;
  ui.client = new WorkerClient();
  wireClient();
  $("#crashBanner").hidden = true;
  try {
    ui.initPromise = initWithWorker();
    await ui.initPromise;
    setTransportReady(true);
    setRunning(false);
    toast("Worker restarted from clean image; previous state was lost");
    if (ui.layoutMode === "course") renderCourse({ focus: false });
  } catch (e) {
    showCrash(`restart failed: ${e.message}`);
  }
}

function wireClient() {
  ui.client.onOutput = (msg) => {
    if (msg.generation !== ui.client.generation && ui.client.generation !== 0) return;
    feedOutputHex(msg.bytesHex);
  };
  ui.client.onNotice = (msg) => toast(`${msg.code}: ${msg.message}`, 5000);
  ui.client.onCrash = (msg) => showCrash(msg);
}

function showCrash(msg) {
  const b = $("#crashBanner");
  b.hidden = false;
  $("#crashMessage").textContent = ` ${msg} — visible loss-of-state: the previous machine was terminated. Restart from the clean image below.`;
  setStatus("worker unavailable", "error");
  if (ui.layoutMode === "course") renderCourse({ focus: false });
}

async function initWithWorker() {
  const hello = await ui.client.call("hello", {}, { timeoutMs: 30000 });
  ui.workerGeneration = ui.client.generation;
  ui.manifest = await (await fetch("assets/manifest.json", { cache: "no-store" })).json();
  ui.meta = await (await fetch("assets/metadata.json", { cache: "no-store" })).json();
  $("#buildLabel").textContent = `build ${ui.manifest.buildId.slice(0, 12)} · single hart · RV64GC`;
  const reset = await ui.client.call("reset", { confirmed: true }, { timeoutMs: 30000 });
  ui.history = [{ position: reset.position.cycles, reason: "reset" }];
  ui.historyPos = 0;
  setRunning(false);
  await refreshSnapshot();
  updateQueuedLabel();
}

async function init() {
  setTransportReady(false);
  initTheme();
  setupMobilePaneSwitcher();
  setupDetailFocus();
  setupEvents();
  setupTerminal();
  ui.memoryRenderSeq++;
  ui.client = new WorkerClient();
  wireClient();
  try {
    ui.initPromise = initWithWorker();
    await ui.initPromise;
    setTransportReady(true);
    setRunning(false);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  } catch (e) {
    showCrash(String(e.message || e));
  }
}

init();
