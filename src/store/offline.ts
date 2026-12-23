/**
 * What lets the app work without a network, per linked folder:
 * - the last tree seen (IndexedDB), so the listing shows up offline;
 * - files added offline (IndexedDB), sent when the network comes back;
 * - text typed in the editor and not saved yet (IndexedDB);
 * - folders kept offline: their files in Cache Storage (`nubes-pins:<link>`),
 *   by blob id, so a preview or a download needs no network.
 */
import type { RemoteState } from "../github/repo";
import { idbDel, idbGet, idbKeys, idbSet, idbUpdate } from "./idb";
import type { Link } from "./settings";

export const linkKey = (l: Link) => `${l.repo}#${l.branch}#${l.prefix}`;

// --- Last tree seen ------------------------------------------------------

export function saveSnapshot(l: Link, s: RemoteState): Promise<void> {
  return idbSet(`tree:${linkKey(l)}`, s).then(
    () => undefined,
    () => undefined,
  );
}

export function loadSnapshot(l: Link): Promise<RemoteState | undefined> {
  return idbGet<RemoteState>(`tree:${linkKey(l)}`).catch(() => undefined);
}

/**
 * Erases the offline copies of every folder this device opened (on sign-out):
 * the listings and the files kept offline. Not what was never sent. Throws
 * when the device refuses: something is still there.
 */
export async function forgetOffline(): Promise<void> {
  const erased = await Promise.allSettled([
    idbKeys("tree:").then((keys) => Promise.all(keys.map(idbDel))),
    clearPinCaches(),
  ]);
  for (const r of erased) if (r.status === "rejected") throw r.reason;
}

// --- What was never sent, readable here -----------------------------------

/** Something typed or added here that no repository has: only this device can erase or send it. */
export interface Unsent {
  kind: "text" | "file";
  /** Its folder, as {@link linkKey}. */
  folder: string;
  path: string;
}

/**
 * Text not saved and files not sent that this device keeps in clear for
 * encrypted folders: those of `only`, or of every folder but the ones known
 * not to be encrypted.
 */
export async function unsentInClear(only?: Link): Promise<Unsent[]> {
  const keys = only
    ? [draftsKey(only), pendingKey(only)]
    : [...(await idbKeys("drafts:")), ...(await idbKeys("pending:"))];
  const out: Unsent[] = [];
  for (const key of keys) {
    const at = key.indexOf(":") + 1;
    const folder = key.slice(at);
    const tree = only ? undefined : await idbGet<RemoteState>(`tree:${folder}`);
    if (tree?.encrypted === false) continue;
    const kind = key.startsWith("drafts:") ? "text" : "file";
    const kept = (await idbGet<{ path: string }[]>(key)) ?? [];
    for (const path of new Set(kept.map((k) => k.path))) out.push({ kind, folder, path });
  }
  return out;
}

/** Erases them. Throws when the device refuses: some are still there. */
export async function eraseUnsent(items: Unsent[]): Promise<void> {
  const byKey = new Map<string, Set<string>>();
  for (const { kind, folder, path } of items) {
    const key = `${kind === "text" ? "drafts" : "pending"}:${folder}`;
    byKey.set(key, (byKey.get(key) ?? new Set()).add(path));
  }
  for (const [key, paths] of byKey)
    await idbUpdate<{ path: string }[]>(key, (now) =>
      (now ?? []).filter((k) => !paths.has(k.path)),
    );
}

// --- Uploads waiting for the network -------------------------------------

export interface PendingFile {
  id: string;
  /** Path in the nubes folder. */
  path: string;
  file: Blob;
}

/**
 * As stored: bytes, not a Blob. WebKit refuses Blobs in IndexedDB in
 * private browsing ("Error preparing Blob/File data").
 */
interface StoredPending {
  id: string;
  path: string;
  data: ArrayBuffer;
  type: string;
}

const pendingKey = (l: Link) => `pending:${linkKey(l)}`;

async function stored(l: Link): Promise<StoredPending[]> {
  return (await idbGet<StoredPending[]>(pendingKey(l)).catch(() => undefined)) ?? [];
}

export async function pendingFiles(l: Link): Promise<PendingFile[]> {
  return (await stored(l)).map((p) => ({
    id: p.id,
    path: p.path,
    file: new Blob([p.data], { type: p.type }),
  }));
}

const sameBytes = (a: ArrayBuffer, b: ArrayBuffer): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
  return x.every((v, i) => v === y[i]);
};

/**
 * Queues files; returns the queue length. A later file for the same path does
 * not replace the earlier one: both are sent, in order, and end up as two
 * versions of it, as they would online. Throws, keeping the queue as it was,
 * when the device cannot read or write it.
 */
export async function addPending(l: Link, files: { path: string; file: Blob }[]): Promise<number> {
  const added: StoredPending[] = [];
  for (const f of files) {
    added.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      path: f.path,
      data: await f.file.arrayBuffer(),
      type: f.file.type,
    });
  }
  // Read and written in one transaction: a failed read writes nothing, and
  // a concurrent `dropPending` cannot write back a queue without these files.
  const next = await idbUpdate<StoredPending[]>(pendingKey(l), (now) => {
    const queue = [...(now ?? [])];
    for (const p of added) {
      const last = queue.findLast((q) => q.path === p.path);
      if (!last || !sameBytes(last.data, p.data)) queue.push(p);
    }
    return queue;
  });
  return next.length;
}

