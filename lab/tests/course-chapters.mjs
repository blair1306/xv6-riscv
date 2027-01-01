#!/usr/bin/env node
// Exercise every advertised step in the expanded Course routes against the
// built, real xv6 guest. Long-running actions are bounded by their handlers.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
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
    await page.getByRole("button",{name:"Begin at question 1"}).click();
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
      if (!lessonText.includes("Observed at the current guest stop")) {
        await page.locator("details.course-raw summary").click().catch(()=>{});
        lessonText=await page.locator("#courseLesson").innerText();
        console.error(lessonText.slice(-5000), "TOAST:", await page.locator("#toast").innerText());
        throw new Error(`chapter ${chapter} ${step} predicate unmet`);
      }
      const obs=await page.locator(".course-observation").innerText();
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
        assert.doesNotMatch(await page.locator("#courseLesson").innerText(),/Observed at the current guest stop/);
        assert.match(await page.locator("#toast").innerText(),/Guest moved since the verified F51 uartintr stop/);
        console.log("PASS stale F52 rejected after a real guest step moved PC/position");
        break;
      }
      if (index+1<steps.length) {
        const beforeNext=await page.evaluate(()=>window.__workerCalls);
        await page.locator("#courseLesson").getByRole("button",{name:"Next question"}).click();
        assert.equal(await page.evaluate(()=>window.__workerCalls),beforeNext,`chapter ${chapter} Next question must not call worker`);
        assert.match(await page.locator("#courseLesson .course-step-count").innerText(),new RegExp(`Question ${index+2} of ${steps.length}`));
      }
      await page.locator("#toast").waitFor({state:"hidden",timeout:10000}).catch(()=>{});
      if (chapter===1) {
        await page.screenshot({path:"lab/build/course-chapters-review/chapter-1.png",fullPage:false});
        await page.setViewportSize({width:390,height:844});
        await page.screenshot({path:"lab/build/course-chapters-review/mobile-chapter-1.png",fullPage:false});
        await page.setViewportSize({width:1440,height:900});
      }
      if (chapter===5 && step==="F52") await page.screenshot({path:"lab/build/course-chapters-review/chapter-5-uart.png",fullPage:false});
      if (chapter===6 && step==="F62") await page.screenshot({path:"lab/build/course-chapters-review/chapter-6-locking.png",fullPage:false});
    }
  }
 assert.equal((await page.locator("#courseChapters .chapter-link").count()),9);
 console.log(JSON.stringify({result:"PASS course-chapters",buildId:manifest.buildId,nativeBoot:manifest.nativeBoot.passed,nativeFixture:manifest.nativeFixture.passed,passed},null,2));
} finally {await browser?.close();server.closeAllConnections();await new Promise(ok=>server.close(ok));}
