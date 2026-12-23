import { missingSubscription } from "@/lib/subscription-status";
import { authError, getAuthenticatedSession, matchesSession } from "@/lib/wallet-auth";
import { NextRequest, NextResponse } from "next/server";
import { plans } from "@/lib/pricing";
import { getStripe } from "@/lib/stripe";
import { getSubscription, resolveSubscription, setSubscription } from "@/lib/storage";

export async function GET(request: NextRequest) {
  const user = request.nextUrl.searchParams.get("user");
  if (!user) {
    return NextResponse.json({ error: "Missing user" }, { status: 400 });
  }
  const subscription = await getSubscription(user);
  return NextResponse.json({ subscription, plans });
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
  const subscription = await setSubscription(wallet.sub, "free");
  return NextResponse.json({ subscription, message: "Downgraded to Free." });
}
