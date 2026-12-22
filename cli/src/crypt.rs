//! End-to-end encryption of a folder (`pqbox` mode, FORMAT.md version 4),
//! with [pqbox](https://github.com/maxgfr/pqbox) and its default suite
//! `pqbox-max`.
//!
//! One KEM key pair per encrypted folder (ML-KEM-1024 + ECDH P-384); each
//! file is a pqbox sealed box to its public key. The key pair is stored in
//! the repository as `<folder>/.nubes/key.json`, locked by the passphrase
//! (Argon2id through `pqbox::password::derive_key`, HKDF-SHA-256, then
//! XChaCha20-Poly1305). The Argon2id costs belong to the key file's version,
//! never read from the file. The passphrase is asked once per
//! device; what the device keeps is the secret key (Keychain, or a 0600
//! file), so Argon2id runs once.

use std::io::IsTerminal;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use pqbox::password::{self, Params};
use pqbox::{aead, kdf, kem, Suite};
use rand_core::UnwrapErr;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// `key.json`'s format name and the only version this build reads.
const KEY_FORMAT: &str = "nubes-key";
const KEY_VERSION: u32 = 1;
/// Argon2id costs of key file version 1 (pqbox's defaults: 64 MiB, 3 passes,
/// 1 lane). Part of the format: a new version, never a field in the file.
const KEY_V1_COSTS: Params = Params {
    m_cost: 64 * 1024,
    t_cost: 3,
    p_cost: 1,
};
/// HKDF-SHA-256 `info` of the key that locks the key pair.
const WRAP_INFO: &[u8] = b"nubes/v1/folder-key";
/// Associated data of the locked key pair.
const KEY_AAD: &[u8] = b"nubes/v1/key-file";
/// HKDF-SHA-256 `info` of the key that seals the manifest's plain ids.
const MANIFEST_INFO: &[u8] = b"nubes/v2/manifest-key";
/// Associated data of a sealed plain id: it only opens for its blob and its path.
fn id_aad(blob_sha: &str, path: &str) -> Vec<u8> {
    format!("nubes/v2/plain-id\n{blob_sha}\n{path}").into_bytes()
}

/// The operating system's CSPRNG.
fn rng() -> UnwrapErr<getrandom::SysRng> {
    UnwrapErr(getrandom::SysRng)
}

/// The key that locks a folder's key pair (key file version 1):
/// HKDF-SHA-256(Argon2id(passphrase, salt), info = `nubes/v1/folder-key`).
fn wrap_key(passphrase: &str, salt: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let k = password::derive_key(passphrase.as_bytes(), salt, KEY_V1_COSTS, 32)
        .map_err(|e| anyhow!("deriving the key: {e}"))?;
    kdf::hkdf_sha256(k.as_bytes(), b"", WRAP_INFO, 32).map_err(|e| anyhow!("deriving the key: {e}"))
}

/// `.nubes/key.json`: the folder's key pair, locked by the passphrase.
#[derive(Serialize, Deserialize)]
struct KeyFile {
    format: String,
    version: u32,
    /// Argon2id salt, base64 (16 bytes).
    salt: String,
    /// A pqbox AEAD ciphertext (XChaCha20-Poly1305) of [`KeyPair`] as JSON, base64.
    key: String,
}

/// What `key.json` locks: both halves, base64 (the web app has no way to
/// derive a public key from a secret one).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyPair {
    secret_key: String,
    public_key: String,
}

/// What encrypts and decrypts a folder's files.
pub struct Cipher {
    key: kem::SecretKey,
    /// Seals the plain ids of a version 2 manifest.
    id_key: Zeroizing<Vec<u8>>,
}

impl Cipher {
    pub fn generate() -> Result<Self> {
        let key = kem::SecretKey::generate(Suite::Max, &mut rng())
            .map_err(|e| anyhow!("generating a key: {e}"))?;
        Self::new(key)
    }

    fn new(key: kem::SecretKey) -> Result<Self> {
        let id_key = kdf::hkdf_sha256(&key.to_bytes()[..], b"", MANIFEST_INFO, 32)
            .map_err(|e| anyhow!("deriving the manifest key: {e}"))?;
        Ok(Self { key, id_key })
    }

    fn from_bytes(secret: &[u8]) -> Result<Self> {
        let key = kem::SecretKey::from_bytes(secret).map_err(|e| anyhow!("invalid key: {e}"))?;
        Self::new(key)
    }

