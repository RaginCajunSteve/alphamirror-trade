use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// ERC-20 Transfer(address indexed from, address indexed to, uint256 value)
pub const ERC20_TRANSFER_TOPIC: &str =
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/// Uniswap V2 / forks Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)
pub const UNISWAP_V2_SWAP_TOPIC: &str =
    "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";

/// Uniswap V3 / forks Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)
pub const UNISWAP_V3_SWAP_TOPIC: &str =
    "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

pub fn watched_topic0_list() -> Vec<&'static str> {
    vec![
        ERC20_TRANSFER_TOPIC,
        UNISWAP_V2_SWAP_TOPIC,
        UNISWAP_V3_SWAP_TOPIC,
    ]
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcLog {
    #[serde(default)]
    pub address: String,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(default)]
    pub transaction_hash: Option<String>,
    #[serde(default)]
    pub block_number: Option<String>,
    #[serde(default)]
    pub log_index: Option<String>,
    #[serde(default)]
    pub removed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MatchedEvent {
    pub tx_hash: String,
    pub from_address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_address: Option<String>,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub log_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_number: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatcherWebhookPayload {
    pub id: String,
    pub chain: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_number: Option<u64>,
    pub events: Vec<MatchedEvent>,
}

pub fn normalize_hex_address(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 42
        && trimmed.starts_with("0x")
        && trimmed[2..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        Some(trimmed)
    } else {
        None
    }
}

pub fn normalize_tx_hash(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 66
        && trimmed.starts_with("0x")
        && trimmed[2..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        Some(trimmed)
    } else {
        None
    }
}

pub fn parse_hex_u64(raw: &str) -> Option<u64> {
    let stripped = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))?;
    if stripped.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(stripped, 16).ok()
}

