/**
 * A nubes folder inside a GitHub repository: one branch, and optionally a
 * prefix (a sub-folder of the repository). Paths here are relative to the
 * prefix; the repository-wide `.nubes/meta.json` marks it as a nubes repo.
 *
 * An encrypted folder (it has `.nubes/key.json`) stores each file as
 * `<path>.pqbox` (a pqbox sealed box), and `.nubes/manifest.json` maps each path to the id of its
 * plain content. This class hides the difference: paths and ids are the
 * plain ones in both modes, so the engine compares the same things. Mirrors
 * `Remote` in cli/src/github.rs.
 */
import type { Cipher } from "../crypto";
import { GitHub, GitHubError, RefMovedError, type TreeChange } from "./client";

export interface RepoTarget {
  /** `owner/name`. */
  full: string;
  branch: string;
  /** Sub-folder of the repository, without leading or trailing slash ("" for the root). */
  prefix: string;
  /** A member of a pool (FORMAT.md version 3): written into its meta.json. */
  pool?: { name: string; index: number; maxSize: number };
}

export interface RemoteFile {
  sha: string;
  size: number;
  mode: string;
}

/** One file of an encrypted folder, as the manifest records it. */
export interface Sealed {
  /**
   * The git blob id of the plain content (what the engine compares). In a
   * version 2 manifest it is only in memory, and only once unlocked.
   */
  plainSha?: string;
  /** Version 2: `plainSha`, sealed with the folder's key ({@link Cipher.sealId}). */
  id?: string;
  size: number;
  /** The blob that stores it, encrypted, as `<path>.pqbox`. */
  blobSha: string;
}

export interface Manifest {
  version: number;
  files: Record<string, Sealed>;
}

export interface RemoteState {
  /** The branch's commit, null while the repository is empty. */
  head: string | null;
  tree: string | null;
  /** Files under the prefix, by path relative to it. Symlinks and submodules are left out. */
  files: Map<string, RemoteFile>;
  /** Content already stored: uploading it again is never needed. */
  blobs: Set<string>;
  /** Whether `.nubes/meta.json` exists at the repository root. */
  hasMeta: boolean;
  /** Its blob id. */
  metaBlob?: string | null;
  /** Whether the folder is encrypted (it has `.nubes/key.json`). */
  encrypted?: boolean;
  keyBlob?: string | null;
  manifest?: Manifest;
  /** The manifest is of an older version and this device has the key: it is rewritten before the next change. */
  outdated?: boolean;
  /** The ids of a version 2 manifest could not be read without the key: `files` have their stored ids instead. */
  locked?: boolean;
  /** Encrypted folder: plain id → stored blob id. */
  stored?: Map<string, string>;
  /** Encrypted folder: files nubes did not write (no manifest entry), left alone. */
  foreign?: string[];
}

export const META_PATH = ".nubes/meta.json";
/** nubes' own files, at the top of the nubes folder. */
export const OWN_DIR = ".nubes/";
export const KEY_FILE = ".nubes/key.json";
export const MANIFEST_FILE = ".nubes/manifest.json";
/**
 * The manifest version this build writes. Version 1 is still read: it holds
 * the plain ids in clear, so anyone who reads the repository can check a
 * guess of a file's content.
 */
const MANIFEST_VERSION = 2;
/** An encrypted folder of format version 2 (age), no longer read. */
const LEGACY_KEY_FILE = ".nubes/key.age";
/** Suffix of each file of an encrypted folder: a pqbox sealed box. */
export const SEALED_SUFFIX = ".pqbox";
/** FORMAT.md version of an encrypted folder (pqbox), a member of a pool included. */
const ENCRYPTED_FORMAT_VERSION = 4;
/** FORMAT.md version of a member of a pool (plain or encrypted). */
export const POOL_FORMAT_VERSION = 3;