    /// From the string a device keeps ([`Cipher::secret`]).
    pub fn parse(secret: &str) -> Result<Self> {
        let bytes = Zeroizing::new(
            URL_SAFE_NO_PAD
                .decode(secret.trim())
                .map_err(|_| anyhow!("invalid stored key"))?,
        );
        Self::from_bytes(&bytes).context("invalid stored key")
    }

    /// The secret key, as a device keeps it (base64url, no padding).
    pub fn secret(&self) -> String {
        URL_SAFE_NO_PAD.encode(&self.key.to_bytes()[..])
    }

    /// The public key, base64 (what meta.json records).
    pub fn public_key(&self) -> String {
        STANDARD.encode(self.key.public_key().to_bytes())
    }

    pub fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>> {
        pqbox::seal(self.key.public_key(), plain, &mut rng())
            .map_err(|e| anyhow!("encrypting: {e}"))
    }

    pub fn decrypt(&self, data: &[u8]) -> Result<Vec<u8>> {
        pqbox::open(&self.key, data)
            .map(|p| p.to_vec())
            .map_err(|_| anyhow!("decrypting: this file was not encrypted with this folder's key, or it was altered"))
    }

    /// `plain_sha` as the manifest stores it for the blob `blob_sha` named `path` (manifest version 2).
    pub fn seal_id(&self, plain_sha: &str, blob_sha: &str, path: &str) -> Result<String> {
        let sealed = aead::encrypt(
            aead::Algorithm::XChaCha20Poly1305,
            &self.id_key,
            &from_hex(plain_sha).context("invalid content id")?,
            &id_aad(blob_sha, path),
            &mut rng(),
        )
        .map_err(|e| anyhow!("encrypting a content id: {e}"))?;
        Ok(STANDARD.encode(sealed))
    }

    /// The plain id `seal_id` sealed; fails if it is for another blob or path, or altered.
    pub fn open_id(&self, id: &str, blob_sha: &str, path: &str) -> Result<String> {
        STANDARD
            .decode(id)
            .ok()
            .and_then(|b| aead::decrypt(&self.id_key, &b, &id_aad(blob_sha, path)).ok())
            .map(|b| b.iter().map(|x| format!("{x:02x}")).collect())
            .with_context(|| altered(path))
    }

    /// `key.json`: the key pair, locked with the passphrase.
    pub fn lock(&self, pass: &str) -> Result<Vec<u8>> {
        let salt = password::generate_salt(&mut rng());
        let wrap = wrap_key(pass, &salt)?;
        let pair = Zeroizing::new(serde_json::to_vec(&KeyPair {
            secret_key: STANDARD.encode(&self.key.to_bytes()[..]),
            public_key: self.public_key(),
        })?);
        let locked = aead::encrypt(
            aead::Algorithm::XChaCha20Poly1305,
            &wrap,
            &pair,
            KEY_AAD,
            &mut rng(),
        )
        .map_err(|e| anyhow!("encrypting the key: {e}"))?;
        let file = KeyFile {
            format: KEY_FORMAT.into(),
            version: KEY_VERSION,
            salt: STANDARD.encode(salt),
            key: STANDARD.encode(locked),
        };
        Ok(format!("{}\n", serde_json::to_string_pretty(&file)?).into_bytes())
    }

    /// Opens `key.json` with the passphrase.
    pub fn unlock(key_file: &[u8], pass: &str) -> Result<Self> {
        let file: KeyFile = serde_json::from_slice(key_file).context("invalid .nubes/key.json")?;
        if file.format != KEY_FORMAT || file.version != KEY_VERSION {
            bail!(
                "unsupported .nubes/key.json ({} version {}): this nubes reads {KEY_FORMAT} version {KEY_VERSION}",
                file.format,
                file.version
            );
        }
        let salt = STANDARD
            .decode(&file.salt)
            .context("invalid salt in .nubes/key.json")?;
        let wrap = wrap_key(pass, &salt)?;
        let locked = STANDARD
            .decode(&file.key)
            .context("invalid .nubes/key.json")?;
        let pair =
            aead::decrypt(&wrap, &locked, KEY_AAD).map_err(|_| anyhow!("wrong passphrase"))?;
        let pair: KeyPair =
            serde_json::from_slice(&pair).context("invalid key in .nubes/key.json")?;
        let secret = Zeroizing::new(
            STANDARD
                .decode(&pair.secret_key)
                .context("invalid key in .nubes/key.json")?,
        );
        let c = Self::from_bytes(&secret)?;
        if c.public_key() != pair.public_key {
            bail!("invalid key in .nubes/key.json: its two halves do not match");
        }
        Ok(c)
    }
}

