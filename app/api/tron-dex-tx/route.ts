import { parseTronTxStatus, tronApiFetch } from "@/lib/tron";

export async function GET(req: Request) {
  const txid = new URL(req.url).searchParams.get("txid");
  if (!txid || !/^[a-f0-9]{64}$/i.test(txid)) {
    return Response.json({ error: "Invalid TRON transaction ID." }, { status: 400 });
  }

  try {
    const { data } = await tronApiFetch<{ receipt?: { result?: string }; blockNumber?: number }>(
      "/wallet/gettransactioninfobyid", {
        method: "POST",
        allowPublicNodeFallback: true,
        body: { value: txid },
      },
    );
    return Response.json(parseTronTxStatus(data), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "TRON node could not read the transaction status." }, { status: 502 });
  }
}
