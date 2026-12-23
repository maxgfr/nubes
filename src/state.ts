/**
 * App state (signals) and the actions that change the folder. Every change
 * is one commit (one per repository of a pool that changes), built on the
 * branch as it is at that moment and retried if another device committed
 * meanwhile. The branches are polled while the page is visible, so what
 * other devices push shows up on its own.
 */
import { batch, computed, signal } from "@preact/signals";
import type { Cipher } from "./crypto";
import {
  blobShaOf,
  gitBlobSha,
  Ignore,
  isSafePath,
  loadEngine,
  MAX_BLOB,
  MAX_ENCRYPTED_BLOB,
  plan,
  type Snapshot,
} from "./engine";
import { GitHub, GitHubError, type TreeChange } from "./github/client";
import { DEFAULT_MAX_SIZE, Pool } from "./github/pool";
import { LockedError, type RemoteState } from "./github/repo";
import {
  addPending,
  changeDrafts,
  clearPinCache,
  type Draft,
  type DraftEdit,
  dropPending,
  eraseUnsent,
  forgetOffline,
  inRounds,
  isPinned,
  linkKey,
  loadDrafts,
  loadPins,
  loadSnapshot,
  pendingFiles,
  pinnedBlob,
  savePins,
  saveSnapshot,
  syncPinCache,
  type Unsent,
  unsentInClear,
} from "./store/offline";
import {
  deviceName,
  forgetKey,
  forgetKeys,
  type Link,
  loadKey,
  loadLink,
  loadToken,
  poolLink,
  saveKey,
  saveLink,
  saveToken,
} from "./store/settings";
import { stamp } from "./sync/link";
import { basename, joinPath } from "./ui/format";
import { filesUnder, parentsOf } from "./ui/listing";

export const POLL_MS = 30_000;

export interface Session {
  gh: GitHub;
  login: string;
}

export type UploadStatus =
  | "queued"
  | "hashing"
  | "uploading"
  | "ready"
  | "committing"
  | "done"
  | "unchanged"
  | "skipped"
  | "pending"
  | "error";

export interface UploadItem {
  id: number;
  path: string;
  size: number;
  status: UploadStatus;
  note?: string;
  /** It failed, and this page still has the file: it can be sent again. */
  retry?: boolean;
}

/** Nothing more happens to these on their own. */
const SETTLED = new Set<UploadStatus>(["done", "unchanged", "skipped", "pending", "error"]);
export const isActive = (u: UploadItem) => !SETTLED.has(u.status);

const filesOf = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

/** What became of these uploads, in a line: "saved" is only said of files the repository has. */
export function uploadSummary(list: Pick<UploadItem, "status">[]): string {
  const count = (...of: UploadStatus[]) => list.filter((u) => of.includes(u.status)).length;
  const active = list.filter((u) => !SETTLED.has(u.status)).length;
  if (active > 0) return `Uploading ${list.length - active}/${list.length}`;
  const failed = count("error");
  const waiting = count("pending");
  const skipped = count("skipped");
  const left = skipped > 0 ? `${filesOf(skipped)} skipped` : "";
  const then = left && `, ${left}`;
  if (failed > 0) return `${failed} upload${failed === 1 ? "" : "s"} failed${then}`;
  if (waiting > 0) return `Offline: ${filesOf(waiting)} will be sent when back online${then}`;
  if (!left) return "All uploads saved";
  const saved = count("done", "unchanged");
  return saved > 0 ? `${filesOf(saved)} saved${then}` : `Nothing uploaded: ${left}`;
}

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "error";
}

export const session = signal<Session | null>(null);
export const link = signal<Link | null>(loadLink());
export const remoteState = signal<RemoteState | null>(null);
export const loading = signal(false);
export const lastChecked = signal(0);
export const online = signal(globalThis.navigator?.onLine ?? true);
export const cwd = signal("");
/** Folders created in the UI that hold no file yet (git has no empty folders). */
export const draftDirs = signal<Set<string>>(new Set());
export const uploads = signal<UploadItem[]>([]);
/** Files are on their way: closing the page would stop them. */
export const sending = computed(() => uploads.value.some(isActive));
/** Text typed in the editor and not saved to the repository, kept on this device. */
export const unsaved = signal<Draft[]>([]);
export const toasts = signal<Toast[]>([]);
export const busy = signal<string | null>(null);
/** Why the last check of the repository failed, null when it went well. */
export const checkError = signal<string | null>(null);
/** Why the session ended by itself, shown on the sign-in page. */
export const signedOutBecause = signal<string | null>(null);
/** Files added offline, waiting for the network. */
export const pendingCount = signal(0);
/** Folders of the current link kept offline ("" for everything). */
export const pins = signal<string[]>(link.value ? loadPins(link.value) : []);
/** Progress of saving pinned folders for offline use. */
export const pinStatus = signal<string | null>(null);

/** Keys of the encrypted folders unlocked in this tab, by link. */
const ciphers = new Map<string, Cipher>();
const cipherKey = (l: Link) => `${l.repo}#${l.branch}#${l.prefix}`;
/** Bumped when a folder is unlocked or locked (the key is not a signal). */
const keyVersion = signal(0);

/** The remote side of link `l`: its repository, or its pool of repositories. */
export function poolFor(gh: GitHub, l: Link): Pool {
  return l.pool
    ? new Pool(gh, l.pool)
    : new Pool(gh, null, { full: l.repo, branch: l.branch, prefix: l.prefix });
}

export const remote = computed(() => {
  const s = session.value;
  const l = link.value;
  if (!s || !l) return null;
  const r = poolFor(s.gh, l);
  r.cipher = ciphers.get(cipherKey(l)) ?? null;
  r.mustBeEncrypted = l.encrypted ?? false;
  return r;
});

/** The folder is encrypted and its key is not on this device yet. */
export const locked = computed(() => {
  void keyVersion.value;
  return !!remoteState.value?.encrypted && !remote.value?.cipher;
});

