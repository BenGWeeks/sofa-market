import type { IncomingMessage, Server } from 'node:http';
import type { Vectors } from './vectors.mjs';
export function refusal(req: IncomingMessage, port: number, acts: boolean): string | null;
export function createMarketServer(options: { root: string; port?: number; socketPath?: string | null; dictateTimeoutMs?: number; vectors?: Pick<Vectors, 'available' | 'of' | 'close'>; allowOrdering?: boolean }): Server;
export function orderingRefusal(root: string): string | null;
export const REFUSED_EXIT: number;
export function markerRefusal(html: string): string | null;
