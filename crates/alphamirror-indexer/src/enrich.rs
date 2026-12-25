use crate::{elapsed_ms, pad_evm_topic, parse_hex_u64};
use anyhow::{Context, Result, anyhow};
use reqwest::blocking::Client;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

const TRANSFER_TOPIC: &str = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const UNISWAP_V3_SWAP_TOPIC: &str =
    "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const LOOKBACK_BLOCKS: u64 = 45;

fn rpcs_for_chain(chain: &str) -> &'static [&'static str] {
    match chain {
        "ethereum" => &["https://eth.drpc.org", "https://1rpc.io/eth"],
        "base" => &["https://base.drpc.org", "https://1rpc.io/base"],
        "arbitrum" => &[
            "https://arb1.arbitrum.io/rpc",
            "https://arbitrum.drpc.org",
            "https://1rpc.io/arb",
        ],
        "optimism" => &["https://mainnet.optimism.io", "https://optimism.drpc.org"],
        "bsc" => &["https://1rpc.io/bnb", "https://bsc.drpc.org"],
        "avalanche" => &[
            "https://api.avax.network/ext/bc/C/rpc",
            "https://1rpc.io/avax/c",
            "https://avalanche.drpc.org",
        ],
        "polygon" => &["https://polygon.drpc.org", "https://1rpc.io/matic"],
        "blast" => &["https://blast.api.pocket.network"],
        "scroll" => &["https://rpc.scroll.io", "https://1rpc.io/scroll"],
        "linea" => &["https://rpc.linea.build", "https://1rpc.io/linea"],
        "unichain" => &["https://mainnet.unichain.org"],
        _ => &[],
    }
}

fn fetch_block_number(client: &Client, chain: &str) -> Result<u64> {
    let mut last_err = anyhow!("no RPC configured for {}", chain);
    for url in rpcs_for_chain(chain) {
        let body = json!({"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]});
        match client
            .post(*url)
            .header("User-Agent", "alphamirror-failover/0.1")
            .json(&body)
            .send()
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(val) = resp.json::<Value>()
                    && let Some(n) = val.get("result").and_then(parse_hex_u64)
                {
                    return Ok(n);
                }
                last_err = anyhow!("invalid block number from {}", url);
            }
            Ok(resp) => last_err = anyhow!("HTTP {} from {}", resp.status(), url),
            Err(e) => last_err = anyhow!("{}", e),
        }
    }
    Err(last_err)
}

#[derive(Debug, PartialEq)]
struct ChainCounts {
    tx_count: Option<u64>,
    transfers: u64,
    swaps: u64,
    blocks_scanned: u64,
}

fn parse_batch(batch: &[Value], blocks_scanned: u64) -> Result<ChainCounts> {
    // JSON-RPC batches can return responses in any order.
    let response = |id| {
        batch
            .iter()
            .rev()
            .find(|item| item.get("id").and_then(Value::as_u64) == Some(id))
    };
    let logs = |id| -> Result<&Vec<Value>> {
        let item = response(id).context("missing getLogs response")?;
        if let Some(msg) = item.pointer("/error/message").and_then(Value::as_str) {
            return Err(anyhow!("{msg}"));
        }
        item.get("result")
            .and_then(Value::as_array)
            .context("missing getLogs result")
    };
    let transfers = logs(2)?;
    let swaps = logs(3)?;
    let mut seen = BTreeSet::new();
    for log in swaps {
        if let Some(hash) = log.get("transactionHash").and_then(Value::as_str) {
            seen.insert((hash, log.get("logIndex").map(Value::to_string)));
        }
    }
    Ok(ChainCounts {
        tx_count: response(1)
            .and_then(|v| v.get("result"))
            .and_then(parse_hex_u64),
        transfers: u64::try_from(transfers.len())?,
        swaps: u64::try_from(seen.len())?,
        blocks_scanned,
    })
}

fn enrich_single_chain(
    client: &Client,
    address: &str,
    padded: &str,
    chain: &str,
    latest: u64,
) -> Result<ChainCounts> {
    let to_block = latest.saturating_sub(2);
    let from_block = to_block.saturating_sub(LOOKBACK_BLOCKS);
    let from_hex = format!("0x{:x}", from_block);
    let to_hex = format!("0x{:x}", to_block);

    let batch = json!([
        {"jsonrpc":"2.0","id":1,"method":"eth_getTransactionCount","params":[address, "latest"]},
        {"jsonrpc":"2.0","id":2,"method":"eth_getLogs","params":[{"fromBlock":from_hex,"toBlock":to_hex,"topics":[TRANSFER_TOPIC, padded]}]},
        {"jsonrpc":"2.0","id":3,"method":"eth_getLogs","params":[{"fromBlock":from_hex,"toBlock":to_hex,"topics":[UNISWAP_V3_SWAP_TOPIC, Value::Null, padded]}]}
    ]);

    let urls = rpcs_for_chain(chain);
    let mut last_err = "no rpc configured".to_string();

    for url in urls {
        let resp = match client
            .post(*url)
            .header("User-Agent", "alphamirror-failover/0.1")
            .json(&batch)
            .send()
        {
            Ok(r) => r,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };
        if !resp.status().is_success() {
            let code = resp.status().as_u16();
            last_err = format!("HTTP {}", code);
            if code == 429 {
                std::thread::sleep(Duration::from_millis(300));
            }
            continue;
        }
        let arr: Vec<Value> = match resp.json() {
            Ok(a) => a,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };

        match parse_batch(&arr, to_block.saturating_sub(from_block)) {
            Ok(counts) => return Ok(counts),
            Err(err) => last_err = err.to_string(),
        }
    }
    Err(anyhow!("{chain}: {last_err}"))
}

