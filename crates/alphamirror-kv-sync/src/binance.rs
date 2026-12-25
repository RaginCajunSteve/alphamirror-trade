use crate::bulk::{Entry, NAMESPACE, Wrangler};
use anyhow::{Result, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use reqwest::{Client, RequestBuilder, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use std::{borrow::Cow, collections::HashMap, env, time::Duration};
use tokio::{fs, time::sleep};

const LEADERBOARD: &str =
    "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query";
const POSITIONS: &str = "https://web3.binance.com/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai";
const PERIODS: [&str; 3] = ["30d", "90d", "7d"];
const TTL: u32 = 3 * 86400;

#[derive(Deserialize)]
struct Page {
    code: String,
    data: PageData,
}
#[derive(Deserialize)]
struct PageData {
    data: Vec<Box<RawValue>>,
}

#[derive(Default)]
struct Period {
    addresses: Vec<String>,
    rows: Option<Vec<Box<RawValue>>>,
}

impl Period {
    fn append(&mut self, page: Page) -> Result<()> {
        ensure!(page.code == "000000", "bad leaderboard payload");
        let rows = self.rows.get_or_insert_default();
        for row in page.data.data {
            #[derive(Deserialize)]
            struct Address {
                address: String,
            }
            if let Ok(addr) = serde_json::from_str::<Address>(row.get())
                && !addr.address.is_empty()
                && !self
                    .addresses
                    .iter()
                    .any(|a| a.eq_ignore_ascii_case(&addr.address))
            {
                self.addresses.push(addr.address.to_lowercase());
                rows.push(RawValue::from_string(crate::bulk::compact(&row))?);
            }
        }
        Ok(())
    }
}

// Serialize embedded KV JSON using JS number formatting (e.g. 10 instead of 10.0).
struct JsFormat;
impl serde_json::ser::Formatter for JsFormat {
    fn write_f64<W: std::io::Write + ?Sized>(
        &mut self,
        writer: &mut W,
        v: f64,
    ) -> std::io::Result<()> {
        if v == 0.0 {
            return writer.write_all(b"0");
        }
        if (1e-6..1e21).contains(&v.abs()) {
            write!(writer, "{v}")
        } else if v.abs() >= 1e21 {
            let exp = format!("{v:e}");
            writer.write_all(exp.replace('e', "e+").as_bytes())
        } else {
            write!(writer, "{v:e}")
        }
    }
}

fn entry(key: String, value: &impl Serialize) -> Result<Entry> {
    let mut bytes = Vec::new();
    value.serialize(&mut serde_json::Serializer::with_formatter(
        &mut bytes, JsFormat,
    ))?;
    Ok(Entry {
        key,
        value: String::from_utf8(bytes)?,
        expiration_ttl: TTL,
    })
}

fn leaderboard(periods: &[Period; 3], now: i64) -> Result<Entry> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Board<'a> {
        fetched_at: i64,
        periods: Periods<'a>,
    }
    #[derive(Serialize)]
    struct Periods<'a> {
        #[serde(rename = "30d", skip_serializing_if = "Option::is_none")]
        month: Option<&'a [Box<RawValue>]>,
        #[serde(rename = "90d", skip_serializing_if = "Option::is_none")]
        quarter: Option<&'a [Box<RawValue>]>,
        #[serde(rename = "7d", skip_serializing_if = "Option::is_none")]
        week: Option<&'a [Box<RawValue>]>,
    }
    entry(
        "binance-bsc-leaderboard:v1".into(),
        &Board {
            fetched_at: now,
            periods: Periods {
                month: periods[0].rows.as_deref(),
                quarter: periods[1].rows.as_deref(),
                week: periods[2].rows.as_deref(),
            },
        },
    )
}

#[derive(Debug, PartialEq)]
struct Wallet<'a> {
    address: Cow<'a, str>,
    chain: &'static str,
    chain_id: &'static str,
}

