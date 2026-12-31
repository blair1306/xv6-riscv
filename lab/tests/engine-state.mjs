#!/usr/bin/env node
// Repeatable state-serialization checks against an isolated Wasm engine build.
//
// This test never reads or writes shared lab/public assets. Build an isolated
// engine with:
//   ./lab/engine/build_engine.sh /tmp/opencode/engine-state-test
// then run:
//   node lab/tests/engine-state.mjs /tmp/opencode/engine-state-test/engine.js
//
// The engine directory needs a package.json with {"type":"module"} for the
// Emscripten ES module output to import under Node.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const usage = "Usage: node lab/tests/engine-state.mjs /path/to/isolated/engine.js";
const engineArg = process.argv[2];
if (!engineArg || engineArg === "-h" || engineArg === "--help") {
  console.error(usage);
  process.exit(engineArg ? 0 : 2);
}
if (process.argv.length > 3) {
  console.error(usage);
  process.exit(2);
}

const enginePath = resolve(engineArg);
assert.ok(existsSync(enginePath), `engine JS not found: ${enginePath}`);
const { default: createXv6Engine } = await import(pathToFileURL(enginePath).href);
assert.equal(typeof createXv6Engine, "function", "engine module must default-export createXv6Engine");

const M = await createXv6Engine({
  locateFile: (name) => resolve(dirname(enginePath), name),
});

const EXPECTED_API_VERSION = 2;
const EXPECTED_STATE_VERSION = 2;
const STATE_MAGIC = 0x54535658; // "XVST"
const STATE_HEADER_BYTES = 16;
const INPUT_CAP = 4096;
const INPUT_ENTRY_BYTES = 9; // time u64 + byte u8

assert.equal(
  M._eng_api_version() >>> 0,
  EXPECTED_API_VERSION,
  `engine API version must be ${EXPECTED_API_VERSION} (an old API 1 bundle must be rejected by worker init)`,
);
assert.equal(typeof M._eng_state_load, "function", "length-aware state loader export is required");

const statePtr = M._eng_state_ptr() >>> 0;
const regsPtr = M._eng_regs_ptr() >>> 0;
const devPtr = M._eng_dev_ptr() >>> 0;
const heaps = () => M.HEAPU8;

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function u32(bytes, off) {
  return view(bytes).getUint32(off, true);
}
function setU32(bytes, off, value) {
  view(bytes).setUint32(off, value >>> 0, true);
}
function snapshot() {
  const len = M._eng_state_size() >>> 0;
  assert.ok(len > STATE_HEADER_BYTES, `state serialization failed (len=${len})`);
  assert.ok(len <= 65536, `state snapshot exceeds engine buffer (len=${len})`);
  return { len, bytes: new Uint8Array(heaps().buffer, statePtr, len).slice() };
}
function assertHeader(state, label) {
  const dv = view(state.bytes);
  assert.equal(dv.getUint32(0, true), STATE_MAGIC, `${label}: state magic`);
  assert.equal(dv.getUint32(4, true), EXPECTED_STATE_VERSION, `${label}: state format version`);
  assert.equal(dv.getUint32(8, true), state.len, `${label}: header total length equals byte length`);
  assert.equal(dv.getUint32(12, true), 0, `${label}: reserved header word`);
}
function writeState(bytes) {
  assert.ok(bytes.length <= 65536, "test snapshot must fit engine state buffer");
  heaps().set(bytes, statePtr);
}
function load(bytes) {
  writeState(bytes);
  return M._eng_state_load(bytes.length >>> 0) | 0;
}
function pubReg(idx) {
  return new DataView(heaps().buffer).getBigUint64(regsPtr + idx * 8, true);
}
function inputCursor() {
  return {
    head: Number(pubReg(32 + 34)),
    tail: Number(pubReg(32 + 35)),
  };
}
function syncPublic() {
  M._eng_snapshot_devices();
}
function devSnapshot() {
  M._eng_snapshot_devices();
  const dv = new DataView(heaps().buffer);
  const values = [];
  for (let i = 0; i < 40; i++) values.push(Number(dv.getBigUint64(devPtr + i * 8, true)));
  return values;
}
function reset() {
  M._eng_reset(1);
}

// Record API version and build the baseline empty-queue snapshot.
reset();
const base = snapshot();
assertHeader(base, "baseline empty queue");
assert.deepEqual(inputCursor(), { head: 0, tail: 0 }, "baseline input cursor");
const results = {
  apiVersion: EXPECTED_API_VERSION,
  stateVersion: EXPECTED_STATE_VERSION,
  states: [],
  rejected: [],
  checks: {},
};

// Deterministic round-trip across changing queue lengths and nonzero head.
const states = [{ label: "empty queue", ...base, head: 0, tail: 0, count: 0 }];

reset();
assert.equal(M._eng_input_at(0x41, 500n), 0);
syncPublic();
const oneFuture = snapshot();
assertHeader(oneFuture, "one future input");
assert.equal(oneFuture.len, base.len + INPUT_ENTRY_BYTES, "one pending entry consumes exactly 9 bytes");
assert.deepEqual(inputCursor(), { head: 0, tail: 1 }, "one future input cursor");
states.push({ label: "one future input", ...oneFuture, head: 0, tail: 1, count: 1 });

