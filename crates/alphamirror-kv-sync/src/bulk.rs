use anyhow::{Result, ensure};
use serde::Serialize;
use std::{process::Output, time::Duration};
use tokio::{process::Command, time::timeout};

pub const NAMESPACE: &str = "d17fd1e288ee414c9a1b89db3996a7a6";
const MAX_KEYS: usize = 10_000;
const MAX_BYTES: usize = 90 * 1024 * 1024;

#[derive(Serialize, Debug)]
pub struct Entry {
    pub key: String,
    pub value: String,
    pub expiration_ttl: u32,
}

pub struct Wrangler {
    pub namespace: String,
    pub timeout: Duration,
}

impl Wrangler {
    async fn run(&self, mut cmd: Command) -> Result<Vec<u8>> {
        let Output { status, stdout, .. } = timeout(
            self.timeout,
            cmd.arg(format!("--namespace-id={}", self.namespace))
                .arg("--remote")
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        ensure!(status.success(), "Wrangler failed ({status})");
        Ok(stdout)
    }

    pub async fn list(&self, prefix: &str) -> Result<Vec<u8>> {
        let mut cmd = Command::new("npx");
        cmd.args(["wrangler", "kv", "key", "list"])
            .arg(format!("--prefix={prefix}"));
        self.run(cmd).await
    }

    pub async fn bulk(&self, mode: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        let temp = tempfile::tempdir()?;
        let file = temp.path().join("bulk.json");
        tokio::fs::write(&file, bytes).await?;
        let mut cmd = Command::new("npx");
        cmd.args(["wrangler", "kv", "bulk", mode]).arg(file);
        self.run(cmd).await
    }

    pub async fn put(&self, entries: &[Entry], best_effort: bool, dry: bool) -> Result<usize> {
        let mut count = 0;
        for batch in batches(entries, MAX_KEYS, MAX_BYTES) {
            let (bytes, n) = batch?;
            if !dry && let Err(e) = self.bulk("put", &bytes).await {
                if !best_effort {
                    return Err(e);
                }
                eprintln!("alchemy-cache push failed for {n} keys: {e}");
                continue;
            }
            count += n;
        }
        Ok(count)
    }
}

// Count encoded bytes, including JSON delimiters and escaped UTF-8 strings.
// Build one batch at a time so the full dataset is never serialized twice.
pub(crate) fn batches(
    entries: &[Entry],
    limit: usize,
    bytes: usize,
) -> impl Iterator<Item = Result<(Vec<u8>, usize)>> + '_ {
    let mut remaining = entries;
    std::iter::from_fn(move || {
        if remaining.is_empty() {
            return None;
        }
        let mut buf = vec![b'['];
        let mut count = 0;
        for row in remaining.iter().take(limit.max(1)) {
            let before = buf.len();
            if count > 0 {
                buf.push(b',');
            }
            if let Err(e) = serde_json::to_writer(&mut buf, row) {
                return Some(Err(e.into()));
            }
            if count > 0 && buf.len() >= bytes {
                buf.truncate(before);
                break;
            }
            count += 1;
        }
        remaining = &remaining[count..];
        buf.push(b']');
        Some(Ok((buf, count)))
    })
}

// RawValue retains insertion order for arbitrary objects, unlike serde_json's
// default sorted map. Remove whitespace only outside quoted JSON strings.
pub fn compact(raw: &serde_json::value::RawValue) -> String {
    let mut quoted = false;
    let mut escaped = false;
    raw.get()
        .chars()
        .filter(|&ch| {
            if escaped {
                escaped = false;
            } else if quoted && ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                quoted = !quoted;
            }
            quoted || !ch.is_ascii_whitespace()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn put_limits() -> Result<()> {
        let entries: Vec<_> = (0..=MAX_KEYS)
            .map(|_| Entry {
                key: "x".into(),
                value: "é\"".into(),
                expiration_ttl: 1,
            })
            .collect();
        let counts = |limit| {
            batches(&entries[..2], MAX_KEYS, limit)
                .map(|b| b.map(|(_, n)| n))
                .collect::<Result<Vec<_>>>()
        };
        let len = serde_json::to_vec(&entries[..2])?.len();
        assert_eq!(counts(len)?, [2]);
        assert_eq!(counts(len - 1)?, [1, 1]);
        assert_eq!(
            batches(&entries, MAX_KEYS, MAX_BYTES)
                .map(|b| b.map(|(_, n)| n))
                .collect::<Result<Vec<_>>>()?,
            [MAX_KEYS, 1]
        );
        Ok(())
    }
}
