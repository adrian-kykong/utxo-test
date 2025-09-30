import { buildServer } from './server.ts';
const server = await buildServer();
await server.ready();

try {
  await server.listen({
    port: 3000,
    host: '0.0.0.0'
  })
} catch (err) {
  server.log.error(err)
  process.exit(1)
};