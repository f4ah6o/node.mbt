'use strict'
const tls = require('node:tls')
const { once } = require('node:events')
const read = require('node:fs').readFileSync
const mqtt = require('mqtt')
const { protocolVersion, websocket } = require('./app-settings.json')
const properties = {
  userProperties: { language: '日本語' },
  correlationData: Buffer.from([0, 1, 254, 255]), responseTopic: 'lab/reply',
}

async function open(id, port, pair) {
  const identity = {
    ca: read('ca.pem'), cert: read('client.pem'), key: read('client.key'),
    servername: 'localhost', minVersion: 'TLSv1.3', rejectUnauthorized: true,
  }
  const options = {
    clientId: id, protocolVersion, clean: true, reconnectPeriod: 0, connectTimeout: 3500,
  }
  let client, verified = false
  if (websocket) {
    const wsOptions = { ...identity, ALPNProtocols: ['http/1.1'], perMessageDeflate: false }
    if (pair) {
      class LocalAgent extends require('node:https').Agent {
        createConnection(opts) { return tls.connect({ ...opts, socket: pair() }) }
      }
      wsOptions.agent = new LocalAgent({ maxCachedSessions: 0 })
    }
    client = mqtt.connect({
      protocol: 'wss', host: '127.0.0.1', port, path: '/mqtt', ...options, wsOptions,
      createWebsocket(url, protocols, opts) {
        const WebSocket = require('ws')
        const ws = new WebSocket(url, protocols, opts.wsOptions)
        ws.on('upgrade', res => {
          const socket = res.socket
          verified = socket.authorized && socket.getProtocol() === 'TLSv1.3' &&
            socket.alpnProtocol === 'http/1.1' && res.headers['sec-websocket-protocol'] === 'mqtt'
        })
        return ws
      },
    })
  } else {
    client = pair
      ? new mqtt.MqttClient(() => tls.connect({ ...identity, socket: pair() }), options)
      : mqtt.connect({ protocol: 'mqtts', host: '127.0.0.1', port, ...options, ...identity })
  }
  const [reply] = await once(client, 'connect')
  if (!websocket) verified = client.stream.authorized && client.stream.getProtocol() === 'TLSv1.3'
  if (reply.sessionPresent || !verified) {
    throw new Error('unexpected session')
  }
  return client
}

async function expectMessage(client, topic, payload, qos, retain) {
  const [name, bytes, packet] = await once(client, 'message')
  if (name !== topic || !Buffer.from(bytes).equals(payload) || packet.qos !== qos ||
      packet.retain !== retain) throw new Error('invalid MQTT delivery')
  if (protocolVersion === 5 && qos === 2) {
    const info = packet.properties
    if (info?.userProperties?.language !== properties.userProperties.language ||
        info.responseTopic !== properties.responseTopic ||
        !Buffer.from(info.correlationData).equals(properties.correlationData)) {
      throw new Error('missing MQTT 5 properties')
    }
  }
  console.log('message', name, bytes.length, qos, retain)
}

async function run(port, pair) {
  const subscriber = await open('receiver-a', port, pair)
  const publisher = await open('sender', port, pair)
  let messages = 0
  subscriber.on('message', () => messages++)
  const granted = await subscriber.subscribeAsync({
    'lab/+/status': { qos: 1 }, 'lab/+/binary': { qos: 2 },
  })
  if (granted.length !== 2 || granted[0].qos !== 1 || granted[1].qos !== 2) {
    throw new Error('subscription acknowledgement missing')
  }
  const status = 'lab/機器/status', binary = 'lab/機器/binary'
  const text = Buffer.from('準備完了')
  await Promise.all([
    expectMessage(subscriber, status, text, 1, false),
    publisher.publishAsync(status, text, { qos: 1, retain: true }),
  ])
  const later = await open('receiver-b', port, pair)
  later.on('message', () => messages++)
  await Promise.all([
    expectMessage(later, status, text, 1, true),
    later.subscribeAsync(status, { qos: 1 }),
  ])
  const packetTypes = []
  publisher.on('packetreceive', packet => {
    if (packet.cmd === 'pubrec' || packet.cmd === 'pubcomp') packetTypes.push(packet.cmd)
  })
  const body = Buffer.alloc(131073)
  for (let i = 0; i < body.length; i++) body[i] = (i * 17 + 3) & 255
  await Promise.all([
    expectMessage(subscriber, binary, body, 2, false),
    publisher.publishAsync(binary, body, protocolVersion === 5 ? { qos: 2, properties } : { qos: 2 }),
  ])
  if (packetTypes.join(',') !== 'pubrec,pubcomp') throw new Error('incomplete QoS 2 delivery')
  await subscriber.unsubscribeAsync(['lab/+/status', 'lab/+/binary'])
  await later.unsubscribeAsync(status)
  await publisher.publishAsync(status, Buffer.alloc(0), { qos: 1, retain: true })
  console.log('acknowledged', websocket ? 'wss' : 'mqtts', protocolVersion, ...packetTypes)
  for (const client of [subscriber, later, publisher]) await client.endAsync()
  if (messages !== 3) throw new Error('duplicate MQTT delivery')
}
module.exports = run
if (require.main === module) run(Number(process.argv[2])).then(
  () => console.log('CLIENT_DONE'),
  err => { console.error('client failed', err.code || err.name); process.exitCode = 1 },
)
