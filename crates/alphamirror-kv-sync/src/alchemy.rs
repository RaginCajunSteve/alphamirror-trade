use crate::bulk::{Entry, NAMESPACE, Wrangler};
use anyhow::{Result, ensure};
use chrono::Utc;
use serde_json::{Value, value::RawValue};
use std::{collections::BTreeMap, env, path::Path, time::Duration};
use tokio::fs;

const CURSOR: &str = "alchemy-xfer-cursor:v1:";
const BLOCK: &str = "block-ts:v1:";
const MARKER: &str = ".alchemy-cache-pull-marker";
const GET_LIMIT: usize = 100;

#[derive(clap::Subcommand)]
pub enum Mode {
    Pull,
    Push,
}

fn safe(name: &str) -> bool {
    name.bytes()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b':' | b'.' | b'_' | b'-'))
}

async fn collect(dir: &Path) -> Result<Vec<Entry>> {
    if !fs::try_exists(dir).await? {
        return Ok(vec![]);
    }
    let marker = dir.join(MARKER);
    let since = if fs::try_exists(&marker).await? {
        Some(fs::metadata(marker).await?.modified()?)
    } else {
        None
    };
    let mut files = fs::read_dir(dir).await?;
    let mut entries = Vec::new();
    while let Some(file) = files.next_entry().await? {
        let Ok(key) = file.file_name().into_string() else {
            continue;
        };
        if !(key.starts_with(CURSOR) || key.starts_with(BLOCK))
            || !safe(&key)
            || !file.file_type().await?.is_file()
        {
            continue;
        }
        if let Some(since) = since
            && file.metadata().await?.modified()? < since
        {
            continue;
        }
        let value = fs::read_to_string(file.path()).await?;
        if !value.is_empty() {
            let days = if key.starts_with(BLOCK) { 180 } else { 30 };
            entries.push(Entry {
                key,
                value,
                expiration_ttl: days * 86400,
            });
        }
    }
    entries.sort_unstable_by(|a, b| a.key.cmp(&b.key));
    Ok(entries)
}

fn parse_values(out: &[u8]) -> Result<BTreeMap<String, String>> {
    let mut result = BTreeMap::new();
    if let Some(pos) = out.iter().position(|b| *b == b'{') {
        let rows: BTreeMap<String, &RawValue> = serde_json::from_slice(&out[pos..])?;
        for (key, row) in rows {
            #[derive(serde::Deserialize)]
            struct Wrapped<'a> {
                #[serde(borrow)]
                value: Option<&'a RawValue>,
            }
            let value = if row.get().starts_with('"') {
                serde_json::from_str(row.get())?
            } else if row.get().starts_with('{') {
                let Some(inner) = serde_json::from_str::<Wrapped>(row.get())?.value else {
                    continue;
                };
                if inner.get().starts_with('"') {
                    serde_json::from_str(inner.get())?
                } else {
                    crate::bulk::compact(inner)
                }
            } else {
                continue;
            };
            result.insert(key, value);
        }
    }
    Ok(result)
}

fn parse_list(out: &[u8], prefix: &str, max: usize) -> Result<Vec<String>> {
    let Some(pos) = out.iter().position(|b| *b == b'[') else {
        return Ok(vec![]);
    };
    let rows: Vec<Value> = serde_json::from_slice(&out[pos..])?;
    Ok(rows
        .iter()
        .filter_map(|r| r["name"].as_str())
        .filter(|k| k.starts_with(prefix) && safe(k))
        .take(max)
        .map(str::to_owned)
        .collect())
}

async fn fetch_batch(wrangler: &Wrangler, keys: &[String], dir: &Path) -> Result<usize> {
    let out = wrangler.bulk("get", &serde_json::to_vec(keys)?).await?;
    ensure!(!out.is_empty(), "empty bulk get response");
    let values = parse_values(&out)?;
    let mut n = 0;
    for key in keys {
        if let Some(value) = values.get(key).filter(|v| !v.is_empty()) {
            let dest = dir.join(key);
            if fs::symlink_metadata(&dest)
                .await
                .is_ok_and(|m| !m.is_file())
            {
                continue;
            }
            fs::write(dest, value).await?;
            n += 1;
        }
    }
    Ok(n)
}

pub async fn sync(mode: Mode, dry: bool) -> Result<()> {
    let dir = env::var_os("DESK_KV_DIR")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("set DESK_KV_DIR"))?;
    let dir = Path::new(&dir);
    let wrangler = Wrangler {
        namespace: env::var("ALCHEMY_CACHE_KV_NAMESPACE").unwrap_or_else(|_| NAMESPACE.into()),
        timeout: Duration::from_millis(
            env::var("ALCHEMY_CACHE_WRANGLER_TIMEOUT_MS")
                .as_deref()
                .unwrap_or("180000")
                .parse()?,
        ),
    };
    match mode {
        Mode::Push => {
            let entries = collect(dir).await?;
            let n = wrangler.put(&entries, true, dry).await?;
            let action = if dry { "dry-run: would push" } else { "pushed" };
            println!("alchemy-cache {action} {n} keys");
        }
        Mode::Pull => {
            if dry {
                println!("alchemy-cache dry-run: skipping pull");
                return Ok(());
            }
            fs::create_dir_all(dir).await?;
            let max = env::var("ALCHEMY_CACHE_SYNC_MAX_KEYS")
                .as_deref()
                .unwrap_or("5000")
                .parse()?;
            let mut n = 0;
            for prefix in [CURSOR, BLOCK] {
                match wrangler
                    .list(prefix)
                    .await
                    .and_then(|out| parse_list(&out, prefix, max))
                {
                    Ok(keys) => {
                        for batch in keys.chunks(GET_LIMIT) {
                            match fetch_batch(&wrangler, batch, dir).await {
                                Ok(count) => n += count,
                                Err(e) => {
                                    eprintln!("alchemy-cache pull skipped {prefix} batch: {e}")
                                }
                            }
                        }
                    }
                    Err(e) => eprintln!("alchemy-cache pull skipped {prefix}: {e}"),
                }
            }
            fs::write(dir.join(MARKER), Utc::now().timestamp_millis().to_string()).await?;
            println!("alchemy-cache pulled {n} keys");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn node_cache_payloads() -> Result<()> {
        let fixture: Value = serde_json::from_str(include_str!("../fixtures/alchemy.json"))?;
        let dir = tempfile::tempdir()?;
        for (key, value) in fixture["files"].as_object().unwrap() {
            fs::write(dir.path().join(key), value.as_str().unwrap()).await?;
        }
        let entries = collect(dir.path()).await?;
        assert_eq!(serde_json::to_value(&entries)?, fixture["entries"]);
        let chunks = crate::bulk::batches(&entries, 10000, 128)
            .map(|batch| Ok(serde_json::from_slice::<Value>(&batch?.0)?))
            .collect::<Result<Vec<_>>>()?;
        assert_eq!(Value::Array(chunks), fixture["batches"]);
        let values = parse_values(fixture["stdout"].as_str().unwrap().as_bytes())?;
        assert_eq!(serde_json::to_value(values)?, fixture["values"]);
        Ok(())
    }
}
