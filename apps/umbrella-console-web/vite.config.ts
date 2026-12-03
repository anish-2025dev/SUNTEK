import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Operator console (Umbrella control plane). Workspace packages resolve to their TypeScript sources. The build emits
 * only external, content-hashed module scripts (CSP `script-src 'self'`, no inline script).
 */
export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['@suntek/source'] },
  build: {
    outDir: 'dist',
    sourcemap: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: {
    port: 5175,
    strictPort: true,
    // Dev only: the gateway serves the APIs (the edge does this in E2E and deployments).
    proxy: {
      '/v1': 'http://127.0.0.1:4300',
      '/oauth2': 'http://127.0.0.1:4300',
      '/.well-known': 'http://127.0.0.1:4300',
    },
  },
});
