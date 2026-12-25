//! Address recognition mirrors lib/address-format.mjs. TRON checksum validation
//! is separately available for callers that require more than format detection.
use sha2::{Digest, Sha256};
use thiserror::Error;

const BASE58: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const RIPPLE: &[u8; 58] = b"rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AddressError {
    #[error("invalid address encoding or length")]
    Encoding,
    #[error("invalid address version")]
    Version,
    #[error("invalid address checksum")]
    Checksum,
}

// ECMAScript trim includes the BOM and excludes NEXT LINE.
fn trim(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn base58(s: &str) -> bool {
    s.bytes().all(|b| BASE58.contains(&b))
}

fn xrpl_format(s: &str) -> bool {
    (25..=35).contains(&s.len()) && s.starts_with('r') && base58(s)
}

pub fn is_evm_address(address: &str) -> bool {
    let s = trim(address);
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_tron_address(address: &str) -> bool {
    let s = trim(address);
    s.len() == 34 && s.starts_with('T') && base58(s)
}

pub fn is_solana_address(address: &str) -> bool {
    let s = trim(address);
    (32..=44).contains(&s.len()) && !xrpl_format(s) && !is_tron_address(s) && base58(s)
}

/// Format-only check used by the trimmed alphaWallet fields in validation.ts.
pub fn is_alpha_wallet(address: &str) -> bool {
    let s = trim(address);
    is_evm_address(s)
        || xrpl_format(s)
        || ((32..=44).contains(&s.len()) && base58(s))
        || (s.len() == 56
            && s.starts_with('G')
            && s.bytes().all(|b| matches!(b, b'A'..=b'Z' | b'2'..=b'7')))
}

fn check_base58(s: &str, alphabet: &[u8; 58], version: u8) -> Result<(), AddressError> {
    // A fixed-size big-endian accumulator bounds both memory use and work.
    let mut decoded = [0u8; 25];
    for b in s.bytes() {
        let mut carry = alphabet
            .iter()
            .position(|&x| x == b)
            .ok_or(AddressError::Encoding)?;
        for byte in decoded.iter_mut().rev() {
            carry += usize::from(*byte) * 58;
            *byte = carry.to_le_bytes()[0];
            carry >>= 8;
        }
        if carry != 0 {
            return Err(AddressError::Encoding);
        }
    }
    let leading = s.bytes().take_while(|&b| b == alphabet[0]).count();
    if leading != decoded.iter().take_while(|&&b| b == 0).count() {
        return Err(AddressError::Encoding);
    }
    if decoded[0] != version {
        return Err(AddressError::Version);
    }
    let digest = Sha256::digest(Sha256::digest(&decoded[..21]));
    if digest[..4] != decoded[21..] {
        return Err(AddressError::Checksum);
    }
    Ok(())
}

pub fn is_valid_xrpl_classic_address(s: &str) -> bool {
    xrpl_format(s) && check_base58(s, RIPPLE, 0).is_ok()
}

pub fn is_xrpl_address(address: &str) -> bool {
    is_valid_xrpl_classic_address(trim(address))
}

pub fn is_valid_tron_address(address: &str) -> bool {
    is_tron_address(address) && check_base58(trim(address), BASE58, 0x41).is_ok()
}

pub fn crc16_xmodem(bytes: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &byte in bytes {
        crc ^= u16::from(byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 == 0 {
                crc << 1
            } else {
                (crc << 1) ^ 0x1021
            };
        }
    }
    crc
}

#[derive(Debug, PartialEq, Eq)]
pub enum StrKey {
    Account([u8; 32]),
    Contract([u8; 32]),
    Muxed([u8; 40]),
}

pub fn decode_stellar_str_key(address: &str) -> Result<StrKey, AddressError> {
    let s = trim(address);
    if !matches!(s.len(), 56 | 69) {
        return Err(AddressError::Encoding);
    }
    let mut raw = [0u8; 43];
    let (mut bits, mut acc, mut len) = (0, 0u16, 0);
    for b in s.bytes() {
        let digit = match b {
            b'A'..=b'Z' => b - b'A',
            b'2'..=b'7' => b - b'2' + 26,
            _ => return Err(AddressError::Encoding),
        };
        acc = (acc << 5) | u16::from(digit);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            raw[len] = (acc >> bits).to_le_bytes()[0];
            len += 1;
        }
    }
    if acc & ((1 << bits) - 1) != 0 {
        return Err(AddressError::Encoding);
    }
    let (payload, checksum) = raw[..len].split_at(len - 2);
    if crc16_xmodem(payload).to_le_bytes() != checksum {
        return Err(AddressError::Checksum);
    }
    let body = &payload[1..];
    match payload[0] {
        48 => body.try_into().map(StrKey::Account),
        16 => body.try_into().map(StrKey::Contract),
        96 => body.try_into().map(StrKey::Muxed),
        _ => return Err(AddressError::Version),
    }
    .map_err(|_| AddressError::Encoding)
}

pub fn is_stellar_address(address: &str) -> bool {
    is_stellar_account_id(address)
}

pub fn is_stellar_account_id(address: &str) -> bool {
    matches!(decode_stellar_str_key(address), Ok(StrKey::Account(_)))
}

pub fn is_stellar_contract_id(address: &str) -> bool {
    matches!(decode_stellar_str_key(address), Ok(StrKey::Contract(_)))
}

pub fn is_stellar_muxed_address(address: &str) -> bool {
    matches!(decode_stellar_str_key(address), Ok(StrKey::Muxed(_)))
}

pub fn detect_address_chain(address: &str) -> Option<&'static str> {
    let s = trim(address);
    if is_evm_address(s) {
        Some("evm")
    } else if is_xrpl_address(s) {
        Some("xrpl")
    } else if is_tron_address(s) {
        Some("tron")
    } else if is_stellar_address(s) {
        Some("stellar")
    } else if is_solana_address(s) {
        Some("solana")
    } else {
        None
    }
}
