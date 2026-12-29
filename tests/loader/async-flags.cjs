'use strict';
const fs=require('node:fs'),cp=require('node:child_process');
const source=`
import { writeSync } from 'node:fs';
import { isInternalThread } from 'node:worker_threads';
function log(...args) {writeSync(1,JSON.stringify(args)+'\\n')}
export async function initialize(data) { log('initialize',data,isInternalThread) }
export async function resolve(id,ctx,next) {log('resolve',id,ctx.parentURL);return next(id)}
export async function load(id,ctx,next) {log('load',id,ctx.format);return next(id)}
`;
fs.writeFileSync('loader.mjs',source);
fs.writeFileSync('pre.cjs',`
const fs=require('node:fs');
const { isInternalThread }=require('node:worker_threads');
const { register }=require('node:module');
fs.writeSync(1,'pre '+isInternalThread+'\\n');
register('./loader.mjs',require('node:url').pathToFileURL(__filename),{data:'req'});
`);
fs.writeFileSync('pre.mjs',`
import { writeSync } from 'node:fs';
import { register } from 'node:module';
import { isInternalThread } from 'node:worker_threads';
writeSync(1,'pre '+isInternalThread+'\\n');
register('./loader.mjs',import.meta.url,{data:'imp'});
`);
fs.writeFileSync('entry.mjs','import "node:os";console.log("esm");');
fs.writeFileSync('entry.cjs','require("node:os");console.log("cjs");');
const flags=[
 ['--require','./pre.cjs'],
 ['--import','./pre.mjs'],
 ['--experimental-loader','./loader.mjs'],
 ['--loader=./loader.mjs'],
 ['--loader=./loader.mjs','--loader=./loader.mjs'],
];
for(const [i,args] of flags.entries())for(const [j,argv]of[['--input-type=module','--eval','import "node:os";'],['entry.cjs'],['entry.mjs']].entries()){
 const r=cp.spawnSync(process.execPath,['--no-warnings',...args,...argv],{encoding:'utf8',timeout:5000});
 const out=s=>s?.trim().replaceAll(process.execPath,'<exe>').replaceAll(process.cwd(),'<cwd>');
 console.log(JSON.stringify([i,j,r.status,r.signal,out(r.stdout),out(r.stderr)]));
}
