//! The key that locks an encrypted folder's key with its passphrase
//! (FORMAT.md, encrypted folders): Argon2id, then HKDF-SHA-256, both from
//! [pqbox](https://github.com/maxgfr/pqbox).
//!
//! It lives here so that the CLI (natively) and the web app (through
//! WebAssembly) derive it with the very same code.
//!
//! pqbox exposes Argon2id as a password hash ([`pqbox::password`]): a PHC
//! string with a salt it draws from the RNG it is given. Given a stored salt
//! instead, the same call is Argon2id as a key derivation function, so the
//! salt is handed to it as its "RNG", and the PHC string it returns must
//! carry exactly that salt and those costs (checked, so that a change in how
//! pqbox draws its salt fails loudly instead of deriving another key).

use std::convert::Infallible;

use base64ct::{Base64Unpadded, Encoding};
use pqbox::password::{self, Params};
use rand_core::{TryCryptoRng, TryRng};
use zeroize::Zeroizing;

/// Salt length, in bytes (pqbox's [`password::SALT_LEN`]).
pub const SALT_LEN: usize = password::SALT_LEN;
/// Argon2id memory cost, in KiB: 64 MiB (pqbox's default).
pub const M_COST: u32 = password::DEFAULT_M_COST;
/// Argon2id passes (pqbox's default).
pub const T_COST: u32 = password::DEFAULT_T_COST;
/// Argon2id lanes (pqbox's default).
pub const P_COST: u32 = password::DEFAULT_P_COST;
/// Length of the derived key (an XChaCha20-Poly1305 key).
pub const KEY_LEN: usize = 32;
/// HKDF-SHA-256 `info` of the derived key: what it is for.
pub const INFO: &[u8] = b"nubes/v1/folder-key";

/// Argon2id costs, as written in the key file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Costs {
    /// Memory, in KiB.
    pub m: u32,
    /// Passes.
    pub t: u32,
    /// Lanes.
    pub p: u32,
}

impl Default for Costs {
    fn default() -> Self {
        Self {
            m: M_COST,
            t: T_COST,
            p: P_COST,
        }
    }
}

/// Hands pqbox the stored salt where it expects random bytes. Asked for
/// anything else than exactly the salt, it remembers it (`clean` = false).
struct Salt<'a> {
    salt: &'a [u8],
    used: usize,
    clean: bool,
}

impl TryRng for Salt<'_> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        self.clean = false;
        Ok(0)
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        self.clean = false;
        Ok(0)
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        match self.salt.get(self.used..self.used + dst.len()) {
            Some(src) => {
                dst.copy_from_slice(src);
                self.used += dst.len();
            }
            None => {
                dst.fill(0);
                self.clean = false;
            }
        }
        Ok(())
    }
}

impl TryCryptoRng for Salt<'_> {}

/// Argon2id(`passphrase`, `salt`) with `costs`, 32 bytes, through pqbox.
fn argon2id(passphrase: &[u8], salt: &[u8], costs: Costs) -> Result<Zeroizing<Vec<u8>>, String> {
    if salt.len() != SALT_LEN {
        return Err(format!("the salt must be {SALT_LEN} bytes"));
    }
    let mut rng = Salt {
        salt,
        used: 0,
        clean: true,
    };
    let params = Params {
        m_cost: costs.m,
        t_cost: costs.t,
        p_cost: costs.p,
    };
    let phc = Zeroizing::new(
        password::hash_password(passphrase, params, &mut rng).map_err(|e| e.to_string())?,
    );
    // $argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>
    let parts: Vec<&str> = phc.split('$').collect();
    let expected = format!("m={},t={},p={}", costs.m, costs.t, costs.p);
    let salt_b64 = Base64Unpadded::encode_string(salt);
    let ok = rng.clean
        && rng.used == SALT_LEN
        && parts.len() == 6
        && parts[1] == "argon2id"
        && parts[3] == expected
        && parts[4] == salt_b64;
    if !ok {
        return Err("pqbox did not hash with the given salt and costs".into());
    }
    let hash = Zeroizing::new(
        Base64Unpadded::decode_vec(parts[5]).map_err(|_| "invalid Argon2id output".to_string())?,
    );
    if hash.len() != KEY_LEN {
        return Err("invalid Argon2id output".into());
    }
    Ok(hash)
}

/// The key that locks a folder's key: HKDF-SHA-256 of Argon2id(`passphrase`,
/// `salt`), with [`INFO`]. Costs above pqbox's limits (256 MiB, 10 passes,
/// 8 lanes) are refused before any memory is allocated, so a hostile key
/// file cannot make a device spend gigabytes.
pub fn passphrase_key(
    passphrase: &[u8],
    salt: &[u8],
    costs: Costs,
) -> Result<Zeroizing<Vec<u8>>, String> {
    let ikm = argon2id(passphrase, salt, costs)?;
    pqbox::kdf::hkdf_sha256(&ikm, &[], INFO, KEY_LEN).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FAST: Costs = Costs { m: 256, t: 1, p: 1 };

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn is_argon2id_with_the_given_salt() {
        // The same as the argon2 crate (the one inside pqbox), called directly.
        for (pass, salt, costs) in [
            (&b"correct horse battery staple"[..], [7u8; 16], FAST),
            (&b""[..], [0u8; 16], Costs { m: 64, t: 2, p: 2 }),
            ("pässwörd".as_bytes(), *b"0123456789abcdef", FAST),
        ] {
            let ours = argon2id(pass, &salt, costs).unwrap();
            let mut want = [0u8; 32];
            argon2::Argon2::new(
                argon2::Algorithm::Argon2id,
                argon2::Version::V0x13,
                argon2::Params::new(costs.m, costs.t, costs.p, Some(32)).unwrap(),
            )
            .hash_password_into(pass, &salt, &mut want)
            .unwrap();
            assert_eq!(&ours[..], &want[..]);
        }
    }

    #[test]
    fn known_answer() {
        // Frozen: a change here locks every encrypted folder out.
        let k = passphrase_key(b"correct horse battery staple", &[7u8; 16], FAST).unwrap();
        assert_eq!(
            hex(&k),
            "fa17d52591cf5b1db654d5ef7b5192490263980fd62ec43fd845640d15ce1e5e"
        );
    }

    #[test]
    fn depends_on_everything() {
        let base = passphrase_key(b"pass", &[1u8; 16], FAST).unwrap();
        assert_ne!(base, passphrase_key(b"pasS", &[1u8; 16], FAST).unwrap());
        assert_ne!(base, passphrase_key(b"pass", &[2u8; 16], FAST).unwrap());
        assert_ne!(
            base,
            passphrase_key(b"pass", &[1u8; 16], Costs { t: 2, ..FAST }).unwrap()
        );
        assert_eq!(base, passphrase_key(b"pass", &[1u8; 16], FAST).unwrap());
    }

    #[test]
    fn refuses_bad_input() {
        assert!(passphrase_key(b"p", &[0u8; 15], FAST).is_err());
        assert!(passphrase_key(b"p", &[0u8; 17], FAST).is_err());
        // Above pqbox's limits: refused before any work.
        assert!(passphrase_key(b"p", &[0u8; 16], Costs { m: 1 << 20, ..FAST }).is_err());
        assert!(passphrase_key(b"p", &[0u8; 16], Costs { t: 11, ..FAST }).is_err());
        assert!(passphrase_key(b"p", &[0u8; 16], Costs { p: 9, ..FAST }).is_err());
    }
}
