import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

// Ordering is switched off (src/lib/ordering.ts). A developer testing it, with shops and a wallet
// of their own, can build with it on. Only this exact variable does it; a .env file can't.
const ordering = process.env.SOFA_MARKET_ORDERING === 'developer-testing-only';

export default defineConfig({
  plugins: [svelte()],
  define: { __APP_VERSION__: JSON.stringify(version), __ORDERING__: JSON.stringify(ordering) },
  // Loopback only: http://127.0.0.1 is a secure context (WebCrypto, which NIP-44 needs).
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
  // `npm run preview` serves the built app where the TV uses it (see README). 8740 is sofa-tidal.
  preview: { host: '127.0.0.1', port: 8742, strictPort: true },
  build: { target: 'es2022' },
  // Tests mount the real app in a pretend browser, so they need Svelte's browser half.
  resolve: process.env.VITEST ? { conditions: ['browser'] } : {},
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000, // the first test of a file may have to load the whole app, on a busy machine
    setupFiles: ['tests/setup.ts'],
  },
});
