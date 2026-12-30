// xv6 Internals Lab - dedicated machine worker
//
// One worker owns one active machine: WASM CPU/devices, RAM/disk snapshot
// patches, checkpoints, history, input scheduling, and xv6 structural decoding.
// The UI talks to it only through versioned request/reply records.

const SCHEMA_VERSION = 1;
const ENGINE_API_VERSION = 1;
const RAM_BASE = 0x80000000n;
const RAM_SIZE = 128n * 1024n * 1024n;
const PHYSTOP = RAM_BASE + RAM_SIZE;
const PAGE_SIZE = 4096n;
const MAXVA = 1n << 38n;
const TRAMPOLINE = (1n << 30n) - 4096n;
const TRAPFRAME = TRAMPOLINE - 4096n;

const STOP = {
  BUDGET: 0,
  BREAKPOINT: 1,
  WATCH: 2,
  TRAP_FILTER: 3,
  IDLE: 4,
  PANIC: 5,
  FAILURE: 6,
  STEP_RETIRED: 7,
  STEP_TRAPPED: 8,
  STEP_INTERRUPT: 9,
  EVENT_FULL: 10,
  OUTPUT_FULL: 11,
};

const EVENT = {
  1: "trap",
  2: "trap_return",
  3: "breakpoint",
  4: "watch",
  5: "uart_tx",
  6: "uart_rx",
  7: "disk_req",
  8: "disk_done",
  9: "timer",
  10: "ecall",
  11: "stop",
  12: "idle",
  13: "reset",
  14: "syscall_return",
  15: "input_queued",
  16: "ecall_args",
};

const REG_ABI = [
  "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2",
  "s0", "s1", "a0", "a1", "a2", "a3", "a4", "a5",
  "a6", "a7", "s2", "s3", "s4", "s5", "s6", "s7",
  "s8", "s9", "s10", "s11", "t3", "t4", "t5", "t6",
];

const PRIV_NAMES = { 0: "U", 1: "S", 3: "M" };
const PRIV_VALUES = { U: 0, S: 1, M: 3 };

const CAUSES = {
  0: "instruction address misaligned",
  1: "instruction access fault",
  2: "illegal instruction",
  3: "breakpoint",
  4: "load address misaligned",
  5: "load access fault",
  6: "store/AMO address misaligned",
  7: "store/AMO access fault",
  8: "environment call from U-mode",
  9: "environment call from S-mode",
  11: "environment call from M-mode",
  12: "instruction page fault",
  13: "load page fault",
  15: "store/AMO page fault",
};

const IRQ_NAMES = {
  1: "supervisor software interrupt",
  5: "supervisor timer interrupt",
  9: "supervisor external interrupt",
};

const FS_TYPES = { 1: "directory", 2: "file", 3: "device" };
const FILE_TYPES = { 0: "none", 1: "pipe", 2: "inode", 3: "device" };
const FDSTATE = { 0: "UNUSED", 1: "USED", 2: "SLEEPING", 3: "RUNNABLE", 4: "RUNNING", 5: "ZOMBIE" };

const hx = (v) => "0x" + BigInt(v).toString(16);
const hx8 = (v) => "0x" + BigInt(v).toString(16);
const toBig = (v, d = 0n) => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return d;
    try { return BigInt(s); } catch { return d; }
  }
  return d;
};
const toNum = (v, d = 0) => {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string") {
    try { return Number(BigInt(v)); } catch { return Number(v) || d; }
  }
  return d;
};
const hexBytes = (u8) => {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, "0");
  return s;
};
const fromHex = (s) => {
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const utf8 = (bytes) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);
const textBytes = (s) => new TextEncoder().encode(s);

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------ machine

const machine = {
  M: null,
  meta: null,
  manifest: null,
  baseUrl: null,
  ramPtr: 0, diskPtr: 0, ramSize: 0, diskSize: 0,
  ram: null, disk: null, ramView: null, diskView: null,
  dv: null,
  regsPtr: 0, stopPtr: 0, devPtr: 0, walkPtr: 0, outPtr: 0, evtPtr: 0,
  dirtyPtr: 0, ddiskPtr: 0, statePtr: 0,
  kernelBin: null, pristineDisk: null,
  procGenerations: new Array(64).fill(0),
  procLastPid: new Array(64).fill(0),
};

const session = {
  generation: 1,
  buildId: null,
  loaded: false,
  output: new Uint8Array(1 << 18),
  outputLen: 0,
  outputMax: 8 << 20,
  events: [],
  eventsMax: 120000,
  eventsLogged: [], // event records including older dropped seqs info
  eventsDroppedBefore: 0n,
  eventSeq: 0n,
  inputEvents: [],
  inputMax: 8192,
  checkpoints: [],
  checkpointId: 1,
  maxCheckpoints: 32,
  checkpointInterval: 5_000_000n,
  lastCheckpointCycle: -1n,
  furthestCycle: 0n,
  furthestAttempts: 0n,
  furthestRetired: 0n,
  browsing: false,
  paused: true,
  lastStop: null,
  previousStopCpu: null,
  lastCpuRaw: null,
  lastDisasmContext: null,
  config: {
    checkpointInterval: 5_000_000n,
    maxCheckpoints: 32,
    stopOnPanic: true,
  },
  diskBranches: new Map(),
  savedRecipes: [],
};

const control = {
  pauseRequested: false,
  pauseRequest: null,
  abort: false,
  running: false,
  activeRequest: null,
};

// ------------------------------------------------------------------ engine load

function makeReply(req, ok, payload) {
  const base = session.M ? positionObject(readCpu()) : { cycles: "0x0", retired: "0x0", attempts: "0x0", time: "0x0" };
  const r = {
    type: "reply",
    requestId: req?.requestId ?? null,
    generation: session.generation,
    buildId: session.buildId,
    schemaVersion: SCHEMA_VERSION,
    position: base,
    ok,
  };
  if (req && req.generation !== undefined && req.generation !== session.generation)
    r.requestGeneration = req.generation;
  if (ok) r.result = payload;
  else r.error = payload;
  return r;
}

function post(msg) {
  self.postMessage(msg);
}

function postNotice(code, message, extra = {}) {
  post({ type: "notice", generation: session.generation, buildId: session.buildId, code, message, ...extra });
}