/// Extracts a 20-byte EVM address from a 32-byte indexed log topic.
pub fn extract_topic_address(topic: &str) -> Option<String> {
    let trimmed = topic.trim().to_ascii_lowercase();
    if trimmed.len() != 66
        || !trimmed.starts_with("0x")
        || !trimmed[2..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    Some(format!("0x{}", &trimmed[26..]))
}

/// Matches a raw EVM log against the chain's active alpha-wallet watchlist.
///
/// Only outgoing / initiated activity from a watched alpha wallet is emitted
/// (ERC-20 Transfer `from`, or Uniswap V2/V3 Swap `sender` / `recipient` when
/// it matches a watched wallet — for swaps, routers are often `sender` while the
/// trader is `to`/`recipient`, so we normalize `from_address` to the matched
/// alpha wallet).
pub fn match_log_against_watchlist(
    log: &RpcLog,
    watchlist: &HashSet<String>,
) -> Option<MatchedEvent> {
    if log.removed.unwrap_or(false) || watchlist.is_empty() {
        return None;
    }
    let topic0 = log.topics.first()?.trim().to_ascii_lowercase();
    let tx_hash = normalize_tx_hash(log.transaction_hash.as_deref()?)?;
    let emitter = normalize_hex_address(&log.address);
    let block_number = log.block_number.as_deref().and_then(parse_hex_u64);
    let log_index = log.log_index.as_deref().and_then(parse_hex_u64);

    if topic0 == ERC20_TRANSFER_TOPIC {
        let from = extract_topic_address(log.topics.get(1)?)?;
        let to = log.topics.get(2).and_then(|t| extract_topic_address(t));
        if !watchlist.contains(&from) {
            return None;
        }
        return Some(MatchedEvent {
            tx_hash,
            from_address: from,
            to_address: to,
            token_address: emitter,
            category: "token".to_string(),
            log_index,
            block_number,
        });
    }

    if topic0 == UNISWAP_V2_SWAP_TOPIC || topic0 == UNISWAP_V3_SWAP_TOPIC {
        let sender = log.topics.get(1).and_then(|t| extract_topic_address(t));
        let recipient = log.topics.get(2).and_then(|t| extract_topic_address(t));
        let matched_alpha = sender
            .as_ref()
            .filter(|a| watchlist.contains(*a))
            .or_else(|| recipient.as_ref().filter(|a| watchlist.contains(*a)))?
            .clone();
        let counterparty = if sender.as_deref() == Some(matched_alpha.as_str()) {
            recipient
        } else {
            sender
        };
        return Some(MatchedEvent {
            tx_hash,
            from_address: matched_alpha,
            to_address: counterparty.or(emitter),
            token_address: None,
            category: "swap".to_string(),
            log_index,
            block_number,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pad_addr(addr: &str) -> String {
        format!("0x000000000000000000000000{}", &addr[2..])
    }

    #[test]
    fn extracts_address_from_32_byte_topic() {
        let addr = "0x1111111111111111111111111111111111111111";
        assert_eq!(
            extract_topic_address(&pad_addr(addr)).as_deref(),
            Some(addr)
        );
        assert_eq!(extract_topic_address("0x1234"), None);
    }

    #[test]
    fn matches_erc20_transfer_from_watched_wallet() {
        let alpha = "0x1111111111111111111111111111111111111111";
        let pool = "0x2222222222222222222222222222222222222222";
        let usdc = "0x0b2c639c533813f4aa9d7837caf62653d097ff85";
        let tx = format!("0x{}", "a".repeat(64));
        let mut wl = HashSet::new();
        wl.insert(alpha.to_string());

        let log = RpcLog {
            address: usdc.to_string(),
            topics: vec![
                ERC20_TRANSFER_TOPIC.to_string(),
                pad_addr(alpha),
                pad_addr(pool),
            ],
            transaction_hash: Some(tx.clone()),
            block_number: Some("0x10".to_string()),
            log_index: Some("0x2".to_string()),
            removed: Some(false),
        };

        let matched = match_log_against_watchlist(&log, &wl).expect("should match");
        assert_eq!(matched.tx_hash, tx);
        assert_eq!(matched.from_address, alpha);
        assert_eq!(matched.to_address.as_deref(), Some(pool));
        assert_eq!(matched.token_address.as_deref(), Some(usdc));
        assert_eq!(matched.category, "token");
        assert_eq!(matched.block_number, Some(16));
        assert_eq!(matched.log_index, Some(2));
    }

    #[test]
    fn ignores_incoming_only_erc20_transfer_and_removed_logs() {
        let alpha = "0x1111111111111111111111111111111111111111";
        let other = "0x3333333333333333333333333333333333333333";
        let tx = format!("0x{}", "b".repeat(64));
        let mut wl = HashSet::new();
        wl.insert(alpha.to_string());

        // Incoming transfer (other -> alpha) is ignored to avoid spam/dust triggers
        let incoming = RpcLog {
            address: "0x0b2c639c533813f4aa9d7837caf62653d097ff85".to_string(),
            topics: vec![
                ERC20_TRANSFER_TOPIC.to_string(),
                pad_addr(other),
                pad_addr(alpha),
            ],
            transaction_hash: Some(tx.clone()),
            block_number: Some("0x10".to_string()),
            log_index: Some("0x1".to_string()),
            removed: Some(false),
        };
        assert!(match_log_against_watchlist(&incoming, &wl).is_none());

        // Removed (reorged) log is ignored
        let removed = RpcLog {
            address: "0x0b2c639c533813f4aa9d7837caf62653d097ff85".to_string(),
            topics: vec![
                ERC20_TRANSFER_TOPIC.to_string(),
                pad_addr(alpha),
                pad_addr(other),
            ],
            transaction_hash: Some(tx),
            block_number: Some("0x10".to_string()),
            log_index: Some("0x1".to_string()),
            removed: Some(true),
        };
        assert!(match_log_against_watchlist(&removed, &wl).is_none());
    }

    #[test]
    fn matches_uniswap_v3_swap_when_alpha_is_recipient_via_router() {
        let alpha = "0x1111111111111111111111111111111111111111";
        let router = "0x4444444444444444444444444444444444444444";
        let pool = "0x5555555555555555555555555555555555555555";
        let tx = format!("0x{}", "c".repeat(64));
        let mut wl = HashSet::new();
        wl.insert(alpha.to_string());

        let log = RpcLog {
            address: pool.to_string(),
            topics: vec![
                UNISWAP_V3_SWAP_TOPIC.to_string(),
                pad_addr(router),
                pad_addr(alpha),
            ],
            transaction_hash: Some(tx.clone()),
            block_number: Some("0x20".to_string()),
            log_index: Some("0x5".to_string()),
            removed: None,
        };

        let matched = match_log_against_watchlist(&log, &wl).expect("should match swap");
        assert_eq!(matched.from_address, alpha);
        assert_eq!(matched.to_address.as_deref(), Some(router));
        assert_eq!(matched.category, "swap");
        assert_eq!(matched.token_address, None);
    }

    #[test]
    fn serializes_webhook_payload_in_camel_case() {
        let payload = WatcherWebhookPayload {
            id: "opt-16-1".to_string(),
            chain: "optimism".to_string(),
            block_number: Some(16),
            events: vec![MatchedEvent {
                tx_hash: format!("0x{}", "a".repeat(64)),
                from_address: "0x1111111111111111111111111111111111111111".to_string(),
                to_address: None,
                token_address: Some("0x0b2c639c533813f4aa9d7837caf62653d097ff85".to_string()),
                category: "token".to_string(),
                log_index: Some(2),
                block_number: Some(16),
            }],
        };
        let json = serde_json::to_string(&payload).expect("serialize");
        assert!(json.contains(r#""txHash""#));
        assert!(json.contains(r#""fromAddress""#));
        assert!(json.contains(r#""tokenAddress""#));
        assert!(json.contains(r#""blockNumber":16"#));
        assert!(!json.contains("toAddress"));
    }
}
