"""Exercise the primary and actual cluster child, never a second JS evaluator."""
CASES = {
    "fork": {
        "run.cjs": """
const cluster=require('node:cluster')
if(cluster.isPrimary){
  const log=[]
  console.log(cluster.isPrimary,cluster.isWorker,cluster.isMaster,cluster.setupMaster===cluster.setupPrimary)
  cluster.on('setup',settings=>log.push(['setup',settings.silent,settings.exec.endsWith('run.cjs')]))
  cluster.on('fork',w=>log.push(['fork',w.id,w.state,w.isConnected(),w.isDead(),w===cluster.workers[w.id]]))
  cluster.on('online',w=>{log.push(['online',w.state]);w.send({title:'hello',n:3})})
  cluster.on('message',(w,m,h)=>log.push(['message',w.id,m,h===undefined]))
  cluster.on('disconnect',w=>log.push(['disconnect',w.isConnected(),w.exitedAfterDisconnect]))
  cluster.on('exit',(w,code,sig)=>{
    log.push(['exit',w.state,w.isDead(),w.exitedAfterDisconnect,code,sig,Object.keys(cluster.workers)])
    console.log(JSON.stringify(log))
  })
  const w=cluster.fork({ROLE:'demo'})
  w.on('message',m=>{log.push(['received',m.text]);w.disconnect()})
}else{
  const worker=cluster.worker
  worker.on('message',msg=>worker.send({
    text:msg.title.repeat(msg.n),id:worker.id,role:process.env.ROLE,online:worker.state,
    local:worker.process===process,primary:cluster.isPrimary,unique:'NODE_UNIQUE_ID' in process.env
  }))
}
"""
    },
    "two": {
        "run.mjs": """
import cluster from 'node:cluster'
if (cluster.isPrimary) {
  const results=[]
  cluster.setupPrimary({exec:'sub.mjs',args:['a','b'],silent:true})
  for (let i=0;i<2;i++) {
    const worker=cluster.fork({TASK:String(i*3)})
    const row=[worker.id]
    worker.on('message',message=>row.push(message))
    worker.on('exit',(code,signal)=>{
      results.push([...row,code,signal,worker.exitedAfterDisconnect])
      if(results.length===2){
        results.sort((a,b)=>a[0]-b[0])
        console.log(JSON.stringify(results))
        cluster.disconnect(()=>console.log('done',Object.keys(cluster.workers).length))
      }
    })
  }
}
""",
        "sub.mjs": """
import cluster from 'node:cluster'
const w=cluster.worker
process.send([process.argv.slice(2),w.id,process.env.TASK,w.isConnected()])
w.disconnect()
"""
    },
    "close-all": {
        "main.cjs": """
const c=require('cluster')
if(c.isPrimary){
  let n=0, done=false
  c.on('online',()=>{if(++n===2)c.disconnect(()=>{done=true})})
  const results=[]
  c.on('exit',(w,code,signal)=>{
    results.push([w.id,code,signal,w.exitedAfterDisconnect])
    if(results.length===2) setImmediate(()=>console.log(JSON.stringify(results.sort()),done))
  })
  c.fork(); c.fork()
}else{
  process.on('message',()=>{})
}
"""
    },
    "signal": {
        "main.cjs": """
const c=require('cluster')
if(c.isPrimary){
 const w=c.fork()
 w.on('message',()=>w.kill('SIGTERM'))
 w.on('exit',(code,signal)=>console.log(code,signal,w.isDead(),w.exitedAfterDisconnect))
}else{
 process.send('ready')
}
"""
    }
}

CASES["shared-port"] = {
    "main.cjs": r"""
const c = require('node:cluster'), net = require('node:net')
if (c.isPrimary) {
  const endpoints = [], replies = [], ids = new Set(), statuses = []
  c.on('listening', (w, endpoint) => {
    endpoints.push([w.id, w.state, endpoint.addressType, endpoint.address, endpoint.port])
    if (endpoints.length !== 2) return
    console.log('both', endpoints[0][4] === endpoints[1][4], endpoint.port>0,
                JSON.stringify(endpoints.sort().map(e=>e.slice(0,-1))))
    exchange(endpoint.port,0)
  })
  function exchange(port,i) {
    const socket = net.connect(port,'127.0.0.1',()=>socket.write('request-'+i+'-日本語'))
    let data=''
    socket.setEncoding('utf8')
    socket.on('data',x=>data+=x)
    socket.on('end',()=>{
      const [id,answer] = JSON.parse(data)
      ids.add(id)
      replies.push(answer)
      if (i<5) exchange(port,i+1)
      else { console.log('served',ids.size,JSON.stringify(replies)); c.disconnect() }
    })
  }
  c.on('exit',(w,code,signal)=>{
    statuses.push([w.id,code,signal,w.exitedAfterDisconnect])
    if(statuses.length===2) console.log('exit',JSON.stringify(statuses.sort()))
  })
  c.fork();c.fork()
} else {
  net.createServer(socket=>{
    socket.setEncoding('utf8')
    let text=''
    socket.on('data',chunk=>{
      text+=chunk
      if(text.endsWith('日本語')) socket.end(JSON.stringify([c.worker.id,text.toUpperCase()]))
    })
  }).listen(0,'127.0.0.1')
}
"""
}

