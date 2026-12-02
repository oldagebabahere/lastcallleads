import type { Metadata } from "next";
import Link from "next/link";
import { permanentRedirect } from "next/navigation";
import { Building2, ExternalLink, MapPin, ShieldCheck, Sparkles } from "lucide-react";
import { and, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { emailLog, licenses } from "@/db/schema";
import OneClickTrialButton from "@/components/one-click-trial-button";
import { Footer, Nav } from "@/components/ui";
import { isJunkEntity } from "@/lib/lead-score";
import { sendTelegramOwner } from "@/lib/notify";
import { LIVE_STATE_SET, stateFullName } from "@/lib/states";
import { verifyScopedToken } from "@/lib/unsubscribe";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Unlocked Territory Dossier — Pre-Opening Hospitality Filings",
  robots: { index: false, follow: false },
};

export default async function UnlockDossierPage({
  searchParams,
}: {
  searchParams: Promise<{ e?: string; s?: string; c?: string; t?: string }>;
}) {
  const sp = await searchParams;
  const email = (sp.e ?? "").trim().toLowerCase();
  const rawState = (sp.s ?? "TX").trim().toUpperCase();
  const state = LIVE_STATE_SET.has(rawState) ? rawState : "TX";
  const company = (sp.c ?? "").trim().slice(0, 90);
  const token = (sp.t ?? "").trim();

  if (!email || !token || !verifyScopedToken(email, token, "unlock")) {
    permanentRedirect("/sample");
  }

  await ensureSchema();
  const stateName = stateFullName(state);

  // 1) Deduplicated real-time Spy Ping to Owner's Telegram the moment a prospect opens!
  const spySubject = `[AUTO-RECEIPT] Prospect opened unlock dossier (${state})`;
  const recentPing = await db
    .select({ id: emailLog.id })
    .from(emailLog)
    .where(
      and(
        eq(emailLog.toEmail, email),
        eq(emailLog.subject, spySubject),
        sql`${emailLog.createdAt} > now() - interval '12 hours'`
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
        detail: company || state,
        eventCount: 1,
      })
      .catch(() => undefined);

    await sendTelegramOwner(
      [
        `👀🔥 HOT PROSPECT JUST CLICKED YOUR UNLOCK LINK!`,
        company ? `🏢 Company: ${company}` : "",
        `📧 Email: ${email}`,
        `📍 Territory: ${stateName} (${state})`,
        `They are viewing 3 unlocked ${stateName} bar addresses on-screen right now!`,
      ]
        .filter(Boolean)
        .join("\n")
    ).catch(() => undefined);
  }

  // 2) Pull 3 real, freshly filed pending/new venues with complete street addresses & LLCs
  const rawVenues = await db
    .select({
      key: licenses.licenseKey,
      kind: licenses.kind,
      tradeName: licenses.tradeName,
      ownerName: licenses.ownerName,
      address: licenses.address,
      city: licenses.city,
      zip: licenses.zip,
      typeName: licenses.typeName,
      phone: licenses.phone,
      filedAt: licenses.filedAt,
    })
    .from(licenses)
    .where(
      and(
        eq(licenses.state, state),
        inArray(licenses.kind, ["pending", "active"]),
        isNotNull(licenses.tradeName),
        ne(licenses.tradeName, ""),
        isNotNull(licenses.address),
        ne(licenses.address, "")
      )
    )
    .orderBy(desc(licenses.filedAt), desc(licenses.id))
    .limit(20)
    .catch(() => []);

  const seen = new Set<string>();
  const unlockedVenues = rawVenues
    .filter((v) => {
      const k = `${(v.tradeName ?? "").toLowerCase()}|${(v.city ?? "").toLowerCase()}`;
      if (seen.has(k)) return false;
      if (isJunkEntity(v.tradeName, v.ownerName, v.typeName)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 3);

  return (
    <main className="min-h-screen">
      <Nav />
      <div className="mx-auto max-w-4xl px-5 pb-24 pt-28">
        <div className="inline-flex items-center gap-2 rounded-full border border-amber/40 bg-amber/10 px-3.5 py-1 font-mono text-[10px] font-semibold tracking-[0.18em] text-amber">
          <Sparkles className="h-3.5 w-3.5" /> COMPLIMENTARY UNLOCKED DOSSIER · {stateName.toUpperCase()}
        </div>

        <h1 className="font-display mt-5 text-3xl font-medium leading-tight text-cream sm:text-5xl">
          {company ? (
            <>
              Prepared for <span className="italic text-amber">{company}</span>:
            </>
          ) : (
            <>Unlocked {stateName} Dossier:</>
          )}{" "}
          3 newly filed venues (60–90 days pre-opening).
        </h1>

        <p className="mt-4 max-w-2xl text-sm leading-relaxed text-smoke sm:text-base">
          Every venue below just filed official {stateName} alcohol licensing paperwork — before
          opening orders, tap handles, POS terminals, and supplier accounts are locked in.
        </p>

        <div className="mt-8 space-y-4">
          {unlockedVenues.map((v, idx) => {
            const fullAddr = [v.address, v.city, state, v.zip].filter(Boolean).join(", ");
            const mapsHref = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddr)}`;
            const llcSearchHref = `https://www.google.com/search?q=${encodeURIComponent(`"${v.ownerName ?? v.tradeName}" ${stateName} owner LinkedIn`)}`;
            return (
              <div
                key={v.key}
                className="rounded-2xl border border-amber/35 bg-panel p-6 shadow-xl"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                  <span className="font-mono text-[10px] font-bold tracking-[0.18em] text-amber">
                    #{idx + 1} · {v.kind === "pending" ? "PENDING APPLICATION" : "RECENT FILING"} ·{" "}
                    {v.typeName ?? "Liquor Permit"}
                  </span>
                  <span className="rounded-full border border-leaf/40 bg-leaf/15 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-leaf">
                    UNLOCKED FOR YOU
                  </span>
                </div>

                <h2 className="font-display mt-3.5 text-2xl font-medium text-cream">
                  {v.tradeName}
                </h2>

                <div className="mt-2.5 grid gap-2 text-xs text-cream/85 sm:grid-cols-2">
                  <p className="flex items-center gap-2 font-mono">
                    <MapPin className="h-3.5 w-3.5 shrink-0 text-amber" />
                    <span>{fullAddr}</span>
                  </p>
                  <p className="flex items-center gap-2 font-mono">
                    <Building2 className="h-3.5 w-3.5 shrink-0 text-amber" />
                    <span>Entity: {v.ownerName ?? v.tradeName}</span>
                  </p>
                </div>

                <div className="mt-4 flex flex-wrap gap-2.5">
                  <a
                    href={mapsHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-ink px-3 py-1.5 font-mono text-[11px] text-amber hover:border-amber/60"
                  >
                    Google Maps + Street View <ExternalLink className="h-3 w-3" />
                  </a>
                  <a
                    href={llcSearchHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-ink px-3 py-1.5 font-mono text-[11px] text-cream/85 hover:border-amber/60 hover:text-amber"
                  >
                    Find Managing Partner <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>

        {/* 1-Click Frictionless Trial Activation Box */}
        <div className="mt-10 rounded-2xl border border-leaf/45 bg-gradient-to-b from-leaf/10 to-panel p-7 text-center shadow-2xl sm:p-10">
          <div className="mx-auto inline-flex items-center gap-2 font-mono text-[10px] font-bold tracking-[0.2em] text-leaf">
            <ShieldCheck className="h-4 w-4" /> CAPPED AT 5 SEATS PER STATE TO PROTECT YOUR ROUTE
          </div>
          <h3 className="font-display mx-auto mt-3 max-w-xl text-2xl font-medium text-cream sm:text-3xl">
            Want tomorrow morning&apos;s new {stateName} filings in your inbox at 7:00 AM?
          </h3>
          <p className="mx-auto mt-2.5 max-w-lg text-sm leading-relaxed text-smoke">
            Tap once below to activate your complimentary 7-day {stateName} morning dossier (includes
            1-click Google Maps multi-stop routes + 19-column CRM CSV). Zero credit card required.
          </p>
          <div className="mt-6">
            <OneClickTrialButton email={email} stateCode={state} stateName={stateName} />
          </div>
          <div className="mt-5 border-t border-line/70 pt-4 font-mono text-[10px] tracking-[0.14em] text-faint">
            OR{" "}
            <Link href={`/?state=${state}#pricing`} className="text-amber underline underline-offset-4">
              COMPARE SOLO ($129/MO) &amp; MULTI-STATE PRO ($249/MO) PLANS →
            </Link>
          </div>
        </div>
      </div>
      <Footer />
    </main>
  );
}
