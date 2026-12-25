//! USD-denominated FIFO matching, mirroring workers/indexer/score-wallet.mjs.
use chrono::DateTime;
use serde::{Deserialize, Deserializer, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, VecDeque};
use thiserror::Error;

pub const WINDOW_DAYS: [(&str, u32); 3] = [("30d", 30), ("90d", 90), ("180d", 180)];
const DAY: i64 = 86_400;
const MIN_TRADE_USD: f64 = 8.;
const DUST: f64 = 0.0001;

#[derive(Debug, Error)]
pub enum ScoreError {
    #[error("invalid integer token amount")]
    InvalidAmount,
    #[error("timestamp outside supported UTC range")]
    InvalidTimestamp,
    #[error("too many closed trades")]
    TradeCountOverflow,
}

// Etherscan returns numeric fields as strings. RPC adapters also supply numbers.
fn numeric_text<'de, D: Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    match serde_json::Value::deserialize(de)? {
        serde_json::Value::String(text) => Ok(Some(text)),
        serde_json::Value::Number(number) => Ok(Some(match number.as_f64() {
            Some(n) if number.is_f64() && n.fract() == 0. => format!("{n:.0}"),
            _ => number.to_string(),
        })),
        serde_json::Value::Null => Ok(None),
        _ => Err(serde::de::Error::custom(
            "expected number or numeric string",
        )),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Transfer {
    pub from: Option<String>,
    pub to: Option<String>,
    pub chain: Option<String>,
    pub token_symbol: Option<String>,
    pub contract_address: Option<String>,
    #[serde(deserialize_with = "numeric_text")]
    pub time_stamp: Option<String>,
    #[serde(deserialize_with = "numeric_text")]
    pub value: Option<String>,
    #[serde(deserialize_with = "numeric_text")]
    pub token_decimal: Option<String>,
    #[serde(deserialize_with = "numeric_text")]
    pub price_usd: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Score {
    pub wallet: String,
    pub window: Option<String>,
    pub roi: f64,
    pub max_drawdown: f64,
    pub risk_adj_roi: f64,
    pub win_rate: f64,
    pub avg_winner_gain: f64,
    pub percentile: u32,
    pub trade_count: u32,
    pub volume_usd: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosedTrade {
    pub pnl_usd: f64,
    pub pnl_pct: f64,
    pub hold_days: f64,
    pub cost_usd: f64,
    pub sell_usd: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EquityPoint {
    pub date: String,
    pub cumulative_pnl_pct: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowResult {
    #[serde(flatten)]
    pub score: Score,
    pub window_days: u32,
    pub equity_curve: Vec<EquityPoint>,
    pub closed_trades: Vec<ClosedTrade>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalletResult<'a> {
    pub scores: BTreeMap<String, Score>,
    pub equity_curve: BTreeMap<&'static str, Vec<EquityPoint>>,
    pub chains_active: Vec<&'a str>,
    pub closed_trades90d: Vec<ClosedTrade>,
}

fn lowercase(text: &str) -> Cow<'_, str> {
    if text.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(text.to_ascii_lowercase())
    } else {
        Cow::Borrowed(text)
    }
}

fn contract_kind(contract: &str) -> &'static str {
    // Scroll's mixed-case stable address in the JS table never matches
    // the normalized lookup key. Keep that behavior until both ports change.
    match lowercase(contract).as_ref() {
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
        | "0xdac17f958d2ee523a2206206994597c13d831ec7"
        | "0x6b175474e89094c44da98b954eedeac495271d0f"
        | "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
        | "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca"
        | "0x50c5725949a6f0c72e6c4a641f24049a917db0cb"
        | "0xaf88d065e77c8cc2239327c5edb3a432268e5831"
        | "0xff970a61a04b1ca14834a43f5de4533ebddb5cc8"
        | "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359"
        | "0x2791bca1f2de4661ed88a30c99a7a9449aa84174"
        | "0x176211869ca2b568f2a7d4ee941e073a821ee1ff"
        | "0x0b2c639c533813f4aa9d7837caf62653d097ff85"
        | "0x7f5c764cbc14f9669b88837ca1490cca17c31607"
        | "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"
        | "0x55d398326f99059ff775485246999027b3197955"
        | "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e"
        | "0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7" => "stable",
        "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"
        | "0x4200000000000000000000000000000000000006"
        | "0x7ceb23fd6bc0add59e62ac25578270cff1b9f619"
        | "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f"
        | "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"
        | "0x49d5c2bdffac6ce2bfdb0a09eb45dcbead8a169c"
        | "0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7"
        | "0x5300000000000000000000000000000000000004" => "weth",
        "0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f"
        | "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"
        | "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599" => "wbtc",
        _ => "",
    }
}

// Parse decimal integer strings directly to the nearest f64, including uint256
// amounts too large for u128. Reject decimal fractions as BigInt does.
fn raw_amount(value: &str) -> Result<f64, ScoreError> {
    let raw = value.trim();
    if raw.is_empty() {
        return Ok(0.);
    }
    for (prefix, bits) in [("0x", 4), ("0b", 1), ("0o", 3)] {
        if let Some((head, digits)) = raw.split_at_checked(2)
            && head.eq_ignore_ascii_case(prefix)
        {
            return prefixed_amount(digits, bits);
        }
    }
    let digits = raw.strip_prefix(['-', '+']).unwrap_or(raw);
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ScoreError::InvalidAmount);
    }
    raw.parse().map_err(|_| ScoreError::InvalidAmount)
}

