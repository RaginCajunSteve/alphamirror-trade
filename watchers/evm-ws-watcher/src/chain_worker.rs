use crate::backfill::{compute_backfill_ranges, fetch_block_number, fetch_logs_range};
use crate::config::{ChainConfig, SubscribeMode};
use crate::dedupe::{DedupeCache, DedupeKey};
use crate::health::HealthState;
use crate::signing::{
    sign_payload, unix_timestamp_secs, WATCHER_SIGNATURE_HEADER, WATCHER_TIMESTAMP_HEADER,
};
use crate::topics::{
    match_log_against_watchlist, parse_hex_u64, watched_topic0_list, MatchedEvent, RpcLog,
    WatcherWebhookPayload,
};
use crate::watchlist::WatchlistStore;
use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, info, warn};

const MAX_BACKOFF_SECS: u64 = 60;

pub fn next_backoff_secs(attempt: u32) -> u64 {
    let shift = attempt.min(6);
    (1u64 << shift).min(MAX_BACKOFF_SECS)
}

pub struct WorkerDeps {
    pub http: Client,
    pub webhook_url: String,
    pub watcher_secret: String,
    pub watchlist: WatchlistStore,
    pub dedupe: Arc<Mutex<DedupeCache>>,
    pub health: HealthState,
    pub ws_ping_secs: u64,
    pub ws_idle_timeout_secs: u64,
}

pub async fn run_chain_worker(
    chain: ChainConfig,
    deps: Arc<WorkerDeps>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut attempt: u32 = 0;
    let mut last_seen_block: Option<u64> = None;

    loop {
        if *shutdown.borrow() {
            break;
        }

        info!(chain = %chain.name, mode = ?chain.mode, "connecting websocket");
        match run_ws_session(&chain, &deps, &mut last_seen_block, &mut shutdown).await {
            Ok(()) => {
                info!(chain = %chain.name, "chain worker stopped cleanly");
                break;
            }
            Err(err) => {
                deps.health.update(&chain.name, |h| {
                    h.connected = false;
                    h.reconnects = h.reconnects.saturating_add(1);
                    h.last_error = Some(err.to_string());
                });
                let wait_secs = next_backoff_secs(attempt);
                attempt = attempt.saturating_add(1);
                warn!(
                    chain = %chain.name,
                    error = %err,
                    retry_in_secs = wait_secs,
                    "websocket session ended; scheduling reconnect"
                );
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(wait_secs)) => {}
                }
            }
        }
    }
}

async fn run_ws_session(
    chain: &ChainConfig,
    deps: &WorkerDeps,
    last_seen_block: &mut Option<u64>,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<()> {
    let (ws_stream, _) = tokio_tungstenite::connect_async(&chain.ws_url)
        .await
        .with_context(|| format!("ws connect failed for {}", chain.name))?;

    let (mut write, mut read) = ws_stream.split();

    let sub_req = match chain.mode {
        SubscribeMode::Logs => json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_subscribe",
            "params": ["logs", { "topics": [watched_topic0_list()] }]
        }),
        SubscribeMode::NewHeads => json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_subscribe",
            "params": ["newHeads"]
        }),
    };

    write
        .send(Message::Text(sub_req.to_string().into()))
        .await
        .context("failed to send eth_subscribe")?;

    deps.health.update(&chain.name, |h| {
        h.connected = true;
        h.last_error = None;
    });
    info!(chain = %chain.name, "websocket connected and subscribed");

    // Backfill any disconnect gap via HTTP eth_getLogs so no blocks are missed.
    if let Some(prev_block) = *last_seen_block {
        if let Err(err) = backfill_gap(chain, deps, prev_block, last_seen_block).await {
            warn!(chain = %chain.name, error = %err, "gap backfill failed (continuing live stream)");
        }
    } else if let Ok(head) = fetch_block_number(&deps.http, &chain.http_url).await {
        *last_seen_block = Some(head);
        deps.health
            .update(&chain.name, |h| h.last_block = Some(head));
    }

    let mut ping_interval = tokio::time::interval(Duration::from_secs(deps.ws_ping_secs));
    ping_interval.tick().await;
    let idle_limit = Duration::from_secs(deps.ws_idle_timeout_secs);
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    let _ = write.send(Message::Close(None)).await;
                    return Ok(());
                }
            }
            _ = ping_interval.tick() => {
                if last_activity.elapsed() > idle_limit {
                    return Err(anyhow!("websocket idle timeout ({}s)", deps.ws_idle_timeout_secs));
                }
                write.send(Message::Ping(Vec::new().into())).await.context("ws ping failed")?;
            }
            maybe_msg = read.next() => {
                let Some(msg_res) = maybe_msg else {
                    return Err(anyhow!("websocket stream closed by peer"));
                };
                let msg = msg_res.context("websocket read error")?;
                last_activity = Instant::now();
                match msg {
                    Message::Text(text) => {
                        handle_ws_text(chain, deps, &text, last_seen_block).await?;
                    }
                    Message::Ping(payload) => {
                        write.send(Message::Pong(payload)).await.context("ws pong failed")?;
                    }
                    Message::Pong(_) => {
                        debug!(chain = %chain.name, "received ws pong");
                    }
                    Message::Close(frame) => {
                        return Err(anyhow!("websocket closed: {frame:?}"));
                    }
                    _ => {}
                }
            }
        }
    }
}

