import { getRevenueStats, listExecutions } from "@/lib/storage";
import {
  authError,
  getAuthenticatedSession,
  isOpsAdmin,
  matchesSession,
} from "@/lib/wallet-auth";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const includeRevenue = params.get("revenue") === "1";
  let user = params.get("user") ?? undefined;

  if (!(await isOpsAdmin(request))) {
    if (includeRevenue) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const session = await getAuthenticatedSession(request).catch(authError);
    if (session instanceof Response) return session;
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (params.getAll("user").some((value) => !matchesSession(session, value))) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    user = session.sub;
  }

  const executions = await listExecutions(user);
  const payload: Record<string, unknown> = {
    executions: executions.slice(-50).reverse(),
  };
  if (includeRevenue && !user) payload.revenue = await getRevenueStats();
  return Response.json(payload, { headers: { "Cache-Control": "private, no-store" } });
}