async function ensureLoaded() {
  if (session.loaded) return;
  const base = new URL("../", import.meta.url);
  session.baseUrl = base;
  const fetchBytes = async (rel) => {
    const res = await fetch(new URL(rel, base), { cache: "no-store" });
    if (!res.ok) throw new Error(`fetch ${rel}: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const manifest = JSON.parse(utf8(await fetchBytes("assets/manifest.json")));
  if (manifest.schemaVersion !== SCHEMA_VERSION)
    throw new Error(`incompatible manifest schema ${manifest.schemaVersion}`);
  if (manifest.engineApiVersion !== ENGINE_API_VERSION)
    throw new Error(`incompatible engine API ${manifest.engineApiVersion}`);
  const [metaBytes, kernelBytes, diskBytes, wasmBytes] = await Promise.all([
    fetchBytes("assets/metadata.json"),
    fetchBytes(manifest.artifacts.kernel.path.replace(/^assets\//, "assets/")),
    fetchBytes(manifest.artifacts.disk.path),
    fetchBytes(manifest.engine.wasm),
  ]);
  const metaHash = await sha256Hex(metaBytes);
  const meta = JSON.parse(utf8(metaBytes));
  const checks = [
    ["kernel", meta?.kernel?.digest, await sha256Hex(kernelBytes), manifest.artifacts.kernel.sha256],
    ["disk", meta?.disk?.digest, await sha256Hex(diskBytes), manifest.artifacts.disk.sha256],
  ];
  if (meta.schemaVersion !== SCHEMA_VERSION || meta.engineApiVersion !== ENGINE_API_VERSION)
    throw new Error("metadata schema/API mismatch");
  if (meta.buildId !== manifest.buildId)
    throw new Error("metadata buildId does not match manifest");
  if (metaHash !== null && metaHash !== manifest.artifacts.metadata.sha256)
    throw new Error("metadata digest mismatch");
  for (const [label, declared, actual, expected] of checks) {
    if (declared && actual && declared !== actual)
      throw new Error(`${label} digest does not match metadata`);
    if (actual && expected && actual !== expected)
      throw new Error(`${label} digest does not match manifest`);
    if (actual === null)
      postNotice("digest-unavailable", "crypto.subtle unavailable; asset digests not verified");
  }
  const wasmHash = await sha256Hex(wasmBytes);
  if (wasmHash !== null && wasmHash !== manifest.engine.wasmSha256)
    throw new Error("engine.wasm digest does not match manifest");
  const engineUrl = new URL(manifest.engine.wasm ? "assets/engine.js" : "assets/engine.js", base).href;
  const engineMod = await import(/* @vite-ignore */ engineUrl);
  const createEngine = engineMod.default;
  const M = await createEngine({
    wasmBinary: wasmBytes,
    locateFile: (p) => new URL("assets/" + p, base).href,
  });
  if (M._eng_api_version() !== ENGINE_API_VERSION)
    throw new Error("engine API version mismatch");
  machine.M = M;
  machine.meta = meta;
  machine.manifest = manifest;
  session.buildId = manifest.buildId;
  machine.ramPtr = M._eng_ram_ptr() >>> 0;
  machine.diskPtr = M._eng_disk_ptr() >>> 0;
  machine.ramSize = M._eng_ram_size() >>> 0;
  machine.diskSize = M._eng_disk_size() >>> 0;
  machine.ram = new Uint8Array(M.HEAPU8.buffer, machine.ramPtr, machine.ramSize);
  machine.disk = new Uint8Array(M.HEAPU8.buffer, machine.diskPtr, machine.diskSize);
  machine.ramView = machine.ram;
  machine.diskView = machine.disk;
  machine.dv = new DataView(M.HEAPU8.buffer);
  machine.regsPtr = M._eng_regs_ptr() >>> 0;
  machine.stopPtr = M._eng_stop_ptr() >>> 0;
  machine.devPtr = M._eng_dev_ptr() >>> 0;
  machine.walkPtr = M._eng_walk_ptr() >>> 0;
  machine.outPtr = M._eng_out_ptr() >>> 0;
  machine.evtPtr = M._eng_evt_ptr() >>> 0;
  machine.dirtyPtr = M._eng_dirty_ptr() >>> 0;
  machine.ddiskPtr = M._eng_ddisk_ptr() >>> 0;
  machine.statePtr = M._eng_state_ptr() >>> 0;
  machine.kernelBin = kernelBytes;
  machine.pristineDisk = diskBytes.slice();
  session.loaded = true;
  installPristineMachine();
  setConfig(session.config);
}

function installPristineMachine() {
  const M = machine.M;
  machine.ram.fill(0);
  const loadOff = Number(BigInt(machine.meta.kernel.loadAddr) - RAM_BASE);
  machine.ram.set(machine.kernelBin, loadOff);
  machine.disk.fill(0);
  machine.disk.set(machine.pristineDisk, 0);
  M._eng_reset(0);
  M._eng_evt_clear();
  M._eng_out_clear();
  M._eng_dirty_clear();
  M._eng_ddisk_clear();
  M._eng_input_clear();
  M._eng_bp_clear();
  M._eng_watch_clear();
  M._eng_trap_filter_clear();
  session.outputLen = 0;
  session.events = [];
  session.eventsDroppedBefore = 0n;
  session.inputEvents = [];
  session.checkpoints = [];
  session.checkpointId = 1;
  session.lastCheckpointCycle = -1n;
  session.furthestCycle = 0n;
  session.furthestAttempts = 0n;
  session.furthestRetired = 0n;
  session.browsing = false;
  session.paused = true;
  session.previousStopCpu = null;
  session.lastCpuRaw = null;
  session.lastStop = null;
  machine.procGenerations.fill(0);
  machine.procLastPid.fill(0);
  session.eventSeq = 1n;
}

// ------------------------------------------------------------------ memory access

function inRam(pa, len = 1n) {
  const p = BigInt(pa), l = BigInt(len);
  return p >= RAM_BASE && p <= PHYSTOP && p - RAM_BASE <= BigInt(machine.ramSize) - l;
}
function readPhys(pa, size) {
  const p = BigInt(pa);
  if (!inRam(p, BigInt(size))) return 0n;
  const off = Number(p - RAM_BASE);
  const dv = machine.dv;
  let v = 0n;
  for (let i = 0; i < size; i++) v |= BigInt(machine.ram[off + i]) << BigInt(8 * i);
  return v;
}
function readPhysBytes(pa, len) {
  const p = BigInt(pa), l = Math.min(Number(len), 1 << 20);
  if (!inRam(p, BigInt(l))) return null;
  return machine.ram.slice(Number(p - RAM_BASE), Number(p - RAM_BASE) + l);
}
function readCString(pa, max = 256) {
  const p = BigInt(pa);
  if (!inRam(p, 1n)) return "";
  const off = Number(p - RAM_BASE);
  let s = "";
  for (let i = 0; i < max && off + i < machine.ram.length; i++) {
    const c = machine.ram[off + i];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}
function readDiskU32(off) {
  if (off < 0 || off + 4 > machine.diskView.length) return 0;
  return (machine.diskView[off] | (machine.diskView[off + 1] << 8) | (machine.diskView[off + 2] << 16) | (machine.diskView[off + 3] << 24)) >>> 0;
}

// ------------------------------------------------------------------ CPU / public state

function readRawU64(ptr, idx = 0) {
  return machine.dv.getBigUint64(ptr + idx * 8, true);
}

function readCpu() {
  const rp = machine.regsPtr;
  const regs = [];
  for (let i = 0; i < 32; i++) regs.push(readRawU64(rp, i));
  const c = (i) => readRawU64(rp, 32 + i);
  return {
    regs,
    pc: c(0), priv: Number(c(1)), cycles: c(2), retired: c(3), attempts: c(4),
    sstatus: c(5), sie: c(6), stvec: c(7), sscratch: c(8), sepc: c(9),
    scause: c(10), stval: c(11), satp: c(12), stimecmp: c(13),
    mstatus: c(14), mepc: c(15), mcause: c(16), mtval: c(17), mtvec: c(18),
    medeleg: c(19), mideleg: c(20), mie: c(21), mip: c(22),
    mcounteren: c(23), menvcfg: c(24), pmpaddr0: c(25), pmpcfg0: c(26),
    misa: c(27), mhartid: c(28), reserveAddr: c(29), reserveValid: c(30),
    evtSeq: c(31), timerPending: c(32), plicBest: c(33),
    inputHead: c(34), inputTail: c(35),
  };
}

function readStopInfo() {
  const sp = machine.stopPtr;
  return {
    reason: Number(readRawU64(sp, 0)),
    arg0: readRawU64(sp, 1),
    arg1: readRawU64(sp, 2),
    arg2: readRawU64(sp, 3),
    cycles: readRawU64(sp, 4),
    retired: readRawU64(sp, 5),
    attempts: readRawU64(sp, 6),
    pc: readRawU64(sp, 7),
    priv: Number(readRawU64(sp, 8)),
    flags: readRawU64(sp, 9),
    pa: readRawU64(sp, 10),
  };
}

function positionObject(cpu) {
  return {
    cycles: hx(cpu.cycles),
    time: hx(cpu.cycles),
    retired: hx(cpu.retired),
    attempts: hx(cpu.attempts),
    eventSeq: hx(cpu.evtSeq),
  };
}

function syncFurthest(cpu) {
  if (cpu.cycles > session.furthestCycle) session.furthestCycle = cpu.cycles;
  if (cpu.attempts > session.furthestAttempts) session.furthestAttempts = cpu.attempts;
  if (cpu.retired > session.furthestRetired) session.furthestRetired = cpu.retired;
}

function markBrowsingIfNeeded(cpu) {
  session.browsing = cpu.cycles < session.furthestCycle;
  return session.browsing;
}

function setConfig(cfg) {
  if (!session.loaded) {
    if (cfg?.checkpointInterval !== undefined) session.config.checkpointInterval = toBig(cfg.checkpointInterval, 5_000_000n);
    if (cfg?.maxCheckpoints !== undefined) session.config.maxCheckpoints = Math.max(1, Math.min(128, Number(cfg.maxCheckpoints)));
    return;
  }
  if (cfg?.checkpointInterval !== undefined) {
    session.config.checkpointInterval = toBig(cfg.checkpointInterval, session.config.checkpointInterval);
    session.checkpointInterval = session.config.checkpointInterval;
  }
  if (cfg?.maxCheckpoints !== undefined) {
    session.config.maxCheckpoints = Math.max(1, Math.min(128, Number(cfg.maxCheckpoints)));
    session.maxCheckpoints = session.config.maxCheckpoints;
    while (session.checkpoints.length > session.maxCheckpoints) dropOldestCheckpoint();
  }
}

// ------------------------------------------------------------------ events/output

function appendOutput(bytes) {
  if (!bytes.length) return;
  if (session.outputLen + bytes.length > session.outputMax) {
    // Bound guest-derived output; keep the tail and mark overflow.
    const keep = Math.max(0, session.outputMax - bytes.length);
    if (session.outputLen > keep) {
      session.output.copyWithin(0, session.outputLen - keep, session.outputLen);
      session.outputLen = keep;
    }
  }
  if (session.outputLen + bytes.length > session.output.length) {
    let cap = session.output.length;
    while (cap < session.outputLen + bytes.length) cap *= 2;
    cap = Math.min(cap, session.outputMax);
    const next = new Uint8Array(cap);
    next.set(session.output.subarray(0, session.outputLen), 0);
    session.output = next;
  }
  const room = Math.min(bytes.length, session.output.length - session.outputLen);
  session.output.set(bytes.subarray(0, room), session.outputLen);
  session.outputLen += room;
}

function outputBytes() {
  return session.output.subarray(0, session.outputLen);
}

function truncateOutput(len) {
  const l = Number(len);
  session.outputLen = Math.max(0, Math.min(session.outputLen, l));
}

function drainEngineOutput({ streaming = true, compareFrom = null, replayOut = null } = {}) {
  const len = machine.M._eng_out_len() >>> 0;
  if (!len) return;
  const bytes = new Uint8Array(machine.M.HEAPU8.buffer, machine.outPtr, len).slice();
  machine.M._eng_out_clear();
  if (replayOut) {
    // During replay we compare bytes with the recorded future instead of
    // emitting duplicate terminal output.
    const start = compareFrom;
    const expected = session.output;
    for (let i = 0; i < bytes.length; i++) {
      const idx = start + replayOut.length + i;
      if (idx < session.outputLen && expected[idx] !== bytes[i]) {
        return { divergence: { component: "output", offset: idx, expected: expected[idx], actual: bytes[i] } };
      }
    }
    replayOut.push(...bytes);
    return null;
  }
  appendOutput(bytes);
  if (streaming) {
    post({
      type: "output",
      generation: session.generation,
      buildId: session.buildId,
      bytesHex: hexBytes(bytes),
      position: positionObject(readCpu()),
    });
  }
  return null;
}

function decodeEvent(raw) {
  const kindCode = raw.kind;
  const kind = EVENT[kindCode] || `event_${kindCode}`;
  const rec = {
    seq: raw.seq,
    kind,
    kindCode,
    flags: raw.flags,
    before: raw.before,
    after: raw.after,
    pc: raw.pc,
    a: raw.a,
    b: raw.b,
    c: raw.c,
  };
  if (kind === "trap") {
    rec.interrupt = (raw.flags & 1) !== 0;
    rec.fromPriv = (raw.flags >> 8) & 3;
    rec.toPriv = (raw.flags >> 12) & 3;
    rec.cause = raw.a;
    rec.code = Number(raw.a & 0x3fn);
    rec.tval = raw.b;
    rec.oldPc = raw.c;
    rec.description = rec.interrupt ? (IRQ_NAMES[rec.code] || `interrupt ${rec.code}`) : (CAUSES[rec.code] || `exception ${rec.code}`);
  } else if (kind === "uart_tx" || kind === "uart_rx") {
    rec.byte = Number(raw.a & 0xffn);
    rec.char = String.fromCharCode(rec.byte);
  } else if (kind === "ecall") {
    const num = Number(raw.a);
    rec.priv = raw.flags & 3;
    rec.syscall = num;
    rec.syscallName = machine.meta.syscalls[String(num)] || `unknown(${num})`;
    rec.args = [raw.b, raw.c];
  } else if (kind === "ecall_args") {
    rec.args = [raw.a, raw.b, raw.c];
  } else if (kind === "trap_return") {
    rec.toPriv = Number(raw.a);
    rec.target = raw.b;
  } else if (kind === "watch") {
    rec.size = raw.flags & 0xff;
    rec.origin = (raw.flags >> 8) & 1 ? "DMA" : "CPU";
    rec.space = (raw.flags >> 9) & 3 ? "virtual" : "physical";
    rec.address = raw.a;
    rec.oldBytes = raw.b;
    rec.newBytes = raw.c;
  } else if (kind === "disk_req" || kind === "disk_done") {
    rec.type = raw.flags & 0xff;
    rec.direction = rec.type === 0 ? "read" : (rec.type === 1 ? "write" : "other");
    if (kind === "disk_req") {
      rec.sector = raw.a;
      rec.length = raw.b;
      rec.dmaAddr = raw.c;
      rec.block = raw.a / 2n;
    } else {
      rec.headIndex = raw.a;
      rec.sector = raw.b;
      rec.length = raw.c;
      rec.block = raw.b / 2n;
    }
  } else if (kind === "breakpoint") {
    rec.priv = raw.flags & 3;
    rec.address = raw.a;
  } else if (kind === "idle") {
    rec.noEvent = (raw.flags & 1) !== 0;
  } else if (kind === "reset") {
    rec.reset = true;
  }
  return rec;
}

function drainEngineEvents({ replay = false, replayEvents = null } = {}) {
  const count = machine.M._eng_evt_count() >>> 0;
  if (!count) return null;
  const evtBytes = 64;
  const base = machine.evtPtr;
  const list = [];
  for (let i = 0; i < count; i++) {
    const p = base + i * evtBytes;
    const dv = machine.dv;
    const raw = {
      seq: dv.getBigUint64(p + 0, true),
      kind: dv.getUint32(p + 8, true),
      flags: dv.getUint32(p + 12, true),
      before: dv.getBigUint64(p + 16, true),
      after: dv.getBigUint64(p + 24, true),
      pc: dv.getBigUint64(p + 32, true),
      a: dv.getBigUint64(p + 40, true),
      b: dv.getBigUint64(p + 48, true),
      c: dv.getBigUint64(p + 56, true),
    };
    list.push(raw);
  }
  machine.M._eng_evt_clear();
  const decoded = [];
  let lastEcall = null;
  for (const raw of list) {
    if (raw.kind === 16 && lastEcall && lastEcall.pc === raw.pc && lastEcall.before === raw.before) {
      lastEcall.args.push(raw.a, raw.b, raw.c);
      continue;
    }
    const rec = decodeEvent(raw);
    if (rec.kind === "ecall") lastEcall = rec;
    else lastEcall = null;
    decoded.push(rec);
  }
  if (replay) {
    for (const rec of decoded) {
      const expected = replayEvents?.get(rec.seq.toString());
      if (expected) {
        if (expected.kind !== rec.kind || expected.before !== rec.before || expected.after !== rec.after || expected.pc !== rec.pc || expected.a !== rec.a || expected.b !== rec.b || expected.c !== rec.c) {
          return { divergence: { component: "events", seq: hx(rec.seq), expected: eventToPortable(expected), actual: eventToPortable(rec) } };
        }
      }
    }
  } else {
    for (const rec of decoded) {
      session.events.push(rec);
      if (rec.seq > session.eventSeq) session.eventSeq = rec.seq;
    }
    if (session.events.length > session.eventsMax) {
      const drop = session.events.length - session.eventsMax;
      for (let i = 0; i < drop; i++) session.eventsDroppedBefore = session.events[i].seq;
      session.events.splice(0, drop);
    }
  }
  return { events: decoded, divergence: null };
}

function eventToPortable(rec) {
  const o = { seq: hx(rec.seq), kind: rec.kind, kindCode: rec.kindCode, flags: rec.flags, before: hx(rec.before), after: hx(rec.after), pc: hx(rec.pc) };
  if (rec.kind === "trap") {
    Object.assign(o, {
      interrupt: rec.interrupt, fromPriv: rec.fromPriv, toPriv: rec.toPriv,
      cause: hx(rec.cause), code: rec.code, tval: hx(rec.tval), oldPc: hx(rec.oldPc), description: rec.description,
    });
  } else if (rec.kind === "uart_tx" || rec.kind === "uart_rx") {
    o.byte = rec.byte; o.char = rec.char;
  } else if (rec.kind === "ecall") {
    o.priv = rec.priv; o.syscall = rec.syscall; o.syscallName = rec.syscallName; o.args = rec.args.map(hx);
  } else if (rec.kind === "trap_return") {
    o.toPriv = rec.toPriv; o.target = hx(rec.target);
  } else if (rec.kind === "watch") {
    o.size = rec.size; o.origin = rec.origin; o.space = rec.space; o.address = hx(rec.address); o.oldBytes = hx(rec.oldBytes); o.newBytes = hx(rec.newBytes);
  } else if (rec.kind === "disk_req" || rec.kind === "disk_done") {
    Object.assign(o, { type: rec.type, direction: rec.direction });
    if (rec.kind === "disk_req") { o.sector = hx(rec.sector); o.length = hx(rec.length); o.dmaAddr = hx(rec.dmaAddr); o.block = hx(rec.block); }
    else { o.headIndex = hx(rec.headIndex); o.sector = hx(rec.sector); o.length = hx(rec.length); o.block = hx(rec.block); }
  } else if (rec.kind === "breakpoint") {
    o.priv = rec.priv; o.address = hx(rec.address);
  } else if (rec.kind === "idle") {
    o.noEvent = rec.noEvent;
  } else {
    o.a = hx(rec.a); o.b = hx(rec.b); o.c = hx(rec.c);
  }
  return o;
}

function publicEvents({ sinceSeq = null, beforeSeq = null, limit = 500, eventKind = null } = {}) {
  let ev = session.events;
  if (sinceSeq !== null) {
    const s = toBig(sinceSeq);
    ev = ev.filter((e) => e.seq > s);
  }
  if (beforeSeq !== null) {
    const b = toBig(beforeSeq);
    ev = ev.filter((e) => e.seq < b);
  }
  if (eventKind) ev = ev.filter((e) => e.kind === eventKind);
  const total = ev.length;
  if (ev.length > limit) ev = ev.slice(Math.max(0, ev.length - limit));
  return {
    events: ev.map(eventToPortable),
    total,
    retainedRange: {
      firstSeq: session.events.length ? hx(session.events[0].seq) : null,
      lastSeq: session.events.length ? hx(session.events[session.events.length - 1].seq) : null,
      droppedBefore: hx(session.eventsDroppedBefore),
    },
  };
}

// ------------------------------------------------------------------ checkpoints/history

function engineStateSnapshot() {
  const M = machine.M;
  M._eng_state_save();
  const len = M._eng_state_size() >>> 0;
  const ptr = M._eng_state_ptr() >>> 0;
  return new Uint8Array(M.HEAPU8.buffer, ptr, len).slice();
}

function engineStateRestore(bytes) {
  const M = machine.M;
  const ptr = M._eng_state_ptr() >>> 0;
  // Engine state buffer cap is 64 KiB; saved length is bounded by that.
  if (bytes.length > 65536) throw new Error("state snapshot too large");
  M.HEAPU8.set(bytes, ptr);
  M._eng_state_load();
}

function dirtyPageIndices() {
  const ptr = machine.dirtyPtr;
  const size = machine.M._eng_dirty_size() >>> 0;
  const bits = machine.ram.subarray ? new Uint8Array(machine.M.HEAPU8.buffer, ptr, size) : new Uint8Array(0);
  const pages = [];
  for (let byte = 0; byte < size; byte++) {
    let b = bits[byte];
    while (b) {
      const bit = (b & -b);
      const idx = (byte << 3) + (31 - Math.clz32(bit));
      pages.push(idx);
      b &= b - 1;
    }
  }
  return pages;
}

function diskDirtyAny() {
  const ptr = machine.ddiskPtr;
  const size = machine.M._eng_ddisk_size() >>> 0;
  for (let i = 0; i < size; i++) if (machine.M.HEAPU8[ptr + i]) return true;
  return false;
}

function diskBytesCopy() {
  return machine.disk.slice();
}

function takeCheckpoint({ force = false } = {}) {
  if (!session.loaded) return null;
  const cpu = readCpu();
  if (session.checkpoints.length) {
    const last = session.checkpoints[session.checkpoints.length - 1];
    if (last.cycles === cpu.cycles) return last;
  }
  const state = engineStateSnapshot();
  const pages = dirtyPageIndices();
  const patch = new Map();
  for (const pg of pages) {
    const start = pg * 4096;
    patch.set(pg, machine.ram.slice(start, start + 4096));
  }
  let disk;
  const dDirty = diskDirtyAny();
  if (dDirty) {
    disk = diskBytesCopy();
  } else {
    const last = session.checkpoints.length ? session.checkpoints[session.checkpoints.length - 1] : null;
    disk = last ? last.disk : session.diskBaseline || (session.diskBaseline = diskBytesCopy());
  }
  machine.M._eng_dirty_clear();
  machine.M._eng_ddisk_clear();
  const cp = {
    id: session.checkpointId++,
    cycles: cpu.cycles,
    retired: cpu.retired,
    attempts: cpu.attempts,
    state,
    patch,
    disk,
    diskCopy: dDirty,
    inputCount: session.inputEvents.length,
    outputLength: session.outputLen,
    eventSeq: cpu.evtSeq,
    eventIndex: session.events.length,
    createdAt: Date.now(),
  };
  session.checkpoints.push(cp);
  session.lastCheckpointCycle = cpu.cycles;
  while (session.checkpoints.length > session.maxCheckpoints) dropOldestCheckpoint();
  return cp;
}

function dropOldestCheckpoint() {
  if (session.checkpoints.length <= 1) return;
  const oldest = session.checkpoints.shift();
  const next = session.checkpoints[0];
  // Merge oldest's delta into next so next remains a valid delta from the
  // preceding retained checkpoint (or from the pristine baseline).
  if (oldest.patch && oldest.patch.size) {
    const merged = new Map(oldest.patch);
    for (const [k, v] of next.patch) merged.set(k, v);
    next.patch = merged;
  }
  if (oldest.diskCopy && next.disk !== oldest.disk && next.diskCopy === false) {
    // next shares disk image from before; oldest had a newer copy captured
    // at oldest position; next state has its own disk reference so no merge
    // is needed beyond retaining next.disk.  If next has no own copy but
    // points to oldest.disk, it is already correct for next (same bytes at
    // next unless disk changed while next was created).
  }
}

function restorePristineRam() {
  machine.ram.fill(0);
  const loadOff = Number(BigInt(machine.meta.kernel.loadAddr) - RAM_BASE);
  machine.ram.set(machine.kernelBin, loadOff);
}

function restoreCheckpoint(cp) {
  const M = machine.M;
  restorePristineRam();
  // Find cp's position in retained list and apply patches in order from the
  // oldest retained checkpoint (whose patch is relative to pristine).
  const idx = session.checkpoints.indexOf(cp);
  if (idx < 0) return false;
  for (let i = 0; i <= idx; i++) {
    for (const [pg, bytes] of session.checkpoints[i].patch) {
      machine.ram.set(bytes, pg * 4096);
    }
  }
  machine.disk.set(cp.disk, 0);
  engineStateRestore(cp.state);
  M._eng_dirty_clear();
  M._eng_ddisk_clear();
  M._eng_out_clear();
  M._eng_evt_clear();
  session.lastCheckpointCycle = cp.cycles;
  return true;
}

function restoreBaseline() {
  installPristineMachine();
  const M = machine.M;
  // keep worker-level future history? Caller decides.
  M._eng_evt_clear();
  M._eng_out_clear();
  M._eng_dirty_clear();
  M._eng_ddisk_clear();
  session.outputLen = 0;
}

function checkpointInfo() {
  const cps = session.checkpoints;
  const current = session.M ? readCpu() : null;
  return {
    retained: cps.map((c) => ({
      id: c.id,
      cycles: hx(c.cycles),
      attempts: hx(c.attempts),
      retired: hx(c.retired),
      eventSeq: hx(c.eventSeq),
      outputLength: c.outputLength,
      patchPages: c.patch.size,
      hasDiskCopy: !!c.diskCopy,
      inputCount: c.inputCount,
    })),
    maxCheckpoints: session.maxCheckpoints,
    interval: hx(session.checkpointInterval),
    retainedRange: cps.length ? { from: hx(cps[0].cycles), to: hx(cps[cps.length - 1].cycles) } : { from: "0x0", to: "0x0" },
    current: current ? hx(current.cycles) : "0x0",
    furthest: hx(session.furthestCycle),
    browsing: session.browsing,
    replayCostHint: current && cps.length ? hx(current.cycles - cps[cps.length - 1].cycles) : "0x0",
    eventsRetained: {
      firstSeq: session.events.length ? hx(session.events[0].seq) : null,
      lastSeq: session.events.length ? hx(session.events[session.events.length - 1].seq) : null,
      droppedBefore: hx(session.eventsDroppedBefore),
    },
    inputEvents: session.inputEvents.length,
    outputBytes: session.outputLen,
  };
}

function copyDiskIntoEngine(bytes) {
  if (bytes.length !== machine.disk.length) throw new Error("disk branch size mismatch");
  machine.disk.set(bytes, 0);
  machine.M._eng_ddisk_clear();
}

// ------------------------------------------------------------------ source resolution

function kernelAddrForPc(pc, priv) {
  const abi = machine.meta.abi;
  const tramp = BigInt(abi.trampoline);
  if (pc >= TRAMPOLINE && pc < TRAMPOLINE + 4096n) {
    return { image: "trampoline", physicalPc: tramp + (pc - TRAMPOLINE), kernel: true };
  }
  if (priv !== 0 && pc >= RAM_BASE && pc < PHYSTOP) {
    return { image: "kernel", physicalPc: pc, kernel: true };
  }
  return null;
}

function findUserImageByPc(pc) {
  for (const [name, img] of Object.entries(machine.meta.userImages)) {
    if (img.segments?.some((s) => BigInt(s.vaddr) <= pc && pc < BigInt(s.vaddr) + BigInt(s.memsz)))
      return name;
  }
  return null;
}

function currentProcInfoForCpu(cpu) {
  try {
    const procs = decodeProcesses(cpu);
    const cur = procs.active.find((p) => p.ownedByHart0);
    return cur || null;
  } catch {
    return null;
  }
}

function resolvePc(pc, cpu, procHint = null) {
  const priv = cpu ? cpu.priv : 1;
  let imageKind = "unknown";
  let imageName = null;
  let metaImg = null;
  let lookupPc = pc;
  let loadAddr = 0n;
  let note = null;

  const kAddr = kernelAddrForPc(pc, priv);
  if (kAddr) {
    metaImg = machine.meta.kernel;
    lookupPc = kAddr.physicalPc;
    imageKind = kAddr.image;
    imageName = kAddr.image;
    loadAddr = BigInt(metaImg.loadAddr || 0);
    if (kAddr.image === "trampoline") note = "high trampoline alias -> physical trampoline page";
  } else if (priv === 0 || (cpu && (cpu.satp >> 60n) === 8n && pc < MAXVA)) {
    const proc = procHint || (cpu ? currentProcInfoForCpu(cpu) : null);
    const candidate = proc?.name || findUserImageByPc(pc);
    if (candidate && machine.meta.userImages[candidate]) {
      metaImg = machine.meta.userImages[candidate];
      imageKind = "user";
      imageName = candidate;
      lookupPc = pc;
      loadAddr = 0n;
    }
  }
  if (!metaImg && pc >= RAM_BASE && pc < PHYSTOP) {
    metaImg = machine.meta.kernel;
    lookupPc = pc;
    imageKind = "kernel";
    imageName = "kernel";
    loadAddr = BigInt(metaImg.loadAddr || 0);
  }
  if (!metaImg) {
    return {
      pc: hx(pc), image: { kind: "unknown", name: null, note: "image could not be identified; showing raw address" },
      line: null, disasm: null, instructionBytes: null,
    };
  }
  const key = hx(lookupPc);
  const dis = metaImg.disasm?.[key] || null;
  const ranges = metaImg.line_ranges || [];
  // Binary search ranges by start.
  let lo = 0, hi = ranges.length - 1, line = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (lookupPc < BigInt(r.start)) hi = mid - 1;
    else if (lookupPc >= BigInt(r.end)) lo = mid + 1;
    else { line = r; break; }
  }
  let disasm = null;
  if (dis) {
    const bytesHex = dis[0];
    const asm = dis[1];
    const parts = asm.split(/\s+/);
    const mnemonic = parts[0] || "";
    const operands = parts.slice(1).join(" ");
    const len = bytesHex.length / 2;
    const nextPc = lookupPc + BigInt(len);
    let target = dis[2] ? toBig(dis[2]) : null;
    if (!target && /^(beq|bne|blt|bge|bltu|bgeu|beqz|bnez|blez|bgez|bltz|bgtz|bgt|ble|bgtu|bleu|j|jal)$/.test(mnemonic)) {
      const m = operands.match(/(?:^|,\s*)([0-9a-f]{4,16})\b/);
      if (m) target = BigInt("0x" + m[1]);
    }
    disasm = {
      bytesHex, mnemonic, operands, asm, length: len,
      nextPc: hx(nextPc),
      target: target !== null ? hx(target) : null,
      branch: /^(beq|bne|blt|bge|bltu|bgeu|beqz|bnez|blez|bgez|bltz|bgtz|j|jal|jalr|jr|ret)$/.test(mnemonic),
    };
  } else {
    // Fall back to raw bytes from the active guest memory.
    let bytesHex = null;
    try {
      const b = readGuestBytesReadOnly(pc, 4, cpu, procHint);
      if (b) bytesHex = hexBytes(b);
    } catch {}
    disasm = { bytesHex, raw: true, length: bytesHex ? bytesHex.length / 2 : null, asm: bytesHex ? "raw " + bytesHex : "unavailable" };
  }
  return {
    pc: hx(pc),
    lookupPc: hx(lookupPc),
    image: {
      kind: imageKind, name: imageName, path: metaImg.path || (imageKind === "kernel" ? "kernel/kernel" : null),
      digest: metaImg.digest || metaImg.elfDigest || null, loadAddr: hx(loadAddr), note,
    },
    line: line ? {
      file: line.file, line: line.line, start: hx(BigInt(line.start)), end: hx(BigInt(line.end)),
      text: lineText(line.file, line.line),
    } : null,
    disasm,
  };
}

function lineText(file, lineNo) {
  const src = machine.meta.sources[file];
  if (!src) return null;
  const lines = src.split("\n");
  return lineNo >= 1 && lineNo <= lines.length ? lines[lineNo - 1] : null;
}

// ------------------------------------------------------------------ decoding xv6 structures

function sym(name) {
  return machine.meta.kernel.symbols[name] || null;
}
function symAddr(name) {
  const s = sym(name);
  return s ? BigInt(s.addr) : null;
}
function struct(name) {
  return machine.meta.kernel.structs[name] || null;
}
function memberOff(structName, field) {
  const st = struct(structName);
  if (!st) return null;
  const m = st.members.find((x) => x.name === field);
  return m ? BigInt(m.offset) : null;
}
function readStruct64(basePa, structName, fieldName) {
  const off = memberOff(structName, fieldName);
  if (off === null) return 0n;
  return readPhys(basePa + off, 8);
}
function readStruct32(basePa, structName, fieldName) {
  const off = memberOff(structName, fieldName);
  if (off === null) return 0;
  return Number(readPhys(basePa + off, 4));
}
function readStruct16(basePa, structName, fieldName) {
  const off = memberOff(structName, fieldName);
  if (off === null) return 0;
  return Number(readPhys(basePa + off, 2));
}
function readStructU8(basePa, structName, fieldName) {
  const off = memberOff(structName, fieldName);
  if (off === null) return 0;
  return Number(readPhys(basePa + off, 1));
}
function readStructCString(basePa, structName, fieldName, max) {
  const off = memberOff(structName, fieldName);
  if (off === null) return "";
  return readCString(basePa + off, max);
}
function readStructFieldBytes(basePa, structName, fieldName, len) {
  const off = memberOff(structName, fieldName);
  if (off === null) return null;
  return readPhysBytes(basePa + off, len);
}

function decodeTrapframe(pa) {
  const st = struct("trapframe");
  if (!st || !pa || !inRam(pa, BigInt(st.size))) return null;
  const fields = {};
  for (const m of st.members) {
    const v = readPhys(pa + BigInt(m.offset), m.size === 8 ? 8 : Math.max(1, Math.min(8, m.size)));
    fields[m.name] = m.size === 8 ? hx(v) : Number(v);
  }
  const regs = {};
  for (const m of st.members) {
    if (["kernel_satp", "kernel_sp", "kernel_trap", "epc", "kernel_hartid"].includes(m.name)) continue;
    regs[m.name] = fields[m.name];
  }
  return {
    address: hx(pa),
    kernelSatp: fields.kernel_satp,
    kernelSp: fields.kernel_sp,
    kernelTrap: fields.kernel_trap,
    kernelHartid: fields.kernel_hartid,
    epc: fields.epc,
    epcNumber: hx(fields.epc),
    regs,
    raw: fields,
  };
}

function decodeContext(procAddr) {
  const st = struct("context");
  if (!st) return null;
  const out = {};
  for (const m of st.members) {
    out[m.name] = hx(readPhys(procAddr + BigInt(m.offset), 8));
  }
  return out;
}

function decodeProcesses(cpu = null) {
  const procSym = sym("proc");
  const st = struct("proc");
  if (!procSym || !st) throw new Error("proc metadata unavailable");
  const procAddr = BigInt(procSym.addr);
  const size = BigInt(st.size);
  const count = BigInt(procSym.size) / size;
  const cpusAddr = symAddr("cpus");
  let currentProcPtr = 0n;
  let cpuCtx = null;
  let cpuNNoff = 0, cpuIntena = 0;
  if (cpusAddr !== null) {
    currentProcPtr = readStruct64(cpusAddr, "cpu", "proc");
    cpuNNoff = readStruct32(cpusAddr, "cpu", "noff");
    cpuIntena = readStruct32(cpusAddr, "cpu", "intena");
    const stCtx = struct("context");
    if (stCtx) {
      const ctxOff = memberOff("cpu", "context");
      cpuCtx = {};
      for (const m of stCtx.members) cpuCtx[m.name] = hx(readPhys(cpusAddr + ctxOff + BigInt(m.offset), 8));
    }
  }
  const stateNames = machine.meta.kernel.enums.procstate || FDSTATE;
  const numToState = {};
  for (const [k, v] of Object.entries(stateNames)) numToState[v] = k;
  const slots = [];
  const active = [];
  for (let i = 0; i < Number(count); i++) {
    const addr = procAddr + BigInt(i) * size;
    const state = readStruct32(addr, "proc", "state");
    const pid = readStruct32(addr, "proc", "pid");
    if (state === 0) {
      if (machine.procLastPid[i] !== 0) machine.procLastPid[i] = 0;
      slots.push({ index: i, address: hx(addr), used: false, state: "UNUSED", stateCode: 0 });
      continue;
    }
    if (pid !== machine.procLastPid[i]) {
      machine.procGenerations[i]++;
      machine.procLastPid[i] = pid;
    }
    const name = readStructCString(addr, "proc", "name", 16);
    const parent = readStruct64(addr, "proc", "parent");
    const chan = readStruct64(addr, "proc", "chan");
    const kstack = readStruct64(addr, "proc", "kstack");
    const sz = readStruct64(addr, "proc", "sz");
    const pagetable = readStruct64(addr, "proc", "pagetable");
    const trapframePtr = readStruct64(addr, "proc", "trapframe");
    const ofiles = [];
    const ofileOff = memberOff("proc", "ofile");
    if (ofileOff !== null) {
      for (let fd = 0; fd < 16; fd++) {
        const ptr = readPhys(addr + ofileOff + BigInt(fd * 8), 8);
        ofiles.push({ fd, pointer: ptr ? hx(ptr) : null });
      }
    }
    const p = {
      index: i,
      address: hx(addr),
      used: true,
      state: numToState[state] || FDSTATE[state] || `state_${state}`,
      stateCode: state,
      pid,
      name,
      parent: parent ? hx(parent) : null,
      chan: chan ? hx(chan) : null,
      chanMeaning: chan ? "wait channel address (wakeup cause not inferred)" : null,
      killed: readStruct32(addr, "proc", "killed"),
      xstate: readStruct32(addr, "proc", "xstate"),
      kstack: hx(kstack),
      sz: hx(sz),
      pagetable: pagetable ? hx(pagetable) : null,
      trapframePointer: trapframePtr ? hx(trapframePtr) : null,
      trapframe: decodeTrapframe(trapframePtr),
      savedContext: decodeContext(addr),
      ofiles,
      cwd: readStruct64(addr, "proc", "cwd") ? hx(readStruct64(addr, "proc", "cwd")) : null,
      lockLocked: readStruct32(addr, "spinlock", "locked") !== 0,
      allocationGeneration: machine.procGenerations[i],
      ownedByHart0: addr === currentProcPtr,
      ownership: addr === currentProcPtr ? "RUNNING ON HART 0" : "not current on hart 0",
      transientHint: null,
    };
    slots.push(p);
    active.push(p);
  }
  return {
    readOnly: true,
    hart: 0,
    cpu: {
      currentProc: currentProcPtr ? hx(currentProcPtr) : null,
      noff: cpuNNoff,
      intena: cpuIntena,
      schedulerContext: cpuCtx,
    },
    slots,
    active,
    totalSlots: slots.length,
  };
}

// ------------------------------------------------------------------ page table walk (read-only)

function walkReadOnly(root, va, access = "read", privName = "S") {
  const abi = machine.meta.abi;
  // Accept an object with satp or a root page-table physical address.
  let satp, rootPa, source;
  if (root && typeof root === "object" && root.satp !== undefined) {
    satp = toBig(root.satp);
    rootPa = (satp & ((1n << 44n) - 1n)) << 12n;
    source = root.label || "explicit satp";
  } else if (root && typeof root === "object" && root.pagetable !== undefined) {
    rootPa = toBig(root.pagetable) & ~4095n;
    satp = (8n << 60n) | ((rootPa >> 12n) & ((1n << 44n) - 1n));
    source = root.label || "saved page table";
  } else if (root && typeof root === "object" && root.kind === "kernel") {
    const kpPtr = symAddr("kernel_pagetable") !== null ? readPhys(symAddr("kernel_pagetable"), 8) : 0n;
    rootPa = kpPtr & ~4095n;
    satp = (8n << 60n) | ((rootPa >> 12n) & ((1n << 44n) - 1n));
    source = "kernel_pagetable (saved global)";
  } else if (root && typeof root === "object" && root.kind === "process") {
    const procs = decodeProcesses(null);
    const p = root.procIndex !== undefined ? procs.slots[Number(root.procIndex)]
      : (root.pid !== undefined ? procs.active.find((x) => x.pid === Number(root.pid))
        : (procs.active.find((x) => x.ownedByHart0) || procs.active[0]));
    if (!p || !p.pagetable) throw new Error("process has no page table");
    rootPa = toBig(p.pagetable) & ~4095n;
    satp = (8n << 60n) | ((rootPa >> 12n) & ((1n << 44n) - 1n));
    source = `process slot ${p.index} (${p.name || "?"}) saved pagetable`;
  } else if (root && typeof root === "object" && root.kind === "active") {
    const cpu = readCpu();
    satp = cpu.satp;
    rootPa = (satp & ((1n << 44n) - 1n)) << 12n;
    source = "active satp";
  } else {
    rootPa = toBig(root);
    satp = (8n << 60n) | ((rootPa >> 12n) & ((1n << 44n) - 1n));
    source = "explicit root";
  }
  const priv = PRIV_VALUES[privName] ?? Number(privName) ?? 1;
  const cpu = readCpu();
  const mode = Number(satp >> 60n);
  const canonical = ((va >> 38n) === 0n || (va >> 38n) === 0x3ffffffn);
  const xv6MaxvaPolicy = va < MAXVA;
  const faults = {
    load: access === "write" ? 15 : 13,
    store: 15,
    exec: 12,
    fetch: 12,
  };
  const baseFault = access === "write" || access === "store" ? 15 : (access === "exec" || access === "fetch" ? 12 : 13);
  const result = {
    readOnly: true,
    label: "read-only software walk (not an observed hardware translation; A/D bits not modified)",
    source, satp: hx(satp), rootPa: hx(rootPa), rootPpn: hx(satp & ((1n << 44n) - 1n)),
    va: hx(va), access, priv: privName,
    canonical, xv6MaxvaPolicy,
    modeCode: mode, mode: mode === 8 ? "Sv39" : (mode === 0 ? "Bare" : `unsupported(${mode})`),
    levels: [],
    status: "fault", cause: baseFault, causeName: CAUSES[baseFault], pa: null,
    note: null,
  };
  if (priv === 3) {
    return { ...result, status: "ok", cause: 0, causeName: null, pa: hx(va), note: "M-mode physical addressing" };
  }
  if (mode === 0) {
    return { ...result, status: "ok", cause: 0, causeName: null, pa: hx(va), note: "Bare addressing (satp.mode=0)" };
  }
  if (mode !== 8) {
    return { ...result, cause: 1, causeName: CAUSES[1], note: "unsupported satp mode" };
  }
  if (!canonical) {
    return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: "noncanonical Sv39 virtual address (bits 63:39 differ from bit 38)" };
  }
  if (!xv6MaxvaPolicy) {
    result.note = "architecturally valid canonical address but outside xv6 MAXVA policy (1<<38)";
  }
  const vpns = [(va >> 30n) & 0x1ffn, (va >> 21n) & 0x1ffn, (va >> 12n) & 0x1ffn];
  let tablePa = rootPa;
  for (let level = 2; level >= 0; level--) {
    const vpn = vpns[2 - level];
    const pteAddr = tablePa + vpn * 8n;
    const pte = readPhys(pteAddr, 8);
    const flags = {
      V: !!(pte & 1n), R: !!(pte & 2n), W: !!(pte & 4n), X: !!(pte & 8n),
      U: !!(pte & 16n), G: !!(pte & 32n), A: !!(pte & 64n), D: !!(pte & 128n),
      RSW: Number((pte >> 8n) & 3n),
      PPN: (pte >> 10n) & ((1n << 44n) - 1n),
      reserved: (pte >> 54n) !== 0n,
    };
    const lvl = {
      level, vpnIndex: Number(vpn), pteAddr: hx(pteAddr), pte: hx(pte), flags: {
        V: flags.V, R: flags.R, W: flags.W, X: flags.X, U: flags.U, G: flags.G, A: flags.A, D: flags.D,
        reserved: flags.reserved,
      },
      ppn: hx(flags.PPN), ppnPa: hx(flags.PPN << 12n), rawFlags: hx(pte & 0x3ffn),
      nextTable: null, leaf: false, nextLeaf: null,
    };
    result.levels.push(lvl);
    if (flags.reserved) {
      lvl.error = "reserved PTE bits 63:54 are nonzero";
      return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: lvl.error };
    }
    if (!flags.V) {
      lvl.error = "V=0 (invalid PTE)";
      return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: `invalid PTE at level ${level}` };
    }
    const leaf = flags.R || flags.W || flags.X;
    if (!leaf) {
      if (level === 0) {
        lvl.error = "level-0 PTE has no R/W/X bits";
        return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: lvl.error };
      }
      lvl.nextTable = hx(flags.PPN << 12n);
      tablePa = flags.PPN << 12n;
      continue;
    }
    lvl.leaf = true;
    result.leafLevel = level;
    result.pte = hx(pte);
    result.pteAddr = hx(pteAddr);
    result.pteFlags = lvl.flags;
    if (flags.W && !flags.R) {
      lvl.error = "W=1 with R=0 is a reserved/invalid encoding";
      return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: lvl.error };
    }
    if (level > 0) {
      const lowMask = (1n << BigInt(9 * level)) - 1n;
      if ((flags.PPN & lowMask) !== 0n) {
        lvl.error = `misaligned superpage: PPN low ${9 * level} bits are nonzero`;
        result.superpageAlignmentFault = true;
        return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: lvl.error };
      }
    }
    const u = flags.U;
    let allowed = false;
    if (access === "write" || access === "store") allowed = flags.W;
    else if (access === "exec" || access === "fetch") allowed = flags.X;
    else allowed = flags.R || (flags.X && !!(cpu.sstatus & (1n << 19n)));
    let permFault = false;
    if (priv === 0 && !u) { allowed = false; permFault = true; lvl.error = "U-mode access to a page without PTE_U"; }
    if (priv === 1) {
      if ((access === "exec" || access === "fetch") && u) { allowed = false; permFault = true; lvl.error = "S-mode instruction fetch from a U page"; }
      if (access !== "exec" && access !== "fetch" && u && !(cpu.sstatus & (1n << 18n))) {
        allowed = false; permFault = true; lvl.error = "S-mode access to a U page with sstatus.SUM=0";
      }
    }
    if (!allowed && !lvl.error) { permFault = true; lvl.error = `permission fault for ${access} at privileged mode ${privName}`; }
    if (!allowed) {
      result.permissionFault = permFault;
      return { ...result, cause: baseFault, causeName: CAUSES[baseFault], note: lvl.error };
    }
    const offMask = (1n << BigInt(12 + 9 * level)) - 1n;
    const pa = ((flags.PPN << 12n) & ~offMask) | (va & offMask);
    result.pa = hx(pa);
    result.physicalPage = hx(pa & ~4095n);
    result.offset = hx(va & 4095n);
    result.status = "ok";
    result.cause = 0;
    result.causeName = null;
    result.aBit = flags.A;
    result.dBit = flags.D;
    const adue = !!(cpu.menvcfg & (1n << 61n));
    result.adBehavior = {
      aMissing: !flags.A,
      dMissing: (access === "write" || access === "store") && !flags.D,
      adue,
      note: (!flags.A || ((access === "write" || access === "store") && !flags.D))
        ? (adue ? "hardware A/D update is enabled (menvcfg.ADUE=1); this read-only walk did not modify the PTE" : "A/D update would fault (ADUE=0)")
        : "A/D bits already set",
    };
    result.leaf = lvl;
    result.levels = result.levels;
    return result;
  }
  return { ...result, cause: baseFault, causeName: CAUSES[baseFault] };
}

function readGuestBytesReadOnly(va, len, cpu = null, procHint = null, privName = null) {
  const l = Math.min(Number(len), 4096);
  const out = new Uint8Array(l);
  const c = cpu || (machine.M ? readCpu() : null);
  const priv = privName || (c ? PRIV_NAMES[c.priv] : "S");
  const root = c ? { satp: c.satp, label: "active satp" } : { kind: "kernel" };
  for (let i = 0; i < l; i++) {
    const w = walkReadOnly(root, BigInt(va) + BigInt(i), "read", privName || priv);
    if (w.status !== "ok" || w.pa === null) return null;
    out[i] = Number(readPhys(BigInt(w.pa), 1) & 0xffn);
  }
  return out;
}

function readGuestBytesWithRoot(va, len, root, privName = "U") {
  const l = Math.min(Number(len), 4096);
  const out = new Uint8Array(l);
  const pageCache = new Map();
  for (let i = 0; i < l; i++) {
    const a = BigInt(va) + BigInt(i);
    const page = a >> 12n;
    let res = pageCache.get(page.toString());
    if (!res) {
      res = walkReadOnly(root, page << 12n, "read", privName);
      pageCache.set(page.toString(), res);
    }
    if (res.status !== "ok" || res.pa === null) return { fault: res, bytes: null, bytesHex: null };
    const pa = (BigInt(res.pa) & ~4095n) | (a & 4095n);
    out[i] = Number(readPhys(pa, 1) & 0xffn);
  }
  return { fault: null, bytes: out, bytesHex: hexBytes(out) };
}

// ------------------------------------------------------------------ files/devices inspection

function readInode(inum) {
  const st = struct("inode");
  const table = sym("itable");
  const itSt = struct("$itable");
  if (!st || !table || !itSt) return null;
  // The itable/itable global name may vary; try symbol names.
  const itSym = sym("itable") || sym("$itable");
  let base = null;
  if (itSym) base = BigInt(itSym.addr);
  else return null;
  const entriesSym = memberOff("$itable", "inode");
  if (entriesSym === null) return null;
  for (let i = 0; i < 50; i++) {
    const addr = base + entriesSym + BigInt(i) * BigInt(st.size);
    if (!inRam(addr, BigInt(st.size))) break;
    const valid = readStruct32(addr, "inode", "valid");
    if (!valid) continue;
    const ino = readStruct32(addr, "inode", "inum");
    if (ino !== Number(inum)) continue;
    return decodeInodeAt(addr);
  }
  return null;
}

function decodeInodeAt(addr) {
  const st = struct("inode");
  if (!st) return null;
  const addrs = [];
  const addrsOff = memberOff("inode", "addrs");
  if (addrsOff !== null) {
    for (let i = 0; i < 13; i++) addrs.push(Number(readPhys(addr + addrsOff + BigInt(i * 4), 4)));
  }
  const typeCode = readStruct16(addr, "inode", "type");
  return {
    address: hx(addr), dev: hx(readStruct32(addr, "inode", "dev")),
    inum: readStruct32(addr, "inode", "inum"), ref: readStruct32(addr, "inode", "ref"),
    valid: readStruct32(addr, "inode", "valid"), typeCode,
    type: FS_TYPES[typeCode] || `type_${typeCode}`,
    major: readStruct16(addr, "inode", "major"), minor: readStruct16(addr, "inode", "minor"),
    nlink: readStruct16(addr, "inode", "nlink"), size: readStruct32(addr, "inode", "size"),
    addrs,
    addrsHex: addrs.map((x) => "0x" + x.toString(16)),
  };
}

function decodeFileAt(addr) {
  const st = struct("file");
  if (!st) return null;
  const typeCode = readStruct32(addr, "file", "type");
  const ptr = (field) => readStruct64(addr, "file", field);
  const f = {
    address: hx(addr), typeCode, type: FILE_TYPES[typeCode] || `type_${typeCode}`,
    ref: readStruct32(addr, "file", "ref"),
    readable: !!readStructU8(addr, "file", "readable"),
    writable: !!readStructU8(addr, "file", "writable"),
    off: readStruct32(addr, "file", "off"),
    major: readStruct16(addr, "file", "major"), minor: readStruct16(addr, "file", "minor"),
    pipe: ptr("pipe") ? hx(ptr("pipe")) : null,
    inode: ptr("ip") ? hx(ptr("ip")) : null,
  };
  if (typeCode === 1 && ptr("pipe")) {
    const pp = ptr("pipe");
    const pst = struct("pipe");
    if (pst) {
      f.pipeInfo = {
        address: hx(pp),
        nread: readStruct32(pp, "pipe", "nread"),
        nwrite: readStruct32(pp, "pipe", "nwrite"),
        readopen: readStruct32(pp, "pipe", "readopen"),
        writeopen: readStruct32(pp, "pipe", "writeopen"),
        bufferedBytes: (readStruct32(pp, "pipe", "nwrite") - readStruct32(pp, "pipe", "nread")) >>> 0,
      };
    }
  }
  if (typeCode === 2 && ptr("ip")) f.inodeInfo = decodeInodeAt(ptr("ip"));
  if (typeCode === 3) f.device = f.major === 1 ? "console" : `device(${f.major},${f.minor})`;
  return f;
}

function decodeSuperblock() {
  const st = struct("superblock");
  if (!st) return null;
  const base = 1024n; // block 1, 1024-byte xv6 blocks
  const out = {};
  for (const m of st.members) {
    const v = Number(readDiskU32(Number(base) + m.offset));
    out[m.name] = v;
  }
  const valid = out.magic === 0x10203040;
  const diskBlocks = Math.floor(machine.diskView.length / 1024);
  const checks = {
    magic: out.magic === 0x10203040,
    sizeWithinDisk: out.size > 0 && out.size <= diskBlocks,
    nblocksWithinSize: out.nblocks > 0 && out.nblocks <= out.size,
    logStartInRange: out.logstart >= 2 && out.logstart + out.nlog <= out.nblocks,
    inodeStartInRange: out.inodestart >= out.logstart + out.nlog && out.inodestart + Math.ceil(out.ninodes / 8) <= out.nblocks,
    bitmapInRange: out.bmapstart >= 2 && out.bmapstart < out.nblocks,
  };
  return { raw: out, magicHex: hx(out.magic || 0), valid, checks, diskBlocks };
}

function decodeLogInfo() {
  const logSym = sym("log");
  const st = struct("log");
  if (!logSym || !st) return null;
  const base = BigInt(logSym.addr);
  if (!inRam(base, BigInt(st.size))) return null;
  const lhOff = memberOff("log", "lh");
  const lhSt = struct("logheader");
  const lhBase = lhOff !== null ? base + lhOff : base;
  const n = readStruct32(lhBase, "logheader", "n");
  const blocks = [];
  const blocksOff = memberOff("logheader", "block");
  if (blocksOff !== null) {
    for (let i = 0; i < Math.min(30, Math.max(0, n)); i++) blocks.push(Number(readPhys(lhBase + blocksOff + BigInt(i * 4), 4)));
  }
  return {
    address: hx(base),
    start: readStruct32(base, "log", "start"),
    size: readStruct32(base, "log", "size"),
    outstanding: readStruct32(base, "log", "outstanding"),
    committing: readStruct32(base, "log", "committing"),
    dev: readStruct32(base, "log", "dev"),
    headerN: n,
    headerBlocks: blocks,
    headerBlocksHex: blocks.map((x) => "0x" + x.toString(16)),
  };
}

function decodeBufferCache() {
  const bcSym = sym("bcache") || sym("$bcache");
  const st = struct("$bcache");
  const bufSt = struct("buf");
  if (!bcSym || !st || !bufSt) return [];
  const base = BigInt(bcSym.addr);
  const bufOff = memberOff("$bcache", "buf");
  if (bufOff === null) return [];
  const count = Math.floor((Number(st.size) - Number(bufOff)) / Number(bufSt.size));
  const out = [];
  for (let i = 0; i < count; i++) {
    const addr = base + BigInt(bufOff) + BigInt(i) * BigInt(bufSt.size);
    if (!inRam(addr, BigInt(bufSt.size))) break;
    const valid = readStruct32(addr, "buf", "valid");
    const refcnt = readStruct32(addr, "buf", "refcnt");
    const diskFlag = readStruct32(addr, "buf", "disk");
    if (!valid && !refcnt && !diskFlag) continue;
    out.push({
      index: i, address: hx(addr), valid: !!valid, diskIO: diskFlag,
      dev: readStruct32(addr, "buf", "dev"),
      blockno: readStruct32(addr, "buf", "blockno"),
      refcnt,
      lockLocked: readStruct32(addr, "spinlock", "locked") !== 0,
    });
  }
  return out;
}

function diskBlockBytes(blockNo, source = "durable") {
  const off = Number(blockNo) * 1024;
  if (off < 0 || off + 1024 > machine.diskView.length) return null;
  if (source === "durable") return machine.diskView.slice(off, off + 1024);
  if (source === "cached") {
    const bcSym = sym("bcache") || sym("$bcache");
    const bufSt = struct("buf");
    if (!bcSym || !bufSt) return null;
    const base = BigInt(bcSym.addr);
    const bufOff = memberOff("$bcache", "buf");
    const count = Math.floor((Number(struct("$bcache").size) - Number(bufOff)) / Number(bufSt.size));
    for (let i = 0; i < count; i++) {
      const addr = base + BigInt(bufOff) + BigInt(i) * BigInt(bufSt.size);
      if (!readStruct32(addr, "buf", "valid")) continue;
      if (readStruct32(addr, "buf", "blockno") === Number(blockNo)) {
        const dataOff = memberOff("buf", "data");
        const bytes = readPhysBytes(addr + dataOff, 1024);
        if (bytes) return bytes;
      }
    }
    return null;
  }
  return null;
}

function inspectFilesystem(opts = {}) {
  const cpu = readCpu();
  const procs = decodeProcesses(cpu);
  const cur = procs.active.find((p) => p.ownedByHart0) || null;
  const sb = decodeSuperblock();
  const log = decodeLogInfo();
  const buffers = decodeBufferCache();
  const fds = [];
  let cwd = null;
  if (cur) {
    const procAddr = BigInt(cur.address);
    for (const fd of cur.ofiles) {
      if (!fd.pointer) continue;
      const file = decodeFileAt(toBig(fd.pointer));
      fds.push({ fd: fd.fd, file });
    }
    cwd = readStruct64(procAddr, "proc", "cwd") ? decodeInodeAt(readStruct64(procAddr, "proc", "cwd")) : null;
    if (!cwd) cwd = null;
  }
  const blockViews = [];
  const requestedBlocks = [];
  if (opts.blockNo !== undefined) requestedBlocks.push(Number(opts.blockNo));
  if (log) for (const b of log.headerBlocks) requestedBlocks.push(b);
  for (const b of [...new Set(requestedBlocks)].slice(0, 16)) {
    const durable = diskBlockBytes(b, "durable");
    const cached = diskBlockBytes(b, "cached");
    const logged = log && log.headerBlocks.includes(b) ? cached : null;
    blockViews.push({
      blockNo: b,
      inRange: sb ? b >= 0 && b < sb.raw.size : false,
      durableHex: durable ? hexBytes(durable) : null,
      cachedHex: cached ? hexBytes(cached) : null,
      loggedHex: logged ? hexBytes(logged) : null,
      note: "cached, logged and durable bytes are shown separately; a console write does not imply a file data block write",
    });
  }
  return {
    readOnly: true,
    source: "on-disk fs.img and decoded kernel structures",
    superblock: sb,
    log,
    buffers,
    currentProcess: cur ? { index: cur.index, pid: cur.pid, name: cur.name, cwd } : null,
    fileDescriptors: fds,
    blockViews,
    note: "Console/device writes do not imply a file data block write.",
  };
}

function inspectDevices() {
  const M = machine.M;
  M._eng_snapshot_devices();
  const d = (i) => readRawU64(machine.devPtr, i);
  const dev = {
    uart: {
      ier: hx(d(0)), lcr: hx(d(1)), rxCount: Number(d(2)), txIrqPending: !!d(3),
      irqLine: !!d(4), txBytes: hx(d(5)), rxBytes: hx(d(6)), rxHead: hx(d(7)), rxTail: hx(d(8)),
    },
    plic: {
      pending: hx(d(9)), senable: hx(d(10)), threshold: hx(d(11)),
      priorityUart: hx(d(12)), priorityVirtio: hx(d(13)),
      claims: hx(d(14)), completions: hx(d(15)), bestIrq: Number(d(16)),
    },
    virtio: {
      magic: hx(d(17)), version: Number(d(18)), deviceId: Number(d(19)), vendorId: hx(d(20)),
      status: hx(d(21)), queueNum: Number(d(22)), queueReady: Number(d(23)),
      descAddr: hx(d(24)), availAddr: hx(d(25)), usedAddr: hx(d(26)),
      lastAvailIdx: Number(d(27)), lastUsedIdx: Number(d(28)),
      interruptStatus: hx(d(29)), notifications: hx(d(30)),
      txRequests: hx(d(31)), completedRequests: hx(d(32)), driverFeatures: hx(d(33)),
    },
    timer: {
      time: hx(d(37)), stimecmp: hx(d(36)), pending: !!d(35),
    },
    eventOrder: "all device traffic is presented in event sequence order in the timeline",
  };
  return { readOnly: true, snapshot: dev, events: publicEvents({ kind: null, limit: 50 }).events };
}

// ------------------------------------------------------------------ CPU/source inspection

const CSR_LAYOUT = {
  sstatus: ["sstatus", "SIE", "SPIE", "SPP", "SUM", "MXR", "UXL"],
  sie: ["sie", "SEIE", "STIE", "SSIE"],
  sip: ["sip", "SEIP", "STIP", "SSIP"],
  stvec: ["stvec", "mode", "base"],
  sepc: ["sepc"],
  scause: ["scause", "interrupt", "code", "name"],
  stval: ["stval"],
  satp: ["satp", "mode", "asid", "ppn", "rootPa"],
  stimecmp: ["stimecmp"],
  menvcfg: ["menvcfg", "STCE", "ADUE"],
  mstatus: ["mstatus", "MIE", "MPIE", "MPP", "SXL", "UXL"],
  medeleg: ["medeleg"],
  mideleg: ["mideleg"],
  mie: ["mie"],
  mip: ["mip"],
};

function decodeCsrs(cpu) {
  const st = cpu.sstatus;
  const ms = cpu.mstatus;
  const satp = cpu.satp;
  const sc = cpu.scause;
  const scInterrupt = (sc >> 63n) === 1n;
  const scCode = Number(sc & 0x3fn);
  return {
    sstatus: {
      raw: hx(st), SIE: !!(st & 2n), SPIE: !!(st & 32n), SPP: !!(st & 256n),
      SUM: !!(st & (1n << 18n)), MXR: !!(st & (1n << 19n)),
      UXL: Number((st >> 32n) & 3n), SD: !!(st & (1n << 63n)),
    },
    sie: { raw: hx(cpu.sie), SEIE: !!(cpu.sie & 512n), STIE: !!(cpu.sie & 32n), SSIE: !!(cpu.sie & 2n) },
    sip: { raw: hx(cpu.mip), SEIP: !!(cpu.plicBest), STIP: !!cpu.timerPending, SSIP: !!(cpu.mip & 2n) },
    stvec: { raw: hx(cpu.stvec), mode: Number(cpu.stvec & 3n), base: hx(cpu.stvec & ~3n) },
    sepc: { raw: hx(cpu.sepc) },
    scause: {
      raw: hx(sc), interrupt: scInterrupt, code: scCode,
      name: scInterrupt ? (IRQ_NAMES[scCode] || `interrupt ${scCode}`) : (CAUSES[scCode] || `exception ${scCode}`),
    },
    stval: { raw: hx(cpu.stval) },
    satp: {
      raw: hx(satp), modeCode: Number(satp >> 60n),
      mode: Number(satp >> 60n) === 8 ? "Sv39" : (Number(satp >> 60n) === 0 ? "Bare" : String(Number(satp >> 60n))),
      asid: Number((satp >> 44n) & 0xffffn),
      ppn: hx(satp & ((1n << 44n) - 1n)),
      rootPa: hx((satp & ((1n << 44n) - 1n)) << 12n),
    },
    stimecmp: { raw: hx(cpu.stimecmp), pending: !!cpu.timerPending },
    time: { raw: hx(cpu.cycles) },
    menvcfg: { raw: hx(cpu.menvcfg), STCE: !!(cpu.menvcfg & (1n << 63n)), ADUE: !!(cpu.menvcfg & (1n << 61n)) },
    mstatus: {
      raw: hx(ms), MIE: !!(ms & 8n), MPIE: !!(ms & 128n), MPP: Number((ms >> 11n) & 3n),
      SXL: Number((ms >> 34n) & 3n), UXL: Number((ms >> 32n) & 3n),
    },
    mepc: { raw: hx(cpu.mepc) }, mtvec: { raw: hx(cpu.mtvec) },
    mcause: { raw: hx(cpu.mcause) }, mtval: { raw: hx(cpu.mtval) },
    medeleg: { raw: hx(cpu.medeleg) }, mideleg: { raw: hx(cpu.mideleg) },
    mie: { raw: hx(cpu.mie) }, mip: { raw: hx(cpu.mip) },
    mcounteren: { raw: hx(cpu.mcounteren) },
    pmpaddr0: { raw: hx(cpu.pmpaddr0) }, pmpcfg0: { raw: hx(cpu.pmpcfg0) },
    misa: { raw: hx(cpu.misa) }, mhartid: Number(cpu.mhartid),
    sscratch: { raw: hx(cpu.sscratch) }, mscratch: { raw: "unavailable" },
  };
}

function cpuChanges(prev, now) {
  if (!prev) return { registers: [], csrs: [] };
  const changes = [];
  for (let i = 0; i < 32; i++) {
    if (prev.regs[i] !== now.regs[i]) changes.push({ name: REG_ABI[i], num: i, old: hx(prev.regs[i]), new: hx(now.regs[i]) });
  }
  const csrChanges = [];
  const fields = ["pc", "priv", "sstatus", "sie", "stvec", "sscratch", "sepc", "scause", "stval", "satp", "stimecmp", "mstatus", "mepc", "mcause", "mtval", "mtvec", "medeleg", "mideleg", "mie", "mip", "mcounterenv", "menvcfg", "cycles"];
  for (const f of fields) {
    if (prev[f] !== undefined && prev[f] !== now[f]) csrChanges.push({ field: f, old: typeof prev[f] === "bigint" ? hx(prev[f]) : prev[f], new: typeof now[f] === "bigint" ? hx(now[f]) : now[f] });
  }
  return { registers: changes, csrs: csrChanges };
}

function inspectCpu(opts = {}) {
  const cpu = readCpu();
  const proc = decodeProcesses(cpu).active.find((p) => p.ownedByHart0) || null;
  const instruction = resolvePc(cpu.pc, cpu, proc);
  const changes = cpuChanges(session.previousStopCpu, cpu);
  const trapframe = proc?.trapframe || null;
  return {
    readOnly: true,
    hart: 0,
    privilege: PRIV_NAMES[cpu.priv] || String(cpu.priv),
    privilegeCode: cpu.priv,
    pc: hx(cpu.pc),
    position: positionObject(cpu),
    registers: REG_ABI.map((abi, num) => ({
      num, abi, value: hx(cpu.regs[num]),
      old: session.previousStopCpu ? hx(session.previousStopCpu.regs[num]) : null,
      changed: session.previousStopCpu ? session.previousStopCpu.regs[num] !== cpu.regs[num] : false,
    })),
    changes,
    csrs: decodeCsrs(cpu),
    instruction,
    currentProcess: proc ? {
      index: proc.index, pid: proc.pid, name: proc.name, state: proc.state,
      trapframe, savedContext: proc.savedContext,
      trapframeNote: "saved user registers are in trapframe; live registers may be kernel state",
    } : null,
    stop: session.lastStop,
    reserve: { valid: !!cpu.reserveValid, address: hx(cpu.reserveAddr) },
    inputPending: Number(cpu.inputTail - cpu.inputHead),
    savedVsLive: {
      note: "Live registers are the current CPU state; the trapframe is the saved user context for the current process.",
      livePrivilege: PRIV_NAMES[cpu.priv] || String(cpu.priv),
      currentPc: hx(cpu.pc),
      trapframeEpPc: trapframe?.epc || null,
    },
  };
}

// ------------------------------------------------------------------ memory/disk inspect

function inspectMemory(opts = {}) {
  const kind = opts.memKind || opts.kind || "physical";
  if (kind === "disk") {
    const off = toNum(opts.offset ?? opts.address, 0);
    const len = Math.min(Math.max(0, toNum(opts.length, 256)), 4096);
    if (off < 0 || off + len > machine.diskView.length)
      return { readOnly: true, error: "disk range out of bounds", available: false };
    return {
      readOnly: true, kind: "disk", offset: "0x" + off.toString(16),
      bytesHex: hexBytes(machine.diskView.slice(off, off + len)),
      length: len, source: "live disposable virtio disk image",
      note: "raw disk bytes; cached/logged views are separate in Files & devices",
    };
  }
  if (kind === "virtual") {
    const va = toBig(opts.va ?? opts.address);
    const len = Math.min(Math.max(0, toNum(opts.length, 64)), 4096);
    const cpu0 = readCpu();
    let root = opts.root;
    let privName = opts.priv || "U";
    if (!root) {
      if (opts.rootKind === "kernel") root = { kind: "kernel" };
      else if (opts.rootKind === "process") root = { kind: "process", procIndex: opts.procIndex, pid: opts.pid };
      else root = { satp: cpu0.satp, label: "active satp" };
      if (!opts.priv) privName = opts.rootKind === "process" ? "U" : (opts.rootKind === "kernel" ? "S" : (PRIV_NAMES[cpu0.priv] || "S"));
    }
    const firstWalk = walkReadOnly(root, va, opts.access || "read", privName);
    if (firstWalk.status !== "ok") {
      return { readOnly: true, kind: "virtual", va: hx(va), length: len, readOnlyWalk: firstWalk, bytesHex: null, available: false };
    }
    const r = readGuestBytesWithRoot(va, len, root, privName);
    return {
      readOnly: true, kind: "virtual", va: hx(va), length: r.bytes ? r.bytes.length : 0,
      readOnlyWalk: firstWalk, bytesHex: r.bytesHex, available: !!r.bytesHex,
      note: "read-only walk; viewing bytes does not allocate lazy pages or update A/D",
    };
  }
  const pa = toBig(opts.pa ?? opts.address);
  const len = Math.min(Math.max(0, toNum(opts.length, 256)), 4096);
  const bytes = readPhysBytes(pa, len);
  return {
    readOnly: true, kind: "physical", pa: hx(pa), length: len,
    bytesHex: bytes ? hexBytes(bytes) : null, available: !!bytes,
    note: bytes ? null : "address outside the 128 MiB RAM range (device registers are inspected via device snapshot)",
  };
}

function inspectWalk(opts = {}) {
  let va = toBig(opts.va ?? opts.address);
  let root = opts.root;
  const cpu = readCpu();
  if (!root) root = opts.rootKind === "kernel" ? { kind: "kernel" } : (opts.rootKind === "process" ? { kind: "process", procIndex: opts.procIndex, pid: opts.pid } : { kind: "active" });
  const access = opts.access || "read";
  const privName = opts.priv || (opts.rootKind === "process" ? "U" : (opts.rootKind === "kernel" ? "S" : PRIV_NAMES[cpu.priv]));
  const walk = walkReadOnly(root, va, access, privName);
  return { readOnly: true, walk };
}

// ------------------------------------------------------------------ engine control

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

async function drainBatch({ streaming = true } = {}) {
  const outDiv = drainEngineOutput({ streaming });
  if (outDiv) return outDiv;
  const evRes = drainEngineEvents();
  if (evRes?.divergence) return evRes;
  return null;
}

async function runEngine(opts = {}) {
  const budget = toBig(opts.budget ?? 50_000_000n);
  const untilOutput = opts.untilOutput !== undefined ? String(opts.untilOutput) : null;
  const outputSearchFrom = untilOutput !== null ? session.outputLen : 0;
  const maxBatches = opts.maxBatches ? Number(opts.maxBatches) : null;
  let consumedAttempts = 0n;
  let batches = 0;
  let reason = "budget";
  let detail = null;
  const beforeCpu = readCpu();
  session.paused = false;
  control.running = true;
  control.abort = false;
  control.pauseRequested = false;
  control.activeRequest = control.activeRequest || null;
  if (session.lastStop?.reason === "breakpoint" && machine.M) {
    const c0 = readCpu();
    if (hx(c0.pc) === session.lastStop.pc) machine.M._eng_bp_skip_once();
  }
  try {
    while (consumedAttempts < budget) {
      if (control.abort) { reason = "aborted"; break; }
      if (control.pauseRequested) {
        control.pauseRequested = false;
        reason = "user";
        detail = "Pause requested";
        break;
      }
      const remaining = budget - consumedAttempts;
      const batch = remaining < 250000n ? remaining : 250000n;
      const cpuBefore = readCpu();
      const r = machine.M._eng_run(batch);
      const cpuAfter = readCpu();
      const deltaAttempts = cpuAfter.attempts - cpuBefore.attempts;
      consumedAttempts += deltaAttempts > 0n ? deltaAttempts : 1n;
      const div = await drainBatch({ streaming: true });
      if (div?.divergence) {
        reason = "engine_failure"; detail = `output/event drain error: ${div.divergence.component}`;
        break;
      }
      batches++;
      if (r === STOP.BREAKPOINT) {
        const st = readStopInfo();
        const pcHex = hx(st.pc);
        const matches = (session.debugConfig?.breakpoints || []).filter((b) => b.enabled !== false && hx(toBig(b.addr)) === pcHex);
        const filters = matches.map((b) => b.image || b.process).filter(Boolean);
        if (matches.length && filters.length === matches.length) {
          const curInfo = currentProcInfoForCpu(cpuAfter);
          const curName = (cpuAfter.priv === 0) ? curInfo?.name : "kernel";
          if (!filters.includes(curName)) {
            machine.M._eng_bp_skip_once();
            continue;
          }
        }
      }
      if (r !== STOP.BUDGET) {
        const st = readStopInfo();
        if (r === STOP.BREAKPOINT) reason = "breakpoint";
        else if (r === STOP.WATCH) reason = "watch";
        else if (r === STOP.TRAP_FILTER) reason = "trap_filter";
        else if (r === STOP.IDLE) reason = "idle";
        else if (r === STOP.PANIC) reason = "panic";
        else if (r === STOP.EVENT_FULL) { reason = "budget"; continue; }
        else if (r === STOP.OUTPUT_FULL) { reason = "budget"; continue; }
        else reason = "engine_failure";
        detail = { engineReason: r, stopInfo: stopInfoToPortable(st) };
        break;
      }
      if (untilOutput !== null) {
        const text = utf8(outputBytes().slice(outputSearchFrom));
        const idx = text.indexOf(untilOutput);
        if (idx >= 0) {
          reason = "idle";
          detail = { shellPrompt: true, matched: untilOutput, outputOffset: outputSearchFrom + idx };
          break;
        }
      }
      if (readCpu().cycles - session.lastCheckpointCycle >= session.checkpointInterval) {
        takeCheckpoint({ force: true });
      }
      if (maxBatches !== null && batches >= maxBatches) break;
      await yieldToEventLoop();
    }
  } finally {
    control.running = false;
    session.paused = true;
  }
  const cpu = readCpu();
  syncFurthest(cpu);
  markBrowsingIfNeeded(cpu);
  session.previousStopCpu = beforeCpu;
  session.lastCpuRaw = cpu;
  const stop = {
    reason, detail,
    pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv] || String(cpu.priv),
    position: positionObject(cpu),
    engineStop: stopInfoToPortable(readStopInfo()),
  };
  session.lastStop = stop;
  if (cpu.cycles > session.lastCheckpointCycle) takeCheckpoint({ force: true });
  if (cpu.cycles === 0n) takeCheckpoint({ force: true });
  return stop;
}

function stopInfoToPortable(s) {
  const o = { reason: s.reason, arg0: hx(s.arg0), arg1: hx(s.arg1), arg2: hx(s.arg2), flags: hx(s.flags), pa: hx(s.pa), pc: hx(s.pc), priv: PRIV_NAMES[s.priv] || String(s.priv), cycles: hx(s.cycles), retired: hx(s.retired), attempts: hx(s.attempts) };
  if (s.reason === STOP.WATCH) {
    o.watch = {
      address: hx(s.arg0), oldBytes: hx(s.arg1), newBytes: hx(s.arg2),
      size: Number(s.flags & 0xffn), origin: ((s.flags >> 8n) & 1n) ? "DMA" : "CPU",
      space: ((s.flags >> 9n) & 3n) ? "virtual" : "physical",
      physicalAddress: hx(s.pa),
    };
  }
  return o;
}

function applyDebugConfigToEngine(config = session.debugConfig || {}) {
  const M = machine.M;
  M._eng_bp_clear();
  M._eng_watch_clear();
  M._eng_trap_filter_clear();
  for (const bp of config.breakpoints || []) {
    if (bp.enabled !== false) M._eng_bp_add(toBig(bp.addr));
  }
  for (const w of config.watches || []) {
    if (w.enabled !== false) M._eng_watch_add(Number(w.kind) || 0, toBig(w.addr), Number(w.len || 1));
  }
  if (config.trapFilter) {
    M._eng_trap_filter(toBig(config.trapFilter.cause, (1n << 64n) - 1n), Number(config.trapFilter.privMask || 0xf));
  }
}

function clearDebugConfigOnEngine() {
  const M = machine.M;
  M._eng_bp_clear();
  M._eng_watch_clear();
  M._eng_trap_filter_clear();
}

// ------------------------------------------------------------------ step/next

async function stepEngine(count = 1) {
  const n = Math.max(1, Math.min(256, Number(count) || 1));
  const beforeCpu = readCpu();
  let last = null;
  for (let i = 0; i < n; i++) {
    if (control.abort) break;
    const r = machine.M._eng_step();
    const div = await drainBatch({ streaming: true });
    if (div?.divergence) break;
    let reason = "step_unknown";
    if (r === STOP.STEP_RETIRED) reason = "retired";
    else if (r === STOP.STEP_TRAPPED) reason = "trapped";
    else if (r === STOP.STEP_INTERRUPT) reason = "interrupt";
    else if (r === STOP.WATCH) reason = "watch";
    else if (r === STOP.IDLE) reason = "idle";
    else if (r === STOP.PANIC) reason = "panic";
    else if (r === STOP.TRAP_FILTER) reason = "trap_filter";
    else if (r === STOP.BREAKPOINT) reason = "breakpoint";
    const cpu = readCpu();
    last = {
      reason, result: reason,
      pc: hx(beforeCpu.pc), nextPc: hx(cpu.pc),
      priv: PRIV_NAMES[cpu.priv] || String(cpu.priv),
      retired: cpu.retired !== beforeCpu.retired,
      position: positionObject(cpu),
      engineStop: stopInfoToPortable(readStopInfo()),
      instruction: resolvePc(beforeCpu.pc, beforeCpu),
    };
    const stop = { reason, pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv] || String(cpu.priv), position: positionObject(cpu), step: last, engineStop: last.engineStop };
    session.lastStop = stop;
    if (r !== STOP.STEP_RETIRED && r !== STOP.STEP_TRAPPED && r !== STOP.STEP_INTERRUPT && r !== STOP.WATCH && r !== STOP.IDLE) break;
  }
  const cpu = readCpu();
  syncFurthest(cpu);
  markBrowsingIfNeeded(cpu);
  session.previousStopCpu = beforeCpu;
  session.lastCpuRaw = cpu;
  if (session.lastStop) session.lastStop.position = positionObject(cpu);
  takeCheckpoint({ force: true });
  return session.lastStop;
}

function findLineAtPc(pc, cpu) {
  const r = resolvePc(pc, cpu);
  if (!r.line) return null;
  return { file: r.line.file, line: r.line.line, start: r.line.start, end: r.line.end, image: r.image.kind, name: r.image.name };
}

async function nextSourceLine(opts = {}) {
  const budget = toBig(opts.budget ?? 2_000_000n);
  const beforeCpu = readCpu();
  const startLine = findLineAtPc(beforeCpu.pc, beforeCpu);
  const startEventSeq = session.eventSeq;
  let attempts = 0n;
  let last = null;
  while (attempts < budget) {
    if (control.abort) break;
    if (control.pauseRequested) { control.pauseRequested = false; break; }
    const r = machine.M._eng_step();
    attempts++;
    const div = await drainBatch({ streaming: true });
    if (div?.divergence) break;
    const cpu = readCpu();
    if (r === STOP.WATCH || r === STOP.BREAKPOINT || r === STOP.PANIC) {
      const reason = r === STOP.WATCH ? "watch" : (r === STOP.BREAKPOINT ? "breakpoint" : "panic");
      session.lastStop = { reason, pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu), engineStop: stopInfoToPortable(readStopInfo()) };
      last = session.lastStop;
      break;
    }
    if (r === STOP.TRAP_FILTER) {
      session.lastStop = { reason: "trap_filter", pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu), engineStop: stopInfoToPortable(readStopInfo()) };
      last = session.lastStop;
      break;
    }
    const nowLine = findLineAtPc(cpu.pc, cpu);
    const eventChanged = session.eventSeq > startEventSeq;
    const lineChanged = (nowLine?.file !== startLine?.file || nowLine?.line !== startLine?.line || nowLine?.image !== startLine?.image || nowLine?.name !== startLine?.name);
    if (lineChanged && nowLine) {
      session.lastStop = { reason: "next", pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu), line: nowLine, engineStop: stopInfoToPortable(readStopInfo()) };
      last = session.lastStop;
      break;
    }
    if (opts.nextEvent && eventChanged) {
      session.lastStop = { reason: "next_event", pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu), line: nowLine, engineStop: stopInfoToPortable(readStopInfo()) };
      last = session.lastStop;
      break;
    }
    if ((attempts & 1023n) === 0n) await yieldToEventLoop();
  }
  const cpu = readCpu();
  syncFurthest(cpu);
  if (!last) {
    session.lastStop = { reason: "budget", pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu), line: findLineAtPc(cpu.pc, cpu), engineStop: stopInfoToPortable(readStopInfo()) };
  }
  session.previousStopCpu = beforeCpu;
  session.lastCpuRaw = cpu;
  takeCheckpoint({ force: true });
  return session.lastStop;
}

// ------------------------------------------------------------------ input

function queueInput(opts = {}) {
  const bytesHexOpt = opts.bytesHex;
  const text = opts.text;
  let bytes;
  if (bytesHexOpt !== undefined) bytes = fromHex(String(bytesHexOpt));
  else bytes = textBytes(String(text ?? ""));
  if (bytes.length > 4096) throw new Error("input too large");
  const cpu = readCpu();
  const boundary = toBig(opts.boundary ?? cpu.cycles);
  if (boundary < cpu.cycles) throw new Error("input boundary is in the past");
  for (const b of bytes) {
    const r = machine.M._eng_input_at(Number(b) >>> 0, boundary);
    if (r !== 0) throw new Error("input queue full");
    session.inputEvents.push({ index: session.inputEvents.length, byte: b, time: boundary, queuedAt: cpu.cycles });
    if (session.inputEvents.length > session.inputMax) session.inputEvents.shift();
  }
  // Record queued inputs in the event stream too (engine already logged
  // queue events, drained on next boundary).
  return { queuedBytes: bytes.length, boundary: hx(boundary), position: positionObject(cpu), resumed: false };
}

// ------------------------------------------------------------------ seek/replay

function restoreConfigAfterReplay() {
  applyDebugConfigToEngine();
}

async function seekTo(targetCycle, opts = {}) {
  const target = toBig(targetCycle);
  const currentCpu = readCpu();
  const currentCp = takeCheckpoint({ force: true });
  const currentSnapshot = { cp: currentCp, outputLen: session.outputLen, inputCount: session.inputEvents.length, eventLen: session.events.length, furthestCycle: session.furthestCycle, furthestAttempts: session.furthestAttempts, furthestRetired: session.furthestRetired, browsing: session.browsing };
  const fail = async (component, detail) => {
    // Restore the previous state on failure.
    restoreCheckpoint(currentSnapshot.cp);
    session.outputLen = currentSnapshot.outputLen;
    restoreConfigAfterReplay();
    return { ok: false, error: { code: "restore_failed", component, detail, preservedPreviousState: true } };
  };
  if (target < 0n) return fail("position", "target before reset");
  if (target > session.furthestCycle) return fail("position", "target is beyond the furthest recorded position");
  // Choose nearest checkpoint <= target (and closest to target).
  let cp = null;
  for (const c of session.checkpoints) if (c.cycles <= target && (!cp || c.cycles > cp.cycles)) cp = c;
  let startCycle = 0n;
  let startInputCount = 0;
  let startOutputLen = 0;
  let replayEvents = new Map();
  let replayOut = [];
  let replayFromCp = false;
  let baseCp = cp;
  // Save debugger config and clear it during replay.
  const savedConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
  clearDebugConfigOnEngine();
  try {
    if (cp && cp.cycles === target) {
      if (!restoreCheckpoint(cp)) return await fail("checkpoint", "could not restore checkpoint");
      startCycle = cp.cycles;
      startInputCount = cp.inputCount;
      startOutputLen = cp.outputLength;
      session.outputLen = Math.min(session.outputLen, cp.outputLength);
      replayFromCp = true;
    } else if (cp) {
      if (!restoreCheckpoint(cp)) return await fail("checkpoint", "could not restore checkpoint");
      startCycle = cp.cycles;
      startInputCount = cp.inputCount;
      startOutputLen = cp.outputLength;
      replayFromCp = true;
    } else {
      // Restore pristine baseline (position 0) and replay with recorded input.
      restoreBaseline();
      startCycle = 0n;
      startInputCount = 0;
      startOutputLen = 0;
      // Ensure worker event history stays for comparison; engine events cleared.
      session.eventSeq = 1n;
    }
    // Truncate output view to start point for comparison.
    const expectedOutput = outputBytes().slice();
    session.outputLen = Math.min(session.outputLen, startOutputLen);
    // Prepare replay event comparison map from retained events.
    for (const e of session.events) {
      if (e.seq > 0n && e.before >= startCycle && e.before <= target) replayEvents.set(e.seq.toString(), e);
    }
    // Re-enqueue recorded inputs that were queued after the checkpoint and
    // whose delivery boundary is at or before the target position.  The
    // engine state already contains inputs queued at/before the checkpoint.
    for (let i = startInputCount; i < session.inputEvents.length; i++) {
      const ev = session.inputEvents[i];
      if (ev.time > target) continue;
      machine.M._eng_input_at(ev.byte, ev.time);
    }
    machine.M._eng_dirty_clear();
    machine.M._eng_ddisk_clear();
    // Replay deterministic execution.
    let replayOutput = [];
    let divergence = null;
    let batchCount = 0;
    while (true) {
      if (control.abort) { divergence = { component: "session", detail: "reset interrupted replay" }; break; }
      const cpu = readCpu();
      if (cpu.cycles === target) break;
      if (cpu.cycles > target) { divergence = { component: "position", detail: `target ${hx(target)} is not an instruction boundary (skipped to ${hx(cpu.cycles)})` }; break; }
      if (cpu.cycles >= session.furthestCycle && target > session.furthestCycle) break;
      const maxStep = target - cpu.cycles;
      const batch = maxStep < 250000n ? maxStep : 250000n;
      const r = machine.M._eng_run(batch);
      // Drain output and compare against recorded output.
      const outLen = machine.M._eng_out_len() >>> 0;
      const outBytes = outLen ? new Uint8Array(machine.M.HEAPU8.buffer, machine.outPtr, outLen).slice() : new Uint8Array(0);
      machine.M._eng_out_clear();
      for (let i = 0; i < outBytes.length; i++) {
        const idx = startOutputLen + replayOutput.length;
        if (idx < expectedOutput.length && expectedOutput[idx] !== outBytes[i]) {
          divergence = { component: "output", byteOffset: idx, expected: expectedOutput[idx], actual: outBytes[i] };
          break;
        }
        replayOutput.push(outBytes[i]);
      }
      if (divergence) break;
      const evRes = drainEngineEvents({ replay: true, replayEvents });
      if (evRes?.divergence) { divergence = evRes.divergence; break; }
      if (r === STOP.PANIC) { divergence = { component: "engine", detail: "panic during replay" }; break; }
      if (r !== STOP.BUDGET && r !== STOP.IDLE && r !== STOP.EVENT_FULL && r !== STOP.OUTPUT_FULL) {
        // Should not happen because breakpoints/watches/filter were cleared.
        divergence = { component: "engine", detail: `unexpected stop ${r} during replay` };
        break;
      }
      batchCount++;
      if ((batchCount & 7) === 0) await yieldToEventLoop();
    }
    if (divergence) {
      session.outputLen = currentSnapshot.outputLen;
      restoreCheckpoint(currentSnapshot.cp);
      restoreConfigAfterReplay();
      return { ok: false, error: { code: "restore_failed", component: divergence.component, detail: divergence.detail || JSON.stringify(divergence), preservedPreviousState: true } };
    }
    const endCpu = readCpu();
    if (endCpu.cycles !== target) {
      session.outputLen = currentSnapshot.outputLen;
      restoreCheckpoint(currentSnapshot.cp);
      restoreConfigAfterReplay();
      return { ok: false, error: { code: "restore_failed", component: "position", detail: `replay stopped at ${hx(endCpu.cycles)}, not requested ${hx(target)}`, preservedPreviousState: true } };
    }
    // Apply replayed output to terminal history (same bytes as original
    // prefix if verified; retain existing tail for possible future browsing).
    const newLen = startOutputLen + replayOutput.length;
    if (newLen < session.outputLen) {
      // Keep old future bytes for browsing until branch.
    }
    session.outputLen = newLen;
    // Set current event cursor; events beyond target remain in history for
    // browsing but are not active.
    session.eventSeq = endCpu.evtSeq;
    const futureCheckpoints = session.checkpoints.filter((c) => c.cycles > target).length;
    const stop = {
      reason: "restore",
      detail: { target: hx(target), from: hx(startCycle), replayedCycles: hx(target - startCycle), checkpointId: baseCp?.id ?? null, futureCheckpoints },
      pc: hx(endCpu.pc), priv: PRIV_NAMES[endCpu.priv] || String(endCpu.priv),
      position: positionObject(endCpu),
      engineStop: stopInfoToPortable(readStopInfo()),
    };
    session.lastStop = stop;
    session.previousStopCpu = null;
    session.lastCpuRaw = endCpu;
    session.browsing = target < session.furthestCycle;
    session.paused = true;
    // Keep dirty bits relative to restored checkpoint for future branching.
    restoreConfigAfterReplay();
    return {
      ok: true,
      stop,
      restored: {
        target: hx(target), fromCheckpoint: baseCp ? baseCp.cycles.toString(16) : "baseline",
        replayedCycles: hx(target - startCycle), retainedCheckpoints: session.checkpoints.length,
        futureCheckpoints,
        browsing: session.browsing,
        verified: ["position", "cpu", "devices", "events", "output"],
        note: "restoration replays deterministically from the nearest checkpoint; breakpoints are suppressed during replay",
      },
    };
  } catch (e) {
    try { restoreCheckpoint(currentSnapshot.cp); session.outputLen = currentSnapshot.outputLen; restoreConfigAfterReplay(); } catch {}
    return { ok: false, error: { code: "restore_failed", component: "engine", detail: String(e), preservedPreviousState: true } };
  }
}

function confirmBranch() {
  const cpu = readCpu();
  // Abandon the old future: drop checkpoints, events, inputs and output
  // beyond the current position.
  session.checkpoints = session.checkpoints.filter((c) => c.cycles <= cpu.cycles);
  if (session.checkpoints.length === 0 || session.checkpoints[session.checkpoints.length - 1].cycles !== cpu.cycles) {
    // Ensure chain has a checkpoint at current state for future delta.
    takeCheckpoint({ force: true });
  }
  session.events = session.events.filter((e) => e.after <= cpu.cycles && e.before <= cpu.cycles);
  session.eventSeq = cpu.evtSeq;
  session.inputEvents = session.inputEvents.filter((e) => e.queuedAt <= cpu.cycles);
  // Truncate output to current exact output length (if replaying output
  // already set); otherwise keep prefix bounded by current length.
  session.outputLen = Math.min(session.outputLen, session.outputLen);
  session.furthestCycle = cpu.cycles;
  session.furthestAttempts = cpu.attempts;
  session.furthestRetired = cpu.retired;
  session.browsing = false;
  machine.M._eng_dirty_clear();
  machine.M._eng_ddisk_clear();
  return { branched: true, position: positionObject(cpu) };
}

// ------------------------------------------------------------------ recipes

function makeRecipe(opts = {}) {
  const cpu = readCpu();
  const target = opts.target !== undefined ? toBig(opts.target) : cpu.cycles;
  if (target < 0n || target > session.furthestCycle)
    throw new Error("invalid recipe target position");
  const inputs = [];
  let inputBytes = 0;
  for (const ev of session.inputEvents) {
    if (ev.time > target) continue;
    inputs.push({ time: hx(ev.time), byte: ev.byte });
    inputBytes++;
    if (inputBytes > 65536) throw new Error("recipe input too large (limit 65536 bytes)");
  }
  // Include preview text bytes (only explicit input events), never notes or
  // unrelated terminal history.
  const previewText = inputs.map((x) => String.fromCharCode(x.byte)).join("");
  const recipe = {
    format: "xv6-lab-recipe",
    version: 1,
    buildId: session.buildId,
    schemaVersion: SCHEMA_VERSION,
    machine: { ramBytes: 128 * 1024 * 1024, hart: 0, devices: ["uart0", "plic", "virtio-mmio0", "sstc"] },
    target: { position: hx(target), retired: hx(target === cpu.cycles ? cpu.retired : null) },
    inputs,
    inputCount: inputs.length,
    preview: { text: previewText, truncated: false },
  };
  return recipe;
}

function validateRecipe(recipe) {
  const errors = [];
  if (!recipe || typeof recipe !== "object") return { valid: false, errors: ["recipe must be an object"] };
  if (recipe.format !== "xv6-lab-recipe") errors.push("unsupported recipe format");
  if (recipe.version !== 1) errors.push(`unsupported recipe version ${recipe.version}`);
  if (recipe.schemaVersion !== SCHEMA_VERSION) errors.push("recipe schema version mismatch");
  if (recipe.buildId !== session.buildId) errors.push("recipe build identity does not match this build");
  if (!Array.isArray(recipe.inputs)) errors.push("recipe inputs must be an array");
  else {
    if (recipe.inputs.length > 65536) errors.push("recipe input exceeds 65536 bytes");
    for (const ev of recipe.inputs) {
      if (typeof ev.byte !== "number" || ev.byte < 0 || ev.byte > 255) { errors.push("invalid input byte"); break; }
      if (toBig(ev.time) < 0n) { errors.push("invalid input boundary"); break; }
    }
  }
  if (!recipe.target || recipe.target.position === undefined) errors.push("missing target position");
  else {
    try {
      const t = toBig(recipe.target.position);
      if (t < 0n) errors.push("target position must not be negative");
    } catch { errors.push("invalid target position"); }
  }
  return { valid: errors.length === 0, errors, buildId: session.buildId };
}

function recipePreview(recipe) {
  const ok = validateRecipe(recipe);
  const inputs = Array.isArray(recipe?.inputs) ? recipe.inputs : [];
  const previewBytes = [];
  for (const ev of inputs.slice(0, 65536)) {
    if (Number.isInteger(ev.byte) && ev.byte >= 0 && ev.byte <= 255) previewBytes.push(ev.byte);
  }
  return {
    valid: ok.valid, errors: ok.errors,
    previewText: utf8(new Uint8Array(previewBytes)),
    inputCount: inputs.length,
    target: recipe?.target?.position ?? null,
    buildId: recipe?.buildId ?? null,
    executesAutomatically: false,
  };
}

// ------------------------------------------------------------------ command handlers

const handlers = {
  async hello() {
    return {
      buildId: session.buildId,
      schemaVersion: SCHEMA_VERSION,
      engineApiVersion: ENGINE_API_VERSION,
      generation: session.generation,
      position: positionObject(readCpu()),
      build: {
        sourceRevision: machine.meta.sourceRevision,
        sourceBaseline: machine.meta.sourceBaseline,
        upstreamTreeDigest: machine.meta.upstreamTreeDigest,
        toolchain: machine.meta.toolchain,
        flags: machine.meta.flags,
        kernelDigest: machine.meta.kernel.digest,
        diskDigest: machine.meta.disk.digest,
        userImages: Object.fromEntries(Object.entries(machine.meta.userImages).map(([k, v]) => [k, v.digest])),
      },
      capabilities: ["single-hart", "sv39", "sstc", "plic", "uart16550", "virtio-mmio-block", "checkpoints", "reverse", "recipes"],
      limits: {
        ipcTimeoutMs: 8000,
        maxInspectBytes: 4096,
        maxInputBytes: 65536,
        maxCheckpoints: session.maxCheckpoints,
      },
      metaSummary: {
        kernelSymbols: Object.keys(machine.meta.kernel.symbols).length,
        sourceFiles: Object.keys(machine.meta.sources).length,
        structs: Object.keys(machine.meta.kernel.structs).length,
        syscalls: machine.meta.syscalls,
      },
    };
  },

  async reset(opts = {}) {
    if (opts.confirmed === false) throw new Error("reset requires explicit confirmation");
    session.generation++;
    control.abort = false;
    control.pauseRequested = false;
    installPristineMachine();
    session.debugConfig = { breakpoints: [], watches: [], trapFilter: null };
    session.lastStop = { reason: "reset", pc: "0x80000000", priv: "M", position: positionObject(readCpu()), detail: { restoredPristineDisk: true, clearedHistory: true } };
    const cpu = readCpu();
    // Baseline checkpoint at reset is implicit; retain pristine disk baseline.
    session.diskBaseline = machine.pristineDisk.slice();
    session.furthestCycle = cpu.cycles;
    session.furthestAttempts = cpu.attempts;
    session.furthestRetired = cpu.retired;
    return {
      generation: session.generation,
      position: positionObject(cpu),
      stop: session.lastStop,
      pristineDiskRestored: true,
      historyCleared: true,
      entry: { pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv] },
      note: "QEMU reset ROM is skipped; machine starts at _entry in M-mode with initial registers zeroed",
    };
  },

  async boot(opts = {}) {
    const mode = opts.mode || "entry";
    if (mode === "shell") {
      const stop = await runEngineBase({ budget: toBig(opts.budget ?? 900_000_000n), untilOutput: "init: starting sh" });
      // Continue until shell prompt appears.
      let s = stop;
      if (!utf8(outputBytes()).includes("$ ")) {
        s = await runEngineBase({ budget: toBig(opts.budget ?? 100_000_000n), untilOutput: "$ " });
      }
      return { mode, stop: s, outputLength: session.outputLen, promptSeen: utf8(outputBytes()).includes("$ ") };
    }
    // entry
    const cpu = readCpu();
    return { mode: "entry", stop: { reason: "reset", pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv], position: positionObject(cpu) }, entry: { pc: hx(cpu.pc), priv: PRIV_NAMES[cpu.priv] } };
  },

  async run(opts = {}) {
    if (session.browsing && !opts.confirmBranch)
      return { ok: false, error: { code: "needs_branch_confirmation", message: "Browsing history is read-only; confirm branch to continue with new execution.", position: positionObject(readCpu()) } };
    if (opts.confirmBranch) confirmBranch();
    if (opts.trapFilter !== undefined || opts.breakpoints !== undefined || opts.watches !== undefined) {
      session.debugConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
      if (opts.breakpoints !== undefined) session.debugConfig.breakpoints = opts.breakpoints;
      if (opts.watches !== undefined) session.debugConfig.watches = opts.watches;
      if (opts.trapFilter !== undefined) session.debugConfig.trapFilter = opts.trapFilter;
      applyDebugConfigToEngine(session.debugConfig);
    }
    return await runEngine(opts);
  },

  async step(opts = {}) {
    if (session.browsing && !opts.confirmBranch)
      return { ok: false, error: { code: "needs_branch_confirmation", message: "Browsing history is read-only; confirm branch before stepping." } };
    if (opts.confirmBranch) confirmBranch();
    const stop = await stepEngine(opts.count || 1);
    return stop;
  },

  async next(opts = {}) {
    if (session.browsing && !opts.confirmBranch)
      return { ok: false, error: { code: "needs_branch_confirmation", message: "Browsing history is read-only; confirm branch before continuing." } };
    if (opts.confirmBranch) confirmBranch();
    return await nextSourceLine(opts);
  },

  async pause() {
    control.pauseRequested = true;
    control.pauseRequest = null;
    if (!control.running) {
      const cpu = readCpu();
      return { paused: true, alreadyPaused: true, position: positionObject(cpu), reason: "user" };
    }
    return { paused: true, requested: true, note: "Run request will stop at the next batch boundary." };
  },

  async input(opts = {}) {
    if (session.browsing && !opts.confirmBranch)
      return { ok: false, error: { code: "needs_branch_confirmation", message: "Browsing history is read-only; confirm branch to deliver new input." } };
    if (opts.confirmBranch) confirmBranch();
    return queueInput(opts);
  },

  async breakpoint(opts = {}) {
    session.debugConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
    const action = opts.action || "set";
    if (action === "clear-all") {
      session.debugConfig.breakpoints = [];
      machine.M._eng_bp_clear();
      return { breakpoints: [] };
    }
    if (action === "remove") {
      const addr = hx(toBig(opts.addr));
      session.debugConfig.breakpoints = session.debugConfig.breakpoints.filter((b) => hx(toBig(b.addr)) !== addr);
      machine.M._eng_bp_clear();
      for (const b of session.debugConfig.breakpoints) if (b.enabled !== false) machine.M._eng_bp_add(toBig(b.addr));
      return { breakpoints: session.debugConfig.breakpoints.map((b) => ({ ...b, addr: hx(toBig(b.addr)) })) };
    }
    if (action === "list") return { breakpoints: session.debugConfig.breakpoints.map((b) => ({ ...b, addr: hx(toBig(b.addr)) })) };
    // set (with optional ranges binding from source line)
    if (opts.addr === undefined) {
      if (!opts.file || opts.line === undefined) throw new Error("breakpoint set requires addr or file+line");
      const ranges = findLineRanges(opts.file, Number(opts.line), opts.image || null);
      const addresses = ranges.map((r) => BigInt(r.start));
      if (!addresses.length) throw new Error("no mapped range for source line");
      if (addresses.length > 1 && !opts.confirmAmbiguous)
        return { ambiguous: true, ranges: ranges.map((r) => ({ start: hx(BigInt(r.start)), end: hx(BigInt(r.end)), file: r.file, line: r.line })), note: "optimized/ambiguous lines map to multiple ranges; confirmAmbiguous to bind all" };
      for (const a of addresses) addBreakpoint(a, opts);
      return { breakpoints: session.debugConfig.breakpoints.map((b) => ({ ...b, addr: hx(toBig(b.addr)) })), boundRanges: ranges };
    }
    addBreakpoint(toBig(opts.addr), opts);
    return { breakpoints: session.debugConfig.breakpoints.map((b) => ({ ...b, addr: hx(toBig(b.addr)) })) };
  },

  async watch(opts = {}) {
    session.debugConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
    const action = opts.action || "set";
    if (action === "clear-all") {
      session.debugConfig.watches = [];
      machine.M._eng_watch_clear();
      return { watches: [] };
    }
    if (action === "remove") {
      const id = opts.id;
      session.debugConfig.watches = session.debugConfig.watches.filter((w) => w.id !== id);
      machine.M._eng_watch_clear();
      for (const w of session.debugConfig.watches) if (w.enabled !== false) machine.M._eng_watch_add(Number(w.kind) || 0, toBig(w.addr), Number(w.len || 1));
      return { watches: session.debugConfig.watches.map(watchToPortable) };
    }
    if (action === "list") return { watches: session.debugConfig.watches.map(watchToPortable) };
    const kind = opts.kind === "virtual" ? 1 : 0;
    const addr = toBig(opts.addr);
    const len = Math.max(1, Math.min(8, Number(opts.len || 1)));
    const id = (opts.id !== undefined ? opts.id : session.debugConfig.watches.length + 1);
    const w = { id, kind, addr: hx(addr), len, enabled: opts.enabled !== false };
    session.debugConfig.watches = session.debugConfig.watches.filter((x) => x.id !== id);
    session.debugConfig.watches.push(w);
    machine.M._eng_watch_add(kind, addr, len);
    return { watches: session.debugConfig.watches.map(watchToPortable) };
  },

  async trapFilter(opts = {}) {
    session.debugConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
    if (opts.clear || opts.cause === undefined || opts.cause === null) {
      session.debugConfig.trapFilter = null;
      machine.M._eng_trap_filter_clear();
      return { trapFilter: null };
    }
    const cause = opts.cause === "any" ? ((1n << 64n) - 1n) : toBig(opts.cause);
    const privMask = opts.privMask !== undefined ? Number(opts.privMask) : 0xf;
    session.debugConfig.trapFilter = { cause: hx(cause), privMask };
    machine.M._eng_trap_filter(cause, privMask);
    return { trapFilter: session.debugConfig.trapFilter };
  },

  async seek(opts = {}) {
    const target = opts.position ?? opts.cycles ?? opts.target;
    if (target === undefined) throw new Error("seek requires position");
    const res = await seekTo(target, opts);
    if (res.ok) {
      // Reply with restored stop and verification info.
      return res;
    }
    return res;
  },

  async branch() {
    return confirmBranch();
  },

  async checkpoint(opts = {}) {
    if (opts.info) return checkpointInfo();
    if (opts.create) { const cp = takeCheckpoint({ force: true }); return { created: cp.id, cycles: hx(cp.cycles), info: checkpointInfo() }; }
    if (opts.config) { setConfig(opts.config); return { config: { checkpointInterval: hx(session.checkpointInterval), maxCheckpoints: session.maxCheckpoints }, info: checkpointInfo() }; }
    return checkpointInfo();
  },

  async inspect(opts = {}) {
    const kind = opts.kind || "snapshot";
    if (kind === "cpu") return inspectCpu(opts);
    if (kind === "memory") return inspectMemory({ ...opts, kind: opts.memKind || "physical" });
    if (kind === "walk") return inspectWalk(opts);
    if (kind === "processes") return decodeProcesses(readCpu());
    if (kind === "devices") return inspectDevices();
    if (kind === "filesystem" || kind === "files") return inspectFilesystem(opts);
    if (kind === "events") return publicEvents({ sinceSeq: opts.sinceSeq ?? null, beforeSeq: opts.beforeSeq ?? null, limit: opts.limit ?? 500, eventKind: opts.eventKind ?? null });
    if (kind === "checkpoints") return checkpointInfo();
    if (kind === "output") {
      return { readOnly: true, bytesHex: hexBytes(outputBytes()), length: session.outputLen, position: positionObject(readCpu()), note: "raw UART output bytes, separate from terminal formatting" };
    }
    if (kind === "source") {
      const pc = opts.pc !== undefined ? toBig(opts.pc) : readCpu().pc;
      return { readOnly: true, cpu: readCpu().priv, instruction: resolvePc(pc, readCpu()) };
    }
    if (kind === "regions") {
      return {
        readOnly: true,
        ram: { base: hx(RAM_BASE), size: hx(BigInt(machine.ramSize)), end: hx(PHYSTOP) },
        disk: { bytes: machine.diskView.length, blocks: machine.diskView.length / 1024, sectors: machine.diskView.length / 512 },
        uart: { base: "0x10000000", irq: 10 }, virtio: { base: "0x10001000", irq: 1 },
        plic: { base: "0x0c000000" }, timer: { kind: "Sstc stimecmp" },
      };
    }
    if (kind === "meta") {
      const q = opts.query || {};
      if (q.symbol) {
        const img = q.image && q.image !== "kernel" ? machine.meta.userImages[q.image] : machine.meta.kernel;
        if (!img) return { found: false };
        const s = img.symbols?.[q.symbol];
        return { found: !!s, symbol: s || null, image: q.image || "kernel" };
      }
      if (q.file && q.line !== undefined) {
        return { ranges: findLineRanges(q.file, Number(q.line), q.image || null) };
      }
      return {
        buildId: session.buildId, sourceRevision: machine.meta.sourceRevision,
        abi: machine.meta.abi, syscalls: machine.meta.syscalls,
        sources: Object.keys(machine.meta.sources),
        userImages: Object.keys(machine.meta.userImages),
        structs: Object.keys(machine.meta.kernel.structs),
      };
    }
    if (kind === "snapshot") {
      const cpu = inspectCpu(opts);
      const procs = decodeProcesses(readCpu());
      return {
        readOnly: true,
        cpu,
        processes: procs,
        devices: inspectDevices(),
        checkpoints: checkpointInfo(),
        events: publicEvents({ limit: opts.eventLimit ?? 80 }),
        output: { length: session.outputLen },
        buildId: session.buildId,
        position: cpu.position,
      };
    }
    throw new Error(`unknown inspect kind ${kind}`);
  },

  async recipe(opts = {}) {
    const action = opts.action || "export";
    if (action === "export") return makeRecipe(opts);
    if (action === "validate" || action === "preview") return recipePreview(opts.recipe);
    if (action === "save") {
      const r = makeRecipe(opts);
      session.savedRecipes.push(r);
      return { saved: true, count: session.savedRecipes.length };
    }
    if (action === "import") {
      const preview = recipePreview(opts.recipe);
      // Imported recipes never execute automatically; return preview only.
      return { ...preview, requiresExplicitPlayback: true };
    }
    if (action === "play") {
      if (!opts.confirmed) throw new Error("recipe playback requires explicit confirmation");
      const v = validateRecipe(opts.recipe);
      if (!v.valid) throw new Error("invalid recipe: " + v.errors.join("; "));
      // Apply: reset, queue inputs at recorded boundaries, run to target.
      // This is an explicit user-triggered action, not automatic import.
      return await playRecipe(opts.recipe);
    }
    throw new Error(`unknown recipe action ${action}`);
  },

  async diskBranch(opts = {}) {
    const action = opts.action || "list";
    if (action === "save") {
      const name = String(opts.name || `branch-${session.diskBranches.size + 1}`);
      const bytes = machine.disk.slice();
      session.diskBranches.set(name, { name, bytes, position: hx(readCpu().cycles), description: opts.description || "" });
      return { saved: name, branches: listDiskBranches() };
    }
    if (action === "list") return { branches: listDiskBranches() };
    if (action === "boot") {
      const name = String(opts.name || "");
      const br = session.diskBranches.get(name);
      if (!br) throw new Error("unknown disk branch");
      // Simulate reboot with only completed writes in this branch preserved.
      installPristineMachine();
      machine.disk.set(br.bytes, 0);
      machine.M._eng_reset(0);
      machine.M._eng_dirty_clear();
      machine.M._eng_ddisk_clear();
      session.generation++;
      session.diskBaseline = br.bytes.slice();
      session.lastStop = { reason: "reset", pc: hx(readCpu().pc), priv: "M", position: positionObject(readCpu()), detail: { diskBranch: name } };
      const stop = await runEngineBase({ budget: 900_000_000n, untilOutput: "init: starting sh" });
      if (!utf8(outputBytes()).includes("$ ")) await runEngineBase({ budget: 100_000_000n, untilOutput: "$ " });
      return { rebooted: true, branch: name, stop: session.lastStop, outputText: utf8(outputBytes()), recoveryLogSeen: /recovering/.test(utf8(outputBytes())), diskDigest: await sha256Hex(machine.disk) };
    }
    if (action === "delete") {
      session.diskBranches.delete(String(opts.name || ""));
      return { branches: listDiskBranches() };
    }
    throw new Error("unknown diskBranch action");
  },
};

function listDiskBranches() {
  return [...session.diskBranches.values()].map((b) => ({ name: b.name, position: b.position, description: b.description, bytes: b.bytes.length }));
}

function watchToPortable(w) {
  return { id: w.id, kind: Number(w.kind) === 1 ? "virtual" : "physical", addr: hx(toBig(w.addr)), len: w.len, enabled: w.enabled !== false };
}

function addBreakpoint(addr, opts = {}) {
  session.debugConfig = session.debugConfig || { breakpoints: [], watches: [], trapFilter: null };
  const key = hx(addr);
  if (session.debugConfig.breakpoints.some((b) => hx(toBig(b.addr)) === key)) return;
  session.debugConfig.breakpoints.push({ addr: key, enabled: true, source: opts.file ? `${opts.file}:${opts.line}` : null, image: opts.image || null });
  machine.M._eng_bp_add(addr);
}

function findLineRanges(file, line, imageName = null) {
  const out = [];
  const checkImg = (name, img) => {
    for (const r of img.line_ranges || []) {
      if (r.file === file && r.line === line) out.push({ ...r, image: name, start: BigInt(r.start), end: BigInt(r.end) });
    }
  };
  if (imageName && imageName !== "kernel" && machine.meta.userImages[imageName]) checkImg(imageName, machine.meta.userImages[imageName]);
  else if (!imageName || imageName === "kernel") checkImg("kernel", machine.meta.kernel);
  if (!imageName) for (const [n, img] of Object.entries(machine.meta.userImages)) checkImg(n, img);
  return out.map((r) => ({ ...r, start: r.start.toString(), end: r.end.toString() }));
}

// Run base without a caller envelope; used by boot/diskBranch.
async function runEngineBase(opts) {
  const fakeReq = { requestId: "internal", generation: session.generation };
  control.pauseRequested = false;
  control.abort = false;
  return await runEngine(opts);
}

async function playRecipe(recipe) {
  // Reset to a clean machine with a new generation, then replay inputs by
  // boundary and run to target.  Explicit confirmation was checked above.
  const resetRes = await handlers.reset({ confirmed: true });
  const inputs = recipe.inputs || [];
  const target = toBig(recipe.target.position);
  // Group inputs by boundary and feed them before running that segment.
  // Because the recipe records boundary ticks, we run until the next input
  // boundary, queue bytes, then continue to the target.
  let idx = 0;
  let guard = 0;
  while (idx < inputs.length) {
    const t = toBig(inputs[idx].time);
    const cpu = readCpu();
    if (t > cpu.cycles) {
      if (t > target) break;
      await runEngineBase({ budget: t - cpu.cycles });
      if (readCpu().cycles < t) break;
    }
    while (idx < inputs.length && toBig(inputs[idx].time) <= readCpu().cycles) {
      const bytes = [];
      while (idx < inputs.length && toBig(inputs[idx].time) <= readCpu().cycles) { bytes.push(inputs[idx].byte); idx++; }
      queueInput({ bytesHex: hexBytes(Uint8Array.from(bytes)) });
    }
    if (++guard > 10000) break;
  }
  const cpu = readCpu();
  if (cpu.cycles < target) await runEngineBase({ budget: target - cpu.cycles });
  return { played: true, position: positionObject(readCpu()), target: hx(target), generation: session.generation };
}

// ------------------------------------------------------------------ message pump

let processing = false;
const queue = [];

function dispatch(msg) {
  return new Promise((resolve) => {
    queue.push({ msg, resolve });
    pump();
  });
}

async function pump() {
  if (processing) return;
  processing = true;
  try {
    while (queue.length) {
      const { msg, resolve } = queue.shift();
      const req = msg;
      const type = msg.type || msg.command;
      const reply = await processMessage(req, type);
      if (reply !== null && reply !== undefined) post(reply);
      resolve(reply);
    }
  } finally {
    processing = false;
  }
}

async function processMessage(req, type) {
  try {
    await ensureLoaded();
    const isReset = type === "reset";
    const isHello = type === "hello";
    if (!isHello && !isReset && req.generation !== undefined && Number(req.generation) !== session.generation) {
      return makeReply(req, false, {
        code: "stale_generation",
        message: `request generation ${req.generation} does not match session generation ${session.generation}`,
      });
    }
    if (!Object.prototype.hasOwnProperty.call(handlers, type)) {
      return makeReply(req, false, { code: "unknown_command", message: `unknown command ${type}` });
    }
    const result = await handlers[type](req.args || req);
    if (result && result.ok === false && result.error) return makeReply(req, false, result.error);
    return makeReply(req, true, result);
  } catch (e) {
    if (typeof console !== "undefined") console.error("worker handler error", req?.type, e?.stack || e);
    const msg = e instanceof Error ? e.message : String(e);
    const code = /requires|invalid|unknown|too large|not |outside|cannot|mismatch/i.test(msg) ? "invalid_request" : "worker_error";
    return makeReply(req, false, { code, message: msg });
  }
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  const type = msg.type || msg.command;
  if (type === "input" && control.running) {
    // Typing while a run is active is delivered at the yield boundary
    // without restarting or sequencing behind the long run command.
    try {
      await ensureLoaded();
      if (msg.generation !== undefined && Number(msg.generation) !== session.generation) {
        post(makeReply(msg, false, { code: "stale_generation", message: "stale input generation" }));
        return;
      }
      const res = queueInput(msg.args || msg);
      post(makeReply(msg, true, res));
    } catch (e) {
      post(makeReply(msg, false, { code: "invalid_request", message: String(e) }));
    }
    return;
  }
  if (type === "pause") {
    control.pauseRequested = true;
    if (!control.running) {
      try {
        await ensureLoaded();
        post(makeReply(msg, true, { paused: true, alreadyPaused: true, reason: "user", position: positionObject(readCpu()) }));
      } catch (e) {
        post(makeReply(msg, false, { code: "worker_error", message: String(e) }));
      }
    }
    // When running, the run loop stops and reports reason "user"; also reply
    // to the pause request once stopped.
    if (control.running) {
      const waitForStop = async () => {
        const start = Date.now();
        while (control.running && Date.now() - start < 8000) await yieldToEventLoop();
        try {
          post(makeReply(msg, true, { paused: true, reason: "user", position: positionObject(readCpu()) }));
        } catch {}
      };
      waitForStop();
    }
    return;
  }
  if (type === "reset") {
    // Invalidate outstanding work immediately; the reset itself is queued
    // after the active command yields.
    control.abort = true;
    control.pauseRequested = false;
    // Clear queued stale commands (they belong to the old generation).
    while (queue.length) {
      const item = queue.shift();
      item.resolve(null);
      post(makeReply(item.msg, false, { code: "reset_invalidated", message: "request invalidated by reset" }));
    }
    dispatch(msg);
    return;
  }
  dispatch(msg);
};

// Export a few internals for Node/browser smoke tests without changing the
// worker message contract.
if (typeof globalThis.__XV6_LAB_TEST__ !== "undefined") {
  globalThis.__XV6_LAB_TEST__.internals = { machine, session, handlers, readCpu, decodeProcesses, walkReadOnly, resolvePc, ensureLoaded };
}