/** Opens the key this device kept for the folder, if any. */
async function restoreKey(l: Link): Promise<void> {
  const secret = loadKey(l);
  if (!secret || ciphers.has(cipherKey(l))) return;
  try {
    const { cipherFor } = await import("./crypto");
    keep(l, await cipherFor(secret), false);
  } catch {
    // Not a key, or its code did not load: the passphrase is asked, what is kept stays.
  }
}

function keep(l: Link, c: Cipher, save: boolean): void {
  ciphers.set(cipherKey(l), c);
  if (save) saveKey(l, c.secret, loadToken()?.remember ?? false);
  const r = remote.value;
  if (r && link.value === l) r.cipher = c;
  keyVersion.value++;
}

/** Opens an encrypted folder with its passphrase; this device then keeps its key. */
export async function unlockFolder(passphrase: string): Promise<void> {
  const r = remote.value;
  const l = link.value;
  if (!r || !l) throw new Error("not connected");
  const s = await r.state();
  keep(l, await r.unlock(s, passphrase), true);
  await refresh(true);
}

/** Forgets the key of the current folder on this device. */
export function lockFolder(): void {
  const l = link.value;
  if (!l) return;
  forgetKey(l);
  ciphers.delete(cipherKey(l));
  const r = remote.value;
  if (r) r.cipher = null;
  keyVersion.value++;
  // Without the key, its files are not readable here any more: neither are their copies.
  forgetBlobs();
  void clearPinCache(l);
}

/** Links a new, empty folder and encrypts it end to end with `passphrase`. */
export async function createEncrypted(l: Link, passphrase: string): Promise<void> {
  const s = session.value;
  if (!s) throw new Error("not signed in");
  const c = await poolFor(s.gh, l).initEncryption(passphrase);
  ciphers.set(cipherKey(l), c);
  saveKey(l, c.secret, loadToken()?.remember ?? false);
  await chooseRepo(l);
}

/**
 * Opens the folder `name` of the signed-in account (its repositories
 * `<name>-1`, `<name>-2`…), creating its first repository if it is new;
 * encrypted with `passphrase` if given (a new folder only).
 */
export async function openPool(name: string, passphrase: string | null): Promise<void> {
  const s = session.value;
  if (!s) throw new Error("not signed in");
  const login = s.login || (await s.gh.user());
  let l = poolLink(login, name, DEFAULT_MAX_SIZE);
  const probe = poolFor(s.gh, l);
  const st = await probe.state();
  const first = st.members?.[0];
  // Joining: the limit chosen when the folder was created.
  const max = first && probe.members[0] ? (await probe.members[0].readMeta(first))?.maxSize : null;
  if (typeof max === "number" && max > 0) l = poolLink(login, name, max);
  if (passphrase !== null) {
    if (st.encrypted) throw new Error(`${name} is already encrypted: open it without encryption.`);
    await createEncrypted(l, passphrase);
    return;
  }
  await poolFor(s.gh, l).ensureMeta();
  await chooseRepo(l);
}

let toastId = 0;
export function toast(text: string, tone: Toast["tone"] = "info"): void {
  const id = ++toastId;
  toasts.value = [...toasts.value, { id, text, tone }];
  setTimeout(() => dismissToast(id), tone === "error" ? 9000 : 4500);
}

export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id);
}

/** GitHub refuses requests for a while: the next ones would be refused too. */
const isRateLimit = (err: unknown) =>
  err instanceof GitHubError &&
  (err.status === 429 || (err.status === 403 && /rate limit|abuse/i.test(err.message)));

export function describeError(err: unknown): string {
  if (isRateLimit(err))
    return "GitHub asks to wait: too many requests with this token. Try again in a few minutes.";
  if (err instanceof GitHubError) {
    if (err.status === 401) return "GitHub refused the token (expired or revoked). Sign in again.";
    if (err.status === 403 && /cannot create the repository/.test(err.message))
      return `GitHub refused: ${err.message}.`;
    if (err.status === 403)
      return `GitHub refused: ${err.message}. The token needs “Contents: Read and write” on this repository.`;
    if (err.status === 404) return "Repository not found, or the token cannot access it.";
    return `GitHub error ${err.status}: ${err.message}`;
  }
  if (err instanceof TypeError) return "Network error: check your connection.";
  return err instanceof Error ? err.message : String(err);
}

function fail(err: unknown): void {
  toast(describeError(err), "error");
  if (err instanceof GitHubError && err.status === 401) {
    signedOutBecause.value = describeError(err);
    void signOut();
  }
}

// --- Session -------------------------------------------------------------

/** Checks a token with GitHub and opens a session. */
export async function signIn(token: string, remember: boolean): Promise<void> {
  const gh = new GitHub(token.trim());
  const login = await gh.user();
  saveToken(token.trim(), remember);
  signedOutBecause.value = null;
  session.value = { gh, login };
  void loadEngine();
  // Back after a sign-out: the folder is still linked, read it now (not at the next poll).
  const l = link.value;
  if (l) {
    void readUnsaved(l);
    void restoreKey(l).then(() => refresh(true));
  }
}

/** Restores the session saved on this device, if any. */
export async function resume(): Promise<void> {
  const saved = loadToken();
  if (!saved) return;
  const l = link.value;
  if (l) void pendingFiles(l).then((p) => (pendingCount.value = p.length));
  if (l) void readUnsaved(l);
  if (l) await restoreKey(l);
  if (l && globalThis.navigator?.onLine === false) {
    // Offline: open the folder as last seen; the login is read once back online.
    session.value = { gh: new GitHub(saved.token), login: "" };
    online.value = false;
    void loadEngine();
    void refresh(true);
    return;
  }
  try {
    await signIn(saved.token, saved.remember);
    if (link.value) await refresh(true);
  } catch (err) {
    if (err instanceof GitHubError && err.status === 401) saveToken(null);
    else if (link.value) {
      // Offline: keep the token, show the last tree seen.
      session.value = { gh: new GitHub(saved.token), login: "" };
      void refresh(true);
    }
    fail(err);
  }
}