struct Target<'a> {
    address: &'a str,
    padded: String,
    chains: Vec<&'a str>,
}

fn parse_targets(lb: &Value) -> Result<Vec<Target<'_>>> {
    let wallets = lb
        .get("wallets")
        .and_then(Value::as_array)
        .context("missing wallets array in leaderboard")?;
    Ok(wallets
        .iter()
        .filter_map(|wallet| {
            let address = wallet.get("address")?.as_str()?.trim();
            let padded = pad_evm_topic(address)?;
            let chains: Vec<_> = wallet
                .get("chainsActive")?
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .filter(|chain| !matches!(*chain, "xrpl" | "solana"))
                .collect();
            (!chains.is_empty()).then_some(Target {
                address,
                padded,
                chains,
            })
        })
        .collect())
}

fn wallet_enrichment(
    target: &Target<'_>,
    mut fetch: impl FnMut(&str) -> Result<ChainCounts>,
) -> Result<Value> {
    let mut activities = Vec::new();
    let mut swap_activities = Vec::new();
    let mut total_tx = 0u64;
    let mut total_transfers = 0u64;
    let mut total_swaps = 0u64;

    for &chain in &target.chains {
        let counts = fetch(chain)?;
        activities.push(json!({"chain": chain, "txCount": counts.tx_count}));
        swap_activities.push(json!({
            "chain": chain,
            "recentTransfers": counts.transfers,
            "dexSwaps": counts.swaps,
            "blocksScanned": counts.blocks_scanned,
        }));
        total_tx = total_tx
            .checked_add(counts.tx_count.unwrap_or(0))
            .context("transaction count overflow")?;
        total_transfers = total_transfers
            .checked_add(counts.transfers)
            .context("transfer count overflow")?;
        total_swaps = total_swaps
            .checked_add(counts.swaps)
            .context("swap count overflow")?;
    }

    Ok(json!({
        "address": target.address,
        "chains": target.chains,
        "enrichment": {
            "address": target.address,
            "activity": activities,
            "swapActivity": swap_activities,
            "totalTxCount": total_tx,
            "recentTransferCount": total_transfers,
            "dexSwapCount": total_swaps,
            "live": true,
            "swapErrors": []
        }
    }))
}

fn ingest_payload(enrichments: &[Value], targets: usize, duration_ms: u64) -> Value {
    json!({
        "mode": "discovery",
        "reason": "pi17-evm-enrichment",
        "enrichments": enrichments,
        "stats": {
            "evmTargets": targets,
            "evmClean": enrichments.len(),
            "durationMs": duration_ms
        }
    })
}

