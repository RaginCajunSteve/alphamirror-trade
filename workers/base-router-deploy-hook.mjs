import { createPublicClient, encodeDeployData, http, keccak256, parseAbi, serializeTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };

const TOKEN_HASH = "a3afb3d523caafcaf40b92b500d7815c4b233001d78133c35937f04a753180b4";
const KEEPER = "0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946";
const KEY = "tmp:base-router-deploy:v1";
let busy = false;

async function authorized(request) {
  const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization"));
  if (!match) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  let diff = 0;
  for (let i = 0; i < TOKEN_HASH.length; i++) diff |= hex.charCodeAt(i) ^ TOKEN_HASH.charCodeAt(i);
  return diff === 0;
}

const conflict = () => new Response(null, { status: 409 });

export async function handleDeployHook(request, env) {
  if (!await authorized(request)) return new Response(null, { status: 401 });
  // KV is eventually consistent. Serialize overlapping requests within this isolate.
  if (busy) return conflict();
  busy = true;
  try {
    return await deploy(env);
  } catch {
    // RPC and signing exceptions can contain sensitive inputs.
    return new Response(null, { status: 500 });
  } finally {
    busy = false;
  }
}

async function deploy(env) {
  const key = env.MIRROR_KEEPER_PRIVATE_KEY.replace(/^0x/i, "");
  const account = privateKeyToAccount(`0x${key}`);
  const deployer = account.address;
  if (deployer.toLowerCase() !== KEEPER.toLowerCase()) return conflict();

  const kv = env.DATA_KV;
  const previous = await kv.get(KEY, "json");
  if (previous) {
    const complete = previous.status === "confirmed" || (previous.status === "sent" && previous.blockNumber != null);
    return Response.json(previous, { status: complete ? 200 : 409 });
  }

  const client = createPublicClient({
    chain: base,
    transport: http(env.RPC_URL_BASE || "https://mainnet.base.org", { retryCount: 0 }),
  });
  if (await client.getChainId() !== base.id) return conflict();
  const data = encodeDeployData({
    abi: artifact.abi,
    bytecode: `0x${artifact.bytecode}`,
    args: [deployer, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x0000000000001ff3684f28c67538d4d072c22734"],
  });
  const [estimate, gasPrice, nonce, balance] = await Promise.all([
    client.estimateGas({ account: deployer, data }),
    client.getGasPrice(),
    client.getTransactionCount({ address: deployer, blockTag: "pending" }),
    client.getBalance({ address: deployer, blockTag: "pending" }),
  ]);
  const gas = (estimate * 120n + 99n) / 100n;
  const tx = { type: "legacy", chainId: base.id, nonce, data, gas, gasPrice };
  // Base charges a separate L1 data fee in addition to execution gas.
  const l1Fee = await client.readContract({
    address: "0x420000000000000000000000000000000000000F",
    abi: parseAbi(["function getL1Fee(bytes) view returns (uint256)"]),
    functionName: "getL1Fee",
    args: [serializeTransaction(tx)],
  });
  if (balance < gas * gasPrice + (l1Fee * 120n + 99n) / 100n) return conflict();

  const serializedTransaction = await account.signTransaction(tx);
  const txHash = keccak256(serializedTransaction);
  const sent = { txHash, deployer, status: "sent" };
  await kv.put(KEY, JSON.stringify(sent));
  const markedAt = Date.now();
  await client.sendRawTransaction({ serializedTransaction });
  const receipt = await client.waitForTransactionReceipt({ hash: txHash, checkReplacement: false, timeout: 60_000 });
  if (receipt.transactionHash !== txHash) return conflict();
  const { contractAddress, blockNumber, gasUsed, effectiveGasPrice } = receipt;
  const success = receipt.status === "success" && contractAddress;
  const record = {
    ...sent, contractAddress, status: success ? "confirmed" : "reverted",
    blockNumber: String(blockNumber), gasUsed: String(gasUsed),
    effectiveGasPrice: String(effectiveGasPrice), feeWei: String(gasUsed * effectiveGasPrice),
  };
  // Workers KV accepts one write per second per key.
  const delay = 1100 - (Date.now() - markedAt);
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  await kv.put(KEY, JSON.stringify(record));
  return Response.json(record, { status: success ? 200 : 409 });
}
