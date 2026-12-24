import { tronApiFetch } from "@/lib/tron";

export async function POST(req: Request) {
  const transaction = await req.json().catch(() => null);
  const signatures = transaction?.signature;
  if (!Array.isArray(transaction?.raw_data?.contract) || !transaction.raw_data.contract.length ||
      typeof transaction.txID !== "string" || !/^[a-f0-9]{64}$/i.test(transaction.txID) ||
      !Array.isArray(signatures) || !signatures.length ||
      !signatures.every((s) => typeof s === "string" && /^[a-f0-9]{130}$/i.test(s))) {
    return Response.json({ error: "Expected a signed TRON transaction." }, { status: 400 });
  }
  try {
    const { data } = await tronApiFetch<{ result?: boolean; txid?: string }>(
      "/wallet/broadcasttransaction", { method: "POST", allowPublicNodeFallback: true, body: transaction },
    );
    if (!data.result) throw new Error();
    return Response.json({ txid: data.txid || transaction.txID });
  } catch {
    return Response.json({ error: "TRON broadcast failed. Check the transaction on TronScan before retrying." }, { status: 502 });
  }
}