export async function signOut(): Promise<void> {
  saveToken(null);
  forgetKeys();
  ciphers.clear();
  keyVersion.value++;
  whole = null;
  gone = [];
  forgetBlobs();
  // First: what is being read or kept offline now stops there, and is not stored again below.
  batch(() => {
    session.value = null;
    remoteState.value = null;
    cwd.value = "";
    unsaved.value = [];
    checkError.value = null;
  });
  try {
    await forgetOffline();
  } catch {
    toast(
      "Some offline copies could not be erased from this device: clear this site's data in the browser's settings.",
      "error",
    );
  }
}

export async function chooseRepo(next: Link | null): Promise<void> {
  saveLink(next);
  // Files of the folder left behind are never sent to the next one.
  failedFiles.clear();
  storedText.clear();
  batch(() => {
    link.value = next;
    remoteState.value = null;
    cwd.value = "";
    draftDirs.value = new Set();
    pins.value = next ? loadPins(next) : [];
    pendingCount.value = 0;
    uploads.value = [];
    unsaved.value = [];
    checkError.value = null;
  });
  if (next) {
    void readUnsaved(next);
    pendingCount.value = (await pendingFiles(next)).length;
    await restoreKey(next);
    await refresh(true);
  }
}

// --- Text not saved yet --------------------------------------------------

async function readUnsaved(l: Link): Promise<void> {
  const list = await loadDrafts(l);
  if (link.value === l) unsaved.value = list;
}

/** The last thing asked for each path: a text to keep, or null (with the text the editor opened, if any). */
const textEdits = new Map<string, Draft | { opened: string | undefined }>();
/** What this tab stored for each path of the current folder. Another tab may have replaced it since. */
const storedText = new Map<string, string>();
let storingText = false;
let textLeft = false;
/** The text being typed could not be stored: closing the page would lose it. */
let textAtRisk = false;

/**
 * Keeps on this device what is typed over `path`, until it is saved or
 * discarded (`draft` null). One write at a time; the latest text wins. Only
 * this tab's text is forgotten: the last one it stored, or else the one it
 * `opened`. What another tab typed over the same file meanwhile stays.
 */
export async function keepText(
  path: string,
  draft: { baseSha: string | null; text: string } | null,
  opened?: string,
): Promise<void> {
  const l = link.value;
  if (!l) return;
  textLeft = draft !== null;
  textEdits.set(path, draft ? { path, ...draft, at: Date.now() } : { opened });
  if (storingText) return;
  storingText = true;
  try {
    while (textEdits.size > 0) {
      const edits = [...textEdits].flatMap(([p, e]): DraftEdit[] => {
        if (!("opened" in e)) return [e];
        const forget = storedText.get(p) ?? e.opened;
        return forget === undefined ? [] : [{ path: p, forget }];
      });
      textEdits.clear();
      const list = await changeDrafts(l, edits);
      textAtRisk = false;
      if (link.value !== l) continue;
      for (const e of edits) {
        if ("forget" in e) storedText.delete(e.path);
        else storedText.set(e.path, e.text);
      }
      unsaved.value = list;
    }
  } catch {
    textEdits.clear();
    if (textLeft && !textAtRisk)
      toast("This device cannot keep your text: save it before you leave this page.", "error");
    textAtRisk = textLeft;
  } finally {
    storingText = false;
  }
}

/**
 * What was typed or added here for encrypted folders and never sent: it is on
 * this device, readable without the passphrase. Of the current folder, or of
 * `every` folder this device opened (on sign-out). When the device cannot
 * tell, what this page knows of.
 */
export async function readableHere(every = false): Promise<Unsent[]> {
  const l = link.value;
  const encrypted = !!l && (remoteState.value?.encrypted ?? l.encrypted ?? false);
  const shown = (l && encrypted ? unsaved.value : []).map(
    (d): Unsent => ({ kind: "text", folder: linkKey(l as Link), path: d.path }),
  );
  if (!every && !encrypted) return [];
  const stored = await unsentInClear(every ? undefined : (l ?? undefined)).catch(() => []);
  // The current folder is known better than its last listing is.
  const mine = l ? linkKey(l) : null;
  const all = [...shown, ...stored.filter((u) => u.folder !== mine || encrypted)];
  return [...new Map(all.map((u) => [`${u.kind}:${u.folder}:${u.path}`, u])).values()];
}

/** The folder of `u` when it is not the one shown now, in words. */
export function elsewhere(u: Unsent): string | null {
  const l = link.value;
  return l && u.folder === linkKey(l) ? null : (u.folder.split("#")[0] ?? null);
}

/** Erases them. Throws when the device refuses: some are still there. */
export async function eraseHere(items: Unsent[]): Promise<void> {
  await eraseUnsent(items);
  const l = link.value;
  if (!l) return;
  const [texts, files] = await Promise.all([loadDrafts(l), pendingFiles(l)]);
  if (link.value !== l) return;
  unsaved.value = texts;
  pendingCount.value = files.length;
  if (files.length === 0) uploads.value = uploads.value.filter((u) => u.status !== "pending");
}

/** Closing or reloading the page now would lose something. */
export const wouldLose = () => sending.value || textAtRisk || storingText;

// --- Reading -------------------------------------------------------------

interface Reading {
  gh: GitHub | undefined;
  link: Link | null;
  done: Promise<void>;
}
let refreshing: Reading | null = null;

/** The head of the folder when all of its repositories were last read. */
let whole: { link: Link; head: string | null } | null = null;
/** Repositories read before that are empty or not found now: what this device keeps of them stays. */
let gone: string[] = [];

/**
 * Re-reads the branch. Unless `force`, only one request (the branch head)
 * is spent when nothing changed.
 */
