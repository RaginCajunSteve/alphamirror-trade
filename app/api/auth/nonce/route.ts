import { authError, issueChallenge, validWallet } from "@/lib/wallet-auth";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const address = params.get("address");
  const chain = params.get("chain");
  if (!address || (chain !== "evm" && chain !== "solana") || !validWallet(address, chain)) {
    return Response.json({ error: "Invalid wallet" }, { status: 400 });
  }
  try {
    return Response.json(await issueChallenge(address, chain), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return authError(error);
  }
}
