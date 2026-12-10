import type { IncomingMessage, Server } from 'node:http';
export function refusal(req: IncomingMessage, port: number, acts: boolean): string | null;
export function createMarketServer(options: { root: string; port?: number; socketPath?: string | null; dictateTimeoutMs?: number }): Server;
