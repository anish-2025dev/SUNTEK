import { loadConfig } from './config.js';
import { createWorker } from './runtime.js';

const worker = await createWorker(loadConfig(process.env));
await worker.start();
worker.log.info('__short__-worker started');

const shutdown = (signal: string) => {
  worker.log.info({ signal }, 'shutting down');
  worker.stop().then(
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
