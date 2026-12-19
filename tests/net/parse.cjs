const { SocketAddress } = require('node:net')
for (const input of ['127.0.0.1', '127.0.0.1:80', '[::1]', '[::1]:80',
  '[::ffff:127.0.0.1]:8123', '[2001:db8::ffff]:65535', '127.1:10',
  'localhost:444', '::1', '127.0.0.1:65536', '127.0.0.1/path', ' 127.0.0.1:90',
  '', 'bad value', '1.2.3.4:12?q', '0xff00007f:8080']) {
  console.log(input, JSON.stringify(SocketAddress.parse(input)))
}
