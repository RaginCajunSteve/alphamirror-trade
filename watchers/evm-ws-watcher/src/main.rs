use anyhow::Result;
use evm_ws_watcher::chain_worker::{run_chain_worker, WorkerDeps};
use evm_ws_watcher::config::WatcherConfig;
use evm_ws_watcher::dedupe::DedupeCache;
use evm_ws_watcher::health::{run_health_server, HealthState};
use evm_ws_watcher::watchlist::{fetch_remote_watchlist, load_local_watchlist, WatchlistStore};
use reqwest::Client;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .compact()
        .init();

    let cfg = WatcherConfig::load()?;
    let chain_names: Vec<String> = cfg.chains.iter().map(|c| c.name.clone()).collect();
    info!(
        chains = ?chain_names,
        health_bind = %cfg.health_bind,
        watchlist_refresh_secs = cfg.watchlist_refresh_secs,
        "starting AlphaMirror EVM WebSocket watcher"
    );

    let http = Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent("alphamirror-evm-ws-watcher/0.1")
        .build()?;

    let watchlist = WatchlistStore::new();
    refresh_watchlist_once(&http, &cfg, &watchlist).await;

    let dedupe = Arc::new(Mutex::new(DedupeCache::new(
        Duration::from_secs(cfg.dedupe_ttl_secs),
        cfg.dedupe_max_entries,
    )));
    let health = HealthState::new(&chain_names);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    // Spawn lightweight /health HTTP endpoint
    let health_handle = tokio::spawn(run_health_server(
        cfg.health_bind.clone(),
        health.clone(),
        watchlist.clone(),
        shutdown_rx.clone(),
    ));

    // Spawn periodic watchlist refresher
    let wl_http = http.clone();
    let wl_cfg = cfg.clone();
    let wl_store = watchlist.clone();
    let mut wl_shutdown = shutdown_rx.clone();
    let watchlist_handle = tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_secs(wl_cfg.watchlist_refresh_secs));
        interval.tick().await;
        loop {
            tokio::select! {
                _ = wl_shutdown.changed() => {
                    if *wl_shutdown.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    refresh_watchlist_once(&wl_http, &wl_cfg, &wl_store).await;
                }
            }
        }
    });

    let deps = Arc::new(WorkerDeps {
        http,
        webhook_url: cfg.webhook_url.clone(),
        watcher_secret: cfg.watcher_secret.clone(),
        watchlist,
        dedupe,
        health,
        ws_ping_secs: cfg.ws_ping_secs,
        ws_idle_timeout_secs: cfg.ws_idle_timeout_secs,
    });

    let mut worker_handles = Vec::with_capacity(cfg.chains.len());
    for chain in cfg.chains {
        worker_handles.push(tokio::spawn(run_chain_worker(
            chain,
            deps.clone(),
            shutdown_rx.clone(),
        )));
    }

    wait_for_shutdown_signal().await;
    info!("shutdown signal received; draining tasks");
    let _ = shutdown_tx.send(true);

    for h in worker_handles {
        let _ = h.await;
    }
    let _ = watchlist_handle.await;
    let _ = health_handle.await;
    info!("shutdown complete");
    Ok(())
}

async fn refresh_watchlist_once(http: &Client, cfg: &WatcherConfig, store: &WatchlistStore) {
    if let Some(url) = &cfg.watchlist_url {
        match fetch_remote_watchlist(http, url, &cfg.watcher_secret).await {
            Ok(payload) => {
                let count = store.replace_from_payload(payload);
                info!(
                    wallets = count,
                    source = "remote",
                    "refreshed active watchlist"
                );
                return;
            }
            Err(err) => {
                warn!(error = %err, "remote watchlist refresh failed");
            }
        }
    }
    if let Some(path) = &cfg.watchlist_file {
        match load_local_watchlist(path) {
            Ok(payload) => {
                let count = store.replace_from_payload(payload);
                info!(wallets = count, source = "file", "loaded local watchlist");
            }
            Err(err) => {
                warn!(error = %err, path = %path, "local watchlist load failed");
            }
        }
    }
}

async fn wait_for_shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
