/**
 * Two-way sync of a local folder from the browser, with the File System
 * Access API (Chrome, Edge, Opera on desktop). Same engine and same rules as
 * `nubes sync`: plan with nubes-core, remote side (one commit per repository), then the
 * local side, then store the new base (in IndexedDB, with the folder handle).
 *
 * Safari (macOS, iPadOS) and Firefox do not let a page keep write access to
 * a folder, so there the app offers upload and zip download instead.
 */
import {
  blobShaOf,
  Ignore,
  loadEngine,
  MAX_BLOB,
  MAX_ENCRYPTED_BLOB,
  type Plan,
  plan,
  type Snapshot,
} from "../engine";
import { GitHubError, RefMovedError, type TreeChange } from "../github/client";
import type { Pool, PoolState } from "../github/pool";
import { LockedError, SEALED_SUFFIX } from "../github/repo";
import { idbSet } from "../store/idb";
import { type Base, type DirHandle, type FileState, key, type LinkedFolder, stamp } from "./link";

async function dirFor(
  root: DirHandle,
  path: string,
  create: boolean,
): Promise<[DirHandle, string]> {
  const parts = path.split("/");
  const name = parts.pop() as string;
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return [d, name];
}

async function readFile(root: DirHandle, path: string): Promise<File> {
  const [d, name] = await dirFor(root, path, false);
  return (await d.getFileHandle(name)).getFile();
}

async function writeFile(root: DirHandle, path: string, data: Blob): Promise<File> {
  const [d, name] = await dirFor(root, path, true);
  const fh = await d.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
  return fh.getFile();
}

async function deleteFile(root: DirHandle, path: string): Promise<void> {
  const [d, name] = await dirFor(root, path, false);
  await d.removeEntry(name);
}

interface Scanned {
  sha: string;
  size: number;
  mtime: number;
}

/** Whether the file is still what the scan saw (`seen`, or absent): only then can it be replaced or deleted. */
async function unchanged(
  root: DirHandle,
  path: string,
  seen: Scanned | undefined,
): Promise<boolean> {
  try {
    const f = await readFile(root, path);
    return !!seen && f.size === seen.size && f.lastModified === seen.mtime;
  } catch (err) {
    // Anything but "not found" (a folder of that name, a file that cannot be read) is not known to be free.
    return !seen && (err as Error | null)?.name === "NotFoundError";
  }
}

async function scan(root: DirHandle, base: Base, ignore: Ignore): Promise<Map<string, Scanned>> {
  const out = new Map<string, Scanned>();
  const walk = async (d: DirHandle, prefix: string) => {
    for await (const [name, h] of d.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (h.kind === "directory") {
        if (!ignore.isDirIgnored(path)) await walk(h, path);
        continue;
      }
      if (ignore.isIgnored(path)) continue;
      const f = await h.getFile();
      const cached = base.files[path];
      const sha =
        cached && cached.mtime !== 0 && cached.mtime === f.lastModified && cached.size === f.size
          ? cached.sha
          : await blobShaOf(f);
      out.set(path, { sha, size: f.size, mtime: f.lastModified });
    }
  };
  await walk(root, "");
  return out;
}

/**
 * Files that cannot be read look like files that were deleted: refused, or
 * the sync would delete them here too.
 */
async function requireReadable(r: Pool, base: Base, rs: PoolState): Promise<void> {
  const lost = r.lost(base.head, rs.head);
  if (lost.length > 0)
    throw new Error(
      `${lost.join(", ")} had files of this folder and is now empty, or cannot be found: nothing was changed on this computer. If that is on purpose, unlink the folder, then link it again.`,
    );
  // Made again under the same name (or another one renamed to it), it knows nothing of the last
  // sync: the files it lacks were not deleted there.
  const now = (rs.head ?? "").split(" ");
  for (const [i, synced] of (base.head ?? "").split(" ").entries()) {
    const full = r.members[i]?.target.full;
    if (!full || !synced || synced === "-" || synced === now[i]) continue;
    try {
      await r.gh.commitTree(full, synced);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 404) throw err;
      throw new Error(
        `${full} is not the repository of the last sync any more, another one took its name (or its history was erased): nothing was changed on this computer. If that is on purpose, unlink the folder, then link it again.`,
      );
    }
  }
  const altered = (rs.foreign ?? [])
    .filter((p) => p.endsWith(SEALED_SUFFIX))
    .map((p) => p.slice(0, -SEALED_SUFFIX.length))
    .find((p) => base.files[p] && !rs.files.has(p));
  if (altered !== undefined)
    throw new Error(
      `${altered} is in the repository, but .nubes/manifest.json does not describe it any more: nothing was changed. Restore that file from the repository's history.`,
    );
}

