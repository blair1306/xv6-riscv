#!/usr/bin/env node
// D lesson drives bounded real-guest stops; this independently checks their rendered scheduler lanes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const publicDir=resolve(process.argv[2]||new URL("../public",import.meta.url).pathname);
assert(process.argv[2],"usage: node lab/tests/scheduler-lanes.mjs /tmp/opencode/<clone>/lab/public");
const root=resolve(publicDir,"../..");
const revision=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
const manifest=JSON.parse(await readFile(resolve(publicDir,"assets/manifest.json"),"utf8"));
assert.equal(manifest.sourceRevision,revision); assert.equal(manifest.nativeBoot?.passed,true); assert.equal(manifest.nativeFixture?.passed,true);
const server=createServer(async(req,res)=>{try{const path=resolve(publicDir,decodeURIComponent(new URL(req.url,"http://localhost").pathname).replace(/^\/+/,"")||"index.html");assert(path===publicDir||path.startsWith(publicDir+sep));res.writeHead(200,{"content-type":({".html":"text/html",".js":"text/javascript",".css":"text/css",".wasm":"application/wasm",".json":"application/json",".img":"application/octet-stream",".bin":"application/octet-stream"})[extname(path)]||"application/octet-stream","cache-control":"no-store"});res.end(await readFile(path));}catch{res.writeHead(404);res.end("missing");}});
let browser;
async function clickAndCapture(page,pattern){const button=page.getByRole("button",{name:pattern});const step=page.locator(".lesson-step").filter({has:button});await button.click();await step.waitFor({state:"visible"});await step.locator(".callout.ok").waitFor({timeout:300_000});return JSON.parse((await step.locator("pre.hexdump").textContent()).trim());}
try{
 await new Promise((ok,no)=>server.listen(0,"127.0.0.1",ok).once("error",no));
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",headless:true,args:["--no-sandbox"]});
 const page=await browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(180_000);
  await page.addInitScript(()=>{window.__workerWire=[];const Native=Worker;window.Worker=class extends Native{postMessage(data,...rest){window.__workerWire.push({direction:"request",type:data?.type,args:data?.args,requestId:data?.requestId});super.postMessage(data,...rest)}constructor(...args){super(...args);this.addEventListener("message",({data})=>{if(data.type==="reply")window.__workerWire.push({direction:"reply",requestId:data.requestId,ok:data.ok,result:data.result,error:data.error})})}}});
 await page.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:"load"});
 await page.locator("#btnShell").click();
 await page.waitForFunction(()=>{const t=document.querySelector("#terminal")?.textContent||"";return t.includes("xv6 kernel is booting")&&t.includes("init: starting sh")&&/\$ $/.test(t)&&!document.querySelector("#btnRun")?.disabled;});
 await page.locator('[data-inspector="processes"]').click();await page.waitForSelector(".scheduler-lanes");
 await page.locator('[data-inspector="guided"]').click();await page.locator("select").selectOption("D");
 await page.getByRole("button",{name:/Trace echo hello \| wc/}).waitFor({timeout:30_000});
 const d1=await clickAndCapture(page,/Trace echo hello \| wc/);
 assert.equal(d1.output?.wcOutputLine,"1 1 6");assert.equal(d1.output?.sawPrompt,true);
 await page.locator('[data-inspector="processes"]').click();await page.waitForFunction(()=>document.querySelectorAll(".scheduler-segment").length>0);
  const evidence=d1.processSamples||[];
  const capturedGenerations=evidence.filter(p=>p.allocationGeneration!=null);
 const byPid=new Map();for(const p of evidence){if(!byPid.has(p.pid))byPid.set(p.pid,[]);byPid.get(p.pid).push(p)}
 const transitions=[...byPid].flatMap(([pid,xs])=>xs.slice(1).flatMap((x,i)=>x.state!==xs[i].state?[{pid,from:xs[i].state,to:x.state,fromTick:xs[i].tick,toTick:x.tick}]:[]));
 const children=[...new Set([...(d1.echoPids||[]),...(d1.wcPids||[])])];
   const rendered=await page.evaluate(()=>({segments:[...document.querySelectorAll(".scheduler-segment")].map(e=>({pid:Number(e.dataset.pid),generation:e.dataset.generation||null,tick:e.dataset.tick,state:e.dataset.state,source:e.dataset.source,owned:e.dataset.owned==="true",chan:e.dataset.chan,hasSpan:e.hasAttribute("data-from")||e.hasAttribute("data-to"),width:getComputedStyle(e).width})),lanes:[...document.querySelectorAll(".scheduler-lane")].map(e=>({pid:e.dataset.lanePid,generation:e.dataset.laneGeneration,label:e.innerText})),shapes:Object.fromEntries(["running","runnable","sleeping","zombie"].map(state=>{const e=document.querySelector(`.scheduler-segment.state-${state}`),c=e&&getComputedStyle(e);return [state,c?`${c.borderRadius}|${c.transform}|${c.clipPath}`:null]})),owners:[...document.querySelectorAll(".scheduler-owner")].map(e=>({pid:Number(e.dataset.pid),tick:e.dataset.tick,owned:e.dataset.owned,text:e.textContent}))}));
  if(process.env.SCHEDULER_DESKTOP_SCREENSHOT) await page.locator(".scheduler-lanes").screenshot({path:process.env.SCHEDULER_DESKTOP_SCREENSHOT});
  assert(rendered.segments.every(s=>!s.hasSpan),"samples must not encode inferred state spans");
 assert(transitions.length>0,`no distinct-state PID transition in lesson samples: ${JSON.stringify(evidence)}`);
  const renderedTransitions=transitions.filter(t=>rendered.segments.some(s=>s.pid===t.pid&&s.tick===t.fromTick&&s.state===t.from)&&rendered.segments.some(s=>s.pid===t.pid&&s.tick===t.toTick&&s.state===t.to));
  assert(renderedTransitions.length>0,`point samples did not retain transition endpoints ${JSON.stringify(transitions)}; rendered=${JSON.stringify(rendered.segments)}`);
  assert(rendered.segments.every(s=>parseFloat(s.width)>=12),"sample points must stay visibly sized on desktop");
  assert.equal(new Set(Object.values(rendered.shapes)).size,4,`state marker shapes should differ non-color: ${JSON.stringify(rendered.shapes)}`);
  if(capturedGenerations.length){
    const generationKeys=new Set(capturedGenerations.map(p=>`${p.pid}:${p.allocationGeneration}`));
    assert([...generationKeys].every(key=>rendered.segments.some(s=>`${s.pid}:${s.generation}`===key)),
      `captured allocation generations must identify rendered lanes: ${JSON.stringify([...generationKeys])}`);
    assert([...generationKeys].every(key=>rendered.lanes.some(l=>`${l.pid}:${l.generation}`===key&&l.label.includes(`gen ${key.split(":")[1]}`))),
      `available allocation identity must be visible in lane label: ${JSON.stringify(rendered.lanes)}`);
  }
 for(const pid of children)assert(rendered.segments.some(s=>s.pid===pid),`missing pipeline child lane pid=${pid}; echo=${JSON.stringify(d1.echoPids)} wc=${JSON.stringify(d1.wcPids)}`);
 const ownerSeries=[...rendered.owners].sort((a,b)=>BigInt(a.tick)<BigInt(b.tick)?-1:BigInt(a.tick)>BigInt(b.tick)?1:0);
 const ownerPair=ownerSeries.slice(1).map((x,i)=>({fromPid:ownerSeries[i].pid,toPid:x.pid,fromTick:ownerSeries[i].tick,toTick:x.tick})).find(x=>x.fromPid!==x.toPid);
 assert(ownerPair,`no observed hart-0 ownership transition in D capture; markers=${JSON.stringify(rendered.owners)} samples=${JSON.stringify(evidence)}`);
 const ownershipTransition=ownerPair;
  assert(rendered.owners.every(x=>x.owned==="true"));
  assert(rendered.owners.every(x=>x.text==="◆"),"hart ownership uses a separate visible diamond marker");
 assert(await page.locator(".scheduler-boundary").innerText().then(x=>x.includes("Recording since")));
 assert(await page.locator(".scheduler-segment.state-sleeping[data-chan]:not([data-chan=''])").count()>0);
   assert(await page.locator(".scheduler-lanes").innerText().then(x=>x.includes("Each marker is one observed point")));
  const chosen=renderedTransitions[0], sampleTick=chosen.fromTick;
  const sampleButton=page.locator(`.scheduler-segment[data-pid="${chosen.pid}"][data-tick="${sampleTick}"]`);
  await sampleButton.focus();
  const scrollBefore=await page.evaluate(()=>scrollY);
  await page.keyboard.press("Enter");
  await page.waitForSelector(`.scheduler-selection[data-selected-pid="${chosen.pid}"][data-selected-tick="${sampleTick}"]`);
  const beforeRestore=await page.evaluate(()=>({wire:window.__workerWire.length,selected:document.querySelector(".scheduler-selection")?.textContent}));
  assert.match(beforeRestore.selected,/RUNNING|RUNNABLE|SLEEPING|ZOMBIE/);
  assert.match(beforeRestore.selected,/Recorded stop provenance:/);
  assert.equal(await page.locator(".scheduler-selection button").count(),1);
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute("aria-pressed")),"true","keyboard selection must retain focus on the persistent selected point");
  assert.equal(await page.evaluate(()=>scrollY),scrollBefore,"view-only selection must preserve scroll position");
  assert.equal(beforeRestore.wire,await page.evaluate(()=>window.__workerWire.length),"view-only sample selection must not issue worker RPC");
  assert.equal(await sampleButton.getAttribute("aria-pressed"),"true","selected point has a non-color selected state");
  await page.locator(".scheduler-selection button").click();
  await page.waitForFunction(()=>window.__workerWire.some(x=>x.direction==="request"&&x.type==="seek"));
  const seek=await page.evaluate(()=>window.__workerWire.filter(x=>x.type==="seek"));
  assert(seek.some(x=>x.direction==="request"&&String(x.args?.position)===sampleTick),"explicit restore must seek the selected tick");
  await page.waitForFunction(()=>window.__workerWire.some(x=>x.direction==="reply"&&window.__workerWire.find(y=>y.direction==="request"&&y.requestId===x.requestId)?.type==="seek"));
  const seekReply=await page.evaluate(()=>window.__workerWire.find(x=>x.direction==="reply"&&window.__workerWire.find(y=>y.direction==="request"&&y.requestId===x.requestId)?.type==="seek"));
  assert.equal(seekReply.ok,true,"guarded explicit restore should succeed for retained sample");
  await page.waitForFunction(()=>!document.querySelector(".scheduler-selection"),null,{timeout:10_000});
  const geometry=await page.evaluate(()=>({width:innerWidth,docWidth:document.documentElement.scrollWidth,height:innerHeight,scrollHeight:document.documentElement.scrollHeight,panel:document.querySelector("#inspectorBody")?.scrollHeight}));
  assert(geometry.docWidth<=geometry.width+1,"desktop layout should not overflow horizontally");
  await page.setViewportSize({width:390,height:844});
  const mobile=await page.evaluate(()=>({width:innerWidth,docWidth:document.documentElement.scrollWidth,selection:!!document.querySelector(".scheduler-selection")}));
  assert(mobile.docWidth<=mobile.width+1,"mobile layout should not overflow horizontally");
  assert.equal(mobile.selection,false,"restore discontinuity must invalidate the prior sample selection");
  const retained=page.locator(".scheduler-segment").first();
  await retained.focus();
  const mobileMarkerWidth=await retained.evaluate(el=>parseFloat(getComputedStyle(el).width));
  assert(mobileMarkerWidth>=12,`mobile point marker is too small: ${mobileMarkerWidth}px`);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".scheduler-selection");
  await page.locator(".scheduler-lanes-controls button").click();
  await page.waitForFunction(()=>!document.querySelector(".scheduler-selection"));
  assert(await page.locator(".scheduler-segment").count()>=1,"clearing samples should restart from fresh observed points");
  if(process.env.SCHEDULER_SCREENSHOT) await page.screenshot({path:process.env.SCHEDULER_SCREENSHOT,fullPage:true});
  console.log(JSON.stringify({verdict:"PASS",buildId:manifest.buildId,revision,transitions,ownershipTransition,ownerMarkers:rendered.owners,allocationGenerations:[...new Set(capturedGenerations.map(p=>p.allocationGeneration))],children,renderedTransitions,seek,seekReply,geometry,mobile},null,2));
}finally{await browser?.close();await new Promise(ok=>server.close(ok));}
