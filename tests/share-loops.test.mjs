import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

registerHooks({
  resolve(name, context, next) {
    if (name === "next/og" || name === "next/server") {
      return next(name + ".js", context);
    }
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:{}}}" };
    }
    if (name.startsWith("@/")) {
      const base = path.join(rootDir, name.slice(2));
      for (const ext of [".ts", ".tsx"]) {
        try {
          if (statSync(base + ext).isFile()) return next(base + ext, context);
        } catch {
          // try next extension
        }
      }
    }
    if (name.startsWith(".") && context.parentURL?.startsWith("file://") && !/\.(ts|tsx|mjs|js|json)$/.test(name)) {
      const parent = fileURLToPath(new URL(".", context.parentURL));
      for (const ext of [".ts", ".tsx"]) {
        try {
          if (statSync(path.join(parent, name + ext)).isFile()) return next(name + ext, context);
        } catch {
          // try next extension
        }
      }
    }
    return next(name, context);
  },
});

const share = await import("../lib/share.ts");
const referral = await import("../lib/referral.ts");
const ogCard = await import("../lib/og-card.ts");
const ogRoute = await import("../app/api/og/route.ts");
const referralRoute = await import("../app/api/referral/route.ts");

const EVM = "0xAbCdEf0123456789aBCdef0123456789AbCdEf01";
const SOL = "GDR5SCMWxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx".slice(0, 0) + "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
// Patterns assembled from fragments so this file itself never spells out personal identifiers.
const frag = (...parts) => new RegExp(parts.join(""), "i");
const PERSONAL = [frag("j", "tsid", "kenu"), frag("lightning", "comms"), frag("lightning ", "communications"), frag("ste", "ven"), frag("com", "eau")];

function assertNoPersonal(text, label) {
  for (const re of PERSONAL) assert.doesNotMatch(String(text), re, `${label} leaks personal info (${re})`);
}

test("share URL builder produces absolute alphamirror.trade URLs with optional ref", () => {
  assert.equal(share.absoluteShareUrl("/leaderboard"), "https://alphamirror.trade/leaderboard");
  assert.equal(
    share.absoluteShareUrl(share.walletSharePath(EVM), EVM),
    `https://alphamirror.trade/wallet/${EVM}?ref=${EVM.toLowerCase()}`,
  );
  // invalid refs are dropped, foreign origins are rewritten to alphamirror.trade
  assert.equal(share.absoluteShareUrl("/leaderboard", "<script>"), "https://alphamirror.trade/leaderboard");
  assert.equal(share.absoluteShareUrl("https://evil.example/phish?ref=old"), "https://alphamirror.trade/phish");
  // leaderboard filters are preserved
  assert.equal(
    share.absoluteShareUrl("/leaderboard?window=30d&chain=base", "invite_01"),
    "https://alphamirror.trade/leaderboard?window=30d&chain=base&ref=invite_01",
  );
});

test("X intent URL is cleanly encoded and carries no personal handle", () => {
  const text = share.walletShareText(EVM);
  const url = share.absoluteShareUrl(share.walletSharePath(EVM), "abc123");
  const intent = share.buildXIntentUrl(text, url);
  const parsed = new URL(intent);
  assert.equal(parsed.origin + parsed.pathname, "https://x.com/intent/tweet");
  assert.equal(parsed.searchParams.get("text"), text);
  assert.equal(parsed.searchParams.get("url"), url);
  assert.equal(parsed.searchParams.has("via"), false);
  assert.ok(!intent.includes(" "), "spaces must be encoded");
  assert.match(text, /0xAbCd\.\.\.Ef01/);
  assert.match(text, /on EVM/);
  assertNoPersonal(intent, "wallet intent");
  assertNoPersonal(share.buildXIntentUrl(share.leaderboardShareText("solana"), share.absoluteShareUrl("/leaderboard")), "leaderboard intent");
  assert.match(share.leaderboardShareText("solana"), /Top Solana wallets/);
  assert.match(share.leaderboardShareText(null), /multiple chains/);
});

