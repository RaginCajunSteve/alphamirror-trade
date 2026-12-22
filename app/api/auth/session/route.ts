import { authError, getAuthenticatedSession } from "@/lib/wallet-auth";

export async function GET(request: Request) {
  try {
    const session = await getAuthenticatedSession(request);
    return Response.json(session
      ? { authenticated: true, address: session.sub, chain: session.chain }
      : { authenticated: false }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return authError(error);
  }
}