fn pick<'a>(address: &'a str, chains: &Value) -> Option<Wallet<'a>> {
    if (32..=44).contains(&address.len())
        && address
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() && !matches!(b, b'0' | b'O' | b'I' | b'l'))
    {
        return Some(Wallet {
            address: Cow::Borrowed(address),
            chain: "solana",
            chain_id: "CT_501",
        });
    }
    if address.len() != 42
        || !address
            .strip_prefix("0x")?
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let (chain, chain_id) = chains.as_array()?.iter().find_map(|c| match c.as_str()? {
        "bsc" => Some(("bsc", "56")),
        "base" => Some(("base", "8453")),
        "ethereum" => Some(("ethereum", "1")),
        _ => None,
    })?;
    Some(Wallet {
        address: Cow::Owned(address.to_ascii_lowercase()),
        chain,
        chain_id,
    })
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Holding<'a> {
    symbol: &'a str,
    name: &'a str,
    contract_address: &'a str,
    quantity: f64,
    price_usd: Option<f64>,
    value_usd: Option<f64>,
    change24h_pct: Option<f64>,
    risk_level: Option<&'a str>,
}

fn holdings(wallet: &Wallet<'_>, body: &Value, now: DateTime<Utc>) -> Result<Option<Entry>> {
    if body["code"] != "000000" {
        return Ok(None);
    }
    let mut all: Vec<_> = body["data"]["list"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let quantity = num(&row["remainQty"]).filter(|q| *q > 0.)?;
            let price_usd = num(&row["price"]);
            Some(Holding {
                symbol: row["symbol"].as_str().unwrap_or("?"),
                name: row["name"].as_str().unwrap_or_default(),
                contract_address: row["contractAddress"].as_str().unwrap_or_default(),
                quantity,
                price_usd,
                value_usd: price_usd.map(|v| quantity * v),
                change24h_pct: num(&row["percentChange24h"]),
                risk_level: row["riskLevel"].as_str(),
            })
        })
        .collect();
    all.sort_by(|a, b| {
        b.value_usd
            .unwrap_or_default()
            .total_cmp(&a.value_usd.unwrap_or_default())
    });
    let sum: f64 = all.iter().filter_map(|r| r.value_usd).sum();
    // Decimal half-cent ties exactly representable in binary are odd eighths.
    // JS toFixed rounds these away from zero, Rust formatting ties to even.
    let total = if (sum * 8.).abs() % 2. == 1. {
        (sum * 100.).round() / 100.
    } else {
        format!("{sum:.2}").parse()?
    };
    all.truncate(15);
    #[derive(Serialize)]
    struct Snapshot<'a> {
        at: i64,
        data: Data<'a>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Data<'a> {
        chain: &'a str,
        chain_id: &'a str,
        address: &'a str,
        holdings: Vec<Holding<'a>>,
        total_value_usd: f64,
        fetched_at: String,
        source: &'a str,
    }
    let Wallet {
        chain,
        chain_id,
        address,
    } = wallet;
    entry(
        format!("binance-holdings:v1:{chain_id}:{address}"),
        &Snapshot {
            at: now.timestamp_millis(),
            data: Data {
                chain,
                chain_id,
                address,
                holdings: all,
                total_value_usd: total,
                fetched_at: now.to_rfc3339_opts(SecondsFormat::Millis, true),
                source: "binance-web3",
            },
        },
    )
    .map(Some)
}

#[derive(Default)]
struct Targets {
    order: Vec<String>,
    chains: HashMap<String, Value>,
}
impl Targets {
    fn set(&mut self, address: String, chains: Value, overwrite: bool) {
        use std::collections::hash_map::Entry;
        match self.chains.entry(address) {
            Entry::Vacant(slot) => {
                self.order.push(slot.key().clone());
                slot.insert(chains);
            }
            Entry::Occupied(mut slot) if overwrite => {
                slot.insert(chains);
            }
            _ => (),
        }
    }
    fn add(&mut self, mut body: Value, candidates: bool) {
        let rows = if candidates && body.is_array() {
            body
        } else {
            body.get_mut("wallets").map(Value::take).unwrap_or_default()
        };
        if let Value::Array(rows) = rows {
            for mut row in rows {
                if let Some(Value::String(addr)) = row.get_mut("address").map(Value::take)
                    && !addr.is_empty()
                {
                    self.set(
                        addr,
                        row[if candidates { "chains" } else { "chainsActive" }].take(),
                        !candidates,
                    );
                }
            }
        }
    }
    async fn snapshots(&mut self) -> Result<()> {
        for (file, candidates) in [
            ("data/leaderboard-elite.json", false),
            ("data/leaderboard-candidates.json", true),
        ] {
            let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let source = if fs::try_exists(root.join(file)).await? {
                root.join(file)
            } else {
                file.into()
            };
            self.add(
                serde_json::from_slice(&fs::read(source).await?)?,
                candidates,
            );
        }
        Ok(())
    }
}

