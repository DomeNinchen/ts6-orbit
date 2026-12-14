import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import pkg from './package.json';

// Serves the repository's THIRD_PARTY_NOTICES.md as /THIRD_PARTY_NOTICES.txt,
// in the build and on the dev server, so the bundle carries its notices. The
// BOM makes browsers read it as UTF-8 although nginx sends text/plain without
// a charset.
function thirdPartyNotices(): Plugin {
  const NAME = 'THIRD_PARTY_NOTICES.txt';
  const read = () => '﻿' + fs.readFileSync(path.resolve(__dirname, '../../THIRD_PARTY_NOTICES.md'), 'utf8');
  return {
    name: 'third-party-notices',
    configureServer(server) {
      server.middlewares.use(`/${NAME}`, (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(read());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: NAME, source: read() });
    },
  };
}

export default defineConfig({
  plugins: [react(), thirdPartyNotices()],
  // Frontend's own version, baked in at build time from this package's own
  // package.json - one source of truth instead of hand-copied literal
  // strings, and something the update-check banner can compare against
  // frontendLatest from the backend.
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:3001',
        ws: true,
      },
    },
  },
});
