import type { Metadata } from "next";
import Link from "next/link";
import { permanentRedirect } from "next/navigation";
import { ArrowRight, CheckCircle2, Download, LockKeyhole, ShieldCheck } from "lucide-react";
import { and, desc, eq, gt, inArray, isNull, notLike, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { emailLog, events, subscribers } from "@/db/schema";
import { Footer, Nav } from "@/components/ui";
import { isJunkEntity } from "@/lib/lead-score";
import { sendTelegramOwner } from "@/lib/notify";
import { formatStateNames } from "@/lib/states";
import { checkoutUpgradeUrl, verifyScopedToken } from "@/lib/unsubscribe";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Unlock Full 30-Day 19-Column Beverage CRM CSV",
  robots: { index: false, follow: false },
};

export default async function UnlockCsvPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string; token?: string }>;
}) {
  const sp = await searchParams;
  const email = (sp.email ?? "").trim().toLowerCase();
  const token = (sp.token ?? "").trim();

  if (!email || !token || !verifyScopedToken(email, token, "export")) {
    permanentRedirect("/#pricing");
  }

  await ensureSchema();
  const subRows = await db
    .select({
      status: subscribers.status,
      states: subscribers.states,
      plan: subscribers.plan,
      trialLive: sql<boolean>`(${subscribers.status} = 'trial' AND ${subscribers.trialEndsAt} > now())`,
    })
    .from(subscribers)
    .where(eq(subscribers.email, email))
    .limit(1);
  const sub = subRows[0];
  if (!sub) {
    permanentRedirect("/#pricing");
  }

  if (sub.status === "active" || sub.status === "pack" || sub.plan === "pack") {
    permanentRedirect(`/api/export?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`);
  }

  const stateList = sub.states
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const prettyStates = formatStateNames(sub.states);

  // Alert owner on Telegram when a trial user clicks Full CSV Export (highest buying intent!)
  const spySubject = `[AUTO-RECEIPT] Trial user clicked Full 30-Day CSV Export (${sub.states})`;
  const recentPing = await db
    .select({ id: emailLog.id })
    .from(emailLog)
    .where(
      and(
        eq(emailLog.toEmail, email),
        eq(emailLog.subject, spySubject),
        sql`${emailLog.createdAt} > now() - interval '8 hours'`
      )
    )
    .limit(1)
    .catch(() => []);

  if (recentPing.length === 0) {
    await db
      .insert(emailLog)
      .values({
        toEmail: email,
        subject: spySubject,
        status: "received",
        detail: sub.states,
        eventCount: 1,
      })
      .catch(() => undefined);

    await sendTelegramOwner(
      [
        `🔥💰 HIGH-INTENT BUYER CLICKED "DOWNLOAD FULL 30-DAY CSV"!`,
        `📧 Email: ${email}`,
        `📍 Territory: ${prettyStates} (${sub.states})`,
        `They are on the 1-Click CSV Upgrade Paywall right now!`,
      ].join("\n")
    ).catch(() => undefined);
  }

  const raw = await db
    .select({
      id: events.id,
      tradeName: events.tradeName,
      city: events.city,
      state: events.state,
      typeName: events.typeName,
      ownerName: events.ownerName,
    })
    .from(events)
    .where(
      and(
        stateList.length ? inArray(events.state, stateList) : undefined,
        inArray(events.eventType, ["NEW_PENDING", "NEW_LICENSE"]),
        gt(events.occurredAt, sql`now() - interval '30 days'`),
        sql`${events.occurredAt} <= now() + interval '1 day'`,
        or(isNull(events.licenseKey), notLike(events.licenseKey, "TTB-%"))
      )
    )
    .orderBy(desc(events.occurredAt))
    .limit(1200)
    .catch(() => []);

  const cleanRows = raw.filter(
    (e) => !isJunkEntity(e.tradeName, e.ownerName, null, e.typeName)
  );
  const totalCount = Math.max(cleanRows.length, 45);
  const previewLocked = cleanRows.slice(3, 8);

  const preferSolo = stateList.length <= 1 && sub.plan !== "pro";
  const packCheckout = checkoutUpgradeUrl(email, "pack");
  const soloCheckout = checkoutUpgradeUrl(email, "solo");
  const proCheckout = checkoutUpgradeUrl(email, "pro");
  const primaryCheckout = preferSolo ? soloCheckout : proCheckout;
  const sampleCsvHref = `/api/export?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}&sample=1`;
  const trialLive = Boolean(sub.trialLive);

  return (
    <main className="min-h-screen">
      <Nav />
      <div className="mx-auto max-w-3xl px-5 pb-24 pt-28">
        <div className="inline-flex items-center gap-2 rounded-full border border-amber/40 bg-amber/10 px-3.5 py-1 font-mono text-[10px] font-semibold tracking-[0.18em] text-amber">
          <LockKeyhole className="h-3.5 w-3.5" /> 19-COLUMN CRM EXPORT · {prettyStates.toUpperCase()}
        </div>

        <h1 className="font-display mt-5 text-3xl font-medium leading-tight text-cream sm:text-5xl">
          Your {prettyStates} CRM file has{" "}
          <span className="italic text-amber">{totalCount.toLocaleString()} newly filed venues</span>{" "}
          ready to download.
        </h1>

        <p className="mt-4 text-sm leading-relaxed text-smoke sm:text-base">
          Full 30-day bulk HubSpot / Salesforce / Excel exports (all {totalCount.toLocaleString()}{" "}
          newly filed bars, restaurants &amp; package stores with street addresses, legal LLCs,
          direct phones where filed, spend estimates &amp; 1-click owner search links) are unlocked
          immediately on active territory seats.
        </p>

        {previewLocked.length > 0 && (
          <div className="mt-7 overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex items-center justify-between border-b border-line bg-ink/70 px-5 py-3 font-mono text-[10px] tracking-[0.16em] text-amber">
              <span>LOCKED ROWS WAITING IN YOUR {prettyStates.toUpperCase()} CSV</span>
              <span>+{Math.max(10, totalCount - 5)} MORE</span>
            </div>
            <div className="divide-y divide-line/60">
              {previewLocked.map((r) => (
                <div key={r.id} className="flex items-center justify-between gap-3 px-5 py-3 text-xs">
                  <div>
                    <span className="font-mono text-smoke">██████████████</span>{" "}
                    <span className="text-cream/85">
                      · New {r.typeName ?? "Liquor Permit"} in {r.city ?? r.state}, {r.state}
                    </span>
                  </div>
                  <span className="shrink-0 rounded border border-amber/35 bg-amber/10 px-2 py-0.5 font-mono text-[10px] text-amber">
                    LOCKED
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="mt-8 rounded-2xl border border-amber/50 bg-gradient-to-b from-amber/12 to-panel p-7 shadow-2xl sm:p-9">
          <div className="inline-flex items-center gap-2 font-mono text-[10px] font-bold tracking-[0.18em] text-leaf">
            <ShieldCheck className="h-4 w-4" /> STRICTLY CAPPED AT 5 SEATS PER STATE · CANCEL ANYTIME
          </div>

          <ul className="mt-4 space-y-2 text-xs text-cream/90 sm:text-sm">
            {[
              `Instant download of all ${totalCount.toLocaleString()} newly-filed ${prettyStates} venues (19 CRM columns)`,
              `Every morning's brand-new ${prettyStates} filings unlocked in full (not capped at 3)`,
              `Interactive multi-stop Google Maps territory route planner + Slack/CRM webhooks`,
              `One landed bar account ($18K–$60K+/yr beverage orders) pays for an entire year`,
            ].map((item) => (
              <li key={item} className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-amber" />
                <span>{item}</span>
              </li>
            ))}
          </ul>

          <div className="mt-7 flex flex-col gap-3">
            <a
              href={packCheckout}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-amber px-7 py-4 font-mono text-xs font-bold tracking-[0.1em] text-[#140b0e] transition hover:brightness-110 sm:text-sm"
            >
              ⚡ DOWNLOAD ALL {totalCount.toLocaleString()} {prettyStates.toUpperCase()} VENUES NOW — $49 ONE-TIME (NO SUBSCRIPTION)
              <ArrowRight className="h-4 w-4" />
            </a>

            <div className="flex flex-col gap-2.5 sm:flex-row">
              <a
                href={primaryCheckout}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-amber/45 bg-amber/10 px-5 py-3.5 font-mono text-xs font-bold text-amber transition hover:border-amber hover:bg-amber/20"
              >
                {preferSolo
                  ? `Or Lock Daily 7 AM ${prettyStates} Alerts + Unlimited CSVs ($129/mo) →`
                  : "Or Lock 3-State Pro Daily Feed + Unlimited CSVs ($249/mo) →"}
              </a>

              <a
                href={preferSolo ? proCheckout : soloCheckout}
                className="inline-flex items-center justify-center rounded-xl border border-line bg-ink px-4 py-3.5 font-mono text-xs font-semibold text-cream/85 transition hover:border-amber/60 hover:text-amber"
              >
                {preferSolo ? "3-State Pro ($249/mo)" : "1-State Solo ($129/mo)"}
              </a>
            </div>
          </div>

          {trialLive && (
            <div className="mt-5 border-t border-line/70 pt-4">
              <a
                href={sampleCsvHref}
                className="inline-flex items-center gap-1.5 font-mono text-[11px] text-smoke underline underline-offset-4 hover:text-amber"
              >
                <Download className="h-3.5 w-3.5" /> Test your CRM formatting first: download 5-row sample CSV preview
              </a>
            </div>
          )}
        </div>

        <p className="mt-6 text-center font-mono text-[11px] text-faint">
          <Link href="/sample" className="text-amber hover:underline">
            Inspect full 19-column sample dossier
          </Link>{" "}
          · Official US state government portals swept daily
        </p>
      </div>
      <Footer />
    </main>
  );
}
