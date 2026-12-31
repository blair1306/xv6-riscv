#!/usr/bin/env node
// Milestone 1.0 closeout driver (SPEC §7). Orchestrates existing test runners
// sequentially, captures per-run logs, and emits an evidence table. No new deps.
// Usage: node lab/tests/release-check.mjs <repo>/lab/public [--guided-reps 3] [--quick] [--out report.md]
// Hidden: --only=runner1,runner2 (for smoke-testing the driver itself).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";

function usage() {
  return "Usage: node lab/tests/release-check.mjs <repo>/lab/public [--guided-reps 3] [--quick] [--out report.md] [--only=a,b]";
}

const argv = process.argv.slice(2);
if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
  console.log(usage());
  process.exit(argv.length === 0 ? 2 : 0);
}
const publicDir = resolve(argv[0]);
let guidedReps = 3;
let quick = false;
let outPath = null;
let only = null;
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--quick") { quick = true; continue; }
  if (a === "--guided-reps") {
    const v = Number(argv[++i]);
    assert(Number.isInteger(v) && v > 0, "--guided-reps must be a positive integer");
    guidedReps = v;
    continue;
  }
  if (a.startsWith("--guided-reps=")) {
    const v = Number(a.slice("--guided-reps=".length));
    assert(Number.isInteger(v) && v > 0, "--guided-reps must be a positive integer");
    guidedReps = v;
    continue;
  }
  if (a === "--out") { outPath = resolve(argv[++i]); continue; }
  if (a.startsWith("--out=")) { outPath = resolve(a.slice("--out=".length)); continue; }
  if (a.startsWith("--only=")) { only = new Set(a.slice("--only=".length).split(",").map(s => s.trim()).filter(Boolean)); continue; }
  throw new Error(`unknown arg: ${a}\n${usage()}`);
}

const repo = resolve(publicDir, "../..");
const labTests = resolve(repo, "lab/tests");
const manifestPath = resolve(publicDir, "assets/manifest.json");
assert(existsSync(manifestPath), `manifest not found: ${manifestPath}`);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const manifestBuildId = manifest.buildId;
assert(typeof manifestBuildId === "string" && manifestBuildId.length >= 40, "manifest.buildId missing");
assert.equal(manifest.nativeBoot?.passed, true, "manifest.nativeBoot.passed must be true");
assert.equal(manifest.nativeFixture?.passed, true, "manifest.nativeFixture.passed must be true");

const ts = new Date().toISOString().replace(/[:.]/g, "-");
const logDir = `/tmp/opencode/release-check-${ts}`;
await mkdir(logDir, { recursive: true });

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000; // 30 min

// Runner registry. Markers are regexes matched against combined stdout+stderr.
// A run passes when exit code === 0 AND at least one marker matches.
// buildIdReported: 'required' (default) means at least one buildId must be found
//   in output and ALL found must equal manifest; 'optional' means absence is noted
//   but not a row failure (engine-state has no buildId in its source/output).
function r(name, opts) {
  return {
    name,
    category: opts.category,
    reps: opts.reps ?? 1,
    cwd: opts.cwd === "lab/tests" ? labTests : repo,
    args: opts.args,
    markers: opts.markers,
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    quick: opts.quick ?? "run", // "run" | "skip" | "reps1"
    buildIdReported: opts.buildIdReported ?? "required",
    note: opts.note,
  };
}

