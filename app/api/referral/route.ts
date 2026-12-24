import { NextResponse } from "next/server";
import {
  REFERRAL_COOKIE,
  buildReferralCookie,
  readReferralCookie,
  readReferralFromSearch,
  sanitizeReferralCode,
} from "@/lib/referral";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/referral            -> stored first-touch referral (cookie), if any
 * GET /api/referral?validate=x -> { valid, ref }
 * Read-only helper for share/referral tooling; does not touch any existing API schema.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.has("validate")) {
    const ref = sanitizeReferralCode(url.searchParams.get("validate"));
    return NextResponse.json({ valid: ref !== null, ref }, { headers: NO_STORE });
  }
  const ref = readReferralCookie(request.headers.get("cookie"));
  return NextResponse.json({ ref, cookie: REFERRAL_COOKIE }, { headers: NO_STORE });
}

/**
 * POST /api/referral { ref } -> first-touch: sets the am_ref cookie only when
 * no valid referral cookie exists yet. Same-origin requests only.
 */
export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) {
        return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403, headers: NO_STORE });
      }
    } catch {
      return NextResponse.json({ error: "Invalid origin" }, { status: 403, headers: NO_STORE });
    }
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400, headers: NO_STORE });
  }
  const incoming =
    sanitizeReferralCode((body as { ref?: unknown } | null)?.ref) ??
    readReferralFromSearch(new URL(request.url).search);
  if (!incoming) {
    return NextResponse.json({ error: "Invalid referral code" }, { status: 400, headers: NO_STORE });
  }
  const existing = readReferralCookie(request.headers.get("cookie"));
  if (existing) {
    return NextResponse.json({ ref: existing, captured: false }, { headers: NO_STORE });
  }
  const res = NextResponse.json({ ref: incoming, captured: true }, { headers: NO_STORE });
  const cookie = buildReferralCookie(incoming, new URL(request.url).protocol === "https:");
  if (cookie) res.headers.append("Set-Cookie", cookie);
  return res;
}
