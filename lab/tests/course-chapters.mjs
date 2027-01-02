#!/usr/bin/env node
// Exercise every advertised step in the expanded Course routes against the
// built, real xv6 guest. Long-running actions are bounded by their handlers.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";
const root = resolve(new URL("../public", import.meta.url).pathname);
const manifest = JSON.parse(await readFile(resolve(root, "assets/manifest.json"), "utf8"));
const metadata = JSON.parse(await readFile(resolve(root, "assets/metadata.json"), "utf8"));
assert.equal(manifest.nativeBoot?.passed, true);
assert.equal(manifest.nativeFixture?.passed, true, "Chapter 3 requires native lazy_alloc fixture");
const mime = { ".html":"text/html", ".js":"text/javascript", ".css":"text/css", ".wasm":"application/wasm", ".json":"application/json", ".img":"application/octet-stream", ".bin":"application/octet-stream" };
const server = createServer(async (req,res) => { try { const p=decodeURIComponent(new URL(req.url,"http://local").pathname); const f=resolve(root,`.${p==="/"?"/index.html":p}`); assert(f===root||f.startsWith(root+sep)); res.writeHead(200,{"content-type":mime[extname(f)]||"application/octet-stream"});res.end(await readFile(f)); } catch {res.writeHead(404);res.end();} });
await new Promise((ok,fail)=>server.listen(0,"127.0.0.1",ok).once("error",fail));
let browser;
const timeout=Number(process.env.COURSE_TEST_TIMEOUT_MS||240000);
const reviewDir=process.env.COURSE_REVIEW_DIR ? resolve(process.env.COURSE_REVIEW_DIR) : "";
if (reviewDir) {
  assert(reviewDir.startsWith("/tmp/opencode/"), "COURSE_REVIEW_DIR must be a fresh directory under /tmp/opencode");
  await mkdir(reviewDir, { recursive: false });
}
try {
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",headless:true,args:["--no-sandbox"]});
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 page.on("dialog",d=>d.accept());
 await page.addInitScript(() => {
   window.__workers=[]; window.__workerCalls=0; window.__workerGeneration=0;
   const RealWorker=window.Worker;
   window.Worker=class extends RealWorker {
     constructor(...args) { super(...args); window.__workers.push(this); this.addEventListener("message",({data})=>{if(data?.type==="reply"&&data.generation!==undefined)window.__workerGeneration=data.generation;}); }
     postMessage(message,...rest) { window.__workerCalls++; return super.postMessage(message,...rest); }
   };
 });
 const workerCall=async(type,args={})=>page.evaluate(({type,args})=>new Promise((resolve,reject)=>{
   const worker=window.__workers.at(-1), requestId=`review-${Date.now()}-${Math.random()}`;
   const timer=setTimeout(()=>reject(new Error(`${type} request timed out`)),30000);
   const handler=({data})=>{if(data?.type!=="reply"||data.requestId!==requestId)return;clearTimeout(timer);worker.removeEventListener("message",handler);data.ok?resolve(data.result):reject(new Error(data.error?.message||"worker request failed"));};
   worker.addEventListener("message",handler); worker.postMessage({type,requestId,generation:window.__workerGeneration,args});
 }),{type,args});
 await page.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:"load"});
 await page.waitForFunction(()=>document.querySelector("#statusBadge")?.innerText!=="starting",null,{timeout});
 await page.locator("#btnLayout").click();
  const passed=[];
  let routes = [
    [1, ["A6"]], [2, ["B1", "B2"]], [3, ["C1", "C2"]],
    [5, ["F51", "F52"]], [6, ["F61", "F62"]],
    [7, ["D1"]], [8, ["E1", "E2"]],
  ];
  if (process.env.COURSE_CHAPTER_ONLY) routes = routes.filter(([chapter]) => chapter === Number(process.env.COURSE_CHAPTER_ONLY));
  let protectedBreakpoints = null;
   for (const [chapter, steps] of routes) {
     const beforeNavigation=await page.evaluate(()=>window.__workerCalls);
     await page.locator("#courseChapters .chapter-link").nth(chapter).click();
     assert.equal(await page.locator("#courseLesson .course-map-node").count() > 0, true, `chapter ${chapter} needs its evidence path presentation`);
      assert.match(await page.locator("#courseLesson .course-progress").innerText(), new RegExp(`0 of ${steps.length} checked · ${steps.length} not checked`), `chapter ${chapter} starts with exact unchecked progress`);
     assert.match(await page.locator("#courseLesson").innerText(), /Reading goal:/);
     assert.match(await page.locator("#courseLesson").innerText(), /Official assignment links|Reading and official assignment links only/);
     assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 0, `chapter ${chapter} selection is not a current step before Begin`);
      await page.getByRole("button",{name:"Begin at question 1"}).click();
      assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 1, `chapter ${chapter} marks exactly one active question`);
      assert.equal(await page.evaluate(() => document.activeElement.matches("#courseLesson .course-step h2")), true, `chapter ${chapter} Begin focuses the visible question`);
      assert.equal(await page.locator("#courseLesson .course-action-controls button").count(), 1, `${chapter}/${steps[0]} offers its one existing live action`);
      assert.doesNotMatch(await page.locator("#courseLesson").innerText(), /\b(?:predicate|bounded action|verified progress|fixture verification)\b/i, `${chapter} does not expose developer-only check wording`);
      assert.match(await page.locator("#courseLesson .course-action").innerText(), /(?:run|submit|stop|continue|read|inspect|boot|check|queue)/i, `${chapter} names the action xv6 will take`);
      assert.match(await page.locator("#courseLesson .course-interpretation").innerText(), /^How to read this/i, `${chapter} distinguishes the explanation from recorded results`);
    assert.equal(await page.evaluate(()=>window.__workerCalls),beforeNavigation,`chapter ${chapter} navigation/selection must not call worker`);
    for (let index=0; index<steps.length; index++) {
      const step=steps[index];
      if ((chapter===5 && step==="F51") || (chapter===6 && step==="F61")) {
        const current=await workerCall("breakpoint",{action:"list"});
        if (protectedBreakpoints===null) protectedBreakpoints=(current.breakpoints||[]).map(bp=>"0x"+BigInt(bp.addr).toString(16)).sort();
      }
      if ((chapter===5 && step==="F52") || (chapter===6 && step==="F61")) {
        const panic="0x"+BigInt(metadata.kernel.symbols.panic.addr).toString(16);
        await workerCall("breakpoint",{action:"set",addr:panic,image:"kernel"});
        if (!protectedBreakpoints.includes(panic)) protectedBreakpoints.push(panic);
        protectedBreakpoints.sort();
      }
      console.log(`starting chapter ${chapter} ${step}`);
      await page.locator("#courseLesson .course-action-controls button").click();
      await page.waitForFunction(()=>{const b=document.querySelector("#courseLesson .course-action-controls button");return !b||!b.disabled;},null,{timeout});
      let lessonText=await page.locator("#courseLesson").innerText();
      assert.doesNotMatch(lessonText, /\b(?:predicate|bounded action|verified progress|fixture verification|B1|B2|B3a|B3b)\b/i, `${chapter}/${step} keeps internal check wording out of the visible Course result`);
      if (!lessonText.includes("xv6 is paused here")) {
        await page.locator("details.course-raw summary").click().catch(()=>{});
        lessonText=await page.locator("#courseLesson").innerText();
        console.error(lessonText.slice(-5000), "TOAST:", await page.locator("#toast").innerText());
        throw new Error(`chapter ${chapter} ${step} predicate unmet`);
      }
      const obs=await page.locator(".course-observation").innerText();
      const observedCount=await page.locator("#courseLesson .course-map-node.observed").count();
      assert.match(await page.locator("#courseLesson .course-progress").innerText(), new RegExp(`${observedCount} of ${steps.length} checked · ${steps.length-observedCount} not checked`), `chapter ${chapter} progress must match its recorded checks`);
      assert(observedCount>=1,`chapter ${chapter} must expose at least the just-checked question`);
       assert.equal(await page.locator("#courseLesson .course-action-controls button").count(), 0, "verified question presents no duplicate action");
       assert.equal(await page.locator("#courseLesson .course-evidence-values").count(), 1, "verified result includes compact labeled real values");
       const evidenceChecks = {
         A6: /init: starting sh|shell prompt|observed.*open/i,
         B1: /echo child PID \d+.*shell PID \d+/i,
         B2: /a7=0x10.*a0=0x1.*a2=0x5.*hello/i,
          C1: /prior page-table entry was invalid.*read-only lookup did not change the mapping/i,
          C2: /handled the fault.*valid mapping.*same process.*same instruction address/i,
         F51: /UART_RX event.*byte 10.*uartintr/i,
         F52: /consoleintr.*a0=0xa \(10\)/i,
         F61: /locked 0→1→1.*ticks/i,
         F62: /locked=0.*ticks=/i,
         D1: /echo hello \| wc.*pipe.*blocking/i,
         E1: /real nonempty redo-log transactions.*completed/i,
          E2: /paired disk copies differed as expected.*before-commit.*after-commit.*cat note.*printed hello/i,
       }[step];
      if (evidenceChecks) assert.match(obs, evidenceChecks, `${chapter}/${step} must retain its chapter-specific live values`);
      const howChecks = {
          A6: /real UART shell prompt.*recorded open, fork, and exec/i,
          B1: /submitted.*stopped at echo.s entry.*compared the observed child PID/i,
          B2: /just before the write system call.*registers for the buffer address and length.*read those bytes/i,
          C1: /saved native-QEMU fault.*this kernel and disk.*live store fault.*prior PTE/i,
          C2: /continued through .*vmfault.*same process and PC/i,
          F51: /queued a fresh newline.*UART receive event.*interrupt cause.*uartintr/i,
          F52: /from that UART handler.*a0.*argument.*consoleintr/i,
          F61: /three .*clockintr.*code locations identified from this build.s source and disassembly.*samples, not a continuous trace/i,
          F62: /return from .*release.*earlier held sample.*does not claim what happened between/i,
          D1: /real pipeline.*events actually captured/i,
          E1: /completed nonempty log transactions.*header-commit.*home-install.*header-clear/i,
          E2: /rebooted real disk branches.*before and after commit.*read back/i,
      }[step];
      if (howChecks) assert.match(obs, howChecks, `${chapter}/${step} must explain how its displayed values were collected`);
       const renderedChecks = {
         A6: /UART prompt bytes[\s\S]*2420/i,
         B1: /Echo process[\s\S]*PID \d+[\s\S]*Shell process[\s\S]*PID \d+/i,
         B2: /Syscall[\s\S]*a7=0x10[\s\S]*User address \/ bytes[\s\S]*68656c6c6f/i,
         B3a: /Privilege \/ cause[\s\S]*S · 8[\s\S]*sepc \/ trap PC/i,
         B3b: /Original ecall[\s\S]*Saved trapframe\.epc/i,
         C1: /Fault address \/ cause[\s\S]*Prior invalid PTE · level \d+[\s\S]*0x[0-9a-f]+ · V=0/i,
         C2: /Installed flags[\s\S]*vmfault return PC[\s\S]*Returned physical page \(a0\)[\s\S]*Retry PC \/ store/i,
         F51: /Received byte[\s\S]*10 \(newline\)[\s\S]*Interrupt \/ handler/i,
         F52: /consoleintr argument[\s\S]*\(10\)/i,
         F61: /Before acquire[\s\S]*locked=0 · ticks=\d+[\s\S]*After tick update[\s\S]*locked=1 · ticks=\d+/i,
         F62: /After release[\s\S]*locked=0 · ticks=\d+/i,
         D1: /Observed processes[\s\S]*PID \d+[\s\S]*Observed output[\s\S]*1 1 6/i,
         E1: /Transactions[\s\S]*\d+[\s\S]*Write order[\s\S]*log data → header commit → home install → header clear/i,
         E2: /Before commit[\s\S]*home bytes unchanged[\s\S]*After commit[\s\S]*hello line present/i,
       }[step];
       if (renderedChecks) assert.match(await page.locator(".course-evidence-values").innerText(), renderedChecks, `${chapter}/${step} accessible value summary must show actual recorded fields`);
       assert.doesNotMatch(await page.locator(".course-evidence-values").innerText(), /\b(?:undefined|null)\b/i, `${chapter}/${step} values must not render missing fields as JavaScript tokens`);
       passed.push({chapter,step,observation:obs.slice(0,500)});
      if (chapter===5 || chapter===6) {
        const current=await workerCall("breakpoint",{action:"list"});
        const addresses=(current.breakpoints||[]).map(bp=>"0x"+BigInt(bp.addr).toString(16)).sort();
        assert.deepEqual(addresses,protectedBreakpoints,`temporary Chapter 5/6 breakpoints must be removed while preserving all pre-existing breakpoints after ${step}`);
      }
      console.log(`finished chapter ${chapter} ${step}`);
      if (process.env.COURSE_TEST_STALE_F52 === "1" && chapter === 5 && step === "F51") {
        await workerCall("step");
        await page.locator("#courseLesson").getByRole("button",{name:"Next question"}).click();
        await page.locator("#courseLesson .course-action-controls button").click();
        await page.waitForFunction(()=>{const b=document.querySelector("#courseLesson .course-action-controls button");return !b||!b.disabled;},null,{timeout});
        assert.match(await page.locator(".course-observation-status").innerText(),/Recorded earlier — xv6 has moved/);
        assert.match(await page.locator("#toast").innerText(),/Guest moved since the verified F51 uartintr stop/);
        console.log("PASS stale F52 rejected after a real guest step moved PC/position");
        break;
      }
      if (index+1<steps.length) {
        const beforeNext=await page.evaluate(()=>window.__workerCalls);
       await page.locator("#courseLesson").getByRole("button",{name:"Next question"}).click();
       assert.equal(await page.evaluate(()=>window.__workerCalls),beforeNext,`chapter ${chapter} Next question must not call worker`);
       assert.equal(await page.locator("#courseLesson .course-map-node[aria-current=step]").count(), 1, "Next advances the accessible current-step marker");
       assert.equal(await page.evaluate(() => document.activeElement.matches("#courseLesson .course-step h2")), true, "Next focuses the visible question heading");
        assert.match(await page.locator("#courseLesson .course-step-count").innerText(),new RegExp(`Question ${index+2} of ${steps.length}`));
      }
      await page.locator("#toast").waitFor({state:"hidden",timeout:10000}).catch(()=>{});
      if (reviewDir && chapter===1) {
        await page.screenshot({path:`${reviewDir}/chapter-1.png`,fullPage:false});
        await page.setViewportSize({width:390,height:844});
        await page.screenshot({path:`${reviewDir}/mobile-chapter-1.png`,fullPage:false});
        await page.setViewportSize({width:1440,height:900});
      }
      if (reviewDir && chapter===5 && step==="F52") await page.screenshot({path:`${reviewDir}/chapter-5-uart.png`,fullPage:false});
      if (reviewDir && chapter===6 && step==="F62") await page.screenshot({path:`${reviewDir}/chapter-6-locking.png`,fullPage:false});
    }
  }
 assert.equal((await page.locator("#courseChapters .chapter-link").count()),9);
 console.log(JSON.stringify({result:"PASS course-chapters",buildId:manifest.buildId,nativeBoot:manifest.nativeBoot.passed,nativeFixture:manifest.nativeFixture.passed,passed},null,2));
} finally {await browser?.close();server.closeAllConnections();await new Promise(ok=>server.close(ok));}
