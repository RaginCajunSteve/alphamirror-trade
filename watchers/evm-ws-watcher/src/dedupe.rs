use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub struct DedupeKey {
    pub chain: String,
    pub tx_hash: String,
    pub wallet: String,
}

impl DedupeKey {
    pub fn new(chain: &str, tx_hash: &str, wallet: &str) -> Self {
        Self {
            chain: chain.to_ascii_lowercase(),
            tx_hash: tx_hash.to_ascii_lowercase(),
            wallet: wallet.to_ascii_lowercase(),
        }
    }
}

/// Bounded TTL deduplication cache keyed by (chain, tx_hash, wallet).
#[derive(Debug)]
pub struct DedupeCache {
    ttl: Duration,
    max_entries: usize,
    entries: HashMap<DedupeKey, Instant>,
    order: VecDeque<(DedupeKey, Instant)>,
}

impl DedupeCache {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            ttl,
            max_entries: max_entries.max(1),
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    /// Returns true if the key is fresh (inserted), false if already seen within TTL.
    pub fn insert_if_new(&mut self, key: DedupeKey) -> bool {
        self.insert_if_new_at(key, Instant::now())
    }

    pub fn insert_if_new_at(&mut self, key: DedupeKey, now: Instant) -> bool {
        self.evict_expired(now);
        if let Some(&inserted_at) = self.entries.get(&key) {
            if now.saturating_duration_since(inserted_at) < self.ttl {
                return false;
            }
        }
        while self.entries.len() >= self.max_entries {
            let Some((oldest_key, oldest_ts)) = self.order.pop_front() else {
                break;
            };
            if self.entries.get(&oldest_key) == Some(&oldest_ts) {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(key.clone(), now);
        self.order.push_back((key, now));
        true
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn evict_expired(&mut self, now: Instant) {
        while let Some((front_key, front_ts)) = self.order.front() {
            if now.saturating_duration_since(*front_ts) >= self.ttl {
                let (k, ts) = self.order.pop_front().expect("checked front");
                if self.entries.get(&k) == Some(&ts) {
                    self.entries.remove(&k);
                }
            } else {
                // Also prune stale order entries superseded by a newer timestamp
                if self.entries.get(front_key) != Some(front_ts) {
                    self.order.pop_front();
                } else {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_within_ttl_and_expires_after_ttl() {
        let mut cache = DedupeCache::new(Duration::from_secs(60), 10);
        let t0 = Instant::now();
        let k = DedupeKey::new("Optimism", "0xAA", "0x11");

        assert!(cache.insert_if_new_at(k.clone(), t0));
        assert!(!cache.insert_if_new_at(
            DedupeKey::new("optimism", "0xaa", "0x11"),
            t0 + Duration::from_secs(30)
        ));
        assert!(cache.insert_if_new_at(k, t0 + Duration::from_secs(61)));
    }

    #[test]
    fn enforces_max_entries_bound() {
        let mut cache = DedupeCache::new(Duration::from_secs(600), 2);
        let t0 = Instant::now();
        assert!(cache.insert_if_new_at(DedupeKey::new("base", "0x1", "0xa"), t0));
        assert!(cache.insert_if_new_at(
            DedupeKey::new("base", "0x2", "0xa"),
            t0 + Duration::from_secs(1)
        ));
        assert!(cache.insert_if_new_at(
            DedupeKey::new("base", "0x3", "0xa"),
            t0 + Duration::from_secs(2)
        ));
        assert_eq!(cache.len(), 2);
        // Oldest key (0x1) was evicted, so re-inserting it succeeds
        assert!(cache.insert_if_new_at(
            DedupeKey::new("base", "0x1", "0xa"),
            t0 + Duration::from_secs(3)
        ));
    }
}
