'use strict';
const fs=require('node:fs'),cp=require('node:child_process');
const tag=(...args)=>console.log(JSON.stringify(args));
const actions = [
 ['resolve', 'return undefined'],
 ['resolve', 'return null'],
 ['resolve', 'return {}'],
 ['resolve', 'return {shortCircuit:true}'],
 ['resolve', 'return {url:"not a url", shortCircuit:true}'],
 ['resolve', 'return {url:"virt:test", format:1, shortCircuit:true}'],
 ['resolve', 'return {url:"virt:test", importAttributes:1, shortCircuit:true}'],
 ['resolve', 'throw Object.assign(new RangeError("from resolve"),{code:"MODULE_TEST"})'],
 ['resolve', 'throw "literal"'],
 ['resolve', 'throw null'],
 ['resolve', 'throw undefined'],
 ['resolve', 'throw 43n'],
 ['resolve', 'throw {field:"structured"}'],
 ['resolve', 'return {url:"node:os",shortCircuit:true}'],
 ['load','return {format:"module",source:"export default 44;"}'],
 ['load','return {format:"module",source:"export default 42;",shortCircuit:true}'],
 ['load','return {shortCircuit:true}'],
 ['load','return {format:"module",source:21,shortCircuit:true}'],
 ['load','return {format:99,source:"export default 4",shortCircuit:true}'],
 ['load','return {format:"custom",source:"export default 4",shortCircuit:true}'],
 ['load','return {format:"module",source:new TextEncoder().encode("export default 5"),shortCircuit:true}'],
 ['initialize','throw Object.assign(new Error("initial"),{code:"BAD"})'],
 ['initialize','throw null'],
 ['initialize','await new Promise(done=>setTimeout(done,8))'],
 ['initialize','process.exit(6)'],
 ['initialize','await new Promise(()=>{})'],
 ['resolve','await new Promise(()=>{})'],
 ['load','await new Promise(()=>{})'],
];
const script=`
const {register}=require('node:module');
const {pathToFileURL}=require('node:url');
const out=(...line)=>console.log(JSON.stringify(line,(k,v)=>typeof v==='bigint'?v+'n':v));
(async()=>{try{
 register('./test.mjs',pathToFileURL(__filename));
 const v=await import('node:os');
 out('ok',typeof v.default==='number'?v.default:typeof v.platform);
}catch(e){out('error',typeof e,e?.name,e?.code,e?.message,e instanceof Error?null:e)}})()
`;
fs.writeFileSync('main2.cjs',script);
for(const [i,[method,body]]of actions.entries()){
 fs.writeFileSync('test.mjs','export async function '+method+'(id,ctx,next){'+body+'}');
 const r=cp.spawnSync(process.execPath,['--no-warnings','main2.cjs'],{encoding:'utf8',timeout:2500,env:{PATH:'/nonexistent',LANG:'C.UTF-8',TZ:'UTC'}});
 const out=s=>s?.trim().replaceAll(process.execPath,'<exe>').replaceAll(process.cwd(),'<cwd>');
 tag(i,method,r.status,r.signal,r.error?.code,out(r.stdout),out(r.stderr));
}
