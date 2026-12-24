use crate::topics::{parse_hex_u64, watched_topic0_list, RpcLog};
use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;

/// Computes inclusive (from_block, to_block) chunk ranges to backfill missed blocks
/// across a disconnect window without exceeding `max_backfill_blocks` or `chunk_size`.
pub fn compute_backfill_ranges(
    last_seen_block: u64,
    current_head: u64,
    max_backfill_blocks: u64,
    chunk_size: u64,
) -> Vec<(u64, u64)> {
    if current_head <= last_seen_block || max_backfill_blocks == 0 || chunk_size == 0 {
        return Vec::new();
    }
    let gap_start = last_seen_block.saturating_add(1);
    let min_start = current_head
        .saturating_sub(max_backfill_blocks)
        .saturating_add(1);
    let start = gap_start.max(min_start);

    let mut ranges = Vec::new();
    let mut cursor = start;
    while cursor <= current_head {
        let end = cursor
            .saturating_add(chunk_size.saturating_sub(1))
            .min(current_head);
        ranges.push((cursor, end));
        if end == u64::MAX {
            break;
        }
        cursor = end + 1;
    }
    ranges
}

#[derive(Debug, Deserialize)]
struct JsonRpcResponse<T> {
    result: Option<T>,
    error: Option<serde_json::Value>,
}

pub async fn fetch_block_number(client: &Client, http_url: &str) -> Result<u64> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "eth_blockNumber",
        "params": []
    });
    let resp: JsonRpcResponse<String> = client
        .post(http_url)
        .json(&body)
        .send()
        .await
        .context("eth_blockNumber HTTP request failed")?
        .error_for_status()
        .context("eth_blockNumber non-2xx status")?
        .json()
        .await
        .context("eth_blockNumber JSON parse failed")?;

    if let Some(err) = resp.error {
        return Err(anyhow!("eth_blockNumber RPC error: {err}"));
    }
    let hex_str = resp
        .result
        .ok_or_else(|| anyhow!("eth_blockNumber missing result"))?;
    parse_hex_u64(&hex_str).ok_or_else(|| anyhow!("invalid hex block number: {hex_str}"))
}

pub async fn fetch_logs_range(
    client: &Client,
    http_url: &str,
    from_block: u64,
    to_block: u64,
) -> Result<Vec<RpcLog>> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "eth_getLogs",
        "params": [{
            "fromBlock": format!("0x{from_block:x}"),
            "toBlock": format!("0x{to_block:x}"),
            "topics": [watched_topic0_list()]
        }]
    });
    let resp: JsonRpcResponse<Vec<RpcLog>> = client
        .post(http_url)
        .json(&body)
        .send()
        .await
        .context("eth_getLogs HTTP request failed")?
        .error_for_status()
        .context("eth_getLogs non-2xx status")?
        .json()
        .await
        .context("eth_getLogs JSON parse failed")?;

    if let Some(err) = resp.error {
        return Err(anyhow!("eth_getLogs RPC error: {err}"));
    }
    Ok(resp.result.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_chunked_backfill_ranges() {
        assert_eq!(
            compute_backfill_ranges(100, 105, 500, 3),
            vec![(101, 103), (104, 105)]
        );
        assert!(compute_backfill_ranges(105, 105, 500, 10).is_empty());
        assert!(compute_backfill_ranges(110, 105, 500, 10).is_empty());
    }

    #[test]
    fn caps_backfill_window_to_max_blocks() {
        // Head is 1000, last_seen is 100, max_backfill is 50 -> only [951..=1000]
        let ranges = compute_backfill_ranges(100, 1000, 50, 20);
        assert_eq!(ranges, vec![(951, 970), (971, 990), (991, 1000)]);
    }
}
