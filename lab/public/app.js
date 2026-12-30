import { TerminalText } from "./terminal.js";
import { LESSONS } from "./lessons.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k === "html") node.innerHTML = v; // static, non-guest markup only
    else if (k === "onclick") node.addEventListener("click", v);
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
  sourceMode: "source",
  cpuTab: "registers",
  inspectorTab: "overview",
  walk: null,
  walkResult: null,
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
  lessonState: {},
  lessonEvidence: {},
  lessonEpoch: 0,
  lastVerifiedStop: null,
  pendingRecipe: null,
  inputCount: 0,
  queuedBytesLocal: null,
  lastError: null,
  workerGeneration: 0,
};

function toast(text, ms = 3000) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, ms);
}

function setStatus(text, cls = "") {
  const badge = $("#statusBadge");
  badge.textContent = text;
  badge.className = "badge " + cls;
}

function updatePositionLabel() {
  const snap = ui.snapshot;
  const pos = snap?.cpu?.position;
  const browsing = snap?.checkpoints?.browsing;
  const label = pos ? `position ${hxToDec(pos.cycles)} ticks · retired ${hxToDec(pos.retired)} · ${browsing ? "history (read-only)" : (ui.running ? "live" : "paused")}` : "position —";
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
  const term = $("#terminal");
  ui.outputText.render(term);
  if (ui.running) updatePositionLabel();
}

async function syncOutputFromWorker() {
  const res = await ui.client.call("inspect", { kind: "output" });
  ui.outputText.reset();
  ui.outputText.feedBytes(hexToBytes(res.bytesHex || ""));
  ui.outputText.render($("#terminal"));
}

async function refreshSnapshot({ preserveSourceSelection = true, refreshInspector = true } = {}) {
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 100 });
  ui.snapshot = snap;
  ui.queuedBytesLocal = null;
  ui.workerGeneration = ui.client.generation;
  updateHeaderFromSnapshot(snap);
  renderCpu(snap.cpu);
  renderSourceAndDisasm(snap.cpu);
  if (refreshInspector) await renderInspector();
  return snap;
}

function updateHeaderFromSnapshot(snap) {
  const stop = snap.cpu.stop;
  const reason = stop?.reason || "paused";
  let cls = "badge";
  if (["panic", "engine_failure"].includes(reason)) cls = "badge error";
  else if (["breakpoint", "watch", "trap_filter", "restore"].includes(reason)) cls = "badge warn";
  else if (["reset", "idle", "user"].includes(reason)) cls = "badge ok";
  setStatus(`${ui.running ? "running · " : ""}${stopReasonLabel(reason)}`, cls.replace("badge ", ""));
  updatePositionLabel();
  const paused = snap.cpu.privilege;
  $("#privBadge").textContent = paused ? `priv ${paused}` : "—";
  $("#buildLabel").textContent = `build ${ui.manifest?.buildId?.slice(0, 12) || "—"} · single hart · RV64GC`;
}

// ------------------------------------------------------------------ CPU panel

