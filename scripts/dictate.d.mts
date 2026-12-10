export type DictationReply = { ok: true; text: string } | { ok: false; error: string; message: string };
export function controlSocketPath(env?: Record<string, string | undefined>): string | null;
export function dictationAvailable(path: string | null): Promise<boolean>;
export function readReply(line: string): DictationReply;
export function dictate(path: string | null, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<DictationReply>;
