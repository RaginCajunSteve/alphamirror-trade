/**
 * Client-side EIP-5792 helpers for 1-click live-mirror setup.
 *
 * Everything here is best-effort: wallets that do not implement EIP-5792 (or
 * reject wallet_sendCalls) fall back to the existing step-by-step flow.
 */
import { encodeFunctionData, numberToHex, parseAbi, parseUnits, type Hex } from "viem";

export interface Eip1193Like {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface SetupCall {
  to: Hex;
  data: Hex;
  value: Hex;
}

export interface ChainCapabilities {
  /** Wallet can execute the calls atomically (EIP-7702 / smart account). */
  atomic: boolean;
  /** Wallet advertises the ERC-7677 paymasterService capability. */
  paymaster: boolean;
}

export interface SendCallsRequest {
  version: "2.0.0";
  from: Hex;
  chainId: Hex;
  atomicRequired: true;
  calls: { to: Hex; data: Hex; value: Hex }[];
  capabilities?: { paymasterService: { url: string } };
}

export const BATCH_SETUP_CHAIN_IDS = [10, 8453, 42161] as const;

const ROUTER_ABI = parseAbi([
  "function setMirrorConfig(address alphaWallet, uint256 maxPerTradeUsd, uint256 maxDailyUsd, uint256 userRatioBps)",
  "function setUserSlippageBps(uint256 bps)",
]);
const ERC20_ABI = parseAbi(["function approve(address spender, uint256 amount)"]);

/** Builds the live-mirror setup calls in the same order and with the same amounts as the sequential flow. */
export function buildSetupCalls(input: {
  routerAddress: Hex;
  alphaWallet: string;
  usdcAddress: Hex;
  wethAddress?: Hex;
  perTradeCap: number;
  dailyCap: number;
  userRatio: number;
  slippageBps: number;
  includeV2Steps: boolean;
  normalizeAddress?: (address: string) => Hex;
}): SetupCall[] {
  const alpha = input.normalizeAddress
    ? input.normalizeAddress(input.alphaWallet)
    : (input.alphaWallet.toLowerCase() as Hex);
  const calls: SetupCall[] = [
    {
      to: input.routerAddress,
      value: "0x0",
      data: encodeFunctionData({
        abi: ROUTER_ABI,
        functionName: "setMirrorConfig",
        args: [
          alpha,
          BigInt(input.perTradeCap) * BigInt(1_000_000),
          BigInt(input.dailyCap) * BigInt(1_000_000),
          BigInt(input.userRatio * 100),
        ],
      }),
    },
    {
      to: input.usdcAddress,
      value: "0x0",
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "approve",
        args: [input.routerAddress, parseUnits(String(input.perTradeCap * 4), 6)],
      }),
    },
  ];
  if (input.includeV2Steps && input.wethAddress) {
    calls.push({
      to: input.wethAddress,
      value: "0x0",
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: "approve",
        args: [input.routerAddress, parseUnits("2", 18)],
      }),
    });
    calls.push({
      to: input.routerAddress,
      value: "0x0",
      data: encodeFunctionData({
        abi: ROUTER_ABI,
        functionName: "setUserSlippageBps",
        args: [BigInt(input.slippageBps)],
      }),
    });
  }
  return calls;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Parses a wallet_getCapabilities result for one chain. Unknown shapes mean "no support". */
export function parseChainCapabilities(result: unknown, chainId: number): ChainCapabilities {
  const none = { atomic: false, paymaster: false };
  if (!isRecord(result)) return none;
  const hex = numberToHex(chainId).toLowerCase();
  let caps: unknown;
  for (const [key, value] of Object.entries(result)) {
    const k = key.toLowerCase();
    if (k === hex || (/^\d+$/.test(k) && Number(k) === chainId)) {
      caps = value;
      break;
    }
  }
  if (!isRecord(caps)) return none;
  const atomic = caps.atomic;
  const atomicStatus = isRecord(atomic) ? atomic.status : undefined;
  const legacy = caps.atomicBatch;
  const atomicSupported =
    atomicStatus === "supported" ||
    atomicStatus === "ready" ||
    (isRecord(legacy) && legacy.supported === true);
  const pm = caps.paymasterService;
  const paymaster = isRecord(pm) && pm.supported === true;
  return { atomic: atomicSupported, paymaster };
}

/** Queries wallet_getCapabilities; returns no support on any error or missing method. */
export async function getChainCapabilities(
  provider: Eip1193Like | null | undefined,
  address: string,
  chainId: number,
): Promise<ChainCapabilities> {
  if (!provider?.request) return { atomic: false, paymaster: false };
  try {
    const result = await provider.request({
      method: "wallet_getCapabilities",
      params: [address, [numberToHex(chainId)]],
    });
    return parseChainCapabilities(result, chainId);
  } catch {
    return { atomic: false, paymaster: false };
  }
}

