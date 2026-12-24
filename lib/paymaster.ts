/**
 * Server-side helpers for the /api/paymaster ERC-7677 proxy.
 *
 * Sponsorship is fail-closed: a request is only forwarded to Alchemy when the
 * session is authenticated, the chain is supported, and EVERY inner call inside
 * the UserOperation's callData is a live-mirror setup call (MirrorRouterV2
 * setMirrorConfig / setUserSlippageBps, or USDC/WETH approve to that chain's
 * MirrorRouterV2) with zero ETH value.
 *
 * Secrets (Alchemy key, Gas Manager policy ID) are only ever read here and in
 * the route handler; they are never returned to the browser.
 */
import { decodeAbiParameters, decodeFunctionData, getAddress, parseAbi, type Hex } from "viem";
import {
  getArbitrumMirrorRouterV2Address,
  getBaseMirrorRouterV2Address,
  getOptimismMirrorRouterV2Address,
} from "@/lib/execution-config";

export const PAYMASTER_CHAIN_IDS = [10, 8453, 42161] as const;
export type PaymasterChainId = (typeof PAYMASTER_CHAIN_IDS)[number];

export const PAYMASTER_METHODS = ["pm_getPaymasterStubData", "pm_getPaymasterData"] as const;
export type PaymasterMethod = (typeof PAYMASTER_METHODS)[number];

const ALCHEMY_RPC_BY_CHAIN: Record<PaymasterChainId, string> = {
  10: "https://opt-mainnet.g.alchemy.com/v2/",
  8453: "https://base-mainnet.g.alchemy.com/v2/",
  42161: "https://arb-mainnet.g.alchemy.com/v2/",
};

const USDC_BY_CHAIN: Record<PaymasterChainId, Hex> = {
  10: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  42161: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
};

const WETH_BY_CHAIN: Record<PaymasterChainId, Hex> = {
  10: "0x4200000000000000000000000000000000000006",
  8453: "0x4200000000000000000000000000000000000006",
  42161: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
};

export const DEFAULT_WALLET_DAILY_LIMIT = 10;
export const DEFAULT_GLOBAL_DAILY_LIMIT = 200;

export type EnvLike = Record<string, unknown>;

export interface PaymasterConfig {
  enabled: boolean;
  apiKey?: string;
  policyId?: string;
  walletDailyLimit: number;
  globalDailyLimit: number;
}

export interface InnerCall {
  target: Hex;
  value: bigint;
  data: Hex;
}

export type DecodeResult =
  | { ok: true; encoding: string; calls: InnerCall[] }
  | { ok: false; reason: string };

export type ValidationResult = { ok: true; calls: InnerCall[] } | { ok: false; reason: string };

const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function isHex(value: unknown): value is Hex {
  return typeof value === "string" && HEX_RE.test(value);
}

function lower(value: string) {
  return value.toLowerCase();
}

