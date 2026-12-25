import { BaseError, createPublicClient, encodeDeployData, http, keccak256, parseAbi, serializeTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };

const TOKEN_HASH = "a3afb3d523caafcaf40b92b500d7815c4b233001d78133c35937f04a753180b4";
const KEEPER = "0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946";
function alchemyBaseRpc(env) {
  const apiKey = env?.ALCHEMY_API_KEY?.trim();
  if (!apiKey) return null;
  return `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
}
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

export async function handleRpcCheck(request, env) {
  if (!await authorized(request)) return new Response(null, { status: 401 });
  const check = { rpc: "alchemy", httpStatus: null, chainId: null };
  const rpcUrl = alchemyBaseRpc(env);
  if (!rpcUrl) return Response.json(check);
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(10000),
    });
    check.httpStatus = response.status;
    if (response.ok) {
      const { result } = await response.json();
      if (typeof result === "string" && /^0x[0-9a-f]{1,16}$/i.test(result)) check.chainId = result;
    }
  } catch {
    // Keep unavailable fields null and never echo upstream errors.
  }
  return Response.json(check);
}

export async function handleDeployHook(request, env) {
  if (!await authorized(request)) return new Response(null, { status: 401 });
  // KV is eventually consistent. Serialize overlapping requests within this isolate.
  if (busy) return conflict();
  busy = true;
  const progress = { stage: "auth-done" };
  try {
    return await deploy(env, progress);
  } catch (err) {
    return failure(progress.stage, err);
  } finally {
    busy = false;
  }
}

// Only fixed library text is safe. Even non-hex messages can echo inputs.
const safeMessages = new Set([
  "HTTP request failed.",
  "The request took too long to respond.",
  "An internal error was received.",
  "An unknown RPC error occurred.",
]);

const safeNames = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "BaseError",
  "HttpRequestError", "TimeoutError", "RpcRequestError", "InternalRpcError",
  "UnknownRpcError", "InvalidParamsRpcError", "LimitExceededRpcError",
  "EstimateGasExecutionError", "ContractFunctionExecutionError", "CallExecutionError",
  "TransactionExecutionError", "WaitForTransactionReceiptTimeoutError",
  "InvalidAddressError", "InvalidPrivateKeyError", "InvalidBytesLengthError",
]);

function failure(stage, err) {
  const name = safeNames.has(err?.name) ? err.name : "Error";
  const parts = [name];
  const code = [err?.status, err?.code].find(Number.isSafeInteger);
  if (code !== undefined) parts.push(code);
  if (err instanceof BaseError && safeMessages.has(err.shortMessage)) parts.push(err.shortMessage);
  return Response.json({ error: "failed", stage, name, short: parts.join(" ") }, { status: 500 });
}

async function deploy(env, progress) {
  progress.stage = "load-key";
  const raw = env.MIRROR_KEEPER_PRIVATE_KEY?.trim();
  const key = raw?.replace(/^(["'])([\s\S]*)\1$/, "$2").trim().replace(/^0x/i, "");
  if (!key) return Response.json({ stage: progress.stage }, { status: 409 });

  progress.stage = "derive-account";
  const account = privateKeyToAccount(`0x${key}`);
  const deployer = account.address;
  if (deployer.toLowerCase() !== KEEPER.toLowerCase()) return conflict();

  progress.stage = "kv-read";
  const kv = env.DATA_KV;
  const previous = await kv.get(KEY, "json");
  if (previous) {
    const complete = previous.status === "confirmed" || (previous.status === "sent" && previous.blockNumber != null);
    return Response.json(previous, { status: complete ? 200 : 409 });
  }

  progress.stage = "chain-id";
  const rpcUrl = alchemyBaseRpc(env);
  if (!rpcUrl) return Response.json({ stage: "rpc-config" }, { status: 409 });
  const client = createPublicClient({
    chain: base,
    transport: http(rpcUrl, { retryCount: 0 }),
  });
  if (await client.getChainId() !== base.id) return conflict();
  progress.stage = "encode";
  const data = encodeDeployData({
    abi: artifact.abi,
    bytecode: `0x${artifact.bytecode}`,
    args: [deployer, "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x0000000000001ff3684f28c67538d4d072c22734"],
  });
  progress.stage = "rpc-reads";
  const [estimate, gasPrice, nonce, balance] = await Promise.all([
    client.estimateGas({ account: deployer, data }),
    client.getGasPrice(),
    client.getTransactionCount({ address: deployer, blockTag: "pending" }),
    client.getBalance({ address: deployer, blockTag: "pending" }),
  ]);
  const gas = (estimate * 120n + 99n) / 100n;
  const tx = { type: "legacy", chainId: base.id, nonce, data, gas, gasPrice };
  progress.stage = "l1-fee";
  // Base charges a separate L1 data fee in addition to execution gas.
  const l1Fee = await client.readContract({
    address: "0x420000000000000000000000000000000000000F",
    abi: parseAbi(["function getL1Fee(bytes) view returns (uint256)"]),
    functionName: "getL1Fee",
    args: [serializeTransaction(tx)],
  });
  progress.stage = "balance-check";
  if (balance < gas * gasPrice + (l1Fee * 120n + 99n) / 100n) return conflict();

  progress.stage = "sign";
  const serializedTransaction = await account.signTransaction(tx);
  const txHash = keccak256(serializedTransaction);
  const sent = { txHash, deployer, status: "sent" };
  progress.stage = "kv-mark";
  await kv.put(KEY, JSON.stringify(sent));
  const markedAt = Date.now();
  progress.stage = "broadcast";
  await client.sendRawTransaction({ serializedTransaction });
  progress.stage = "receipt";
  const receipt = await client.waitForTransactionReceipt({ hash: txHash, checkReplacement: false, timeout: 60_000 });
  if (receipt.transactionHash !== txHash) return conflict();
  const { contractAddress, blockNumber, gasUsed, effectiveGasPrice } = receipt;
  const success = receipt.status === "success" && contractAddress;
  const record = {
    ...sent, contractAddress, status: success ? "confirmed" : "reverted",
    blockNumber: String(blockNumber), gasUsed: String(gasUsed),
    effectiveGasPrice: String(effectiveGasPrice), feeWei: String(gasUsed * effectiveGasPrice),
  };
  progress.stage = "kv-final";
  // Workers KV accepts one write per second per key.
  const delay = 1100 - (Date.now() - markedAt);
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  await kv.put(KEY, JSON.stringify(record));
  return Response.json(record, { status: success ? 200 : 409 });
}