function renderCpu(cpu) {
  const summary = $("#cpuSummary");
  summary.replaceChildren();
  const cur = cpu.currentProcess;
  const rows = [
    ["PC", cpu.pc],
    ["Privilege", `${cpu.privilege} (${cpu.privilegeCode})`],
    ["Spec", `pc ${cpu.instruction?.image?.kind || "unknown"}${cpu.instruction?.image?.name ? ":" + cpu.instruction.image.name : ""}`],
    ["Next PC", cpu.instruction?.disasm?.nextPc || "—"],
    ["Current process", cur ? `slot ${cur.index} pid ${cur.pid} ${cur.name || "(unnamed)"} ${cur.state}` : "none"],
    ["satp", `${cpu.csrs.satp.mode} root ${cpu.csrs.satp.rootPa}`],
    ["Ticks / retired", `${hxToDec(cpu.position.cycles)} / ${hxToDec(cpu.position.retired)}`],
    ["Stop", cpu.stop ? `${stopReasonLabel(cpu.stop.reason)}${cpu.stop.pc ? " @ " + cpu.stop.pc : ""}` : "—"],
  ];
  for (const [k, v] of rows) summary.append(h("div", { class: "kv" + (k === "satp" ? " wide" : "") }, h("span", { text: k }), h("span", { text: v })));

  const detail = $("#cpuDetail");
  if (ui.cpuTab === "registers") {
    const rows = cpu.registers.map((r) => ({
      __class: r.changed ? "changed" : "",
      cells: [`x${r.num}`, r.abi, r.value, r.old ?? "—", r.changed ? "changed" : ""],
    }));
    detail.replaceChildren(table(["#", "ABI", "value (hex)", "old (previous stop)", "delta"], rows));
    if (cpu.changes?.registers?.length) {
      detail.prepend(h("div", { class: "callout" }, `Changed since previous stop: ${cpu.changes.registers.map((c) => `${c.name}: ${c.old} → ${c.new}`).join("; ")}`));
    } else detail.prepend(h("p", { class: "note label-observed", text: "Observed live register file (64-bit values shown losslessly in hexadecimal)." }));
  } else if (ui.cpuTab === "csrs") {
    const c = cpu.csrs;
    const parts = [
      h("h4", { text: "satp" }),
      kvBlock({ mode: c.satp.mode, asid: c.satp.asid, ppn: c.satp.ppn, rootPa: c.satp.rootPa, raw: c.satp.raw }),
      h("h4", { text: "sstatus" }),
      kvBlock(c.sstatus),
      h("h4", { text: "Trap CSRs" }),
      kvBlock({ stvec: `${c.stvec.base} mode ${c.stvec.mode}`, sepc: c.sepc.raw, scause: `${c.scause.name} (code ${c.scause.code})`, stval: c.stval.raw, sie: c.sie.raw, sip: c.sip.raw }),
      h("h4", { text: "Timer / env" }),
      kvBlock({ time: c.time.raw, stimecmp: c.stimecmp.raw, timerPending: c.stimecmp.pending, menvcfg: c.menvcfg.raw, STCE: c.menvcfg.STCE, ADUE: c.menvcfg.ADUE, mcounteren: c.mcounteren.raw }),
      h("h4", { text: "Machine CSRs" }),
      kvBlock({ mstatus: c.mstatus.raw, mepc: c.mepc.raw, mcause: c.mcause.raw, mtval: c.mtval.raw, mtvec: c.mtvec.raw, medeleg: c.medeleg.raw, mideleg: c.mideleg.raw, mie: c.mie.raw, mip: c.mip.raw, pmpaddr0: c.pmpaddr0.raw, pmpcfg0: c.pmpcfg0.raw, misa: c.misa.raw, mhartid: c.mhartid }),
    ];
    detail.replaceChildren(...parts);
  } else if (ui.cpuTab === "trapframe") {
    const tf = cpu.currentProcess?.trapframe;
    if (!tf) {
      detail.replaceChildren(h("p", { class: "note", text: "No saved trapframe for the current hart." }));
    } else {
      detail.replaceChildren();
      detail.append(h("div", { class: "callout" }, h("strong", { text: "Saved trapframe (user state) vs live registers" }), h("div", { class: "small", text: "Trapframe is saved user state; the live CPU state above may be kernel code after the trap. epc = " + tf.epc + ", kernel_satp = " + tf.kernelSatp + ", kernel_sp = " + tf.kernelSp + ", kernel_trap = " + tf.kernelTrap })));
      const tfRows = Object.entries(tf.regs).map(([k, v]) => [`tf.${k}`, v]);
      detail.append(table(["Saved field", "hex"], tfRows, { caption: "Observed trapframe contents at " + tf.address }));
      const ctx = cpu.currentProcess?.savedContext;
      if (ctx) {
        detail.append(h("h4", { text: "Saved kernel context (swtch)" }));
        const ctxRows = Object.entries(ctx).map(([k, v]) => ({ __class: ["ra", "sp", "s0", "s1"].includes(k) ? "changed" : "", cells: [`ctx.${k}`, v, ["ra", "sp", "s0", "s1"].includes(k) ? "highlighted saved register" : ""] }));
        detail.append(table(["Context field", "hex", ""], ctxRows));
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
}
function kvBlock(obj) {
  const wrap = h("div", { class: "grid2" });
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "object" && v !== null) continue;
    wrap.append(h("div", { class: "kv" }, h("span", { text: k }), h("span", { text: String(v) })));
  }
  return wrap;
}

// ------------------------------------------------------------------ source/disassembly

function currentImage() {
  const ins = ui.snapshot?.cpu?.instruction;
  if (!ins) return null;
  if (ins.image.kind === "kernel" || ins.image.kind === "trampoline") return { name: "kernel", img: ui.meta.kernel, lookupBase: 0n };
  if (ins.image.kind === "user" && ins.image.name && ui.meta.userImages[ins.image.name]) return { name: ins.image.name, img: ui.meta.userImages[ins.image.name], lookupBase: 0n };
  return null;
}

function openSource(file, line) {
  ui.selectedFile = file;
  ui.selectedLine = Number(line);
  ui.sourceMode = "source";
  renderSourceAndDisasm(ui.snapshot?.cpu, false);
  switchInspector("overview");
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
  if (!cpu || !ui.meta) return;
  const cur = cpu.instruction;
  const selectedFile = ui.selectedFile || cur?.line?.file || null;
  const selectedLine = ui.selectedLine || cur?.line?.line || null;
  const sourceView = $("#sourceView");
  const disasmView = $("#disasmView");
  const isDisasm = ui.sourceMode === "disasm";
  sourceView.hidden = isDisasm;
  disasmView.hidden = !isDisasm;
  $("#tabSource").classList.toggle("active", !isDisasm);
  $("#tabDisasm").classList.toggle("active", isDisasm);
  $("#tabSource").setAttribute("aria-selected", String(!isDisasm));
  $("#tabDisasm").setAttribute("aria-selected", String(isDisasm));
  $("#sourceLocation").textContent = cur
    ? `${cur.pc} · ${cur.image.kind}${cur.image.name ? ":" + cur.image.name : ""}${cur.line ? " · " + cur.line.file + ":" + cur.line.line : " · unmapped"}`
    : "no instruction selected";

  if (selectedFile && ui.meta.sources[selectedFile]) {
    const lines = ui.meta.sources[selectedFile].split("\n");
    const frag = document.createDocumentFragment();
    const currentFile = cur?.line?.file === selectedFile;
    const currentLine = cur?.line?.line;
    const start = Math.max(1, (selectedLine || 1) - 160);
    const end = Math.min(lines.length, (selectedLine || 1) + 160);
    for (let i = start; i <= end; i++) {
      const lineNode = h("div", {
        class: "code-line selectable" + (i === currentLine && currentFile ? " current" : ""),
        onclick: () => selectSourceLine(selectedFile, i),
        title: "Click to highlight corresponding instructions without moving the execution cursor",
      }, h("span", { class: "ln", text: i }), h("span", { text: lines[i - 1] ?? "" }));
      frag.append(lineNode);
    }
    sourceView.replaceChildren(frag);
  } else {
    sourceView.replaceChildren(h("p", { class: "note", text: "No source mapping is available for the selected instruction; raw addresses and instructions remain visible." }));
  }

  // Disassembly window around current instruction from the resolved image.
  const imgInfo = currentImage();
  if (imgInfo) {
    const img = imgInfo.img;
    let key = cur.pc;
    if (cur.image.kind === "trampoline" && cur.lookupPc) key = cur.lookupPc;
    const allKeys = Object.keys(img.disasm || {}).sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
    let idx = allKeys.findIndex((k) => toBN(k) >= toBN(key));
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
      const isCur = addr === toBN(key);
      const isFocus = focusRanges.some(([s, e]) => addr >= s && addr < e);
      const line = h("div", {
        class: "code-line" + (isCur ? " current" : "") + (isFocus ? " focus-insn" : ""),
        onclick: () => {
          ui.selectedFile = cur?.line?.file || ui.selectedFile;
          // clicking an instruction selects it visually only
          ui.sourceSelection = k;
          renderSourceAndDisasm(ui.snapshot.cpu, false);
        },
      }, h("span", { class: "ln", text: hx(k) }), h("span", { text: `${entry[0].padEnd(10)} ${entry[1]}` }));
      frag.append(line);
    }
    disasmView.replaceChildren(frag);
  } else {
    disasmView.replaceChildren(h("p", { class: "note", text: "Image identity unavailable; showing raw addresses only." }));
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

function switchInspector(tab) {
  ui.inspectorTab = tab;
  for (const b of $$("[data-inspector]")) b.classList.toggle("active", b.dataset.inspector === tab);
  renderInspector();
}

async function renderInspector() {
  const body = $("#inspectorBody");
  if (!ui.snapshot) return;
  const tab = ui.inspectorTab;
  try {
    if (tab === "overview") renderOverview(body);
    else if (tab === "memory") await renderMemory(body);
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

function renderOverview(body) {
  const snap = ui.snapshot;
  const cpu = snap.cpu;
  const procs = snap.processes;
  const cur = cpu.currentProcess;
  const wrap = h("div", {});
  wrap.append(
    h("div", { class: "callout label-observed" },
      h("strong", { text: "Observed stop: " }),
      `${stopReasonLabel(cpu.stop?.reason)} at ${cpu.pc} (${cpu.privilege}) · build ${ui.manifest.buildId.slice(0, 16)}`),
    h("div", { class: "grid2" },
      h("div", {},
        h("h3", { text: "Current source / instruction" }),
        cpu.instruction?.line
          ? h("p", {}, h("button", { class: "link", text: `${cpu.instruction.line.file}:${cpu.instruction.line.line}`, onclick: () => openSource(cpu.instruction.line.file, cpu.instruction.line.line) }))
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
  const tfPriv = h("select", {}, h("option", { value: "1", text: "U" }), h("option", { value: "2", text: "S" }), h("option", { value: "4", text: "M" }), h("option", { value: "15", text: "U/S/M" }));
  const tfBtn = h("button", { class: "btn small", text: "Set trap filter", onclick: async () => {
    ui.tfCause = tfCause.value;
    try { const res = await ui.client.call("trapFilter", { cause: tfCause.value.trim() === "any" ? "any" : tfCause.value.trim(), privMask: Number(tfPriv.value) }); toast(`Trap filter: ${res.trapFilter ? res.trapFilter.cause : "cleared"}`); }
    catch (e) { toast(e.message, 5000); }
  }});
  const tfClear = h("button", { class: "btn small", text: "Clear filter", onclick: async () => { await ui.client.call("trapFilter", { clear: true }); toast("Trap filter cleared"); } });
  box.append(h("div", { class: "field" }, h("label", { text: "Trap filter cause:" }), tfCause, h("label", { text: "from privilege:" }), tfPriv, tfBtn, tfClear));
  box.append(h("p", { class: "note", text: `Checkpoints retained: ${cfg.retained?.length || 0}/${cfg.maxCheckpoints || "?"} · interval ${cfg.interval || "—"} · browsing history is read-only until explicit branch confirmation.` }));
  return box;
}

async function renderMemory(body) {
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Physical memory & Sv39 translation" }));
  wrap.append(h("p", { class: "note label-readonly", text: "The Sv39 walk below is a read-only software walk; it is not an observed hardware translation and never sets A/D bits. Observed page faults appear in the timeline with scause/stval evidence." }));
  const rootSel = h("select", {},
    h("option", { value: "active", text: "active satp" }),
    h("option", { value: "kernel", text: "kernel_pagetable" }),
    h("option", { value: "process", text: "current process saved root" }),
    h("option", { value: "satp", text: "explicit satp/root" }));
  const procIdx = h("input", { type: "number", placeholder: "slot", value: ui.walk?.procIndex ?? "", style: "width:80px" });
  const satpIn = h("input", { type: "text", placeholder: "satp or root PA hex", value: ui.walk?.satpInput || "", style: "min-width:190px" });
  const vaIn = h("input", { type: "text", value: ui.walk?.va || "0x1000", style: "min-width:160px" });
  const accessSel = h("select", {}, ...["read", "write", "exec"].map((x) => h("option", { value: x, text: x, selected: (ui.walk?.access || "read") === x ? true : undefined })));
  const privSel = h("select", {}, ...["U", "S", "M"].map((x) => h("option", { value: x, text: x, selected: (ui.walk?.priv || "U") === x ? true : undefined })));
  const walkBtn = h("button", { class: "btn primary small", text: "Walk", onclick: async () => {
    const kind = rootSel.value;
    const st = { kind: "walk", rootKind: kind, procIndex: procIdx.value !== "" ? Number(procIdx.value) : undefined, satpInput: satpIn.value.trim(), va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value };
    try {
      let args;
      if (kind === "active") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "active" };
      else if (kind === "kernel") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "kernel" };
      else if (kind === "process") args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, rootKind: "process", procIndex: procIdx.value !== "" ? Number(procIdx.value) : undefined };
      else {
        const raw = satpIn.value.trim();
        const b = toBN(raw);
        const isSatp = (b >> 60n) === 8n;
        args = { kind: "walk", va: vaIn.value.trim(), access: accessSel.value, priv: privSel.value, root: isSatp ? { satp: raw, label: "explicit satp" } : { pagetable: raw, label: "explicit root PA" } };
      }
      const res = await ui.client.call("inspect", args);
      ui.walk = st;
      ui.walkResult = res;
      await renderMemory(body);
    } catch (e) { toast(`Walk failed: ${e.message}`, 5000); }
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Root:" }), rootSel, procIdx, satpIn, h("label", { text: "VA:" }), vaIn, h("label", { text: "access:" }), accessSel, h("label", { text: "effective privilege:" }), privSel, walkBtn));

  if (ui.walkResult?.walk) {
    const w = ui.walkResult.walk;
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
    if (rows.length) wrap.append(table(["level", "VPN idx", "PTE address", "raw PTE", "flags", "PPN", "next/leaf", "fault note"], rows));
    if (w.status === "ok" && w.pa) {
      wrap.append(kvBlock({ pa: w.pa, physicalPage: w.physicalPage, offset: w.offset, leafLevel: w.leafLevel, cause: w.cause, aBit: w.aBit, dBit: w.dBit, adUpdate: w.adBehavior?.note }));
      const readBtn = h("button", { class: "btn small", text: "Read physical bytes at resulting PA", onclick: async () => {
        ui.memKind = "physical"; ui.memAddr = w.pa; ui.memLen = "64";
        const res = await ui.client.call("inspect", { kind: "memory", memKind: "physical", pa: w.pa, length: 64 });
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
  body.replaceChildren(wrap);
}

function renderProcesses(body) {
  const procs = ui.snapshot.processes;
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Process table, contexts, and trapframes" }));
  wrap.append(h("p", { class: "note label-observed", text: `Decoded proc[] slots from the live guest kernel structures (${procs.totalSlots} slots). Slot allocation generation is tracked by the worker across snapshots.` }));
  wrap.append(kvBlock({
    "hart 0 current proc": procs.cpu.currentProc || "none",
    "cpu.noff / intena": `${procs.cpu.noff} / ${procs.cpu.intena}`,
    "scheduler context": procs.cpu.schedulerContext ? `ra=${procs.cpu.schedulerContext.ra} sp=${procs.cpu.schedulerContext.sp}` : "—",
  }));
  const activeRows = procs.active.map((p) => ({
    __class: p.ownedByHart0 ? "changed" : "",
    cells: [p.index, p.pid, p.allocationGeneration, p.name || "(unnamed)", p.state, p.parent || "—", p.chan || "—", p.kstack, p.sz, p.pagetable || "—", p.trapframePointer || "—", p.ownedByHart0 ? "hart 0 running" : "owned elsewhere", p.lockLocked ? "lock held" : ""],
  }));
  wrap.append(table(["slot", "pid", "alloc gen", "name", "state", "parent", "wait chan", "kstack", "sz", "pagetable", "trapframe", "CPU ownership", "lock/transient"], activeRows));
  if (!procs.active.length) wrap.append(h("p", { class: "note", text: "No active process slots currently." }));
  if (procs.cpu.schedulerContext) {
    const ctxRows = Object.entries(procs.cpu.schedulerContext).map(([k, v]) => ({ __class: ["ra", "sp", "s0", "s1"].includes(k) ? "changed" : "", cells: ["scheduler", k, v] }));
    wrap.append(h("h4", { text: "Scheduler context (separate from process context)" }));
    wrap.append(table(["owner", "field", "value"], ctxRows));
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
    wrap.append(det);
  }
  wrap.append(h("p", { class: "note label-interpretation", text: "States can be transient while the kernel updates a locked proc slot. Wait channels are addresses; wakeup causes are not inferred from snapshots." }));
  body.replaceChildren(wrap);
}

function eventBrief(e) {
  if (e.kind === "trap") return `${e.interrupt ? "IRQ" : "EXC"} ${e.code} ${e.description || ""} from ${["U", "S", "M"][e.fromPriv] || e.fromPriv} to ${["U", "S", "M"][e.toPriv] || e.toPriv}${e.tval && e.tval !== "0x0" ? " tval=" + e.tval : ""}`;
  if (e.kind === "ecall") return `${e.syscallName}(${e.syscall}) args=[${(e.args || []).join(", ")}]`;
  if (e.kind === "trap_return") return `return to ${["U", "S", "M"][e.toPriv] || e.toPriv} pc=${e.target}`;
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

async function renderTraps(body) {
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Traps and system calls" }));
  wrap.append(h("p", { class: "note label-observed", text: "Exceptions and interrupts are separated by scause bit 63; user and kernel entries are separated by recorded privilege before/after trap. ECALL events retain the trapping instruction even though it does not retire." }));
  const causeIn = h("input", { type: "text", placeholder: "cause (8, 13, 15, any)", value: ui.trapCause || "8", style: "width:180px" });
  const privSel = h("select", {}, h("option", { value: "1", text: "from U" }), h("option", { value: "2", text: "from S" }), h("option", { value: "15", text: "any" }));
  const setBtn = h("button", { class: "btn small", text: "Stop on matching trap", onclick: async () => {
    ui.trapCause = causeIn.value;
    const c = causeIn.value.trim() === "any" ? "any" : causeIn.value.trim();
    await ui.client.call("trapFilter", { cause: c, privMask: Number(privSel.value) });
    toast("Trap filter set; press Run to continue");
  }});
  const clearBtn = h("button", { class: "btn small", text: "Clear trap filter", onclick: async () => { await ui.client.call("trapFilter", { clear: true }); toast("Trap filter cleared"); } });
  wrap.append(h("div", { class: "field" }, h("label", { text: "Trap filter:" }), causeIn, privSel, setBtn, clearBtn));
  const evRes = await ui.client.call("inspect", { kind: "events", limit: 500 });
  const all = evRes.events.filter((e) => ["trap", "trap_return", "ecall", "timer", "watch", "breakpoint"].includes(e.kind));
  const rows = all.slice(-150).reverse().map((e) => [e.seq, e.kind, e.before, e.after, e.pc, eventBrief(e)]);
  wrap.append(table(["seq", "kind", "before", "after", "pc", "evidence"], rows));
  const ecalls = evRes.events.filter((e) => e.kind === "ecall");
  wrap.append(h("h3", { text: "Observed calls (from recorded ECALL evidence)" }));
  wrap.append(table(["seq", "time", "priv", "number", "name", "args a0..a4", "return evidence"], ecalls.slice(-60).reverse().map((e) => {
    const notable = ["exec", "exit"].includes(e.syscallName);
    return [e.seq, e.before, ["U", "S", "M"][e.priv] || e.priv, e.syscall, e.syscallName, (e.args || []).join(", "), notable ? "no return to old user PC inferred" : "see later sret/stop evidence"];
  })));
  wrap.append(h("p", { class: "note label-interpretation", text: "Successful exec replaces the process image; exit terminates it. The workbench does not invent a return to the old user PC. Arguments are associated when observed at the trapping ECALL; blocking and return require recorded stops across the context switch." }));
  body.replaceChildren(wrap);
}

async function renderFilesDevices(body) {
  if (!ui.fsResult) ui.fsResult = await ui.client.call("inspect", { kind: "filesystem", blockNo: Number(ui.fsBlock) });
  if (!ui.devResult) ui.devResult = await ui.client.call("inspect", { kind: "devices" });
  const fs = ui.fsResult;
  const dev = ui.devResult.snapshot;
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Filesystem, descriptors, and devices" }));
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
  const evRes = await ui.client.call("inspect", { kind: "events", limit: 400 });
  const cpInfo = await ui.client.call("inspect", { kind: "checkpoints" });
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Shared timeline, history, and checkpoints" }));
  wrap.append(h("p", { class: "note label-observed", text: "Events carry ordered sequence numbers, before/after execution positions, and evidence. Browsing history is read-only; continuing with new input requires explicit branch confirmation." }));
  wrap.append(kvBlock({
    retainedEvents: `${evRes.retainedRange.firstSeq || "none"} .. ${evRes.retainedRange.lastSeq || "none"} (dropped before ${evRes.retainedRange.droppedBefore})`,
    retainedRange: `${cpInfo.retainedRange.from} .. ${cpInfo.retainedRange.to}`,
    currentPosition: cpInfo.current, furthestPosition: cpInfo.furthest,
    retainedCheckpoints: `${cpInfo.retained.length}/${cpInfo.maxCheckpoints}`, checkpointInterval: cpInfo.interval,
    replayCostHint: cpInfo.replayCostHint, browsing: cpInfo.browsing, inputEvents: cpInfo.inputEvents, outputBytes: cpInfo.outputBytes,
  }));
  const targetIn = h("input", { type: "text", placeholder: "target position (hex or decimal)", value: ui.seekTarget || "", style: "min-width:190px" });
  const seekBtn = h("button", { class: "btn small", text: "Seek / restore boundary", onclick: async () => {
    ui.seekTarget = targetIn.value.trim();
    const res = await callMaybeBranch("seek", { position: ui.seekTarget }, `Restore position ${ui.seekTarget}?`);
    if (res) {
      ui.outputText.reset(); await syncOutputFromWorker();
      await refreshSnapshot();
      toast(res.restored ? `Restored ${res.restored.target} (from ${res.restored.fromCheckpoint})` : "Restored");
    }
  }});
  const branchBtn = h("button", { class: "btn small", text: "Confirm branch (abandon future)", onclick: async () => {
    if (!confirm("Branch from this historical position and abandon the old future?")) return;
    await ui.client.call("branch", {});
    await refreshSnapshot();
    toast("Branched: old future abandoned");
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Seek target:" }), targetIn, seekBtn, branchBtn));

  const rows = evRes.events.slice(-220).reverse().map((e) => {
    const seekBefore = h("button", { class: "link", text: "before", onclick: async () => {
      const res = await callMaybeBranch("seek", { position: e.before }, `Restore to position ${e.before}?`);
      if (res) { ui.outputText.reset(); await syncOutputFromWorker(); await refreshSnapshot(); toast(`Restored ${e.before}`); }
    }});
    const seekAfter = h("button", { class: "link", text: "after", onclick: async () => {
      const res = await callMaybeBranch("seek", { position: e.after }, `Restore to position ${e.after}?`);
      if (res) { ui.outputText.reset(); await syncOutputFromWorker(); await refreshSnapshot(); toast(`Restored ${e.after}`); }
    }});
    return [e.seq, `${e.before} → ${e.after}`, e.kind, eventBrief(e), h("span", {}, seekBefore, " / ", seekAfter)];
  });
  wrap.append(table(["seq", "position", "kind", "evidence", "seek"], rows));
  // Text equivalent of timeline diagram: summary by kind.
  const counts = {};
  for (const e of evRes.events) counts[e.kind] = (counts[e.kind] || 0) + 1;
  wrap.append(h("p", { class: "note", text: "Timeline counts (text equivalent of diagram): " + Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(", ") }));
  body.replaceChildren(wrap);
}

function renderRecipe(body) {
  const wrap = h("div", {});
  wrap.append(h("h3", { text: "Share a deterministic recipe" }));
  wrap.append(h("p", { class: "note", text: "A recipe contains build identity, machine configuration, explicit input events, and target position. Notes, local storage, and unrelated terminal history are excluded. Imported recipes never execute automatically." }));
  wrap.append(kvBlock({ buildId: ui.manifest.buildId, schemaVersion: ui.manifest.schemaVersion, sourceRevision: ui.manifest.sourceRevision, sourceBaseline: ui.manifest.sourceBaseline }));
  const targetIn = h("input", { type: "text", placeholder: "target position (default current)", value: ui.recipeTarget || "", style: "min-width:190px" });
  const exportBtn = h("button", { class: "btn small", text: "Export recipe", onclick: async () => {
    ui.recipeTarget = targetIn.value.trim();
    try {
      const recipe = await ui.client.call("recipe", { action: "export", target: ui.recipeTarget || undefined });
      ui.pendingRecipe = recipe;
      const preview = await ui.client.call("recipe", { action: "preview", recipe });
      ui.recipePreview = preview;
      await renderRecipe(body);
    } catch (e) { toast(e.message, 5000); }
  }});
  wrap.append(h("div", { class: "field" }, h("label", { text: "Target position:" }), targetIn, exportBtn));
  if (ui.pendingRecipe) {
    wrap.append(h("h4", { text: "Preview (included input text)" }));
    wrap.append(h("pre", { class: "hexdump", text: JSON.stringify({ preview: ui.recipePreview?.previewText, inputCount: ui.recipePreview?.inputCount, target: ui.recipePreview?.target, buildId: ui.recipePreview?.buildId }, null, 2) }));
    wrap.append(h("h4", { text: "Recipe JSON" }));
    const ta = h("textarea", { readonly: true, "aria-label": "Exported recipe JSON" });
    ta.value = JSON.stringify(ui.pendingRecipe, null, 2);
    wrap.append(ta);
    const playBtn = h("button", { class: "btn small danger", text: "Explicitly reset and play recipe", onclick: async () => {
      if (!confirm("Play this recipe? It will reset the current machine and replay the included inputs to the target position.")) return;
      try {
        setStatus("playing recipe", "warn");
        await ui.client.call("recipe", { action: "play", recipe: ui.pendingRecipe, confirmed: true }, { timeoutMs: 180000 });
        ui.outputText.reset(); await syncOutputFromWorker();
        await refreshSnapshot();
        toast("Recipe playback completed");
      } catch (e) { toast(e.message, 5000); }
    }});
    wrap.append(playBtn);
  }
  wrap.append(h("h4", { text: "Import / validate recipe" }));
  const importTa = h("textarea", { placeholder: "Paste recipe JSON to validate and preview. Validation never executes the recipe." });
  const importBtn = h("button", { class: "btn small", text: "Validate and preview import", onclick: async () => {
    try {
      const recipe = JSON.parse(importTa.value);
      const prev = await ui.client.call("recipe", { action: "import", recipe });
      ui.importRecipe = recipe;
      ui.importPreview = prev;
      await renderRecipe(body);
    } catch (e) { toast(`Recipe rejected: ${e.message}`, 6000); }
  }});
  wrap.append(importTa, h("div", { class: "field" }, importBtn));
  if (ui.importPreview) {
    wrap.append(h("div", { class: "callout " + (ui.importPreview.valid ? "ok" : "warn") },
      h("strong", { text: ui.importPreview.valid ? "Recipe valid (not executed)." : "Recipe rejected: " }),
      ui.importPreview.valid ? ` Inputs: ${ui.importPreview.inputCount}, target ${ui.importPreview.target}, preview text: ${JSON.stringify(ui.importPreview.previewText)}` : ui.importPreview.errors.join("; ")));
    if (ui.importPreview.valid) {
      wrap.append(h("button", { class: "btn small danger", text: "Explicitly play imported recipe", onclick: async () => {
        if (!confirm("Play the imported recipe? The machine will reset and inputs will be delivered.")) return;
        try {
          await ui.client.call("recipe", { action: "play", recipe: ui.importRecipe, confirmed: true }, { timeoutMs: 180000 });
          ui.outputText.reset(); await syncOutputFromWorker();
          await refreshSnapshot();
          toast("Imported recipe played");
        } catch (e) { toast(e.message, 5000); }
      }}));
    }
  }
  body.replaceChildren(wrap);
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
    toast(e.message, 6000);
    return null;
  }
}

// ------------------------------------------------------------------ transport actions

function setRunning(running) {
  ui.running = running;
  $("#btnRun").disabled = running;
  $("#btnPause").disabled = !running;
  $("#btnStep").disabled = running;
  $("#btnBack").disabled = running;
  $("#btnNext").disabled = running;
  $("#btnReset").disabled = false;
  $("#btnShell").disabled = running;
  updatePositionLabel();
  if (!running && ui.snapshot) updateHeaderFromSnapshot(ui.snapshot);
}

async function doResetFromUI(quiet = false, context = null) {
  if (!quiet && ui.snapshot && ui.snapshot.cpu.position.cycles !== "0x0" && !confirm("Reset to _entry, restore the pristine disk, and clear history?")) return;
  if (context) assertLessonActionCurrent(context);
  invalidateLessonProgress(context);
  const client = ui.client;
  setRunning(false);
  const res = await client.call("reset", { confirmed: true }, { timeoutMs: 30000 });
  if (context) {
    if (client !== ui.client || context.epoch !== ui.lessonEpoch) throw new Error("Reset was interrupted by worker replacement or a newer reset.");
    context.generation = client.generation;
  }
  ui.workerGeneration = client.generation;
  ui.outputText.reset(); ui.outputText.render($("#terminal"));
  ui.selectedFile = null; ui.selectedLine = null; ui.sourceSelection = null;
  ui.walk = null; ui.walkResult = null; ui.memResult = null; ui.fsResult = null; ui.devResult = null; ui.eventsResult = null;
  ui.history = []; ui.historyPos = 0;
  ui.history.push({ position: res.position.cycles, reason: "reset" });
  await refreshSnapshot();
  setRunning(false);
  updateQueuedLabel();
  if (!quiet) toast("Reset: paused at _entry, pristine disk restored, history cleared");
}

async function doBootEntry() {
  await doResetFromUI(true);
  toast("Paused at _entry in machine mode");
}

async function doRunToShell() {
  if (ui.running) return;
  invalidateLessonProgress();
  setRunning(true);
  setStatus("running to shell", "accent");
  try {
    // Clean boot from reset for the boot-gate experience.
    await ui.client.call("reset", { confirmed: true });
    ui.outputText.reset(); ui.outputText.render($("#terminal"));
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
  }
}

async function doRun() {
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
  }
}

async function doPause() {
  if (!ui.running) return;
  try {
    await ui.client.call("pause", {}, { timeoutMs: 10000 });
  } catch (e) { toast(e.message, 4000); }
}

async function doStep() {
  if (ui.running) return;
  try {
    const res = await callMaybeBranch("step", { count: 1 }, "Step from this history position?");
    if (!res) return;
    await refreshSnapshot();
    ui.history.push({ position: res.position.cycles, reason: res.reason || res.step?.reason || "step" });
    ui.historyPos = ui.history.length - 1;
    await syncOutputFromWorker();
  } catch (e) { toast(`Step failed: ${e.message}`, 6000); }
}

async function doNext() {
  if (ui.running) return;
  try {
    const res = await callMaybeBranch("next", { budget: 5000000n }, "Continue from this history position?");
    if (!res) return;
    await refreshSnapshot();
    await syncOutputFromWorker();
  } catch (e) { toast(`Next failed: ${e.message}`, 5000); }
}

async function doBack() {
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
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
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
    box.append(h("p", { text: step.question }));
    if (step.source) {
      box.append(h("p", {}, h("button", { class: "link", text: `source: ${step.source.file}:${step.source.line}`, onclick: () => openSource(step.source.file, step.source.line) })));
    }
    const actions = h("div", { class: "lesson-actions" });
    for (const action of step.actions || []) {
      const btn = h("button", { class: "btn small", text: action.label, onclick: async () => {
        ui.lessonState[lesson.id].activeIndex = idx;
        const context = { client: ui.client, generation: ui.client.generation, epoch: ui.lessonEpoch, lessonId: lesson.id };
        btn.disabled = true;
        try {
          const res = await runLessonAction(lesson, step, action, context);
          assertLessonActionCurrent(context);
          await checkAndRenderLessonStep(lesson, step, body, context);
          assertLessonActionCurrent(context);
          const current = lessonStateFor(lesson.id, step.id);
          if (current.done) {
            if (res?.toast) toast(res.toast, 4000);
          } else {
            toast(`Unmet condition: ${current.message || "the action did not satisfy this step's evidence predicate"}`, 6000);
          }
        } catch (e) {
          if (context.client === ui.client && context.epoch === ui.lessonEpoch && context.generation === ui.client.generation) {
            toast(`Action failed: ${e.message}`, 6000);
          }
        }
        finally { btn.disabled = false; }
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
    box.append(h("p", { class: "note", text: "Explanation: " + step.explanation }));
    wrap.append(box);
  }
  if (lesson.fixture) {
    wrap.append(h("div", { class: "callout warn", text: `Fixture verification: ${lesson.fixture}` }));
  }
  body.replaceChildren(wrap);
}

async function checkAndRenderLessonStep(lesson, step, body, context) {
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
    ui.lastVerifiedStop = { position: res.evidence.position, generation: context.generation, epoch: context.epoch };
    // Mark previous/next active index.
    const idx = lesson.steps.indexOf(step);
    ui.lessonState[lesson.id].activeIndex = Math.min(lesson.steps.length - 1, idx + 1);
  }
  renderGuided(body);
}

async function ensureAtShellPrompt(context = null) {
  const snap = await ui.client.call("inspect", { kind: "snapshot", eventLimit: 1 });
  const out = await ui.client.call("inspect", { kind: "output" });
  const text = new TextDecoder().decode(hexToBytes(out.bytesHex));
  if (text.includes("$ ") && snap.cpu.stop?.reason !== "reset") return true;
  // Explicitly boot to shell as part of this bounded action.
  if (context) assertLessonActionCurrent(context);
  invalidateLessonProgress(context);
  const client = ui.client;
  await client.call("reset", { confirmed: true });
  if (context) {
    if (client !== ui.client || context.epoch !== ui.lessonEpoch) throw new Error("Shell preparation was interrupted by reset or worker replacement.");
    context.generation = client.generation;
  }
  ui.outputText.reset(); ui.outputText.render($("#terminal"));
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
    await refreshSnapshot();
    store[id] = { symbol: action.symbol, addr, stop: res };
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
    await refreshSnapshot();
    store[id] = { stop: res };
    return {};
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
    store.echoEcall = ecallAddr;
    store[id] = { ecallAddr, candidates: info.candidates, stop: res };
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
    const activeBps = new Set(bps.map((b) => b.addr));
    let last = null;
    for (let i = 0; i < 60; i++) {
      const res = await ui.client.call("run", { budget: 10000000n }, { timeoutMs: 120000 });
      last = res;
      if (res.reason === "breakpoint") {
        const cpuNow = await ui.client.call("inspect", { kind: "cpu" });
        const pc = cpuNow.pc;
        const name = addrs.get(pc) || `breakpoint(${pc})`;
        visited.push({ name, pc });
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
    store[id] = { returnPc, visited, stop: last };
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
    store[id] = {
      seek: { stop: seekStop, restored: seekRes.restored },
      replay: { returnPc, stop: res, position: cpu.position, a0: cpu.registers[10].value, recordedReturn, uartBefore, uartAfter },
    };
    return { toast: `Restored ${target} and replayed to ${cpu.position.cycles}` };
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
    await ui.client.call("input", { text: "echo hello | wc\n" });
    const syscalls = [];
    const processObs = [];
    const blocking = [];
    const pipes = [];
    let lastSeq = "0x0";
    let outputDone = false;
    for (let i = 0; i < 90; i++) {
      const res = await ui.client.call("run", { budget: 5000000n }, { timeoutMs: 120000 });
      const procRes = await ui.client.call("inspect", { kind: "processes" });
      for (const p of procRes.active) {
        const obs = { tick: res.position.cycles, pid: p.pid, name: p.name, state: p.state, chan: p.chan ? "set" : null, slot: p.index, trapframeEpc: p.trapframe?.epc || null, ctxSp: p.savedContext?.sp || null };
        if (!processObs.some((x) => x.tick === obs.tick && x.pid === obs.pid)) processObs.push(obs);
      }
      const evRes = await ui.client.call("inspect", { kind: "events", sinceSeq: lastSeq, limit: 200 });
      if (evRes.events.length) {
        lastSeq = evRes.events[evRes.events.length - 1].seq;
        for (const e of evRes.events) if (e.kind === "ecall") syscalls.push({ tick: e.before, name: e.syscallName, args: e.args });
      }
      if (res.reason === "breakpoint") {
        const cpu = await ui.client.call("inspect", { kind: "cpu" });
        const hit = blockingBps.find((b) => b.addr === cpu.pc);
        if (hit) {
          blocking.push({ name: hit.name, pc: cpu.pc });
          await ui.client.call("breakpoint", { action: "remove", addr: cpu.pc });
          processObs.push({ tick: res.position.cycles, blockingStop: hit.name, currentProc: cpu.currentProcess ? { pid: cpu.currentProcess.pid, name: cpu.currentProcess.name, trapframe: cpu.currentProcess.trapframe?.epc, ctx: cpu.currentProcess.savedContext?.sp } : null });
        }
        continue;
      }
      if (res.reason === "trap_filter") {
        // inspect open files when a pipe syscall is observed
        if (syscalls.some((s) => s.name === "pipe")) {
          try {
            const fsr = await ui.client.call("inspect", { kind: "filesystem" });
            for (const fd of fsr.fileDescriptors || []) if (fd.file?.type === "pipe") pipes.push({ tick: res.position.cycles, pid: procRes.active.find((p) => p.ownedByHart0)?.pid ?? null, fd: fd.fd, pipe: fd.file.pipeInfo });
          } catch {}
        }
        const text = await outputTextLive();
        if (text.includes("1 1 5\n$ ") || (text.match(/\n\s*1\s+1\s+5\r?\n/) && text.trimEnd().endsWith("$"))) { outputDone = true; break; }
        continue;
      }
      if (res.reason === "idle") { outputDone = true; break; }
      break;
    }
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("trapFilter", { clear: true });
    await refreshSnapshot();
    store[id] = { syscalls, processObs: processObs.slice(-120), blocking, pipes, outputDone };
    return { toast: `Observed ${syscalls.length} syscalls, blocking hits: ${blocking.map((b) => b.name).join(",") || "none"}` };
  },
  async prepareE1({ action, store, id, context }) {
    await ensureAtShellPrompt(context);
    const src = ui.meta.sources["kernel/log.c"] || "";
    const lines = src.split("\n");
    const whLineStart = lines.findIndex((l) => l.includes("write_head(void)")) + 1;
    let bwriteLine = null;
    let afterLine = null;
    if (whLineStart) {
      for (let i = whLineStart; i < Math.min(lines.length, whLineStart + 40); i++) {
        if (!bwriteLine && lines[i].includes("bwrite(buf);")) { bwriteLine = i + 1; continue; }
        if (bwriteLine && lines[i].includes("brelse(buf);")) { afterLine = i + 1; break; }
      }
    }
    const whSym = ui.meta.kernel.symbols.write_head;
    const whAddr = whSym ? "0x" + BigInt(whSym.addr).toString(16) : null;
    const afterRanges = afterLine ? ui.meta.kernel.line_ranges.filter((r) => r.file === "kernel/log.c" && r.line === afterLine) : [];
    const afterAddr = afterRanges.length ? "0x" + BigInt(afterRanges[0].start).toString(16) : null;
    if (!whAddr || !afterAddr) throw new Error("could not locate write_head / post-bwrite addresses");
    await ui.client.call("trapFilter", { clear: true });
    await ui.client.call("breakpoint", { action: "clear-all" });
    await ui.client.call("breakpoint", { action: "set", addr: whAddr });
    await ui.client.call("breakpoint", { action: "set", addr: afterAddr });
    const outBefore = await outputTextLive();
    const outStart = outBefore.length;
    await ui.client.call("input", { text: "echo hello > note\n" });
    const commits = [];
    let pendingBefore = null;
    const events = [];
    let lastSeq = "0x0";
    const readHeaderOnDisk = async (logstart) => {
      try {
        const res = await ui.client.call("inspect", { kind: "memory", memKind: "disk", offset: Number(logstart) * 1024, length: 8 });
        const b = hexToBytes(res.bytesHex || "");
        if (b.length >= 4) return b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
      } catch {}
      return null;
    };
    for (let i = 0; i < 260; i++) {
      const res = await ui.client.call("run", { budget: 10000000n }, { timeoutMs: 120000 });
      const evRes = await ui.client.call("inspect", { kind: "events", sinceSeq: lastSeq, limit: 300 });
      if (evRes.events.length) { lastSeq = evRes.events[evRes.events.length - 1].seq; events.push(...evRes.events); }
      const cpu = await ui.client.call("inspect", { kind: "cpu" });
      if (res.reason === "breakpoint") {
        if (cpu.pc === whAddr) {
          const fs = await ui.client.call("inspect", { kind: "filesystem" });
          const n = fs.log?.headerN ?? 0;
          const diskN = fs.superblock ? await readHeaderOnDisk(fs.superblock.raw.logstart) : null;
          if (n > 0) {
            const name = `before-commit-${commits.length + 1}`;
            await ui.client.call("diskBranch", { action: "save", name, description: `before write_head n=${n} diskHeaderN=${diskN}` });
            pendingBefore = { name, memoryHeaderN: n, diskHeaderN: diskN, blocks: fs.log.headerBlocksHex, position: res.position.cycles };
          } else pendingBefore = null;
          continue;
        }
        if (cpu.pc === afterAddr) {
          const fs = await ui.client.call("inspect", { kind: "filesystem" });
          const diskN = fs.superblock ? await readHeaderOnDisk(fs.superblock.raw.logstart) : null;
          if (pendingBefore) {
            const afterName = `after-commit-${commits.length + 1}`;
            await ui.client.call("diskBranch", { action: "save", name: afterName, description: `after header bwrite memoryHeaderN=${fs.log?.headerN ?? 0} diskHeaderN=${diskN}` });
            commits.push({ before: pendingBefore, after: { name: afterName, memoryHeaderN: fs.log?.headerN ?? 0, diskHeaderN: diskN, blocks: fs.log?.headerBlocksHex || [] }, position: res.position.cycles });
            pendingBefore = null;
          }
          continue;
        }
      }
      const liveOut = await outputTextLive();
      if (liveOut.slice(outStart).includes("$ ")) break;
      if (res.reason === "idle") break;
    }
    await ui.client.call("breakpoint", { action: "clear-all" });
    const liveOut = await outputTextLive();
    if (!liveOut.slice(outStart).includes("$ ")) {
      await ui.client.call("run", { budget: 50000000n, untilOutput: "$ " }, { timeoutMs: 120000 });
    }
    await refreshSnapshot();
    store[id] = { commits, bwriteLine, afterLine, whAddr, afterAddr, events: events.filter((e) => e.kind.startsWith("disk_")).slice(-100) };
    return { toast: `Captured ${commits.length} nonempty log-header commit boundaries` };
  },
  async verifyRecovery({ action, store, id }) {
    const commits = store["E.e1"]?.commits || store.e1?.commits;
    const list = commits || [];
    const results = [];
    for (const c of list.slice(-2)) {
      for (const phase of ["before", "after"]) {
        const br = c[phase];
        await ui.client.call("diskBranch", { action: "boot", name: br.name }, { timeoutMs: 180000 });
        ui.outputText.reset(); await syncOutputFromWorker();
        const bootOut = await outputTextLive();
        // Try cat note
        await ui.client.call("input", { text: "cat note\n" });
        const runRes = await ui.client.call("run", { budget: 10000000n, untilOutput: "$ " }, { timeoutMs: 60000 });
        await syncOutputFromWorker();
        const out = await outputTextLive();
        results.push({ name: br.name, phase, recoveryLog: /recovering/.test(bootOut), catOutput: out.slice(-200), hasHello: /\nhello\r?\n/.test(out) });
      }
    }
    await refreshSnapshot();
    store[id] = { results, commitsCount: list.length };
    return { toast: `Verified ${results.length} recovery branches` };
  },
};

async function outputTextLive() {
  const res = await ui.client.call("inspect", { kind: "output" });
  return new TextDecoder().decode(hexToBytes(res.bytesHex || ""));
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
  async "A1"({ cpu, met }) {
    return met(cpu.privilege === "M" && cpu.pc === "0x80000000" && cpu.csrs.satp.mode === "Bare", "Expected M-mode at _entry (0x80000000) with Bare addressing.");
  },
  async "A2"({ cpu, events, met }) {
    const main = ui.meta.kernel.symbols.main;
    const mainAddr = main ? "0x" + BigInt(main.addr).toString(16) : null;
    const mretEv = events.find((e) => e.kind === "trap_return" && e.target === mainAddr && e.toPriv === 1);
    return met(cpu.pc === mainAddr && cpu.privilege === "S" && mretEv, "Expected S-mode at main with recorded mret transition to main.", { mainAddr, mretEvent: mretEv || null });
  },
  async "A3"({ cpu, met }) {
    const kp = ui.meta.kernel.symbols.kernel_pagetable;
    return met(cpu.csrs.satp.mode === "Sv39" && cpu.csrs.satp.rootPa !== "0x0", "Expected satp mode Sv39 with a nonzero root after kvminithart (compare with Bare in A2).", { satp: cpu.csrs.satp });
  },
  async "A4"({ snap, cpu, met }) {
    const forkret = ui.meta.kernel.symbols.forkret;
    const addr = forkret ? "0x" + BigInt(forkret.addr).toString(16) : null;
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    return met(cpu.pc === addr && cur && cur.pid === 1 && cur.state === "RUNNING", "Expected the first scheduled process (pid 1) running on hart 0 at forkret.", { current: cur || null });
  },
  async "A5"({ snap, cpu, events, met }) {
    const entry = "0x" + BigInt(ui.meta.userImages.init.entry).toString(16);
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const sawSret = events.find((e) => e.kind === "trap_return" && e.target === entry && e.toPriv === 0);
    return met(cpu.pc === entry && cpu.privilege === "U" && cur?.name === "init" && sawSret, "Expected user-mode init at its ELF entry with a recorded sret transition.", { entry, current: cur || null, sret: sawSret || null });
  },
  async "A6"({ cpu, events, out, met }) {
    const names = new Set(events.filter((e) => e.kind === "ecall").map((e) => e.syscallName));
    const hasPrompt = out.includes("init: starting sh") && out.includes("$ ");
    const needed = ["open", "fork", "exec"].filter((n) => !names.has(n));
    return met(hasPrompt && needed.length === 0, hasPrompt ? (needed.length ? `Prompt observed; missing recorded syscalls: ${needed.join(", ")}` : "Prompt observed from UART with init open/fork/exec evidence.") : "Shell prompt not observed in UART output.", { observedSyscalls: [...names].sort() });
  },
  async "B1"({ snap, cpu, out, store, met }) {
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const ev = store["B.b1"] || {};
    const shellPid = ev.shellPid;
    const echoed = out.includes("echo hello");
    const noHelloLineYet = !/\nhello\r?\n/.test(out);
    return met(cur?.name === "echo" && cur?.state === "RUNNING" && cur?.pid !== shellPid && echoed && noHelloLineYet,
      "Expected child process named echo (not shell pid) stopped at echo entry, with shell input echo present and output hello not yet written.",
      { current: cur || null, shellPid, echoed, noHelloLineYet });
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
      "Expected S-mode at uservec in trampoline high alias with scause=8 and sepc equal to the ecall PC.", { ecallPc, pc: cpu.pc, scause: cpu.csrs.scause, sepc: cpu.csrs.sepc.raw, trapEvent: trapEv || null });
  },
  async "B3b"({ cpu, snap, events, store, met }) {
    const ecallPc = store.b3aEcall || store.echoEcall;
    const cur = snap.processes.active.find((p) => p.ownedByHart0);
    const tf = cur?.trapframe;
    const trapEv = events.find((e) => e.kind === "trap" && e.code === 8 && e.fromPriv === 0 && e.toPriv === 1);
    const incremented = tf && ecallPc && tf.epc === "0x" + (BigInt(ecallPc) + 4n).toString(16);
    return met(cpu.privilege === "S" && cpu.csrs.scause.code === 8 && incremented && cur?.name === "echo",
      "Expected usertrap epc increment: saved trapframe.epc = ecall+4 with scause=8 after uservec switched to the kernel page table.", { ecallPc, trapframeEpc: tf?.epc, expectedEpc: ecallPc ? "0x" + (BigInt(ecallPc) + 4n).toString(16) : null, kernelSatp: tf?.kernelSatp, kernelTrap: tf?.kernelTrap, trapEvent: trapEv || null });
  },
  async "B4"({ cpu, events, store, met }) {
    const visited = store["B.B4"]?.visited || [];
    const names = visited.map((v) => v.name);
    const required = ["syscall", "sys_write", "filewrite", "consolewrite", "uartwrite", "__return__"];
    const missing = required.filter((x) => !names.includes(x));
    const regs = Object.fromEntries(cpu.registers.map((r) => [r.abi, r.value]));
    const tx = events.filter((e) => e.kind === "uart_tx").slice(-5).map((e) => e.char).join("");
    const helloBytes = tx === "hello";
    return met(missing.length === 0 && regs.a0 === "0x5" && helloBytes,
      missing.length ? `Missing observed kernel path points: ${missing.join(", ")}` : "Expected observed kernel path and a0=5 after sret, with UART_TX bytes matching 'hello'.",
      { visited: names, a0: regs.a0, uartLast5: tx });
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
    return met(verified && sameReturn && helloBytes && stopAtReturn,
      "Expected seek verification at the first ecall plus replay to the identical recorded return position with a0=5 and UART bytes matching 'hello'.",
      { restored: seek?.restored || null, seekStop: seek?.stop?.position || null, replay: replay ? { position: replay.position, recordedReturn: replay.recordedReturn, a0: replay.a0, stopReason: replay.stop?.reason, lastFiveBytes: lastFive } : null });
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
    const ev = store["D.d1"] || {};
    const syscalls = ev.syscalls || [];
    const names = new Set(syscalls.map((s) => s.name));
    const namesList = ["pipe", "fork", "exec", "read", "write", "wait", "exit"].filter((n) => !names.has(n));
    const processes = ev.processObs || [];
    const seenNames = new Set(processes.map((p) => p.name).filter(Boolean));
    const blocking = (ev.blocking || []).map((b) => b.name);
    const neededBlock = ["sleep_prepare", "sleep", "sched", "swtch"].filter((x) => !blocking.includes(x));
    const sawSleeper = processes.some((p) => p.state === "SLEEPING" || p.blockingStop);
    const sawTrapframe = processes.some((p) => p.trapframeEpc || p.currentProc?.trapframe || p.ctxSp);
    const order = syscalls.map((s) => s.name);
    return met(namesList.length === 0 && seenNames.has("echo") && seenNames.has("wc") && neededBlock.length === 0 && sawSleeper,
      namesList.length ? `Missing syscall evidence: ${namesList.join(", ")}` : (neededBlock.length ? `Missing observed blocking path points: ${neededBlock.join(", ")}` : "Expected observed pipe/fork/exec/wait/exit and sleep/swtch path."),
      { observedSyscalls: [...names].sort(), actualOrder: order, seenProcessNames: [...seenNames], blockingHits: blocking, sawSleeper, sawTrapframe, pipes: ev.pipes || [], processSamples: processes.slice(-30) });
  },
  async "E1"({ out, store, met }) {
    const ev = store["E.e1"] || {};
    const commits = ev.commits || [];
    const hasCommit = commits.length > 0 && commits.some((c) => c.before.name && c.after.name && c.before.memoryHeaderN > 0 && c.after.diskHeaderN > 0);
    const prompt = out.includes("$ ");
    return met(hasCommit && prompt, "Expected at least one nonempty redo-log header commit boundary captured with before/after disk branches (after disk header n>0) and shell prompt returned.", { commits: commits.map((c) => ({ before: c.before, after: c.after })), prompt, diskEvents: ev.events || [] });
  },
  async "E2"({ store, out, met }) {
    const ev = store["E.e2"] || {};
    const results = ev.results || [];
    const after = results.filter((r) => r.phase === "after");
    const before = results.filter((r) => r.phase === "before");
    const afterGood = after.some((r) => r.hasHello);
    const beforeNoHello = before.every((r) => !r.hasHello);
    return met(afterGood && beforeNoHello, "Expected after-commit disk branch to recover note (cat prints hello) and before-commit branch not to contain the committed file data.", { results });
  },
};

// ------------------------------------------------------------------ theme/init/keys/service worker

function initTheme() {
  const saved = localStorage.getItem("xv6-lab-theme");
  const theme = saved === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  $("#btnTheme").textContent = theme === "dark" ? "Light" : "Dark";
}

function toggleTheme() {
  const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("xv6-lab-theme", next);
  $("#btnTheme").textContent = next === "dark" ? "Light" : "Dark";
}

function setupResizer() {
  const resizer = $("#resizer");
  const inspector = $(".inspector");
  let startY = 0, startH = 0;
  const down = (ev) => {
    startY = ev.clientY ?? 0;
    startH = inspector.getBoundingClientRect().height;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    ev.preventDefault();
  };
  const move = (ev) => {
    if (!ev.clientY) return;
    const next = Math.max(160, Math.min(window.innerHeight * 0.8, startH + (startY - ev.clientY)));
    inspector.style.height = next + "px";
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  resizer.addEventListener("pointerdown", down);
  resizer.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      const rect = inspector.getBoundingClientRect();
      const delta = ev.key === "ArrowUp" ? 24 : -24;
      inspector.style.height = Math.max(160, Math.min(window.innerHeight * 0.8, rect.height + delta)) + "px";
      ev.preventDefault();
    }
  });
}

function setupEvents() {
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
  $("#btnTheme").addEventListener("click", toggleTheme);
  $("#btnRestartWorker").addEventListener("click", restartWorker);
  $("#tabSource").addEventListener("click", () => { ui.sourceMode = "source"; renderSourceAndDisasm(ui.snapshot?.cpu, false); });
  $("#tabDisasm").addEventListener("click", () => { ui.sourceMode = "disasm"; renderSourceAndDisasm(ui.snapshot?.cpu, false); });
  $$("[data-cpu-tab]").forEach((b) => b.addEventListener("click", () => {
    ui.cpuTab = b.dataset.cpuTab;
    for (const x of $$("[data-cpu-tab]")) { x.classList.toggle("active", x === b); x.setAttribute("aria-selected", String(x === b)); }
    if (ui.snapshot) renderCpu(ui.snapshot.cpu);
  }));
  $$("[data-inspector]").forEach((b) => b.addEventListener("click", () => {
    // Opening an inspector never advances the guest.
    switchInspector(b.dataset.inspector);
  }));
  // Keyboard shortcuts yield to terminal and text input.
  window.addEventListener("keydown", (ev) => {
    const t = ev.target;
    const tag = (t?.tagName || "").toLowerCase();
    if (["input", "textarea", "select", "button"].includes(tag) || t?.isContentEditable || t?.id === "terminal" || t?.closest?.("#terminalForm")) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === "r") { ev.preventDefault(); doRun(); }
    else if (ev.key === "s") { ev.preventDefault(); doStep(); }
    else if (ev.key === "p") { ev.preventDefault(); doPause(); }
    else if (ev.key === ",") { ev.preventDefault(); doBack(); }
    else if (ev.key === "n") { ev.preventDefault(); doNext(); }
  });
}

async function restartWorker() {
  invalidateLessonProgress();
  if (ui.running) { try { await ui.client.call("pause", {}, { timeoutMs: 5000 }); } catch {} }
  ui.client.terminate();
  ui.client = new WorkerClient();
  wireClient();
  $("#crashBanner").hidden = true;
  try {
    await initWithWorker();
    toast("Worker restarted from clean image; previous state was lost");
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
}

async function initWithWorker() {
  const hello = await ui.client.call("hello", {}, { timeoutMs: 30000 });
  ui.workerGeneration = ui.client.generation;
  ui.manifest = await (await fetch("assets/manifest.json", { cache: "no-store" })).json();
  ui.meta = await (await fetch("assets/metadata.json", { cache: "no-store" })).json();
  $("#buildLabel").textContent = `build ${ui.manifest.buildId.slice(0, 12)} · single hart · RV64GC`;
  $("#welcomeCard").hidden = false;
  const reset = await ui.client.call("reset", { confirmed: true }, { timeoutMs: 30000 });
  ui.history = [{ position: reset.position.cycles, reason: "reset" }];
  ui.historyPos = 0;
  setRunning(false);
  await refreshSnapshot();
  updateQueuedLabel();
}

async function init() {
  initTheme();
  setupEvents();
  setupResizer();
  setupTerminal();
  ui.client = new WorkerClient();
  wireClient();
  try {
    await initWithWorker();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  } catch (e) {
    showCrash(String(e.message || e));
  }
}

init();
