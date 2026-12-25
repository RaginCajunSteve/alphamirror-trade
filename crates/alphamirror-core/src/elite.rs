//! Selection rules from workers/indexer/elite-criteria.mjs.

use crate::score::Score;
use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{MapAccess, Visitor},
};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    fmt,
};

pub const MIN_CLOSED_TRADES: u32 = 5;
pub const MIN_VOLUME_USD: f64 = 100.0;
pub const MIN_WIN_RATE: f64 = 0.75;
pub const TOP_LEADERBOARD_SIZE: usize = 20;
pub const EXECUTION_CHAIN: &str = "base";
pub const BASE_RANK_BOOST: f64 = 1.35;
pub const BASE_WEIGHT_BOOST_CAP: f64 = 0.25;
pub const NON_EXECUTION_RANK_PENALTY: f64 = 0.72;

pub struct Quotas<'a> {
    /// Iteration order matters when multiple chains can claim the same wallet.
    pub min: &'a [(&'a str, usize)],
    pub max: &'a [(&'a str, usize)],
}

pub const LEADERBOARD_CHAIN_QUOTAS: Quotas<'static> = Quotas {
    min: &[
        ("base", 4),
        ("polygon", 2),
        ("ethereum", 1),
        ("arbitrum", 1),
        ("optimism", 1),
        ("bsc", 1),
        ("unichain", 1),
        ("linea", 1),
        ("avalanche", 1),
        ("scroll", 1),
    ],
    max: &[
        ("base", 8),
        ("polygon", 4),
        ("bsc", 4),
        ("ethereum", 4),
        ("arbitrum", 4),
        ("optimism", 3),
        ("avalanche", 3),
        ("scroll", 3),
        ("unichain", 2),
        ("linea", 2),
    ],
};

/// Preserve object entry order for equal weights. Deserialize directly from JSON
/// because conversion through serde_json::Value sorts the keys.
#[derive(Debug, Default, PartialEq, Clone)]
pub struct ChainWeights(pub Vec<(String, f64)>);

impl<'de> Deserialize<'de> for ChainWeights {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct WeightsVisitor;
        impl<'de> Visitor<'de> for WeightsVisitor {
            type Value = ChainWeights;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object of chain weights")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut weights = Vec::new();
                while let Some(pair) = map.next_entry()? {
                    weights.push(pair);
                }
                Ok(ChainWeights(weights))
            }
        }
        d.deserialize_map(WeightsVisitor)
    }
}

impl Serialize for ChainWeights {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(self.0.iter().map(|(k, v)| (k, v)))
    }
}

// The worker treats both missing and null activity data as empty.
fn null_default<'de, D, T>(de: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(de)?.unwrap_or_default())
}

#[derive(Debug, Default, PartialEq, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Strategy {
    #[serde(default, deserialize_with = "null_default")]
    pub chain_weights: ChainWeights,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Default, PartialEq, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Wallet {
    pub address: String,
    #[serde(deserialize_with = "null_default")]
    pub chains_active: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strategy: Option<Strategy>,
    pub scores: BTreeMap<String, Score>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl Wallet {
    fn weights(&self) -> &[(String, f64)] {
        self.strategy.as_ref().map_or(&[], |s| &s.chain_weights.0)
    }

    fn weight(&self, chain: &str) -> f64 {
        self.weights()
            .iter()
            .find(|(k, _)| k == chain)
            .map_or(0.0, |(_, v)| *v)
    }

    fn active(&self, chain: &str) -> bool {
        self.chains_active.iter().any(|c| c == chain)
    }

    fn has_chain(&self, chain: &str) -> bool {
        self.active(chain) || self.weight(chain) > 0.05
    }
}

pub fn qualifies_base(score: &Score) -> bool {
    score.trade_count >= MIN_CLOSED_TRADES && score.volume_usd >= MIN_VOLUME_USD
}

pub fn qualifies_elite(score: &Score) -> bool {
    qualifies_base(score) && score.win_rate >= MIN_WIN_RATE
}

pub fn qualifies_leaderboard(score: &Score) -> bool {
    qualifies_base(score) && score.roi > 0.0
}

/// Keep the JS comparator's numeric result, including its tie tolerance.
fn rank_difference(delta: f64, tolerance: f64, a_risk: f64, b_risk: f64) -> f64 {
    if delta.abs() > tolerance {
        delta
    } else {
        b_risk - a_risk
    }
}

pub fn compare_elite_scores(a: &Score, b: &Score) -> f64 {
    rank_difference(
        b.win_rate - a.win_rate,
        0.001,
        a.risk_adj_roi,
        b.risk_adj_roi,
    )
}

pub fn compare_roi_scores(a: &Score, b: &Score) -> f64 {
    rank_difference(b.roi - a.roi, 0.0001, a.risk_adj_roi, b.risk_adj_roi)
}

pub fn wallet_primary_chain(wallet: &Wallet) -> &str {
    let mut highest = 0.0;
    let mut primary = None;
    for (chain, weight) in wallet.weights() {
        if *weight > highest {
            primary = Some(chain.as_str());
            highest = *weight;
        }
    }
    primary.unwrap_or_else(|| {
        if wallet.active(EXECUTION_CHAIN) {
            EXECUTION_CHAIN
        } else {
            wallet
                .chains_active
                .first()
                .map_or(EXECUTION_CHAIN, String::as_str)
        }
    })
}

fn boost_for(wallet: &Wallet, primary: &str) -> f64 {
    let mut boost = if wallet.active(EXECUTION_CHAIN) {
        BASE_RANK_BOOST
    } else {
        1.0
    };
    let weight = wallet.weight(EXECUTION_CHAIN);
    if weight > 0.0 {
        boost *= 1.0 + weight.min(1.0) * BASE_WEIGHT_BOOST_CAP;
    }
    if primary == "bsc" {
        boost *= NON_EXECUTION_RANK_PENALTY;
    }
    boost
}

pub fn leaderboard_rank_boost(wallet: &Wallet) -> f64 {
    boost_for(wallet, wallet_primary_chain(wallet))
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub roi: f64,
    pub risk_adj_roi: f64,
    pub boost: f64,
}

impl Metrics {
    fn new(score: &Score, boost: f64) -> Self {
        Self {
            roi: score.roi * boost,
            risk_adj_roi: score.risk_adj_roi * boost,
            boost,
        }
    }

    fn compare(self, b: Self) -> f64 {
        rank_difference(b.roi - self.roi, 0.0001, self.risk_adj_roi, b.risk_adj_roi)
    }
}

pub fn boosted_leaderboard_metrics(score: &Score, wallet: &Wallet) -> Metrics {
    Metrics::new(score, leaderboard_rank_boost(wallet))
}

pub fn compare_leaderboard_rank(a_wallet: &Wallet, a: &Score, b_wallet: &Wallet, b: &Score) -> f64 {
    boosted_leaderboard_metrics(a, a_wallet).compare(boosted_leaderboard_metrics(b, b_wallet))
}

struct Candidate<'a> {
    wallet: &'a Wallet,
    primary: &'a str,
    metrics: Metrics,
    key: Cow<'a, str>,
}