const R = [
  // guided investigations (default 3 reps per SPEC §7)
  r("lazy-alloc-guided", { category: "guided", reps: guidedReps, cwd: "lab/tests", args: ["lazy-alloc-guided.mjs"], markers: [/PASS guided lazy_alloc buildId=/], quick: "skip" }),
  r("processes-guided", { category: "guided", reps: guidedReps, cwd: "lab/tests", args: ["processes-guided.mjs"], markers: [/PASS guided processes D buildId=/] }),
  r("filesystem-guided", { category: "guided", reps: guidedReps, cwd: "lab/tests", args: ["filesystem-guided.mjs"], markers: [/PASS guided filesystem E buildId=/] }),
  r("byte-journey", { category: "guided", reps: guidedReps, cwd: "repo", args: ["lab/tests/byte-journey.mjs", publicDir], markers: [/PASS byte-journey B buildId=/] }),
  r("investigation-a", { category: "guided", reps: guidedReps, cwd: "repo", args: ["lab/tests/investigation-a.mjs", publicDir], markers: [/PASS investigation A buildId=/, /PASS guided investigation A/] }),

  // replay (1 rep; 3× evidence already durably recorded)
  r("replay-full-state", { category: "replay", reps: 1, cwd: "repo", args: ["lab/tests/replay-full-state.mjs", publicDir], markers: [/PASS full-state replay reference Chrome guest test/], quick: "skip" }),
  r("replay-boundaries", { category: "replay", reps: 1, cwd: "repo", args: ["lab/tests/replay-boundaries.mjs", publicDir], markers: [/PASS protocol-level Chrome replay boundary probe/] }),
  r("seek-rollback", { category: "replay", reps: 1, cwd: "repo", args: ["lab/tests/seek-rollback.mjs", publicDir], markers: [/PASS browser seek\/rollback real guest checks/] }),
  r("seek-ui", { category: "replay", reps: 1, cwd: "repo", args: ["lab/tests/seek-ui.mjs", publicDir], markers: [/PASS actual workbench seek UI against private normal API-2 guest/] }),

  // quality/core (1 rep)
  r("boot-gate", { category: "quality", reps: 1, cwd: "lab/tests", args: ["boot-gate.mjs"], markers: [/PASS browser cold run 2 seconds=/] }),
  r("reference-shell", { category: "quality", reps: 1, cwd: "lab/tests", args: ["reference-shell.mjs"], markers: [/PASS reference shell buildId=/] }),
  r("lazy-alloc", { category: "quality", reps: 1, cwd: "lab/tests", args: ["lazy-alloc.mjs"], markers: [/PASS lazy_alloc buildId=/] }),
  r("observer-effects", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/observer-effects.mjs", publicDir], markers: [/PASS observer effects /] }),
  r("resilience", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/resilience.mjs", publicDir], markers: [/PASS resilience scenarios/] }),
  r("browser-experience", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/browser-experience.mjs", publicDir], markers: [/PASS browser-experience smoke scenarios/], quick: "skip" }),
  r("sv39-walker", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/sv39-walker.mjs", publicDir], markers: [/PASS real UI Sv39 walk:/] }),
  r("scheduler-lanes", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/scheduler-lanes.mjs", publicDir], markers: [/"verdict"\s*:\s*"PASS"/] }),
  r("machine-correctness", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/machine-correctness.mjs"], markers: [/PASS bounded machine-correctness comparisons/], quick: "skip" }),
  r("engine-state", { category: "quality", reps: 1, cwd: "repo", args: null, markers: [/"malformedRejectedWithoutMutation"\s*:/], buildIdReported: "optional", note: "no buildId in output; engine binary copied from manifest build" }),
  r("recipe-protocol", { category: "quality", reps: 1, cwd: "repo", args: ["lab/tests/recipe-protocol.mjs", publicDir], markers: [/PASS recipe protocol regression/] }),
  r("recipe-preview", { category: "quality", reps: 1, cwd: "lab/tests", args: ["recipe-preview.mjs"], markers: [/PASS recipe preview-only browser=/, /PASS recipe full browser=/] }),
];

function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }
function fmtCmd(cmd, args) { return [cmd, ...args].map(shQuote).join(" "); }

async function runOne({ name, cwd, args, timeoutMs, logPath }) {
  const started = Date.now();
  return await new Promise((resolvePromise) => {
    const child = spawn("node", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    const chunks = [];
    let total = 0;
    const cap = 8 * 1024 * 1024; // keep up to 8MB in memory for scanning
    const push = (buf) => {
      chunks.push(buf);
      total += buf.length;
      // keep tail if huge
      while (total > cap && chunks.length > 1) { total -= chunks[0].length; chunks.shift(); }
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, timeoutMs);
    child.on("error", async (err) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString("utf8") + `\n[release-check] spawn error: ${err.message}\n`;
      await writeFile(logPath, out);
      resolvePromise({ exitCode: 127, signal: null, timedOut: false, wallMs: Date.now() - started, output: out, spawnError: err.message });
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      let out = Buffer.concat(chunks).toString("utf8");
      if (timedOut) out += `\n[release-check] TIMEOUT after ${timeoutMs}ms\n`;
      await writeFile(logPath, out);
      resolvePromise({ exitCode: code, signal, timedOut, wallMs: Date.now() - started, output: out, spawnError: null });
    });
  });
}

function extractBuildIds(text) {
  const ids = new Set();
  // common forms: buildId=..., "buildId":"...", "buildId": "..."
  const re = /\bbuildId["'=:\s]+([0-9a-f]{40,64})\b/gi;
  for (const m of text.matchAll(re)) ids.add(m[1].toLowerCase());
  return [...ids];
}

function markersHit(text, markers) {
  return markers.filter((re) => re.test(text)).map((re) => String(re));
}

async function hasGdbMultiarch() {
  return await new Promise((resolvePromise) => {
    const c = spawn("gdb-multiarch", ["--version"], { stdio: ["ignore", "ignore", "ignore"] });
    c.on("error", () => resolvePromise(false));
    c.on("close", (code) => resolvePromise(code === 0));
  });
}

async function prepareEngineStateArgs() {
  // Replicate sweep pattern: copy engine.{js,wasm} to temp dir with package.json {"type":"module"}
  const tmp = `/tmp/opencode/release-check-engine-state-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  const { copyFile } = await import("node:fs/promises");
  await copyFile(resolve(publicDir, "assets/engine.js"), resolve(tmp, "engine.js"));
  await copyFile(resolve(publicDir, "assets/engine.wasm"), resolve(tmp, "engine.wasm"));
  await writeFile(resolve(tmp, "package.json"), '{"type":"module"}\n');
  return { args: ["lab/tests/engine-state.mjs", resolve(tmp, "engine.js")], tmp };
}

function rowStatus({ exitCode, timedOut, spawnError, hitMarkers, foundBuildIds, buildIdReported, manifestBuildId, specialStatus }) {
  if (specialStatus) return specialStatus;
  if (spawnError) return { verdict: "FAIL", reason: `spawn error: ${spawnError}` };
  if (timedOut) return { verdict: "FAIL", reason: "timeout" };
  if (exitCode !== 0) return { verdict: "FAIL", reason: `exit ${exitCode}` };
  if (hitMarkers.length === 0) return { verdict: "FAIL", reason: "exit 0 but no PASS marker (suspicious)" };
  if (foundBuildIds.length === 0) {
    if (buildIdReported === "optional") return { verdict: "PASS", reason: "no buildId reported (allowed)" };
    return { verdict: "FAIL", reason: "no buildId reported in output" };
  }
  const mismatches = foundBuildIds.filter((id) => id !== manifestBuildId.toLowerCase());
  if (mismatches.length > 0) {
    return { verdict: "FAIL", reason: `buildId mismatch: found ${foundBuildIds.join(",")} manifest ${manifestBuildId}` };
  }
  return { verdict: "PASS", reason: "" };
}

function mdEscape(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

async function main() {
  const rows = [];
  const manifestBuildIdLower = manifestBuildId.toLowerCase();
  const onlySet = only;

  for (const runner of R) {
    if (onlySet && !onlySet.has(runner.name)) continue;

    // Determine reps / skip under --quick.
    let reps = runner.reps;
    let specialStatus = null;
    if (quick) {
      if (runner.quick === "skip") {
        rows.push({
          runner: runner.name,
          category: runner.category,
          repsRequested: 0,
          passes: 0,
          fails: 0,
          buildIdMatch: "SKIPPED-QUICK",
          wallTimes: [],
          logs: [],
          note: "skipped by --quick",
          status: "SKIPPED-QUICK",
        });
        continue;
      }
      if (runner.quick === "reps1" || runner.category === "guided") {
        reps = 1;
      }
    } else {
      // non-quick: guided runners use guidedReps (already baked in) except we keep as-is
    }

    // investigation-a may not exist yet
    const scriptPath = runner.args ? resolve(runner.cwd, runner.args[0]) : null;
    if (runner.name === "investigation-a") {
      const candidate = resolve(repo, "lab/tests/investigation-a.mjs");
      if (!existsSync(candidate)) {
        rows.push({
          runner: runner.name,
          category: runner.category,
          repsRequested: reps,
          passes: 0,
          fails: 0,
          buildIdMatch: "SKIPPED-NOT-YET-LANDED",
          wallTimes: [],
          logs: [],
          note: `missing ${candidate}`,
          status: "SKIPPED-NOT-YET-LANDED",
        });
        continue;
      }
    }

    // machine-correctness needs gdb-multiarch
    if (runner.name === "machine-correctness") {
      const ok = await hasGdbMultiarch();
      if (!ok) {
        rows.push({
          runner: runner.name,
          category: runner.category,
          repsRequested: reps,
          passes: 0,
          fails: 0,
          buildIdMatch: "NOT-COVERED",
          wallTimes: [],
          logs: [],
          note: "gdb-multiarch not found in PATH",
          status: "NOT-COVERED",
        });
        continue;
      }
    }

    // engine-state special arg prep
    let runArgs = runner.args;
    let engineTmp = null;
    if (runner.name === "engine-state") {
      const prep = await prepareEngineStateArgs();
      runArgs = prep.args;
      engineTmp = prep.tmp;
    }

    // Sanity: script exists (except engine-state which we just built args for)
    if (runArgs) {
      const sp = resolve(runner.cwd, runArgs[0]);
      if (!existsSync(sp)) {
        rows.push({
          runner: runner.name,
          category: runner.category,
          repsRequested: reps,
          passes: 0,
          fails: 0,
          buildIdMatch: "FAIL",
          wallTimes: [],
          logs: [],
          note: `runner script missing: ${sp}`,
          status: "FAIL",
        });
        continue;
      }
    }

    let passes = 0;
    let fails = 0;
    const wallTimes = [];
    const logs = [];
    const buildIdNotes = [];
    let rowNote = runner.note || "";
    let forcedStatus = null;

    for (let i = 1; i <= reps; i++) {
      const logName = `${runner.name}.rep${i}.${Date.now()}.log`;
      const logPath = resolve(logDir, logName);
      const cmd = fmtCmd("node", runArgs);
      console.log(`[release-check] START ${runner.name} rep ${i}/${reps} cwd=${runner.cwd}`);
      console.log(`[release-check]   cmd: ${cmd}`);
      console.log(`[release-check]   log: ${logPath}`);
      const result = await runOne({ name: runner.name, cwd: runner.cwd, args: runArgs, timeoutMs: runner.timeoutMs, logPath });
      const wallSec = (result.wallMs / 1000);
      wallTimes.push(`${wallSec.toFixed(1)}s`);
      logs.push(logPath);
      const foundBuildIds = extractBuildIds(result.output);
      const hit = markersHit(result.output, runner.markers);
      const status = rowStatus({
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        spawnError: result.spawnError,
        hitMarkers: hit,
        foundBuildIds,
        buildIdReported: runner.buildIdReported,
        manifestBuildId,
      });
      if (foundBuildIds.length === 0) {
        buildIdNotes.push("none");
      } else {
        const mismatches = foundBuildIds.filter((id) => id !== manifestBuildIdLower);
        if (mismatches.length === 0) buildIdNotes.push(`ok(${foundBuildIds[0].slice(0, 12)}…)`);
        else buildIdNotes.push(`MISMATCH(found=${foundBuildIds.join(",")} manifest=${manifestBuildId})`);
      }
      if (status.verdict === "PASS") {
        passes++;
        console.log(`[release-check] PASS ${runner.name} rep ${i}/${reps} wall=${wallSec.toFixed(1)}s buildIds=${foundBuildIds.join(",") || "none"}`);
      } else {
        fails++;
        console.log(`[release-check] FAIL ${runner.name} rep ${i}/${reps} wall=${wallSec.toFixed(1)}s reason=${status.reason}`);
        if (!rowNote) rowNote = status.reason;
        else rowNote += `; rep${i}: ${status.reason}`;
      }
      // keep engineTmp around (tiny) - no cleanup needed
      void engineTmp;
    }

    const buildIdMatch = buildIdNotes.every((n) => n.startsWith("ok(") || n === "none" && runner.buildIdReported === "optional")
      ? (buildIdNotes.every((n) => n.startsWith("ok(")) ? "yes" : "n/a (no buildId reported)")
      : (buildIdNotes.some((n) => n.startsWith("MISMATCH")) ? `NO (${buildIdNotes.filter(n => n.startsWith("MISMATCH")).join("; ")})` : (buildIdNotes.includes("none") ? "NO (no buildId reported)" : buildIdNotes.join("; ")));

    rows.push({
      runner: runner.name,
      category: runner.category,
      repsRequested: reps,
      passes,
      fails,
      buildIdMatch,
      wallTimes,
      logs,
      note: rowNote,
      status: fails === 0 ? "PASS" : "FAIL",
    });
  }

  // Overall verdict
  const graded = rows.filter((r) => !String(r.status).startsWith("SKIPPED") && r.status !== "NOT-COVERED");
  const green = graded.filter((r) => r.status === "PASS").length;
  const total = graded.length;
  const allGreen = total > 0 && green === total;
  const verdictLine = allGreen
    ? `RELEASE-CHECK PASS ${manifestBuildId} (${green}/${total} rows green)`
    : `RELEASE-CHECK FAIL ${manifestBuildId} (${green}/${total} rows green)`;

  // Markdown report
  const lines = [];
  lines.push(`# Release Check Report`);
  lines.push("");
  lines.push(`- Verdict: **${verdictLine}**`);
  lines.push(`- Manifest buildId: \`${manifestBuildId}\``);
  lines.push(`- Public dir: \`${publicDir}\``);
  lines.push(`- Repo: \`${repo}\``);
  lines.push(`- Generated: ${new Date().toISOString()}`);
  lines.push(`- Mode: ${quick ? "quick" : "full"}${onlySet ? ` (only=${[...onlySet].join(",")})` : ""}`);
  lines.push(`- Guided reps: ${guidedReps}`);
  lines.push(`- Log dir: \`${logDir}\``);
  lines.push("");
  lines.push(`| Runner | Category | Reps req | Passes | Fails | BuildId match | Wall times | Status | Note |`);
  lines.push(`|---|---:|---:|---:|---:|---|---|---|---|`);
  for (const row of rows) {
    lines.push(`| ${mdEscape(row.runner)} | ${mdEscape(row.category)} | ${row.repsRequested} | ${row.passes} | ${row.fails} | ${mdEscape(row.buildIdMatch)} | ${mdEscape(row.wallTimes.join(", ") || "-")} | ${mdEscape(row.status)} | ${mdEscape(row.note || "")} |`);
  }
  lines.push("");
  lines.push(`## Per-run logs`);
  lines.push("");
  for (const row of rows) {
    if (!row.logs || row.logs.length === 0) {
      lines.push(`- ${row.runner}: (no runs) ${row.note ? `- ${row.note}` : ""}`);
    } else {
      for (let i = 0; i < row.logs.length; i++) {
        lines.push(`- ${row.runner} rep ${i + 1}: \`${row.logs[i]}\``);
      }
    }
  }
  lines.push("");
  lines.push(`## Verdict`);
  lines.push("");
  lines.push(verdictLine);
  lines.push("");

  const report = lines.join("\n");
  console.log("\n" + report);
  if (outPath) {
    await writeFile(outPath, report);
    console.log(`[release-check] wrote report to ${outPath}`);
  }

  // Restore any test-written tracked evidence files (script must not commit anything).
  // Only meaningful inside a git work tree; best-effort.
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["checkout", "--", "lab/tests/"], { cwd: repo, stdio: "ignore" });
    console.log(`[release-check] restored tracked files under lab/tests/ (git checkout -- lab/tests/)`);
  } catch (e) {
    console.log(`[release-check] note: could not restore lab/tests/ via git: ${e.message}`);
  }

  process.exit(allGreen ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`[release-check] fatal: ${err.stack || err.message}`);
  // Best-effort restore on fatal too.
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["checkout", "--", "lab/tests/"], { cwd: repo, stdio: "ignore" });
  } catch {}
  process.exit(2);
});