CASES["two-listeners"] = {
    "main.cjs": r"""
const cluster=require('cluster'), net=require('net')
if (cluster.isPrimary) {
  const w=cluster.fork()
  w.on('message',m=>{console.log(JSON.stringify(m)); w.disconnect()})
  w.on('exit',(code,sig)=>console.log('closed',code,sig))
} else {
  const a=net.createServer(), b=net.createServer()
  a.listen(0,'127.0.0.1',()=>b.listen(0,'127.0.0.1',()=>{
    const pair=[a.address().port!==b.address().port,a.listening,b.listening,cluster.worker.state]
    a.close(()=>process.send([...pair,a.address(),a.listening,b.listening]))
  }))
}
"""
}

IPC = {
    "send-socket": {
        "main.cjs": r"""
const net=require('node:net'), {fork}=require('node:child_process')
const cp = fork('./child.cjs',{execPath:process.argv[2]??process.execPath})
let text='', message, closed=0, sent=false
cp.on('message',m=>{message=m; cp.disconnect()})
cp.on('close',(code,sig)=>{
  console.log(JSON.stringify([text,message,code,sig,sent,closed]))
})
const server = net.createServer({pauseOnConnect:true},socket=>{
  cp.send({suffix:'at-child'},socket,err=>{if(err) throw err;sent=true})
  server.close(()=>closed++)
})
server.listen(0,'127.0.0.1',()=>{
  const socket=net.connect(server.address().port,'127.0.0.1',()=>socket.write('original'))
  socket.setEncoding('utf8').on('data',x=>text+=x)
})
""",
        "child.cjs": r"""
const {Socket}=require('net')
process.on('message',(msg,socket)=>{
  socket.once('data',c=>{
    const info=[socket instanceof Socket,socket.remoteAddress,socket.localAddress,msg.suffix]
    socket.end(c.toString().toUpperCase()+'-'+msg.suffix)
    socket.on('close',()=>process.send(info))
  })
})
"""
    }
}

# Preserve the case where the parent initiates disconnect and waits for close.
# In this variant the child confirms delivery before disconnecting instead.
IPC["send-socket-acknowledged"] = {
    "main.cjs": IPC["send-socket"]["main.cjs"].replace("message=m; cp.disconnect()", "message=m"),
    "child.cjs": IPC["send-socket"]["child.cjs"].replace(
        "process.send(info)", "process.send(info,()=>process.disconnect())"
    )
}

IPC["advanced"] = {
    "main.cjs": r"""
const {fork}=require('node:child_process')
const cp=fork('./child.cjs', {serialization:'advanced',execPath:process.argv[2]??process.execPath})
const key={k:'hi'}, data={key, n:2n**73n, pairs:new Map([[key,7]]), set:new Set([key,'🌏']),
  bytes:Buffer.from('café'), values:new Int16Array([-7,0,3000]), date:new Date(42), re:/foo/iu}
data.self=data
cp.on('message',v=>{
  console.log(v.self===v,v.n,v.pairs.get(v.key),v.set.has(v.key),v.set.has('🌏'),
    Buffer.isBuffer(v.bytes),v.bytes.toString(),v.values.constructor.name,v.values.join(','),
    v.date.getTime(),String(v.re))
})
cp.send(data)
cp.on('close',(code,sig)=>console.log(code,sig))
""",
    "child.cjs": r"""
process.once('message',v=>{
  v.pairs.set(v.key,v.pairs.get(v.key)+3)
  v.bytes[0] = 67
  v.values[1]=313
  process.send(v,err=>{if(err) throw err;process.disconnect()})
})
"""
}

IPC["advanced-split"] = {
    "main.cjs": r"""
const {fork}=require('node:child_process')
const cp=fork('./child.cjs',{serialization:'advanced',execPath:process.argv[2]??process.execPath})
const input=Buffer.alloc(384*1024+17)
for(let i=0;i<input.length;i++) input[i]=(i*41+7)%256
const replies=[]
cp.on('message',m=>replies.push([m.seq,m.data.equals(input),m.signature===m.data]))
cp.on('close',(code,sig)=>console.log(code,sig,JSON.stringify(replies)))
for(let seq=0;seq<3;seq++) cp.send({data:input, seq, signature:input})
""",
    "child.cjs": r"""
process.on('message',m=>process.send(m,e=>{if(e)throw e;if(m.seq===2)process.disconnect()}))
"""
}

IPC["advanced-error"] = {
    "main.cjs": """
const cp=require('child_process')
try{cp.fork('./child.cjs',{serialization:'other'})}catch(e){console.log(e.name,e.code)}
const c=cp.fork('./child.cjs',{serialization:'advanced',execPath:process.argv[2]??process.execPath})
try{c.send({f:()=>1})}catch(e){console.log(e.name)}
c.on('message',x=>console.log(x))
c.send({n:42})
""",
    'child.cjs':"process.once('message',x=>process.send(x.n,()=>process.disconnect()))"
}
