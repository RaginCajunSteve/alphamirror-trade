import {
  getSubscription,
  deleteMirrors,
  listMirrors,
  updateMirrorsStatus,
  upsertMirror,
} from "@/lib/storage";
import { defaultLiveMirrorChainKeys } from "@/lib/execution-config";
import { isStellarAddress, isTronAddress, mirrorIds, mirrorMutation, STELLAR_ADDRESS_RE, XRPL_ADDRESS_RE } from "@/lib/validation";
import { tronBase58ToAbiHex20 } from "@/lib/tron";
import type { MirrorConfig } from "@/lib/types";
import {
  authError,
  getAuthenticatedSession,
  isOpsAdmin,
  matchesSession,
} from "@/lib/wallet-auth";

function error(message: string, status: number) {
  return Response.json({ error: message }, { status });
}

async function requireSession(request: Request) {
  const session = await getAuthenticatedSession(request).catch(authError);
  return session ?? error("Unauthorized", 401);
}

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const params = new URL(request.url).searchParams;
  if (await isOpsAdmin(request)) {
    return Response.json({ mirrors: await listMirrors(params.get("user") ?? undefined) }, { headers });
  }

  const session = await requireSession(request);
  if (session instanceof Response) return session;
  if (params.getAll("user").some((user) => !matchesSession(session, user))) {
    return error("Forbidden", 403);
  }
  return Response.json({ mirrors: await listMirrors(session.sub) }, { headers });
}

async function authorizeMutation(request: Request) {
  const session = await requireSession(request);
  if (session instanceof Response) return session;

  const params = new URL(request.url).searchParams;
  // Some mobile/proxy HTTP stacks send DELETE with an empty body stream; treat blank as {}.
  const text = await request.text().catch(() => "");
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return error("Invalid JSON object", 400);
  }
  const fields = body as Record<string, unknown>;
  for (const key of ["user", "userAddress"]) {
    if (
      params.getAll(key).some((user) => !matchesSession(session, user)) ||
      (Object.prototype.hasOwnProperty.call(fields, key) && !matchesSession(session, fields[key]))
    ) {
      return error("Forbidden", 403);
    }
  }
  const parsed = mirrorMutation.safeParse(body);
  if (!parsed.success) return error("Invalid request", 400);
  return { session, params, body: parsed.data };
}

async function requirePro(wallet: string) {
  return (await getSubscription(wallet)).plan === "pro"
    ? null : error("Live mirroring requires Pro.", 402);
}

function validateTronMirror(
  { alphaWallet, mode, allowedChains }: Pick<MirrorConfig, "alphaWallet" | "mode" | "allowedChains">,
  chain?: string,
) {
  if (!isTronAddress(alphaWallet)) {
    return chain === "tron" || allowedChains.includes("tron")
      ? error("TRON mirrors require a TRON T... alpha wallet", 400) : null;
  }
  if (!tronBase58ToAbiHex20(alphaWallet)) return error("Invalid TRON address checksum", 400);
  if (chain && chain !== "tron") return error("TRON wallets require chain tron", 400);
  if (!allowedChains.includes("tron")) return error("TRON wallets require allowedChains to include tron", 400);
  if (mode === "live") return error("TRON mirrors are paper-only. Sign live SunSwap V2 swaps in your wallet.", 400);
  return null;
}

