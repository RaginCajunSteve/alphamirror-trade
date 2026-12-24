import { createHash } from "node:crypto";
import {
  TRON_TOKEN_BY_ADDRESS,
  base58Decode,
  decodeAllowanceHex,
  encodeAllowanceParam,
  tronApiFetch,
} from "@/lib/tron";
import { isTronAddress } from "@/lib/validation";

function validOwner(address: unknown): address is string {
  if (typeof address !== "string" || address !== address.trim() || !isTronAddress(address)) return false;
  const bytes = base58Decode(address);
  if (!bytes || bytes.length !== 25 || bytes[0] !== 0x41) return false;
  const hash = createHash("sha256").update(bytes.subarray(0, 21)).digest();
  const checksum = createHash("sha256").update(hash).digest().subarray(0, 4);
  return checksum.equals(bytes.subarray(21));
}

export async function POST(req: Request) {
  const input = await req.json().catch(() => null);
  const owner = input?.ownerAddress;
  const token = input?.tokenAddress;
  if (!validOwner(owner) || typeof token !== "string" || !Object.hasOwn(TRON_TOKEN_BY_ADDRESS, token)) {
    return Response.json({ error: "Invalid TRON owner or unsupported TRC-20 token." }, { status: 400 });
  }

  try {
    const { data } = await tronApiFetch<{ result?: { result?: boolean }; constant_result?: string[] }>(
      "/wallet/triggerconstantcontract", {
        method: "POST",
        allowPublicNodeFallback: true,
        body: {
          owner_address: owner,
          contract_address: token,
          function_selector: "allowance(address,address)",
          parameter: encodeAllowanceParam(owner),
          visible: true,
        },
      },
    );
    if (data.result?.result === false || !Array.isArray(data.constant_result)) throw new Error();
    const allowance = decodeAllowanceHex(data.constant_result[0]).toString();
    return Response.json({ allowance }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "TRON node could not read the allowance." }, { status: 502 });
  }
}