/** Requests one sync may spend on looking for earlier versions (GitHub allows 5000 an hour). */
const MAX_LOOKUPS = 500;

/** Whether `sha` is one of the latest versions of `path` in the repository. `spend`: may one more request be made. */
async function isEarlier(
  r: Pool,
  path: string,
  sha: string,
  spend: () => boolean,
): Promise<boolean> {
  try {
    if (!spend()) return false;
    for (const c of await r.history(path)) {
      if (!spend()) return false;
      if ((await r.versionAt(path, c.sha)) === sha) return true;
    }
  } catch (err) {
    // No network, or GitHub refuses: the sync stops. An old version that cannot be read just does not count.
    if (err instanceof TypeError || err instanceof GitHubError) throw err;
  }
  return false;
}

export interface FolderSyncResult {
  plan: Plan;
  committed: boolean;
  /** Files changed here during the sync: left as they are, for the next one. */
  left: string[];
}

/**
 * One sync. `fetch` reads a blob; `progress` reports what is happening.
 * Throws if the folder cannot be written (call hasPermission first).
 */
export async function syncFolder(
  r: Pool,
  l: LinkedFolder,
  device: string,
  progress: (text: string) => void = () => {},
): Promise<FolderSyncResult> {
  await loadEngine();
  const root = l.handle as unknown as DirHandle;
  let lookups = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    progress("Reading the repository");
    let rs: PoolState = await r.state();
    await requireReadable(r, l.base, rs);
    if (!rs.head || !rs.hasMeta) {
      await r.ensureMeta(rs);
      rs = await r.state();
    }
    // The ids of a locked folder say nothing of the local files.
    if (rs.encrypted && !r.cipher) throw new LockedError();
    let ignoreText = "";
    try {
      ignoreText = await (await readFile(root, ".nubesignore")).text();
    } catch {
      // No .nubesignore.
    }
    const ignore = new Ignore(ignoreText);
    progress("Reading the folder");
    let local: Map<string, Scanned>;
    try {
      local = await scan(root, l.base, ignore);
    } finally {
      ignore.free();
    }
    // A folder linked again has no memory of its last sync. A file that is an earlier version of the
    // repository's was not changed here, it is only behind: updated, with no conflict copy.
    const base: Record<string, FileState> = { ...l.base.files };
    for (const [path, f] of local) {
      const there = rs.files.get(path);
      if (base[path] || !there || there.sha === f.sha) continue;
      progress(`Looking for earlier versions of ${path}`);
      if (await isEarlier(r, path, f.sha, () => ++lookups <= MAX_LOOKUPS))
        base[path] = { sha: f.sha, size: f.size, mtime: 0 };
    }
    const snap = (m: Iterable<[string, { sha: string; size: number }]>): Snapshot => {
      const o: Snapshot = {};
      for (const [p, e] of m) o[p] = { sha: e.sha, size: e.size };
      return o;
    };
    const p = plan({
      base: snap(Object.entries(base)),
      local: snap(local),
      remote: snap(rs.files),
      ignore: ignoreText.split("\n"),
      device,
      stamp: stamp(),
      // Encryption adds a little: keep the sealed blob under GitHub's limit.
      maxSize: rs.encrypted ? MAX_ENCRYPTED_BLOB : MAX_BLOB,
    });

    // Remote side: one commit.
    const changes: TreeChange[] = [];
    let n = 0;
    const toSend = p.actions.filter((a) => a.op === "upload" || (a.op === "conflict" && a.upload));
    for (const a of p.actions) {
      if (a.op === "upload" || (a.op === "conflict" && a.upload)) {
        const sha = a.op === "upload" ? a.sha : a.localSha;
        const dest = a.op === "upload" ? a.path : a.renamedTo;
        if (!r.has(sha, rs)) {
          progress(`Uploading ${++n}/${toSend.length}`);
          const f = await readFile(root, a.path);
          if ((await blobShaOf(f)) !== sha) throw new Error(`${a.path} changed during the sync`);
          await r.put(new Uint8Array(await f.arrayBuffer()), sha, rs, dest);
        }
        changes.push({ path: dest, sha, mode: rs.files.get(dest)?.mode ?? "100644" });
      } else if (a.op === "deleteRemote") {
        changes.push({ path: a.path, sha: null });
      }
    }
    let head = rs.head;
    if ((changes.length > 0 || rs.fixups?.length) && rs.head && rs.tree) {
      progress("Committing");
      try {
        head = await r.commit(changes, `nubes: sync from ${device}`, rs);
      } catch (err) {
        if (err instanceof RefMovedError) continue;
        throw err;
      }
    }

    // Local side.
    const known = new Map<string, { sha: string; mtime: number; size: number }>(local);
    const get = async (sha: string) => new Blob([(await r.get(sha)) as BlobPart]);
    let d = 0;
    const toGet = p.actions.filter((a) => a.op === "download" || a.op === "conflict").length;
    // Downloads take a while: what someone saves here meanwhile is never written over.
    const left: string[] = [];
    /** Conflict copies sent, but not written here: the next sync downloads them. */
    const notHere: string[] = [];
    for (const a of p.actions) {
      if (a.op === "download") {
        progress(`Downloading ${++d}/${toGet}`);
        const data = await get(a.sha);
        if (!(await unchanged(root, a.path, local.get(a.path)))) {
          left.push(a.path);
          continue;
        }
        const f = await writeFile(root, a.path, data);
        known.set(a.path, { sha: a.sha, mtime: f.lastModified, size: f.size });
      } else if (a.op === "deleteLocal") {
        if (!(await unchanged(root, a.path, local.get(a.path)))) {
          left.push(a.path);
          continue;
        }
        await deleteFile(root, a.path);
        known.delete(a.path);
      } else if (a.op === "conflict") {
        progress(`Downloading ${++d}/${toGet}`);
        const data = await get(a.remoteSha);
        const seen = local.get(a.path);
        if (
          !(await unchanged(root, a.path, seen)) ||
          !(await unchanged(root, a.renamedTo, undefined))
        ) {
          left.push(a.path);
          notHere.push(a.renamedTo);
          continue;
        }
        const copy = await writeFile(root, a.renamedTo, await readFile(root, a.path));
        known.set(a.renamedTo, { sha: a.localSha, mtime: copy.lastModified, size: copy.size });
        if (!(await unchanged(root, a.path, seen))) {
          left.push(a.path);
          continue;
        }
        const f = await writeFile(root, a.path, data);
        known.set(a.path, { sha: a.remoteSha, mtime: f.lastModified, size: f.size });
      }
    }

    const recent = Date.now() - 2000;
    const files: Record<string, FileState> = {};
    for (const [path, e] of Object.entries(p.nextBase)) {
      const k = known.get(path);
      const ok = k && k.sha === e.sha && k.mtime < recent;
      files[path] = { sha: e.sha, size: e.size, mtime: ok ? k.mtime : 0 };
    }
    for (const path of notHere) delete files[path];
    // As before this sync: the next one then sees a change made here.
    for (const path of left) {
      const old = base[path];
      if (old) files[path] = { ...old, mtime: 0 };
      else delete files[path];
    }
    l.base = { head, files };
    l.lastSync = Date.now();
    await idbSet(key(r), l);
    return { plan: p, committed: changes.length > 0, left };
  }
  throw new Error("the repository kept changing during the sync; try again");
}
