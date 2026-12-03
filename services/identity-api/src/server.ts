import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createRuntime } from './runtime.js';
import pino from 'pino';

const config = loadConfig(process.env);
const bootLog = pino({ level: config.LOG_LEVEL });
const runtime = await createRuntime(config, bootLog);
const app = await buildApp({
  deps: runtime.deps,
  redis: runtime.redis,
  logLevel: config.LOG_LEVEL,
  trustProxy: config.TRUST_PROXY,
});

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  const timer = setTimeout(() => process.exit(1), 10_000);
  timer.unref();
  await app.close();
  await runtime.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
