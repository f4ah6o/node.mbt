'use strict'
const { Socket } = require('node:net')
const socket = new Socket()
socket.once('end', () => console.log('end', socket.writableEnded))
socket.once('finish', () => console.log('finish', socket.writableEnded))
socket.once('error', err => { throw err })
socket.once('close', () => {
  const accepted = socket.write('late', err => console.log('callback', err.code, err.message))
  console.log('close', accepted)
})
socket.push(null)
socket.resume()
