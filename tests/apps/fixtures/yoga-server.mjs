import { createServer } from 'node:http';
import yoga from './yoga-app.mjs';
const server = createServer((request, response) => {
  if (request.url === '/stop') {
    response.once('finish', () => server.close(() => console.log('closed')));
    response.end('closing');
  } else return yoga(request, response);
});
server.listen(0, '127.0.0.1', () => console.log('LISTEN', server.address().port));