export function metaJson(mode: "plain" = "plain"): string {
  return `${JSON.stringify(
    { format: "nubes", version: 1, mode, createdAt: new Date().toISOString() },
    null,
    2,
  )}\n`;
}

export function normalizePrefix(prefix: string): string {
  return prefix
    .split("/")
    .filter((p) => p && p !== ".")
    .join("/");
}

/** The folder is encrypted and this device does not have its key yet. */
export class LockedError extends Error {
  constructor() {
    super("This folder is encrypted: enter its passphrase to open its files.");
    this.name = "LockedError";
  }
}

/** A folder known as encrypted has no key file any more, in `repo`. */
export class NoLongerEncryptedError extends Error {
  constructor(repo: string) {
    super(
      `This folder was encrypted and its .nubes/key.json is no longer in the repository ${repo}: nothing was sent. Restore that file from the repository's history. If you made the folder again without encryption on purpose, sign out, then link it again.`,
    );
    this.name = "NoLongerEncryptedError";
  }
}

const enc = new TextEncoder();

export class Remote {
  readonly prefix: string;
  /** The key of an encrypted folder, once unlocked; only used once proved to be (`unlocked`). */
  cipher: Cipher | null = null;
  /** The key file last read, by blob id, and the key proved to be its key. */
  #keyBlob: string | null = null;
  #proved: Cipher | null = null;
  /** Whether the last state read was of an encrypted folder. */
  encrypted = false;
  /**
   * The folder is known as encrypted (this device's link, its pool, or a
   * state read before): {@link put} and {@link commit} then refuse to write
   * in clear, whatever the state they are given says.
   */
  mustBeEncrypted = false;
  /** Plain id → stored id and size, for content seen or uploaded. */
  readonly #known = new Map<string, { blob: string; size: number }>();
  readonly #manifests = new Map<string, Manifest>();
  /** Stored ids given in place of the plain ones (the last state was read locked): the entries they stand for. */
  #opaque = new Map<string, [path: string, e: Sealed][]>();

  constructor(
    readonly gh: GitHub,
    readonly target: RepoTarget,
  ) {
    this.prefix = normalizePrefix(target.prefix);
  }

  /** Repository path of a nubes path. */
  full(path: string): string {
    return this.prefix ? `${this.prefix}/${path}` : path;
  }

  /** Where a file is stored in the repository (`.pqbox` added in an encrypted folder). */
  storedPath(path: string): string {
    return this.encrypted ? `${this.full(path)}${SEALED_SUFFIX}` : this.full(path);
  }

  /** The nubes path of a repository path, or null if outside the folder or nubes' own. */
  nubesPath(repoPath: string): string | null {
    const strip = this.prefix ? `${this.prefix}/` : "";
    if (!repoPath.startsWith(strip)) return null;
    const rel = repoPath.slice(strip.length);
    if (rel.startsWith(OWN_DIR)) return null;
    if (!this.encrypted) return rel;
    return rel.endsWith(SEALED_SUFFIX) ? rel.slice(0, -SEALED_SUFFIX.length) : null;
  }

