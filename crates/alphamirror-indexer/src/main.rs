mod enrich;
mod failover;
use alphamirror_core::address::{
    is_evm_address as is_valid_evm_address, is_solana_address as is_valid_solana_address,
    is_valid_tron_address,
};
mod tron;
mod xrpl;
use anyhow::{Context, Result, anyhow};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TRANSFER_TOPIC0: &str = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

#[derive(Debug, Clone, Deserialize)]
struct EvmRpcConfig {
    chain: String,
    url: String,
    routers: Vec<String>,
    #[serde(default = "default_blocks")]
    blocks: u64,
}

fn default_blocks() -> u64 {
    6
}

fn default_max_per_chain() -> usize {
    25
}

/// Ensures Arbitrum and Polygon are always included in EVM discovery using free public RPCs
/// without modifying ~/.config/alphamirror-failover/config.toml.
fn effective_evm_rpcs(cfg: &Config) -> Vec<EvmRpcConfig> {
    let mut list = cfg.evm_rpcs.clone();
    let has_arb = list
        .iter()
        .any(|c| c.chain.eq_ignore_ascii_case("arbitrum"));
    let has_poly = list.iter().any(|c| c.chain.eq_ignore_ascii_case("polygon"));
    if !has_arb {
        list.push(EvmRpcConfig {
            chain: "arbitrum".to_string(),
            url: "https://arb1.arbitrum.io/rpc".to_string(),
            routers: vec![
                "0x68B3465833fB72A70Ecdf485E0E4C7B259FF2A24".to_string(),
                "0xE592427A0AEce92De3Edee1F18E0157C05861564".to_string(),
                "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD".to_string(),
                "0x5E325eDA8064b456f4781070C0738d849c824258".to_string(),
            ],
            blocks: 12,
        });
    }
    if !has_poly {
        list.push(EvmRpcConfig {
            chain: "polygon".to_string(),
            url: "https://polygon.drpc.org".to_string(),
            routers: vec![
                "0x68B3465833fB72A70Ecdf485E0E4C7B259FF2A24".to_string(),
                "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD".to_string(),
                "0xf5b509bB0909a69B278c265d9Db7A4c782518e92".to_string(),
                "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff".to_string(),
            ],
            blocks: 8,
        });
    }
    list
}