async fn backfill_gap(
    chain: &ChainConfig,
    deps: &WorkerDeps,
    prev_block: u64,
    last_seen_block: &mut Option<u64>,
) -> Result<()> {
    let head = fetch_block_number(&deps.http, &chain.http_url).await?;
    let ranges = compute_backfill_ranges(
        prev_block,
        head,
        chain.max_backfill_blocks,
        chain.getlogs_chunk_size,
    );
    if ranges.is_empty() {
        return Ok(());
    }
    info!(
        chain = %chain.name,
        from_block = ranges[0].0,
        to_block = ranges[ranges.len() - 1].1,
        chunks = ranges.len(),
        "running disconnect gap backfill"
    );

    let mut total_blocks = 0u64;
    for (from_b, to_b) in ranges {
        let logs = fetch_logs_range(&deps.http, &chain.http_url, from_b, to_b).await?;
        total_blocks = total_blocks.saturating_add(to_b - from_b + 1);
        process_logs(chain, deps, logs, Some(to_b), "backfill").await;
        *last_seen_block = Some(to_b);
        deps.health
            .update(&chain.name, |h| h.last_block = Some(to_b));
    }
    deps.health.update(&chain.name, |h| {
        h.backfill_blocks = h.backfill_blocks.saturating_add(total_blocks);
    });
    Ok(())
}

async fn handle_ws_text(
    chain: &ChainConfig,
    deps: &WorkerDeps,
    text: &str,
    last_seen_block: &mut Option<u64>,
) -> Result<()> {
    let val: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(err) => {
            debug!(chain = %chain.name, error = %err, "ignoring non-JSON ws frame");
            return Ok(());
        }
    };

    if let Some(err) = val.get("error") {
        return Err(anyhow!("RPC subscription error: {err}"));
    }

    if val.get("method").and_then(Value::as_str) != Some("eth_subscription") {
        return Ok(());
    }

    let Some(result) = val.pointer("/params/result") else {
        return Ok(());
    };

    match chain.mode {
        SubscribeMode::Logs => {
            let log: RpcLog = serde_json::from_value(result.clone())
                .context("failed to decode subscription RpcLog")?;
            if let Some(bn) = log.block_number.as_deref().and_then(parse_hex_u64) {
                if last_seen_block.is_none_or(|prev| bn > prev) {
                    *last_seen_block = Some(bn);
                    deps.health.update(&chain.name, |h| h.last_block = Some(bn));
                }
            }
            let bn = log.block_number.as_deref().and_then(parse_hex_u64);
            process_logs(chain, deps, vec![log], bn, "ws-log").await;
        }
        SubscribeMode::NewHeads => {
            let Some(num_hex) = result.get("number").and_then(Value::as_str) else {
                return Ok(());
            };
            let Some(bn) = parse_hex_u64(num_hex) else {
                return Ok(());
            };
            let prev = last_seen_block.unwrap_or(bn.saturating_sub(1));
            let ranges = compute_backfill_ranges(
                prev,
                bn,
                chain.max_backfill_blocks,
                chain.getlogs_chunk_size,
            );
            for (from_b, to_b) in ranges {
                match fetch_logs_range(&deps.http, &chain.http_url, from_b, to_b).await {
                    Ok(logs) => {
                        process_logs(chain, deps, logs, Some(to_b), "ws-head").await;
                        *last_seen_block = Some(to_b);
                        deps.health
                            .update(&chain.name, |h| h.last_block = Some(to_b));
                    }
                    Err(err) => {
                        warn!(chain = %chain.name, from_b, to_b, error = %err, "eth_getLogs on newHead failed");
                    }
                }
            }
        }
    }

    Ok(())
}

