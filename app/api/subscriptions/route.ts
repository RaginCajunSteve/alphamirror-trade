import { missingSubscription } from "@/lib/subscription-status";
import { authError, getAuthenticatedSession, matchesSession } from "@/lib/wallet-auth";
import { NextRequest, NextResponse } from "next/server";
import { plans } from "@/lib/pricing";
import { getStripe } from "@/lib/stripe";
import {
  getStoredSubscription,
  getSubscription,
  resolveSubscription,
  setSubscription,
} from "@/lib/storage";
import { enabledProPasses } from "@/lib/pro-passes";

export async function GET(request: NextRequest) {
  const user = request.nextUrl.searchParams.get("user");
  if (!user) {
    return NextResponse.json({ error: "Missing user" }, { status: 400 });
  }
  const subscription = await getSubscription(user);
  // Booleans only: tells the pricing UI which one-time Pro passes are configured.
  return NextResponse.json({ subscription, plans, passes: enabledProPasses() });
}

export async function POST(request: NextRequest) {
  const wallet = await getAuthenticatedSession(request).catch(authError);
  if (wallet instanceof Response) return wallet;
  if (!wallet) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json();
  if (body?.userAddress !== undefined && !matchesSession(wallet, body.userAddress)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (body?.plan === "pro") {
    return NextResponse.json({ error: "Use Stripe checkout for Pro" }, { status: 403 });
  }
  if (body?.plan !== "free") {
    return NextResponse.json({ error: "Invalid plan" }, { status: 400 });
  }
  const { subscription: { stripeSubscriptionId }, stripeStatus } = await resolveSubscription(wallet.sub);
  if (stripeSubscriptionId && stripeStatus !== "missing" && stripeStatus !== "canceled") {
    try {
      const stripe = getStripe();
      if (!stripe) throw new Error("Stripe unavailable");
      await stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: true });
    } catch (error) {
      if (!missingSubscription(error)) {
        return NextResponse.json({ error: "Could not schedule cancellation" }, { status: 502 });
      }
    }
  }
  // A paid one-time pass has no subscription to cancel; keep Pro until the pass expires.
  const stored = await getStoredSubscription(wallet.sub);
  if (stored?.passExpiresAt && Date.parse(stored.passExpiresAt) > Date.now()) {
    const subscription = await getSubscription(wallet.sub);
    return NextResponse.json({
      subscription,
      message: "Your one-time Pro pass stays active until " +
        new Date(stored.passExpiresAt).toISOString().slice(0, 10) + ". It does not renew.",
    });
  }
  const subscription = await setSubscription(wallet.sub, "free");
  return NextResponse.json({ subscription, message: "Downgraded to Free." });
}
