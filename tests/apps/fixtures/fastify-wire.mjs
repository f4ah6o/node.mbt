import app from './fastify-app.cjs';
import exercise from './wire.cjs';
try {
  await app.ready();
  await exercise(app.server);
} finally {
  await app.close();
}
