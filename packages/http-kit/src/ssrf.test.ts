import { describe, expect, it } from 'vitest';
import { isForbiddenWebhookHost, isPublicAddress } from './ssrf.js';

describe('SSRF address classification', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '64:ff9b::a9fe:a9fe',
    '2001:db8::1',
    'not-an-ip',
  ])('refuses %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows public %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );

  it('refuses internal host names and private literals at registration', () => {
    for (const h of [
      'localhost',
      'api.localhost',
      'printer.local',
      'db.internal',
      'redis',
      'svc.cluster.local',
      '10.0.0.1',
      '[::1]',
    ]) {
      expect(isForbiddenWebhookHost(h)).toBe(true);
    }
    for (const h of ['hooks.example.com', '8.8.8.8', '[2606:4700:4700::1111]']) {
      expect(isForbiddenWebhookHost(h)).toBe(false);
    }
  });
});
