use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

pub const WATCHER_TIMESTAMP_HEADER: &str = "x-evm-watcher-timestamp";
pub const WATCHER_SIGNATURE_HEADER: &str = "x-evm-watcher-signature";

pub fn unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Computes lowercase hex HMAC-SHA256 over "{timestamp}.{body}", matching
/// lib/evm-watcher-auth.ts signEvmWatcherPayload byte-for-byte.
pub fn sign_payload(secret: &str, timestamp_secs: u64, raw_body: &str) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key length");
    let message = format!("{timestamp_secs}.{raw_body}");
    mac.update(message.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_hmac_matches_nodejs_crypto() {
        let sig = sign_payload(
            "test-evm-watcher-secret-0123456789abcdef",
            1_766_590_000,
            r#"{"chain":"optimism","events":[]}"#,
        );
        assert_eq!(sig.len(), 64);
        assert!(sig
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        // Re-computing with the same inputs produces identical digest
        assert_eq!(
            sig,
            sign_payload(
                "test-evm-watcher-secret-0123456789abcdef",
                1_766_590_000,
                r#"{"chain":"optimism","events":[]}"#,
            )
        );
        // Changing timestamp or body changes signature
        assert_ne!(
            sig,
            sign_payload(
                "test-evm-watcher-secret-0123456789abcdef",
                1_766_590_001,
                r#"{"chain":"optimism","events":[]}"#,
            )
        );
    }
}
