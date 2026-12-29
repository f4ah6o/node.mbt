'use strict';
const fs=require('node:fs');
const {register}=require('node:module');
const {pathToFileURL}=require('node:url');
const base=pathToFileURL(__filename);
const out=(tag,...args)=>console.log(JSON.stringify([tag,...args]));
fs.writeFileSync('empty.mjs','');
const named=pathToFileURL('empty.mjs');
const s=x=>'data:text/javascript,'+encodeURIComponent(x);
const invalid=[
 ['empty',[]],['relative',['./empty.mjs']],['missing',['./missing.mjs',base]],['badbase',['./empty.mjs','bogus']],
 ['type',[false,base]],['object',[{},base]],
 ['symbol',[Symbol('test'),base]],['null',[null]],['wrong-options',[named,null,42]],
 ['invalid-data',[named,{data:()=>null}]],['bad-list',[named,{transferList:42}]],
 ['no-hooks',[named]],['not-a-function',[s('export const initialize=1')]],
 ['invalid-resolve',[s('export const resolve=1')]], ['fail',[s('export function initialize(){throw Error("broken")}')]]
];
for (const [tag,args] of invalid) {
 try {out(tag,'return',register(...args))}
 catch(e){out(tag,typeof e,e?.name,e?.code,String(e?.message).replaceAll(process.cwd(),'<cwd>'))}
}