pub fn run_evm_enrichment(
    client: &Client,
    api_base: &str,
    secret: &str,
) -> Result<(usize, usize, u64)> {
    let started = Instant::now();
    let lb_url = format!(
        "{}/api/leaderboard?window=90d",
        api_base.trim_end_matches('/')
    );
    let resp = client
        .get(&lb_url)
        .header("User-Agent", "Mozilla/5.0")
        .send()
        .with_context(|| format!("GET {} failed", lb_url))?;
    if !resp.status().is_success() {
        return Err(anyhow!("GET {} returned HTTP {}", lb_url, resp.status()));
    }
    let lb: Value = resp.json().context("failed to decode leaderboard JSON")?;
    let targets = parse_targets(&lb)?;
    let chains_needed: BTreeSet<_> = targets
        .iter()
        .flat_map(|t| t.chains.iter().copied())
        .collect();
    let mut latest_blocks = BTreeMap::new();
    for chain in chains_needed {
        if let Ok(bn) = fetch_block_number(client, chain) {
            latest_blocks.insert(chain, bn);
        }
    }

    let mut enrichments = Vec::new();
    for target in &targets {
        // Only publish wallets with complete log data for every active chain.
        if let Ok(enrichment) = wallet_enrichment(target, |chain| {
            let &latest = latest_blocks
                .get(chain)
                .context("blockNumber unavailable")?;
            enrich_single_chain(client, target.address, &target.padded, chain, latest)
        }) {
            enrichments.push(enrichment);
        }
        std::thread::sleep(Duration::from_millis(80));
    }

    if !enrichments.is_empty() {
        let post_url = format!(
            "{}/api/ops/indexer-failover",
            api_base.trim_end_matches('/')
        );
        let payload = ingest_payload(&enrichments, targets.len(), elapsed_ms(started));
        let post_resp = client
            .post(&post_url)
            .header("x-ops-secret", secret)
            .header("User-Agent", "alphamirror-failover/0.1")
            .json(&payload)
            .send()
            .with_context(|| format!("POST {} failed", post_url))?;
        if !post_resp.status().is_success() {
            let status = post_resp.status();
            let text = post_resp.text().unwrap_or_default();
            return Err(anyhow!("POST {} HTTP {}: {}", post_url, status, text));
        }
    }

    Ok((targets.len(), enrichments.len(), elapsed_ms(started)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDRESS: &str = "0xAbcdef0123456789abcdef0123456789abcdef01";

    #[test]
    fn leaderboard_filters_invalid_addresses_and_non_evm_entries() -> Result<()> {
        let lb = json!({"wallets":[
            {"address":ADDRESS,"chainsActive":["xrpl", "base", null, "solana"]},
            {"address":ADDRESS,"chainsActive":["xrpl"]},
            {"address":"0xzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz","chainsActive":["base"]},
            {"address":ADDRESS}, {}
        ]});
        let targets = parse_targets(&lb)?;
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].address, ADDRESS);
        assert_eq!(targets[0].chains, ["base"]);
        assert_eq!(
            targets[0].padded,
            "0x000000000000000000000000abcdef0123456789abcdef0123456789abcdef01"
        );
        assert!(parse_targets(&json!({"wallets":{}})).is_err());
        Ok(())
    }

    #[test]
    fn unordered_batch_counts_distinct_swap_logs() -> Result<()> {
        let counts = parse_batch(
            &[
                json!({"id":3,"result":[
                    {"transactionHash":"a","logIndex":"0x0"},
                    {"transactionHash":"a","logIndex":"0x0"},
                    {"transactionHash":"a","logIndex":"0x1"},
                    {"transactionHash":"b","logIndex":"0x0"},
                    {"logIndex":"0x0"}
                ]}),
                json!({"id":1,"result":"0x2a"}),
                json!({"id":2,"result":[{},{}]}),
            ],
            45,
        )?;
        assert_eq!(
            counts,
            ChainCounts {
                tx_count: Some(42),
                transfers: 2,
                swaps: 3,
                blocks_scanned: 45
            }
        );
        Ok(())
    }

    #[test]
    fn invalid_nonce_allowed_but_missing_or_failed_logs_require_retry() -> Result<()> {
        let mut batch = vec![json!({"id":1,"result":"0xgg"}), json!({"id":2,"result":[]})];
        assert!(parse_batch(&batch, 1).is_err());
        batch.push(json!({"id":3,"error":{"message":"rate limited"}}));
        assert_eq!(
            parse_batch(&batch, 1).unwrap_err().to_string(),
            "rate limited"
        );
        batch[2] = json!({"id":3,"result":null});
        assert!(parse_batch(&batch, 1).is_err());
        batch[2] = json!({"id":3,"result":[]});
        assert_eq!(parse_batch(&batch, 1)?.tx_count, None);
        Ok(())
    }

    #[test]
    fn ingest_includes_only_complete_wallets_and_sums_chains() -> Result<()> {
        let lb = json!({"wallets":[{"address":ADDRESS,"chainsActive":["base","bsc"]}]});
        let targets = parse_targets(&lb)?;
        let target = &targets[0];
        let fetch = |chain: &str| {
            Ok(ChainCounts {
                tx_count: (chain == "base").then_some(42),
                transfers: 2,
                swaps: 1,
                blocks_scanned: 45,
            })
        };
        assert!(
            wallet_enrichment(target, |chain| if chain == "bsc" {
                Err(anyhow!("missing logs"))
            } else {
                fetch(chain)
            })
            .is_err()
        );
        let row = wallet_enrichment(target, fetch)?;
        assert_eq!(
            ingest_payload(&[row], 2, 100),
            json!({
                "mode":"discovery","reason":"pi17-evm-enrichment",
                "stats":{"evmTargets":2,"evmClean":1,"durationMs":100},
                "enrichments":[{
                    "address":ADDRESS,"chains":["base","bsc"],
                    "enrichment":{
                        "address":ADDRESS,"live":true,"swapErrors":[],
                        "activity":[{"chain":"base","txCount":42},{"chain":"bsc","txCount":null}],
                        "swapActivity":[
                            {"chain":"base","recentTransfers":2,"dexSwaps":1,"blocksScanned":45},
                            {"chain":"bsc","recentTransfers":2,"dexSwaps":1,"blocksScanned":45}
                        ],
                        "totalTxCount":42,"recentTransferCount":4,"dexSwapCount":2
                    }
                }]
            })
        );
        Ok(())
    }
}
