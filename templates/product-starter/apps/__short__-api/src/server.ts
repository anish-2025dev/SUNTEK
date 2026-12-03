import { loadConfig } from './config.js';
import { createRuntime } from './runtime.js';

const config = loadConfig(process.env);
const runtime = await createRuntime(config);
await runtime.app.listen({ host: config.HOST, port: config.PORT });

const shutdown = (signal: string) => {
  runtime.app.log.info({ signal }, 'shutting down');
  runtime.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.once('SIGINT', () => {
  shutdown('SIGINT');
});