test("wallet chain labels follow the address format and allowlisted hints", () => {
  assert.equal(share.walletChainLabel(EVM), "EVM");
  assert.equal(share.walletChainLabel(EVM, "base"), "Base");
  assert.equal(share.walletChainLabel(EVM, "solana"), "EVM");
  assert.equal(share.walletChainLabel(SOL), "Solana");
  assert.equal(share.walletChainLabel("not-an-address"), null);
  assert.equal(share.normalizeOgChain("<b>"), null);
});

test("metadata helpers emit OG + twitter large-image cards without creator handles", () => {
  const wallet = share.walletMetadata(EVM);
  assert.equal(wallet.title, "Wallet 0xAbCd...Ef01 on EVM");
  assert.equal(wallet.twitter.card, "summary_large_image");
  assert.equal(wallet.twitter.creator, undefined);
  assert.equal(wallet.twitter.site, undefined);
  assert.match(wallet.openGraph.images[0].url, /^\/api\/og\?type=wallet&address=0xAbCd/);
  assert.equal(wallet.openGraph.images[0].width, 1200);
  assert.equal(wallet.openGraph.url, `https://alphamirror.trade/wallet/${EVM}`);

  const bad = share.walletMetadata("<script>alert(1)</script>");
  assert.equal(bad.openGraph.images[0].url, "/api/og?type=site");

  const lb = share.leaderboardMetadata();
  assert.equal(lb.twitter.card, "summary_large_image");
  assert.equal(lb.openGraph.images[0].url, "/api/og?type=leaderboard");
  assert.equal(share.leaderboardMetadata("base").openGraph.images[0].url, "/api/og?type=leaderboard&chain=base");

  for (const m of [wallet, bad, lb]) assertNoPersonal(JSON.stringify(m), "metadata");
});

