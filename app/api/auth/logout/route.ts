import { sessionCookie } from "@/lib/wallet-auth";

export async function POST(request: Request) {
  return Response.json({ ok: true }, { headers: { "Set-Cookie": sessionCookie(request, "") } });
}
