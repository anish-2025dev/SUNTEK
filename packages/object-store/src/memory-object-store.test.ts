import { describe, it } from 'vitest';
import { MemoryObjectStore, objectStoreConformance } from './index.js';

describe('MemoryObjectStore conformance', () => {
  for (const c of objectStoreConformance(new MemoryObjectStore())) {
    it(c.name, c.run);
  }
});