/** The queue as successive uploads: in each, a path is there once, and its versions stay in order. */
export function inRounds<T extends { path: string }>(queue: readonly T[]): T[][] {
  const rounds: T[][] = [];
  const seen = new Map<string, number>();
  for (const f of queue) {
    const n = seen.get(f.path) ?? 0;
    seen.set(f.path, n + 1);
    const round = rounds[n];
    if (round) round.push(f);
    else rounds.push([f]);
  }
  return rounds;
}

/**
 * Removes files the repository now has (or refused for good); returns what
 * is left. Throws, removing nothing, when the device cannot read the queue.
 */
export async function dropPending(l: Link, ids: ReadonlySet<string>): Promise<number> {
  const left = await idbUpdate<StoredPending[]>(pendingKey(l), (now) =>
    (now ?? []).filter((p) => !ids.has(p.id)),
  );
  return left.length;
}

// --- Text typed in the editor, not saved yet -----------------------------

export interface Draft {
  path: string;
  /** The content's blob id when editing began, null for a new file. */
  baseSha: string | null;
  text: string;
  /** When it was typed (ms). */
  at: number;
}

const draftsKey = (l: Link) => `drafts:${linkKey(l)}`;

export function loadDrafts(l: Link): Promise<Draft[]> {
  return idbGet<Draft[]>(draftsKey(l)).then(
    (v) => v ?? [],
    () => [],
  );
}

/** Keeps a text, or forgets the one kept for `path` if it is still `forget`. */
export type DraftEdit = Draft | { path: string; forget: string };

/**
 * Applies `edits`; the text of other paths, or another text for the same one,
 * stays as another tab may have left it. Returns what is kept, once stored.
 */
export function changeDrafts(l: Link, edits: DraftEdit[]): Promise<Draft[]> {
  return idbUpdate<Draft[]>(draftsKey(l), (now) => {
    const byPath = new Map((now ?? []).map((d) => [d.path, d]));
    for (const e of edits) {
      if (!("forget" in e)) byPath.set(e.path, e);
      else if (byPath.get(e.path)?.text === e.forget) byPath.delete(e.path);
    }
    return [...byPath.values()];
  });
}

// --- Folders kept offline ------------------------------------------------

const PINS_KEY = "nubes.pins.v1";
export const PIN_CACHE_PREFIX = "nubes-pins";
const pinCacheName = (l: Link) => `${PIN_CACHE_PREFIX}:${linkKey(l)}`;

function allPins(): Record<string, string[]> {
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(PINS_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

/** Folders of this link kept offline ("" is the whole folder). */
export function loadPins(l: Link): string[] {
  const v = allPins()[linkKey(l)];
  return Array.isArray(v) ? v.filter((d) => typeof d === "string") : [];
}

export function savePins(l: Link, dirs: string[]): void {
  const all = allPins();
  if (dirs.length) all[linkKey(l)] = dirs;
  else delete all[linkKey(l)];
  try {
    globalThis.localStorage?.setItem(PINS_KEY, JSON.stringify(all));
  } catch {
    // Storage full or disabled: pins last for this visit only.
  }
}

/** Whether `path` is a pinned folder or inside one. */
export function isPinned(pins: readonly string[], path: string): boolean {
  return pins.some((d) => d === "" || path === d || path.startsWith(`${d}/`));
}

const hasCaches = () => typeof globalThis.caches !== "undefined";
// Cache keys must be URLs; these are never fetched.
const pinUrl = (sha: string) => `https://nubes.invalid/blob/${sha}`;

export async function pinnedBlob(l: Link, sha: string): Promise<Blob | null> {
  if (!hasCaches()) return null;
  try {
    const hit = await (await caches.open(pinCacheName(l))).match(pinUrl(sha));
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Makes the cache hold exactly `wanted` (blob ids): drops the others, then
 * fetches the missing ones. Returns how many are stored.
 */
export async function syncPinCache(
  l: Link,
  wanted: ReadonlySet<string>,
  fetchBlob: (sha: string) => Promise<Blob>,
  progress: (done: number, total: number) => void,
): Promise<number> {
  if (!hasCaches()) return 0;
  const cache = await caches.open(pinCacheName(l));
  const have = new Set<string>();
  for (const req of await cache.keys()) {
    const sha = req.url.slice(req.url.lastIndexOf("/") + 1);
    if (wanted.has(sha)) have.add(sha);
    else await cache.delete(req);
  }
  const missing = [...wanted].filter((s) => !have.has(s));
  let done = 0;
  for (const sha of missing) {
    progress(done, missing.length);
    await cache.put(pinUrl(sha), new Response(await fetchBlob(sha)));
    done++;
  }
  return have.size + done;
}

async function clearPinCaches(): Promise<void> {
  if (!hasCaches()) return;
  const names = await caches.keys();
  const ours = names.filter((n) => n.startsWith(`${PIN_CACHE_PREFIX}:`));
  await Promise.all(ours.map((n) => caches.delete(n)));
}

export async function clearPinCache(l: Link): Promise<void> {
  if (hasCaches()) await caches.delete(pinCacheName(l)).catch(() => false);
}