#[derive(Debug, Clone, Deserialize)]
struct Config {
    api_base: String,
    secret_path: PathBuf,
    #[serde(default)]
    helius_secret_path: Option<PathBuf>,
    #[serde(default)]
    evm_rpcs: Vec<EvmRpcConfig>,
    #[serde(default)]
    solana_rpc: Option<String>,
    #[serde(default)]
    solana_program: Option<String>,
    #[serde(default = "default_max_per_chain")]
    max_candidates_per_chain: usize,
    #[serde(default)]
    xrpl: Option<xrpl::XrplConfig>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DailyCalls {
    date: String,
    count: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunnerState {
    active_runner: String,
    reason: String,
    tripped_at: Option<String>,
    switch_back_at: Option<String>,
    last_cloudflare_success_at: Option<String>,
    last_pi17_success_at: Option<String>,
    daily_calls: DailyCalls,
    updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FailoverStatusResponse {
    ok: bool,
    state: RunnerState,
    scored_at: Option<String>,
    candidate_count: usize,
    evm_scored_at: Option<String>,
    started_at: Option<String>,
    should_pi17_run: Option<bool>,
    decision_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub(crate) address: String,
    pub(crate) chains: Vec<String>,
    pub(crate) last_seen: u64,
    pub(crate) source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IngestPayload {
    candidates: Vec<Candidate>,
    mode: String,
    reason: String,
    stats: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestResponse {
    ok: bool,
    mode: String,
    candidates_total: usize,
    candidates_added: usize,

    state: RunnerState,
}

fn default_config_path() -> PathBuf {
    let home = env::var("HOME").unwrap_or_else(|_| "/home/gold".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("alphamirror-failover")
        .join("config.toml")
}

fn load_config(path: &Path) -> Result<Config> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read config at {}", path.display()))?;
    toml::from_str(&raw).with_context(|| format!("failed to parse TOML at {}", path.display()))
}

fn read_secret(path: &Path) -> Result<String> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed to read secret at {}", path.display()))?;
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Err(anyhow!("secret file {} is empty", path.display()));
    }
    Ok(trimmed)
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn normalize_address(addr: &str) -> Option<String> {
    let addr = addr.trim();
    if is_valid_evm_address(addr) {
        Some(addr.to_ascii_lowercase())
    } else if is_valid_tron_address(addr)
        || xrpl::is_valid_xrpl_address(addr)
        || is_valid_solana_address(addr)
    {
        Some(addr.to_string())
    } else {
        None
    }
}

fn topic_to_evm_address(topic: &str) -> Option<String> {
    let clean = topic.strip_prefix("0x")?;
    if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let addr = format!("0x{}", &clean[24..]).to_ascii_lowercase();
    if addr == "0x0000000000000000000000000000000000000000" {
        return None;
    }
    Some(addr)
}

fn pad_evm_topic(addr: &str) -> Option<String> {
    let addr = addr.trim();
    if addr.len() != 42 || !is_valid_evm_address(addr) {
        return None;
    }
    Some(format!(
        "0x000000000000000000000000{}",
        addr[2..].to_ascii_lowercase()
    ))
}

fn should_run_tick(should_pi17_run: bool, force: bool) -> bool {
    should_pi17_run || force
}

fn merge_candidates(items: Vec<Candidate>) -> Vec<Candidate> {
    let mut map: BTreeMap<String, (BTreeSet<String>, u64, String)> = BTreeMap::new();
    for item in items {
        let Some(norm) = normalize_address(&item.address) else {
            continue;
        };
        let entry = map
            .entry(norm)
            .or_insert_with(|| (BTreeSet::new(), 0, item.source.clone()));
        for c in item.chains {
            if !c.trim().is_empty() {
                entry.0.insert(c);
            }
        }
        if item.last_seen > entry.1 {
            entry.1 = item.last_seen;
        }
    }
    let mut out: Vec<Candidate> = map
        .into_iter()
        .filter(|(_, (chains, _, _))| !chains.is_empty())
        .map(|(address, (chains, last_seen, source))| Candidate {
            address,
            chains: chains.into_iter().collect(),
            last_seen,
            source,
        })
        .collect();
    out.sort_by(|a, b| {
        b.last_seen
            .cmp(&a.last_seen)
            .then_with(|| a.address.cmp(&b.address))
    });
    out
}

pub(crate) fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn json_rpc(client: &Client, url: &str, method: &str, params: Value) -> Result<Value> {
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params
    });
    let max_attempts = 3usize;
    for attempt in 0..max_attempts {
        let resp = client
            .post(url)
            .header("User-Agent", "alphamirror-failover/0.1")
            .json(&body)
            .send()
            .with_context(|| format!("RPC {} request failed", method))?;
        let status = resp.status();
        let code = status.as_u16();
        if (code == 429 || code == 502 || code == 503 || code == 504) && attempt + 1 < max_attempts
        {
            let wait_ms = if code == 429 {
                resp.headers()
                    .get("retry-after")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .and_then(|secs| Duration::try_from_secs_f64(secs.clamp(0.2, 3.0)).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(300 * (1u64 << attempt))
            } else {
                250 * (1u64 << attempt)
            };
            std::thread::sleep(Duration::from_millis(wait_ms));
            continue;
        }
        if !status.is_success() {
            return Err(anyhow!("RPC {} HTTP {}", method, status));
        }
        let val: Value = resp.json().context("invalid JSON-RPC response")?;
        if let Some(err) = val.get("error") {
            return Err(anyhow!("RPC {} error: {}", method, err));
        }
        return Ok(val.get("result").cloned().unwrap_or(Value::Null));
    }
    Err(anyhow!("RPC {} exhausted retries", method))
}

fn parse_hex_u64(v: &Value) -> Option<u64> {
    let s = v.as_str()?.strip_prefix("0x")?;
    u64::from_str_radix(s, 16).ok()
}

fn discover_evm_chain(
    client: &Client,
    cfg: &EvmRpcConfig,
    max_candidates: usize,
) -> Result<Vec<Candidate>> {
    let latest_val = json_rpc(client, &cfg.url, "eth_blockNumber", json!([]))?;
    let latest = parse_hex_u64(&latest_val)
        .ok_or_else(|| anyhow!("invalid eth_blockNumber from {}", cfg.url))?;
    let router_set: BTreeSet<String> = cfg
        .routers
        .iter()
        .filter(|r| is_valid_evm_address(r))
        .map(|r| r.to_ascii_lowercase())
        .collect();
    let ts = now_unix();
    let mut found: Vec<Candidate> = Vec::new();

    // 1) Scan recent full blocks for direct router callers (universally supported on free RPCs)
    let blocks_to_scan = cfg.blocks.min(12);
    for offset in 0..blocks_to_scan {
        if found.len() >= max_candidates {
            break;
        }
        let block_num = latest.saturating_sub(offset);
        let hex_block = format!("0x{:x}", block_num);
        let Ok(block) = json_rpc(
            client,
            &cfg.url,
            "eth_getBlockByNumber",
            json!([hex_block, true]),
        ) else {
            continue;
        };
        let block_ts = block.get("timestamp").and_then(parse_hex_u64).unwrap_or(ts);
        let Some(txs) = block.get("transactions").and_then(|v| v.as_array()) else {
            continue;
        };
        for tx in txs {
            let Some(to) = tx.get("to").and_then(|v| v.as_str()) else {
                continue;
            };
            if !router_set.is_empty() && !router_set.contains(&to.to_ascii_lowercase()) {
                continue;
            }
            if let Some(from) = tx.get("from").and_then(|v| v.as_str())
                && is_valid_evm_address(from)
                && !router_set.contains(&from.to_ascii_lowercase())
            {
                found.push(Candidate {
                    address: from.to_ascii_lowercase(),
                    chains: vec![cfg.chain.clone()],
                    last_seen: block_ts,
                    source: format!("pi17-{}-block-router", cfg.chain),
                });
            }
        }
    }

    // 2) Supplement with small-window ERC-20 Transfer logs into configured routers if needed
    if found.len() < max_candidates {
        let safe_head = latest.saturating_sub(2);
        let from_block = format!("0x{:x}", safe_head.saturating_sub(15));
        let to_block = format!("0x{:x}", safe_head);
        for router in &cfg.routers {
            if found.len() >= max_candidates {
                break;
            }
            let Some(padded) = pad_evm_topic(router) else {
                continue;
            };
            let filter = json!([{
                "fromBlock": from_block,
                "toBlock": to_block,
                "topics": [TRANSFER_TOPIC0, Value::Null, padded]
            }]);
            if let Ok(logs) = json_rpc(client, &cfg.url, "eth_getLogs", filter)
                && let Some(arr) = logs.as_array()
            {
                for log in arr {
                    if let Some(topic1) = log
                        .get("topics")
                        .and_then(|t| t.as_array())
                        .and_then(|a| a.get(1))
                        .and_then(|v| v.as_str())
                        && let Some(addr) = topic_to_evm_address(topic1)
                        && !router_set.contains(&addr)
                    {
                        found.push(Candidate {
                            address: addr,
                            chains: vec![cfg.chain.clone()],
                            last_seen: ts,
                            source: format!("pi17-{}-transfer-log", cfg.chain),
                        });
                    }
                }
            }
        }
    }

    let mut deduped = merge_candidates(found);
    deduped.truncate(max_candidates);
    Ok(deduped)
}

fn discover_solana(client: &Client, cfg: &Config) -> Result<Vec<Candidate>> {
    let program = match &cfg.solana_program {
        Some(p) if !p.trim().is_empty() => p.trim(),
        _ => return Ok(Vec::new()),
    };
    let rpc_url = if let Some(path) = &cfg.helius_secret_path {
        if let Ok(key) = read_secret(path) {
            format!("https://mainnet.helius-rpc.com/?api-key={}", key)
        } else {
            cfg.solana_rpc
                .clone()
                .unwrap_or_else(|| "https://api.mainnet-beta.solana.com".to_string())
        }
    } else {
        cfg.solana_rpc
            .clone()
            .unwrap_or_else(|| "https://api.mainnet-beta.solana.com".to_string())
    };

    let ts = now_unix();
    let mut found = Vec::new();

    // Primary on Helius RPC: single getTransactionsForAddress (GTFA) call (10 credits vs 9 sequential RPC calls)
    if rpc_url.contains("helius-rpc.com")
        && let Ok(gtfa) = json_rpc(
            client,
            &rpc_url,
            "getTransactionsForAddress",
            json!([program, {
                "transactionDetails": "full",
                "encoding": "jsonParsed",
                "maxSupportedTransactionVersion": 1,
                "sortOrder": "desc",
                "limit": 12
            }]),
        )
        && let Some(arr) = gtfa.get("data").and_then(|v| v.as_array())
    {
        for item in arr {
            if found.len() >= cfg.max_candidates_per_chain {
                break;
            }
            let block_time = item.get("blockTime").and_then(|v| v.as_u64()).unwrap_or(ts);
            let signer = item
                .pointer("/transaction/message/accountKeys/0/pubkey")
                .and_then(|v| v.as_str())
                .or_else(|| {
                    item.pointer("/transaction/message/accountKeys/0")
                        .and_then(|v| v.as_str())
                });
            if let Some(addr) = signer
                && is_valid_solana_address(addr)
                && addr != program
            {
                found.push(Candidate {
                    address: addr.to_string(),
                    chains: vec!["solana".to_string()],
                    last_seen: block_time,
                    source: "pi17-solana-jupiter-gtfa".to_string(),
                });
            }
        }
        return Ok(merge_candidates(found));
    }

    // Fallback for non-Helius RPCs
    let sigs = json_rpc(
        client,
        &rpc_url,
        "getSignaturesForAddress",
        json!([program, { "limit": 12 }]),
    )?;
    let Some(arr) = sigs.as_array() else {
        return Ok(Vec::new());
    };
    for item in arr.iter().take(8) {
        if found.len() >= cfg.max_candidates_per_chain {
            break;
        }
        let Some(sig) = item.get("signature").and_then(|v| v.as_str()) else {
            continue;
        };
        let block_time = item.get("blockTime").and_then(|v| v.as_u64()).unwrap_or(ts);
        let Ok(tx) = json_rpc(
            client,
            &rpc_url,
            "getTransaction",
            json!([sig, { "encoding": "jsonParsed", "maxSupportedTransactionVersion": 1 }]),
        ) else {
            continue;
        };
        let signer = tx
            .pointer("/transaction/message/accountKeys/0/pubkey")
            .and_then(|v| v.as_str())
            .or_else(|| {
                tx.pointer("/transaction/message/accountKeys/0")
                    .and_then(|v| v.as_str())
            });
        if let Some(addr) = signer
            && is_valid_solana_address(addr)
            && addr != program
        {
            found.push(Candidate {
                address: addr.to_string(),
                chains: vec!["solana".to_string()],
                last_seen: block_time,
                source: "pi17-solana-jupiter".to_string(),
            });
        }
    }
    Ok(merge_candidates(found))
}

fn fetch_status(client: &Client, cfg: &Config, secret: &str) -> Result<FailoverStatusResponse> {
    let url = format!(
        "{}/api/ops/indexer-failover",
        cfg.api_base.trim_end_matches('/')
    );
    let resp = client
        .get(&url)
        .header("x-ops-secret", secret)
        .header("User-Agent", "alphamirror-failover/0.1")
        .send()
        .with_context(|| format!("GET {} failed", url))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(anyhow!("GET {} returned HTTP {}", url, status));
    }
    resp.json().context("failed to decode failover status JSON")
}

fn ingest_payload(
    candidates: Vec<Candidate>,
    smoke: bool,
    reason: &str,
    per_chain: serde_json::Map<String, Value>,
    duration_ms: u64,
) -> IngestPayload {
    IngestPayload {
        candidates,
        mode: if smoke { "smoke" } else { "discovery" }.into(),
        reason: if smoke { "manual-force-smoke" } else { reason }.into(),
        stats: json!({"perChain": per_chain, "durationMs": duration_ms}),
    }
}

fn post_ingest(
    client: &Client,
    cfg: &Config,
    secret: &str,
    payload: &IngestPayload,
) -> Result<IngestResponse> {
    let url = format!(
        "{}/api/ops/indexer-failover",
        cfg.api_base.trim_end_matches('/')
    );
    let resp = client
        .post(&url)
        .header("x-ops-secret", secret)
        .header("User-Agent", "alphamirror-failover/0.1")
        .json(payload)
        .send()
        .with_context(|| format!("POST {} failed", url))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().unwrap_or_default();
        return Err(anyhow!("POST {} returned HTTP {}: {}", url, status, body));
    }
    resp.json().context("failed to decode ingest response JSON")
}

fn main() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("status");
    let force = args.iter().any(|a| a == "--force");
    let cfg_path = args
        .windows(2)
        .find(|w| w[0] == "--config")
        .map(|w| PathBuf::from(&w[1]))
        .unwrap_or_else(default_config_path);

