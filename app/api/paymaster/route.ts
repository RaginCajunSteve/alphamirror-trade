import {
  authError,
  getAuthenticatedSession,
} from "@/lib/wallet-auth";
import {
  PAYMASTER_CHAIN_IDS,
  PAYMASTER_METHODS,
  alchemyPaymasterUrl,
  consumeRateLimit,
  isHex,
  isSupportedPaymasterChain,
  parseChainId,
  readPaymasterConfig,
  validateSetupCallData,
  type EnvLike,
  type KvLike,
  type PaymasterMethod,
} from "@/lib/paymaster";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };
const MAX_BODY_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 8_000;

type RpcId = string | number | null;

async function runtimeEnv(): Promise<EnvLike> {
  let cf: EnvLike = {};
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    cf = (env ?? {}) as EnvLike;
  } catch {
    // Plain Node (next dev / tests) has no Cloudflare context.
  }
  return { ...(typeof process !== "undefined" ? process.env : {}), ...cf };
}

function rpcError(id: RpcId, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers: NO_STORE });
}

/** Read-only capability probe for the client. Never reveals keys, policy IDs, or upstream URLs. */
export async function GET() {
  const config = readPaymasterConfig(await runtimeEnv());
  return Response.json(
    { enabled: config.enabled, chains: [...PAYMASTER_CHAIN_IDS] },
    {
      // Public, non-personalized capability flags. Browsers revalidate every time; the edge
      // wrapper (lib/edge-cache.ts) may keep it for up to 60 s.
      headers: { "Cache-Control": "public, max-age=0, s-maxage=60" },
    },
  );
}

export async function POST(request: Request) {
  // 1. Authenticated wallet session required.
  let session;
  try {
    session = await getAuthenticatedSession(request);
  } catch (error) {
    return authError(error);
  }
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  if (session.chain !== "evm") return rpcError(null, -32001, "Gas sponsorship requires an EVM wallet session", 403);

  // 2. Same-origin only (browser wallets call from the page).
  const origin = request.headers.get("origin");
  if (origin) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host === (request.headers.get("host") ?? new URL(request.url).host);
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return rpcError(null, -32001, "Cross-origin paymaster requests are not allowed", 403);
  }

  // 3. Parse JSON-RPC body.
  const text = await request.text().catch(() => "");
  if (text.length > MAX_BODY_BYTES) return rpcError(null, -32600, "Request too large", 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, "Parse error");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return rpcError(null, -32600, "Invalid request");
  const rpc = body as { id?: unknown; method?: unknown; params?: unknown };
  const id: RpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;

  // 4. Sponsorship must be configured and not killed.
  const env = await runtimeEnv();
  const config = readPaymasterConfig(env);
  if (!config.enabled || !config.apiKey || !config.policyId) {
    return rpcError(id, -32000, "Gas sponsorship is not available");
  }

  if (typeof rpc.method !== "string" || !(PAYMASTER_METHODS as readonly string[]).includes(rpc.method)) {
    return rpcError(id, -32601, "Method not supported");
  }
  const method = rpc.method as PaymasterMethod;

  // 5. ERC-7677 params: [userOp, entryPoint, chainId, context?]
  if (!Array.isArray(rpc.params) || rpc.params.length < 3) return rpcError(id, -32602, "Invalid params");
  const [userOp, entryPoint, chainIdRaw] = rpc.params as [unknown, unknown, unknown];
  const chainId = parseChainId(chainIdRaw);
  if (!isSupportedPaymasterChain(chainId)) return rpcError(id, -32602, "Unsupported chain");
  if (!isHex(entryPoint)) return rpcError(id, -32602, "Invalid entryPoint");
  if (!userOp || typeof userOp !== "object" || Array.isArray(userOp)) return rpcError(id, -32602, "Invalid userOperation");
  const op = userOp as Record<string, unknown>;

  // 6. The UserOperation must belong to the signed-in wallet.
  if (typeof op.sender !== "string" || op.sender.toLowerCase() !== session.sub.toLowerCase()) {
    return rpcError(id, -32001, "UserOperation sender does not match the signed-in wallet");
  }

  // 7. Fail-closed callData allowlist.
  const verdict = validateSetupCallData(op.callData, chainId);
  if (!verdict.ok) return rpcError(id, -32002, "UserOperation is not eligible for gas sponsorship");

  // 8. Per-wallet and global daily limits.
  const kv = env.DATA_KV as KvLike | undefined;
  const limit = await consumeRateLimit(kv, session.sub, config);
  if (!limit.ok) {
    return limit.reason === "limited"
      ? rpcError(id, -32003, "Gas sponsorship limit reached", 429)
      : rpcError(id, -32004, "Gas sponsorship temporarily unavailable", 503);
  }

  // 9. Forward to Alchemy with the policy ID injected server-side (client context is dropped).
  const chainHex = "0x" + chainId.toString(16);
  const upstreamBody = {
    jsonrpc: "2.0",
    id: id ?? 1,
    method,
    params: [op, entryPoint, chainHex, { policyId: config.policyId }],
  };
  try {
    const upstream = await fetch(alchemyPaymasterUrl(chainId, config.apiKey), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const payload = (await upstream.json().catch(() => null)) as
      | { result?: unknown; error?: { code?: unknown; message?: unknown } }
      | null;
    if (!upstream.ok || !payload) return rpcError(id, -32005, "Gas sponsorship provider unavailable", 502);
    if (payload.error) {
      const code = typeof payload.error.code === "number" ? payload.error.code : -32005;
      const message = typeof payload.error.message === "string" ? payload.error.message.slice(0, 200) : "Sponsorship rejected";
      return rpcError(id, code, message);
    }
    return Response.json({ jsonrpc: "2.0", id, result: payload.result ?? null }, { headers: NO_STORE });
  } catch {
    return rpcError(id, -32005, "Gas sponsorship provider unavailable", 502);
  }
}
