'use strict';
const { register } = require('node:module');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const fs = require('node:fs');
const {pathToFileURL}=require('node:url');
const url = pathToFileURL(process.cwd() + '/loader.mjs');
const text=`
import { isMainThread, isInternalThread, workerData, parentPort, threadId } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
let port;
const clean = value=> typeof value === 'string' ? value.replaceAll(process.cwd(),'<cwd>') : value;
export async function initialize(data) {
 port = data.port;
 await delay(3);
 port.postMessage(['init',isMainThread,isInternalThread,workerData,parentPort!==null,threadId>0,
   process.execArgv.map(clean),Array.from(new Uint8Array(data.bytes)),data.id,typeof import.meta.resolve]);
}
export async function resolve(spec,context,nextResolve) {
 const {parentURL, conditions, importAttributes} = context;
 port?.postMessage(['resolve',clean(spec),clean(parentURL),conditions,importAttributes,
  Object.getPrototypeOf(context)===null,Object.getPrototypeOf(importAttributes)===null]);
 if(spec==='custom')return {url:'sample:custom',format:'module',shortCircuit:true};
 const r=await nextResolve(spec);
 port?.postMessage(['resolved',clean(r.url),r.format,Object.keys(r)]);
 return r;
}
export async function load(url,context,nextLoad){
 const {conditions,format,importAttributes}=context;
 port?.postMessage(['load',clean(url),format,conditions,importAttributes,Object.getPrototypeOf(context)===null]);
 if(url==='sample:custom')return {format:'module',source:'export default 42;',shortCircuit:true};
 const r=await nextLoad(url);
 port?.postMessage(['loaded',clean(r.responseURL),r.format,Object.keys(r),r.source?.constructor?.name]);
 return r;
}`;
fs.writeFileSync(url,text);
fs.writeFileSync('actual.mjs','export const result="from file";');
const out=(...v)=>console.log(JSON.stringify(v));
const {port1,port2}=new MessageChannel();
port1.unref();
const bytes=Uint8Array.of(1,2,3).buffer;
const base=pathToFileURL(process.cwd() + '/entry.mjs');
function drain(){
 for(;;){const item=receiveMessageOnPort(port1);if(!item)break;out('port',item.message)}
}
(async()=>{
 out('shape',[register.name,register.length,typeof register.prototype]);
 out('return',register('./loader.mjs',{parentURL:base,data:{bytes,port:port2,id:23},transferList:[port2,bytes]}),bytes.byteLength);
 drain();out('custom',(await import('custom')).default);drain();
 out('local',(await import(pathToFileURL('actual.mjs'))).result);drain();
 out('second',(await import(pathToFileURL('actual.mjs'))).result);drain();
 out('builtin',typeof(await import('node:os')).platform);drain();
 out('require',typeof require('node:os').platform);drain();
})().catch(e=>out('error',e.name,e.code,e.message)).finally(()=>port1.close())
