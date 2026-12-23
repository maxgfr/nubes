/**
 * End-to-end encryption of a folder (`pqbox` mode, FORMAT.md version 4), as
 * the CLI does it (cli/src/crypt.rs), with pqbox and its default suite
 * `pqbox-max`: one KEM key pair per folder (ML-KEM-1024 + ECDH P-384), each
 * file a pqbox sealed box to its public key. The key pair is kept in the
 * repository as `.nubes/key.json`, locked by the passphrase: Argon2id
 * (pqbox's `passwordDeriveKey`, costs fixed by the key file's version), then
 * HKDF-SHA-256, then XChaCha20-Poly1305. pqbox loads only for an encrypted
 * folder.
 */
import { gitBlobSha, loadEngine } from "./engine";
import type { TreeChange } from "./github/client";
import {
  LockedError,
  MANIFEST_VERSION,
  type Manifest,
  type RemoteState,
  SEALED_SUFFIX,
  type Sealed,
} from "./github/repo";

/** What encrypts and decrypts a folder's files. */
export interface Cipher {
  /** What this device keeps: both halves of the key pair. */
  readonly secret: string;
  /** The public key, base64 (what meta.json records). */
  readonly publicKey: string;
  encrypt(data: Uint8Array): Promise<Uint8Array>;
  decrypt(data: Uint8Array): Promise<Uint8Array>;
  /** `plainSha` as the manifest stores it for the blob `blobSha` named `path` (manifest version 2). */
  sealId(plainSha: string, blobSha: string, path: string): string;
  /** The plain id {@link Cipher.sealId} sealed; throws if it is for another blob or path, or altered. */
  openId(id: string, blobSha: string, path: string): string;
}

/** `.nubes/key.json`. */
interface KeyFile {
  format: "nubes-key";
  version: 1;
  /** Argon2id salt, base64 (16 bytes). */
  salt: string;
  /** pqbox AEAD ciphertext (XChaCha20-Poly1305) of {@link KeyPair} as JSON, base64. */
  key: string;
}

/** What `key.json` locks. */
interface KeyPair {
  secretKey: string;
  publicKey: string;
}

/**
 * Argon2id costs of key file version 1 (pqbox's defaults: 64 MiB, 3 passes,
 * 1 lane). Part of the format: a new version, never a field in the file.
 */
const KEY_V1_COSTS = { mCost: 64 * 1024, tCost: 3, pCost: 1 } as const;
/** HKDF-SHA-256 `info` of the key that locks the key pair (as the CLI). */
const WRAP_INFO = new TextEncoder().encode("nubes/v1/folder-key");
/** Associated data of the locked key pair (as the CLI). */
const KEY_AAD = new TextEncoder().encode("nubes/v1/key-file");
/** HKDF-SHA-256 `info` of the key that seals the manifest's plain ids (as the CLI). */
const MANIFEST_INFO = new TextEncoder().encode("nubes/v2/manifest-key");
/** Associated data of a sealed plain id: it only opens for its blob and its path. */
const idAad = (blobSha: string, path: string) =>
  new TextEncoder().encode(`nubes/v2/plain-id\n${blobSha}\n${path}`);

const lib = () => import("pqbox");

function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

const altered = (path: string) =>
  new Error(
    `.nubes/manifest.json was altered (${path}): restore it from the repository's history.`,
  );

/** A cipher from both halves of a key pair; refuses halves that do not match. */
async function cipherOf(secretKey: Uint8Array, publicKey: Uint8Array): Promise<Cipher> {
  const pq = await lib();
  // A sealed box opens only with the secret key of the public key it was sealed to.
  try {
    pq.open(secretKey, pq.seal(publicKey, new Uint8Array(0)));
  } catch {
    throw new Error("Invalid folder key.");
  }
  const pair: KeyPair = { secretKey: toBase64(secretKey), publicKey: toBase64(publicKey) };
  const idKey = pq.hkdfSha256(secretKey, { info: MANIFEST_INFO, length: 32 });
  return {
    secret: JSON.stringify(pair),
    publicKey: pair.publicKey,
    encrypt: async (data) => pq.seal(publicKey, data),
    decrypt: async (data) => {
      try {
        return pq.open(secretKey, data);
      } catch {
        throw new Error(
          "This file cannot be decrypted with this folder's key (or it was altered).",
        );
      }
    },
    sealId: (plainSha, blobSha, path) =>
      toBase64(
        pq.encrypt(idKey, fromHex(plainSha), {
          aad: idAad(blobSha, path),
          algorithm: "xchacha20poly1305",
        }),
      ),
    openId: (id, blobSha, path) => {
      try {
        return toHex(pq.decrypt(idKey, fromBase64(id), { aad: idAad(blobSha, path) }));
      } catch {
        throw altered(path);
      }
    },
  };
}

