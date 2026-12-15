use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::RngCore;
use sha2::{Digest, Sha256};
use thiserror::Error;

const ENVELOPE_PREFIX: &str = "v1";

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("Invalid encrypted key envelope format")]
    InvalidEnvelope,
    #[error("Base64 decode failed")]
    Base64,
    #[error("AES-256-GCM encryption/decryption failed")]
    Cipher,
}

pub fn derive_aes_key(vault_seed: &str) -> [u8; 32] {
    let material = std::env::var("OMNIROUTE_MASTER_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| vault_seed.to_string());
    let mut hasher = Sha256::new();
    hasher.update(material.as_bytes());
    hasher.finalize().into()
}

/// Encrypts a plaintext API key using AES-256-GCM into `v1:<iv>:<ciphertext>:<tag>`,
/// byte-for-byte interoperable with the Node.js preview server's SQLite vault.
pub fn encrypt_secret(plaintext: &str, key: &[u8; 32]) -> Result<String, CryptoError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::Cipher)?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);
    let mut combined = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| CryptoError::Cipher)?;
    if combined.len() < 16 {
        return Err(CryptoError::Cipher);
    }
    let tag = combined.split_off(combined.len() - 16);
    Ok(format!(
        "{}:{}:{}:{}",
        ENVELOPE_PREFIX,
        B64.encode(iv),
        B64.encode(combined),
        B64.encode(tag)
    ))
}

pub fn decrypt_secret(envelope: &str, key: &[u8; 32]) -> Result<String, CryptoError> {
    let parts: Vec<&str> = envelope.split(':').collect();
    if parts.len() != 4 || parts[0] != ENVELOPE_PREFIX {
        return Err(CryptoError::InvalidEnvelope);
    }
    let iv = B64.decode(parts[1]).map_err(|_| CryptoError::Base64)?;
    let mut ciphertext = B64.decode(parts[2]).map_err(|_| CryptoError::Base64)?;
    let tag = B64.decode(parts[3]).map_err(|_| CryptoError::Base64)?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(CryptoError::InvalidEnvelope);
    }
    ciphertext.extend_from_slice(&tag);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::Cipher)?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&iv), ciphertext.as_slice())
        .map_err(|_| CryptoError::Cipher)?;
    String::from_utf8(plaintext).map_err(|_| CryptoError::Cipher)
}

pub fn mask_api_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() <= 8 {
        let suffix: String = trimmed.chars().rev().take(2).collect::<String>().chars().rev().collect();
        return format!("••••{}", suffix);
    }
    let prefix: String = trimmed.chars().take(4).collect();
    let suffix: String = trimmed.chars().rev().take(4).collect::<String>().chars().rev().collect();
    format!("{}••••{}", prefix, suffix)
}
