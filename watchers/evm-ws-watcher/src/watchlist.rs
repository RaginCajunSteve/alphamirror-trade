use crate::signing::{
    sign_payload, unix_timestamp_secs, WATCHER_SIGNATURE_HEADER, WATCHER_TIMESTAMP_HEADER,
};
use crate::topics::normalize_hex_address;
use anyhow::{Context, Result};
use reqwest::Client;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::{Arc, RwLock};

#[derive(Debug, Deserialize)]
pub struct WatchlistPayload {
    #[serde(default)]
    pub chains: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Default)]
pub struct WatchlistStore {
    inner: Arc<RwLock<HashMap<String, HashSet<String>>>>,
}

impl WatchlistStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replace_from_payload(&self, payload: WatchlistPayload) -> usize {
        let mut next: HashMap<String, HashSet<String>> = HashMap::new();
        let mut unique = HashSet::new();
        for (chain, addrs) in payload.chains {
            let chain_key = chain.trim().to_ascii_lowercase();
            if chain_key.is_empty() {
                continue;
            }
            let entry = next.entry(chain_key).or_default();
            for raw in addrs {
                if let Some(norm) = normalize_hex_address(&raw) {
                    unique.insert(norm.clone());
                    entry.insert(norm);
                }
            }
        }
        if let Ok(mut guard) = self.inner.write() {
            *guard = next;
        }
        unique.len()
    }

    pub fn snapshot_for_chain(&self, chain: &str) -> HashSet<String> {
        let key = chain.to_ascii_lowercase();
        self.inner
            .read()
            .ok()
            .and_then(|g| g.get(&key).cloned())
            .unwrap_or_default()
    }

    pub fn chain_counts(&self) -> HashMap<String, usize> {
        self.inner
            .read()
            .map(|g| g.iter().map(|(k, v)| (k.clone(), v.len())).collect())
            .unwrap_or_default()
    }
}

pub async fn fetch_remote_watchlist(
    client: &Client,
    url: &str,
    secret: &str,
) -> Result<WatchlistPayload> {
    let ts = unix_timestamp_secs();
    let sig = sign_payload(secret, ts, "");
    let resp = client
        .get(url)
        .header(WATCHER_TIMESTAMP_HEADER, ts.to_string())
        .header(WATCHER_SIGNATURE_HEADER, sig)
        .send()
        .await
        .with_context(|| format!("failed to fetch watchlist from {url}"))?
        .error_for_status()
        .with_context(|| format!("watchlist endpoint returned error status: {url}"))?;
    resp.json::<WatchlistPayload>()
        .await
        .context("failed to parse remote watchlist JSON")
}

pub fn load_local_watchlist(path: &str) -> Result<WatchlistPayload> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read local watchlist file {path}"))?;
    serde_json::from_str::<WatchlistPayload>(&raw)
        .with_context(|| format!("failed to parse local watchlist JSON {path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_groups_watchlist_addresses() {
        let raw = r#"{
            "ok": true,
            "chains": {
                "Optimism": [
                    "0x1111111111111111111111111111111111111111",
                    "0x1111111111111111111111111111111111111111",
                    "not-an-address"
                ],
                "base": ["0x2222222222222222222222222222222222222222"]
            }
        }"#;
        let parsed: WatchlistPayload = serde_json::from_str(raw).expect("parse");
        let store = WatchlistStore::new();
        let total = store.replace_from_payload(parsed);
        assert_eq!(total, 2);
        assert_eq!(store.snapshot_for_chain("optimism").len(), 1);
        assert_eq!(store.snapshot_for_chain("base").len(), 1);
        assert!(store.snapshot_for_chain("arbitrum").is_empty());
    }
}
