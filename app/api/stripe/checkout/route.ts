import { authError, getAuthenticatedSession, matchesSession } from "@/lib/wallet-auth";
import { NextRequest, NextResponse } from "next/server";
import { appBaseUrl, getStripe } from "@/lib/stripe";
import { checkoutSessionParams } from "@/lib/stripe-checkout";
import { verifyTurnstileToken } from "@/lib/turnstile";

export async function POST(request: NextRequest) {
  const wallet = await getAuthenticatedSession(request).catch(authError);
  if (wallet instanceof Response) return wallet;
  if (!wallet) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = request.body ? await request.json() : {};
  if (body?.userAddress !== undefined && !matchesSession(wallet, body.userAddress)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const stripe = getStripe();
  const priceId = process.env.STRIPE_PRO_PRICE_ID;

  if (!stripe || !priceId) {
    return NextResponse.json(
      { error: "Stripe not configured. Set STRIPE_SECRET_KEY and STRIPE_PRO_PRICE_ID." },
      { status: 503 },
    );
  }

  const userAddress = wallet.sub;
  const turnstileToken = body?.turnstileToken;
  const turnstile = await verifyTurnstileToken(
    turnstileToken,
    process.env.TURNSTILE_SECRET_KEY,
    request.headers.get("cf-connecting-ip") ?? undefined,
  );
  if (!turnstile.ok) {
    return NextResponse.json({ error: turnstile.error ?? "Verification failed" }, { status: 403 });
  }

  const base = appBaseUrl();
  try {
    const session = await stripe.checkout.sessions.create(
      checkoutSessionParams({
        priceId,
        userAddress,
        successUrl: `${base}/pricing?checkout=success`,
        cancelUrl: `${base}/pricing?checkout=cancel`,
      }),
    );
    return NextResponse.json({ url: session.url });
  } catch {
    return NextResponse.json({ error: "Checkout failed" }, { status: 500 });
  }
}