export function buildSendCallsRequest(input: {
  from: string;
  chainId: number;
  calls: SetupCall[];
  paymasterUrl?: string;
}): SendCallsRequest {
  const request: SendCallsRequest = {
    version: "2.0.0",
    from: input.from as Hex,
    chainId: numberToHex(input.chainId),
    atomicRequired: true,
    calls: input.calls.map((c) => ({ to: c.to, data: c.data, value: c.value })),
  };
  if (input.paymasterUrl) {
    request.capabilities = { paymasterService: { url: input.paymasterUrl } };
  }
  return request;
}

/** True when the wallet rejected or does not implement wallet_sendCalls (safe to fall back). */
export function isUnsupportedMethodError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown; data?: unknown; cause?: unknown };
  const code = typeof e.code === "string" ? Number(e.code) : e.code;
  if (code === -32601 || code === 4200 || code === -32004) return true;
  const message = typeof e.message === "string" ? e.message.toLowerCase() : "";
  if (
    /method not (found|supported)|unsupported method|does not support|not implemented|atomic.*(not|un)supported|missing or invalid/.test(
      message,
    )
  ) {
    return true;
  }
  return e.cause ? isUnsupportedMethodError(e.cause) : false;
}

export function isUserRejectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; message?: unknown; cause?: unknown };
  const code = typeof e.code === "string" ? Number(e.code) : e.code;
  if (code === 4001) return true;
  const message = typeof e.message === "string" ? e.message.toLowerCase() : "";
  if (/user rejected|user denied|rejected the request|denied transaction/.test(message)) return true;
  return e.cause ? isUserRejectionError(e.cause) : false;
}

export class BatchSetupError extends Error {
  readonly kind: "unsupported" | "rejected" | "failed";

  constructor(message: string, kind: "unsupported" | "rejected" | "failed") {
    super(message);
    this.name = "BatchSetupError";
    this.kind = kind;
  }
}

export interface CallsStatus {
  status?: number | string;
  atomic?: boolean;
  receipts?: { status?: string; transactionHash?: string }[];
}

function statusCode(status: CallsStatus["status"]): number | null {
  if (typeof status === "number") return status;
  if (typeof status === "string") {
    if (/^0x[0-9a-f]+$/i.test(status)) return Number.parseInt(status, 16);
    if (/^\d+$/.test(status)) return Number.parseInt(status, 10);
    if (status.toUpperCase() === "CONFIRMED") return 200;
    if (status.toUpperCase() === "PENDING") return 100;
  }
  return null;
}

/** Polls wallet_getCallsStatus until the batch confirms or fails. */
export async function waitForCallsStatus(
  provider: Eip1193Like,
  id: string,
  options: { intervalMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<CallsStatus> {
  const intervalMs = options.intervalMs ?? 1500;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let result: CallsStatus | null = null;
    try {
      result = (await provider.request({ method: "wallet_getCallsStatus", params: [id] })) as CallsStatus;
    } catch (error) {
      // Some wallets briefly return "unknown bundle id" right after submission; keep polling.
      if (Date.now() > deadline) throw error;
    }
    const code = result ? statusCode(result.status) : null;
    if (code !== null && code >= 200) {
      const reverted = result?.receipts?.some((r) => r.status === "0x0" || r.status === "reverted");
      if (code === 200 && !reverted) return result!;
      throw new BatchSetupError("Batched setup transaction failed on-chain.", "failed");
    }
    if (Date.now() > deadline) {
      throw new BatchSetupError("Timed out waiting for the batched setup to confirm.", "failed");
    }
    await sleep(intervalMs);
  }
}

/**
 * Sends the setup calls as one atomic wallet_sendCalls batch and waits for confirmation.
 * Throws BatchSetupError with kind "unsupported" when the caller should fall back.
 */
export async function sendSetupBatch(
  provider: Eip1193Like,
  request: SendCallsRequest,
  options: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<CallsStatus> {
  let response: unknown;
  try {
    response = await provider.request({ method: "wallet_sendCalls", params: [request] });
  } catch (error) {
    if (isUserRejectionError(error)) throw new BatchSetupError("Transaction cancelled in wallet.", "rejected");
    if (isUnsupportedMethodError(error)) throw new BatchSetupError("wallet_sendCalls unsupported", "unsupported");
    throw error;
  }
  const id =
    typeof response === "string"
      ? response
      : isRecord(response) && typeof response.id === "string"
        ? response.id
        : null;
  if (!id) throw new BatchSetupError("wallet_sendCalls returned no batch id", "unsupported");
  return waitForCallsStatus(provider, id, options);
}

/** Reads GET /api/paymaster. Any failure means sponsorship is unavailable. */
export async function fetchSponsorshipAvailability(
  fetcher: (path: string) => Promise<Response> = (path) => fetch(path, { cache: "no-store" }),
): Promise<{ enabled: boolean; chains: number[] }> {
  try {
    const res = await fetcher("/api/paymaster");
    if (!res.ok) return { enabled: false, chains: [] };
    const data = (await res.json()) as { enabled?: unknown; chains?: unknown };
    return {
      enabled: data.enabled === true,
      chains: Array.isArray(data.chains) ? data.chains.filter((c): c is number => typeof c === "number") : [],
    };
  } catch {
    return { enabled: false, chains: [] };
  }
}