    let cfg = load_config(&cfg_path)?;
    let secret = read_secret(&cfg.secret_path)?;
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .context("failed to build HTTP client")?;

    match cmd {
        "status" => {
            if let Some(ref xcfg) = cfg.xrpl
                && xcfg.enabled
            {
                match xrpl::run_xrpl_sync(&client, &cfg.api_base, &secret, xcfg) {
                    Ok(sum) => println!(
                        "xrpl state={} seq={} ledgers={} swaps={} candidatesSent={} candidatesAdded={} eliteSent={} mirrorSignalsQueued={} durationMs={}",
                        sum.server_state,
                        sum.validated_seq,
                        sum.ledgers_scanned,
                        sum.swaps_found,
                        sum.candidates_sent,
                        sum.candidates_added,
                        sum.elite_sent,
                        sum.mirror_signals_queued,
                        sum.duration_ms
                    ),
                    Err(err) => eprintln!("warn: xrpl17 sync failed: {}", err),
                }
            }
            let st = fetch_status(&client, &cfg, &secret)?;
            let (run, reason) = st.decision(chrono::Utc::now().timestamp_millis())?;
            println!(
                "activeRunner={} shouldPi17Run={} reason={} candidates={} scoredAt={} lastCf={} lastPi17={} switchBackAt={}",
                st.state.active_runner,
                run,
                reason,
                st.candidate_count,
                st.scored_at.as_deref().unwrap_or("none"),
                st.state
                    .last_cloudflare_success_at
                    .as_deref()
                    .unwrap_or("none"),
                st.state.last_pi17_success_at.as_deref().unwrap_or("none"),
                st.state.switch_back_at.as_deref().unwrap_or("none"),
            );
            Ok(())
        }
        "xrpl" => {
            let Some(ref xcfg) = cfg.xrpl else {
                return Err(anyhow!(
                    "no [xrpl] section configured in {}",
                    cfg_path.display()
                ));
            };
            if !xcfg.enabled {
                println!("xrpl disabled in config");
                return Ok(());
            }
            let sum = xrpl::run_xrpl_sync(&client, &cfg.api_base, &secret, xcfg)?;
            println!(
                "xrpl state={} seq={} ledgers={} swaps={} candidatesSent={} candidatesAdded={} eliteSent={} mirrorSignalsQueued={} durationMs={}",
                sum.server_state,
                sum.validated_seq,
                sum.ledgers_scanned,
                sum.swaps_found,
                sum.candidates_sent,
                sum.candidates_added,
                sum.elite_sent,
                sum.mirror_signals_queued,
                sum.duration_ms
            );
            Ok(())
        }
        "tron" => {
            let sum = tron::run_tron_sync(&client, &cfg.api_base, &secret)?;
            println!(
                "tron highThroughput={} txsScanned={} newSwaps={} candidatesSent={} candidatesAdded={} eliteSent={} durationMs={}",
                sum.high_throughput,
                sum.txs_scanned,
                sum.new_swaps,
                sum.candidates_sent,
                sum.candidates_added,
                sum.elite_sent,
                sum.duration_ms
            );
            Ok(())
        }
        "enrich" => {
            let (total, clean, ms) = enrich::run_evm_enrichment(&client, &cfg.api_base, &secret)?;
            println!(
                "evmEnrich total={} clean={} durationMs={}",
                total, clean, ms
            );
            Ok(())
        }
        "tick" => {
            // XRPL and TRON syncs merge their scored elite wallets into the leaderboard,
            // which refreshes scoredAt. They used to run only from the manual `status`/`tron`
            // commands or the standby branch, so while pi17 was the active runner the
            // scheduled tick never refreshed leaderboard scoring. Run them on every tick.
            if let Some(ref xcfg) = cfg.xrpl
                && xcfg.enabled
            {
                match xrpl::run_xrpl_sync(&client, &cfg.api_base, &secret, xcfg) {
                    Ok(sum) => println!(
                        "xrplSync state={} seq={} ledgers={} swaps={} candidatesSent={} candidatesAdded={} eliteSent={} mirrorSignalsQueued={} durationMs={}",
                        sum.server_state,
                        sum.validated_seq,
                        sum.ledgers_scanned,
                        sum.swaps_found,
                        sum.candidates_sent,
                        sum.candidates_added,
                        sum.elite_sent,
                        sum.mirror_signals_queued,
                        sum.duration_ms
                    ),
                    Err(err) => eprintln!("warn: xrpl17 sync failed: {}", err),
                }
            }
            match tron::run_tron_sync(&client, &cfg.api_base, &secret) {
                Ok(sum) => println!(
                    "tronSync highThroughput={} txsScanned={} newSwaps={} eliteSent={} durationMs={}",
                    sum.high_throughput,
                    sum.txs_scanned,
                    sum.new_swaps,
                    sum.elite_sent,
                    sum.duration_ms
                ),
                Err(err) => eprintln!("warn: tron sync failed: {}", err),
            }
            let st = fetch_status(&client, &cfg, &secret)?;
            let (run, reason) = st.decision(chrono::Utc::now().timestamp_millis())?;
            if !should_run_tick(run, force) {
                match enrich::run_evm_enrichment(&client, &cfg.api_base, &secret) {
                    Ok((total, clean, ms)) => println!(
                        "evmEnrich total={} clean={} durationMs={}",
                        total, clean, ms
                    ),
                    Err(err) => eprintln!("warn: evm enrichment failed: {}", err),
                }
                println!(
                    "standby (cloudflare active; scoredAt={}; candidates={})",
                    st.scored_at.as_deref().unwrap_or("none"),
                    st.candidate_count
                );
                return Ok(());
            }

            let started = Instant::now();
            let mut all_candidates = Vec::new();
            let mut per_chain = serde_json::Map::new();

            let evm_list = effective_evm_rpcs(&cfg);
            for evm in &evm_list {
                match discover_evm_chain(&client, evm, cfg.max_candidates_per_chain) {
                    Ok(list) => {
                        per_chain.insert(evm.chain.clone(), json!(list.len()));
                        all_candidates.extend(list);
                    }
                    Err(err) => {
                        eprintln!("warn: {} discovery failed: {}", evm.chain, err);
                        per_chain.insert(evm.chain.clone(), json!(0));
                    }
                }
            }

            match discover_solana(&client, &cfg) {
                Ok(list) => {
                    per_chain.insert("solana".to_string(), json!(list.len()));
                    all_candidates.extend(list);
                }
                Err(err) => {
                    eprintln!("warn: solana discovery failed: {}", err);
                    per_chain.insert("solana".to_string(), json!(0));
                }
            }

            let merged = merge_candidates(all_candidates);
            let payload = ingest_payload(merged, !run, reason, per_chain, elapsed_ms(started));

            let res = post_ingest(&client, &cfg, &secret, &payload)?;
            match enrich::run_evm_enrichment(&client, &cfg.api_base, &secret) {
                Ok((total, clean, ms)) => println!(
                    "evmEnrich total={} clean={} durationMs={}",
                    total, clean, ms
                ),
                Err(err) => eprintln!("warn: evm enrichment failed: {}", err),
            }
            println!(
                "ingested ok={} mode={} discovered={} added={} total={} activeRunner={} lastPi17={}",
                res.ok,
                res.mode,
                payload.candidates.len(),
                res.candidates_added,
                res.candidates_total,
                res.state.active_runner,
                res.state.last_pi17_success_at.as_deref().unwrap_or("none"),
            );
            Ok(())
        }
        other => Err(anyhow!(
            "unknown subcommand '{}' (expected: status | tick [--force])",
            other
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_evm_and_solana_addresses() {
        assert!(is_valid_evm_address(
            "0x1111111111111111111111111111111111111111"
        ));
        assert!(!is_valid_evm_address("0x1234"));
        assert!(is_valid_solana_address(
            "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"
        ));
        assert!(!is_valid_solana_address(
            "0x1111111111111111111111111111111111111111"
        ));
    }

    #[test]
    fn merges_and_deduplicates_candidates() {
        let merged = merge_candidates(vec![
            Candidate {
                address: "0xAbCdEf0123456789012345678901234567890123".into(),
                chains: vec!["base".into()],
                last_seen: 100,
                source: "a".into(),
            },
            Candidate {
                address: "0xabcdef0123456789012345678901234567890123".into(),
                chains: vec!["ethereum".into()],
                last_seen: 200,
                source: "b".into(),
            },
            Candidate {
                address: "invalid-address".into(),
                chains: vec!["base".into()],
                last_seen: 300,
                source: "c".into(),
            },
        ]);
        assert_eq!(merged.len(), 1);
        assert_eq!(
            merged[0].address,
            "0xabcdef0123456789012345678901234567890123"
        );
        assert_eq!(
            merged[0].chains,
            vec!["base".to_string(), "ethereum".to_string()]
        );
        assert_eq!(merged[0].last_seen, 200);
    }

    #[test]
    fn extracts_and_pads_evm_topics() -> Result<()> {
        let padded =
            pad_evm_topic("0x2626664c2603336E57B271c5C0b26F421741e481").context("valid topic")?;
        assert_eq!(
            padded,
            "0x0000000000000000000000002626664c2603336e57b271c5c0b26f421741e481"
        );
        assert_eq!(
            topic_to_evm_address(&padded).context("valid address")?,
            "0x2626664c2603336e57b271c5c0b26f421741e481"
        );
        assert!(
            topic_to_evm_address(
                "0x0000000000000000000000000000000000000000000000000000000000000000"
            )
            .is_none()
        );
        Ok(())
    }

    #[test]
    fn respects_standby_and_force_flags() {
        assert!(!should_run_tick(false, false));
        assert!(should_run_tick(true, false));
        assert!(should_run_tick(false, true));
        assert!(should_run_tick(true, true));
    }

    #[test]
    fn parses_config_toml() -> Result<()> {
        let raw = r#"
api_base = "https://alphamirror.trade"
secret_path = "/tmp/ops.secret"
[[evm_rpcs]]
chain = "base"
url = "https://base-rpc.publicnode.com"
routers = ["0x2626664c2603336e57b271c5c0b26f421741e481"]
"#;
        let cfg: Config = toml::from_str(raw)?;
        assert_eq!(cfg.api_base, "https://alphamirror.trade");
        assert_eq!(cfg.evm_rpcs.len(), 1);
        assert_eq!(cfg.evm_rpcs[0].blocks, 6);
        assert_eq!(cfg.max_candidates_per_chain, 25);
        let eff = effective_evm_rpcs(&cfg);
        assert!(eff.iter().any(|c| c.chain == "base"));
        assert!(eff.iter().any(|c| c.chain == "arbitrum"));
        assert!(eff.iter().any(|c| c.chain == "polygon"));
        Ok(())
    }

    #[test]
    fn discovery_and_forced_smoke_payloads() -> Result<()> {
        let candidate = Candidate {
            address: "0xabcdef0123456789012345678901234567890123".into(),
            chains: vec!["base".into()],
            last_seen: 123,
            source: "pi17-base-block-router".into(),
        };
        for (smoke, mode, reason) in [
            (false, "discovery", "cloudflare-stale"),
            (true, "smoke", "manual-force-smoke"),
        ] {
            let counts = [("base".to_owned(), json!(1))].into_iter().collect();
            let payload = ingest_payload(
                vec![candidate.clone()],
                smoke,
                "cloudflare-stale",
                counts,
                42,
            );
            assert_eq!(
                serde_json::to_value(payload)?,
                json!({
                    "mode":mode,"reason":reason,
                    "candidates":[{"address":candidate.address,"chains":["base"],"lastSeen":123,"source":"pi17-base-block-router"}],
                    "stats":{"perChain":{"base":1},"durationMs":42}
                })
            );
        }
        Ok(())
    }

    #[test]
    fn rejects_bad_topics_quantities_and_incomplete_config() {
        for value in [
            json!(null),
            json!("10"),
            json!("0x"),
            json!("0x10000000000000000"),
        ] {
            assert_eq!(parse_hex_u64(&value), None);
        }
        assert!(topic_to_evm_address("0xab").is_none());
        assert!(topic_to_evm_address(&format!("0x{}", "g".repeat(64))).is_none());
        assert!(pad_evm_topic("0x1234").is_none());
        assert!(toml::from_str::<Config>("api_base = 'example'").is_err());
    }
}
