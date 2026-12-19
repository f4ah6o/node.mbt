"""Observe reference changes and owner identity, using ephemeral loopback only."""
CASES = {
    "reference": {"main.cjs": """
const seen=[]
for(const method of ['ref','unref']){
  const key=Symbol.for('nodejs.'+method)
  const item={[method](){seen.push(['method',method,this===item]);return 7}}
  process[method](item)
  item[key]=function(){seen.push(['symbol',method,this===item]);return 13}
  seen.push(String(process[method](item)))
  process[method](null)
  process[method]({[method]:1})
}
const t=setTimeout(()=>{throw new Error('unexpected timer')},10000)
process.unref(t);seen.push(t.hasRef())
process.ref(t);seen.push(t.hasRef())
clearTimeout(t)
console.log(JSON.stringify(seen))
"""},
    "timer": {"main.cjs": """
const info=()=>process.getActiveResourcesInfo()
const snapshots=[info()]
const timeout=setTimeout(()=>{throw new Error('not cancelled')},5000)
const repeat=setInterval(()=>{},10000).unref()
const immediate=setImmediate(()=>{
  snapshots.push(info())
  const one=setTimeout(()=>{
    snapshots.push(info())
    clearTimeout(one)
    snapshots.push(info())
    console.log(JSON.stringify(snapshots))
  },3)
})
snapshots.push(info())
timeout.unref()
snapshots.push(info())
clearTimeout(timeout)
immediate.unref()
snapshots.push(info())
immediate.ref()
"""},
    "network": {"main.cjs": """
const net=require('node:net')
const snapshots=[]
function record(...owners){
  const list=process._getActiveHandles()
  snapshots.push([process.getActiveResourcesInfo().filter(t=>t.startsWith('TCP')).sort(),
    owners.map(value=>list.includes(value))])
}
let accepted,client
function check(){
  if(!accepted||!client)return
  record(server,client,accepted)
  server.unref();client.unref()
  record(server,client,accepted)
  server.ref();client.ref()
  record(server,client,accepted)
  accepted.end()
  client.resume()
  client.once('close',()=>server.close(()=>console.log(JSON.stringify(snapshots))))
}
const server=net.createServer(s=>{accepted=s;check()}).listen(0,'127.0.0.1',()=>{
  record(server)
  net.connect(server.address().port,'127.0.0.1',function(){client=this;check()})
})
"""},
    "child": {"main.cjs": """
const child=require('node:child_process').spawn(process.execPath,['-e','0'],{stdio:'ignore'})
const snapshots=[]
function record(){
  snapshots.push([process.getActiveResourcesInfo().includes('ProcessWrap'),
    process._getActiveHandles().includes(child)])
}
record()
child.unref()
record()
child.ref()
record()
child.on('close',(code,sig)=>console.log(code,sig,JSON.stringify(snapshots)))
"""},
}
