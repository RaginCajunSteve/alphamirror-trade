
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// cloudflare-lowest-cost-keeper.js
var FREE_BSC_RPCS = [
  "https://bsc-dataseed.bnbchain.org",
  "https://bsc-dataseed.nariox.org",
  "https://bsc.publicnode.com",
  "https://bsc-mainnet.public.blastapi.io",
  "https://rpc.ankr.com/bsc",
  "https://bsc-dataseed-public.bnbchain.org",
  "https://bsc.nodereal.io"
];
var PANCAKE_V2_ROUTER = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
var SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
var TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
async function jsonRpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  const json = await res.json();
  if (json.error) throw new Error(JSON.stringify(json.error));
  return json.result;
}
__name(jsonRpc, "jsonRpc");
async function getFreeBscProvider() {
  for (const rpc of FREE_BSC_RPCS) {
    try {
      const block = await jsonRpc(rpc, "eth_blockNumber");
      if (block) {
        console.log(`Using BSC RPC: ${rpc}`);
        return rpc;
      }
    } catch {
      console.warn(`BSC RPC failed: ${rpc}`);
    }
  }
  throw new Error("No working free BSC RPC");
}
__name(getFreeBscProvider, "getFreeBscProvider");
async function getLogs(rpc, params) {
  return jsonRpc(rpc, "eth_getLogs", [params]);
}
__name(getLogs, "getLogs");
async function getTransactionReceipt(rpc, txHash) {
  return jsonRpc(rpc, "eth_getTransactionReceipt", [txHash]);
}
__name(getTransactionReceipt, "getTransactionReceipt");
const allowedMethods = new Set([
  "getLatestBlockhash", "getRecentBlockhash", "sendTransaction", "getSignatureStatuses",
  "getTransaction", "getAccountInfo", "getBalance", "getTokenAccountBalance",
  "getFeeForMessage", "simulateTransaction", "getBlockHeight", "isBlockhashValid", "getSlot"
]);

function allowedOrigin(origin) {
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && ["alphamirror.trade", "www.alphamirror.trade"].includes(url.host);
  } catch {
    return false;
  }
}

async function proxySolana(request, env) {
  if (request.method !== "POST") return new Response("POST required", { status: 405 });
  if (!allowedOrigin(request.headers.get("Origin"))) return new Response("Forbidden", { status: 403 });
  if (!env.HELIUS_API_KEY) return new Response("Unavailable", { status: 503 });

  const limit = 64 * 1024;
  const tooLarge = () => new Response("Payload too large", { status: 413 });
  if (Number(request.headers.get("Content-Length")) > limit) return tooLarge();
  let payload;
  try {
    const reader = request.body.getReader();
    const buffer = new Uint8Array(limit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) {
        reader.cancel().catch(() => {});
        return tooLarge();
      }
      buffer.set(value, size);
      size += value.length;
    }
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const calls = Array.isArray(payload) ? payload : [payload];
  if (!calls.length || !calls.every(call => allowedMethods.has(call?.method))) {
    return new Response("Forbidden", { status: 403 });
  }

  const failure = () => new Response("RPC unavailable", { status: 502 });
  try {
    const key = encodeURIComponent(env.HELIUS_API_KEY);
    const upstream = await fetch("https://mainnet.helius-rpc.com/?api-key=" + key, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!upstream.ok) return failure();
    const body = await upstream.text();
    const rpc = JSON.parse(body);
    // Inspect decoded strings too, but preserve large integers in the original JSON.
    for (const text of [body, JSON.stringify(rpc)]) {
      if (text.includes(env.HELIUS_API_KEY) || text.includes(key) || text.includes("mainnet.helius-rpc.com")) {
        return failure();
      }
    }
    return new Response(body, { headers: { "Content-Type": "application/json" } });
  } catch {
    return failure();
  }
}

const encoder = new TextEncoder();

function decodeBase64Url(value) {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  if (btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== value) {
    throw new Error("Invalid base64url");
  }
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

// Standalone Worker counterpart of lib/wallet-auth.ts. Times are Unix seconds.
async function walletSession(request, secret) {
  const bearer = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i);
  const token = bearer?.[1] ?? request.headers.get("Cookie")?.match(/(?:^|;\s*)am_session=([^;]+)/)?.[1];
  if (!token || token.length > 1024) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || parts[1].length !== 43) return null;
  try {
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, decodeBase64Url(parts[1]), encoder.encode(parts[0]))) return null;
    const { sub, chain, iat, exp } = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat > now || exp <= now || exp - iat !== 86400 ||
        typeof sub !== "string" || !sub || !["evm", "solana"].includes(chain)) return null;
    return { sub, chain };
  } catch {
    return null;
  }
}

