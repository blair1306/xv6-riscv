#!/usr/bin/env node
// D lesson drives bounded real-guest stops; this independently checks their rendered scheduler lanes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { readFile, mkdir } from "node:fs/promises";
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
 await page.addInitScript(()=>{window.__seekWire=[];const Native=Worker;window.Worker=class extends Native{postMessage(data,...rest){if(data?.type==="seek")window.__seekWire.push({direction:"request",args:data.args,requestId:data.requestId});super.postMessage(data,...rest)}constructor(...args){super(...args);this.addEventListener("message",({data})=>{if(data.type==="reply"&&window.__seekWire.some(x=>x.requestId===data.requestId))window.__seekWire.push({direction:"reply",ok:data.ok,result:data.result,error:data.error})})}}});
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
 const byPid=new Map();for(const p of evidence){if(!byPid.has(p.pid))byPid.set(p.pid,[]);byPid.get(p.pid).push(p)}
 const transitions=[...byPid].flatMap(([pid,xs])=>xs.slice(1).flatMap((x,i)=>x.state!==xs[i].state?[{pid,from:xs[i].state,to:x.state,fromTick:xs[i].tick,toTick:x.tick}]:[]));
 const children=[...new Set([...(d1.echoPids||[]),...(d1.wcPids||[])])];
 const rendered=await page.evaluate(()=>({segments:[...document.querySelectorAll(".scheduler-segment")].map(e=>({pid:Number(e.dataset.pid),tick:e.dataset.tick,state:e.dataset.state,from:e.dataset.from,to:e.dataset.to,source:e.dataset.source,owned:e.dataset.owned==="true",chan:e.dataset.chan})),owners:[...document.querySelectorAll(".scheduler-owner")].map(e=>({pid:Number(e.dataset.pid),tick:e.dataset.tick,owned:e.dataset.owned}))}));
 assert(transitions.length>0,`no distinct-state PID transition in lesson samples: ${JSON.stringify(evidence)}`);
 const renderedTransitions=transitions.filter(t=>rendered.segments.some(s=>s.pid===t.pid&&s.tick===t.fromTick&&s.from===t.from&&s.to===t.to));
 assert(renderedTransitions.length>0,`rendered lanes did not match lesson transition ${JSON.stringify(transitions)}; rendered=${JSON.stringify(rendered.segments)}`);
 for(const pid of children)assert(rendered.segments.some(s=>s.pid===pid),`missing pipeline child lane pid=${pid}; echo=${JSON.stringify(d1.echoPids)} wc=${JSON.stringify(d1.wcPids)}`);
 const ownerSeries=[...rendered.owners].sort((a,b)=>BigInt(a.tick)<BigInt(b.tick)?-1:BigInt(a.tick)>BigInt(b.tick)?1:0);
 const ownerPair=ownerSeries.slice(1).map((x,i)=>({fromPid:ownerSeries[i].pid,toPid:x.pid,fromTick:ownerSeries[i].tick,toTick:x.tick})).find(x=>x.fromPid!==x.toPid);
 assert(ownerPair,`no observed hart-0 ownership transition in D capture; markers=${JSON.stringify(rendered.owners)} samples=${JSON.stringify(evidence)}`);
 const ownershipTransition=ownerPair;
 assert(rendered.owners.every(x=>x.owned==="true"));
 assert(await page.locator(".scheduler-boundary").innerText().then(x=>x.includes("Recording since")));
 assert(await page.locator(".scheduler-segment.state-sleeping[data-chan]:not([data-chan=''])").count()>0);
 const shotDir=resolve(root,"../scheduler-lanes-screenshots");await mkdir(shotDir,{recursive:true});
 await page.screenshot({path:resolve(shotDir,"lanes-light.png")});await page.locator("#btnTheme").click();await page.screenshot({path:resolve(shotDir,"lanes-dark.png")});await page.locator("#btnTheme").click();
 const sampleTick=renderedTransitions[0].fromTick;await page.locator(`.scheduler-segment[data-pid="${renderedTransitions[0].pid}"][data-tick="${sampleTick}"]`).evaluate(el=>el.click());
 await page.waitForFunction(()=>window.__seekWire.some(x=>x.direction==="reply"));const seek=await page.evaluate(()=>window.__seekWire);assert(seek.some(x=>x.direction==="request")&&seek.some(x=>x.direction==="reply"));
 const geometry=await page.evaluate(()=>({height:innerHeight,scrollHeight:document.documentElement.scrollHeight,panel:document.querySelector("#inspectorBody")?.scrollHeight}));
 console.log(JSON.stringify({verdict:"PASS",buildId:manifest.buildId,revision,transitions,ownershipTransition,ownerMarkers:rendered.owners,children,renderedTransitions,seek,geometry,screenshots:[resolve(shotDir,"lanes-light.png"),resolve(shotDir,"lanes-dark.png")]},null,2));
}finally{await browser?.close();await new Promise(ok=>server.close(ok));}