  async #manifest(sha: string): Promise<Manifest> {
    const hit = this.#manifests.get(sha);
    if (hit) return hit;
    const { readManifest } = await import("../crypto");
    const out = readManifest(await this.gh.blob(this.target.full, sha));
    this.#manifests.set(sha, out);
    return out;
  }

  /** The plain id of an entry of the manifest, or null while the folder is locked. */
  #plainId(path: string, e: Sealed): string | null {
    const c = this.#key();
    if (!e.plainSha && c) e.plainSha = c.openId(e.id ?? "", e.blobSha, path);
    return e.plainSha ?? null;
  }

  /** The key, if this device has the one of the key file `blob`. */
  #key(blob: string | null | undefined = this.#keyBlob): Cipher | null {
    return this.cipher === this.#proved && blob === this.#keyBlob ? this.cipher : null;
  }

  /** Whether this device has the key of the folder last read. */
  get unlocked(): boolean {
    return !!this.#key();
  }

  /**
   * Uses `c`, taken from the folder's key file, if it opens what is stored
   * here: the key file of another folder can be there in its place, with the
   * same passphrase.
   */
  async useKey(c: Cipher, state: RemoteState): Promise<void> {
    const { opens } = await import("../crypto");
    const { full } = this.target;
    const { files, keyBlob = null } = state;
    const manifest = state.manifest ?? { version: MANIFEST_VERSION, files: {} };
    const blob = (sha: string) => this.gh.blob(full, sha);
    if (!(await opens(c, { manifest, stored: (p) => files.has(p), blob })))
      throw new Error(
        `The key in .nubes/key.json opens nothing in this folder of ${full}: nothing was sent. Restore .nubes/key.json, or .nubes/manifest.json, from the repository's history.`,
      );
    this.#keyBlob = keyBlob;
    this.#proved = this.cipher = c;
  }

  async state(): Promise<RemoteState> {
    const { full, branch } = this.target;
    const head = await this.gh.head(full, branch);
    const files = new Map<string, RemoteFile>();
    const blobs = new Set<string>();
    if (!head) return { head, tree: null, files, blobs, hasMeta: false };
    const tree = await this.gh.commitTree(full, head);
    const strip = this.prefix ? `${this.prefix}/` : "";
    const entries = (await this.gh.tree(full, tree)).filter((e) => e.type === "blob");
    const find = (p: string) => entries.find((e) => e.path === strip + p)?.sha ?? null;
    const keyBlob = find(KEY_FILE);
    if (!keyBlob && find(LEGACY_KEY_FILE))
      throw new Error(
        "This folder was encrypted with age by an older nubes, which is no longer supported: create a new encrypted folder and copy the files there.",
      );
    // The manifest is only written next to a key file: it was deleted.
    if (!keyBlob && find(MANIFEST_FILE)) throw new NoLongerEncryptedError(full);
    const encrypted = keyBlob !== null;
    if (encrypted) this.mustBeEncrypted = true;
    const manifestBlob = encrypted ? find(MANIFEST_FILE) : null;
    const manifest: Manifest = manifestBlob
      ? await this.#manifest(manifestBlob)
      : { version: MANIFEST_VERSION, files: {} };
    if (encrypted && keyBlob !== this.#keyBlob) {
      this.#keyBlob = keyBlob;
      this.#proved = null;
      this.#known.clear(); // maybe stored for another key
    }
    if (encrypted && this.cipher && !this.unlocked) {
      const c = this.cipher;
      const { isKeyOf } = await import("../crypto");
      const at = new Set(entries.map((e) => `${e.path}:${e.sha}`));
      const folder = {
        manifest,
        stored: (p: string, e: Sealed) => at.has(`${strip}${p}${SEALED_SUFFIX}:${e.blobSha}`),
        blob: (sha: string) => this.gh.blob(full, sha),
      };
      if (await isKeyOf(c, folder, find(META_PATH))) this.#proved = c;
    }
    const stored = new Map<string, string>();
    const foreign: string[] = [];
    const opaque = new Map<string, [path: string, e: Sealed][]>();
    let hasMeta = false;
    let metaBlob: string | null = null;
    for (const e of entries) {
      if (e.path === META_PATH) {
        hasMeta = true;
        metaBlob = e.sha;
      }
      if (!encrypted) blobs.add(e.sha);
      // Symlinks (120000) are not files nubes can sync.
      if (e.mode === "120000") continue;
      if (strip && !e.path.startsWith(strip)) continue;
      const rel = e.path.slice(strip.length);
      // nubes' own metadata is not one of the user's files.
      if (rel.startsWith(OWN_DIR)) continue;
      if (!encrypted) {
        files.set(rel, { sha: e.sha, size: e.size ?? 0, mode: e.mode });
        continue;
      }
      const path = rel.endsWith(SEALED_SUFFIX) ? rel.slice(0, -SEALED_SUFFIX.length) : null;
      const m = path ? manifest.files[path] : undefined;
      if (!path || !m || m.blobSha !== e.sha) {
        foreign.push(rel);
        continue;
      }
      const plain = this.#plainId(path, m);
      if (plain) {
        blobs.add(plain);
        stored.set(plain, e.sha);
        this.#known.set(plain, { blob: e.sha, size: m.size });
      } else opaque.set(e.sha, [...(opaque.get(e.sha) ?? []), [path, m]]);
      files.set(path, { sha: plain ?? e.sha, size: m.size, mode: e.mode });
    }
    this.encrypted = encrypted;
    this.#opaque = opaque;
    return {
      head,
      tree,
      files,
      blobs,
      hasMeta,
      metaBlob,
      encrypted,
      keyBlob,
      manifest,
      outdated: manifest.version !== MANIFEST_VERSION && this.unlocked && files.size > 0,
      locked: opaque.size > 0,
      stored,
      foreign,
    };
  }

  /** The branch's commit (one request). */
  head(): Promise<string | null> {
    return this.gh.head(this.target.full, this.target.branch);
  }

  /** FORMAT.md's `.nubes/meta.json` for this folder (with its public key if encrypted). */
  metaText(publicKey?: string): string {
    const m: Record<string, unknown> = {
      format: "nubes",
      version: 1,
      mode: publicKey ? "pqbox" : "plain",
    };
    const pool = this.target.pool;
    if (pool)
      Object.assign(m, {
        version: POOL_FORMAT_VERSION,
        pool: pool.name,
        index: pool.index,
        maxSize: pool.maxSize,
      });
    if (publicKey)
      Object.assign(m, { version: ENCRYPTED_FORMAT_VERSION, suite: "pqbox-max", publicKey });
    m.createdAt = new Date().toISOString();
    return `${JSON.stringify(m, null, 2)}\n`;
  }

  /** The parsed `.nubes/meta.json`, if any. */
  async readMeta(state: RemoteState): Promise<Record<string, unknown> | null> {
    if (!state.metaBlob) return null;
    try {
      return JSON.parse(
        new TextDecoder().decode(await this.gh.blob(this.target.full, state.metaBlob)),
      );
    } catch {
      return null;
    }
  }

  /** Writes `.nubes/meta.json` if missing; creates the first commit of an empty repository. */
  async ensureMeta(state?: RemoteState): Promise<void> {
    const s = state ?? (await this.state());
    if (s.hasMeta) return;
    await this.gh.putFile(
      this.target.full,
      this.target.branch,
      META_PATH,
      enc.encode(this.metaText()),
      "nubes: initialize",
    );
  }

  /** Opens an encrypted folder with its passphrase. */
  async unlock(state: RemoteState, passphrase: string): Promise<Cipher> {
    if (!state.keyBlob) throw new Error("This folder is not encrypted.");
    const { unlockKey } = await import("../crypto");
    const c = await unlockKey(await this.gh.blob(this.target.full, state.keyBlob), passphrase);
    await this.useKey(c, state);
    return c;
  }

  /** Makes a new, empty folder encrypted: its key, locked with `passphrase`. */
  async initEncryption(passphrase: string): Promise<Cipher> {
    const { lockKey, newCipher } = await import("../crypto");
    let state = await this.state();
    if (!state.head || !state.hasMeta) {
      await this.ensureMeta(state);
      state = await this.state();
    }
    if (state.encrypted) throw new Error("This folder is already encrypted.");
    if (state.files.size > 0)
      throw new Error(
        `This folder already has ${state.files.size} plain file${state.files.size === 1 ? "" : "s"}: encryption is for a new folder (a new repository, or a new folder inside one).`,
      );
    const cipher = await newCipher();
    await this.#seal(state, await lockKey(cipher, passphrase), cipher);
    return cipher;
  }

  /**
   * Makes a new, empty member of an encrypted pool encrypted with the pool's
   * key: the same `key.json` (locked by the same passphrase).
   */
  async adoptKey(keyFile: Uint8Array, cipher: Cipher): Promise<void> {
    let state = await this.state();
    if (!state.head || !state.hasMeta) {
      await this.ensureMeta(state);
      state = await this.state();
    }
    if (state.encrypted) return; // another device did it: the next read checks its key file
    if (state.files.size > 0)
      throw new Error(`${this.target.full} has plain files: it cannot join an encrypted folder.`);
    await this.#seal(state, keyFile, cipher);
    this.encrypted = true;
  }

  /** Commits the key file and the encrypted folder's meta.json (not content: no guard). */
  async #seal(state: RemoteState, keyFile: Uint8Array, cipher: Cipher): Promise<void> {
    const { full } = this.target;
    const keyBlob = await this.gh.createBlob(full, keyFile);
    await this.#write(
      [
        { path: this.full(KEY_FILE), sha: keyBlob },
        {
          path: this.full(META_PATH),
          sha: await this.gh.createBlob(full, enc.encode(this.metaText(cipher.publicKey))),
        },
      ],
      "nubes: encrypt this folder",
      state,
    );
    this.mustBeEncrypted = true;
    this.#keyBlob = keyBlob;
    this.#proved = this.cipher = cipher;
  }

  #cipher(blob?: string | null): Cipher {
    const c = this.#key(blob);
    if (!c) throw new LockedError();
    return c;
  }

  /** Throws if writing on `state` would send content of an encrypted folder in clear. */
  #refuseClear(state: RemoteState): void {
    if (!state.encrypted && (this.mustBeEncrypted || this.cipher))
      throw new NoLongerEncryptedError(this.target.full);
  }

  /**
   * Rewrites an `outdated` manifest in the current version. If someone else
   * commits first, or the token may only read, a later change does it.
   */
  async upgradeManifest(state: RemoteState): Promise<void> {
    try {
      await this.commit([], "nubes: seal the content ids of the manifest", state);
    } catch (err) {
      const readOnly = err instanceof GitHubError && (err.status === 403 || err.status === 404);
      if (!readOnly && !(err instanceof RefMovedError)) throw err;
    }
  }

  /** Whether content `sha` (plain id) is already stored. */
  has(sha: string, state: RemoteState): boolean {
    return state.encrypted
      ? !!state.stored?.has(sha) || this.#known.has(sha)
      : state.blobs.has(sha);
  }

  /** Stores content whose plain id is `sha` (encrypted in an encrypted folder). */
  async put(data: Uint8Array, sha: string, state: RemoteState): Promise<void> {
    this.#refuseClear(state);
    if (this.has(sha, state)) return;
    const { full } = this.target;
    if (!state.encrypted) {
      const got = await this.gh.createBlob(full, data);
      if (got !== sha) throw new Error(`GitHub stored ${got}, expected ${sha}`);
      return;
    }
    // `state` may be one this device kept: read the folder to prove the key.
    if (this.cipher && !this.#key(state.keyBlob)) await this.state();
    const blob = await this.gh.createBlob(full, await this.#cipher(state.keyBlob).encrypt(data));
    this.#known.set(sha, { blob, size: data.length });
  }

  /** The plain content whose id is `sha`. */
  async get(sha: string): Promise<Uint8Array> {
    const { full } = this.target;
    if (!this.encrypted && !this.mustBeEncrypted) return this.gh.blob(full, sha);
    const cipher = this.#cipher();
    const entries = this.#opaque.get(sha);
    // Listed before the key was known: this is where their ids are checked.
    for (const [path, e] of entries ?? []) cipher.openId(e.id ?? "", e.blobSha, path);
    const blob = this.#known.get(sha)?.blob ?? (entries ? sha : null);
    if (!blob) throw new Error(`No encrypted content for ${sha}`);
    return cipher.decrypt(await this.gh.blob(full, blob));
  }

  /** The plain id of `path` at commit `rev`, if it existed there. */
  async versionAt(path: string, rev: string): Promise<string | null> {
    const { full } = this.target;
    if (!this.encrypted) return this.gh.fileAt(full, this.full(path), rev);
    const m = await this.gh.fileAt(full, this.full(MANIFEST_FILE), rev);
    const e = m ? (await this.#manifest(m)).files[path] : undefined;
    if (!e) return null;
    const plain = this.#plainId(path, e);
    if (!plain) throw new LockedError();
    this.#known.set(plain, { blob: e.blobSha, size: e.size });
    return plain;
  }

  /**
   * Commits `changes` (nubes paths, plain ids) on `state` and moves the
   * branch, only if nobody moved it in between (RefMovedError otherwise).
   * In an encrypted folder, files go to `<path>.pqbox` and the manifest
   * follows in the same commit, in the current version (a locked device can
   * only keep the one it read).
   */
  async commit(changes: TreeChange[], message: string, state: RemoteState): Promise<string> {
    this.#refuseClear(state);
    const { full } = this.target;
    let out: TreeChange[];
    if (state.encrypted) {
      const files = { ...state.manifest?.files };
      const key = this.#key(state.keyBlob);
      out = [];
      for (const c of changes) {
        const path = `${this.full(c.path)}${SEALED_SUFFIX}`;
        if (c.sha === null) {
          delete files[c.path];
          out.push({ path, sha: null });
          continue;
        }
        const k = this.#known.get(c.sha);
        if (!k) {
          if (this.#opaque.has(c.sha)) throw new LockedError();
          throw new Error(`${c.path} was not uploaded`);
        }
        if (!key && state.stored?.get(c.sha) !== k.blob) throw new LockedError();
        files[c.path] = { plainSha: c.sha, size: k.size, blobSha: k.blob };
        out.push({ path, sha: k.blob, ...(c.mode ? { mode: c.mode } : {}) });
      }
      const { writeManifest } = await import("../crypto");
      const version = (!key && state.manifest?.version) || MANIFEST_VERSION;
      const text = writeManifest({ version, files }, () => this.#cipher(state.keyBlob));
      out.push({
        path: this.full(MANIFEST_FILE),
        sha: await this.gh.createBlob(full, enc.encode(text)),
      });
    } else {
      out = changes.map((c) => ({ ...c, path: this.full(c.path) }));
    }
    return this.#write(out, message, state);
  }

  /** Commits `out` (repository paths, stored ids) on `state`. */
  async #write(out: TreeChange[], message: string, state: RemoteState): Promise<string> {
    const { full, branch } = this.target;
    const { head, tree } = state;
    if (!head || !tree) throw new Error("empty repository");
    const newTree = await this.gh.createTree(full, tree, out);
    if (newTree === tree) return head;
    const commit = await this.gh.createCommit(full, message, newTree, [head]);
    await this.gh.updateRef(full, branch, commit);
    return commit;
  }

  /**
   * Reads the branch, asks `build` for the changes to make on that state,
   * and commits them; starts over if the branch moved meanwhile.
   * Returns the new head (or the old one when there was nothing to change).
   */
  async apply(
    build: (state: RemoteState) => TreeChange[] | Promise<TreeChange[]>,
    message: string,
  ): Promise<string | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      let state = await this.state();
      if (!state.head || !state.hasMeta) {
        await this.ensureMeta(state);
        state = await this.state();
      }
      const changes = await build(state);
      if (changes.length === 0 || !state.head || !state.tree) return state.head;
      try {
        return await this.commit(changes, message, state);
      } catch (err) {
        if (err instanceof RefMovedError) continue;
        throw err;
      }
    }
    throw new RefMovedError();
  }
}

export { GitHub };