/** From what this device kept ({@link Cipher.secret}). */
export async function cipherFor(secret: string): Promise<Cipher> {
  let pair: KeyPair;
  try {
    pair = JSON.parse(secret) as KeyPair;
    return await cipherOf(fromBase64(pair.secretKey), fromBase64(pair.publicKey));
  } catch {
    throw new Error("Invalid folder key.");
  }
}

/** A new key pair for a new encrypted folder (pqbox-max). */
export async function newCipher(): Promise<Cipher> {
  const pq = await lib();
  const { secretKey, publicKey } = pq.kemKeygen("pqbox-max");
  return cipherOf(secretKey, publicKey);
}

/**
 * The key that locks a folder's key pair (key file version 1):
 * HKDF-SHA-256(Argon2id(passphrase, salt), info = `nubes/v1/folder-key`).
 */
export async function wrapKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const pq = await lib();
  const k = pq.passwordDeriveKey(passphrase, salt, { ...KEY_V1_COSTS, length: 32 });
  return pq.hkdfSha256(k, { info: WRAP_INFO, length: 32 });
}

/** `key.json`: the key pair, locked with the passphrase. */
export async function lockKey(c: Cipher, passphrase: string): Promise<Uint8Array> {
  const pq = await lib();
  const salt = pq.passwordGenerateSalt();
  const wrap = await wrapKey(passphrase, salt);
  const locked = pq.encrypt(wrap, new TextEncoder().encode(c.secret), {
    aad: KEY_AAD,
    algorithm: "xchacha20poly1305",
  });
  const file: KeyFile = {
    format: "nubes-key",
    version: 1,
    salt: toBase64(salt),
    key: toBase64(locked),
  };
  return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
}

/** Opens `key.json` with the passphrase. */
export async function unlockKey(keyFile: Uint8Array, passphrase: string): Promise<Cipher> {
  const pq = await lib();
  let file: KeyFile;
  try {
    file = JSON.parse(new TextDecoder().decode(keyFile)) as KeyFile;
  } catch {
    throw new Error("Invalid .nubes/key.json.");
  }
  if (file?.format !== "nubes-key" || file.version !== 1)
    throw new Error(
      "Unsupported .nubes/key.json: this folder was encrypted by another version of nubes.",
    );
  let salt: Uint8Array;
  try {
    salt = fromBase64(file.salt);
  } catch {
    throw new Error("Invalid .nubes/key.json.");
  }
  const wrap = await wrapKey(passphrase, salt);
  let pair: KeyPair;
  try {
    pair = JSON.parse(
      new TextDecoder().decode(pq.decrypt(wrap, fromBase64(file.key), { aad: KEY_AAD })),
    ) as KeyPair;
  } catch {
    throw new Error("Wrong passphrase.");
  }
  return cipherOf(fromBase64(pair.secretKey), fromBase64(pair.publicKey));
}

/** What tells whose folder this is, to check a key against it. */
export interface Contents {
  manifest: Manifest;
  /** Whether the file `path` of the manifest is in the tree, as it records it. */
  stored(path: string, e: Sealed): boolean;
  blob(sha: string): Promise<Uint8Array>;
}

/** How many stored files are tried, smallest first, to prove a key (one may be damaged). */
const KEY_TRIES = 3;

/**
 * Whether `c` opens what the folder holds, true if it is empty: one of the
 * sealed ids of the manifest, or in version 1 one of the stored files.
 * Mirrors `Remote::opens` in the CLI.
 */
export async function opens(c: Cipher, folder: Contents): Promise<boolean> {
  const files = Object.entries(folder.manifest.files);
  if (folder.manifest.version !== 1)
    return (
      files.length === 0 ||
      files.some(([path, e]) => {
        try {
          return !!c.openId(e.id ?? "", e.blobSha, path);
        } catch {
          return false;
        }
      })
    );
  await loadEngine();
  const here = files.filter(([path, e]) => folder.stored(path, e)).map(([, e]) => e);
  for (const e of here.sort((a, b) => a.size - b.size).slice(0, KEY_TRIES)) {
    const plain = await c.decrypt(await folder.blob(e.blobSha)).catch(() => null);
    if (plain && gitBlobSha(plain) === e.plainSha) return true;
  }
  return here.length === 0;
}

/**
 * Fails unless `c`, taken from the key file of the folder in `full`, opens
 * what `state` shows there: the key file of another folder can be in its
 * place, with the same passphrase.
 */