async fn get<T: serde::de::DeserializeOwned>(req: RequestBuilder) -> Result<T> {
    Ok(req
        .header(header::ACCEPT_ENCODING, "identity")
        .header(header::ACCEPT, "application/json")
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?)
}

pub async fn sync(dry: bool) -> Result<bool> {
    let client = Client::builder().timeout(Duration::from_secs(15)).build()?;
    let mut periods: [Period; 3] = Default::default();
    for (p, period) in PERIODS.into_iter().zip(&mut periods) {
        for page in [0, 2] {
            let req=client.get(format!("{LEADERBOARD}?chainId=56&period={p}&tag=ALL&sortBy=0&orderBy=0&pageNo={page}&pageSize=20")).header(header::USER_AGENT,"alphamirror-binance-web3/1.0");
            if get(req).await.and_then(|rows| period.append(rows)).is_err() {
                eprintln!("leaderboard {p} page {page} failed");
            }
        }
    }
    if periods.iter().all(|p| p.rows.is_none()) {
        eprintln!("No Binance leaderboard data fetched; leaving KV unchanged.");
        return Ok(false);
    }
    let mut bulk = vec![leaderboard(&periods, Utc::now().timestamp_millis())?];
    let mut targets = Targets::default();
    if let Err(e) = targets.snapshots().await {
        eprintln!("repo snapshots: {e}");
    }
    let site = env::var("ALPHAMIRROR_SITE").unwrap_or_else(|_| "https://alphamirror.trade".into());
    match get(client
        .get(format!("{site}/api/leaderboard?window=30d"))
        .header(header::USER_AGENT, "Mozilla/5.0 (alphamirror kv sync)"))
    .await
    {
        Ok(body) => targets.add(body, false),
        Err(_) => eprintln!("site leaderboard unavailable"),
    }
    for period in periods {
        for addr in period.addresses {
            targets.set(addr, serde_json::json!(["bsc"]), true);
        }
    }
    let mut failed = 0;
    for addr in targets.order.iter().take(400) {
        if let Some(wallet) = pick(addr, &targets.chains[addr]) {
            let req = client
                .get(POSITIONS)
                .query(&[
                    ("chainId", wallet.chain_id),
                    ("address", wallet.address.as_ref()),
                    ("offset", "0"),
                ])
                .header("clienttype", "web")
                .header("clientversion", "1.2.0")
                .header(header::USER_AGENT, "binance-web3/1.4 (Skill)");
            match get(req)
                .await
                .and_then(|body| holdings(&wallet, &body, Utc::now()))
            {
                Ok(Some(entry)) => bulk.push(entry),
                Ok(None) => (),
                Err(_) => failed += 1,
            }
        }
        sleep(Duration::from_millis(250)).await;
    }
    println!(
        "holdings: {} stored, {failed} failed, of {} wallets",
        bulk.len() - 1,
        targets.order.len().min(400)
    );
    if dry {
        println!("dry-run: {} KV entries", bulk.len());
    } else {
        Wrangler {
            namespace: NAMESPACE.into(),
            timeout: Duration::from_secs(180),
        }
        .put(&bulk, false, false)
        .await?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn node_web3_payloads() -> Result<()> {
        #[derive(Deserialize)]
        struct Fixture {
            now: i64,
            pages: Vec<Vec<Page>>,
            leaderboard: Value,
            cases: Vec<(String, Value, Value)>,
            expected: Vec<Value>,
        }
        let fixture: Fixture = serde_json::from_str(include_str!("../fixtures/binance.json"))?;
        let mut periods: [Period; 3] = Default::default();
        for (period, pages) in periods.iter_mut().zip(fixture.pages) {
            for page in pages {
                period.append(page)?;
            }
        }
        assert_eq!(
            serde_json::to_value(leaderboard(&periods, fixture.now)?)?,
            fixture.leaderboard
        );
        let now = DateTime::from_timestamp_millis(fixture.now).unwrap();
        assert_eq!(fixture.cases.len(), fixture.expected.len());
        for ((addr, chains, body), expected) in fixture.cases.iter().zip(fixture.expected) {
            let result = if let Some(wallet) = pick(addr, chains) {
                holdings(&wallet, body, now)?
            } else {
                None
            };
            assert_eq!(serde_json::to_value(result)?, expected);
        }
        Ok(())
    }
}
