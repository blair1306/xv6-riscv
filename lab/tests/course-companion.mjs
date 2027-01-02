#!/usr/bin/env node
// Focused, real-guest test for the Course Companion. No screenshot or evidence
// artifacts are written; requires the built public/assets and pinned Playwright.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(new URL("../public", import.meta.url).pathname);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true, "native QEMU boot gate must pass");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json", ".img": "application/octet-stream", ".bin": "application/octet-stream", ".webmanifest": "application/manifest+json" };
let server, browser;
server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://local").pathname);
    const file = resolve(root, `.${path === "/" ? "/index.html" : path}`);
    assert(file === root || file.startsWith(root + sep), "request escaped static root");
    res.writeHead(200, { "content-type": mime[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((ok, fail) => server.listen(0, "127.0.0.1", ok).once("error", fail));
const base = `http://127.0.0.1:${server.address().port}/`;
const timeout = Number(process.env.COURSE_TEST_TIMEOUT_MS || 180_000);
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    window.__workerCalls = 0;
    window.__workers = [];
    window.__holdWorkerType = null;
    window.__heldWorkerMessage = null;
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      constructor(...args) { super(...args); window.__workers.push(this); }
      postMessage(message, ...rest) {
        window.__workerCalls++;
        if (window.__holdWorkerType === message?.type && !window.__heldWorkerMessage) {
          const worker = this;
          window.__heldWorkerMessage = { message, release: () => Reflect.apply(RealWorker.prototype.postMessage, worker, [message, ...rest]) };
          return;
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector("#statusBadge")?.innerText !== "starting", null, { timeout });
  await page.locator("#btnWelcomeClose").click();
  assert.equal(await page.locator(".skip-link").getAttribute("href"), "#main");
  assert.equal(await page.locator("#main").getAttribute("tabindex"), "-1");
  assert.match(await (await page.request.get(new URL("sw.js", base).href)).text(), /"course\.js"/, "new module must be included in the service-worker shell cache");
  assert.equal(await page.locator("#btnLayout").getAttribute("aria-label"), "Switch to Course Companion layout");

  // Keep a recognizable Explorer state, and prove selection itself has no RPC.
  await page.locator('[data-inspector="processes"]').click();
  const explorerInspector = await page.locator("[data-inspector].active").getAttribute("data-inspector");
  const welcomeWasHidden = await page.locator("#welcomeCard").evaluate((card) => card.hidden);
  await page.locator("#btnLayout").click();
  assert.equal(await page.locator("#welcomeCard").evaluate((card) => card.hidden), welcomeWasHidden, "layout switch must not overwrite welcome dismissal state");
  assert.equal(await page.locator("#courseHeading").innerText(), "Course Companion");
  assert.doesNotMatch(await page.locator("#courseLesson").innerText(), /\b(?:B1|B2|B3a|B3b|predicate|bounded action|verified progress)\b/i, "Course orientation uses learner-facing wording, not internal IDs or check terminology");
  assert.equal(await page.evaluate(() => document.activeElement.id), "courseHeading");
  const desktopScroll = await page.evaluate(() => {
    const main = document.querySelector("#main");
    return { clientHeight: main.clientHeight, scrollHeight: main.scrollHeight, overflowY: getComputedStyle(main).overflowY };
  });
  assert(desktopScroll.scrollHeight > desktopScroll.clientHeight, `desktop course should own a reachable scroll area: ${JSON.stringify(desktopScroll)}`);
  assert.match(desktopScroll.overflowY, /auto|scroll/);
  await page.locator("#main").evaluate((main) => { main.scrollTop = main.scrollHeight; });
  await page.locator(".course-assignments a").last().waitFor({ state: "visible" });
  await page.locator("#main").evaluate((main) => { main.scrollTop = 0; });
  await page.locator("#btnTheme").click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await page.locator("#btnTheme").click();
  await page.locator("#btnLayout").click();
  assert.equal(await page.locator("#welcomeCard").evaluate((card) => card.hidden), true);
  await page.locator("#btnLayout").click();
  await page.locator("#btnLayout").click();
  await page.locator("#btnLayout").click();
  assert.equal(await page.locator("#welcomeCard").evaluate((card) => card.hidden), true, "dismissed welcome remains dismissed across layouts");
  const initialCourseCalls = await page.evaluate(() => window.__workerCalls);
  assert.equal(await page.locator("#courseChapters .chapter-link").count(), 9, "overview plus all eight book chapters");
  assert.equal(await page.locator("#courseChapters .chapter-link").nth(8).innerText(), "8. File system");
  const links = await page.locator(".course-assignment a").evaluateAll((nodes) => nodes.map((a) => a.href));
  assert.equal(new Set(links).size, 9, "each official assignment link is distinct");
  for (const label of ["System calls", "Page tables", "Traps", "Copy-on-write fork", "Locks", "Network driver", "File system", "mmap", "Multithreading"]) {
    assert(links.some((url) => url.endsWith(`/labs/${({ "System calls":"syscall", "Page tables":"pgtbl", "Traps":"traps", "Copy-on-write fork":"cow", "Locks":"lock", "Network driver":"net", "File system":"fs", mmap:"mmap", Multithreading:"thread" })[label]}.html`)), `missing exact official lab URL for ${label}`);
  }
  for (let i = 1; i <= 8; i++) {
    await page.locator("#courseChapters .chapter-link").nth(i).click();
    assert(await page.locator("#courseLesson .course-map-node").count() > 0, `chapter ${i} has a purposeful evidence path`);
    assert.match(await page.locator("#courseLesson .course-progress").innerText(), /0 of \d+ checked · \d+ not checked/);
    assert.match(await page.locator("#courseLesson").innerText(), /Reading goal:/);
    assert.match(await page.locator("#courseLesson").innerText(), /Official assignment links|Reading and official assignment links only/);
    assert.equal(await page.locator("#courseLesson .course-action-controls").count(), 0, "navigation alone does not expose or run an action");
    assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 0, "chapter selection is not a current question before Begin");
  }
  assert.equal(await page.evaluate(() => window.__workerCalls), initialCourseCalls, "chapter navigation must not make worker requests");
  await page.locator("#courseChapters .chapter-link").nth(4).click();
  assert.match(await page.locator("#courseHeading").innerText(), /Chapter 4: Traps and system calls/);
  assert.match(await page.locator("#courseLesson").innerText(), /opening a question only changes the lesson view/i);
  await page.getByRole("button", { name: "Begin at question 1" }).click();
  assert.match(await page.locator("#courseLesson").innerText(), /which process is poised to print/i);
  assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 1, "Begin marks exactly one current step");
  assert.match(await page.locator("#courseLesson .course-progress").getAttribute("aria-valuenow"), /^0$/);
  assert.equal(await page.evaluate(() => document.activeElement.matches("#courseLesson .course-step h2")), true, "Begin focuses the visible question");
  assert.equal(await page.getByRole("button", { name: /Continue walkthrough/ }).count(), 0, "an open walkthrough has no redundant restart-to-question-1 button");
  assert.equal(await page.evaluate(() => window.__workerCalls), initialCourseCalls, "opening and selecting a question must not make worker requests");
  assert.equal(await page.locator("#courseLesson .course-action-controls").count(), 1);
  assert.equal(await page.locator("#courseLesson .course-action-controls button").count(), 1, "the question has exactly one primary live check");
  assert.equal(await page.locator("#courseLesson .course-open-explorer").innerText(), "Open Explorer (full workbench)", "Explorer is available before any result has been verified");
  assert.match(await page.locator("#courseLesson .course-map-node[aria-current=step]").innerText(), /not checked yet/i);
  assert.equal(await page.locator("#courseLesson .course-step-nav").count(), 0, "no Next before the live check confirms this question");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.matches("#courseLesson .course-action-controls button")), true, "keyboard Tab reaches the sole question action after the focused prompt");

  // A held toolbar Run and a crashed worker both disable a ready Course action.
  await page.evaluate(() => { window.__holdWorkerType = "run"; });
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => window.__heldWorkerMessage?.message?.type === "run", null, { timeout: 10_000 });
  assert.equal(await page.locator("#courseLesson .course-action-controls button").isDisabled(), true, "Course actions stay disabled while toolbar Run is active");
  assert.match(await page.locator("#courseLesson [data-course-action-blocked]").innerText(), /xv6 is running\. Pause it/i);
  await page.evaluate(() => window.__workers.at(-1).onerror?.({ message: "test worker failure path" }));
  await page.locator("#crashBanner").waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await page.locator("#courseLesson .course-action-controls button").isDisabled(), true, "Course actions stay disabled after worker failure");
  assert.match(await page.locator("#courseLesson [data-course-action-blocked]").innerText(), /worker is unavailable.*Restart from clean image.*previous live state was lost/i);
  await page.evaluate(() => { window.__heldWorkerMessage = null; window.__holdWorkerType = null; });
  await page.locator("#btnRestartWorker").click();
  await page.waitForFunction(() => /paused at entry/i.test(document.querySelector("#statusBadge")?.innerText || "") && document.querySelector("#crashBanner")?.hidden && !document.querySelector("#courseLesson .course-action-controls button")?.disabled, null, { timeout });

  // A declined clean-shell restart is the one cancellation with proven
  // unchanged state. Other cancellations make no such claim.
  const entryPosition = await page.locator("#positionLabel").innerText();
  let declinedPrompt = "";
  await page.once("dialog", (dialog) => { declinedPrompt = dialog.message(); dialog.dismiss(); });
  await page.locator("#courseLesson .course-action-controls button").click();
  await page.waitForFunction(() => /Restart declined; xv6 was not changed/i.test(document.querySelector("#courseLesson .course-live-status")?.innerText || ""), null, { timeout });
  assert.match(declinedPrompt, /restores the pristine disk.*discards current live state and disk changes.*clears timeline\/history and recorded Course results/i);
  assert.equal(await page.locator("#positionLabel").innerText(), entryPosition, "declining a reset leaves the guest at its original position");
  assert.equal(await page.locator("#courseLesson details.course-action-error").count(), 1, "reset diagnostic remains collapsed");

  // Start the first existing B1 action, navigate while it is pending, and
  // return. No second guest action may be started and navigation cannot jump.
  await page.evaluate(() => { window.__holdWorkerType = "reset"; });
  await page.once("dialog", (dialog) => dialog.accept());
  await page.locator("#courseLesson .course-action-controls button").click();
  await page.waitForFunction(() => window.__heldWorkerMessage?.message?.type === "reset", null, { timeout: 10_000 });
  const inlineRunning = page.locator("#courseLesson .course-live-status");
  await inlineRunning.waitFor({ state: "visible" });
  assert.match(await inlineRunning.innerText(), /Running this check in xv6.*waiting for the guest to respond/i, "held real guest action has local, truthful running status");
  assert.equal(await page.locator("#courseLesson .course-action-controls button").isDisabled(), true, "the owning action is disabled while held");
  const statusBox = await inlineRunning.boundingBox();
  const actionBox = await page.locator("#courseLesson .course-action-controls button").boundingBox();
  assert(statusBox && actionBox && statusBox.y >= actionBox.y, "inline status is adjacent to and below its owning action");
  const duringCalls = await page.evaluate(() => window.__workerCalls);
  await page.locator("#courseLesson .course-action-controls button").click({ force: true });
  assert.equal(await page.evaluate(() => window.__workerCalls), duringCalls, "busy action cannot dispatch a second guest request");
  await page.locator("#courseChapters .chapter-link").nth(5).click();
  await page.locator("#courseChapters .chapter-link").nth(4).click();
  assert.equal(await page.evaluate(() => window.__workerCalls), duringCalls, "chapter selection during a held guest request must not make RPCs");
  assert.equal(await page.locator("#courseLesson .course-action-controls button").isDisabled(), true, "no overlapping live action is enabled");
  await page.locator("#courseLesson .course-live-status").evaluate((node) => { window.__liveStatusNode = node; });
  await page.evaluate(() => { const held = window.__heldWorkerMessage; window.__heldWorkerMessage = null; window.__holdWorkerType = null; held.release(); });
  assert.equal(await page.locator("#courseHeading").innerText(), "Chapter 4: Traps and system calls");
  await page.waitForFunction(() => document.querySelector("#courseLesson")?.innerText.includes("Next question"), null, { timeout });
  assert.match(await page.locator("#courseLesson .course-live-status").innerText(), /Check complete.*recorded result is shown with this question/i);
  assert.equal(await page.locator("#courseLesson .course-live-status").evaluate((node) => node === window.__liveStatusNode), true, "live status node remains stable through the outcome update");
  assert.match(await page.locator(".course-observation").innerText(), /echo child PID \d+, distinct from observed shell PID \d+/i);
  assert.match(await page.locator(".course-observation").innerText(), /submitted.*stopped at echo.s entry.*compared the observed child PID/i);
  assert.match(await page.locator("#courseLesson").innerText(), /What xv6 showed/);
  assert.match(await page.locator(".course-observation-status").innerText(), /xv6 is paused here/);

  // Exact worker stop, terminal, and Explorer inspector survive view switches.
  const beforeSwitch = await page.evaluate(() => ({ position: document.querySelector("#positionLabel").innerText, terminal: document.querySelector("#terminal").textContent, calls: window.__workerCalls }));
  assert.match(await page.locator(".course-explorer-help").first().innerText(), /full workbench.*matching code line.*does not run or move xv6/i);
  await page.locator("#courseLesson").getByRole("button", { name: /Explore this position in Explorer/ }).click();
  assert.equal(await page.locator("#btnLayout").getAttribute("aria-label"), "Switch to Course Companion layout");
  assert.equal(await page.locator("[data-inspector].active").getAttribute("data-inspector"), explorerInspector, "Explore must not select a different inspector");
  await page.locator("#sourceView").evaluate((view) => { view.scrollTop = Math.min(120, view.scrollHeight); });
  const afterExplorer = await page.evaluate(() => ({ position: document.querySelector("#positionLabel").innerText, terminal: document.querySelector("#terminal").textContent, calls: window.__workerCalls, sourceScroll: document.querySelector("#sourceView").scrollTop }));
  assert.deepEqual({ position: afterExplorer.position, terminal: afterExplorer.terminal, calls: afterExplorer.calls }, beforeSwitch, "switching layouts must preserve exact guest stop, output, and RPC count");
  await page.locator("#btnLayout").click();
  assert.equal(await page.evaluate(() => window.__workerCalls), beforeSwitch.calls, "returning to Course must not call the worker");
  await page.locator("#btnLayout").click();
  assert.equal(await page.locator("#sourceView").evaluate((view) => view.scrollTop), afterExplorer.sourceScroll, "Explorer source scroll survives layout switches");
  assert.equal(await page.locator("[data-inspector].active").getAttribute("data-inspector"), explorerInspector);
  await page.locator("#btnLayout").click();
  assert.match(await page.locator("#courseLesson").innerText(), /Next question/);

  // Moving the real guest makes the old evidence historical. Course offers a
  // clearly named reset-to-shell rerun, not a hidden or unreliable seek.
  const beforeMove = await page.locator("#positionLabel").innerText();
  await page.locator("#btnStep").click();
  await page.waitForFunction((old) => document.querySelector("#positionLabel")?.innerText !== old, beforeMove, { timeout: 10_000 });
  assert.match(await page.locator(".course-observation-status").innerText(), /Recorded earlier — xv6 has moved/, "toolbar Step immediately refreshes the visible observation to historical");
  let restartPrompt = "";
  await page.once("dialog", async (dialog) => { restartPrompt = dialog.message(); await dialog.accept(); });
  await page.locator("#courseLesson").getByRole("button", { name: /Restart walkthrough from shell/ }).click();
  assert.match(restartPrompt, /restores the pristine disk.*discards current live state and disk changes.*clears timeline\/history and all recorded Course results.*does not restore an earlier checkpoint/i);
  await page.waitForFunction(() => (document.querySelector("#terminal")?.innerText || "").includes("init: starting sh") && /\$ $/.test(document.querySelector("#terminal")?.innerText || "") && document.querySelector("#statusBadge")?.innerText !== "running to shell", null, { timeout });
  assert.match(await page.locator("#courseLesson").innerText(), /Question 1 of 4/);
  assert.doesNotMatch(await page.locator("#courseLesson").innerText(), /xv6 is paused here/);
  await page.locator("#courseLesson .course-action-controls button").click();
  await page.waitForFunction(() => document.querySelector("#courseLesson")?.innerText.includes("Next question"), null, { timeout });

  // B2 -> B3a -> B3b are sequenced manually; no auto-jump and each action's
  // existing question check must pass against the real xv6 guest.
  const expected = [
    { id: "B2", next: "What does echo ask the kernel to write, and where does it keep those bytes?", evidence: /a7=0x10 \(SYS_write 16\).*a0=0x1.*a2=0x5.*hello/i, how: /just before the write system call.*registers for the buffer address and length.*read those bytes/i },
    { id: "B3a", next: "What changes when the CPU executes the system-call instruction?", evidence: /privilege is S, scause is 8, sepc is 0x/i, how: /attempted the write `ecall` once.*read the CPU.s privilege.*at trap entry/i },
  ];
  for (const item of expected) {
    const before = await page.evaluate(() => window.__workerCalls);
    await page.locator("#main").evaluate((main) => { main.scrollTop = main.scrollHeight; });
    await page.locator("#courseLesson").getByRole("button", { name: "Next question" }).click();
    assert.equal(await page.evaluate(() => window.__workerCalls), before, "step selection must not make worker requests");
    assert.match(await page.locator("#courseHeading").innerText(), /Chapter 4/);
    assert.equal(await page.evaluate(() => document.activeElement.matches("#courseLesson .course-step h2")), true, "Next focuses the newly selected question heading");
    assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 1);
    const questionVisibility = await page.evaluate(() => {
      const main = document.querySelector("#main").getBoundingClientRect();
      const heading = document.querySelector("#courseLesson .course-step h2").getBoundingClientRect();
      return { top: heading.top - main.top, bottom: main.bottom - heading.bottom, mainHeight: main.height };
    });
    assert(questionVisibility.top >= 0 && questionVisibility.bottom >= 0, `new question heading should be visible in the Course scroller: ${JSON.stringify(questionVisibility)}`);
    assert.match(await page.locator("#courseLesson").innerText(), new RegExp(item.next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(await page.locator("#courseLesson .course-step-nav").count(), 0);
    await page.locator("#courseLesson .course-action-controls button").click();
    await page.waitForFunction(() => document.querySelector("#courseLesson")?.innerText.includes("Next question"), null, { timeout });
    assert.match(await page.locator(".course-observation").innerText(), item.evidence);
    assert.match(await page.locator(".course-observation").innerText(), item.how);
    assert.equal(await page.locator("#courseLesson details.course-raw").count(), 1, "raw evidence is optional/collapsible");
  }
  const beforeB3b = await page.evaluate(() => window.__workerCalls);
  await page.locator("#courseLesson").getByRole("button", { name: "Next question" }).click();
  assert.equal(await page.evaluate(() => window.__workerCalls), beforeB3b, "selecting dependent B3b is navigation only");
  await page.locator("#courseLesson .course-action-controls button").click();
  await page.waitForFunction(() => !document.querySelector("#courseLesson .course-action-controls"), null, { timeout });
  assert.match(await page.locator(".course-observation").innerText(), /trapframe\.epc is 0x.*four bytes after the original ecall/i);
  assert.match(await page.locator(".course-observation").innerText(), /continued from `?uservec`?.*`?usertrap`?.*compared the saved address with the original `?ecall`?/i);
  assert.match(await page.locator("#courseLesson").innerText(), /This chapter.s questions end at xv6.s saved return address/);
  assert.equal(await page.locator("#courseLesson .course-action-controls button").count(), 0, "B4/B5 are not offered as live course steps");
  const sourceStop = await page.evaluate(() => ({ position: document.querySelector("#positionLabel").innerText, calls: window.__workerCalls }));
  await page.locator("#courseLesson").getByRole("button", { name: /Show .* in Explorer/ }).click();
  assert.equal(await page.locator('#sourceView .selected-source[data-source-line="62"]').count(), 1, "source link intentionally selects the requested line in Explorer");
  assert.equal(await page.evaluate(() => document.querySelector("#positionLabel").innerText), sourceStop.position, "opening source in Explorer must not move the guest");
  assert.equal(await page.evaluate(() => window.__workerCalls), sourceStop.calls, "opening source in Explorer must not make a worker request");
  await page.locator("#btnLayout").click();
  assert.equal(await page.evaluate(() => window.__workerCalls), sourceStop.calls);

  // While toolbar Run is in flight, the existing observation must not claim
  // that its stop is current and a Course action must be unavailable.
  await page.evaluate(() => { window.__holdWorkerType = "run"; });
  await page.locator("#btnRun").click();
  await page.waitForFunction(() => window.__heldWorkerMessage?.message?.type === "run", null, { timeout: 10_000 });
  assert.match(await page.locator(".course-observation-status").innerText(), /xv6 is running.*earlier stop/i);
  assert.match(await page.locator(".course-stop").innerText(), /xv6 is running; this earlier evidence is historical/);
  assert.match(await page.locator(".course-stop .course-explorer-help").innerText(), /full workbench.*current position, not this earlier evidence.*does not run or rewind/i);
  await page.evaluate(() => window.__workers.at(-1).onerror?.({ message: "test worker failure path" }));
  await page.locator("#crashBanner").waitFor({ state: "visible", timeout: 5_000 });
  assert.match(await page.locator(".course-observation-status").innerText(), /Worker unavailable.*earlier stop/i);
  await page.evaluate(() => { window.__heldWorkerMessage = null; window.__holdWorkerType = null; });
  await page.locator("#btnRestartWorker").click();
  await page.waitForFunction(() => /paused at entry/i.test(document.querySelector("#statusBadge")?.innerText || "") && document.querySelector("#crashBanner")?.hidden, null, { timeout });
  assert.match(await page.locator("#courseLesson").innerText(), /Question 1 of 4/);

  // Explicit reset clears stale lesson evidence and returns a real guest to _entry.
  await page.locator("#btnReset").click();
  await page.waitForFunction(() => /paused at entry/i.test(document.querySelector("#statusBadge")?.innerText || ""), null, { timeout });
  await page.waitForFunction(() => document.querySelector("#courseLesson")?.innerText.includes("Question 1 of 4"), null, { timeout });
  assert.doesNotMatch(await page.locator("#courseLesson").innerText(), /xv6 is paused here/);
  assert.deepEqual(pageErrors, [], `browser page errors: ${pageErrors.join("; ")}`);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.on("dialog", (dialog) => dialog.accept());
  await mobile.addInitScript(() => {
    window.__workerCalls = 0;
    window.__workers = [];
    window.__holdWorkerType = null;
    window.__heldWorkerMessage = null;
    const RealWorker = window.Worker;
    window.Worker = class extends RealWorker {
      constructor(...args) { super(...args); window.__workers.push(this); }
      postMessage(message, ...rest) {
        window.__workerCalls++;
        if (window.__holdWorkerType === message?.type && !window.__heldWorkerMessage) {
          const worker = this;
          window.__heldWorkerMessage = { message, release: () => Reflect.apply(RealWorker.prototype.postMessage, worker, [message, ...rest]) };
          return;
        }
        return super.postMessage(message, ...rest);
      }
    };
  });
  await mobile.goto(base, { waitUntil: "load" });
  await mobile.waitForFunction(() => document.querySelector("#statusBadge")?.innerText !== "starting", null, { timeout });
  await mobile.locator("#btnLayout").tap();
  const layoutButton = await mobile.locator("#btnLayout").evaluate((button) => ({ width: button.getBoundingClientRect().width, clientWidth: button.clientWidth, scrollWidth: button.scrollWidth }));
  assert(layoutButton.width >= 128 && layoutButton.scrollWidth <= layoutButton.clientWidth, `Course/Explorer switch label should fit on 390px: ${JSON.stringify(layoutButton)}`);
  await mobile.locator("#courseChapters .chapter-link").nth(4).tap();
  assert.equal(await mobile.locator("#courseLesson .course-progress").getAttribute("role"), "progressbar");
  const mobileLight = await mobile.locator("#courseLesson .course-map-node").first().evaluate((node) => ({ bg: getComputedStyle(node).backgroundColor, fg: getComputedStyle(node).color }));
  await mobile.locator("#btnTheme").tap();
  assert.equal(await mobile.locator("html").getAttribute("data-theme"), "dark");
  const mobileDark = await mobile.locator("#courseLesson .course-map-node").first().evaluate((node) => ({ bg: getComputedStyle(node).backgroundColor, fg: getComputedStyle(node).color }));
  assert.notDeepEqual(mobileDark, mobileLight, "mobile evidence path is visibly themed in both modes");
  await mobile.locator("#btnTheme").tap();
  assert.equal(await mobile.locator("html").getAttribute("data-theme"), "light");
  const geometry = await mobile.evaluate(() => {
    const rail = document.querySelector("#chapterRail").getBoundingClientRect();
    const active = document.querySelector("#chapterRail .active").getBoundingClientRect();
    return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, courseWidth: document.querySelector("#courseView").getBoundingClientRect().width, mainScrollHeight: document.querySelector("#main").scrollHeight, mainClientHeight: document.querySelector("#main").clientHeight, documentScrollHeight: document.documentElement.scrollHeight, viewportHeight: innerHeight, activeChapterVisible: active.left >= rail.left - 1 && active.right <= rail.right + 1 };
  });
  assert(geometry.scrollWidth <= geometry.width, `mobile page overflow: ${JSON.stringify(geometry)}`);
  assert(geometry.mainScrollHeight > geometry.mainClientHeight || geometry.documentScrollHeight > geometry.viewportHeight, `mobile content is not reachable: ${JSON.stringify(geometry)}`);
  assert.equal(await mobile.locator("#courseChapters .chapter-link").count(), 9);
  assert(geometry.activeChapterVisible, `selected compact chapter button should be fully visible: ${JSON.stringify(geometry)}`);
  await mobile.locator("#courseLesson .course-goal").waitFor({ state: "visible" });
  await mobile.locator("#courseChapters .chapter-link").nth(4).tap();
  await mobile.getByRole("button", { name: "Begin at question 1" }).tap();
  await mobile.evaluate(() => { window.__holdWorkerType = "reset"; });
  await mobile.locator("#courseLesson .course-action-controls button").tap();
  await mobile.waitForFunction(() => window.__heldWorkerMessage?.message?.type === "reset", null, { timeout: 10_000 });
  const mobileLiveStatus = mobile.locator("#courseLesson .course-live-status");
  await mobileLiveStatus.waitFor({ state: "visible" });
  assert.match(await mobileLiveStatus.innerText(), /Running this check in xv6/i);
  const mobileStatusGeometry = await mobileLiveStatus.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { left: box.left, right: box.right, viewport: innerWidth, visible: box.width > 0 && box.left >= 0 && box.right <= innerWidth };
  });
  assert(mobileStatusGeometry.visible && mobileStatusGeometry.viewport === 390, `inline status fits 390px viewport: ${JSON.stringify(mobileStatusGeometry)}`);
  await mobile.evaluate(() => { const held = window.__heldWorkerMessage; window.__heldWorkerMessage = null; window.__holdWorkerType = null; held.release(); });
  await mobile.waitForFunction(() => document.querySelector("#courseLesson")?.innerText.includes("Next question"), null, { timeout });
  const mobileCalls = await mobile.evaluate(() => window.__workerCalls);
  await mobile.locator("#main").evaluate((main) => { main.scrollTop = main.scrollHeight; });
  await mobile.locator("#courseLesson").getByRole("button", { name: "Next question" }).tap();
  assert.equal(await mobile.evaluate(() => window.__workerCalls), mobileCalls, "mobile question navigation must not make worker requests");
  assert.equal(await mobile.evaluate(() => document.activeElement.matches("#courseLesson .course-step h2")), true, "mobile Next focuses the question heading");
  const mobileQuestionVisibility = await mobile.evaluate(() => {
    const main = document.querySelector("#main").getBoundingClientRect();
    const heading = document.querySelector("#courseLesson .course-step h2").getBoundingClientRect();
    return { top: heading.top - main.top, bottom: main.bottom - heading.bottom, mainHeight: main.height };
  });
  assert(mobileQuestionVisibility.top >= 0 && mobileQuestionVisibility.bottom >= 0, `mobile question heading should be visible: ${JSON.stringify(mobileQuestionVisibility)}`);
  console.log(JSON.stringify({ result: "PASS course-companion", browser: browser.version(), buildId: manifest.buildId, nativeBoot: manifest.nativeBoot.passed, walkthrough: "real xv6 echo process, write call, trap entry, and saved return address", inlineLiveStatus: { desktopHeldRequest: true, noDoubleSend: true, completion: true, mobile390: mobileStatusGeometry }, noRpcSelections: true, toolbarObservationRefresh: true, runAndCrashGuards: true, reset: "real xv6 reset to entry; progress cleared", workerLoss: "onerror recovery UI + clean restart", mobile: { ...geometry, layoutButton } }, null, 2));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
}
