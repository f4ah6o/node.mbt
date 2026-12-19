"""Only the test process itself or its own fresh child receives a signal."""
CASES = {
    "self": {"main.cjs": """
const name='SIGUSR2'
function extra(){console.log('removed')}
process.on(name,extra)
process.off(name,extra)
const timer=setTimeout(()=>{throw new Error('missed signal')},1200)
process.once(name,(sig,num)=>{
  console.log('signal',sig,num,process.listenerCount(name))
  clearTimeout(timer)
})
console.log(process.kill(process.pid,0),process.kill(process.pid,name))
console.log('pending')
"""},
    "repeat": {"main.mjs": """
const name='SIGUSR2'
const timer=setTimeout(()=>{throw new Error('missed signal')},1200)
const finish=(sig,num)=>{
 console.log(sig,num,process.listenerCount(name))
 clearTimeout(timer)
}
process.once(name,()=>{
  process.once(name,finish)
  console.log('again', process.listenerCount(name))
  try { process.kill(process.pid,'sigusr2') } catch(e) { console.log(e.name, e.code) }
  setImmediate(()=>process.kill(process.pid,'SIGUSR2'))
})
process.kill(process.pid,name)
"""},
    "listeners": {"main.cjs": """
process.on('SIGWINCH',()=>console.log('winch'))
process.on('SIGTERM',()=>console.log('term'))
for(const name of ['SIGKILL','SIGSTOP']) {
  try { process.on(name,()=>{}) } catch(e) { console.log(e.name,e.code,process.listenerCount(name)) }
}
console.log(process.kill(String(process.pid),0),process.listenerCount('SIGTERM'))
for(const pid of ['invalid',1.25,2**32]) {
  try {process.kill(pid,0)} catch(e) {console.log(e.name,e.code)}
}
"""},
    "child": {
        "main.cjs": """
const p=require('child_process').fork('./sub.cjs',{silent:true})
p.stderr.pipe(process.stderr)
p.on('message',msg=>{
  console.log('message',msg)
  if(msg==='ready') console.log('deliver',process.kill(p.pid, 'SIGTERM'))
})
p.once('exit',(code,signal)=>console.log('exit',code,signal))
""",
        "sub.cjs": """
const timeout=setTimeout(()=>process.exit(12),2000)
process.once('SIGTERM',(name,signal)=>{
  clearTimeout(timeout)
  process.send(name+':'+signal,()=>process.disconnect())
})
process.send('ready')
"""
    }
}
