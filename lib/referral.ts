/**
 * Lightweight, first-touch referral capture for AlphaMirror share links.
 *
 * A referral code is either a short alphanumeric invite code or a supported
 * wallet address (EVM, Solana, XRPL, TRON, Stellar). Codes are validated with a
 * strict allowlist so nothing attacker-controlled is ever rendered or stored
 * unsanitized. Storage is client-side only (localStorage + first-party cookie).
 */

export const REFERRAL_PARAM = "ref";
export const REFERRAL_STORAGE_KEY = "alphamirror.referral.v1";
export const REFERRAL_COOKIE = "am_ref";
export const REFERRAL_MAX_LENGTH = 64;
export const REFERRAL_COOKIE_MAX_AGE_S = 60 * 60 * 24 * 90; // 90 days

/** Short invite codes: 3–32 chars, letters/digits plus "-" and "_". */
const SHORT_CODE_RE = /^[A-Za-z0-9_-]{3,32}$/;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const XRPL_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const TRON_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const STELLAR_RE = /^G[A-Z2-7]{55}$/;
const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface StoredReferral {
  ref: string;
  /** ISO timestamp of the first capture (first-touch attribution). */
  capturedAt: string;
}

/**
 * Returns the normalized referral code when valid, otherwise null.
 * EVM addresses are lower-cased; case-sensitive chains keep their case.
 */
export function sanitizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > REFERRAL_MAX_LENGTH) return null;
  if (EVM_RE.test(value)) return value.toLowerCase();
  if (XRPL_RE.test(value) || TRON_RE.test(value) || STELLAR_RE.test(value) || SOLANA_RE.test(value)) {
    return value;
  }
  if (SHORT_CODE_RE.test(value)) return value;
  return null;
}

export function isValidReferralCode(raw: unknown): boolean {
  return sanitizeReferralCode(raw) !== null;
}

/** Reads ?ref= from a query string ("?a=1&ref=x" or "a=1&ref=x"). */
export function readReferralFromSearch(search: string | null | undefined): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    return sanitizeReferralCode(params.get(REFERRAL_PARAM));
  } catch {
    return null;
  }
}

export function parseStoredReferral(raw: string | null | undefined): StoredReferral | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredReferral>;
    const ref = sanitizeReferralCode(parsed?.ref);
    if (!ref) return null;
    const capturedAt =
      typeof parsed.capturedAt === "string" && !Number.isNaN(Date.parse(parsed.capturedAt))
        ? parsed.capturedAt
        : new Date(0).toISOString();
    return { ref, capturedAt };
  } catch {
    // Legacy/plain value: accept a bare valid code.
    const ref = sanitizeReferralCode(raw);
    return ref ? { ref, capturedAt: new Date(0).toISOString() } : null;
  }
}

export function readReferralCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === REFERRAL_COOKIE) {
      try {
        return sanitizeReferralCode(decodeURIComponent(rest.join("=")));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildReferralCookie(ref: string, secure = true): string | null {
  const clean = sanitizeReferralCode(ref);
  if (!clean) return null;
  return (
    `${REFERRAL_COOKIE}=${encodeURIComponent(clean)}; Path=/; Max-Age=${REFERRAL_COOKIE_MAX_AGE_S}; SameSite=Lax` +
    (secure ? "; Secure" : "")
  );
}

/**
 * First-touch capture: keeps an existing stored referral, otherwise stores the
 * incoming ?ref= (if valid). Returns the referral that is stored afterwards.
 */
export function captureReferral(options: {
  search: string | null | undefined;
  existing: StoredReferral | null;
  now?: Date;
}): { stored: StoredReferral | null; captured: boolean } {
  if (options.existing) return { stored: options.existing, captured: false };
  const incoming = readReferralFromSearch(options.search);
  if (!incoming) return { stored: null, captured: false };
  return {
    stored: { ref: incoming, capturedAt: (options.now ?? new Date()).toISOString() },
    captured: true,
  };
}

type BrowserLike = {
  location?: { search?: string; protocol?: string };
  localStorage?: Storage;
  document?: { cookie: string };
};

function browser(): BrowserLike | null {
  return typeof window === "undefined" ? null : (window as unknown as BrowserLike);
}

/** Returns the stored first-touch referral (localStorage, then cookie), or null. */
export function getStoredReferral(): StoredReferral | null {
  const b = browser();
  if (!b) return null;
  try {
    const fromStorage = parseStoredReferral(b.localStorage?.getItem(REFERRAL_STORAGE_KEY));
    if (fromStorage) return fromStorage;
  } catch {
    // localStorage blocked (private mode / sandboxed iframe)
  }
  const fromCookie = readReferralCookie(b.document?.cookie);
  return fromCookie ? { ref: fromCookie, capturedAt: new Date(0).toISOString() } : null;
}

/** Captures ?ref= from the current URL on first touch. Safe to call on every page. */
export function captureReferralFromLocation(): StoredReferral | null {
  const b = browser();
  if (!b) return null;
  const existing = getStoredReferral();
  const { stored, captured } = captureReferral({ search: b.location?.search, existing });
  if (captured && stored) {
    try {
      b.localStorage?.setItem(REFERRAL_STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // ignore storage failures; cookie still records it
    }
    try {
      const cookie = buildReferralCookie(stored.ref, b.location?.protocol === "https:");
      if (cookie && b.document) b.document.cookie = cookie;
    } catch {
      // ignore
    }
  }
  return stored;
}

/** Optional metadata for mirror creation payloads (only include when present). */
export function referralMetadata(): { referral?: string; referralCapturedAt?: string } {
  const stored = getStoredReferral();
  return stored ? { referral: stored.ref, referralCapturedAt: stored.capturedAt } : {};
}
