//! Mirrors lib/indexer/shared/failover-state.mjs for ISO timestamps from KV.
use crate::{FailoverStatusResponse, RunnerState};
use anyhow::{Result, bail};
use chrono::DateTime;

pub(crate) const PI17_EVM_STALE_HOURS: i64 = 8;
const HOUR_MS: i64 = 3_600_000;

fn timestamp(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|t| t.timestamp_millis())
}

pub(crate) fn evm_scored_at<'a>(
    explicit: Option<&'a str>,
    scored: Option<&'a str>,
    started: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(value) = explicit.filter(|s| !s.is_empty()) {
        return Some(value);
    }
    // Legacy XRPL/TRON merges updated scoredAt without starting a new EVM run.
    if let (Some(end), Some(start)) = (scored.and_then(timestamp), started.and_then(timestamp))
        && end - start > 2 * HOUR_MS
    {
        return started;
    }
    scored
}

pub(crate) fn should_pi17_take_over<'a>(
    state: &'a RunnerState,
    scored: Option<&str>,
    now_ms: i64,
) -> (bool, &'a str) {
    if state.active_runner == "pi17" {
        return (
            true,
            if state.reason.is_empty() {
                "failover-active"
            } else {
                &state.reason
            },
        );
    }
    let stale = |s: &str| {
        timestamp(s).is_some_and(|ms| now_ms.saturating_sub(ms) > PI17_EVM_STALE_HOURS * HOUR_MS)
    };
    let scored = scored.filter(|s| !s.is_empty());
    let last_cf = state
        .last_cloudflare_success_at
        .as_deref()
        .filter(|s| !s.is_empty());
    if scored.is_some_and(stale) || last_cf.is_some_and(stale) {
        (true, "cloudflare-stale")
    } else if last_cf.is_none() && scored.is_none() {
        (true, "cloudflare-no-recent-success")
    } else {
        (false, "cloudflare-healthy")
    }
}

impl FailoverStatusResponse {
    pub(crate) fn decision(&self, now_ms: i64) -> Result<(bool, &str)> {
        if !self.ok {
            bail!("failover status returned ok=false");
        }
        match (self.should_pi17_run, self.decision_reason.as_deref()) {
            (Some(run), Some(reason)) => Ok((run, reason)),
            (None, None) => {
                let scored = evm_scored_at(
                    self.evm_scored_at.as_deref(),
                    self.scored_at.as_deref(),
                    self.started_at.as_deref(),
                );
                Ok(should_pi17_take_over(&self.state, scored, now_ms))
            }
            _ => bail!("incomplete failover decision"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const START: &str = "2026-01-01T00:00:00Z";
    const MERGE: &str = "2026-01-01T08:00:00.001Z";
    const NOW: i64 = 1_767_254_400_001;

    fn status() -> Result<FailoverStatusResponse> {
        let state = json!({
            "activeRunner":"cloudflare", "reason":"ok", "trippedAt":null,
            "switchBackAt":null, "lastCloudflareSuccessAt":MERGE, "lastPi17SuccessAt":null,
            "dailyCalls":{"date":"2026-01-01","count":5},"updatedAt":MERGE
        });
        let response: FailoverStatusResponse = serde_json::from_value(json!({
            "ok":true, "state":state, "scoredAt":MERGE, "candidateCount":2
        }))?;
        assert_eq!(serde_json::to_value(&response.state)?, state);
        Ok(response)
    }

    #[test]
    fn legacy_merge_requires_more_than_two_hours() {
        let exact = Some("2026-01-01T03:00:00+01:00");
        let late = Some("2026-01-01T02:00:00.001Z");
        assert_eq!(evm_scored_at(None, exact, Some(START)), exact);
        assert_eq!(evm_scored_at(Some(""), late, Some(START)), Some(START));
        assert_eq!(evm_scored_at(Some(MERGE), late, Some(START)), Some(MERGE));
        assert_eq!(evm_scored_at(None, late, Some("bad")), late);
        assert_eq!(evm_scored_at(None, None, Some(START)), None);
    }

    #[test]
    fn recent_success_and_merge_cannot_mask_stale_evm_scores() -> Result<()> {
        let mut st = status()?;
        st.started_at = Some(START.into());
        assert_eq!(st.decision(NOW - 1)?, (false, "cloudflare-healthy"));
        assert_eq!(st.decision(NOW)?, (true, "cloudflare-stale"));
        st.evm_scored_at = Some(MERGE.into());
        assert_eq!(st.decision(NOW)?, (false, "cloudflare-healthy"));
        st.state.last_cloudflare_success_at = Some(START.into());
        assert_eq!(st.decision(NOW)?, (true, "cloudflare-stale"));
        Ok(())
    }

    #[test]
    fn active_runner_and_missing_or_invalid_dates_match_worker() -> Result<()> {
        let mut st = status()?;
        st.scored_at = None;
        assert_eq!(st.decision(NOW)?, (false, "cloudflare-healthy"));
        st.state.last_cloudflare_success_at = None;
        assert_eq!(st.decision(NOW)?, (true, "cloudflare-no-recent-success"));
        st.scored_at = Some("invalid".into());
        assert_eq!(st.decision(NOW)?, (false, "cloudflare-healthy"));
        st.state.active_runner = "pi17".into();
        st.state.reason = "quota".into();
        assert_eq!(st.decision(NOW)?, (true, "quota"));
        st.state.reason.clear();
        assert_eq!(st.decision(NOW)?, (true, "failover-active"));
        Ok(())
    }

    #[test]
    fn wire_decision_takes_priority_and_partial_responses_fail() -> Result<()> {
        let mut st: FailoverStatusResponse = serde_json::from_value(json!({
            "ok":true,"state":status()?.state,"evmScoredAt":START,"scoredAt":MERGE,
            "candidateCount":1,"shouldPi17Run":false,"decisionReason":"server"
        }))?;
        assert_eq!(st.evm_scored_at.as_deref(), Some(START));
        assert_eq!(st.decision(NOW)?, (false, "server"));
        st.decision_reason = None;
        assert!(st.decision(NOW).is_err());
        st.should_pi17_run = None;
        assert_eq!(st.decision(NOW)?, (true, "cloudflare-stale"));
        st.ok = false;
        assert!(st.decision(NOW).is_err());
        Ok(())
    }
}