export function refresh(force = false): Promise<void> {
  const r = remote.value;
  const l = link.value;
  const gh = session.value?.gh;
  if (!r) return Promise.resolve();
  if (refreshing && refreshing.link === l && refreshing.gh === gh) return refreshing.done;
  // The answer for a folder (or a session) left meanwhile is not shown under the next one.
  const current = () => link.value === l && session.value?.gh === gh;
  const mine: Reading = {
    gh,
    link: l,
    done: read(r, l, force, current).finally(() => {
      if (refreshing !== mine) return;
      loading.value = false;
      refreshing = null;
    }),
  };
  refreshing = mine;
  loading.value = true;
  return mine.done;
}

async function read(
  r: Pool,
  l: Link | null,
  force: boolean,
  current: () => boolean,
): Promise<void> {
  try {
    // The last tree seen, at once (offline, or while the network answers).
    if (!remoteState.value && l) {
      const saved = await loadSnapshot(l);
      if (saved && !remoteState.value && current()) remoteState.value = saved;
    }
    const seen = remoteState.value;
    if (!force && seen) {
      const head = await r.head();
      if (!current()) return;
      if (head === seen.head) {
        lastChecked.value = Date.now();
        online.value = true;
        checkError.value = null;
        return;
      }
    }
    const s = await r.state();
    if (!current()) return;
    const before = seen && whole?.link === l ? whole.head : (seen?.head ?? null);
    gone = r.lost(before, s.head);
    if (l) whole = { link: l, head: gone.length > 0 ? before : s.head };
    if (gone.length > 0)
      toast(
        `${gone.join(", ")} is empty now, or cannot be found: the files it held are not listed. What this device keeps offline stays.`,
        "error",
      );
    batch(() => {
      remoteState.value = s;
      lastChecked.value = Date.now();
      online.value = true;
      checkError.value = null;
    });
    if (l) {
      if (s.encrypted && !l.encrypted) {
        l.encrypted = true;
        saveLink(l);
      }
      if (gone.length === 0) void saveSnapshot(l, s);
    }
    void updatePins();
    if (pendingCount.value > 0) void flushPending();
  } catch (err) {
    if (!current()) return;
    if (err instanceof TypeError) {
      online.value = false;
      return;
    }
    // A check every 30 seconds says the same thing once; the badge keeps saying it.
    const text = describeError(err);
    const known = !force && checkError.value === text;
    checkError.value = text;
    if (!known) fail(err);
  }
}

/** Polls the branch while the page is visible; re-checks on focus and when back online. */
export function startPolling(): () => void {
  const tick = () => {
    if (document.visibilityState === "visible" && !busy.value) void refresh();
  };
  const timer = setInterval(tick, POLL_MS);
  const onVisible = () => tick();
  const onOnline = () => {
    online.value = true;
    tick();
    void flushPending();
    void updatePins();
    const s = session.value;
    // Opened offline: the login is still unknown.
    if (s && !s.login)
      void s.gh.user().then(
        (login) => (session.value = { ...s, login }),
        () => {},
      );
  };
  const onOffline = () => {
    online.value = false;
  };
  const onLeave = (e: BeforeUnloadEvent) => {
    if (wouldLose()) e.preventDefault();
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("beforeunload", onLeave);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("beforeunload", onLeave);
  };
}

const blobCache = new Map<string, Blob>();
let blobCacheBytes = 0;

function forgetBlobs(): void {
  blobCache.clear();
  blobCacheBytes = 0;
}

/** A file's content (cached in memory, up to ~150 MB). */
export async function fetchBlob(sha: string, type = "application/octet-stream"): Promise<Blob> {
  // A stored id does not say for which path it was checked: `r.get` does it each time.
  const cached = !remoteState.value?.locked;
  const hit = cached && blobCache.get(sha);
  if (hit) return hit.type === type ? hit : new Blob([hit], { type });
  const r = remote.value;
  if (!r) throw new Error("not connected");
  const l = link.value;
  const kept = l ? await pinnedBlob(l, sha) : null;
  const blob = kept
    ? new Blob([kept], { type })
    : new Blob([(await r.get(sha)) as BlobPart], { type });
  while (blobCacheBytes + blob.size > 150 * 1024 * 1024 && blobCache.size) {
    const [k, v] = blobCache.entries().next().value as [string, Blob];
    blobCache.delete(k);
    blobCacheBytes -= v.size;
  }
  if (cached && blob.size < 50 * 1024 * 1024) {
    blobCache.set(sha, blob);
    blobCacheBytes += blob.size;
  }
  return blob;
}

/** The `.nubesignore` at the root of the nubes folder, if any. */
async function ignoreText(s: RemoteState): Promise<string> {
  const f = s.files.get(".nubesignore");
  if (!f) return "";
  return (await fetchBlob(f.sha)).text();
}

/** The names left out of every sync, on state `s` (the built-in ones alone while it is locked). Free it. */
async function ignoreOf(s: RemoteState | null): Promise<Ignore> {
  await loadEngine();
  try {
    return new Ignore(s ? await ignoreText(s) : "");
  } catch (err) {
    if (err instanceof LockedError) return new Ignore();
    throw err;
  }
}

const leftOut = (path: string) =>
  `nubes leaves files named “${basename(path)}” out of every sync (it is a system file's name, or in .nubesignore): choose another name`;

/** Why no file should be created at `path`, or moved there from `from`: a file left out disappears from the devices. */
export async function ignoredProblem(path: string, from?: string): Promise<string | null> {
  const s = remoteState.value;
  try {
    // Without a network, the names of .nubesignore may not be known: the built-in ones are.
    const ignore = await ignoreOf(s).catch(() => new Ignore());
    const stays = !ignore.isIgnored(path) || (from !== undefined && ignore.isIgnored(from));
    ignore.free();
    return stays ? null : leftOut(path);
  } catch {
    return null; // The engine did not load: saving checks again.
  }
}