reset();
assert.equal(M._eng_input_at(0x41, 0n), 0);
assert.equal(M._eng_input_at(0x42, 0n), 0);
assert.equal(M._eng_input_at(0x43, 100n), 0);
assert.equal(M._eng_input_at(0x44, 200n), 0);
M._eng_step();
syncPublic();
const nonzeroHead = snapshot();
assertHeader(nonzeroHead, "nonzero head with pending bytes");
assert.equal(nonzeroHead.len, base.len + 2 * INPUT_ENTRY_BYTES, "two pending entries consume exactly 18 bytes");
assert.deepEqual(inputCursor(), { head: 2, tail: 4 }, "nonzero head cursor");
states.push({ label: "nonzero head with pending bytes", ...nonzeroHead, head: 2, tail: 4, count: 2 });

// Capture forward pending-delivery state to compare with restored replay.
M._eng_run(250n);
const forwardAfterPending = snapshot();
assertHeader(forwardAfterPending, "forward pending delivery");

// Restore the pending state and confirm exact resave plus identical delivery.
assert.equal(load(nonzeroHead.bytes), 0, "pending state exact-length load");
assert.deepEqual(inputCursor(), { head: 2, tail: 4 }, "pending state cursor after restore");
const nonzeroResave = snapshot();
assert.deepEqual(nonzeroResave.bytes, nonzeroHead.bytes, "pending state byte-equality after restore");
const devBefore = devSnapshot();
M._eng_run(250n);
syncPublic();
const devAfter = devSnapshot();
assert.equal(devBefore[6], 2, "UART received count before pending delivery");
assert.equal(devAfter[6], 4, "pending input bytes delivered after restore");
assert.deepEqual(inputCursor(), { head: 4, tail: 4 }, "input cursor after pending delivery");
const restoredAfterPending = snapshot();
assert.deepEqual(restoredAfterPending.bytes, forwardAfterPending.bytes, "restored pending delivery matches forward state byte-for-byte");
results.checks.pendingDelivery = {
  before: devBefore[6],
  after: devAfter[6],
  forwardAndRestoredEqual: true,
};

// Larger queue from a nonzero head.
reset();
assert.equal(M._eng_input_at(0x41, 0n), 0);
assert.equal(M._eng_input_at(0x42, 0n), 0);
M._eng_step();
for (let i = 0; i < 9; i++) assert.equal(M._eng_input_at(0x61 + i, BigInt(1000 + i)), 0);
syncPublic();
const rebased = snapshot();
assertHeader(rebased, "rebased pending queue");
assert.equal(rebased.len, base.len + 9 * INPUT_ENTRY_BYTES, "nine pending entries consume exactly 81 bytes");
assert.deepEqual(inputCursor(), { head: 2, tail: 11 }, "rebased queue cursor");
states.push({ label: "rebased pending input queue", ...rebased, head: 2, tail: 11, count: 9 });

for (const st of states) {
  assert.equal(load(st.bytes), 0, `${st.label}: exact-length load must succeed`);
  assert.deepEqual(inputCursor(), { head: st.head, tail: st.tail }, `${st.label}: absolute input cursor preserved`);
  const resaved = snapshot();
  assert.equal(resaved.len, st.len, `${st.label}: resave length`);
  assert.deepEqual(resaved.bytes, st.bytes, `${st.label}: deterministic byte-equal round-trip`);
  results.states.push({ label: st.label, bytes: st.len, head: st.head, tail: st.tail, pending: st.count });
}

// Full input queue from a nonzero absolute head, exercising ring wrap.
reset();
for (let i = 0; i < 4000; i++) assert.equal(M._eng_input_at(0x30 + (i % 10), 0n), 0);
M._eng_step();
syncPublic();
assert.deepEqual(inputCursor(), { head: 4000, tail: 4000 }, "full-queue setup cursor");
for (let i = 0; i < INPUT_CAP; i++) assert.equal(M._eng_input_at(0x41 + (i % 26), BigInt(10 + i)), 0);
syncPublic();
assert.equal(M._eng_input_at(0x5a, 10_000n), -1, "full input queue rejects another entry");
const fullQueue = snapshot();
assertHeader(fullQueue, "full input queue");
assert.equal(fullQueue.len, base.len + INPUT_CAP * INPUT_ENTRY_BYTES, "full queue consumes exactly 4096*9 payload bytes");
assert.deepEqual(inputCursor(), { head: 4000, tail: 4000 + INPUT_CAP }, "full queue absolute cursor");
// Forward state across pending delivery from the full queue.
M._eng_run(15n);
syncPublic();
const fullForward = snapshot();
// Restore full queue and compare both immediate resave and post-delivery state.
assert.equal(load(fullQueue.bytes), 0, "full queue exact-length load");
assert.deepEqual(inputCursor(), { head: 4000, tail: 4000 + INPUT_CAP }, "full queue cursor after restore");
const fullResave = snapshot();
assert.deepEqual(fullResave.bytes, fullQueue.bytes, "full queue byte-equality after restore");
M._eng_run(15n);
syncPublic();
const fullRestoredAfter = snapshot();
assert.deepEqual(fullRestoredAfter.bytes, fullForward.bytes, "full queue pending delivery matches forward state byte-for-byte");
assert.ok(inputCursor().head > 4000, "restored full queue delivered pending input bytes");
results.checks.fullQueue = {
  bytes: fullQueue.len,
  head: 4000,
  tail: 4000 + INPUT_CAP,
  pending: INPUT_CAP,
  forwardAndRestoredEqual: true,
};

