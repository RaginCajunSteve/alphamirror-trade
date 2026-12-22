import { enqueueMirrorSignals, listQueue } from "@/lib/mirror-queue";
import { listMirrors } from "@/lib/storage";
import { mirrorQueueIngestSchema } from "@/lib/validation";
import { authError, getAuthenticatedSession, isOpsAdmin } from "@/lib/wallet-auth";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  if (await isOpsAdmin(request)) {
    return Response.json({ queue: await listQueue(25) }, { headers });
  }

  const session = await getAuthenticatedSession(request).catch(authError);
  if (session instanceof Response) return session;
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401, headers });

  const mirrors = await listMirrors(session.sub);
  const alphas = new Set(mirrors.map(mirror => mirror.alphaWallet.toLowerCase()));
  const queue = (await listQueue(25)).filter(entry => alphas.has(entry.alphaWallet.toLowerCase()));
  return Response.json({ queue }, { headers });
}

export async function POST(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!await isOpsAdmin(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  }

  const parsed = mirrorQueueIngestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload", issues: parsed.error.issues }, { status: 400, headers });
  }

  const rawSignals = "signals" in parsed.data ? parsed.data.signals : [parsed.data];
  const now = new Date().toISOString();
  const normalized = rawSignals.map((sig) => ({
    alphaWallet: sig.alphaWallet,
    chain: sig.chain.toLowerCase(),
    newTransfers: sig.newTransfers,
    timestamp: sig.timestamp ?? now,
    status: sig.status,
    ...(sig.txHash ? { txHash: sig.txHash } : {}),
    ...(sig.txType ? { txType: sig.txType } : {}),
    ...(sig.ledgerSeq ? { ledgerSeq: sig.ledgerSeq } : {}),
    ...(sig.detail ? { detail: sig.detail } : {}),
    executionMode: sig.executionMode ?? (sig.chain.toLowerCase() === "xrpl" ? "client_sign" : "paper"),
  }));

  const result = await enqueueMirrorSignals(normalized);
  return Response.json({ ok: true, ...result }, { headers });
}
