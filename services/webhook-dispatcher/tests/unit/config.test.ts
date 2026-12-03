import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const base = {
  WORKER_DB_URL: 'postgres://w@h/d',
  UMBRELLA_REDIS_URL: 'redis://u@h:6379/0',
  SUNTEK_DATA_KEYS: 'k:x',
  SUNTEK_ACTIVE_DATA_KEY: 'k',
  SUNTEK_LOOKUP_KEY: 'x',
};

describe('dispatcher config', () => {
  it('refuses private targets and extra CAs in deployed environments', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'production' })).not.toThrow();
    expect(() =>
      loadConfig({ ...base, APP_ENV: 'production', WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true' }),
    ).toThrow(/WEBHOOK_ALLOW_PRIVATE_TARGETS/);
    expect(() =>
      loadConfig({ ...base, APP_ENV: 'staging', WEBHOOK_EXTRA_CA_PEM: 'x'.repeat(200) }),
    ).toThrow(/WEBHOOK_EXTRA_CA_PEM/);
    expect(
      loadConfig({ ...base, APP_ENV: 'test', WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true' })
        .WEBHOOK_ALLOW_PRIVATE_TARGETS,
    ).toBe(true);
  });

  it('never echoes values in errors', () => {
    expect(() => loadConfig({ ...base, WORKER_DB_URL: 'mysql://user:hunter2@h' })).toThrow(
      /^(?!.*hunter2).*WORKER_DB_URL/,
    );
  });
});
