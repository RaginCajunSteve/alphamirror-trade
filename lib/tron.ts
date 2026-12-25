import { sha256 } from "viem";

const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

export const TRONGRID_BASE = "https://api.trongrid.io";
export const TRON_PUBLICNODE_BASE = "https://tron-rpc.publicnode.com";
export const SUNSWAP_V2_ROUTER = "TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax";
export const SUNSWAP_V3_ROUTER = "TCFNp179Lg46D16zKoumd4Poa2WFFdtqYj";
export const SUNPUMP_ROUTER = "TTfvyrAz86hbZk5iDpKD78pqLGgi8C7AAw";
export const TRON_ZERO_ADDRESS = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb";

export interface TronTokenInfo {
  symbol: string;
  name: string;
  address: string; // "TRX" for native or Base58Check T... contract
  wrappedAddress: string; // WTRX for TRX, else contract
  decimals: number;
  isNative?: boolean;
}

export const TRON_TOKENS: Record<string, TronTokenInfo> = {
  TRX: {
    symbol: "TRX",
    name: "TRON",
    address: "TRX",
    wrappedAddress: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR",
    decimals: 6,
    isNative: true,
  },
  WTRX: {
    symbol: "WTRX",
    name: "Wrapped TRX",
    address: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR",
    wrappedAddress: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR",
    decimals: 6,
  },
  USDT: {
    symbol: "USDT",
    name: "Tether USD",
    address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    wrappedAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    decimals: 6,
  },
  USDD: {
    symbol: "USDD",
    name: "Decentralized USD",
    address: "TPYmHEhy5n8TCEfYGqW2rPxsghSfzghPDn",
    wrappedAddress: "TPYmHEhy5n8TCEfYGqW2rPxsghSfzghPDn",
    decimals: 18,
  },
  JST: {
    symbol: "JST",
    name: "JUST",
    address: "TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9",
    wrappedAddress: "TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9",
    decimals: 18,
  },
  SUN: {
    symbol: "SUN",
    name: "SUN",
    address: "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S",
    wrappedAddress: "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S",
    decimals: 18,
  },
};

export const TRON_TOKEN_BY_ADDRESS: Record<string, TronTokenInfo> = Object.values(TRON_TOKENS).reduce(
  (acc, token) => {
    if (token.address !== "TRX") acc[token.address] = token;
    return acc;
  },
  {} as Record<string, TronTokenInfo>,
);

export const KNOWN_TRON_CONTRACTS: Record<string, string> = {
  [SUNSWAP_V2_ROUTER]: "SunSwap V2 Router",
  [SUNSWAP_V3_ROUTER]: "SunSwap V3 Smart Router",
  [SUNPUMP_ROUTER]: "SunPump Router",
  "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t": "USDT (TRC-20)",
  "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR": "WTRX",
  "TPYmHEhy5n8TCEfYGqW2rPxsghSfzghPDn": "USDD",
  "TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9": "JST",
  "TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S": "SUN",
};

export function tronAddressExplorerUrl(address: string): string {
  return `https://tronscan.org/#/address/${encodeURIComponent(address)}`;
}

export function tronTxExplorerUrl(txHash: string): string {
  return `https://tronscan.org/#/transaction/${encodeURIComponent(txHash)}`;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Decode(input: string): Uint8Array | null {
  let zeros = 0;
  for (let i = 0; i < input.length && input[i] === "1"; i++) zeros++;
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const val = BASE58_ALPHABET.indexOf(input[i]);
    if (val < 0) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[zeros + i] = bytes[bytes.length - 1 - i];
  }
  return out;
}

/**
 * Converts a TRON Base58Check address (T...) to its 20-byte EVM/ABI hex address (40 hex chars, no 0x/41 prefix).
 */
