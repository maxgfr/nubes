//! End-to-end encryption of a folder (`pqbox` mode, FORMAT.md version 4),
//! with [pqbox](https://github.com/maxgfr/pqbox) and its default suite
//! `pqbox-max`.
//!
//! One KEM key pair per encrypted folder (ML-KEM-1024 + ECDH P-384); each
//! file is a pqbox sealed box to its public key. The key pair is stored in
//! the repository as `<folder>/.nubes/key.json`, locked by the passphrase
//! (Argon2id, then XChaCha20-Poly1305). The passphrase is asked once per
//! device; what the device keeps is the secret key (Keychain, or a 0600
//! file), so Argon2id runs once.

use std::io::IsTerminal;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use nubes_core::passphrase::{self, Costs};
use pqbox::{aead, kem, Suite};
use rand_core::UnwrapErr;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

/// Associated data of the locked key in `key.json`.
const KEY_AAD: &[u8] = b"nubes/v1/key.json";

/// The operating system's CSPRNG.
fn rng() -> UnwrapErr<getrandom::SysRng> {
    UnwrapErr(getrandom::SysRng)
}

/// `.nubes/key.json`: the folder's key pair, locked by the passphrase.
#[derive(Serialize, Deserialize)]
struct KeyFile {
    format: String,
    version: u32,
    kdf: Kdf,
    /// A pqbox AEAD ciphertext (XChaCha20-Poly1305) of [`KeyPair`] as JSON, base64.
    key: String,
}

#[derive(Serialize, Deserialize)]
struct Kdf {
    name: String,
    m: u32,
    t: u32,
    p: u32,
    /// Base64.
    salt: String,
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
}

impl Cipher {
    pub fn generate() -> Result<Self> {
        let key = kem::SecretKey::generate(Suite::Max, &mut rng())
            .map_err(|e| anyhow!("generating a key: {e}"))?;
        Ok(Self { key })
    }

    fn from_bytes(secret: &[u8]) -> Result<Self> {
        let key = kem::SecretKey::from_bytes(secret).map_err(|e| anyhow!("invalid key: {e}"))?;
        Ok(Self { key })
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

    /// `key.json`: the key pair, locked with the passphrase.
    pub fn lock(&self, pass: &str) -> Result<Vec<u8>> {
        let costs = Costs::default();
        let mut salt = [0u8; passphrase::SALT_LEN];
        getrandom::fill(&mut salt).map_err(|e| anyhow!("no randomness: {e}"))?;
        let wrap =
            passphrase::passphrase_key(pass.as_bytes(), &salt, costs).map_err(|e| anyhow!(e))?;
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
            format: "nubes-key".into(),
            version: 1,
            kdf: Kdf {
                name: "argon2id".into(),
                m: costs.m,
                t: costs.t,
                p: costs.p,
                salt: STANDARD.encode(salt),
            },
            key: STANDARD.encode(locked),
        };
        Ok(format!("{}\n", serde_json::to_string_pretty(&file)?).into_bytes())
    }

    /// Opens `key.json` with the passphrase.
    pub fn unlock(key_file: &[u8], pass: &str) -> Result<Self> {
        let file: KeyFile = serde_json::from_slice(key_file).context("invalid .nubes/key.json")?;
        if file.format != "nubes-key" || file.version != 1 || file.kdf.name != "argon2id" {
            bail!(
                "unsupported .nubes/key.json (format {} version {}, {})",
                file.format,
                file.version,
                file.kdf.name
            );
        }
        let salt = STANDARD
            .decode(&file.kdf.salt)
            .context("invalid salt in .nubes/key.json")?;
        let costs = Costs {
            m: file.kdf.m,
            t: file.kdf.t,
            p: file.kdf.p,
        };
        let wrap =
            passphrase::passphrase_key(pass.as_bytes(), &salt, costs).map_err(|e| anyhow!(e))?;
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

        // Each part of the file matters.
        let mut file: serde_json::Value = serde_json::from_slice(&key).unwrap();
        file["kdf"]["t"] = serde_json::json!(4);
        let changed = serde_json::to_vec(&file).unwrap();
        assert!(Cipher::unlock(&changed, "correct horse battery").is_err());
        let mut file: serde_json::Value = serde_json::from_slice(&key).unwrap();
        file["kdf"]["salt"] = serde_json::json!(STANDARD.encode([0u8; 16]));
        let changed = serde_json::to_vec(&file).unwrap();
        assert!(Cipher::unlock(&changed, "correct horse battery").is_err());
        let mut file: serde_json::Value = serde_json::from_slice(&key).unwrap();
        let mut locked = STANDARD.decode(file["key"].as_str().unwrap()).unwrap();
        let last = locked.len() - 1;
        locked[last] ^= 1;
        file["key"] = serde_json::json!(STANDARD.encode(locked));
        let changed = serde_json::to_vec(&file).unwrap();
        assert!(Cipher::unlock(&changed, "correct horse battery").is_err());
        // A hostile cost is refused before any work.
        let mut file: serde_json::Value = serde_json::from_slice(&key).unwrap();
        file["kdf"]["m"] = serde_json::json!(4 * 1024 * 1024);
        let changed = serde_json::to_vec(&file).unwrap();
        assert!(Cipher::unlock(&changed, "correct horse battery").is_err());
        assert!(Cipher::unlock(b"not json", "correct horse battery").is_err());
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
