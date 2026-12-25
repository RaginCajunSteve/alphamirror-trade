use alphamirror_core::score::*;
use serde::Deserialize;
use serde_json::{Value, to_value};
use std::time::Instant;

#[derive(Deserialize)]
struct Fixtures {
    address: String,
    now: i64,
    estimates: Vec<Estimate>,
    groups: Vec<Group>,
}
#[derive(Deserialize)]
struct Estimate {
    input: Transfer,
    usd: f64,
}
#[derive(Deserialize)]
struct Group {
    transfers: Vec<Transfer>,
    chains: Vec<String>,
    single: Value,
    all: Value,
}

fn compare(actual: &Value, expected: &Value) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            assert!(
                (a.as_f64().unwrap_or(f64::NAN) - b.as_f64().unwrap_or(f64::NAN)).abs() <= 1e-9,
                "{a} vs {b}"
            );
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len());
            for (x, y) in a.iter().zip(b) {
                compare(x, y);
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(a.len(), b.len());
            for (key, value) in b {
                compare(&a[key], value);
            }
        }
        _ => assert_eq!(actual, expected),
    }
}

#[test]
fn score_parity() {
    let Fixtures {
        address,
        now,
        estimates,
        groups,
    } = serde_json::from_str(include_str!("score.json")).unwrap();
    for row in estimates {
        let actual = transfer_usd_estimate(&row.input).unwrap();
        assert!((actual - row.usd).abs() <= 1e-9, "{:?}", row.input);
    }
    let start = Instant::now();
    for g in &groups {
        assert_eq!(infer_chains(&g.transfers), g.chains);
        let single = score_transfers(&address, &g.transfers, 30, now).unwrap();
        compare(&to_value(single).unwrap(), &g.single);
        let all = score_wallet_all_windows(&address, &g.transfers, now).unwrap();
        compare(&to_value(all).unwrap(), &g.all);
    }
    eprintln!(
        "{} score parity groups including JSON comparison in {:?}",
        groups.len(),
        start.elapsed()
    );
}

#[test]
fn malformed_amount() {
    let bad = Transfer {
        value: Some("1.2".into()),
        ..Transfer::default()
    };
    assert!(matches!(
        transfer_usd_estimate(&bad),
        Err(ScoreError::InvalidAmount)
    ));
}
