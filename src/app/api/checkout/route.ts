// Authenticated 1-click upgrade & $49 One-Time CSV Pack checkout endpoint.
// Linked from trial welcome, morning FOMO digests, /unlock-csv, /datasets, and Homepage.
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { subscribers } from "@/db/schema";
import {
  DODO_PACK_DIRECT_BUY_URL,
  createDodoCheckout,
  dodoConfigured,
} from "@/lib/dodo";
import { sendTelegramOwner } from "@/lib/notify";
import { siteUrl } from "@/lib/site";
import { LIVE_STATE_SET } from "@/lib/states";
import { scopedToken, verifyScopedToken } from "@/lib/unsubscribe";
import { eq } from "drizzle-orm";

export const dynamic = "force-dynamic";

const BOT_UA_RE =
  /(bot|spider|crawl|headless|preview|safelinks|mimecast|barracuda|proofpoint|facebookexternalhit|twitterbot|slackbot|whatsapp|telegrambot|curl|wget|python)/i;

export async function POST(req: Request) {
  const ua = req.headers.get("user-agent") ?? "";
  if (BOT_UA_RE.test(ua)) {
    return Response.redirect(`${siteUrl()}/#pricing`, 303);
  }
  let rawState = "TX";
  try {
    const ct = req.headers.get("content-type") ?? "";
    if (ct.includes("application/json")) {
      const b = (await req.json()) as { state?: string };
      rawState = (b.state ?? "TX").trim().toUpperCase();
    } else {
      const fd = await req.formData();
      rawState = String(fd.get("state") ?? "TX").trim().toUpperCase();
    }
  } catch {
    rawState = "TX";
  }
  const chosenState = LIVE_STATE_SET.has(rawState) ? rawState : "TX";

  try {
    const checkoutUrl = await createDodoCheckout({
      plan: "pack",
      states: chosenState,
      returnUrl: `${siteUrl()}/welcome?session=ok&plan=pack&states=${encodeURIComponent(chosenState)}`,
    });
    await sendTelegramOwner(
      `⚡💳 HUMAN CLICKED $49 ONE-TIME CSV CHECKOUT!\nTerritory: ${chosenState}\nSource: Website Buy Button (POST)`
    ).catch(() => undefined);
    return Response.redirect(checkoutUrl, 303);
  } catch {
    return Response.redirect(DODO_PACK_DIRECT_BUY_URL, 303);
  }
}

export async function GET(req: Request) {
  const ua = req.headers.get("user-agent") ?? "";
  if (BOT_UA_RE.test(ua)) {
    return Response.redirect(`${siteUrl()}/#pricing`, 302);
  }
  const url = new URL(req.url);
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  const token = url.searchParams.get("token") ?? "";
  const requestedPlan = (url.searchParams.get("plan") ?? "").toLowerCase();

  // Never create unauthenticated Dodo sessions or Telegram pings on anonymous GET
  // (modern headless crawlers follow <a href> GET links every 10m; real website buttons use POST!).
  if (requestedPlan === "pack" && (!email || !token)) {
    return Response.redirect(`${siteUrl()}/datasets`, 302);
  }

  if (!email || !verifyScopedToken(email, token, "checkout")) {
    if (requestedPlan === "pack") {
      return Response.redirect(DODO_PACK_DIRECT_BUY_URL, 302);
    }
    return Response.redirect(`${siteUrl()}/#pricing`, 302);
  }

  if (!dodoConfigured()) {
    if (requestedPlan === "pack") {
      return Response.redirect(DODO_PACK_DIRECT_BUY_URL, 302);
    }
    return Response.redirect(
      `${siteUrl()}/contact?subject=${encodeURIComponent("Billing or cancellation")}`,
      302
    );
  }

  await ensureSchema();
  const rows = await db
    .select()
    .from(subscribers)
    .where(eq(subscribers.email, email))
    .limit(1);
  const sub = rows[0];
  if (!sub) {
    if (requestedPlan === "pack") {
      return Response.redirect(DODO_PACK_DIRECT_BUY_URL, 302);
    }
    return Response.redirect(`${siteUrl()}/#pricing`, 302);
  }

  const plan =
    requestedPlan === "pack" || requestedPlan === "pro" || requestedPlan === "solo"
      ? requestedPlan
      : sub.plan === "pro"
        ? "pro"
        : "solo";

  try {
    const unlockTok = scopedToken(sub.email, "unlock");
    const checkoutUrl = await createDodoCheckout({
      email: sub.email,
      subscriberId: sub.id,
      plan,
      states: sub.states,
      returnUrl: `${siteUrl()}/welcome?session=ok&email=${encodeURIComponent(sub.email)}&token=${encodeURIComponent(unlockTok)}&states=${encodeURIComponent(sub.states)}&plan=${encodeURIComponent(plan)}`,
    });
    await sendTelegramOwner(
      `💳🔥 LEAD OPENED DODO CHECKOUT (${plan === "pack" ? "$49 ONE-TIME CSV" : plan === "pro" ? "$249/MO PRO" : "$129/MO SOLO"})!\nEmail: ${sub.email}\nTerritory: ${sub.states}`
    ).catch(() => undefined);
    return Response.redirect(checkoutUrl, 302);
  } catch {
    if (plan === "pack") {
      return Response.redirect(DODO_PACK_DIRECT_BUY_URL, 302);
    }
    return Response.redirect(`${siteUrl()}/contact`, 302);
  }
}
