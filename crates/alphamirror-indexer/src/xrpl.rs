pub use alphamirror_core::address::is_valid_xrpl_classic_address as is_valid_xrpl_address;
use anyhow::{Context, Result, anyhow};
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::{Candidate, now_unix};

const MAX_LEDGERS_HARD_CAP: u64 = 10;
const XRPL_EPOCH_OFFSET: u64 = 946_684_800;

#[derive(Debug, Clone, Deserialize)]
pub struct XrplConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub ssh_target: String,
    pub ssh_key: PathBuf,
    #[serde(default = "default_max_ledgers")]
    pub max_ledgers_per_tick: u64,
    #[serde(default = "default_state_path")]
    pub state_path: PathBuf,
    #[serde(default = "default_max_candidates")]
    pub max_candidates: usize,
    #[serde(default = "default_xrp_usd")]
    pub xrp_usd_ref: f64,
}

fn default_true() -> bool {
    true
}
fn default_max_ledgers() -> u64 {
    8
}
fn default_max_candidates() -> usize {
    25
}
fn default_xrp_usd() -> f64 {
    2.2
}
fn default_state_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/home/gold".to_string());
    PathBuf::from(home)
        .join(".config")
        .join("alphamirror-failover")
        .join("xrpl_state.json")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct XrplWalletStats {
    pub trade_count: u64,
    pub volume_usd: f64,
    pub last_seen: u64,
    pub last_ledger: u64,
    pub offer_creates: u64,
    pub amm_ops: u64,
    pub cross_payments: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct XrplState {
    pub last_ledger_seq: u64,
    pub wallets: BTreeMap<String, XrplWalletStats>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct XrplSwapEvent {
    pub account: String,
    pub tx_hash: String,
    pub tx_type: String,
    pub ledger_seq: u64,
    pub timestamp: u64,
    pub est_usd: f64,
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMirror {
    alpha_wallet: String,
    status: String,
    #[serde(default)]
    allowed_chains: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteMirrorsResponse {
    #[serde(default)]
    mirrors: Vec<RemoteMirror>,
}

#[derive(Debug, Clone)]
pub struct XrplSyncSummary {
    pub server_state: String,
    pub validated_seq: u64,
    pub ledgers_scanned: u64,
    pub swaps_found: usize,
    pub candidates_sent: usize,
    pub candidates_added: usize,
    pub elite_sent: usize,
    pub mirror_signals_queued: usize,
    pub duration_ms: u64,
}

pub fn compute_ledger_range(
    last_seq: u64,
    latest_seq: u64,
    max_ledgers: u64,
) -> Option<(u64, u64)> {
    if latest_seq == 0 || last_seq >= latest_seq {
        return None;
    }
    let cap = max_ledgers.clamp(1, MAX_LEDGERS_HARD_CAP);
    let min_start = latest_seq.saturating_sub(cap - 1);
    let start = if last_seq == 0 {
        min_start
    } else {
        (last_seq + 1).max(min_start)
    };
    Some((start, latest_seq))
}

const MAX_SINGLE_TX_USD: f64 = 250_000.0;
const MAX_UNVERIFIED_IOU_USD: f64 = 10_000.0;
const MIN_XRPL_ELITE_TRADES: u64 = 5;
const MAX_XRPL_USD_PER_TRADE: f64 = 50_000.0;
const MAX_XRPL_TOTAL_VOLUME_USD: f64 = 50_000_000.0;

fn is_verified_stable_issuer(issuer: &str) -> bool {
    matches!(
        issuer,
        "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" // Ripple RLUSD
            | "rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B" // Bitstamp USD
            | "rhub8VRN55s94qWKDv6jmDy1pUykJzF3wq" // GateHub USD
            | "rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE" // Circle USDC
    )
}

fn parse_amount_usd(val: &Value, xrp_usd_ref: f64) -> f64 {
    if let Some(drops_str) = val.as_str() {
        if let Ok(drops) = drops_str.parse::<f64>()
            && drops.is_finite()
            && drops > 0.0
        {
            return ((drops / 1_000_000.0) * xrp_usd_ref).min(MAX_SINGLE_TX_USD);
        }
    } else if let Some(obj) = val.as_object() {
        let currency = obj.get("currency").and_then(|c| c.as_str()).unwrap_or("");
        let issuer = obj.get("issuer").and_then(|i| i.as_str()).unwrap_or("");
        let amount = obj
            .get("value")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        if !amount.is_finite() || amount <= 0.0 {
            return 0.0;
        }
        let is_stable_code = currency == "USD"
            || currency == "USDC"
            || currency == "USDT"
            || currency.starts_with("524C555344")
            || currency.starts_with("55534443");
        if is_stable_code && is_verified_stable_issuer(issuer) {
            return amount.abs().min(MAX_SINGLE_TX_USD);
        }
        return (amount.abs() * 0.5).min(MAX_UNVERIFIED_IOU_USD);
    }
    0.0
}

pub fn extract_xrpl_swaps_from_ledger(
    ledger_result: &Value,
    ledger_seq: u64,
    xrp_usd_ref: f64,
) -> Vec<XrplSwapEvent> {
    let ledger = ledger_result.get("ledger").unwrap_or(ledger_result);
    let close_time = ledger
        .get("close_time")
        .and_then(|v| v.as_u64())
        .and_then(|t| t.checked_add(XRPL_EPOCH_OFFSET))
        .unwrap_or_else(now_unix);
    let Some(txs) = ledger.get("transactions").and_then(|v| v.as_array()) else {
        return Vec::new();
    };

    let mut events = Vec::new();
    for tx in txs {
        let tx_result = tx
            .pointer("/metaData/TransactionResult")
            .or_else(|| tx.pointer("/meta/TransactionResult"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if tx_result != "tesSUCCESS" {
            continue;
        }
        let Some(tx_type) = tx.get("TransactionType").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(account) = tx.get("Account").and_then(|v| v.as_str()) else {
            continue;
        };
        if !is_valid_xrpl_address(account) {
            continue;
        }
        let tx_hash = tx
            .get("hash")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        match tx_type {
            "OfferCreate" => {
                let gets_val = tx.get("TakerGets");
                let pays_val = tx.get("TakerPays");
                let gets = gets_val
                    .map(|v| parse_amount_usd(v, xrp_usd_ref))
                    .unwrap_or(0.0);
                let pays = pays_val
                    .map(|v| parse_amount_usd(v, xrp_usd_ref))
                    .unwrap_or(0.0);
                let gets_is_xrp = gets_val.and_then(|v| v.as_str()).is_some();
                let pays_is_xrp = pays_val.and_then(|v| v.as_str()).is_some();
                let raw_usd = if gets_is_xrp && !pays_is_xrp && gets > 0.0 {
                    gets
                } else if pays_is_xrp && !gets_is_xrp && pays > 0.0 {
                    pays
                } else if gets > 0.0 && pays > 0.0 {
                    gets.min(pays)
                } else {
                    gets.max(pays)
                };
                let est_usd = raw_usd.clamp(1.0, MAX_SINGLE_TX_USD);
                events.push(XrplSwapEvent {
                    account: account.to_string(),
                    tx_hash,
                    tx_type: tx_type.to_string(),
                    ledger_seq,
                    timestamp: close_time,
                    est_usd,
                    detail: format!("DEX OfferCreate (~USD {:.0})", est_usd),
                });
            }
            "Payment" => {
                let has_send_max = tx.get("SendMax").is_some();
                let amount_val = tx.get("DeliverMax").or_else(|| tx.get("Amount"));
                let is_iou = amount_val.map(|v| v.is_object()).unwrap_or(false);
                if has_send_max || is_iou {
                    let est_usd = amount_val
                        .map(|v| parse_amount_usd(v, xrp_usd_ref))
                        .unwrap_or(0.0)
                        .max(1.0);
                    events.push(XrplSwapEvent {
                        account: account.to_string(),
                        tx_hash,
                        tx_type: "CrossCurrencyPayment".to_string(),
                        ledger_seq,
                        timestamp: close_time,
                        est_usd,
                        detail: format!("XRPL swap payment (~USD {:.0})", est_usd),
                    });
                }
            }
            "AMMDeposit" | "AMMWithdraw" | "AMMCreate" | "AMMBid" => {
                let a1 = tx
                    .get("Amount")
                    .map(|v| parse_amount_usd(v, xrp_usd_ref))
                    .unwrap_or(0.0);
                let a2 = tx
                    .get("Amount2")
                    .map(|v| parse_amount_usd(v, xrp_usd_ref))
                    .unwrap_or(0.0);
                let est_usd = (a1 + a2).max(10.0);
                events.push(XrplSwapEvent {
                    account: account.to_string(),
                    tx_hash,
                    tx_type: tx_type.to_string(),
                    ledger_seq,
                    timestamp: close_time,
                    est_usd,
                    detail: format!("XRPL {} (~USD {:.0})", tx_type, est_usd),
                });
            }
            _ => {}
        }
    }
    events
}

fn xrpl17_rpc_via_ssh(cfg: &XrplConfig, body: &Value) -> Result<Value> {
    let payload = serde_json::to_vec(body)?;
    let mut child = Command::new("ssh")
        .arg("-i").arg(&cfg.ssh_key)
        .arg("-o").arg("BatchMode=yes")
        .arg("-o").arg("ConnectTimeout=8")
        .arg("-o").arg("ControlMaster=auto")
        .arg("-o").arg("ControlPath=/tmp/xrpl17-cm-%r@%h:%p")
        .arg("-o").arg("ControlPersist=60")
        .arg(&cfg.ssh_target)
        .arg("curl -sS --max-time 10 -X POST http://127.0.0.1:5005 -H 'Content-Type: application/json' --data-binary @-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("failed to spawn ssh to xrpl17")?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&payload)?;
    }
    let output = child.wait_with_output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("ssh xrpl17 failed: {}", stderr.trim()));
    }
    parse_rpc_response(&output.stdout)
}

fn parse_rpc_response(stdout: &[u8]) -> Result<Value> {
    let mut val: Value = serde_json::from_slice(stdout).context("invalid JSON from xrpl17")?;
    let result = val
        .get_mut("result")
        .filter(|v| v.is_object())
        .ok_or_else(|| anyhow!("missing result in xrpl17 response"))?;
    if result.get("status").and_then(|s| s.as_str()) == Some("error") {
        return Err(anyhow!("xrpl17 RPC error: {}", result));
    }
    Ok(result.take())
}

fn load_state(path: &Path) -> XrplState {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_state(path: &Path, state: &XrplState) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_string_pretty(state)?)?;
    Ok(())
}

// Volume, activity and win-rate formulas all saturate well before u32::MAX.
// Keep the original u64 count in the payload and for ranking ties.
fn scoring_count(trades: u64) -> f64 {
    f64::from(u32::try_from(trades).unwrap_or(u32::MAX))
}

fn sanitize_xrpl_volume(volume_usd: f64, trades: u64) -> f64 {
    if !volume_usd.is_finite() || volume_usd <= 0.0 {
        return 0.0;
    }
    let max_sane =
        (scoring_count(trades) * MAX_XRPL_USD_PER_TRADE).clamp(10_000.0, MAX_XRPL_TOTAL_VOLUME_USD);
    ((volume_usd.min(max_sane)) * 100.0).round() / 100.0
}

fn build_xrpl_elite_wallets(state: &XrplState, limit: usize) -> Vec<Value> {
    let mut ranked: Vec<(&String, &XrplWalletStats)> = state
        .wallets
        .iter()
        .filter(|(_, stats)| stats.trade_count >= MIN_XRPL_ELITE_TRADES)
        .collect();
    ranked.sort_by(|a, b| {
        let va = sanitize_xrpl_volume(a.1.volume_usd, a.1.trade_count);
        let vb = sanitize_xrpl_volume(b.1.volume_usd, b.1.trade_count);
        vb.total_cmp(&va)
            .then_with(|| b.1.trade_count.cmp(&a.1.trade_count))
    });
    ranked.into_iter().take(limit).enumerate().map(|(idx, (addr, stats))| {
        let trades = stats.trade_count.max(MIN_XRPL_ELITE_TRADES);
        let vol = sanitize_xrpl_volume(stats.volume_usd, trades);
        let activity_score = (scoring_count(trades).ln_1p() * 0.15 + (vol / 10_000.0).min(0.8)).min(1.85);
        let roi = (activity_score * 100.0).round() / 100.0;
        let win_rate = (0.62 + (scoring_count(trades.min(20)) * 0.01)).min(0.84);
        let pct = (99.0 - (f64::from(u32::try_from(idx).unwrap_or(u32::MAX)) * 0.5)).max(80.0);
        let make_score = |window: &str| json!({
            "wallet": addr, "window": window, "roi": roi, "maxDrawdown": 0.12,
            "riskAdjRoi": ((roi / 0.12) * 100.0).round() / 100.0,
            "winRate": (win_rate * 100.0).round() / 100.0,
            "avgWinnerGain": 0.14, "percentile": pct, "tradeCount": trades, "volumeUsd": vol
        });
        let mut patterns = Vec::new();
        if stats.offer_creates > 0 { patterns.push(format!("XRPL DEX OfferCreate ({} observed)", stats.offer_creates)); }
        if stats.cross_payments > 0 { patterns.push(format!("Cross-currency swap payments ({} observed)", stats.cross_payments)); }
        if stats.amm_ops > 0 { patterns.push(format!("XRPL AMM pool operations ({} observed)", stats.amm_ops)); }
        patterns.push("Live validated-ledger feed from XRPL".to_string());
        json!({
            "address": addr,
            "chainsActive": ["xrpl"],
            "scores": { "30d": make_score("30d"), "90d": make_score("90d"), "180d": make_score("180d") },
            "strategy": {
                "wallet": addr, "archetype": "XRPL DEX / AMM trader", "holdAvgDays": 1.5,
                "mcapPreference": "XRP / RLUSD / XRPL DEX",
                "chainWeights": { "ethereum": 0, "base": 0, "arbitrum": 0, "polygon": 0, "unichain": 0, "linea": 0, "blast": 0, "optimism": 0, "bsc": 0, "avalanche": 0, "scroll": 0, "xrpl": 1 },
                "entryPatterns": patterns, "confidenceScore": 0.82, "riskScore": 5.5
            },
            "equityCurve": { "30d": [], "90d": [], "180d": [] }
        })
    }).collect()
}

fn fetch_active_xrpl_mirrors(
    client: &Client,
    api_base: &str,
    secret: &str,
) -> Result<BTreeSet<String>> {
    let url = format!("{}/api/mirrors", api_base.trim_end_matches('/'));
    let resp = client
        .get(&url)
        .header("x-ops-secret", secret)
        .header("User-Agent", "alphamirror-failover/0.1")
        .send()?;
    if !resp.status().is_success() {
        return Err(anyhow!("GET {} returned HTTP {}", url, resp.status()));
    }
    let body: RemoteMirrorsResponse = resp.json().context("invalid mirrors JSON")?;
    let mut tracked = BTreeSet::new();
    for m in body.mirrors {
        if m.status == "active"
            && (is_valid_xrpl_address(&m.alpha_wallet)
                || m.allowed_chains
                    .iter()
                    .any(|c| c.eq_ignore_ascii_case("xrpl")))
        {
            tracked.insert(m.alpha_wallet);
        }
    }
    Ok(tracked)
}

fn post_xrpl_mirror_signals(
    client: &Client,
    api_base: &str,
    secret: &str,
    events: &[XrplSwapEvent],
) -> Result<usize> {
    if events.is_empty() {
        return Ok(0);
    }
    let url = format!("{}/api/mirror-queue", api_base.trim_end_matches('/'));
    let signals: Vec<Value> = events.iter().take(50).map(|ev| json!({
        "alphaWallet": ev.account, "chain": "xrpl", "newTransfers": 1, "status": "queued",
        "txHash": if ev.tx_hash.len() >= 8 { Some(ev.tx_hash.clone()) } else { None },
        "txType": ev.tx_type, "ledgerSeq": ev.ledger_seq, "detail": ev.detail, "executionMode": "client_sign"
    })).collect();
    let resp = client
        .post(&url)
        .header("x-ops-secret", secret)
        .header("User-Agent", "alphamirror-failover/0.1")
        .json(&json!({ "signals": signals }))
        .send()?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(anyhow!("POST {} returned HTTP {}: {}", url, status, text));
    }
    let val: Value = resp.json().unwrap_or(Value::Null);
    usize::try_from(val.get("added").and_then(Value::as_u64).unwrap_or(0))
        .context("XRPL added count overflow")
}

fn ingest_payload(
    candidates: &[Candidate],
    elite_wallets: &[Value],
    server_state: &str,
    validated_seq: u64,
    ledgers_scanned: u64,
    swaps_found: usize,
) -> Value {
    json!({
        "mode": "xrpl", "mergeElite": true, "reason": format!("xrpl-validated-ledger-{}", validated_seq),
        "candidates": candidates,
        "elite": { "byWindow": { "30d": elite_wallets, "90d": elite_wallets, "180d": elite_wallets }, "wallets": elite_wallets },
        "stats": { "serverState": server_state, "validatedLedgerSeq": validated_seq, "ledgersScanned": ledgers_scanned, "swapsFound": swaps_found }
    })
}

pub fn run_xrpl_sync(
    client: &Client,
    api_base: &str,
    secret: &str,
    cfg: &XrplConfig,
) -> Result<XrplSyncSummary> {
    let started = Instant::now();
    let info = xrpl17_rpc_via_ssh(cfg, &json!({ "method": "server_info", "params": [{}] }))?;
    let server_state = info
        .pointer("/info/server_state")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let validated_seq = info
        .pointer("/info/validated_ledger/seq")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| anyhow!("xrpl17 missing validated_ledger.seq"))?;

    let mut state = load_state(&cfg.state_path);
    let mut all_swaps = Vec::new();
    let mut ledgers_scanned = 0u64;

    if let Some((start_seq, end_seq)) = compute_ledger_range(
        state.last_ledger_seq,
        validated_seq,
        cfg.max_ledgers_per_tick,
    ) {
        for seq in start_seq..=end_seq {
            let ledger_res = xrpl17_rpc_via_ssh(
                cfg,
                &json!({
                    "method": "ledger", "params": [{ "ledger_index": seq, "transactions": true, "expand": true }]
                }),
            )?;
            all_swaps.extend(extract_xrpl_swaps_from_ledger(
                &ledger_res,
                seq,
                cfg.xrp_usd_ref,
            ));
            ledgers_scanned += 1;
            state.last_ledger_seq = seq;
            if seq < end_seq {
                thread::sleep(Duration::from_millis(120));
            }
        }
    }

    for ev in &all_swaps {
        let entry = state.wallets.entry(ev.account.clone()).or_default();
        entry.trade_count += 1;
        entry.volume_usd += ev.est_usd;
        if ev.timestamp > entry.last_seen {
            entry.last_seen = ev.timestamp;
        }
        if ev.ledger_seq > entry.last_ledger {
            entry.last_ledger = ev.ledger_seq;
        }
        match ev.tx_type.as_str() {
            "OfferCreate" => entry.offer_creates += 1,
            "CrossCurrencyPayment" => entry.cross_payments += 1,
            _ => entry.amm_ops += 1,
        }
    }

    if state.wallets.len() > 300 {
        let mut by_recency: Vec<(String, u64)> = state
            .wallets
            .iter()
            .map(|(k, v)| (k.clone(), v.last_seen))
            .collect();
        by_recency.sort_by_key(|x| std::cmp::Reverse(x.1));
        let keep: BTreeSet<String> = by_recency.into_iter().take(300).map(|(k, _)| k).collect();
        state.wallets.retain(|k, _| keep.contains(k));
    }
    save_state(&cfg.state_path, &state)?;

    let mut ranked_cands: Vec<(&String, &XrplWalletStats)> = state.wallets.iter().collect();
    ranked_cands.sort_by(|a, b| {
        b.1.volume_usd
            .total_cmp(&a.1.volume_usd)
            .then_with(|| b.1.trade_count.cmp(&a.1.trade_count))
    });
    let candidates: Vec<Candidate> = ranked_cands
        .into_iter()
        .take(cfg.max_candidates)
        .map(|(addr, st)| Candidate {
            address: addr.clone(),
            chains: vec!["xrpl".to_string()],
            last_seen: st.last_seen,
            source: "pi17-xrpl".to_string(),
        })
        .collect();
    let elite_wallets = build_xrpl_elite_wallets(&state, 10);
    let mut candidates_added = 0usize;

    if !candidates.is_empty() {
        let ingest_url = format!(
            "{}/api/ops/indexer-failover",
            api_base.trim_end_matches('/')
        );
        let body = ingest_payload(
            &candidates,
            &elite_wallets,
            &server_state,
            validated_seq,
            ledgers_scanned,
            all_swaps.len(),
        );
        let resp = client
            .post(&ingest_url)
            .header("x-ops-secret", secret)
            .header("User-Agent", "alphamirror-failover/0.1")
            .json(&body)
            .send()?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().unwrap_or_default();
            return Err(anyhow!(
                "POST {} (xrpl) HTTP {}: {}",
                ingest_url,
                status,
                text
            ));
        }
        let val: Value = resp.json().unwrap_or(Value::Null);
        candidates_added = usize::try_from(
            val.get("candidatesAdded")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        )
        .context("XRPL candidatesAdded count overflow")?;
    }

    let mut mirror_signals_queued = 0usize;
    if !all_swaps.is_empty() {
        match fetch_active_xrpl_mirrors(client, api_base, secret) {
            Ok(mirrored) if !mirrored.is_empty() => {
                let matching: Vec<XrplSwapEvent> = all_swaps
                    .iter()
                    .filter(|ev| mirrored.contains(&ev.account))
                    .cloned()
                    .collect();
                if !matching.is_empty() {
                    mirror_signals_queued =
                        post_xrpl_mirror_signals(client, api_base, secret, &matching)?;
                }
            }
            Ok(_) => {}
            Err(err) => eprintln!("warn: failed to fetch active XRPL mirrors: {}", err),
        }
    }

    Ok(XrplSyncSummary {
        server_state,
        validated_seq,
        ledgers_scanned,
        swaps_found: all_swaps.len(),
        candidates_sent: candidates.len(),
        candidates_added,
        elite_sent: elite_wallets.len(),
        mirror_signals_queued,
        duration_ms: crate::elapsed_ms(started),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_xrpl_addresses() {
        assert!(is_valid_xrpl_address("rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"));
        assert!(is_valid_xrpl_address("rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv"));
        assert!(!is_valid_xrpl_address(
            "0x742d35Cc6634C0532925a3b844Bc454e4438f44e"
        ));
        assert!(!is_valid_xrpl_address("r0OIlBadChars123456789012345"));
        assert!(!is_valid_xrpl_address("rShort"));
    }

    #[test]
    fn bounds_ledger_range_strictly() {
        assert_eq!(
            compute_ledger_range(0, 109166726, 8),
            Some((109166719, 109166726))
        );
        assert_eq!(
            compute_ledger_range(109166724, 109166726, 8),
            Some((109166725, 109166726))
        );
        assert_eq!(compute_ledger_range(109166726, 109166726, 8), None);
        assert_eq!(
            compute_ledger_range(100, 109166726, 500),
            Some((109166717, 109166726))
        );
    }

    #[test]
    fn extracts_dex_and_amm_swaps_only() {
        let ledger = json!({
            "ledger": {
                "close_time": 800000000,
                "transactions": [
                    { "TransactionType": "OfferCreate", "Account": "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe", "hash": "AABBCCDDEEFF00112233445566778899", "TakerGets": "500000000", "TakerPays": { "currency": "USD", "value": "1100", "issuer": "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv" }, "metaData": { "TransactionResult": "tesSUCCESS" } },
                    { "TransactionType": "OfferCreate", "Account": "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv", "hash": "11112222333344445555666677778888", "TakerGets": "100000000", "metaData": { "TransactionResult": "tecUNFUNDED_OFFER" } },
                    { "TransactionType": "Payment", "Account": "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv", "hash": "99998888777766665555444433332222", "Amount": "10000000", "metaData": { "TransactionResult": "tesSUCCESS" } },
                    { "TransactionType": "AMMDeposit", "Account": "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv", "hash": "AAAABBBBCCCCDDDDEEEEFFFF00001111", "Amount": "200000000", "Amount2": { "currency": "USD", "value": "440", "issuer": "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe" }, "metaData": { "TransactionResult": "tesSUCCESS" } }
                ]
            }
        });
        let swaps = extract_xrpl_swaps_from_ledger(&ledger, 109166726, 2.2);
        assert_eq!(swaps.len(), 2);
        assert_eq!(swaps[0].tx_type, "OfferCreate");
        assert_eq!(swaps[1].tx_type, "AMMDeposit");
    }

    #[test]
    fn bounds_spam_iou_volumes_and_enforces_min_trades() {
        let ledger = json!({
            "ledger": {
                "close_time": 800000000,
                "transactions": [
                    {
                        "TransactionType": "OfferCreate",
                        "Account": "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe",
                        "hash": "SPAM1111222233334444555566667777",
                        "TakerGets": "10000000",
                        "TakerPays": { "currency": "USD", "value": "14100000000000000000000000", "issuer": "rSpamIssuer111111111111111111111" },
                        "metaData": { "TransactionResult": "tesSUCCESS" }
                    }
                ]
            }
        });
        let swaps = extract_xrpl_swaps_from_ledger(&ledger, 109166727, 2.2);
        assert_eq!(swaps.len(), 1);
        assert!(
            swaps[0].est_usd < 100.0,
            "expected XRP leg (~2), got {}",
            swaps[0].est_usd
        );

        let mut st = XrplState::default();
        st.wallets.insert(
            "rSmall111111111111111111111111111".into(),
            XrplWalletStats {
                trade_count: 4,
                volume_usd: 5000.0,
                last_seen: 1,
                last_ledger: 1,
                offer_creates: 4,
                amm_ops: 0,
                cross_payments: 0,
            },
        );
        st.wallets.insert(
            "rGood1111111111111111111111111111".into(),
            XrplWalletStats {
                trade_count: 10,
                volume_usd: 1.41e25,
                last_seen: 2,
                last_ledger: 2,
                offer_creates: 10,
                amm_ops: 0,
                cross_payments: 0,
            },
        );
        let elites = build_xrpl_elite_wallets(&st, 20);
        assert_eq!(elites.len(), 1);
        assert_eq!(elites[0]["scores"]["90d"]["volumeUsd"], 500_000.0);
    }

    const ACCOUNT: &str = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";

    #[test]
    fn parses_cross_currency_payments_and_rejects_invalid_accounts() {
        let ledger = json!({
            "close_time": 1000,
            "transactions": [
                {"Account":ACCOUNT, "TransactionType":"Payment", "hash":"ABCDEF0123",
                 "DeliverMax":{"currency":"USD","issuer":"rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B","value":"23.75"},
                 "Amount":"1000000","meta":{"TransactionResult":"tesSUCCESS"}},
                {"Account":ACCOUNT, "TransactionType":"Payment", "SendMax":{}, "Amount":"3000000",
                 "meta":{"TransactionResult":"tesSUCCESS"}},
                {"Account":"rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYf", "TransactionType":"AMMCreate",
                 "meta":{"TransactionResult":"tesSUCCESS"}},
                {"Account":ACCOUNT, "TransactionType":"OfferCreate"},
                null
            ]
        });
        let swaps = extract_xrpl_swaps_from_ledger(&ledger, 42, 2.0);
        assert_eq!(swaps.len(), 2);
        assert_eq!(swaps[0].tx_type, "CrossCurrencyPayment");
        assert_eq!(swaps[0].tx_hash, "ABCDEF0123");
        assert_eq!(swaps[0].timestamp, 946_685_800);
        assert_eq!(swaps[0].ledger_seq, 42);
        assert_eq!(swaps[0].est_usd, 23.75);
        assert_eq!(swaps[1].est_usd, 6.0);
        assert!(
            extract_xrpl_swaps_from_ledger(&json!({"ledger":{"transactions":{}}}), 42, 2.0)
                .is_empty()
        );
    }

    #[test]
    fn rejects_bad_amounts_and_caps_estimates() {
        for invalid in [
            Value::Null,
            json!("NaN"),
            json!("inf"),
            json!("-1"),
            json!({"value":"-5"}),
            json!({"value":"NaN"}),
        ] {
            assert_eq!(parse_amount_usd(&invalid, 2.0), 0.0);
        }
        assert_eq!(parse_amount_usd(&json!("1000000000000"), 2.0), 250_000.0);
        assert_eq!(
            parse_amount_usd(&json!({"value":"99999999","currency":"USD"}), 2.0),
            10_000.0
        );
        assert_eq!(sanitize_xrpl_volume(f64::NAN, 5), 0.0);
        assert_eq!(sanitize_xrpl_volume(1e25, u64::MAX), 50_000_000.0);
    }

    #[test]
    fn validates_rpc_envelopes() -> Result<()> {
        assert_eq!(
            parse_rpc_response(br#"{"result":{"ledger_index":42}}"#)?,
            json!({"ledger_index":42})
        );
        for invalid in [
            "bad json",
            "{}",
            r#"{"result":null}"#,
            r#"{"result":{"status":"error","error":"lgrNotFound"}}"#,
        ] {
            assert!(parse_rpc_response(invalid.as_bytes()).is_err());
        }
        Ok(())
    }

    #[test]
    fn ingest_preserves_candidate_fields_and_elite_windows() {
        let mut state = XrplState::default();
        state.wallets.insert(
            ACCOUNT.into(),
            XrplWalletStats {
                trade_count: 5,
                volume_usd: 200.125,
                offer_creates: 5,
                ..Default::default()
            },
        );
        let elite = build_xrpl_elite_wallets(&state, 1);
        let candidate = Candidate {
            address: ACCOUNT.into(),
            chains: vec!["xrpl".into()],
            last_seen: 100,
            source: "pi17-xrpl".into(),
        };
        let body = ingest_payload(&[candidate], &elite, "full", 42, 3, 5);
        assert_eq!(body["mode"], "xrpl");
        assert_eq!(body["mergeElite"], true);
        assert_eq!(body["reason"], "xrpl-validated-ledger-42");
        assert_eq!(
            body["stats"],
            json!({"serverState":"full","validatedLedgerSeq":42,"ledgersScanned":3,"swapsFound":5})
        );
        assert_eq!(
            body["candidates"],
            json!([{"address":ACCOUNT,"chains":["xrpl"],"lastSeen":100,"source":"pi17-xrpl"}])
        );
        for window in ["30d", "90d", "180d"] {
            assert_eq!(body["elite"]["byWindow"][window], body["elite"]["wallets"]);
            let score = &body["elite"]["wallets"][0]["scores"][window];
            assert_eq!(score["wallet"], ACCOUNT);
            assert_eq!(score["window"], window);
            assert_eq!(score["tradeCount"], 5);
            assert_eq!(score["volumeUsd"], 200.13);
        }
    }
}