export async function POST(request: Request) {
  const auth = await authorizeMutation(request);
  if (auth instanceof Response) return auth;
  const {
    alphaWallet,
    chain,
    mode = "paper",
    perTradeCapUsd = 500,
    dailyCapUsd = 2000,
    userRatioPct = 10,
    allowedChains,
  } = auth.body;

  if (!alphaWallet) {
    return error("Missing alphaWallet", 400);
  }

  const requestedChain = chain?.toLowerCase();
  const xrplTarget = XRPL_ADDRESS_RE.test(alphaWallet);
  if (requestedChain === "xrpl" && !xrplTarget) {
    return error("chain xrpl requires an XRPL r... alpha wallet", 400);
  }
  if (xrplTarget && requestedChain && requestedChain !== "xrpl") {
    return error("XRPL alpha wallets can only be mirrored on chain xrpl", 400);
  }
  const stellarTarget = STELLAR_ADDRESS_RE.test(alphaWallet);
  const nativeChain = xrplTarget ? "xrpl" : stellarTarget ? "stellar" : isTronAddress(alphaWallet) ? "tron" : null;
  const mirrorChains: MirrorConfig["allowedChains"] = allowedChains ??
    (nativeChain ? [nativeChain] : defaultLiveMirrorChainKeys());
  const tronError = validateTronMirror({ alphaWallet, mode, allowedChains: mirrorChains }, requestedChain);
  if (tronError) return tronError;
  if (xrplTarget && !mirrorChains.includes("xrpl")) {
    return error("XRPL alpha wallets require allowedChains to include xrpl", 400);
  }

  // Stellar G... alpha wallets are paper-only: default allowedChains ["stellar"], reject live mode.
  if (stellarTarget && !isStellarAddress(alphaWallet)) {
    return error("Invalid Stellar G... alpha wallet (checksum mismatch)", 400);
  }
  if (requestedChain === "stellar" && !stellarTarget) {
    return error("chain stellar requires a Stellar G... alpha wallet", 400);
  }
  if (stellarTarget && requestedChain && requestedChain !== "stellar") {
    return error("Stellar alpha wallets can only be mirrored on chain stellar", 400);
  }
  if (stellarTarget) {
    if (mode === "live") {
      return error("Stellar mirrors are paper-only; live Stellar execution is not available", 400);
    }
    if (!mirrorChains.includes("stellar")) {
      return error("Stellar alpha wallets require allowedChains to include stellar", 400);
    }
  }

  if (mode === "live") {
    const denied = await requirePro(auth.session.sub);
    if (denied) return denied;
  }

  const mirror: MirrorConfig = {
    id: `mirror-${crypto.randomUUID()}`,
    userAddress: auth.session.sub,
    alphaWallet,
    status: "active",
    mode,
    perTradeCapUsd,
    dailyCapUsd,
    userRatioPct,
    allowedChains: mirrorChains,
    denylistTokens: [],
    createdAt: new Date().toISOString(),
  };

  const saved = await upsertMirror(mirror);
  if (!saved) return error("Forbidden", 403);
  return Response.json({ mirror: saved });
}

export async function PATCH(request: Request) {
  const auth = await authorizeMutation(request);
  if (auth instanceof Response) return auth;
  const { session, body } = auth;

  if (body.ids) {
    if (!body.status) return error("Missing status", 400);
    const mirrors = await listMirrors();
    const ids = new Set(body.ids);
    for (const mirror of mirrors) {
      if (!ids.has(mirror.id) || !matchesSession(session, mirror.userAddress)) continue;
      if (!isTronAddress(mirror.alphaWallet)) continue;
      // Bulk PATCH only changes status. Validate the actual mirror before resuming it.
      if (body.mode === "live" || body.alphaWallet || body.chain || body.allowedChains) {
        return error("Use a single mirror id to edit a TRON paper mirror", 400);
      }
      if (body.status === "active") {
        const invalid = validateTronMirror(mirror, "tron");
        if (invalid) return invalid;
      }
    }
    if (body.status === "active" && mirrors.some(m =>
      ids.has(m.id) && m.mode === "live" && matchesSession(session, m.userAddress))) {
      const denied = await requirePro(session.sub);
      if (denied) return denied;
    }
    const result = await updateMirrorsStatus(body.ids, session.sub, body.status, mirrors);
    if (result.forbidden.length) return error("Forbidden", 403);
    if (!result.updated.length) return error("No mirrors updated", 404);
    return Response.json({ ok: true, ...result });
  }

  if (!body.id) return error("Missing mirror id", 400);
  const mirrors = await listMirrors();
  const existing = mirrors.find((m) => m.id === body.id);
  if (!existing) return error("Mirror not found", 404);
  if (!matchesSession(session, existing.userAddress)) return error("Forbidden", 403);

  if (isTronAddress(existing.alphaWallet) && body.alphaWallet && !isTronAddress(body.alphaWallet)) {
    return error("TRON mirrors require a TRON T... alpha wallet", 400);
  }

  const updated: MirrorConfig = {
    ...existing,
    ...body,
    userAddress: existing.userAddress,
    createdAt: existing.createdAt,
    id: existing.id,
  };
  const tronError = validateTronMirror(updated, body.chain?.toLowerCase());
  if (tronError) return tronError;
  if (body.mode === "live" || (body.status === "active" && updated.mode === "live")) {
    const denied = await requirePro(session.sub);
    if (denied) return denied;
  }
  const saved = await upsertMirror(updated);
  if (!saved) return error("Forbidden", 403);
  return Response.json({ mirror: saved });
}

export const PUT = PATCH;

export async function DELETE(request: Request) {
  const auth = await authorizeMutation(request);
  if (auth instanceof Response) return auth;
  const { session, body, params } = auth;
  const parsed = mirrorIds.safeParse(
    params.get("ids")?.split(",").map(id => id.trim()).filter(Boolean) ??
      (params.has("id") ? [params.get("id")] : body.ids ?? [body.id]),
  );
  if (!parsed.success) return error("Missing or invalid mirror ids", 400);

  const result = await deleteMirrors(parsed.data, session.sub);
  if (result.forbidden.length) return error("Forbidden", 403);
  if (!result.removed.length) return error("No mirrors removed", 404);
  return Response.json({ ok: true, ...result });
}
