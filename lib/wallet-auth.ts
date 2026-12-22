import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { verifyMessage } from "viem";

type Chain = "evm" | "solana";
type Session = { sub: string; chain: Chain; iat: number; exp: number };
type Challenge = {
  address: string; chain: Chain; nonce: string; issuedAt: number; expiresAt: number;
};

const encoder = new TextEncoder();
const ttl = 86400;
const now = () => Math.floor(Date.now() / 1000);
class MissingSecret extends Error {}

async function binding(name: "SESSION_SECRET" | "OPS_ADMIN_SECRET") {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    const value = (env as Partial<Record<typeof name, string>>)[name];
    if (value !== undefined) return value;
  } catch {
    // Plain Node processes have no Cloudflare context.
  }
  return typeof process !== "undefined" ? process.env[name] : undefined;
}

export async function sessionSecret() {
  const secret = await binding("SESSION_SECRET");
  if (!secret) throw new MissingSecret();
  return secret;
}

export function authError(error: unknown) {
  if (!(error instanceof MissingSecret)) throw error;
  return Response.json({ error: "Authentication unavailable" }, { status: 503 });
}

function equal(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function isOpsAdmin(request: Request) {
  const provided = request.headers.get("x-ops-secret");
  if (!provided) return false;
  const expected = await binding("OPS_ADMIN_SECRET");
  return !!expected && equal(encoder.encode(provided), encoder.encode(expected));
}

export function validWallet(address: unknown, chain: unknown): boolean {
  if (typeof address !== "string") return false;
  if (chain === "evm") return /^0x[0-9a-fA-F]{40}$/.test(address);
  if (chain !== "solana" || address.length > 44) return false;
  try {
    return new PublicKey(address).toBase58() === address;
  } catch {
    return false;
  }
}

export function matchesSession(session: Session, value: unknown) {
  return typeof value === "string" && (session.chain === "evm"
    ? session.sub.toLowerCase() === value.toLowerCase()
    : session.sub === value);
}

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

async function mac(payload: string, secret: string) {
  if (!secret) throw new MissingSecret();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

async function sign(payload: Challenge | Session, secret: string) {
  const data = base64url(encoder.encode(JSON.stringify(payload)));
  return data + "." + base64url(await mac(data, secret));
}

async function unpack(token: string, secret: string) {
  if (typeof token !== "string" || !/^[\w-]{1,1024}\.[\w-]{43}$/.test(token)) return null;
  const [data, signature] = token.split(".");
  const expected = base64url(await mac(data, secret));
  if (!equal(encoder.encode(expected), encoder.encode(signature))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(decode(data)));
  } catch {
    return null;
  }
}

function canonical({ address, chain, nonce, issuedAt, expiresAt }: Challenge) {
  return [
    "Sign in to alphamirror.trade",
    "Address: " + address, "Chain: " + chain, "Nonce: " + nonce,
    "Issued At: " + new Date(issuedAt).toISOString(),
    "Expires At: " + new Date(expiresAt).toISOString(),
  ].join("\n");
}

export async function issueChallenge(address: string, chain: Chain) {
  const secret = await sessionSecret();
  if (!validWallet(address, chain)) throw new TypeError("Invalid wallet");
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 300_000;
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = { address, chain, nonce, issuedAt, expiresAt };
  return { message: canonical(challenge), challengeToken: await sign(challenge, secret), expiresAt };
}

function solanaSignature(value: unknown) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value) && value.length === 64 &&
      value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return new Uint8Array(value);
  if (typeof value !== "string" || value.length > 130) return null;
  if (/^(?:0x)?[a-fA-F0-9]{128}$/.test(value)) {
    return Uint8Array.from(value.slice(-128).match(/../g)!, pair => parseInt(pair, 16));
  }
  if (/^[A-Za-z0-9+/_-]{86}(==)?$/.test(value)) return decode(value);
  return new Uint8Array(bs58.decode(value));
}

export async function verifyChallengeAndSignature(input: {
  address: string; chain: Chain; message: string; signature: unknown; challengeToken: string;
}) {
  const secret = await sessionSecret();
  if (!input || !validWallet(input.address, input.chain)) return false;
  const { address, chain, message, signature, challengeToken } = input;
  const challenge: Challenge | null = await unpack(challengeToken, secret);
  if (!challenge || challenge.address !== address || challenge.chain !== chain ||
      challenge.expiresAt <= Date.now() || challenge.issuedAt > Date.now() ||
      challenge.expiresAt - challenge.issuedAt !== 300_000 ||
      canonical(challenge) !== message) return false;
  try {
    if (chain === "evm") {
      if (typeof signature !== "string" || !/^0x[\da-f]{130}$/i.test(signature)) return false;
      return await verifyMessage({ address: address as `0x${string}`, message, signature: signature as `0x${string}` });
    }
    const bytes = solanaSignature(signature);
    if (bytes?.length !== 64) return false;
    const raw = new Uint8Array(new PublicKey(address).toBytes());
    const key = await crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, bytes, encoder.encode(message));
  } catch {
    return false;
  }
}

export async function createSessionToken(address: string, chain: Chain, secret: string) {
  if (!validWallet(address, chain)) throw new TypeError("Invalid wallet");
  const iat = now();
  return sign({ sub: address, chain, iat, exp: iat + ttl }, secret);
}

export async function verifySessionToken(token: string, secret: string): Promise<Session | null> {
  const session: Session | null = await unpack(token, secret);
  if (!session || !validWallet(session.sub, session.chain) ||
      !Number.isSafeInteger(session.iat) || !Number.isSafeInteger(session.exp) ||
      session.iat > now() || session.exp <= now() || session.exp - session.iat !== ttl) return null;
  return session;
}

export async function getAuthenticatedSession(request: Request) {
  const secret = await sessionSecret();
  const bearer = request.headers.get("authorization")?.match(/^Bearer +([^\s]+)$/i)?.[1];
  const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)am_session=([^;]+)/)?.[1];
  const token = bearer ?? cookie;
  return token ? verifySessionToken(token, secret) : null;
}

export function sessionCookie(request: Request, token: string) {
  const secure = new URL(request.url).protocol === "https:" || process.env.NODE_ENV === "production";
  return `am_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${token ? ttl : 0}${secure ? "; Secure" : ""}`;
}