export async function requireOpens(
  c: Cipher,
  { files, manifest = { version: MANIFEST_VERSION, files: {} } }: RemoteState,
  full: string,
  blob: Contents["blob"],
): Promise<void> {
  if (!(await opens(c, { manifest, stored: (p) => files.has(p), blob })))
    throw new Error(
      `The key in .nubes/key.json opens nothing in this folder of ${full}: nothing was sent. Restore .nubes/key.json, or .nubes/manifest.json, from the repository's history.`,
    );
}

/** A folder of format version 2 is no longer read. */
export function refuseAge(): never {
  throw new Error(
    "This folder was encrypted with age by an older nubes, which is no longer supported: create a new encrypted folder and copy the files there.",
  );
}

/**
 * Whether `c`, a key this device kept, is the key of this folder: another one
 * may have been made since in its place. Version 2 proves it: only that key
 * opens its ids. Version 1, or a folder without files, does not: the public
 * key written with the key file (in the folder's meta.json, `meta`) must be
 * `c`'s, and a stored file must open. Mirrors `Remote::is_key` in the CLI.
 */
export async function isKeyOf(c: Cipher, folder: Contents, meta: string | null): Promise<boolean> {
  const { version, files } = folder.manifest;
  const sealed = version !== 1 && Object.keys(files).length > 0;
  if (sealed && (await opens(c, folder))) return true;
  if (!meta) return false;
  let publicKey: unknown;
  const text = new TextDecoder().decode(await folder.blob(meta));
  try {
    publicKey = JSON.parse(text)?.publicKey;
  } catch {
    return false;
  }
  // `sealed`: the right key, for ids that were altered (`openId` says so).
  return publicKey === c.publicKey && (sealed || opens(c, folder));
}

/** `manifest.json` as read from the repository (here, not in repo.ts: a plain folder never loads it). */
export function readManifest(data: Uint8Array): Manifest {
  const m = JSON.parse(new TextDecoder().decode(data)) as Partial<Manifest>;
  if (m.version !== 1 && m.version !== 2)
    throw new Error(
      `Unsupported .nubes/manifest.json (version ${m.version}): this folder was written by another version of nubes, update nubes on this device.`,
    );
  const files = m.files ?? {};
  // Only the id of its version counts in an entry: nubes writes no other, and one
  // left there would be taken for the true one by the next commit.
  for (const [path, e] of Object.entries(files)) {
    if (m.version === 1) delete e.id;
    else delete e.plainSha;
    if (m.version === 1 ? !/^[0-9a-f]{40}$/.test(e.plainSha ?? "") : !e.id) throw altered(path);
  }
  return { version: m.version, files };
}

/**
 * What stores `changes` (nubes paths, plain ids; `known` says where their
 * content is) on `state`: the changes to the encrypted files, and the text of
 * the manifest that goes with them, in the current version. Without the key,
 * only what needs none, and the manifest keeps its version.
 */
export function sealChanges(
  changes: TreeChange[],
  state: RemoteState,
  known: ReadonlyMap<string, { blob: string; size: number }>,
  key: Cipher | null,
): { changes: TreeChange[]; manifest: string } {
  const files = { ...state.manifest?.files };
  const out = changes.map((c) => {
    const path = `${c.path}${SEALED_SUFFIX}`;
    if (c.sha === null) {
      delete files[c.path];
      return { path, sha: null };
    }
    const k = known.get(c.sha);
    if (!key && (!k || state.stored?.get(c.sha) !== k.blob)) throw new LockedError();
    if (!k) throw new Error(`${c.path} was not uploaded`);
    files[c.path] = { plainSha: c.sha, size: k.size, blobSha: k.blob };
    return { ...c, path, sha: k.blob };
  });
  const version = (!key && state.manifest?.version) || MANIFEST_VERSION;
  return { changes: out, manifest: writeManifest({ version, files }, key) };
}

/** The text of `manifest.json`; `cipher` is only needed when an id has to be sealed. */
function writeManifest({ version, files }: Manifest, cipher: Cipher | null): string {
  const sorted: Record<string, Sealed> = {};
  for (const p of Object.keys(files).sort()) {
    const { plainSha = "", id, size, blobSha } = files[p] as Sealed;
    if (version === 1) sorted[p] = { plainSha, size, blobSha };
    else {
      const sealed = id ?? cipher?.sealId(plainSha, blobSha, p);
      if (!sealed) throw new LockedError();
      sorted[p] = { id: sealed, size, blobSha };
    }
  }
  return `${JSON.stringify({ version, files: sorted }, null, 2)}\n`;
}