// --- Writing -------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();
/** The folder the running change was asked for. */
let changing: Link | null = null;

/** A change asked for one folder never lands in another opened meanwhile. */
function sameFolder(): void {
  if (link.value !== changing)
    throw new Error("Another folder was opened meanwhile: this change was not made.");
}

/** Runs repository changes one after another. */
function serial<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  const l = link.value;
  const run = queue.then(async () => {
    busy.value = label;
    changing = l;
    try {
      sameFolder();
      return await fn();
    } catch (err) {
      fail(err);
      return undefined;
    } finally {
      busy.value = null;
    }
  });
  queue = run;
  return run;
}

function message(parts: Record<string, number>): string {
  const text = Object.entries(parts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  return `nubes: ${text || "update"} (from ${deviceName()})`;
}

/** Applies changes built on the current branch, then re-reads it. */
async function commit(
  build: (s: RemoteState) => TreeChange[] | Promise<TreeChange[]>,
  msg: string,
): Promise<boolean> {
  const r = remote.value;
  if (!r) throw new Error("not connected");
  let changed = false;
  await r.apply(async (s) => {
    const changes = await build(s);
    changed = changes.length > 0;
    sameFolder();
    return changes;
  }, msg);
  // A check begun before this commit would not show it.
  await refreshing?.done;
  await refresh(true);
  return changed;
}

let uploadId = 0;

function setUpload(id: number, patch: Partial<UploadItem>): void {
  uploads.value = uploads.value.map((u) => (u.id === id ? { ...u, ...patch } : u));
}

export function clearFinishedUploads(): void {
  uploads.value = uploads.value.filter(isActive);
  failedFiles.clear();
}

/** Files whose upload failed, by row: still in this page, sent again on request. */
const failedFiles = new Map<number, { path: string; file: Blob }>();

/** Sends again the files that failed, where they were going. */
export function retryUploads(): Promise<void> {
  const again = [...failedFiles.values()];
  uploads.value = uploads.value.filter((u) => !failedFiles.has(u.id));
  failedFiles.clear();
  return again.length > 0 ? uploadNow(again, "", false).then(() => undefined) : Promise.resolve();
}

export interface PickedFile {
  /** Path relative to the folder it is dropped in. */
  path: string;
  file: File;
}

type Picked = UploadItem & { file: Blob };

/** Keeps files for later (IndexedDB) and shows them as waiting. */
async function queueOffline(l: Link | null, items: Picked[]): Promise<void> {
  if (!l || items.length === 0) return;
  const n = await addPending(
    l,
    items.map((i) => ({ path: i.path, file: i.file })),
  );
  if (link.value === l) pendingCount.value = n;
  showWaiting(items);
}

function showWaiting(items: Picked[]): void {
  for (const it of items) setUpload(it.id, { status: "pending", note: "sent when back online" });
}

/**
 * Uploads files into `dir` as a single commit. Unchanged files and blobs
 * the repository already has are not sent again. Without a network, the
 * files are kept on this device and sent when it comes back. `to`: the folder
 * they were chosen for; they never go to another one opened meanwhile.
 */
export function upload(picked: PickedFile[], dir = cwd.value, to = link.value): Promise<void> {
  if (link.value !== to) {
    toast("Another folder was opened meanwhile: the files were not added.", "error");
    return Promise.resolve();
  }
  return uploadNow(picked, dir, false).then(() => undefined);
}

/**
 * Like `upload`. For each file, true once nothing is left to do for it: the
 * repository has it (committed, or already there), or refuses it for good
 * (invalid name, too large, ignored). Any other outcome, a failure included,
 * is false. `fromQueue`: the files are already kept on this device (added
 * offline), so a network loss leaves them where they are.
 */
function uploadNow(
  picked: { path: string; file: Blob }[],
  dir: string,
  fromQueue: boolean,
): Promise<boolean[]> {
  const items: Picked[] = picked.map((p) => ({
    id: ++uploadId,
    path: joinPath(dir, p.path.normalize("NFC")),
    size: p.file.size,
    status: "queued",
    file: p.file,
  }));
  uploads.value = [...uploads.value, ...items.map(({ file: _f, ...u }) => u)];
  /** Files with an outcome shown (success or failure). */
  const final = new Set<number>();
  /** Files with nothing left to do (see above). */
  const finished = new Set<number>();
  const label = `Uploading ${items.length} file${items.length === 1 ? "" : "s"}`;
  const l = link.value;
  // Already kept on this device when they come from the queue.
  const wait = async (waiting: Picked[]) =>
    fromQueue ? showWaiting(waiting) : queueOffline(l, waiting);
  const failed = (it: Picked, err: unknown) => {
    final.add(it.id);
    const note = describeError(err);
    if (fromQueue) {
      setUpload(it.id, { status: "error", note: `${note} (kept on this device)` });
      return;
    }
    if (link.value === l) failedFiles.set(it.id, { path: it.path, file: it.file });
    setUpload(it.id, { status: "error", note, retry: true });
  };
  return serial(label, async () => {
    try {
      if (!online.value) return await wait(items);
      try {
        await send();
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        online.value = false;
        await wait(items.filter((i) => !final.has(i.id)));
      }
    } catch (err) {
      // Shown on every file it stopped (and as a toast, by `serial`).
      for (const it of items) if (!final.has(it.id)) failed(it, err);
      throw err;
    }
  }).then(() => items.map((it) => finished.has(it.id)));

  async function send(): Promise<void> {
    await loadEngine();
    const r = remote.value;
    if (!r) throw new Error("not connected");
    const shown = remoteState.value;
    // What is shown may be older than the folder's first files, sent by an upload that then failed.
    let s = shown?.head && shown.hasMeta ? shown : await r.state();
    if (!s.head || !s.hasMeta) {
      await r.ensureMeta(s);
      s = await r.state();
    } else if (!s.encrypted && (await r.head()) !== s.head) {
      // The state may be an old one, kept on this device: the folder can have been encrypted since.
      s = await r.state();
    }
    const ignore = new Ignore(await ignoreText(s));
    const ready: (TreeChange & { id: number })[] = [];
    const folders = new Set([...s.files.keys()].flatMap(parentsOf));
    /** GitHub asked to wait: the files left are not even tried. */
    let refused: unknown = null;
    let next = 0;
    /** Nothing left to do for this file: the repository has it, or refuses it for good. */
    const settle = (id: number, patch: Partial<UploadItem>) => {
      final.add(id);
      finished.add(id);
      setUpload(id, patch);
    };
    const worker = async () => {
      while (next < items.length) {
        const it = items[next++] as Picked;
        if (refused) {
          failed(it, refused);
          continue;
        }
        try {
          if (!isSafePath(it.path)) {
            settle(it.id, { status: "error", note: "invalid name" });
            continue;
          }
          if (ignore.isIgnored(it.path)) {
            settle(it.id, { status: "skipped", note: "ignored" });
            continue;
          }
          if (it.size > (s.encrypted ? MAX_ENCRYPTED_BLOB : MAX_BLOB)) {
            settle(it.id, { status: "error", note: "over GitHub's 100 MB limit" });
            continue;
          }
          // Git would put the file in place of the whole folder, or the folder in place of the file.
          const file = parentsOf(it.path).find((d) => s.files.has(d));
          if (file) throw new Error(`“${file}” is a file here, not a folder`);
          if (folders.has(it.path)) throw new Error("a folder has this name");
          setUpload(it.id, { status: "hashing" });
          const sha = await blobShaOf(it.file);
          const existing = s.files.get(it.path);
          if (existing?.sha === sha) {
            settle(it.id, { status: "unchanged" });
            continue;
          }
          if (!r.has(sha, s)) {
            setUpload(it.id, { status: "uploading" });
            await r.put(new Uint8Array(await it.file.arrayBuffer()), sha, s, it.path);
          }
          ready.push({ id: it.id, path: it.path, sha, mode: existing?.mode ?? "100644" });
          setUpload(it.id, { status: "ready" });
        } catch (err) {
          // The network went away: the whole batch waits for it.
          if (err instanceof TypeError) throw err;
          // Not sent: it stays queued if it was (GitHub may take it next time).
          if (isRateLimit(err)) refused = err;
          failed(it, err);
        }
      }
    };
    try {
      await Promise.all([worker(), worker(), worker(), worker()]);
    } finally {
      ignore.free();
    }
    if (ready.length === 0) return;
    for (const c of ready) setUpload(c.id, { status: "committing" });
    const added = ready.filter((c) => !s.files.has(c.path)).length;
    // A failure here fails every file of the commit (see the caller).
    await commit(
      (now) =>
        ready
          .filter((c) => now.files.get(c.path)?.sha !== c.sha)
          .map(({ path, sha, mode }) => ({ path, sha, ...(mode ? { mode } : {}) })),
      message({ added, updated: ready.length - added }),
    );
    for (const c of ready)
      settle(c.id, {
        status: "done",
        ...(s.files.has(c.path) ? { note: "new version, the old one is in its history" } : {}),
      });
    const dirs = new Set(draftDirs.value);
    for (const c of ready) for (const d of dirs) if (c.path.startsWith(`${d}/`)) dirs.delete(d);
    draftDirs.value = dirs;
  }
}

let flushing = false;

/**
 * Sends the files added offline, once the network is back. A file leaves
 * this device only once the repository has it (or refuses it for good);
 * the others stay queued and are sent again at the next flush.
 */
export async function flushPending(): Promise<void> {
  const l = link.value;
  if (flushing || !l || !online.value || !remote.value) return;
  flushing = true;
  try {
    const list = await pendingFiles(l);
    // Another folder was opened meanwhile: these files are not for it.
    if (link.value !== l) return;
    pendingCount.value = list.length;
    if (list.length === 0) return;
    // The new rows of this upload replace the waiting ones.
    uploads.value = uploads.value.filter((u) => u.status !== "pending");
    const stuck = new Set<string>();
    for (const round of inRounds(list)) {
      // Sent before an earlier version of the same file, it would end up under it.
      const files = round.filter((p) => !stuck.has(p.path));
      if (files.length === 0 || !online.value || link.value !== l) break;
      const finished = await uploadNow(files, "", true);
      const sent = new Set<string>();
      for (const [i, p] of files.entries()) {
        if (finished[i]) sent.add(p.id);
        else stuck.add(p.path);
      }
      if (sent.size === 0) continue;
      try {
        const left = await dropPending(l, sent);
        if (link.value === l) pendingCount.value = left;
      } catch {
        // Still queued: sent again next time. The next versions wait too, or it would replace them.
        for (const p of files) stuck.add(p.path);
      }
    }
  } finally {
    flushing = false;
  }
}

/** Keeps a folder ("" for everything) on this device, or stops keeping it. */
export function setPinned(dir: string, on: boolean): void {
  const l = link.value;
  if (!l) return;
  const next = on ? [...new Set([...pins.value, dir])] : pins.value.filter((d) => d !== dir);
  pins.value = next;
  savePins(l, next);
  // Asks the browser not to evict the offline copies (Safari would after weeks unused).
  if (on) void globalThis.navigator?.storage?.persist?.().catch(() => false);
  const name = dir ? basename(dir) : "Everything";
  // Said once it is true: a big folder takes a while, and the network can go away.
  void updatePins().then((stored) => {
    if (on && stored) toast(`${name} is kept on this device`);
  });
  if (!on) toast(`${name} is no longer kept offline`);
}

let pinning = false;
let pinAgain = false;

/** Brings the offline copies in line with the pinned folders and the current tree; whether they are. */
export async function updatePins(): Promise<boolean> {
  const l = link.value;
  // A locked folder's files cannot be read yet: they are kept once it is unlocked.
  if (!l || locked.value || remoteState.value?.locked) return false;
  if (pinning) {
    pinAgain = true;
    return false;
  }
  pinning = true;
  try {
    do {
      pinAgain = false;
      const s = remoteState.value;
      if (!s) break;
      const wanted = new Set<string>();
      for (const [p, f] of s.files) if (isPinned(pins.value, p)) wanted.add(f.sha);
      if (wanted.size === 0 && pins.value.length === 0) {
        await clearPinCache(l);
        continue;
      }
      if (gone.length > 0) return false;
      await syncPinCache(
        l,
        wanted,
        (sha) => fetchBlob(sha),
        (done, total) => {
          pinStatus.value = `Saving for offline use (${done}/${total})`;
        },
      );
    } while (pinAgain);
    return true;
  } catch (err) {
    // Signed out, or another folder opened, while the files were read: nothing went wrong.
    if (!session.value || link.value !== l) return false;
    if (!(err instanceof TypeError)) fail(err);
    else toast("The network went away: not everything is kept on this device yet.", "error");
    return false;
  } finally {
    pinning = false;
    pinStatus.value = null;
  }
}

/** Deletes files and folders (everything under them) in one commit. */
export function remove(paths: string[]): Promise<void> {
  return serial("Deleting", async () => {
    let n = 0;
    await commit(
      (s) => {
        const all = new Set(paths.flatMap((p) => filesUnder(s.files, p)));
        n = all.size;
        return [...all].map((path) => ({ path, sha: null }));
      },
      message({ deleted: paths.length }),
    );
    const drafts = new Set(draftDirs.value);
    for (const p of paths) drafts.delete(p);
    draftDirs.value = drafts;
    toast(
      n === 1
        ? "Deleted 1 file (still in the history)"
        : `Deleted ${n} files (still in the history)`,
    );
  }).then(() => undefined);
}

/** What stops `path` from being created on state `s`, in words; null if nothing does. */
export function nameProblem(s: RemoteState | null, path: string): string | null {
  if (!isSafePathLoose(path)) return `“${path}” is not a valid name`;
  const file = parentsOf(path).find((d) => s?.files.has(d));
  return file ? `“${file}” is a file, not a folder` : null;
}

/** The changes that move several items, each to its new path. */
function movesOn(s: RemoteState, moves: [string, string][]): TreeChange[] {
  const taken = new Set<string>();
  return moves.flatMap(([from, to]) => {
    if (taken.has(to))
      throw new Error(
        `Two of these items are named ${basename(to)}: move them to different folders`,
      );
    taken.add(to);
    return moveChanges(s, from, to);
  });
}

const into = (paths: string[], dir: string): [string, string][] =>
  paths
    .map((p): [string, string] => [p, joinPath(dir, basename(p))])
    .filter(([from, to]) => from !== to);

/** Why moving `from` to `to` would be refused now, before the dialog closes on what was typed. */
export function moveProblem(from: string, to: string): string | null {
  return problemOf([[from, to]]);
}

/** Same for `moveInto`. */
export function moveIntoProblem(paths: string[], dir: string): string | null {
  const moves = into(paths, dir);
  return moves.length === 0 ? "They are already in that folder." : problemOf(moves);
}

/** Refuses moves that would take files out of every sync; what is left out already can go anywhere. */
async function requireSynced(s: RemoteState, changes: TreeChange[]): Promise<TreeChange[]> {
  const ignore = await ignoreOf(s);
  try {
    // `moveChanges` gives each new path, then the old one.
    for (let i = 0; i < changes.length; i += 2) {
      const to = (changes[i] as TreeChange).path;
      const from = (changes[i + 1] as TreeChange).path;
      if (ignore.isIgnored(to) && !ignore.isIgnored(from)) throw new Error(leftOut(to));
    }
  } finally {
    ignore.free();
  }
  return changes;
}

function problemOf(moves: [string, string][]): string | null {
  const s = remoteState.value;
  if (!s) return null;
  try {
    movesOn(s, moves);
    return null;
  } catch (err) {
    return describeError(err);
  }
}

/** The changes that move `from` (a file or folder) to `to`, on state `s`. */
function moveChanges(s: RemoteState, from: string, to: string): TreeChange[] {
  if (to === from || to.startsWith(`${from}/`))
    throw new Error(`${basename(from)} cannot go inside itself`);
  const problem = nameProblem(s, to);
  if (problem) throw new Error(problem);
  const src = filesUnder(s.files, from);
  if (src.length === 0) throw new Error(`${basename(from)} no longer exists`);
  if (filesUnder(s.files, to).length > 0) throw new Error(`${to} already exists`);
  const out: TreeChange[] = [];
  for (const p of src) {
    const f = s.files.get(p);
    if (!f) continue;
    out.push({ path: to + p.slice(from.length), sha: f.sha, mode: f.mode }, { path: p, sha: null });
  }
  return out;
}

/** Renames or moves a file or folder. Content is not re-uploaded. */
export function move(from: string, to: string): Promise<void> {
  return serial("Moving", async () => {
    await commit(
      (s) => requireSynced(s, moveChanges(s, from, to)),
      `nubes: move ${from} to ${to} (from ${deviceName()})`,
    );
  }).then(() => undefined);
}

/** Moves files and folders into `dir` ("" for the top folder), in one commit. */
export function moveInto(paths: string[], dir: string): Promise<void> {
  return serial("Moving", async () => {
    const moving = into(paths, dir);
    if (moving.length === 0) return;
    await commit(
      (s) => requireSynced(s, movesOn(s, moving)),
      `nubes: move ${moving.length} item${moving.length === 1 ? "" : "s"} to ${dir || "the top folder"} (from ${deviceName()})`,
    );
    toast(
      `Moved ${moving.length} item${moving.length === 1 ? "" : "s"} to ${dir || "the top folder"}`,
    );
  }).then(() => undefined);
}

/**
 * Saves edited text over `path`, which held `baseSha` when the edit began.
 * If it changed elsewhere meanwhile, the edit is saved as a conflict copy
 * beside it (the engine's rule, as for a sync). Returns where it went.
 */
export function saveText(
  path: string,
  baseSha: string | null,
  text: string,
): Promise<string | null> {
  return serial("Saving", async () => {
    await loadEngine();
    const r = remote.value;
    if (!r) throw new Error("not connected");
    const data = new TextEncoder().encode(text);
    const sha = gitBlobSha(data);
    let target = path;
    await commit(
      async (s) => {
        const now: Snapshot = {};
        for (const [p, f] of s.files) now[p] = { sha: f.sha, size: f.size };
        const base: Snapshot = { ...now };
        if (baseSha) base[path] = { sha: baseSha, size: 0 };
        else delete base[path];
        const p = plan({
          base,
          local: { ...now, [path]: { sha, size: data.length } },
          remote: now,
          device: deviceName(),
          stamp: stamp(),
          maxSize: s.encrypted ? MAX_ENCRYPTED_BLOB : MAX_BLOB,
        });
        const a = p.actions.find((x) => x.path === path);
        if (!a) {
          // Nothing to do: the repository has this very text, or the engine leaves this name out.
          if (now[path]?.sha === sha) return [];
          throw new Error(`Not saved: ${leftOut(path)}. Your text is still here`);
        }
        if (a.op === "conflict") target = a.renamedTo;
        else if (a.op === "upload") target = path;
        else throw new Error(`${basename(path)} cannot be saved here`);
        await r.put(data, sha, s, target);
        return [{ path: target, sha, mode: s.files.get(path)?.mode ?? "100644" }];
      },
      message({ [baseSha ? "updated" : "added"]: 1 }),
    );
    toast(
      target === path
        ? `Saved ${basename(path)}`
        : `${basename(path)} changed elsewhere meanwhile: your text is saved as ${basename(target)}`,
    );
    return target;
  }).then((t) => t ?? null);
}

/** Brings back a deleted file as it was in commit `before`. Its content is still in the repository. */
export function restoreDeleted(path: string, before: string): Promise<boolean> {
  return serial("Restoring", async () => {
    const r = remote.value;
    if (!r) throw new Error("not connected");
    const sha = await r.versionAt(path, before);
    if (!sha) throw new Error(`${basename(path)} is not in that version`);
    await commit((s) => {
      if (s.files.has(path)) throw new Error(`${path} exists again`);
      return [{ path, sha, mode: "100644" }];
    }, `nubes: restore ${path} (from ${deviceName()})`);
    toast(`Restored ${path}`);
    return true;
  }).then((ok) => ok ?? false);
}

/** Makes an older version of a file the current one. */
export function restoreVersion(path: string, sha: string): Promise<void> {
  return serial("Restoring", async () => {
    const changed = await commit((s) => {
      const f = s.files.get(path);
      return f?.sha === sha ? [] : [{ path, sha, mode: f?.mode ?? "100644" }];
    }, `nubes: restore ${path} (from ${deviceName()})`);
    toast(changed ? `Restored ${basename(path)}` : `${basename(path)} already has that content`);
  }).then(() => undefined);
}

function isSafePathLoose(p: string): boolean {
  return (
    !p.includes("\\") &&
    !p.includes("\0") &&
    p.split("/").every((c) => c && c !== "." && c !== "..")
  );
}

export function addDraftDir(path: string): void {
  draftDirs.value = new Set([...draftDirs.value, path]);
}

/** Saves a Blob through a temporary link (works on iPadOS Safari too). */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadFile(path: string): Promise<void> {
  const f = remoteState.value?.files.get(path);
  if (!f) return;
  try {
    busy.value = `Downloading ${basename(path)}`;
    saveBlob(await fetchBlob(f.sha), basename(path));
  } catch (err) {
    fail(err);
  } finally {
    busy.value = null;
  }
}

/** Downloads a folder (or everything) as a zip. */
export function downloadZip(dir: string): Promise<void> {
  const s = remoteState.value;
  const l = link.value;
  if (!s || !l) return Promise.resolve();
  const paths = dir ? filesUnder(s.files, dir) : [...s.files.keys()];
  return zipFiles(
    paths,
    dir,
    `${dir ? basename(dir) : (l.pool?.name ?? l.repo.split("/")[1])}.zip`,
  );
}

/** Downloads some files and folders of `dir` as one zip. */
export function downloadSelection(items: string[], dir: string): Promise<void> {
  const s = remoteState.value;
  if (!s) return Promise.resolve();
  const paths = [...new Set(items.flatMap((p) => filesUnder(s.files, p)))];
  const name = items.length === 1 ? basename(items[0] as string) : dir ? basename(dir) : "files";
  return zipFiles(paths, dir, `${name}.zip`);
}

/** Zips `paths`, named relative to `dir`. */
async function zipFiles(paths: string[], dir: string, name: string): Promise<void> {
  const s = remoteState.value;
  if (!s || paths.length === 0) return;
  try {
    const { zip } = await import("./ui/zip");
    let done = 0;
    busy.value = `Preparing zip (0/${paths.length})`;
    const strip = dir ? `${dir}/` : "";
    const blob = await zip(
      paths.map((p) => ({
        name: p.slice(strip.length),
        read: async () => {
          const f = s.files.get(p);
          const b = f ? await fetchBlob(f.sha) : new Blob([]);
          busy.value = `Preparing zip (${++done}/${paths.length})`;
          return new Uint8Array(await b.arrayBuffer());
        },
      })),
    );
    saveBlob(blob, name);
  } catch (err) {
    fail(err);
  } finally {
    busy.value = null;
  }
}

export const isEmptyRepo = computed(() => {
  const s = remoteState.value;
  return !!s && s.files.size === 0;
});
