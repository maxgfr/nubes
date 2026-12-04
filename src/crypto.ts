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

/** What encrypts and decrypts a folder's files. */
export interface Cipher {
  /** What this device keeps: both halves of the key pair. */
  readonly secret: string;
  /** The public key, base64 (what meta.json records). */
  readonly publicKey: string;
  encrypt(data: Uint8Array): Promise<Uint8Array>;
  decrypt(data: Uint8Array): Promise<Uint8Array>;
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
