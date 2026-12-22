import { listQueue } from "@/lib/mirror-queue";
import { listMirrors } from "@/lib/storage";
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