async fn process_logs(
    chain: &ChainConfig,
    deps: &WorkerDeps,
    logs: Vec<RpcLog>,
    block_number: Option<u64>,
    tag: &str,
) {
    let watchlist = deps.watchlist.snapshot_for_chain(&chain.name);
    if watchlist.is_empty() {
        return;
    }

    let mut fresh_events: Vec<MatchedEvent> = Vec::new();
    for log in &logs {
        let Some(matched) = match_log_against_watchlist(log, &watchlist) else {
            continue;
        };
        let key = DedupeKey::new(&chain.name, &matched.tx_hash, &matched.from_address);
        let is_new = deps
            .dedupe
            .lock()
            .map(|mut d| d.insert_if_new(key))
            .unwrap_or(true);
        if is_new {
            fresh_events.push(matched);
        }
    }

    if fresh_events.is_empty() {
        return;
    }

    let matched_count = fresh_events.len() as u64;
    deps.health.update(&chain.name, |h| {
        h.events_matched = h.events_matched.saturating_add(matched_count);
    });

    let batch_id = format!(
        "{}-{}-{}-{}",
        chain.name,
        tag,
        block_number.unwrap_or(0),
        unix_timestamp_secs()
    );
    let payload = WatcherWebhookPayload {
        id: batch_id,
        chain: chain.name.clone(),
        block_number,
        events: fresh_events,
    };

    if let Err(err) = post_signed_webhook(deps, &payload).await {
        warn!(chain = %chain.name, error = %err, "failed to deliver webhook batch");
        deps.health.update(&chain.name, |h| {
            h.last_error = Some(format!("webhook delivery failed: {err}"));
        });
    } else {
        deps.health.update(&chain.name, |h| {
            h.events_sent = h.events_sent.saturating_add(matched_count);
        });
        info!(
            chain = %chain.name,
            events = matched_count,
            block = ?block_number,
            tag,
            "delivered matched mirror signal batch"
        );
    }
}

async fn post_signed_webhook(deps: &WorkerDeps, payload: &WatcherWebhookPayload) -> Result<()> {
    let raw_body = serde_json::to_string(payload).context("failed to serialize webhook payload")?;
    let mut last_err = None;

    for attempt in 0..3u32 {
        let ts = unix_timestamp_secs();
        let sig = sign_payload(&deps.watcher_secret, ts, &raw_body);
        let res = deps
            .http
            .post(&deps.webhook_url)
            .header("content-type", "application/json")
            .header(WATCHER_TIMESTAMP_HEADER, ts.to_string())
            .header(WATCHER_SIGNATURE_HEADER, sig)
            .body(raw_body.clone())
            .send()
            .await;

        match res {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) if resp.status().is_client_error() => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                return Err(anyhow!("webhook rejected with {status}: {body}"));
            }
            Ok(resp) => {
                let status = resp.status();
                last_err = Some(anyhow!("webhook transient status {status}"));
            }
            Err(err) => {
                last_err = Some(anyhow!("webhook network error: {err}"));
            }
        }
        tokio::time::sleep(Duration::from_millis(400 * (1u64 << attempt))).await;
    }

    Err(last_err.unwrap_or_else(|| anyhow!("webhook delivery exhausted retries")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exponential_backoff_caps_at_60s() {
        assert_eq!(next_backoff_secs(0), 1);
        assert_eq!(next_backoff_secs(1), 2);
        assert_eq!(next_backoff_secs(2), 4);
        assert_eq!(next_backoff_secs(5), 32);
        assert_eq!(next_backoff_secs(6), 60);
        assert_eq!(next_backoff_secs(20), 60);
    }
}
