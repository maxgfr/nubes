/**
 * The local folder a device linked: which one, and whether the page may write
 * to it. Apart from the sync itself (`folder.ts`), which is only loaded for
 * someone who linked one.
 */
import type { Pool } from "../github/pool";
import { idbDel, idbGet, idbSet } from "../store/idb";

export interface FileState {
  sha: string;
  size: number;
  /** File.lastModified when `sha` was known to match it; 0 otherwise. */
  mtime: number;
}

export interface Base {
  head: string | null;
  files: Record<string, FileState>;
}

export interface LinkedFolder {
  handle: FileSystemDirectoryHandle;
  name: string;
  base: Base;
  lastSync: number;
}

export interface DirHandle {
  name: string;
  kind: "directory";
  entries(): AsyncIterable<[string, DirHandle | FileHandle]>;
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string): Promise<void>;
  queryPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
}

interface FileHandle {
  kind: "file";
  getFile(): Promise<File>;
  createWritable(): Promise<{
    write(d: Blob | BufferSource): Promise<void>;
    close(): Promise<void>;
  }>;
}

type Picker = (o: { mode: "readwrite"; id?: string }) => Promise<FileSystemDirectoryHandle>;

export function canSyncFolder(): boolean {
  return typeof (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker === "function";
}

export const key = (r: Pool) => `folder:${r.id}`;

export async function linkedFolder(r: Pool): Promise<LinkedFolder | undefined> {
  return idbGet<LinkedFolder>(key(r));
}

export async function linkFolder(r: Pool): Promise<LinkedFolder> {
  const pick = (globalThis as unknown as { showDirectoryPicker: Picker }).showDirectoryPicker;
  const handle = await pick({ mode: "readwrite", id: "nubes" });
  const linked: LinkedFolder = {
    handle,
    name: handle.name,
    base: { head: null, files: {} },
    lastSync: 0,
  };
  await idbSet(key(r), linked);
  return linked;
}

export async function unlinkFolder(r: Pool): Promise<void> {
  await idbDel(key(r));
}

/** True if the page may write to the folder; asks only when `ask` (needs a click). */
export async function hasPermission(l: LinkedFolder, ask: boolean): Promise<boolean> {
  const h = l.handle as unknown as DirHandle;
  if ((await h.queryPermission({ mode: "readwrite" })) === "granted") return true;
  return ask && (await h.requestPermission({ mode: "readwrite" })) === "granted";
}

/** The time in conflict copy names (UTC, minutes), as the CLI writes it. */
export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}
