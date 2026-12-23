import { authError, getAuthenticatedSession } from "@/lib/wallet-auth";
import { getSubscription } from "@/lib/storage";
import { appBaseUrl, getStripe } from "@/lib/stripe";

export async function POST(request: Request) {
  const session = await getAuthenticatedSession(request).catch(authError);
  if (session instanceof Response) return session;
  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { stripeCustomerId: customer } = await getSubscription(session.sub);
  if (!customer) return Response.json({ error: "No Stripe customer for this wallet" }, { status: 404 });
  const stripe = getStripe();
  if (!stripe) return Response.json({ error: "Stripe unavailable" }, { status: 503 });
  try {
    const { url } = await stripe.billingPortal.sessions.create({
      customer, return_url: appBaseUrl() + "/pricing",
    });
    return Response.json({ url });
  } catch {
    return Response.json({ error: "Cannot open billing portal" }, { status: 502 });
  }
}
