export interface Model { name: string; revision: string; from: string; files: { name: string; path: string; size: number; sha256: string }[] }
export const DIMENSIONS: number;
export const MODEL: Model;
export const MODEL_DIR: string;
export function modelPresent(dir?: string, files?: Model['files']): Promise<boolean>;
export function checksum(path: string): Promise<string>;
