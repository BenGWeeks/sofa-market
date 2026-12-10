export const MAX_ITEMS: number;
export const MAX_TEXT: number;
export interface Item { id: string; text: string }
export function cacheFile(env?: Record<string, string | undefined>): string;
export function readItems(body: string): Item[] | null;
export function helperEnv(env?: Record<string, string | undefined>): Record<string, string>;
/** The helper process, as far as we use it. */
export interface Helper { on(event: string, f: (...a: never[]) => void): unknown; off(event: string, f: (...a: never[]) => void): unknown; send(message: unknown, done?: (e: Error | null) => void): unknown; kill(signal?: string): unknown }
export class Vectors {
  constructor(options?: { dir?: string; file?: string; start?: (dir: string) => Helper; present?: (dir: string) => Promise<boolean>; idleMs?: number; jobMs?: number });
  available(): Promise<boolean>;
  of(items: readonly Item[], signal?: AbortSignal): Promise<Int8Array[]>;
  forget(): Promise<void>;
  close(): Promise<void>;
}