// Malformed snapshot rejection must leave every observable state byte-equal.
reset();
assert.equal(M._eng_input_at(0x55, 0n), 0);
assert.equal(M._eng_input_at(0x56, 0n), 0);
assert.equal(M._eng_input_at(0x57, 10n), 0);
M._eng_step();
syncPublic();
const victim = snapshot();
assertHeader(victim, "malformed-test victim");
assert.deepEqual(inputCursor(), { head: 2, tail: 3 }, "victim cursor");
const original = victim.bytes.slice();
const cursorBefore = inputCursor();
const regsBefore = [];
for (let i = 0; i < 70; i++) regsBefore.push(pubReg(i).toString());
const devsBefore = devSnapshot();

function expectRejected(label, dataOrLen, expectedRc) {
  let rc;
  if (typeof dataOrLen === "number") {
    writeState(original);
    rc = M._eng_state_load(dataOrLen >>> 0) | 0;
  } else {
    writeState(dataOrLen);
    rc = M._eng_state_load(dataOrLen.length >>> 0) | 0;
  }
  assert.equal(rc, expectedRc, `${label}: loader return code`);
  const resaved = snapshot();
  assert.equal(resaved.len, original.length, `${label}: state length unchanged`);
  assert.deepEqual(resaved.bytes, original, `${label}: machine state byte-equality after rejection`);
  assert.deepEqual(inputCursor(), cursorBefore, `${label}: input cursor unchanged`);
  for (let i = 0; i < 70; i++) assert.equal(pubReg(i).toString(), regsBefore[i], `${label}: public reg ${i} unchanged`);
  assert.deepEqual(devSnapshot(), devsBefore, `${label}: device snapshot unchanged`);
  results.rejected.push({ label, rc });
}

expectRejected("zero length", 0, -1);
expectRejected("shorter than header", 8, -1);
expectRejected("oversized length", 65537, -2);
expectRejected("length one byte short", original.length - 1, -6);
expectRejected("length one byte long", original.length + 1, -6);
expectRejected("header total length mismatch", (() => {
  const b = original.slice();
  setU32(b, 8, original.length - 1);
  return b;
})(), -6);

let badMagic = original.slice();
badMagic[0] ^= 0xff;
expectRejected("bad magic", badMagic, -3);

let badReserved = original.slice();
setU32(badReserved, 12, 1);
expectRejected("nonzero reserved header word", badReserved, -3);

for (const version of [1, 999]) {
  const badVersion = original.slice();
  setU32(badVersion, 4, version);
  expectRejected(`unsupported version ${version}`, badVersion, -4);
}

let truncated = original.slice(0, original.length - 1);
setU32(truncated, 8, truncated.length);
expectRejected("truncated payload", truncated, -5);

let trailing = new Uint8Array(original.length + 1);
trailing.set(original, 0);
trailing[original.length] = 0xaa;
setU32(trailing, 8, trailing.length);
expectRejected("trailing payload byte", trailing, -6);

// Victim has one pending input entry and a 20-byte trailer (evt_seq, panic, last_panic).
const inputCountOff = original.length - 20 - INPUT_ENTRY_BYTES - 4;
let badInputCount = original.slice();
setU32(badInputCount, inputCountOff, 0xffffffff);
expectRejected("invalid input queue count", badInputCount, -7);

let badInputCursor = original.slice();
setU32(badInputCursor, inputCountOff - 4, u32(original, inputCountOff - 4) + 1);
expectRejected("invalid input queue cursor", badInputCursor, -7);

let badPanic = original.slice();
setU32(badPanic, original.length - 12, 2);
expectRejected("invalid panic field", badPanic, -8);

// Confirm exact-consumption invariants held at the end as well.
const final = snapshot();
assert.deepEqual(final.bytes, original, "final state remains byte-identical after all rejected inputs");
results.checks.exactConsumption = {
  headerBytes: STATE_HEADER_BYTES,
  pendingEntryBytes: INPUT_ENTRY_BYTES,
  lengthDeltaPerPendingEntry: INPUT_ENTRY_BYTES,
  maxQueuePayloadBytes: INPUT_CAP * INPUT_ENTRY_BYTES,
  malformedRejectedWithoutMutation: results.rejected.length,
};

console.log(JSON.stringify(results, null, 2));
