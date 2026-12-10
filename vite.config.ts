import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  plugins: [svelte()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  // Loopback only: http://127.0.0.1 is a secure context (WebCrypto, which NIP-44 needs).
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
  // `npm run preview` serves the built app where the TV uses it (see README). 8740 is sofa-tidal.
  preview: { host: '127.0.0.1', port: 8742, strictPort: true },
  build: { target: 'es2022' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
  },
});