// BigInt accepts binary, octal and hex, including full-width RPC quantities.
// Round once to nearest, ties to even, after collecting 53 significant bits.
fn prefixed_amount(digits: &str, bits: u32) -> Result<f64, ScoreError> {
    if digits.is_empty() {
        return Err(ScoreError::InvalidAmount);
    }
    let mut mantissa = 0_f64;
    let mut shift = 0_i32;
    let (mut guard, mut sticky) = (false, false);
    for c in digits.chars() {
        let digit = c.to_digit(1 << bits).ok_or(ScoreError::InvalidAmount)?;
        for pos in (0..bits).rev() {
            let bit = (digit >> pos) & 1;
            if mantissa < 2_f64.powi(52) {
                mantissa = mantissa * 2. + f64::from(bit);
            } else {
                if shift == 0 {
                    guard = bit == 1;
                } else {
                    sticky |= bit == 1;
                }
                shift = shift.saturating_add(1);
            }
        }
    }
    if guard && (sticky || mantissa % 2. != 0.) {
        mantissa += 1.;
    }
    Ok(mantissa * 2_f64.powi(shift))
}

pub fn transfer_usd_estimate(tx: &Transfer) -> Result<f64, ScoreError> {
    let solana = tx.chain.as_deref() == Some("solana");
    let decimals = match tx.token_decimal.as_deref() {
        None if solana => 9.,
        None => 18.,
        Some(s) if s.trim().is_empty() => 0.,
        Some(s) => s.trim().parse().unwrap_or(f64::NAN),
    };
    let amount = raw_amount(tx.value.as_deref().unwrap_or("0"))? / 10_f64.powf(decimals);
    if amount <= 0. {
        return Ok(0.);
    }
    if let Some(price) = tx
        .price_usd
        .as_deref()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|p| p.is_finite() && *p > 0.)
    {
        return Ok(amount * price);
    }
    let contract = tx.contract_address.as_deref().unwrap_or_default();
    let kind = contract_kind(contract);
    let sym = tx.token_symbol.as_deref().unwrap_or_default();
    let symbol_is = |symbols: &[&str]| symbols.iter().any(|s| sym.eq_ignore_ascii_case(s));
    if kind == "stable"
        || matches!(
            contract,
            "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
                | "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
        )
        || symbol_is(&[
            "USDC", "USDT", "DAI", "USDBC", "USDC.E", "USD+", "LUSD", "FRAX", "CRVUSD", "USDE",
        ])
    {
        Ok(amount)
    } else if solana || sym.eq_ignore_ascii_case("SOL") {
        Ok(0.)
    } else if kind == "weth" || symbol_is(&["WETH", "ETH"]) {
        Ok(amount * 3_500.)
    } else if kind == "wbtc" || symbol_is(&["WBTC", "BTC"]) {
        Ok(amount * 100_000.)
    } else {
        Ok(0.)
    }
}

pub fn infer_chains(transfers: &[Transfer]) -> Vec<&str> {
    let mut chains = Vec::new();
    for chain in transfers.iter().filter_map(|t| t.chain.as_deref()) {
        if !chain.is_empty() && !chains.contains(&chain) {
            chains.push(chain);
        }
    }
    chains
}

struct Entry<'a> {
    ts: i64,
    token: Cow<'a, str>,
    usd: f64,
    incoming: bool,
    outgoing: bool,
}

// Price and normalize once, then replay the appropriate sorted suffix per window.
fn prepare<'a>(
    address: &str,
    transfers: &'a [Transfer],
    cutoff: i64,
) -> Result<Vec<Entry<'a>>, ScoreError> {
    let mut entries = Vec::new();
    for tx in transfers {
        let Some(ts) = tx
            .time_stamp
            .as_deref()
            .and_then(|s| s.trim().parse::<i64>().ok())
            .filter(|&ts| ts >= cutoff)
        else {
            continue;
        };
        let token = tx
            .contract_address
            .as_deref()
            .filter(|s| !s.is_empty())
            .or_else(|| tx.token_symbol.as_deref().filter(|s| !s.is_empty()))
            .unwrap_or("unknown");
        entries.push(Entry {
            ts,
            token: lowercase(token),
            usd: transfer_usd_estimate(tx)?,
            incoming: tx
                .to
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case(address)),
            outgoing: tx
                .from
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case(address)),
        });
    }
    entries.sort_by_key(|e| e.ts);
    Ok(entries)
}

fn date(ts: i64) -> Result<String, ScoreError> {
    Ok(DateTime::from_timestamp(ts, 0)
        .ok_or(ScoreError::InvalidTimestamp)?
        .date_naive()
        .to_string())
}