export function tronBase58ToAbiHex20(address: string): string | null {
  const trimmed = address.trim();
  if (!TRON_ADDRESS_RE.test(trimmed)) return null;
  const decoded = base58Decode(trimmed);
  if (!decoded || decoded.length !== 25 || decoded[0] !== 0x41) return null;
  const checksum = sha256(sha256(decoded.subarray(0, 21), "bytes"), "bytes");
  if (!decoded.subarray(21).every((byte, i) => byte === checksum[i])) return null;
  let hex = "";
  for (let i = 1; i < 21; i++) {
    hex += decoded[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function encodeUint256Word(value: bigint): string {
  if (value < BigInt(0)) throw new Error("uint256 cannot be negative");
  return value.toString(16).padStart(64, "0");
}

export function encodeAddressWord(tronBase58: string): string {
  const hex20 = tronBase58ToAbiHex20(tronBase58);
  if (!hex20) throw new Error(`Invalid TRON address for ABI encoding: ${tronBase58}`);
  return hex20.padStart(64, "0");
}

export function encodeAllowanceParam(owner: string): string {
  return encodeAddressWord(owner) + encodeAddressWord(SUNSWAP_V2_ROUTER);
}

export function decodeAllowanceHex(hex: string): bigint {
  if (typeof hex !== "string" || !/^(?:0x)?[a-f0-9]{64}$/i.test(hex)) {
    throw new Error("Expected a single uint256 allowance");
  }
  return BigInt("0x" + hex.slice(-64));
}

export interface TronTxStatus {
  status: "pending" | "confirmed" | "reverted";
  receiptResult: string | null;
  blockNumber: number | null;
}

export function parseTronTxStatus(info: { receipt?: { result?: string }; blockNumber?: number } | null): TronTxStatus {
  const result = info?.receipt?.result;
  const receiptResult = typeof result === "string" ? result : null;
  return {
    status: receiptResult === null ? "pending" : receiptResult === "SUCCESS" ? "confirmed" : "reverted",
    receiptResult,
    blockNumber: typeof info?.blockNumber === "number" && Number.isSafeInteger(info.blockNumber) ? info.blockNumber : null,
  };
}

/**
 * Encodes SunSwap V2 getAmountsOut(uint256 amountIn, address[] path) parameter hex (without 4-byte selector).
 */
export function encodeGetAmountsOutParam(amountIn: bigint, path: string[]): string {
  if (path.length < 2) throw new Error("Swap path must have at least 2 addresses");
  const words = [
    encodeUint256Word(amountIn),
    encodeUint256Word(BigInt(64)), // dynamic array offset (0x40)
    encodeUint256Word(BigInt(path.length)),
    ...path.map((addr) => encodeAddressWord(addr)),
  ];
  return words.join("");
}

/**
 * Decodes ABI-encoded uint256[] return hex from triggerconstantcontract constant_result[0].
 */
export function decodeUint256ArrayHex(hex: string): bigint[] {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length < 128) return [];
  const length = Number(BigInt("0x" + clean.slice(64, 128)));
  if (!Number.isFinite(length) || length <= 0 || length > 32) return [];
  const out: bigint[] = [];
  for (let i = 0; i < length; i++) {
    const start = 128 + i * 64;
    const end = start + 64;
    if (end > clean.length) break;
    out.push(BigInt("0x" + clean.slice(start, end)));
  }
  return out;
}

export async function getTronGridApiKey(): Promise<string | null> {
  if (typeof process !== "undefined" && process.env?.TRONGRID_API_KEY?.trim()) {
    return process.env.TRONGRID_API_KEY.trim();
  }
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    const envObj = env as Record<string, unknown> | undefined;
    const key = typeof envObj?.TRONGRID_API_KEY === "string" ? envObj.TRONGRID_API_KEY.trim() : "";
    return key || null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * TronGrid meters keyed traffic in Credits with a per-second account limit (500 credits/s on this plan).
 * A 429 ("frequency limit(500) ... suspended for 30 s") suspends the whole account for ~30 s, so the goal is
 * to never trip it: send keyed calls one at a time, at most one per second (a wallet lookup fires 4 calls), and never retry into an active suspension.
 */
export const TRONGRID_MIN_SPACING_MS = 1050;
const TRONGRID_MAX_QUEUE_WAIT_MS = 9000;
const TRONGRID_429_MAX_WAIT_MS = 1500;

let tronGridChain: Promise<void> = Promise.resolve();
let tronGridLastStart = 0;
let tronGridSuspendedUntil = 0;

/** Test helper: clears pacing/suspension state. */
export function resetTronGridPacingForTests(): void {
  tronGridChain = Promise.resolve();
  tronGridLastStart = 0;
  tronGridSuspendedUntil = 0;
}

export function tronGridSuspendedForMs(): number {
  return Math.max(0, tronGridSuspendedUntil - Date.now());
}

/** Extracts the suspension length from a TronGrid 429 (Retry-After header or "suspended for N s" body). */
export function parseTronGridSuspendMs(retryAfter: string | null, body: string): number | null {
  const header = Number(retryAfter ?? "");
  if (retryAfter && Number.isFinite(header) && header > 0) return header * 1000;
  const m = /suspended for\s+(\d+)\s*s/i.exec(body);
  return m ? Number(m[1]) * 1000 : null;
}

/**
 * Runs a keyed TronGrid call through a per-isolate queue: at most one in flight, starts >= TRONGRID_MIN_SPACING_MS apart.
 * If the queue would delay the call too long, or TronGrid is in a known suspension window, returns null so the
 * caller can use PublicNode instead of piling more requests onto a limited/suspended account.
 */
async function runPacedTronGrid<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  if (tronGridSuspendedForMs() > 0) return { ok: false };
  const enqueuedAt = Date.now();
  let release!: () => void;
  const prev = tronGridChain;
  tronGridChain = new Promise<void>((r) => {
    release = r;
  });
  await prev.catch(() => {});
  try {
    if (tronGridSuspendedForMs() > 0) return { ok: false };
    const wait = tronGridLastStart + TRONGRID_MIN_SPACING_MS - Date.now();
    if (wait > 0) {
      if (Date.now() - enqueuedAt + wait > TRONGRID_MAX_QUEUE_WAIT_MS) return { ok: false };
      await sleep(wait);
    }
    tronGridLastStart = Date.now();
    return { ok: true, value: await fn() };
  } finally {
    release();
  }
}

class TronGridRateLimited extends Error {}

export async function tronApiFetch<T = unknown>(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number; allowPublicNodeFallback?: boolean } = {},
): Promise<{ data: T; provider: "trongrid" | "publicnode"; highThroughput: boolean }> {
  const apiKey = await getTronGridApiKey();
  const method = init.method ?? "GET";
  const timeoutMs = init.timeoutMs ?? 8000;

  const request = async (base: string, useKey: boolean): Promise<Response> => {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (method === "POST") headers["Content-Type"] = "application/json";
    if (useKey && apiKey) headers["TRON-PRO-API-KEY"] = apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${base}${path}`, {
        method,
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const tronGridCall = async (): Promise<T> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await request(TRONGRID_BASE, true);
      if (res.status === 429) {
        const body = await res.text().catch(() => "");
        const suspendMs = parseTronGridSuspendMs(res.headers.get("retry-after"), body) ?? 30_000;
        tronGridSuspendedUntil = Math.max(tronGridSuspendedUntil, Date.now() + suspendMs);
        // Only retry a short throttle; a multi-second account suspension is served from PublicNode instead.
        if (attempt === 0 && suspendMs <= TRONGRID_429_MAX_WAIT_MS) {
          await sleep(suspendMs);
          tronGridSuspendedUntil = 0;
          continue;
        }
        throw new TronGridRateLimited(`TRON API ${path} HTTP 429`);
      }
      if (res.status >= 500 && attempt === 0) {
        await sleep(350);
        continue;
      }
      if (!res.ok) {
        throw new Error(`TRON API ${path} HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    }
    throw new Error(`TRON API ${path} exhausted retries`);
  };

  const publicNodeCall = async (): Promise<T> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await request(TRON_PUBLICNODE_BASE, false);
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await sleep(350);
        continue;
      }
      if (!res.ok) {
        throw new Error(`TRON API ${path} HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    }
    throw new Error(`TRON API ${path} exhausted retries`);
  };

  let tronGridError: unknown;
  try {
    const paced = await runPacedTronGrid(tronGridCall);
    if (paced.ok) {
      return { data: paced.value, provider: "trongrid", highThroughput: Boolean(apiKey) };
    }
    tronGridError = new TronGridRateLimited(`TRON API ${path} skipped (TronGrid busy or suspended)`);
  } catch (err) {
    tronGridError = err;
  }
  if (init.allowPublicNodeFallback) {
    const data = await publicNodeCall();
    return { data, provider: "publicnode", highThroughput: Boolean(apiKey) };
  }
  throw tronGridError;
}

export function resolveTronToken(input: string): TronTokenInfo | null {
  const trimmed = input.trim();
  const upper = trimmed.toUpperCase();
  if (TRON_TOKENS[upper]) return TRON_TOKENS[upper];
  if (TRON_TOKEN_BY_ADDRESS[trimmed]) return TRON_TOKEN_BY_ADDRESS[trimmed];
  if (TRON_ADDRESS_RE.test(trimmed)) {
    return {
      symbol: `${trimmed.slice(0, 5)}...${trimmed.slice(-4)}`,
      name: "TRC-20 Token",
      address: trimmed,
      wrappedAddress: trimmed,
      decimals: 6,
    };
  }
  return null;
}

/** Keep decimal typing smooth while dropping letters, scripts, and extra dots. */
export function sanitizeDecimalAmountInput(raw: string, maxLen = 32): string {
  let next = "";
  let sawDot = false;
  for (const ch of raw) {
    if (ch >= "0" && ch <= "9") {
      next += ch;
    } else if (ch === "." && !sawDot) {
      next += ch;
      sawDot = true;
    }
    if (next.length >= maxLen) break;
  }
  return next;
}

/** True when the amount can be quoted: a positive decimal, including in-progress values like "1.". */
export function isQuotableDecimalAmount(amountStr: string): boolean {
  const clean = amountStr.trim();
  if (!clean || clean === ".") return false;
  if (!/^\d+(?:\.\d*)?$/.test(clean)) return false;
  const value = Number(clean.endsWith(".") ? clean.slice(0, -1) : clean);
  return Number.isFinite(value) && value > 0;
}

export function parseDecimalToBaseUnits(amountStr: string, decimals: number): bigint | null {
  const clean = amountStr.trim();
  if (!/^\d+(?:\.\d+)?$/.test(clean)) return null;
  const [whole, frac = ""] = clean.split(".");
  const paddedFrac = frac.slice(0, decimals).padEnd(decimals, "0");
  const combined = `${whole}${paddedFrac}`.replace(/^0+/, "") || "0";
  const val = BigInt(combined);
  return val > BigInt(0) ? val : null;
}

export function formatBaseUnits(amount: bigint, decimals: number, maxFraction = 6): string {
  const divisor = BigInt(10) ** BigInt(decimals);
  const whole = amount / divisor;
  const rem = amount % divisor;
  if (rem === BigInt(0)) return whole.toString();
  const fracStr = rem.toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
  return fracStr ? `${whole.toString()}.${fracStr}` : whole.toString();
}

export function selectTronConnectMode(hasInjected: boolean, mobile: boolean, inAppBrowser: boolean) {
  return {
    mode: hasInjected ? "injected" as const : "walletconnect" as const,
    showDeepLink: !hasInjected && mobile && !inAppBrowser,
  };
}

export function buildTronLinkDeepLink(url: string): string {
  const param = JSON.stringify({ url, action: "open", protocol: "tronlink", version: "1.0" });
  return `tronlinkoutside://pull.activity?param=${encodeURIComponent(param)}`;
}

export const SUNSWAP_SELECTORS = {
  trxIn: "swapExactETHForTokens(uint256,address[],address,uint256)",
  trxOut: "swapExactTokensForETH(uint256,uint256,address[],address,uint256)",
  tokens: "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
  approve: "approve(address,uint256)",
} as const;

export interface SunSwapTemplate {
  contractAddress: string;
  functionSelector: string;
  callValueSun: string;
  feeLimitSun: number;
  deadline: number;
  path: string[];
  amountInBase: string;
  amountOutMinBase: string;
  requiresApproval: boolean;
  approvalToken: string | null;
}

function positiveUint(value: string) {
  if (typeof value !== "string" || !/^[1-9]\d{0,77}$/.test(value) || BigInt(value) >= BigInt(2) ** BigInt(256)) {
    throw new Error("Invalid base-unit amount");
  }
  return BigInt(value);
}

export function encodeSunSwapParams(t: SunSwapTemplate, owner: string): string {
  const { functionSelector, path } = t;
  const amount = encodeUint256Word(positiveUint(t.amountInBase));
  if (functionSelector === SUNSWAP_SELECTORS.approve) {
    return encodeAddressWord(SUNSWAP_V2_ROUTER) + amount;
  }
  const native = functionSelector === SUNSWAP_SELECTORS.trxIn;
  if (!native && functionSelector !== SUNSWAP_SELECTORS.trxOut && functionSelector !== SUNSWAP_SELECTORS.tokens) {
    throw new Error("Unsupported SunSwap selector");
  }
  if (!Array.isArray(path) || path.length < 2 || path.length > 3 || !Number.isSafeInteger(t.deadline)) {
    throw new Error("Invalid swap path or deadline");
  }
  return [
    native ? "" : amount,
    encodeUint256Word(positiveUint(t.amountOutMinBase)),
    encodeUint256Word(BigInt(native ? 128 : 160)),
    encodeAddressWord(owner),
    encodeUint256Word(BigInt(t.deadline)),
    encodeUint256Word(BigInt(path.length)),
    ...path.map(encodeAddressWord),
  ].join("");
}

// Use the same checks before an injected build and at the public build endpoint.
export function validateSunSwapTemplate(t: SunSwapTemplate, owner: string) {
  const { functionSelector, contractAddress, path } = t;
  const approval = functionSelector === SUNSWAP_SELECTORS.approve;
  const native = functionSelector === SUNSWAP_SELECTORS.trxIn;
  const wtrx = TRON_TOKENS.WTRX.address;
  if (!Array.isArray(path) || path.length < 2 || path.length > 3 ||
      path.some((address) => typeof address !== "string" || !TRON_ADDRESS_RE.test(address)) ||
      typeof contractAddress !== "string" || !Number.isSafeInteger(t.deadline) ||
      t.deadline <= Math.floor(Date.now() / 1000)) {
    throw new Error("Invalid path or expired quote");
  }
  if (approval) {
    if (!Object.hasOwn(TRON_TOKEN_BY_ADDRESS, contractAddress) ||
        contractAddress !== t.approvalToken || contractAddress !== path[0]) {
      throw new Error("Invalid approval token");
    }
  } else if (contractAddress !== SUNSWAP_V2_ROUTER ||
      (native && path[0] !== wtrx) ||
      (functionSelector === SUNSWAP_SELECTORS.trxOut && path[path.length - 1] !== wtrx)) {
    throw new Error("Invalid router or path");
  }
  if (t.feeLimitSun !== 100_000_000 || t.callValueSun !== (native ? t.amountInBase : "0") ||
      !Number.isSafeInteger(Number(t.callValueSun))) {
    throw new Error("Invalid fee or call value");
  }
  return encodeSunSwapParams(t, owner);
}
