import { verificationRequest } from "@/lib/validation";
import {
  authError, createSessionToken, sessionCookie, sessionSecret, verifyChallengeAndSignature,
} from "@/lib/wallet-auth";

export async function POST(request: Request) {
  const parsed = verificationRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400 });
  const body = parsed.data;
  try {
    if (!await verifyChallengeAndSignature(body)) {
      return Response.json({ error: "Invalid or expired challenge or signature" }, { status: 401 });
    }
    const { address, chain } = body;
    const token = await createSessionToken(address, chain, await sessionSecret());
    return Response.json({ ok: true, address, chain }, {
      headers: { "Set-Cookie": sessionCookie(request, token), "Cache-Control": "no-store" },
    });
  } catch (error) {
    return authError(error);
  }
}
