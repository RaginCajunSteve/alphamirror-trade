#!/usr/bin/env node
/**
 * Syncs Binance Web3 public data into Alpha Mirror's DATA_KV.
 *
 * Why: Binance Web3 (web3.binance.com / www.binance.com) answers HTTP 403 to requests from the
 * Cloudflare Workers edge, while the same public endpoints answer 200 from US IPs (box, pi17)
 * and from GitHub-hosted runners. The Worker reads these KV entries and serves them even when
 * its own direct fetch is refused.
 *
 * Read-only public data. No keys required. Writes only the binance-* KV keys.
 * Usage: node scripts/binance-web3-kv-sync.mjs [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const KV_NAMESPACE_ID = "d17fd1e288ee414c9a1b89db3996a7a6";
const LB_URL = "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query";
const POS_URL = "https://web3.binance.com/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai";
const SITE = process.env.ALPHAMIRROR_SITE ?? "https://alphamirror.trade";
const DRY = process.argv.includes("--dry-run");
const KV_TTL = 3 * 24 * 3600;
const MAX_HOLDINGS_WALLETS = 400;

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { "Accept-Encoding": "identity", Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${new URL(url).pathname}`);
  return res.json();
}

async function leaderboardPage(period, pageNo) {
  const u = `${LB_URL}?chainId=56&period=${period}&tag=ALL&sortBy=0&orderBy=0&pageNo=${pageNo}&pageSize=20`;
  const body = await getJson(u, { "User-Agent": "alphamirror-binance-web3/1.0" });
  if (body?.code !== "000000" || !Array.isArray(body?.data?.data)) throw new Error("bad leaderboard payload");
  return body.data.data;
}

async function leaderboardPeriod(period) {
  const rows = [];
  const seen = new Set();
  let ok = false;
  for (const page of [0, 2]) {
    try {
      for (const r of await leaderboardPage(period, page)) {
        const a = typeof r?.address === "string" ? r.address.toLowerCase() : "";
        if (!a || seen.has(a)) continue;
        seen.add(a);
        rows.push(r);
      }
      ok = true;
    } catch (e) {
      console.error(`leaderboard ${period} page ${page}: ${e.message}`);
    }
  }
  return ok ? rows : null;
}

const CHAIN_IDS = { bsc: "56", ethereum: "1", base: "8453", solana: "CT_501" };
function pickChain(address, chains) {
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) && !address.startsWith("0x")) return "solana";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  for (const c of chains ?? []) if (CHAIN_IDS[c] && c !== "solana") return c;
  return null;
}
const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
function mapHoldings(list) {
  if (!Array.isArray(list)) return [];
  const rows = [];
  for (const r of list) {
    const qty = num(r.remainQty);
    if (qty === null || qty <= 0) continue;
    const price = num(r.price);
    rows.push({
      symbol: typeof r.symbol === "string" ? r.symbol : "?",
      name: typeof r.name === "string" ? r.name : "",
      contractAddress: typeof r.contractAddress === "string" ? r.contractAddress : "",
      quantity: qty,
      priceUsd: price,
      valueUsd: price !== null ? qty * price : null,
      change24hPct: num(r.percentChange24h),
      riskLevel: typeof r.riskLevel === "string" ? r.riskLevel : null,
    });
  }
  rows.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  return rows;
}

async function holdingsFor(address, chains) {
  const chain = pickChain(address, chains);
  if (!chain) return null;
  const chainId = CHAIN_IDS[chain];
  const norm = chain === "solana" ? address : address.toLowerCase();
  const qs = new URLSearchParams({ chainId, address: norm, offset: "0" });
  const body = await getJson(`${POS_URL}?${qs}`, {
    clienttype: "web",
    clientversion: "1.2.0",
    "User-Agent": "binance-web3/1.4 (Skill)",
  });
  if (body?.code !== "000000") return null;
  const all = mapHoldings(body.data?.list);
  const now = Date.now();
  return {
    key: `binance-holdings:v1:${chainId}:${norm}`,
    value: {
      at: now,
      data: {
        chain,
        chainId,
        address: norm,
        holdings: all.slice(0, 15),
        totalValueUsd: Number(all.reduce((s, h) => s + (h.valueUsd ?? 0), 0).toFixed(2)),
        fetchedAt: new Date(now).toISOString(),
        source: "binance-web3",
      },
    },
  };
}

async function main() {
  const bulk = [];
  const periods = {};
  for (const p of ["30d", "90d", "7d"]) {
    const rows = await leaderboardPeriod(p);
    if (rows) periods[p] = rows;
  }
  if (Object.keys(periods).length === 0) {
    console.error("No Binance leaderboard data fetched; leaving KV unchanged.");
    process.exit(2);
  }
  bulk.push({
    key: "binance-bsc-leaderboard:v1",
    value: JSON.stringify({ fetchedAt: Date.now(), periods }),
    expiration_ttl: KV_TTL,
  });
  console.log("leaderboard rows:", Object.fromEntries(Object.entries(periods).map(([k, v]) => [k, v.length])));

  // Holdings for wallets shown on the site (site leaderboard) plus Binance BSC rows.
  const targets = new Map();
  try {
    // alphamirror.trade answers 403 to GitHub runners, so read the repo snapshots first.
    const { readFileSync } = await import("node:fs");
    const elite = JSON.parse(readFileSync(new URL("../data/leaderboard-elite.json", import.meta.url), "utf8"));
    for (const w of elite.wallets ?? []) if (w?.address) targets.set(w.address, w.chainsActive ?? []);
    const cands = JSON.parse(readFileSync(new URL("../data/leaderboard-candidates.json", import.meta.url), "utf8"));
    for (const c of Array.isArray(cands) ? cands : cands.wallets ?? []) {
      if (c?.address && !targets.has(c.address)) targets.set(c.address, c.chains ?? []);
    }
  } catch (e) {
    console.error("repo snapshots:", e.message);
  }
  try {
    const site = await getJson(`${SITE}/api/leaderboard?window=30d`, { "User-Agent": "Mozilla/5.0 (alphamirror kv sync)" });
    for (const w of site.wallets ?? []) targets.set(w.address, w.chainsActive ?? []);
  } catch (e) {
    console.error("site leaderboard:", e.message);
  }
  console.log("holdings targets:", targets.size);
  for (const rows of Object.values(periods)) for (const r of rows) if (r?.address) targets.set(String(r.address).toLowerCase(), ["bsc"]);

  let ok = 0;
  let fail = 0;
  const list = [...targets.entries()].slice(0, MAX_HOLDINGS_WALLETS);
  for (const [addr, chains] of list) {
    try {
      const h = await holdingsFor(addr, chains);
      if (h) {
        bulk.push({ key: h.key, value: JSON.stringify(h.value), expiration_ttl: KV_TTL });
        ok++;
      }
    } catch {
      fail++;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log(`holdings: ${ok} stored, ${fail} failed, of ${list.length} wallets`);

  if (DRY) {
    console.log(`dry-run: ${bulk.length} KV entries`);
    return;
  }
  const dir = mkdtempSync(path.join(tmpdir(), "binance-kv-"));
  const file = path.join(dir, "bulk.json");
  writeFileSync(file, JSON.stringify(bulk));
  execFileSync("npx", ["wrangler", "kv", "bulk", "put", file, `--namespace-id=${KV_NAMESPACE_ID}`, "--remote"], {
    stdio: "inherit",
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
