import { describe, expect, it } from 'vitest';
import { maskEmail, maskPhone, newLoginCode } from './service.js';

describe('org admin helpers', () => {
  it('masks contacts so only a hint is ever shown', () => {
    expect(maskPhone('+919876543210')).toBe('+91••••••3210');
    expect(maskPhone('+12345')).toBe('••••••');
    expect(maskEmail('asha@example.com')).toBe('a•••@example.com');
    expect(maskEmail('broken')).toBe('•••');
  });

  it('makes 8-character company codes without look-alike characters', () => {
    expect(newLoginCode(Buffer.from([0, 1, 31, 32, 63, 200, 255, 100]))).toBe('AB9A9J9E');
    for (let i = 0; i < 200; i += 1) {
      const code = newLoginCode();
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      // Valid as an identity-api login code as well.
      expect(code).toMatch(/^[A-Z0-9]{4,12}$/);
    }
  });
});
