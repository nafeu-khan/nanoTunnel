// Cross-check harness: seal/open/derive_key below are copied verbatim from
// src-tauri/src/backup.rs. Usage: seal <pass> <m> <t> <p> <in> <out> | open <pass> <in> <out>
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use rand::Rng as _;
const MAGIC: &[u8; 5] = b"NTBK1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const HEADER_LEN: usize = MAGIC.len() + 12 + SALT_LEN + NONCE_LEN;
const TAG_LEN: usize = 16;
/// Never ask for more than 1 GiB while opening a file, whatever its header says.
const MAX_M_COST: u32 = 1024 * 1024;
const MAX_T_COST: u32 = 64;
const MAX_P_COST: u32 = 16;
const MIN_PASSPHRASE: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Kdf {
    pub m_cost: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

/// 64 MiB, 3 passes: about half a second on a laptop, expensive to brute-force.
pub const DEFAULT_KDF: Kdf = Kdf { m_cost: 64 * 1024, t_cost: 3, p_cost: 1 };

#[derive(Debug, PartialEq, Eq)]
pub enum OpenError {
    NotBackup,
    NewerFormat,
    /// Wrong passphrase or a damaged file: AES-GCM cannot tell which.
    Decrypt,
    Damaged(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::NotBackup => f.write_str("this is not a nanoTunnel backup file"),
            OpenError::NewerFormat => f.write_str("this backup was made by a newer nanoTunnel; update the app to open it"),
            OpenError::Decrypt => f.write_str("wrong passphrase, or the file is damaged"),
            OpenError::Damaged(why) => write!(f, "the backup file is damaged ({why})"),
        }
    }
}

fn derive_key(pass: &str, salt: &[u8], kdf: Kdf) -> Result<[u8; 32], String> {
    let params = argon2::Params::new(kdf.m_cost, kdf.t_cost, kdf.p_cost, Some(32)).map_err(|e| e.to_string())?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    argon.hash_password_into(pass.as_bytes(), salt, &mut key).map_err(|e| e.to_string())?;
    Ok(key)
}

/// Encrypts `plain` into a complete `.ntbackup` file.
pub fn seal(plain: &[u8], pass: &str, kdf: Kdf) -> Result<Vec<u8>, String> {
    let mut rng = rand::rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce);
    let mut out = Vec::with_capacity(HEADER_LEN + plain.len() + TAG_LEN);
    out.extend_from_slice(MAGIC);
    for v in [kdf.m_cost, kdf.t_cost, kdf.p_cost] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    let key = derive_key(pass, &salt, kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let ct = cipher
        .encrypt(&aes_gcm::Nonce::from(nonce), Payload { msg: plain, aad: &out })
        .map_err(|_| "encryption failed".to_string())?;
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Decrypts a `.ntbackup` file.
pub fn open(data: &[u8], pass: &str) -> Result<Vec<u8>, OpenError> {
    if data.len() < MAGIC.len() || &data[..4] != b"NTBK" {
        return Err(OpenError::NotBackup);
    }
    if &data[..MAGIC.len()] != MAGIC {
        return Err(OpenError::NewerFormat);
    }
    if data.len() < HEADER_LEN + TAG_LEN {
        return Err(OpenError::Damaged("too short".into()));
    }
    let u32_at = |i: usize| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
    let kdf = Kdf { m_cost: u32_at(5), t_cost: u32_at(9), p_cost: u32_at(13) };
    if kdf.m_cost > MAX_M_COST || kdf.t_cost == 0 || kdf.t_cost > MAX_T_COST || kdf.p_cost == 0 || kdf.p_cost > MAX_P_COST {
        return Err(OpenError::Damaged("bad key-derivation settings".into()));
    }
    let salt = &data[17..17 + SALT_LEN];
    let nonce: [u8; NONCE_LEN] = data[17 + SALT_LEN..HEADER_LEN].try_into().unwrap();
    let key = derive_key(pass, salt, kdf).map_err(OpenError::Damaged)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| OpenError::Damaged(e.to_string()))?;
    cipher
        .decrypt(&aes_gcm::Nonce::from(nonce), Payload { msg: &data[HEADER_LEN..], aad: &data[..HEADER_LEN] })
        .map_err(|_| OpenError::Decrypt)
}


fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a[1].as_str() {
        "seal" => {
            let kdf = Kdf { m_cost: a[3].parse().unwrap(), t_cost: a[4].parse().unwrap(), p_cost: a[5].parse().unwrap() };
            let plain = std::fs::read(&a[6]).unwrap();
            std::fs::write(&a[7], seal(&plain, &a[2], kdf).unwrap()).unwrap();
        }
        "open" => {
            let data = std::fs::read(&a[3]).unwrap();
            match open(&data, &a[2]) {
                Ok(p) => std::fs::write(&a[4], p).unwrap(),
                Err(e) => { eprintln!("{e}"); std::process::exit(2) }
            }
        }
        _ => panic!("usage"),
    }
    let _ = DEFAULT_KDF;
}
