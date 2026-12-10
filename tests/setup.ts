// Tests must never reach a real relay, LNURL server or price API: any WebSocket or fetch fails loudly.
import { beforeEach } from 'vitest';
import { installFakeIndexedDB } from './helpers/idb';

installFakeIndexedDB();

class NoNetworkWebSocket {
  constructor(url: string) {
    throw new Error(`Test tried to open a WebSocket to ${url}`);
  }
}
beforeEach(() => {
  globalThis.WebSocket = NoNetworkWebSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async (input: unknown) => {
    throw new Error(`Test tried to fetch ${String(input)}`);
  }) as typeof fetch;
});