test("referral code validation enforces the allowlist and length cap", () => {
  assert.equal(referral.sanitizeReferralCode(EVM), EVM.toLowerCase());
  assert.equal(referral.sanitizeReferralCode(SOL), SOL);
  assert.equal(referral.sanitizeReferralCode("  invite-01_A "), "invite-01_A");
  for (const bad of [
    "",
    "ab",
    "a".repeat(65),
    "<script>alert(1)</script>",
    "javascript:alert(1)",
    "a b",
    "ref=1",
    "%3Csvg%3E",
    "../../etc",
    "\u0000abc",
    null,
    undefined,
    42,
    { ref: "abc" },
  ]) {
    assert.equal(referral.sanitizeReferralCode(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(referral.readReferralFromSearch("?window=30d&ref=friend1"), "friend1");
  assert.equal(referral.readReferralFromSearch("?ref=%3Cimg%20src%3Dx%3E"), null);
});

test("referral capture is first-touch and never overrides an existing referral", () => {
  const now = new Date("2026-12-24T02:00:00.000Z");
  const first = referral.captureReferral({ search: "?ref=alice", existing: null, now });
  assert.deepEqual(first, { stored: { ref: "alice", capturedAt: now.toISOString() }, captured: true });
  const second = referral.captureReferral({ search: "?ref=bob", existing: first.stored, now });
  assert.deepEqual(second, { stored: first.stored, captured: false });
  assert.deepEqual(referral.captureReferral({ search: "?ref=<x>", existing: null }), { stored: null, captured: false });
  assert.deepEqual(referral.parseStoredReferral(JSON.stringify(first.stored)), first.stored);
  assert.equal(referral.parseStoredReferral("{\"ref\":\"<bad>\"}"), null);
  const cookie = referral.buildReferralCookie("alice", true);
  assert.match(cookie, /^am_ref=alice; Path=\/; Max-Age=\d+; SameSite=Lax; Secure$/);
  assert.equal(referral.readReferralCookie("foo=1; am_ref=alice"), "alice");
  assert.equal(referral.readReferralCookie("am_ref=%3Cscript%3E"), null);
});

test("OG card specs only draw validated, shortened data", () => {
  const wallet = ogCard.buildOgCardSpec(new URLSearchParams({ type: "wallet", address: EVM, chain: "optimism" }));
  assert.equal(wallet.headline, "0xAbCd...Ef01");
  assert.equal(wallet.badge, "Optimism");
  const injected = ogCard.buildOgCardSpec(new URLSearchParams({ type: "wallet", address: "<script>alert(1)</script>" }));
  assert.equal(injected.type, "site");
  assert.doesNotMatch(injected.headline, /script/);
  const lb = ogCard.buildOgCardSpec(new URLSearchParams({ type: "leaderboard", chain: "stellar" }));
  assert.equal(lb.headline, "Top Stellar wallets");
  for (const s of [wallet, injected, lb]) assertNoPersonal(JSON.stringify(s), "og spec");
});

test("GET /api/og returns a 200 PNG for site, wallet, and leaderboard cards", async () => {
  for (const q of [
    "type=site",
    `type=wallet&address=${EVM}&chain=base`,
    `type=wallet&address=${SOL}`,
    "type=leaderboard",
    "type=leaderboard&chain=xrpl",
    "type=wallet&address=%3Cscript%3E",
    "",
  ]) {
    const res = await ogRoute.GET(new Request(`https://alphamirror.trade/api/og?${q}`));
    assert.equal(res.status, 200, q);
    assert.equal(res.headers.get("content-type"), "image/png", q);
    assert.match(res.headers.get("cache-control") ?? "", /public/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual(Array.from(bytes.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], q);
    // PNG IHDR width/height
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint32(16), 1200);
    assert.equal(view.getUint32(20), 630);
  }
});

test("/api/referral validates codes and records first touch only", async () => {
  const ok = await referralRoute.GET(new Request("https://alphamirror.trade/api/referral?validate=alice"));
  assert.deepEqual(await ok.json(), { valid: true, ref: "alice" });
  const bad = await referralRoute.GET(new Request("https://alphamirror.trade/api/referral?validate=%3Cscript%3E"));
  assert.deepEqual(await bad.json(), { valid: false, ref: null });

  const post = (body, headers = {}) =>
    referralRoute.POST(
      new Request("https://alphamirror.trade/api/referral", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const first = await post({ ref: "alice" });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ref: "alice", captured: true });
  assert.match(first.headers.get("set-cookie") ?? "", /^am_ref=alice;.*Secure/);

  const again = await post({ ref: "bob" }, { cookie: "am_ref=alice" });
  assert.deepEqual(await again.json(), { ref: "alice", captured: false });
  assert.equal(again.headers.get("set-cookie"), null);

  assert.equal((await post({ ref: "<script>" })).status, 400);
  assert.equal((await post({ ref: "alice" }, { origin: "https://evil.example" })).status, 403);
});

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".git", ".next", ".open-next"].includes(entry)) continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js|json|jsonc|md|txt)$/.test(entry)) out.push(full);
  }
  return out;
}

test("share/referral source files contain no personal handles or domains", () => {
  const files = [
    "lib/share.ts",
    "lib/referral.ts",
    "lib/og-card.ts",
    "components/ShareBar.tsx",
    "components/ReferralCapture.tsx",
    "app/api/og/route.ts",
    "app/api/referral/route.ts",
    "app/layout.tsx",
    "app/leaderboard/layout.tsx",
    "app/wallet/[address]/page.tsx",
  ];
  for (const f of files) assertNoPersonal(readFileSync(path.join(rootDir, f), "utf8"), f);
  // Site-wide metadata must not declare a twitter creator/site handle.
  const layout = readFileSync(path.join(rootDir, "app/layout.tsx"), "utf8");
  assert.doesNotMatch(layout, /creator\s*:/);
  void walk;
});
