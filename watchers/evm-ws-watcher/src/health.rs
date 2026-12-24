use crate::watchlist::WatchlistStore;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing::{info, warn};

#[derive(Debug, Clone, Default, Serialize)]
pub struct ChainHealth {
    pub connected: bool,
    pub last_block: Option<u64>,
    pub reconnects: u64,
    pub events_matched: u64,
    pub events_sent: u64,
    pub backfill_blocks: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct HealthState {
    started_at: Instant,
    chains: Arc<RwLock<BTreeMap<String, ChainHealth>>>,
}

impl HealthState {
    pub fn new(chain_names: &[String]) -> Self {
        let mut map = BTreeMap::new();
        for name in chain_names {
            map.insert(name.clone(), ChainHealth::default());
        }
        Self {
            started_at: Instant::now(),
            chains: Arc::new(RwLock::new(map)),
        }
    }

    pub fn update<F>(&self, chain: &str, f: F)
    where
        F: FnOnce(&mut ChainHealth),
    {
        if let Ok(mut guard) = self.chains.write() {
            let entry = guard.entry(chain.to_string()).or_default();
            f(entry);
        }
    }

    pub fn snapshot_json(&self, watchlist: &WatchlistStore) -> String {
        let chains = self
            .chains
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let any_connected = chains.values().any(|c| c.connected);
        let body = serde_json::json!({
            "ok": true,
            "status": if any_connected { "healthy" } else { "degraded" },
            "uptimeSecs": self.started_at.elapsed().as_secs(),
            "watchlistCounts": watchlist.chain_counts(),
            "chains": chains,
        });
        body.to_string()
    }
}

pub async fn run_health_server(
    bind_addr: String,
    health: HealthState,
    watchlist: WatchlistStore,
    mut shutdown: watch::Receiver<bool>,
) {
    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(l) => {
            info!(bind = %bind_addr, "health server listening");
            l
        }
        Err(err) => {
            warn!(bind = %bind_addr, error = %err, "failed to bind health server");
            return;
        }
    };

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((mut stream, _)) = accepted else { continue; };
                let health = health.clone();
                let watchlist = watchlist.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 512];
                    let n = match stream.read(&mut buf).await {
                        Ok(n) if n > 0 => n,
                        _ => return,
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let (status, body) = if first_line.starts_with("GET /health") {
                        ("200 OK", health.snapshot_json(&watchlist))
                    } else {
                        ("404 Not Found", r#"{"error":"not found"}"#.to_string())
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}
Content-Type: application/json
Content-Length: {}
Connection: close

{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        }
    }
}