#[expect(
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    clippy::cast_possible_truncation,
    reason = "JS uses doubles for array indices and rounds a percentile bounded to 0..=100"
)]
fn percentile(index: usize, count: usize) -> u32 {
    if count <= 1 {
        return 100;
    }
    (100.0 - (index as f64 / (count - 1) as f64) * 100.0).round() as u32
}

/// Rank by boosted ROI and deduplicate case-insensitively. Quota floors run
/// before the size check and count activity, while caps count primary chains.
pub fn select_top_with_quotas(
    wallets: &[Wallet],
    window: &str,
    size: usize,
    quotas: &Quotas<'_>,
) -> Vec<Wallet> {
    let mut qualified: Vec<_> = wallets
        .iter()
        .filter_map(|wallet| {
            let score = wallet
                .scores
                .get(window)
                .filter(|s| qualifies_leaderboard(s))?;
            let primary = wallet_primary_chain(wallet);
            let key = if wallet
                .address
                .bytes()
                .any(|b| b.is_ascii_uppercase() || !b.is_ascii())
            {
                Cow::Owned(wallet.address.to_lowercase())
            } else {
                Cow::Borrowed(wallet.address.as_str())
            };
            Some(Candidate {
                wallet,
                primary,
                metrics: Metrics::new(score, boost_for(wallet, primary)),
                key,
            })
        })
        .collect();
    qualified.sort_by(|a, b| {
        let diff = a.metrics.compare(b.metrics);
        if diff == 0.0 || diff.is_nan() {
            std::cmp::Ordering::Equal
        } else {
            diff.total_cmp(&0.0)
        }
    });
    let mut used = HashSet::new();
    let mut counts = HashMap::new();
    let mut selected = Vec::with_capacity(size.min(qualified.len()));
    // A final unrestricted pass fills remaining slots while respecting caps.
    for (chain, mut need) in quotas
        .min
        .iter()
        .map(|&(c, n)| (Some(c), n))
        .chain([(None, size)])
    {
        for candidate in &qualified {
            if need == 0 || (chain.is_none() && selected.len() >= size) {
                break;
            }
            let Candidate {
                wallet,
                primary,
                key,
                ..
            } = candidate;
            if used.contains(key.as_ref()) || chain.is_some_and(|c| !wallet.has_chain(c)) {
                continue;
            }
            let cap = quotas
                .max
                .iter()
                .find(|(c, _)| c == primary)
                .map_or(2, |(_, n)| *n);
            let count = counts.entry(*primary).or_insert(0);
            if *count >= cap {
                continue;
            }
            let mut row = (*wallet).clone();
            if let Some(score) = row.scores.get_mut(window) {
                score.percentile = percentile(selected.len(), qualified.len());
            }
            selected.push(row);
            used.insert(key.as_ref());
            *count += 1;
            need -= 1;
        }
    }
    selected
}
