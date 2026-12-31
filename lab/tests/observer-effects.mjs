#!/usr/bin/env node
// Compare deterministic real-guest runs with inspectors closed/light/heavy.
// Usage: node lab/tests/observer-effects.mjs /tmp/opencode/<clone>/src/lab/public
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";
const root=resolve(process.argv[2]||"");
assert(process.argv[2],"usage: node lab/tests/observer-effects.mjs /tmp/opencode/<clone>/src/lab/public");
const revision=execFileSync("git",["rev-parse","HEAD"],{cwd:resolve(root,"../.."),encoding:"utf8"}).trim();
const manifest=JSON.parse(await readFile(resolve(root,"assets/manifest.json"),"utf8"));
const metadata=JSON.parse(await readFile(resolve(root,"assets/metadata.json"),"utf8"));
assert.equal(manifest.engineApiVersion,2); assert.equal(manifest.nativeBoot?.passed,true); assert.equal(manifest.nativeFixture?.passed,true);
assert.equal(manifest.sourceRevision,revision); assert.equal(manifest.nativeFixture?.buildId,manifest.buildId); assert.equal(metadata.buildId,manifest.buildId);
const timeoutMs=Number(process.env.OBSERVER_EFFECTS_TIMEOUT_MS||240000);
const server=createServer(async(req,res)=>{try{const pathname=decodeURIComponent(new URL(req.url,"http://localhost").pathname);const path=resolve(root,pathname==="/"?"index.html":`.${pathname}`);assert(path===root||path.startsWith(root+sep));res.writeHead(200,{"content-type":({".html":"text/html",".js":"text/javascript",".wasm":"application/wasm",".json":"application/json",".img":"application/octet-stream",".bin":"application/octet-stream"})[extname(path)]||"application/octet-stream","cache-control":"no-store"});res.end(await readFile(path));}catch{res.writeHead(404);res.end("not found");}});
let browser;
try {
 await new Promise((ok,fail)=>server.listen(0,"127.0.0.1",ok).once("error",fail));
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN||"/usr/bin/google-chrome",headless:true,args:["--no-sandbox"]});
 const page=await browser.newPage(); await page.goto(`http://127.0.0.1:${server.address().port}/`,{waitUntil:"load",timeout:timeoutMs});
 const runs=await page.evaluate(async({manifest,timeoutMs})=>{
  const execute=async(mode,runNo)=>{
   const w=new Worker("./worker/worker.js",{type:"module"});let serial=0,generation=0;
   const call=(type,args={})=>new Promise((resolve,reject)=>{const requestId=`obs-${++serial}`;const timer=setTimeout(()=>reject(Error(`${type} timeout`)),timeoutMs);const recv=({data})=>{if(data?.type!=="reply"||data.requestId!==requestId)return;clearTimeout(timer);w.removeEventListener("message",recv);if(Number.isInteger(data.generation))generation=data.generation;data.ok?resolve(data.result):reject(Error(`${type}: ${JSON.stringify(data.error)}`));};w.addEventListener("message",recv);w.postMessage({type,requestId,generation,args});});
   const hello=await call("hello");if(hello.buildId!==manifest.buildId)throw Error("worker buildId mismatch");await call("reset",{confirmed:true});await call("boot",{mode:"shell",budget:900000000n});
   await call("input",{text:"echo hello | wc\n"});let cursor="0x0",stop;
   for(let i=0;i<40;i++){
    stop=await call("run",{budget:300000000n,maxBatches:1,untilOutput:"$ "});
    if(mode!=="closed"){
     const [cpu,ev,proc,out]=await Promise.all([call("inspect",{kind:"cpu"}),call("inspect",{kind:"events",sinceSeq:cursor,limit:100000}),call("inspect",{kind:"processes"}),call("inspect",{kind:"output"})]);
     if(ev.events.length)cursor=ev.events.at(-1).seq;
     if(mode==="heavy")await Promise.all([call("inspect",{kind:"memory",memKind:"physical",pa:"0x80000000",length:4096}),call("inspect",{kind:"memory",memKind:"physical",pa:"0x80200000",length:4096}),call("inspect",{kind:"walk",va:"0x80000000",access:"exec",priv:"S",rootKind:"kernel"}),call("inspect",{kind:"devices"})]);
    }
    const out=await call("inspect",{kind:"output"});const text=(out.bytesHex.match(/../g)||[]).map(x=>String.fromCharCode(parseInt(x,16))).join("");
    if(/echo hello \| wc\r?\n(?:.*\r?\n)*\$ $/.test(text)&&text.includes("hello"))break;
    if(i===39)throw Error("recipe failed to return to prompt within 40 batches");
   }
   const [cpu,events,out,devices]=await Promise.all([call("inspect",{kind:"cpu"}),call("inspect",{kind:"events",sinceSeq:"0x0",limit:100000}),call("inspect",{kind:"output"}),call("inspect",{kind:"devices"})]);
   const windows=[];for(const pa of ["0x80000000","0x80200000"]){const m=await call("inspect",{kind:"memory",memKind:"physical",pa,length:4096});windows.push(m.bytesHex);}
   const eventRecords=events.events.map(e=>`${e.seq}:${e.kind}`).join("\n");
   return {mode,runNo,position:{cycles:cpu.position.cycles,attempts:cpu.position.attempts},outputDigest:await digest(out.bytesHex),stateDigest:await digest(windows.join("")),eventCount:events.events.length,lastEventSeq:events.events.at(-1)?.seq||"0x0",eventDigest:await digest(eventRecords),devices:devices.snapshot};
  };
  async function digest(hexOrText){const bytes=/^(?:[0-9a-f]{2})+$/i.test(hexOrText)?Uint8Array.from(hexOrText.match(/../g),x=>parseInt(x,16)):new TextEncoder().encode(hexOrText);const d=await crypto.subtle.digest("SHA-256",bytes);return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("");}
  const a=await execute("closed",0),b=await execute("closed",1);const comparable=x=>{const {runNo,...rest}=x;return JSON.stringify(rest);};if(comparable(a)!==comparable(b))throw Error(`unobserved recipe is nondeterministic: ${JSON.stringify([a,b])}`);
  return [a,b,await execute("light",2),await execute("heavy",3)];
 },{manifest,timeoutMs});
 const base=runs[0];for(const c of runs.slice(1))for(const key of ["position","outputDigest","stateDigest","eventDigest","devices"])assert.deepEqual(c[key],base[key],`first differing component ${key}: closed=${JSON.stringify(base[key])} ${c.mode}=${JSON.stringify(c[key])}`);
 const summary={buildId:manifest.buildId,sourceRevision:revision,recipe:"reset; boot shell (900000000); input echo hello | wc\\n; run budget 300000000/maxBatches 1 until prompt",repeatedClosedBaseline:true,runs:runs.map(({mode,position,outputDigest,stateDigest,eventCount,lastEventSeq,eventDigest,devices})=>({mode,position,outputDigest,stateDigest,eventCount,lastEventSeq,eventDigest,devices}))};
 const json=JSON.stringify(summary,null,2);console.log(`PASS observer effects ${manifest.buildId}`);console.log(json);
} finally {await browser?.close();server.close();}