fn cutoff(days: u32, now_sec: i64) -> Result<i64, ScoreError> {
    now_sec
        .checked_sub(i64::from(days) * DAY)
        .ok_or(ScoreError::InvalidTimestamp)
}

fn score_window(
    address: &str,
    entries: &[Entry<'_>],
    window_days: u32,
    start: i64,
) -> Result<WindowResult, ScoreError> {
    let mut score = Score {
        wallet: address.into(),
        max_drawdown: 0.01,
        window: entries.is_empty().then(|| format!("{window_days}d")),
        ..Score::default()
    };
    let mut lots: HashMap<&str, VecDeque<(f64, i64)>> = HashMap::new();
    let mut closed_trades = vec![];
    let mut equity_curve = vec![];
    if !entries.is_empty() {
        equity_curve.push(EquityPoint {
            date: date(start)?,
            cumulative_pnl_pct: 0.,
        });
    }
    let (mut deployed, mut cumulative, mut peak) = (0., 0., 1_f64);
    let mut winners = 0.;
    for entry in entries {
        let Entry { ts, usd, .. } = *entry;
        if usd <= 0. {
            continue;
        }
        if entry.incoming {
            score.volume_usd += usd;
            deployed += usd;
            lots.entry(&entry.token).or_default().push_back((usd, ts));
            continue;
        }
        if !entry.outgoing {
            continue;
        }
        score.volume_usd += usd;
        let Some(stack) = lots.get_mut(entry.token.as_ref()) else {
            continue;
        };
        let (mut remaining, mut cost_usd, mut buy_ts) = (usd, 0., ts);
        while remaining > DUST {
            let Some((lot, purchased)) = stack.front_mut() else {
                break;
            };
            let matched = remaining.min(*lot);
            cost_usd += matched;
            buy_ts = *purchased;
            *lot -= matched;
            remaining -= matched;
            if *lot <= DUST {
                stack.pop_front();
            }
        }
        if cost_usd < MIN_TRADE_USD || usd < MIN_TRADE_USD {
            continue;
        }

        let pnl_usd = usd - cost_usd;
        let pnl_pct = pnl_usd / cost_usd;
        let elapsed = ts
            .checked_sub(buy_ts)
            .and_then(chrono::TimeDelta::try_seconds)
            .ok_or(ScoreError::InvalidTimestamp)?;
        let hold_days = (elapsed.as_seconds_f64() / 86_400.).max(0.1);
        closed_trades.push(ClosedTrade {
            pnl_usd,
            pnl_pct,
            hold_days,
            cost_usd,
            sell_usd: usd,
        });
        if pnl_usd > 0. {
            winners += 1.;
            score.avg_winner_gain += pnl_pct;
        }
        cumulative += pnl_usd;
        let cumulative_pnl_pct = if deployed > 0. {
            cumulative / deployed
        } else {
            0.
        };
        equity_curve.push(EquityPoint {
            date: date(ts)?,
            cumulative_pnl_pct,
        });
        let equity = 1. + cumulative_pnl_pct;
        if equity.is_finite() {
            peak = peak.max(equity);
            score.max_drawdown = score.max_drawdown.max((peak - equity) / peak).min(1.);
        }
    }

    score.trade_count =
        u32::try_from(closed_trades.len()).map_err(|_| ScoreError::TradeCountOverflow)?;
    if score.trade_count > 0 {
        score.win_rate = winners / f64::from(score.trade_count);
    }
    if winners > 0. {
        score.avg_winner_gain /= winners;
    }
    if deployed > 0. {
        score.roi = cumulative / deployed;
    }
    score.risk_adj_roi = if score.trade_count < 2 {
        score.roi
    } else {
        score.roi / score.max_drawdown
    };
    Ok(WindowResult {
        score,
        window_days,
        equity_curve,
        closed_trades,
    })
}

/// Supply Unix seconds explicitly so every window can use the same snapshot.
pub fn score_transfers(
    address: &str,
    transfers: &[Transfer],
    window_days: u32,
    now_sec: i64,
) -> Result<WindowResult, ScoreError> {
    let start = cutoff(window_days, now_sec)?;
    score_window(
        address,
        &prepare(address, transfers, start)?,
        window_days,
        start,
    )
}

pub fn score_wallet_all_windows<'a>(
    address: &str,
    transfers: &'a [Transfer],
    now_sec: i64,
) -> Result<WalletResult<'a>, ScoreError> {
    let entries = prepare(address, transfers, cutoff(180, now_sec)?)?;
    let mut result = WalletResult {
        chains_active: infer_chains(transfers),
        scores: BTreeMap::new(),
        equity_curve: BTreeMap::new(),
        closed_trades90d: vec![],
    };
    for (window, days) in WINDOW_DAYS {
        let start = cutoff(days, now_sec)?;
        let first = entries.partition_point(|e| e.ts < start);
        let WindowResult {
            mut score,
            equity_curve,
            closed_trades,
            ..
        } = score_window(address, &entries[first..], days, start)?;
        score.window = Some(window.into());
        result.scores.insert(window.into(), score);
        result.equity_curve.insert(window, equity_curve);
        if days == 90 {
            result.closed_trades90d = closed_trades;
        }
    }
    Ok(result)
}
