import { tronApiFetch, validateSunSwapTemplate } from "@/lib/tron";
import { isTronAddress } from "@/lib/validation";

export async function POST(req: Request) {
  let body;
  try {
    const template = await req.json();
    const owner = template.ownerAddress;
    if (typeof owner !== "string" || owner !== owner.trim() || !isTronAddress(owner)) throw new Error();
    body = {
      owner_address: owner,
      contract_address: template.contractAddress,
      function_selector: template.functionSelector,
      parameter: validateSunSwapTemplate(template, owner),
      call_value: Number(template.callValueSun),
      fee_limit: template.feeLimitSun,
      visible: true,
    };
  } catch {
    return Response.json({ error: "Invalid SunSwap request or expired quote." }, { status: 400 });
  }

  try {
    const { data } = await tronApiFetch<{ result?: { result?: boolean }; transaction?: object }>(
      "/wallet/triggersmartcontract", { method: "POST", allowPublicNodeFallback: true, body },
    );
    if (!data.result?.result || !data.transaction) throw new Error();
    return Response.json({ transaction: data.transaction });
  } catch {
    return Response.json({ error: "TRON node could not build the transaction." }, { status: 502 });
  }
}