function matchesUser(session, userId) {
  return session.chain === "evm" && /^0x[0-9a-f]{40}$/i.test(session.sub)
    ? typeof userId === "string" && userId.toLowerCase() === session.sub.toLowerCase()
    : userId === session.sub;
}

async function warmLeaderboard() {
  for (const window of ["30d", "90d", "180d"]) {
    try {
      const response = await fetch(`https://alphamirror.trade/api/leaderboard?window=${window}&refresh=1`, {
        redirect: "manual",
        signal: AbortSignal.timeout(25_000)
      });
      await response.body?.cancel();
      console.log("[Leaderboard]", window, response.status);
    } catch {
      console.log("[Leaderboard]", window, "failed");
    }
  }
}

var cloudflare_lowest_cost_keeper_default = {
  async scheduled(event, env) {
    console.log("[Keeper] Cron tick");
    try {
      await runBscDetection(env);
    } catch (e) {
      console.error("BSC cron error", e);
    }
    await warmLeaderboard();
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/solana-rpc") return proxySolana(request, env);
    if (url.pathname === "/solana-webhook") {
      if (request.method !== "POST") return new Response("POST required", { status: 405 });
      const expected = encoder.encode(env.HELIUS_WEBHOOK_AUTH || "");
      const supplied = encoder.encode(request.headers.get("Authorization") || "");
      if (!expected.length || expected.length !== supplied.length || !crypto.subtle.timingSafeEqual(expected, supplied)) {
        return new Response("Unauthorized", { status: 401 });
      }
      return handleSolanaWebhook(request, env);
    }
    const pending = url.pathname === "/pending-mirrors" || url.pathname === "/pending-bsc";
    const solana = url.pathname === "/record-solana-mirror";
    if (pending || solana || url.pathname === "/mark-bsc-mirror-done") {
      const method = pending ? "GET" : "POST";
      if (request.method !== method) return new Response(method + " required", { status: 405 });
      if (!env.SESSION_SECRET) return new Response("Unavailable", { status: 503 });
      const session = await walletSession(request, env.SESSION_SECRET);
      if (!session) return new Response("Unauthorized", { status: 401 });
      if (pending) {
        if (url.searchParams.getAll("userId").some(id => !matchesUser(session, id))) {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.pathname === "/pending-mirrors") return getUnifiedPendingMirrors(session.sub, env);
        const res = await env.DB.prepare(`SELECT *, 'bsc' as chain FROM pending_bsc_mirrors WHERE user_id=? AND status='pending' ORDER BY detected_at DESC LIMIT 5`).bind(session.sub).all();
        return Response.json({ pending: res.results || [] }, { headers: { "Cache-Control": "private, no-store" } });
      }
      const data = await request.json().catch(() => null);
      if (data?.userId !== undefined && !matchesUser(session, data.userId)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (typeof data?.alpha !== "string" || !data.alpha.trim()) {
        return new Response("alpha required", { status: 400 });
      }
      const table = solana ? "pending_solana_mirrors" : "pending_bsc_mirrors";
      const tx = solana ? data.jupiterTx : data.txHash;
      try {
        await env.DB.prepare(`UPDATE ${table} SET status = 'done', executed_tx = ? WHERE user_id = ? AND alpha_wallet = ?`).bind(tx || "", session.sub, data.alpha).run();
      } catch {
        return new Response("Mirror update failed", { status: 500 });
      }
      return new Response("ok");
    }
    if (url.pathname === "/health" || url.pathname.endsWith("/health")) {
      return Response.json({
        status: "ok",
        cost: "zero",
        solanaBoost: !!env.HELIUS_API_KEY
      });
    }
    return new Response("AlphaMirror Lowest-Cost Keeper");
  }
};
async function runBscDetection(env) {
  const bscRpc = await getFreeBscProvider();
  const bscAlphas = await getTrackedBscAlphas(env);
  if (!bscAlphas.length) {
    console.log("No BSC alphas configured yet");
    return;
  }
  const latestHex = await jsonRpc(bscRpc, "eth_blockNumber");
  const latest = parseInt(latestHex, 16);
  const fromBlock = "0x" + (latest - 400).toString(16);
  for (const alpha of bscAlphas) {
    const moves = await fetchBscSwaps(bscRpc, alpha.address.toLowerCase(), fromBlock);
    for (const move of moves) {
      const mirrors = await getActiveMirrors(alpha.address, "bsc", env);
      for (const mirror of mirrors) {
        const scaled = calculateScaled(move.amountIn, mirror.caps);
        if (BigInt(scaled || "0") <= 0n) continue;
        await storePending({
          userId: mirror.userId,
          alpha: alpha.address,
          chain: "bsc",
          tokenIn: move.tokenIn,
          tokenOut: move.tokenOut,
          amountIn: scaled,
          moveTx: move.txHash,
          detectedAt: Date.now()
        }, env);
      }
    }
  }
}
__name(runBscDetection, "runBscDetection");
async function fetchBscSwaps(rpc, alphaAddr, fromBlock) {
  const padded = "0x" + alphaAddr.slice(2).padStart(64, "0");
  const logs = await getLogs(rpc, {
    address: PANCAKE_V2_ROUTER,
    fromBlock,
    toBlock: "latest",
    topics: [SWAP_TOPIC, null, padded]
  });
  const moves = [];
  for (const log of logs) {
    try {
      const data = log.data;
      const amount0In = BigInt("0x" + data.slice(2, 66)).toString();
      const amount1In = BigInt("0x" + data.slice(66, 130)).toString();
      // Validate both output words before processing the swap.
      BigInt("0x" + data.slice(130, 194));
      BigInt("0x" + data.slice(194, 258));
      const txHash = log.transactionHash;
      const receipt = await getTransactionReceipt(rpc, txHash);
      let tokenIn = "0xUNKNOWN", tokenOut = "0xUNKNOWN", amountIn = "0";
      const transfers = receipt.logs.filter(
        (l) => l.topics && l.topics[0] === TRANSFER_TOPIC && (l.topics[1] && l.topics[1].toLowerCase().includes(alphaAddr.slice(2)) || l.topics[2] && l.topics[2].toLowerCase().includes(alphaAddr.slice(2)))
      );
      if (transfers.length > 0) {
        const outT = transfers.find((t) => t.topics[1] && t.topics[1].toLowerCase().includes(alphaAddr.slice(2)));
        const inT = transfers.find((t) => t.topics[2] && t.topics[2].toLowerCase().includes(alphaAddr.slice(2)));
        if (outT) {
          tokenIn = "0x" + outT.address.slice(2).toLowerCase().padStart(40, "0");
          amountIn = BigInt("0x" + outT.data.slice(2)).toString();
        }
        if (inT) tokenOut = "0x" + inT.address.slice(2).toLowerCase().padStart(40, "0");
      } else {
        amountIn = BigInt(amount0In) > 0n ? amount0In : amount1In;
      }
      moves.push({ txHash, tokenIn, tokenOut, amountIn, block: log.blockNumber });
    } catch (e) {
      console.warn("BSC parse error for log", e);
    }
  }
  return moves.filter((m) => m.amountIn !== "0");
}
__name(fetchBscSwaps, "fetchBscSwaps");
async function handleSolanaWebhook(request, env) {
  let events;
  try {
    events = await request.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const list = Array.isArray(events) ? events : [events];
  for (const ev of list) {
    try {
      if (!isSolanaMove(ev)) continue;
      const move = parseSolana(ev);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO solana_moves (wallet, signature, type, token_in, token_out, amount_in, amount_out, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(move.wallet, move.signature, move.type, move.tokenIn, move.tokenOut, move.amountIn, move.amountOut, move.timestamp).run();
      const mirrors = await getActiveMirrors(move.wallet, "solana", env);
      for (const m of mirrors) {
        const scaled = calculateScaled(move.amountIn, m.caps);
        await storePending({
          userId: m.userId,
          alpha: move.wallet,
          chain: "solana",
          tokenIn: move.tokenIn,
          tokenOut: move.tokenOut,
          amountIn: scaled,
          moveTx: move.signature,
          detectedAt: Date.now()
        }, env);
      }
    } catch {
      console.error("Solana webhook event failed");
    }
  }
  return new Response("ok");
}
__name(handleSolanaWebhook, "handleSolanaWebhook");
function isSolanaMove(ev) {
  return ev?.type === "SWAP" || (ev?.instructions || []).some((i) => i.program === "Jupiter" || i.programId?.includes("JUP"));
}
__name(isSolanaMove, "isSolanaMove");
function parseSolana(ev) {
  return {
    wallet: ev.feePayer || ev.account || ev.signer,
    signature: ev.signature || ev.transactionSignature,
    type: "SWAP",
    tokenIn: ev.tokenTransfers?.[0]?.mint,
    tokenOut: ev.tokenTransfers?.[1]?.mint,
    amountIn: ev.tokenTransfers?.[0]?.amount || "0",
    amountOut: ev.tokenTransfers?.[1]?.amount || "0",
    timestamp: ev.timestamp || Math.floor(Date.now() / 1e3)
  };
}
__name(parseSolana, "parseSolana");
async function storePending(data, env) {
  const isBsc = data.chain === "bsc";
  const table = isBsc ? "pending_bsc_mirrors" : "pending_solana_mirrors";
  const sql = isBsc ? `INSERT OR IGNORE INTO ${table} (user_id, alpha_wallet, token_in, token_out, amount_in, move_tx, detected_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')` : `INSERT OR IGNORE INTO ${table} (user_id, alpha_wallet, move_signature, scaled_amount, created_at, status) VALUES (?, ?, ?, ?, ?, 'pending')`;
  const binds = isBsc ? [data.userId, data.alpha, data.tokenIn, data.tokenOut, data.amountIn, data.moveTx, data.detectedAt] : [data.userId, data.alpha, data.moveTx, data.amountIn, data.detectedAt];
  await env.DB.prepare(sql).bind(...binds).run();
}
__name(storePending, "storePending");
async function getUnifiedPendingMirrors(userId, env) {
  const [bscRes, solRes] = await Promise.all([
    env.DB.prepare(`SELECT *, 'bsc' as chain FROM pending_bsc_mirrors WHERE user_id=? AND status='pending' ORDER BY detected_at DESC LIMIT 5`).bind(userId).all(),
    env.DB.prepare(`SELECT p.*, 'solana' as chain, p.scaled_amount AS amount_in, m.token_in, m.token_out
      FROM pending_solana_mirrors p LEFT JOIN solana_moves m
      ON m.signature = p.move_signature AND m.wallet = p.alpha_wallet
      WHERE p.user_id=? AND p.status='pending' ORDER BY p.created_at DESC LIMIT 5`).bind(userId).all()
  ]);
  return Response.json({ pending: [...bscRes.results || [], ...solRes.results || []] }, { headers: { "Cache-Control": "private, no-store" } });
}
__name(getUnifiedPendingMirrors, "getUnifiedPendingMirrors");
async function getActiveMirrors(alpha, chain, env) {
  const res = await env.DB.prepare(
    `SELECT user_id as userId, caps FROM user_mirrors WHERE alpha_wallet=? AND chain=? AND active=1`
  ).bind(alpha, chain).all();
  return (res.results || []).map((r) => ({ userId: r.userId, caps: r.caps ? JSON.parse(r.caps) : {} }));
}
__name(getActiveMirrors, "getActiveMirrors");
async function getTrackedBscAlphas(env) {
  const res = await env.DB.prepare(
    `SELECT DISTINCT alpha_wallet as address FROM user_mirrors WHERE chain = 'bsc' AND active = 1`
  ).all();
  if (res.results && res.results.length > 0) {
    return res.results;
  }
  return [{ address: "0x26a6dd9e44b1a095bf64f96dd1351c0b6ff37100" }];
}
__name(getTrackedBscAlphas, "getTrackedBscAlphas");
function calculateScaled(original, caps = {}) {
  if (!original) return "0";
  const per = caps.perTrade || original;
  return BigInt(per) < BigInt(original) ? per.toString() : original.toString();
}
__name(calculateScaled, "calculateScaled");
export {
  cloudflare_lowest_cost_keeper_default as default
};
//# sourceMappingURL=cloudflare-lowest-cost-keeper.js.map

