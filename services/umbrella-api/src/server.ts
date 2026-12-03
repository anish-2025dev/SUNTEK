import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { closeDatabases, createDatabases } from './db/database.js';

const config = loadConfig(process.env);
const dbs = createDatabases(config);
const app = await buildApp({ config, dbs });

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  await app.close();
  await closeDatabases(dbs);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
