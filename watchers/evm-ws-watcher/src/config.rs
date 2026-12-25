use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::env;
use std::fs;
use std::path::Path;

#[derive(Debug, Default, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SubscribeMode {
    #[default]
    Logs,
    NewHeads,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChainConfig {
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub ws_url: String,
    pub http_url: String,
    #[serde(default)]
    pub mode: SubscribeMode,
    #[serde(default = "default_getlogs_chunk")]
    pub getlogs_chunk_size: u64,
    #[serde(default = "default_max_backfill")]
    pub max_backfill_blocks: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FileConfig {
    #[serde(default)]
    pub webhook_url: Option<String>,
    #[serde(default)]
    pub watchlist_url: Option<String>,
    #[serde(default)]
    pub watchlist_file: Option<String>,
    #[serde(default)]
    pub health_bind: Option<String>,
    #[serde(default)]
    pub watchlist_refresh_secs: Option<u64>,
    #[serde(default)]
    pub dedupe_ttl_secs: Option<u64>,
    #[serde(default)]
    pub dedupe_max_entries: Option<usize>,
    #[serde(default)]
    pub ws_ping_secs: Option<u64>,
    #[serde(default)]
    pub ws_idle_timeout_secs: Option<u64>,
    #[serde(default)]
    pub chains: Vec<ChainConfig>,
}

#[derive(Debug, Clone)]
pub struct WatcherConfig {
    pub webhook_url: String,
    pub watcher_secret: String,
    pub watchlist_url: Option<String>,
    pub watchlist_file: Option<String>,
    pub health_bind: String,
    pub watchlist_refresh_secs: u64,
    pub dedupe_ttl_secs: u64,
    pub dedupe_max_entries: usize,
    pub ws_ping_secs: u64,
    pub ws_idle_timeout_secs: u64,
    pub chains: Vec<ChainConfig>,
}

fn default_true() -> bool {
    true
}

fn default_getlogs_chunk() -> u64 {
    200
}

fn default_max_backfill() -> u64 {
    2_000
}

fn parse_env_u64(key: &str) -> Option<u64> {
    env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn parse_env_usize(key: &str) -> Option<usize> {
    env::var(key)
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
}

fn non_empty_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Expand ${VAR_NAME} placeholders in config URLs from environment variables so
/// API keys (e.g. Chainstack) stay in env and never live in checked-in JSON files.
pub fn expand_env_placeholders(input: &str) -> Result<String> {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            let start = i + 2;
            let Some(end_rel) = input[start..].find('}') else {
                return Err(anyhow!("unclosed env placeholder in config value"));
            };
            let var_name = &input[start..start + end_rel];
            let val = env::var(var_name)
                .with_context(|| format!("missing env var referenced by config: {var_name}"))?;
            out.push_str(val.trim());
            i = start + end_rel + 1;
        } else {
            out.push(bytes[i] as char);
            i += 1;
        }
    }
    Ok(out)
}

impl WatcherConfig {
    pub fn load() -> Result<Self> {
        let config_path =
            non_empty_env("WATCHER_CONFIG").unwrap_or_else(|| "config.json".to_string());
        let file_cfg = if Path::new(&config_path).exists() {
            let raw = fs::read_to_string(&config_path)
                .with_context(|| format!("failed to read config file {config_path}"))?;
            serde_json::from_str::<FileConfig>(&raw)
                .with_context(|| format!("failed to parse JSON config {config_path}"))?
        } else {
            return Err(anyhow!(
                "config file not found at {config_path}; set WATCHER_CONFIG or copy config.example.json to config.json"
            ));
        };

        let watcher_secret = non_empty_env("EVM_WATCHER_SECRET")
            .ok_or_else(|| anyhow!("EVM_WATCHER_SECRET env var is required"))?;

        let webhook_url = non_empty_env("WEBHOOK_URL")
            .or(file_cfg.webhook_url)
            .ok_or_else(|| anyhow!("WEBHOOK_URL env var or config webhook_url is required"))?;

        let watchlist_url = non_empty_env("WATCHLIST_URL").or(file_cfg.watchlist_url);
        let watchlist_file = non_empty_env("WATCHLIST_FILE").or(file_cfg.watchlist_file);
        if watchlist_url.is_none() && watchlist_file.is_none() {
            return Err(anyhow!(
                "configure either WATCHLIST_URL or WATCHLIST_FILE to supply tracked alpha wallets"
            ));
        }

        let health_bind = non_empty_env("HEALTH_BIND")
            .or(file_cfg.health_bind)
            .unwrap_or_else(|| "127.0.0.1:9095".to_string());

        let watchlist_refresh_secs = parse_env_u64("WATCHLIST_REFRESH_SECS")
            .or(file_cfg.watchlist_refresh_secs)
            .unwrap_or(60)
            .max(10);

        let dedupe_ttl_secs = parse_env_u64("DEDUPE_TTL_SECS")
            .or(file_cfg.dedupe_ttl_secs)
            .unwrap_or(3_600)
            .max(30);

        let dedupe_max_entries = parse_env_usize("DEDUPE_MAX_ENTRIES")
            .or(file_cfg.dedupe_max_entries)
            .unwrap_or(50_000)
            .max(100);

        let ws_ping_secs = parse_env_u64("WS_PING_SECS")
            .or(file_cfg.ws_ping_secs)
            .unwrap_or(30)
            .max(5);

        let ws_idle_timeout_secs = parse_env_u64("WS_IDLE_TIMEOUT_SECS")
            .or(file_cfg.ws_idle_timeout_secs)
            .unwrap_or(90)
            .max(ws_ping_secs + 10);

        let mut chains = Vec::new();
        for mut chain in file_cfg.chains {
            chain.name = chain.name.trim().to_lowercase();
            if !chain.enabled {
                continue;
            }
            let env_prefix = chain.name.to_uppercase().replace('-', "_");
            let ws_override = non_empty_env(&format!("WS_RPC_{env_prefix}"));
            let http_override = non_empty_env(&format!("HTTP_RPC_{env_prefix}"));
            chain.ws_url = match ws_override {
                Some(u) => u,
                None => expand_env_placeholders(&chain.ws_url)?,
            };
            chain.http_url = match http_override {
                Some(u) => u,
                None => expand_env_placeholders(&chain.http_url)?,
            };
            validate_ws_url(&chain.name, &chain.ws_url)?;
            validate_http_url(&chain.name, &chain.http_url)?;
            chain.getlogs_chunk_size = chain.getlogs_chunk_size.clamp(1, 2_000);
            chain.max_backfill_blocks = chain.max_backfill_blocks.clamp(1, 50_000);
            chains.push(chain);
        }

        if chains.is_empty() {
            return Err(anyhow!("at least one enabled chain must be configured"));
        }

        Ok(Self {
            webhook_url,
            watcher_secret,
            watchlist_url,
            watchlist_file,
            health_bind,
            watchlist_refresh_secs,
            dedupe_ttl_secs,
            dedupe_max_entries,
            ws_ping_secs,
            ws_idle_timeout_secs,
            chains,
        })
    }
}

fn validate_ws_url(chain: &str, url: &str) -> Result<()> {
    if !url.starts_with("wss://") && !url.starts_with("ws://") {
        return Err(anyhow!(
            "chain {chain}: ws_url must start with wss:// or ws://"
        ));
    }
    Ok(())
}

fn validate_http_url(chain: &str, url: &str) -> Result<()> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err(anyhow!(
            "chain {chain}: http_url must start with https:// or http://"
        ));
    }
    Ok(())
}
