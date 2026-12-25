use alphamirror_core::elite::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture<'a> {
    wallets: Vec<Wallet>,
    checks: Vec<Check>,
    #[serde(borrow)]
    cases: Vec<Case<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    base: bool,
    elite: bool,
    leaderboard: bool,
    primary: String,
    boost: f64,
    metrics: Metrics,
    elite_diff: f64,
    roi_diff: f64,
    rank_diff: f64,
}

#[derive(Deserialize)]
struct Case<'a> {
    size: usize,
    count: usize,
    #[serde(borrow)]
    min: Option<Vec<(&'a str, usize)>>,
    #[serde(borrow)]
    max: Option<Vec<(&'a str, usize)>>,
    period: &'a str,
    expected: Vec<(usize, u32)>,
}

fn close(a: f64, b: f64) {
    assert!((a - b).abs() <= 1e-9, "{a} != {b}");
}

#[test]
fn node_elite_parity() -> Result<(), serde_json::Error> {
    let Fixture {
        wallets,
        checks,
        cases,
    } = serde_json::from_str(include_str!("elite.json"))?;
    assert_eq!(checks.len(), wallets.len());
    for (i, (w, check)) in wallets.iter().zip(checks).enumerate() {
        let next = &wallets[(i + 1) % wallets.len()];
        let a = &w.scores["90d"];
        let b = &next.scores["90d"];
        assert_eq!(qualifies_base(a), check.base);
        assert_eq!(qualifies_elite(a), check.elite);
        assert_eq!(qualifies_leaderboard(a), check.leaderboard);
        assert_eq!(wallet_primary_chain(w), check.primary);
        close(leaderboard_rank_boost(w), check.boost);
        let metrics = boosted_leaderboard_metrics(a, w);
        close(metrics.roi, check.metrics.roi);
        close(metrics.risk_adj_roi, check.metrics.risk_adj_roi);
        close(metrics.boost, check.metrics.boost);
        close(compare_elite_scores(a, b), check.elite_diff);
        close(compare_roi_scores(a, b), check.roi_diff);
        close(compare_leaderboard_rank(w, a, next, b), check.rank_diff);
    }
    for case in cases {
        let quotas = Quotas {
            min: case.min.as_deref().unwrap_or(LEADERBOARD_CHAIN_QUOTAS.min),
            max: case.max.as_deref().unwrap_or(LEADERBOARD_CHAIN_QUOTAS.max),
        };
        let actual =
            select_top_with_quotas(&wallets[..case.count], case.period, case.size, &quotas);
        assert_eq!(actual.len(), case.expected.len());
        for (wallet, (index, percentile)) in actual.iter().zip(case.expected) {
            let mut expected = wallets[index].clone();
            expected.scores.get_mut(case.period).unwrap().percentile = percentile;
            assert_eq!(*wallet, expected);
        }
    }
    Ok(())
}

#[test]
fn nonfinite_weights_and_ties_do_not_override_active_chains() -> Result<(), serde_json::Error> {
    let Fixture { mut wallets, .. } = serde_json::from_str(include_str!("elite.json"))?;
    let rows = &mut wallets[6..9];
    rows[0].strategy = Some(Strategy {
        chain_weights: ChainWeights(vec![("base".into(), f64::NAN)]),
        ..Strategy::default()
    });
    rows[0].scores.get_mut("90d").unwrap().risk_adj_roi = f64::NAN;
    rows[2].scores.get_mut("90d").unwrap().roi = f64::NAN;
    assert_eq!(wallet_primary_chain(&rows[0]), "scroll");
    let quotas = Quotas {
        min: &[("base", 1)],
        max: &[],
    };
    assert!(select_top_with_quotas(rows, "90d", 0, &quotas).is_empty());
    let result = select_top_with_quotas(rows, "90d", 3, &quotas);
    assert_eq!(
        result
            .iter()
            .map(|w| w.address.as_str())
            .collect::<Vec<_>>(),
        ["G", "H"]
    );
    Ok(())
}
