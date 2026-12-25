mod alchemy;
mod binance;
mod bulk;

use anyhow::Result;
use clap::{Parser, Subcommand};
use std::process::ExitCode;

#[derive(Parser)]
struct Args {
    /// Suppress KV writes and local cache updates.
    #[arg(long, global = true)]
    dry_run: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Fetch public leaderboard and holdings data for DATA_KV.
    BinanceWeb3,
    /// Synchronize indexer caches in DESK_KV_DIR.
    AlchemyCache {
        #[command(subcommand)]
        mode: alchemy::Mode,
    },
}

#[tokio::main]
async fn main() -> Result<ExitCode> {
    let args = Args::parse();
    match args.command {
        Command::AlchemyCache { mode } => {
            // A cache miss only causes the indexer to fetch more history.
            if let Err(error) = alchemy::sync(mode, args.dry_run).await {
                eprintln!("alchemy-cache skipped: {error}");
            }
        }
        Command::BinanceWeb3 => {
            if !binance::sync(args.dry_run).await? {
                return Ok(ExitCode::from(2));
            }
        }
    }
    Ok(ExitCode::SUCCESS)
}