function positiveInt(value: unknown, fallback: number) {
  const n = typeof value === "string" ? Number(value.trim()) : typeof value === "number" ? value : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Reads runtime configuration. Never include the returned secrets in a response. */
export function readPaymasterConfig(env: EnvLike): PaymasterConfig {
  const apiKey =
    nonEmptyString(env.ALCHEMY_GAS_SPONSORSHIP_API_KEY) ?? nonEmptyString(env.ALCHEMY_API_KEY);
  const policyId = nonEmptyString(env.ALCHEMY_GAS_MANAGER_POLICY_ID);
  const killSwitch = nonEmptyString(env.GAS_SPONSORSHIP_ENABLED)?.toLowerCase();
  return {
    enabled: killSwitch !== "false" && killSwitch !== "0" && killSwitch !== "off" && !!apiKey && !!policyId,
    apiKey,
    policyId,
    walletDailyLimit: positiveInt(env.GAS_SPONSORSHIP_WALLET_DAILY_LIMIT, DEFAULT_WALLET_DAILY_LIMIT),
    globalDailyLimit: positiveInt(env.GAS_SPONSORSHIP_GLOBAL_DAILY_LIMIT, DEFAULT_GLOBAL_DAILY_LIMIT),
  };
}

export function parseChainId(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  if (/^0x[0-9a-fA-F]+$/.test(value)) return Number.parseInt(value, 16);
  if (/^[0-9]+$/.test(value)) return Number.parseInt(value, 10);
  return null;
}

export function isSupportedPaymasterChain(chainId: number | null): chainId is PaymasterChainId {
  return chainId !== null && (PAYMASTER_CHAIN_IDS as readonly number[]).includes(chainId);
}

/** Verified swap-capable MirrorRouterV2 for the chain (never the legacy event-only routers). */
export function mirrorRouterV2ForChain(chainId: PaymasterChainId): Hex | undefined {
  const addr =
    chainId === 10
      ? getOptimismMirrorRouterV2Address()
      : chainId === 8453
        ? getBaseMirrorRouterV2Address()
        : getArbitrumMirrorRouterV2Address();
  return addr as Hex | undefined;
}

export function allowedTokensForChain(chainId: PaymasterChainId): Hex[] {
  return [USDC_BY_CHAIN[chainId], WETH_BY_CHAIN[chainId]];
}

export function alchemyPaymasterUrl(chainId: PaymasterChainId, apiKey: string) {
  return ALCHEMY_RPC_BY_CHAIN[chainId] + apiKey;
}

// ---------------------------------------------------------------------------
// UserOperation callData decoding
// ---------------------------------------------------------------------------

const WRAPPER_ABI = parseAbi([
  "function execute(address target, uint256 value, bytes data)",
  "function executeBatch(address[] targets, bytes[] datas)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] datas)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
  "function execute(bytes32 mode, bytes executionData)",
]);

const BATCH_EXECUTION = [
  {
    type: "tuple[]",
    components: [
      { name: "target", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
] as const;

const MAX_CALLDATA_BYTES = 8_192;
const MAX_INNER_CALLS = 8;

const SELECTORS = {
  executeSingle: "0xb61d27f6", // execute(address,uint256,bytes)
  batchTargetsDatas: "0x18dfb3c7", // executeBatch(address[],bytes[])
  batchTargetsValuesDatas: "0x47e1da2a", // executeBatch(address[],uint256[],bytes[])
  batchStructs: "0x34fcd5be", // executeBatch((address,uint256,bytes)[])
  execute7579: "0xe9ae5c53", // execute(bytes32,bytes)
} as const;

function fail(reason: string): DecodeResult {
  return { ok: false, reason };
}

function decode7579(executionMode: Hex, executionData: Hex): DecodeResult {
  // Mode layout: callType (1) | execType (1) | unused (4) | modeSelector (4) | modePayload (22)
  const mode = executionMode.slice(2).padStart(64, "0");
  const callType = mode.slice(0, 2);
  const execType = mode.slice(2, 4);
  const modeSelector = mode.slice(12, 20);
  const modePayload = mode.slice(20);
  if (execType !== "00") return fail("unsupported ERC-7579 exec type");
  if (modeSelector !== "00000000" || !/^0*$/.test(modePayload)) {
    return fail("unsupported ERC-7579 execution mode");
  }

  if (callType === "00") {
    const packed = executionData.slice(2);
    if (packed.length < (20 + 32) * 2) return fail("malformed ERC-7579 single execution");
    const target = ("0x" + packed.slice(0, 40)) as Hex;
    const value = BigInt("0x" + packed.slice(40, 104));
    const data = ("0x" + packed.slice(104)) as Hex;
    return { ok: true, encoding: "erc7579-single", calls: [{ target, value, data }] };
  }

  if (callType === "01") {
    const decoded = decodeAbiParameters(BATCH_EXECUTION, executionData);
    const calls = decoded[0].map((c) => ({
      target: c.target as Hex,
      value: c.value,
      data: c.data as Hex,
    }));
    return { ok: true, encoding: "erc7579-batch", calls };
  }

  // 0xfe staticcall, 0xff delegatecall, and anything else are never sponsored.
  return fail("unsupported ERC-7579 call type");
}

/** Decodes a smart-account callData into its inner calls. Rejects anything unrecognized. */
export function decodeUserOpCalls(callData: unknown): DecodeResult {
  if (!isHex(callData)) return fail("callData is not hex");
  if (callData.length < 10) return fail("callData too short");
  if ((callData.length - 2) / 2 > MAX_CALLDATA_BYTES) return fail("callData too large");
  const selector = lower(callData.slice(0, 10));

  try {
    let result: DecodeResult;
    switch (selector) {
      case SELECTORS.executeSingle: {
        const { args } = decodeFunctionData({ abi: WRAPPER_ABI, data: callData });
        const [target, value, data] = args as readonly [Hex, bigint, Hex];
        result = { ok: true, encoding: "execute", calls: [{ target, value, data }] };
        break;
      }
      case SELECTORS.batchTargetsDatas: {
        const { args } = decodeFunctionData({ abi: WRAPPER_ABI, data: callData });
        const [targets, datas] = args as readonly [readonly Hex[], readonly Hex[]];
        if (targets.length !== datas.length) return fail("batch length mismatch");
        result = {
          ok: true,
          encoding: "executeBatch(address[],bytes[])",
          calls: targets.map((target, i) => ({ target, value: BigInt(0), data: datas[i] })),
        };
        break;
      }
      case SELECTORS.batchTargetsValuesDatas: {
        const { args } = decodeFunctionData({ abi: WRAPPER_ABI, data: callData });
        const [targets, values, datas] = args as readonly [readonly Hex[], readonly bigint[], readonly Hex[]];
        if (targets.length !== values.length || targets.length !== datas.length) {
          return fail("batch length mismatch");
        }
        result = {
          ok: true,
          encoding: "executeBatch(address[],uint256[],bytes[])",
          calls: targets.map((target, i) => ({ target, value: values[i], data: datas[i] })),
        };
        break;
      }
      case SELECTORS.batchStructs: {
        const { args } = decodeFunctionData({ abi: WRAPPER_ABI, data: callData });
        const [calls] = args as readonly [readonly { target: Hex; value: bigint; data: Hex }[]];
        result = {
          ok: true,
          encoding: "executeBatch((address,uint256,bytes)[])",
          calls: calls.map((c) => ({ target: c.target, value: c.value, data: c.data })),
        };
        break;
      }
      case SELECTORS.execute7579: {
        const { args } = decodeFunctionData({ abi: WRAPPER_ABI, data: callData });
        const [mode, executionData] = args as readonly [Hex, Hex];
        result = decode7579(mode, executionData);
        break;
      }
      default:
        return fail("unrecognized callData encoding");
    }
    if (!result.ok) return result;
    if (result.calls.length === 0) return fail("no inner calls");
    if (result.calls.length > MAX_INNER_CALLS) return fail("too many inner calls");
    for (const call of result.calls) {
      if (!ADDRESS_RE.test(call.target) || !isHex(call.data)) return fail("malformed inner call");
    }
    return result;
  } catch {
    return fail("malformed callData");
  }
}

// ---------------------------------------------------------------------------
// Allowlist validation
// ---------------------------------------------------------------------------

const APPROVE_ABI = parseAbi(["function approve(address spender, uint256 amount)"]);
const ROUTER_ABI = parseAbi([
  "function setMirrorConfig(address alphaWallet, uint256 maxPerTradeUsd, uint256 maxDailyUsd, uint256 userRatioBps)",
  "function setUserSlippageBps(uint256 bps)",
]);

const APPROVE_SELECTOR = "0x095ea7b3";
const SET_MIRROR_CONFIG_SELECTOR = "0x9889d66e";
const SET_USER_SLIPPAGE_SELECTOR = "0xa6a89cda";

function calldataBytes(data: Hex) {
  return (data.length - 2) / 2;
}

export interface Allowlist {
  router: Hex;
  tokens: Hex[];
}

export function allowlistForChain(chainId: PaymasterChainId): Allowlist | null {
  const router = mirrorRouterV2ForChain(chainId);
  if (!router || !ADDRESS_RE.test(router)) return null;
  return { router, tokens: allowedTokensForChain(chainId) };
}

/** Validates one inner call against the chain allowlist. */
export function validateInnerCall(call: InnerCall, allow: Allowlist): { ok: true } | { ok: false; reason: string } {
  if (call.value !== BigInt(0)) return { ok: false, reason: "non-zero ETH value" };
  const target = lower(call.target);
  const router = lower(allow.router);
  const selector = lower(call.data.slice(0, 10));

  if (target === router) {
    if (selector === SET_MIRROR_CONFIG_SELECTOR) {
      if (calldataBytes(call.data) !== 4 + 32 * 4) return { ok: false, reason: "malformed setMirrorConfig" };
      try {
        const { args } = decodeFunctionData({ abi: ROUTER_ABI, data: call.data });
        const [alpha] = args as readonly [Hex, bigint, bigint, bigint];
        if (/^0x0{40}$/.test(alpha)) return { ok: false, reason: "invalid alpha wallet" };
        return { ok: true };
      } catch {
        return { ok: false, reason: "malformed setMirrorConfig" };
      }
    }
    if (selector === SET_USER_SLIPPAGE_SELECTOR) {
      if (calldataBytes(call.data) !== 4 + 32) return { ok: false, reason: "malformed setUserSlippageBps" };
      try {
        decodeFunctionData({ abi: ROUTER_ABI, data: call.data });
        return { ok: true };
      } catch {
        return { ok: false, reason: "malformed setUserSlippageBps" };
      }
    }
    return { ok: false, reason: "router selector not allowed" };
  }

  if (allow.tokens.some((t) => lower(t) === target)) {
    if (selector !== APPROVE_SELECTOR) return { ok: false, reason: "token selector not allowed" };
    if (calldataBytes(call.data) !== 4 + 32 * 2) return { ok: false, reason: "malformed approve" };
    try {
      const { args } = decodeFunctionData({ abi: APPROVE_ABI, data: call.data });
      const [spender] = args as readonly [Hex, bigint];
      if (lower(getAddress(spender)) !== router) return { ok: false, reason: "approve spender is not MirrorRouterV2" };
      return { ok: true };
    } catch {
      return { ok: false, reason: "malformed approve" };
    }
  }

  return { ok: false, reason: "target contract not allowed" };
}

/** Decodes and validates the full UserOperation callData for a chain. */
export function validateSetupCallData(callData: unknown, chainId: PaymasterChainId): ValidationResult {
  const allow = allowlistForChain(chainId);
  if (!allow) return { ok: false, reason: "MirrorRouterV2 not configured for chain" };
  const decoded = decodeUserOpCalls(callData);
  if (!decoded.ok) return decoded;
  for (const call of decoded.calls) {
    const verdict = validateInnerCall(call, allow);
    if (!verdict.ok) return verdict;
  }
  return { ok: true, calls: decoded.calls };
}

// ---------------------------------------------------------------------------
// Rate limiting (DATA_KV, UTC day buckets)
// ---------------------------------------------------------------------------

export interface KvLike {
  get(key: string): Promise<string | null | undefined>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
}

export function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Increments per-wallet and global daily counters. Fails closed when KV is
 * unavailable or errors. KV counters are eventually consistent, so limits are
 * approximate, not a hard guarantee.
 */
export async function consumeRateLimit(
  kv: KvLike | null | undefined,
  wallet: string,
  limits: { walletDailyLimit: number; globalDailyLimit: number },
  now = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: "limited" | "unavailable" }> {
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    return { ok: false, reason: "unavailable" };
  }
  const day = utcDay(now);
  const walletKey = `paymaster:rl:wallet:${day}:${lower(wallet)}`;
  const globalKey = `paymaster:rl:global:${day}`;
  const ttl = { expirationTtl: 60 * 60 * 48 };
  try {
    const [w, g] = await Promise.all([kv.get(walletKey), kv.get(globalKey)]);
    const walletCount = Number.parseInt(w ?? "0", 10) || 0;
    const globalCount = Number.parseInt(g ?? "0", 10) || 0;
    if (walletCount >= limits.walletDailyLimit || globalCount >= limits.globalDailyLimit) {
      return { ok: false, reason: "limited" };
    }
    await kv.put(walletKey, String(walletCount + 1), ttl);
    await kv.put(globalKey, String(globalCount + 1), ttl);
    return { ok: true };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}