/// The manifest's entry for `path` is not one nubes wrote.
pub fn altered(path: &str) -> String {
    format!(".nubes/manifest.json was altered ({path}): restore it from the repository's history")
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// The passphrase from `NUBES_PASSPHRASE`, or asked on the terminal (twice when `confirm`).
pub fn passphrase(prompt: &str, confirm: bool) -> Result<String> {
    if let Ok(p) = std::env::var("NUBES_PASSPHRASE") {
        if !p.is_empty() {
            return Ok(p);
        }
    }
    if !std::io::stdin().is_terminal() {
        bail!(
            "this folder is encrypted: run `nubes unlock` in a terminal, or set NUBES_PASSPHRASE"
        );
    }
    let p = rpassword::prompt_password(prompt)?;
    if p.is_empty() {
        bail!("no passphrase given");
    }
    if confirm {
        if p.chars().count() < 10 {
            bail!("use at least 10 characters (several random words are best)");
        }
        if rpassword::prompt_password("Again: ")? != p {
            bail!("the two passphrases differ");
        }
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WRAP_KAT: &str = "3c4a017a245e59722053c68e57a8bc01cefbd4590165aec1d7a08caedf8f5b6a";

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn round_trip() {
        let c = Cipher::generate().unwrap();
        let data = b"hello, encrypted world";
        let enc = c.encrypt(data).unwrap();
        assert!(!enc.windows(data.len()).any(|w| w == data));
        // Each encryption is different (fresh encapsulation and nonce), both decrypt.
        assert_ne!(enc, c.encrypt(data).unwrap());
        assert_eq!(c.decrypt(&enc).unwrap(), data);
        assert_eq!(c.decrypt(&c.encrypt(b"").unwrap()).unwrap(), b"");
        // The stored form gives the same key back.
        let back = Cipher::parse(&c.secret()).unwrap();
        assert_eq!(back.public_key(), c.public_key());
        assert_eq!(back.decrypt(&enc).unwrap(), data);
        assert!(Cipher::parse("not a key").is_err());
    }

    #[test]
    fn wrong_key_and_tampering_are_refused() {
        let c = Cipher::generate().unwrap();
        let enc = c.encrypt(b"secret").unwrap();
        assert!(Cipher::generate().unwrap().decrypt(&enc).is_err());
        for i in [0, 5, enc.len() / 2, enc.len() - 1] {
            let mut bad = enc.clone();
            bad[i] ^= 1;
            assert!(c.decrypt(&bad).is_err(), "byte {i} flipped");
        }
        assert!(c.decrypt(&enc[..enc.len() - 1]).is_err());
        assert!(c.decrypt(b"").is_err());
    }

    #[test]
    fn key_file() {
        let c = Cipher::generate().unwrap();
        let enc = c.encrypt(b"data").unwrap();
        let key = c.lock("correct horse battery").unwrap();
        let text = String::from_utf8(key.clone()).unwrap();
        assert!(!text.contains(&c.secret()));
        let back = Cipher::unlock(&key, "correct horse battery").unwrap();
        assert_eq!(back.secret(), c.secret());
        assert_eq!(back.decrypt(&enc).unwrap(), b"data");
        let err = Cipher::unlock(&key, "wrong").err().unwrap();
        assert_eq!(err.to_string(), "wrong passphrase");

        // Each part of the file matters; another version is refused.
        let edit = |f: &dyn Fn(&mut serde_json::Value)| {
            let mut v: serde_json::Value = serde_json::from_slice(&key).unwrap();
            f(&mut v);
            serde_json::to_vec(&v).unwrap()
        };
        let pass = "correct horse battery";
        let salt = edit(&|v| v["salt"] = serde_json::json!(STANDARD.encode([0u8; 16])));
        assert_eq!(
            Cipher::unlock(&salt, pass).err().unwrap().to_string(),
            "wrong passphrase"
        );
        let short = edit(&|v| v["salt"] = serde_json::json!(STANDARD.encode([0u8; 8])));
        assert!(Cipher::unlock(&short, pass).is_err());
        let tampered = edit(&|v| {
            let mut locked = STANDARD.decode(v["key"].as_str().unwrap()).unwrap();
            let last = locked.len() - 1;
            locked[last] ^= 1;
            v["key"] = serde_json::json!(STANDARD.encode(locked));
        });
        assert_eq!(
            Cipher::unlock(&tampered, pass).err().unwrap().to_string(),
            "wrong passphrase"
        );
        let v2 = edit(&|v| v["version"] = serde_json::json!(2));
        assert!(Cipher::unlock(&v2, pass)
            .err()
            .unwrap()
            .to_string()
            .contains("unsupported"));
        assert!(Cipher::unlock(b"not json", pass).is_err());
    }

    #[test]
    fn wrap_key_known_answer() {
        // Frozen: a change here locks every encrypted folder out. Checked
        // independently with Node's crypto.argon2Sync and hkdfSync, and by
        // the web app (src/github/encrypted.test.ts).
        let k = wrap_key("correct horse battery staple", &[7u8; 16]).unwrap();
        assert_eq!(hex(&k), WRAP_KAT);
    }

    #[test]
    fn reads_the_frozen_v1_folder() {
        // test/fixtures/encrypted-v1: written once by this version; every
        // later nubes must still open it (CLI here, web app in its tests).
        let c = Cipher::unlock(
            include_bytes!("../../test/fixtures/encrypted-v1/key.json"),
            "correct horse battery staple",
        )
        .unwrap();
        let plain = c
            .decrypt(include_bytes!(
                "../../test/fixtures/encrypted-v1/hello.txt.pqbox"
            ))
            .unwrap();
        assert_eq!(plain, b"hello from nubes key file version 1\n");
    }

    #[test]
    fn plain_ids_are_sealed_for_their_blob_and_path() {
        let c = Cipher::generate().unwrap();
        let (plain, blob) = ("ce013625030ba8dba906f756967f9e9ca394464a", "b".repeat(40));
        let id = c.seal_id(plain, &blob, "a.txt").unwrap();
        assert!(!id.contains(plain));
        assert_ne!(id, c.seal_id(plain, &blob, "a.txt").unwrap());
        assert_eq!(c.open_id(&id, &blob, "a.txt").unwrap(), plain);
        assert!(c.open_id(&id, &blob, "b.txt").is_err());
        assert!(c.open_id(&id, &"c".repeat(40), "a.txt").is_err());
        assert!(Cipher::generate()
            .unwrap()
            .open_id(&id, &blob, "a.txt")
            .is_err());
        assert!(c.open_id("", &blob, "a.txt").is_err());
        assert!(c.seal_id("not hex", &blob, "a.txt").is_err());
    }

    #[test]
    fn reads_the_frozen_v2_manifest() {
        // test/fixtures/manifest-v2, sealed with the key of encrypted-v1 by the web app.
        let c = Cipher::unlock(
            include_bytes!("../../test/fixtures/encrypted-v1/key.json"),
            "correct horse battery staple",
        )
        .unwrap();
        let m: serde_json::Value = serde_json::from_slice(include_bytes!(
            "../../test/fixtures/manifest-v2/manifest.json"
        ))
        .unwrap();
        let open = |path: &str| {
            let e = &m["files"][path];
            c.open_id(
                e["id"].as_str().unwrap(),
                e["blobSha"].as_str().unwrap(),
                path,
            )
            .unwrap()
        };
        assert_eq!(
            open("a file.txt"),
            "ce013625030ba8dba906f756967f9e9ca394464a"
        );
        assert_eq!(open("notes/été.md"), format!("{}ff", "0".repeat(38)));
    }

    #[test]
    fn sealed_overhead_is_pqbox_max() {
        assert_eq!(
            pqbox::seal::overhead(Suite::Max) as u64,
            nubes_core::SEALED_OVERHEAD
        );
    }

    #[test]
    fn sealed_size_is_the_bound() {
        let c = Cipher::generate().unwrap();
        for n in [0usize, 1, 65535, 65536, 65537, 3 * 65536 + 5] {
            let sealed = c.encrypt(&vec![7u8; n]).unwrap();
            assert_eq!(sealed.len() as u64, nubes_core::sealed_size_max(n as u64));
        }
    }
}
