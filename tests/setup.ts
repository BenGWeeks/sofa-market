// Tests must never reach a real relay, LNURL server or price API: any WebSocket or fetch fails loudly.
// Libraries may take hold of these the moment they are imported, so they are replaced right here,
// before any test file loads, and again before each test. The real ones are only for helpers/servers,
// which connect to this machine (127.0.0.1) and nowhere else.
import { beforeEach } from 'vitest';
import { installFakeIndexedDB } from './helpers/idb';

installFakeIndexedDB();

class NoNetworkWebSocket {
  constructor(url: string) {
    throw new Error(`Test tried to open a WebSocket to ${url}`);
  }
}
const real = globalThis as unknown as { __loopbackOnly?: { WebSocket: typeof WebSocket; fetch: typeof fetch } };
real.__loopbackOnly ??= { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };

const block = () => {
  globalThis.WebSocket = NoNetworkWebSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async (input: unknown) => {
    throw new Error(`Test tried to fetch ${String(input)}`);
  }) as typeof fetch;
};
block();
beforeEach(block);
