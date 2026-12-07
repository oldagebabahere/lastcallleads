// Email delivery via Resend (with automatic dry-run logging when RESEND_API_KEY is unset).
import { and, desc, gt, inArray, notLike, sql } from "drizzle-orm";
import { db } from "@/db";
import { emailLog, events, licenses, type FilingEvent, type Subscriber } from "@/db/schema";
import { BRAND } from "@/lib/brand";
import { PUBLIC_CONFIG } from "@/lib/public-config";
import {
  checkoutUpgradeUrl,
  exportUrl,
  filingUnlockUrl,
  prefsUrl,
  scopedToken,
  unsubscribeUrls,
} from "@/lib/unsubscribe";
import { dedupeKey, isJunkEntity, scoreFiling } from "@/lib/lead-score";
import { buildBeverageDossier, parseEventMeta } from "@/lib/beverage-intel";
import { isMailTransportConfigured, sendTransactionalMail } from "@/lib/mailer";
import { formatStateNames, stateFullName } from "@/lib/states";
import { siteUrl } from "@/lib/site";

export function alertFrom(): string {
  return (
    process.env.ALERT_FROM_EMAIL?.trim() ||
    `${BRAND.name} Alerts <${process.env.SMTP_USER?.trim() || PUBLIC_CONFIG.contactEmail}>`
  );
}

export type DigestExtra = Map<
  string,
  {
    phone: string | null;
    address: string | null;
    zip: string | null;
    typeName: string | null;
    sourceUrl?: string | null;
    monthlyRevenue?: number | null;
    existingUnits?: number | null;
  }
>;
export type DigestOpts = { total?: number; extra?: DigestExtra };
export type SendStatus = "sent" | "dry_run" | "error";

export function digestSubject(evts: FilingEvent[], total?: number): string {
  const shown = Math.min(15, evts.length);
  const fullTotal = Math.max(total ?? 0, evts.length);
  const states = Array.from(new Set(evts.map((e) => stateFullName(e.state)))).join(" + ");
  if (fullTotal > shown) {
    return `Top ${shown} of ${fullTotal} new filings — ${states}`;
  }
  return `${shown} new filing${shown === 1 ? "" : "s"} — ${states}`;
}

function esc(s: string | null | undefined): string {
  return (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatCleanAddress(
  address: string | null | undefined,
  neighborhood: string | null | undefined,
  city: string | null | undefined,
  state: string | null | undefined,
  zip: string | null | undefined
): string {
  const parts: string[] = [];
  const rawAddr = (address ?? "").trim();
  const lower = rawAddr.toLowerCase();
  if (rawAddr) parts.push(rawAddr);
  if (neighborhood && !lower.includes(neighborhood.toLowerCase())) parts.push(neighborhood.trim());
  if (city && !lower.includes(city.toLowerCase())) parts.push(city.trim());
  if (state && !new RegExp(`\\b${state.trim().toLowerCase()}\\b`).test(lower)) {
    parts.push(state.trim());
  }
  if (zip && !lower.includes(zip.trim().toLowerCase())) parts.push(zip.trim());
  return parts.join(", ");
}

function emailBrandHeader(subtitle: string): string {
  const logoSrc = `${siteUrl()}/brand-logo.png`;
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:16px">
    <tr>
      <td style="width:46px;vertical-align:middle;padding-right:12px">
        <img src="${logoSrc}" alt="${esc(BRAND.name)}" width="40" height="40" style="display:block;width:40px;height:40px;border-radius:10px;border:1px solid #e9a13b66;object-fit:cover" />
      </td>
      <td style="vertical-align:middle">
        <div style="font-size:12px;letter-spacing:0.22em;color:#e9a13b;text-transform:uppercase;font-family:monospace;font-weight:700">${esc(BRAND.name)}</div>
        <div style="font-size:10px;letter-spacing:0.18em;color:#988689;text-transform:uppercase;font-family:monospace;margin-top:2px">${esc(subtitle)}</div>
      </td>
    </tr>
  </table>`;
}

const HOT_TYPES = [
  "mixed beverage",
  "late hours",
  "package store",
  "restaurant",
  "full service",
  "bar",
  "brewpub",
  "liquor",
];

function isHot(e: FilingEvent): boolean {
  const blob = `${e.typeName ?? ""} ${e.summary ?? ""}`.toLowerCase();
  return HOT_TYPES.some((k) => blob.includes(k));
}

export function isOwnerAddress(to: string): boolean {
  const ops = (process.env.OPS_EMAIL ?? "").trim().toLowerCase();
  const support = (process.env.SUPPORT_INBOX_EMAIL ?? "").trim().toLowerCase();
  const target = to.trim().toLowerCase();
  return Boolean(target && (target === ops || target === support));
}

function missingAddress(to: string): boolean {
  return !PUBLIC_CONFIG.postalAddress && !isOwnerAddress(to);
}

export function digestHtml(
  sub: Subscriber,
  evts: FilingEvent[],
  opts: DigestOpts = {}
): string {
  const unsubscribe = unsubscribeUrls(sub.email);
  const scored = evts.map((e) => {
    const baseScore = scoreFiling({
      eventType: e.eventType,
      typeName: e.typeName,
      city: e.city,
      county: e.county,
      occurredAt: e.occurredAt,
      summary: e.summary,
    });
    const inf = e.licenseKey ? opts.extra?.get(`${e.state}|${e.licenseKey}`) : undefined;
    const whaleBoost =
      (inf?.monthlyRevenue && inf.monthlyRevenue >= 50_000 ? 15 : 0) +
      (inf?.existingUnits && inf.existingUnits >= 2 ? 12 : 0);
    return {
      e,
      score:
        whaleBoost > 0
          ? {
              ...baseScore,
              value: Math.min(99, baseScore.value + whaleBoost),
              tier: "A" as const,
            }
          : baseScore,
    };
  });
  const rankedAll = [...scored].sort((a, b) => b.score.value - a.score.value);
  const isTrial = sub.status === "trial";
  // REVENUE & FOMO GATE: Active paying subscribers get Top 15 full unlocked dossiers;
  // Free trial users get Top 3 full unlocked morning leads (proving 100% daily freshness!)
  // + a locked FOMO preview of today's remaining newly-filed bars with 1-click Dodo upgrade!
  const ranked = rankedAll.slice(0, isTrial ? 3 : 15);
  const lockedTeasers = isTrial ? rankedAll.slice(3, 8) : [];
  const top = ranked[0];
  const totalCount = Math.max(opts.total ?? 0, evts.length);
  const remainingCount = Math.max(0, totalCount - ranked.length);
  const hotCount = scored.filter((s) => s.score.tier === "A" || isHot(s.e)).length;

  const rows = ranked
    .map(({ e, score }) => {
      const hot = score.tier === "A";
      const badge =
        e.eventType === "NEW_PENDING"
          ? `<span style="color:#e9a13b;font-weight:700">FILED</span>`
          : e.eventType === "NEW_LICENSE"
            ? `<span style="color:#7dc98f;font-weight:700">ISSUED</span>`
            : `<span style="color:#a79391;font-weight:700">UPDATE</span>`;
      const when = e.occurredAt
        ? new Date(e.occurredAt).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
          })
        : "";
      const scoreChip = `&nbsp;<span style="display:inline-block;background:${hot ? "#e9a13b22" : "#3a222a55"};border:1px solid ${hot ? "#e9a13b55" : "#3a222a"};color:${hot ? "#e9a13b" : "#bdb0ad"};font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px;letter-spacing:0.06em">${score.value}</span>`;
      const info = e.licenseKey ? opts.extra?.get(`${e.state}|${e.licenseKey}`) : undefined;
      const meta = parseEventMeta(e.payload);
      const address = info?.address ?? meta.address ?? null;
      const zip = info?.zip ?? meta.zip ?? null;
      const phone = info?.phone ?? meta.phone ?? null;
      const contactName = meta.contactName ?? null;
      const neighborhood = meta.neighborhood ?? null;
      const sourceUrl = info?.sourceUrl ?? meta.sourceUrl ?? null;

      const dossier = buildBeverageDossier({
        state: e.state,
        eventType: e.eventType,
        tradeName: e.tradeName,
        ownerName: e.ownerName,
        contactName,
        address,
        city: e.city,
        zip,
        county: e.county,
        neighborhood,
        typeName: info?.typeName ?? e.typeName,
        licenseType: meta.licenseType,
        sourceUrl,
        occurredAt: e.occurredAt,
      });

      const venueTitle = e.tradeName ?? e.ownerName ?? "New Venue";
      const ownerDiff = e.ownerName && e.ownerName !== venueTitle ? `LLC: ${e.ownerName}` : null;
      const contactLine = [
        contactName ? `Contact: ${contactName}` : null,
        ownerDiff,
        phone ? `Tel: ${phone}` : null,
      ]
        .filter(Boolean)
        .map((x) => esc(x))
        .join(" · ");

      const fullAddr = formatCleanAddress(address, neighborhood, e.city, e.state, zip);
      const mapHref = fullAddr
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddr)}`
        : null;

      const whaleBadges: string[] = [];
      if (info?.existingUnits && info.existingUnits >= 2) {
        whaleBadges.push(
          `<span style="display:inline-block;margin-right:6px;margin-top:5px;background:#7dc98f22;border:1px solid #7dc98f66;color:#7dc98f;font-family:monospace;font-size:10px;font-weight:700;padding:2px 8px;border-radius:4px">🐋 WHALE MULTI-UNIT GROUP · OWNS ${info.existingUnits} ACTIVE VENUES</span>`
        );
      }
      if (info?.monthlyRevenue && info.monthlyRevenue > 0) {
        whaleBadges.push(
          `<span style="display:inline-block;margin-top:5px;background:#e9a13b24;border:1px solid #e9a13b66;color:#e9a13b;font-family:monospace;font-size:10px;font-weight:700;padding:2px 8px;border-radius:4px">★ EXISTING TX OPERATOR · $${Math.round(info.monthlyRevenue).toLocaleString()}/MO ALCOHOL VOLUME</span>`
        );
      }
      const revBadge = whaleBadges.length ? `<div>${whaleBadges.join("")}</div>` : "";

      const unlockHref = filingUnlockUrl(e.id, sub.email);
      return `<tr>
        <td style="padding:14px 8px;border-bottom:1px solid #2a2318;color:#988689;font-size:11px;white-space:nowrap;vertical-align:top;font-family:monospace">${esc(when)}<br/>${badge}${scoreChip}</td>
        <td style="padding:14px 8px;border-bottom:1px solid #2a2318;vertical-align:top">
          <div>
            <a href="${unlockHref}" style="color:#f6eee1;font-size:15px;font-family:Georgia,serif;font-weight:600;text-decoration:none">${esc(venueTitle)}</a>
            &nbsp;<span style="display:inline-block;border:1px solid #3a222a;background:#1b1115;color:#c9b8b4;font-size:10px;font-family:monospace;padding:1px 5px;border-radius:4px">${esc(e.state)}</span>
          </div>
          ${fullAddr && mapHref ? `<div style="margin-top:4px;font-size:12px;font-family:Arial,sans-serif"><a href="${mapHref}" style="color:#d6c7ba;text-decoration:none">📍 ${esc(fullAddr)}</a></div>` : ""}
          ${contactLine ? `<div style="margin-top:3px;color:#e9a13b;font-size:11px;font-family:Arial,sans-serif">${contactLine}</div>` : ""}
          <div style="margin-top:4px;color:#bdb0ad;font-size:11px;font-family:Arial,sans-serif"><strong>${esc(dossier.archetype)}</strong> · ${esc(info?.typeName ?? e.typeName ?? "Alcohol License")}</div>
          ${revBadge}
          <div style="margin-top:7px;font-family:monospace;font-size:10px">
            <a href="${unlockHref}" style="color:#e9a13b;text-decoration:none;font-weight:700">OPEN DOSSIER &amp; SCRIPT →</a>
            &nbsp;·&nbsp;
            <a href="${dossier.links.streetView}" style="color:#bdb0ad;text-decoration:none">Street View</a>
            &nbsp;·&nbsp;
            <a href="${dossier.links.linkedinOwner}" style="color:#bdb0ad;text-decoration:none">Find Owner</a>
            &nbsp;·&nbsp;
            <a href="${dossier.links.entityLookup}" style="color:#bdb0ad;text-decoration:none">LLC Lookup</a>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const topBlock = top
    ? (() => {
        const info = top.e.licenseKey
          ? opts.extra?.get(`${top.e.state}|${top.e.licenseKey}`)
          : undefined;
        const meta = parseEventMeta(top.e.payload);
        const topDossier = buildBeverageDossier({
          state: top.e.state,
          eventType: top.e.eventType,
          tradeName: top.e.tradeName,
          ownerName: top.e.ownerName,
          contactName: meta.contactName,
          address: info?.address ?? meta.address,
          city: top.e.city,
          zip: info?.zip ?? meta.zip,
          county: top.e.county,
          typeName: info?.typeName ?? top.e.typeName,
          occurredAt: top.e.occurredAt,
        });
        const topAddr = formatCleanAddress(
          info?.address ?? meta.address,
          null,
          top.e.city,
          top.e.state,
          info?.zip ?? meta.zip
        );
        return `<div style="margin:0 0 24px;padding:18px;border:1px solid #e9a13b66;background:#2a141b;border-radius:12px">
        <div style="font-family:monospace;font-size:10px;letter-spacing:0.2em;color:#e9a13b">★ CALL THIS ONE FIRST — SCORE ${top.score.value}/100 · ${esc(topDossier.estAnnualSpend.toUpperCase())}</div>
        <div style="margin-top:8px;font-family:Georgia,serif;font-size:19px;color:#f6eee1"><a href="${filingUnlockUrl(top.e.id, sub.email)}" style="color:#f6eee1;text-decoration:none">${esc(top.e.tradeName ?? top.e.ownerName ?? "New Venue")}</a></div>
        ${topAddr ? `<div style="margin-top:4px;font-family:Arial,sans-serif;font-size:12px;color:#d6c7ba">📍 ${esc(topAddr)}${top.e.ownerName ? ` · Entity: ${esc(top.e.ownerName)}` : ""}</div>` : ""}
        <div style="margin-top:6px;font-family:Arial,sans-serif;font-size:12px;color:#bdb0ad">${esc(topDossier.pitchAngle)}</div>
        <div style="margin-top:10px;font-family:monospace;font-size:11px">
          <a href="${filingUnlockUrl(top.e.id, sub.email)}" style="background:#e9a13b;color:#140b0e;padding:6px 12px;border-radius:6px;text-decoration:none;font-weight:700;display:inline-block">OPEN DOSSIER + PITCH SCRIPT →</a>
          <a href="${exportUrl(sub.email)}" style="color:#e9a13b;margin-left:12px;text-decoration:none">Download CRM CSV ↓</a>
        </div>
      </div>`;
      })()
    : "";

  const stateCount = sub.states.split(",").map((x) => x.trim()).filter(Boolean).length;
  const preferSolo = stateCount <= 1 && sub.plan !== "pro";
  const directUpgradeHref = checkoutUpgradeUrl(sub.email, preferSolo ? "solo" : "pro");
  const packUpgradeHref = checkoutUpgradeUrl(sub.email, "pack");
  const upgradePriceLabel = preferSolo ? "$129/mo" : "$249/mo";

  const upgradeBanner = isTrial
    ? `<div style="margin:0 0 20px;padding:14px 16px;border:1px solid #e9a13b55;border-radius:10px;background:#1d120f;font-family:Arial,sans-serif;font-size:12px;line-height:1.7;color:#c9bfae">
        <strong style="color:#e9a13b">7-Day Free Trial Preview</strong> — showing your top <strong style="color:#fff">${ranked.length}</strong> unlocked filings${remainingCount > 0 ? ` (<strong style="color:#e9a13b">+${remainingCount} more</strong> new filings locked below)` : ""}.
        <a href="${packUpgradeHref}" style="color:#e9a13b;font-weight:700;margin-left:6px">Grab 30-Day CSV ($49 One-Time) →</a>
        &nbsp;·&nbsp;
        <a href="${directUpgradeHref}" style="color:#c9bfae;text-decoration:underline">Or Daily Seat (${upgradePriceLabel})</a>
      </div>`
    : "";

  const firstState = (sub.states.split(",")[0] ?? "TX").trim().toUpperCase();
  const mapRouteHref = `${siteUrl()}/map?state=${encodeURIComponent(firstState)}&email=${encodeURIComponent(sub.email)}&token=${encodeURIComponent(scopedToken(sub.email, "unlock"))}`;
  const lockedRowsHtml =
    isTrial && lockedTeasers.length > 0
      ? lockedTeasers
          .map(
            ({ e, score }) =>
              `<div style="padding:8px 0;border-bottom:1px solid #2a1a1f;text-align:left;font-family:monospace;font-size:11px;color:#c9bfae">
                <span style="color:#77686a">████████████</span> · New <strong style="color:#f6eee1">${esc(e.typeName ?? "Liquor Application")}</strong> in <strong style="color:#e9a13b">${esc(e.city ?? e.state)}, ${esc(e.state)}</strong> &nbsp;<span style="background:#e9a13b22;color:#e9a13b;padding:1px 6px;border-radius:999px;font-size:10px">Score ${score.value} · LOCKED</span>
              </div>`
          )
          .join("")
      : "";
  const moreBanner =
    remainingCount > 0
      ? isTrial
        ? `<div style="margin:22px 0 0;padding:18px;border:1px solid #e9a13b66;background:#221117;border-radius:12px;text-align:center;font-family:monospace;font-size:11px;color:#c9bfae">
            <div style="color:#e9a13b;font-weight:700;letter-spacing:0.12em">🔒 +${remainingCount.toLocaleString()} MORE NEWLY FILED VENUES DETECTED TODAY</div>
            ${lockedRowsHtml ? `<div style="margin:12px 0">${lockedRowsHtml}</div>` : ""}
            <p style="margin:10px 0 14px;font-family:Arial,sans-serif;font-size:12px;color:#d6c7ba;line-height:1.6">Lock your territory seat (max 5/state) to unlock all <strong style="color:#fff">${totalCount.toLocaleString()}</strong> morning filings + instant <strong style="color:#fff">30-day 19-column CRM CSV download</strong>.</p>
            <div>
              <a href="${packUpgradeHref}" style="background:#e9a13b;color:#140b0e;padding:10px 18px;border-radius:7px;text-decoration:none;font-weight:700;display:inline-block">⚡ DOWNLOAD FULL 30-DAY CSV ($49 ONE-TIME · NO SUBSCRIPTION) →</a>
            </div>
            <div style="margin-top:10px">
              <a href="${directUpgradeHref}" style="color:#e9a13b;text-decoration:underline;font-weight:700">Or unlock ongoing daily 7 AM filings + unlimited CSVs (${upgradePriceLabel}) →</a>
            </div>
          </div>`
        : `<div style="margin:22px 0 0;padding:16px;border:1px solid #3a222a;background:#180f12;border-radius:10px;text-align:center;font-family:monospace;font-size:11px;color:#c9bfae">
            Showing top <strong style="color:#f6eee1">${ranked.length}</strong> priority accounts of <strong style="color:#e9a13b">${totalCount.toLocaleString()}</strong> new filings in your territories.
            <div style="margin-top:10px">
              <a href="${mapRouteHref}" style="background:#e9a13b;color:#140b0e;padding:7px 14px;border-radius:6px;text-decoration:none;font-weight:700;display:inline-block">OPEN ALL ${totalCount.toLocaleString()} ON TERRITORY MAP →</a>
              &nbsp;&nbsp;
              <a href="${exportUrl(sub.email)}" style="color:#e9a13b;text-decoration:none;font-weight:700">DOWNLOAD FULL CSV ↓</a>
            </div>
          </div>`
      : "";

  return `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
  <div style="max-width:640px;margin:0 auto;padding:32px 20px">
    ${emailBrandHeader("Morning Intelligence Dossier")}
    <h1 style="font-size:26px;margin:4px 0 6px;font-weight:600">${remainingCount > 0 ? `Top ${ranked.length} of ${totalCount.toLocaleString()} new filings` : `${totalCount} new filing${totalCount === 1 ? "" : "s"}`} in your territories</h1>
    <p style="color:#8d8375;font-size:13px;margin:0 0 14px">${hotCount > 0 ? `<strong style="color:#e9a13b">${hotCount} priority leads</strong> — scored and ranked so you call highest-value accounts first.` : "Applications filed = buyers deciding in the next 60–90 days. Call first."}</p>
    <div style="margin:0 0 20px;font-family:monospace;font-size:11px">
      <a href="${mapRouteHref}" style="background:#2a141b;border:1px solid #e9a13b66;color:#e9a13b;padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:700;display:inline-block">📍 OPEN TERRITORY MAP + GOOGLE MAPS ROUTE PLANNER →</a>
    </div>
    ${upgradeBanner}
    ${topBlock}
    <table style="width:100%;border-collapse:collapse">
      <tr style="text-align:left;color:#8d8375;font-size:10px;letter-spacing:0.15em;text-transform:uppercase;font-family:monospace">
        <th style="padding:0 8px 8px">Signal</th><th style="padding:0 8px 8px">Venue Dossier &amp; Beverage Fit</th>
      </tr>
      ${rows}
    </table>
    ${moreBanner}
    <p style="color:#8d8375;font-size:11px;margin-top:24px;line-height:1.7;font-family:monospace">
      You are receiving this service email because ${esc(sub.email)} is subscribed to: ${esc(formatStateNames(sub.states))}.<br />
      <a href="${prefsUrl(sub.email)}" style="color:#e9a13b">Change ZIP codes &amp; lead types</a> ·
      <a href="${exportUrl(sub.email)}" style="color:#e9a13b">Download CSV</a> ·
      <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a><br />
      Annual option: pay 10 months, get 12. Referral: one paying intro = next month free.<br />
      <a href="mailto:${esc(PUBLIC_CONFIG.contactEmail)}" style="color:#e9a13b">Contact support</a><br />
      ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""} ·
      <a href="${PUBLIC_CONFIG.billingPortalUrl}" style="color:#5f5648">Manage subscription</a>
    </p>
  </div></body></html>`;
}

// Sent immediately when a user starts their 7-day free trial (no card required).
// Includes TOP 5 REAL LIVE FRESHLY FILED VENUES in their territory for instant wow-factor!
export async function sendTrialStarted(input: {
  email: string;
  states: string;
  plan: string;
}): Promise<{ status: SendStatus; detail: string }> {
  const prettyStates = formatStateNames(input.states);
  const stateCodes = input.states
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const primaryState = stateCodes[0] ?? "TX";
  const subject = `Your 7-day ${BRAND.name} trial is live — Top 5 fresh filings in ${prettyStates}`;
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — trial welcome logged, not sent";
  const ready = isMailTransportConfigured();

  if (ready && missingAddress(input.email)) {
    status = "error";
    detail = "NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS is required before emailing customers (CAN-SPAM).";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(input.email);
    const proUpgradeLink = checkoutUpgradeUrl(input.email, "pro");
    const soloUpgradeLink = checkoutUpgradeUrl(input.email, "solo");
    const mapHref = `${siteUrl()}/map?state=${encodeURIComponent(primaryState)}&email=${encodeURIComponent(input.email)}&token=${encodeURIComponent(scopedToken(input.email, "unlock"))}`;

    // Pull Top 5 real fresh filings in their chosen state(s) for instant Day-0 value!
    let previewRowsHtml = "";
    try {
      const cutoff = new Date(Date.now() - 30 * 86_400_000);
      const raw = await db
        .select()
        .from(events)
        .where(
          and(
            inArray(events.state, stateCodes.length ? stateCodes : ["TX"]),
            gt(events.occurredAt, cutoff),
            sql`${events.occurredAt} <= now() + interval '1 day'`,
            notLike(events.licenseKey, "TTB-%")
          )
        )
        .orderBy(desc(events.occurredAt))
        .limit(80);

      const best = new Map<string, { e: (typeof raw)[number]; score: number }>();
      for (const e of raw) {
        if (isJunkEntity(e.tradeName, e.ownerName, e.typeName)) continue;
        const sc = scoreFiling({
          eventType: e.eventType,
          typeName: e.typeName,
          city: e.city,
          county: e.county,
          occurredAt: e.occurredAt,
          summary: e.summary,
        }).value;
        const dk = `${e.state}|${dedupeKey(e.tradeName ?? e.ownerName ?? e.summary, e.city)}`;
        const prev = best.get(dk);
        if (!prev || sc > prev.score) best.set(dk, { e, score: sc });
      }
      const top5 = [...best.values()].sort((a, b) => b.score - a.score).slice(0, 5);
      const keys = top5.map((x) => x.e.licenseKey).filter((k): k is string => Boolean(k));
      const licMap = new Map<string, { address: string | null; zip: string | null }>();
      if (keys.length) {
        const lics = await db
          .select({
            state: licenses.state,
            key: licenses.licenseKey,
            address: licenses.address,
            zip: licenses.zip,
          })
          .from(licenses)
          .where(
            and(
              inArray(licenses.state, stateCodes.length ? stateCodes : ["TX"]),
              inArray(licenses.licenseKey, keys)
            )
          );
        for (const l of lics) licMap.set(`${l.state}|${l.key}`, l);
      }

      if (top5.length > 0) {
        previewRowsHtml = `<div style="margin:22px 0;border:1px solid #3a222a;border-radius:12px;background:#160d10;padding:16px">
          <div style="font-family:monospace;font-size:10px;letter-spacing:0.18em;color:#e9a13b;font-weight:700;margin-bottom:10px">★ INSTANT STARTER DOSSIER — TOP ${top5.length} FRESH ACCOUNTS IN ${esc(prettyStates.toUpperCase())}</div>
          ${top5
            .map(({ e, score }) => {
              const meta = parseEventMeta(e.payload);
              const lic = e.licenseKey ? licMap.get(`${e.state}|${e.licenseKey}`) : undefined;
              const addr = formatCleanAddress(
                lic?.address ?? meta.address,
                null,
                e.city,
                e.state,
                lic?.zip ?? meta.zip
              );
              const href = filingUnlockUrl(e.id, input.email);
              return `<div style="padding:10px 0;border-top:1px solid #2a1a1f">
                <a href="${href}" style="color:#f6eee1;font-family:Georgia,serif;font-size:15px;font-weight:600;text-decoration:none">${esc(e.tradeName ?? e.ownerName ?? "New Venue")}</a>
                &nbsp;<span style="background:#e9a13b22;border:1px solid #e9a13b55;color:#e9a13b;font-family:monospace;font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px">${score}</span>
                ${addr ? `<div style="margin-top:3px;color:#d6c7ba;font-size:12px">📍 ${esc(addr)}</div>` : ""}
                <div style="margin-top:4px;font-family:monospace;font-size:10px"><a href="${href}" style="color:#e9a13b;text-decoration:none;font-weight:700">OPEN FULL DOSSIER &amp; CALL SCRIPT →</a></div>
              </div>`;
            })
            .join("")}
        </div>`;
      }
    } catch {
      previewRowsHtml = "";
    }

    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: input.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Arial,sans-serif">
        <div style="max-width:620px;margin:auto;padding:32px 20px">
          ${emailBrandHeader("7-Day Free Trial · Instant Access")}
          <h1 style="font-family:Georgia,serif;font-size:28px;margin:8px 0">Your territory is unlocked.</h1>
          <p style="color:#c9bfae;font-size:14px;line-height:1.7">Your 7-day free trial (no card required) is live for <strong style="color:#fff">${esc(prettyStates)}</strong>. Every morning we sweep the official state registries and send you newly filed bars, restaurants, and package stores 60–90 days before doors open.</p>
          <div style="margin:18px 0">
            <a style="background:#e9a13b;color:#140b0e;padding:11px 20px;border-radius:8px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block" href="${mapHref}">📍 OPEN UNLOCKED TERRITORY MAP →</a>
            &nbsp;&nbsp;
            <a style="color:#e9a13b;font-family:monospace;font-size:11px;font-weight:700;text-decoration:none" href="${exportUrl(input.email)}">Download 30-Day CSV ↓</a>
          </div>
          ${previewRowsHtml}
          <div style="margin:22px 0;padding:16px;border:1px solid #e9a13b55;border-radius:12px;background:#261218">
            <div style="font-family:monospace;font-size:10px;letter-spacing:0.18em;color:#e9a13b;font-weight:700">NO SUBSCRIPTION NEEDED? INSTANT 30-DAY CSV ($49 ONE-TIME)</div>
            <p style="margin:8px 0 12px;font-size:13px;color:#d6c7ba;line-height:1.6">Download every newly-filed bar, restaurant &amp; liquor store from the last 30 days in <strong style="color:#fff">${esc(prettyStates)}</strong> (19-column CRM CSV) for a single <strong style="color:#e9a13b">$49 one-time payment</strong> — or lock your ongoing daily seat below.</p>
            <a style="background:#e9a13b;color:#140b0e;padding:10px 18px;border-radius:8px;font-family:monospace;font-size:11px;font-weight:700;text-decoration:none;display:inline-block" href="${checkoutUpgradeUrl(input.email, "pack")}">⚡ BUY 30-DAY CSV PACK ($49 ONE-TIME) →</a>
            &nbsp;&nbsp;
            <a style="color:#e9a13b;font-family:monospace;font-size:11px;text-decoration:underline" href="${soloUpgradeLink}">Solo Seat ($129/mo)</a>
            &nbsp;·&nbsp;
            <a style="color:#c9bfae;font-family:monospace;font-size:11px;text-decoration:underline" href="${proUpgradeLink}">3-State Pro ($249/mo)</a>
          </div>
          <p style="margin-top:20px;color:#777;font-size:11px;line-height:1.7;font-family:monospace">
            <a style="color:#e9a13b" href="${prefsUrl(input.email)}">Filter ZIP codes &amp; Slack webhooks</a> ·
            <a style="color:#e9a13b" href="${exportUrl(input.email)}">Download 30-day CSV</a> ·
            <a style="color:#e9a13b" href="${unsubscribe.page}">Stop alert emails</a><br />
            ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""}
          </p>
        </div></body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }

  await db
    .insert(emailLog)
    .values({ toEmail: input.email, subject, status, detail, eventCount: 0 })
    .catch(() => undefined);
  return { status, detail };
}

// Trial over — one email with direct 1-click upgrade checkout link.
export async function sendTrialEnded(sub: {
  email: string;
  states: string;
  plan?: string;
}): Promise<{ status: SendStatus; detail: string }> {
  const prettyStates = formatStateNames(sub.states);
  const subject = "Your 7-day trial just ended";
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — trial-ended email logged, not sent";
  const ready = isMailTransportConfigured();
  if (ready && missingAddress(sub.email)) {
    status = "error";
    detail = "postal address missing (CAN-SPAM)";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(sub.email);
    const proUpgradeHref = checkoutUpgradeUrl(sub.email, "pro");
    const soloUpgradeHref = checkoutUpgradeUrl(sub.email, "solo");
    const stCount = sub.states.split(",").map((x) => x.trim()).filter(Boolean).length;
    const preferSolo = stCount <= 1 && sub.plan !== "pro";
    const primaryHref = preferSolo ? soloUpgradeHref : proUpgradeHref;
    const primaryBtn = preferSolo
      ? `KEEP MY ${esc(prettyStates.toUpperCase())} FEED ($129/MO · ~$4/DAY) →`
      : "LOCK IN PRO ($249/MO · 3 STATES) →";
    const secondaryHtml = preferSolo
      ? `<a href="${proUpgradeHref}" style="color:#c9bfae;font-family:monospace;font-size:11px;text-decoration:underline">Or cover 3 states with Pro ($249/mo)</a>`
      : `<a href="${soloUpgradeHref}" style="color:#c9bfae;font-family:monospace;font-size:11px;text-decoration:underline">Or Solo 1-State ($129/mo)</a>`;
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: sub.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
        <div style="max-width:620px;margin:auto;padding:36px 20px">
          ${emailBrandHeader("Trial Ended · Seat Hold")}
          <h1 style="font-size:26px;margin:12px 0 6px">Your 7-day trial week just ended.</h1>
          <p style="color:#c9bfae;font-size:14px;line-height:1.7">For seven days you saw every new liquor-license filing in <strong style="color:#f2ead9">${esc(prettyStates)}</strong> the morning it posted — complete with street address, legal LLC, beverage spend estimate, and Google Maps route.</p>
          <p style="color:#c9bfae;font-size:14px;line-height:1.7">New bars &amp; liquor stores keep filing every morning. We strictly cap each state at <strong style="color:#e9a13b">5 active seats</strong> — one landed account typically brings $18K–$60K+ in first-year beverage orders, paying for your seat 100x over.</p>
          <div style="margin:24px 0;padding:18px;border:1px solid #e9a13b55;border-radius:12px;background:#261218">
            <div style="font-family:monospace;font-size:10px;letter-spacing:0.18em;color:#e9a13b;font-weight:700">${preferSolo ? `HOLD YOUR ${esc(prettyStates.toUpperCase())} SEAT · MAX 5 PER STATE` : "BEST VALUE · SAVE 36% ON 3 STATES"}</div>
            <p style="margin:8px 0 14px;color:#f2ead9;font-size:14px;line-height:1.6">${preferSolo ? `<strong>Territory Solo ($129/mo)</strong> — Every new ${esc(prettyStates)} filing at 7 AM, interactive route map, and unlimited 19-column CRM CSV exports.` : `<strong>Pro Multi-State ($249/mo)</strong> — Any 3 states, up to 3 rep seats, Slack/CRM webhooks, and unlimited 19-column CSV exports.`}</p>
            <a href="${primaryHref}" style="background:#e9a13b;color:#140b0e;padding:12px 22px;border-radius:8px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block">${primaryBtn}</a>
            &nbsp;&nbsp;
            ${secondaryHtml}
            <div style="margin-top:12px;padding-top:10px;border-top:1px solid #3a222a">
              <a href="${checkoutUpgradeUrl(sub.email, "pack")}" style="color:#e9a13b;font-family:monospace;font-size:11px;font-weight:700;text-decoration:underline">⚡ No subscription needed? Download the full 30-day ${esc(prettyStates)} CSV once for $49 (One-Time) →</a>
            </div>
          </div>
          <p style="color:#8d8375;font-size:11px;line-height:1.7;font-family:monospace">
            <a href="${siteUrl()}/#pricing" style="color:#e9a13b">Compare plans</a> ·
            <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a><br/>
            ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""}
          </p>
        </div>
      </body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }
  await db
    .insert(emailLog)
    .values({ toEmail: sub.email, subject, status, detail, eventCount: 0 })
    .catch(() => undefined);
  return { status, detail };
}

export async function sendBriefing(input: {
  email: string;
  states: string;
  weekFilings: number;
  hotCounties: string[];
  topTypes: string[];
  hotLeads: string[];
}): Promise<{ status: SendStatus; detail: string }> {
  const prettyStates = formatStateNames(input.states);
  const subject = `Your territory briefing — ${input.weekFilings} filings this week`;
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — briefing logged, not sent";
  const ready = isMailTransportConfigured();

  if (ready && missingAddress(input.email)) {
    status = "error";
    detail =
      "NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS is required before emailing customers (CAN-SPAM).";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(input.email);
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: input.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
        <div style="max-width:620px;margin:auto;padding:36px 20px">
          <div style="font-size:11px;letter-spacing:0.25em;color:#e9a13b;text-transform:uppercase;font-family:monospace">${esc(BRAND.name)} · Weekly territory briefing</div>
          <h1 style="font-size:26px;margin:12px 0 4px">Your week in ${esc(prettyStates)}</h1>
          <p style="color:#8d8375;font-size:13px;margin:0 0 24px">Every Monday we recap what moved, so nothing slips past you.</p>
          <table style="width:100%;border-collapse:collapse;font-family:monospace">
            <tr><td style="padding:10px 8px;color:#8d8375;border-bottom:1px solid #2a2318">New filings detected</td><td style="padding:10px 8px;text-align:right;color:#f2ead9;font-size:16px;border-bottom:1px solid #2a2318"><strong>${input.weekFilings}</strong></td></tr>
            <tr><td style="padding:10px 8px;color:#8d8375;border-bottom:1px solid #2a2318">Hottest counties</td><td style="padding:10px 8px;text-align:right;color:#f2ead9;border-bottom:1px solid #2a2318">${esc(input.hotCounties.join(", ") || "—")}</td></tr>
            <tr><td style="padding:10px 8px;color:#8d8375;border-bottom:1px solid #2a2318">Dominant concepts</td><td style="padding:10px 8px;text-align:right;color:#f2ead9;border-bottom:1px solid #2a2318">${esc(input.topTypes.join(", ") || "—")}</td></tr>
          </table>
          ${input.hotLeads.length ? `<h2 style="font-size:17px;margin:26px 0 8px;color:#e9a13b">Priority calls this week</h2>
          <p style="color:#f2ead9;font-size:13px;line-height:1.8;font-family:monospace">${input.hotLeads.map((l) => `◆ ${esc(l)}`).join("<br/>")}</p>` : ""}
          <p style="color:#8d8375;font-size:11px;margin-top:24px;line-height:1.7;font-family:monospace">
            <a href="${prefsUrl(input.email)}" style="color:#e9a13b">Preferences</a> ·
            <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a> ·
            <a href="mailto:${esc(PUBLIC_CONFIG.contactEmail)}" style="color:#e9a13b">Contact support</a><br/>
            ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""} ·
            <a href="${PUBLIC_CONFIG.billingPortalUrl}" style="color:#5f5648">Manage subscription</a>
          </p>
        </div></body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }

  await db.insert(emailLog).values({
    toEmail: input.email,
    subject,
    status,
    detail,
    eventCount: input.weekFilings,
  });
  return { status, detail };
}

export async function sendMonthlyRecap(input: {
  email: string;
  states: string;
  monthFilings: number;
  hotFilings: number;
  topCities: string[];
  topTypes: string[];
  sampleLeads: string[];
}): Promise<{ status: SendStatus; detail: string }> {
  const subject = `Monthly value recap — ${input.monthFilings} filings watched for you`;
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — monthly recap logged, not sent";
  const ready = isMailTransportConfigured();

  if (ready && missingAddress(input.email)) {
    status = "error";
    detail =
      "NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS is required before emailing customers (CAN-SPAM).";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(input.email);
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: input.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
        <div style="max-width:640px;margin:auto;padding:36px 20px">
          <div style="font-size:11px;letter-spacing:0.25em;color:#e9a13b;text-transform:uppercase;font-family:monospace">${esc(BRAND.name)} · Monthly value recap</div>
          <h1 style="font-size:28px;margin:12px 0 4px">What we watched for you this month</h1>
          <p style="color:#8d8375;font-size:13px;margin:0 0 24px">Use this to benchmark territory activity and ROI.</p>
          <table style="width:100%;border-collapse:collapse;font-family:monospace">
            <tr><td style="padding:12px 8px;border-bottom:1px solid #2a2318;color:#8d8375">Filings monitored</td><td style="padding:12px 8px;border-bottom:1px solid #2a2318;text-align:right;color:#f2ead9;font-size:20px"><strong>${input.monthFilings}</strong></td></tr>
            <tr><td style="padding:12px 8px;border-bottom:1px solid #2a2318;color:#8d8375">Hot leads flagged</td><td style="padding:12px 8px;border-bottom:1px solid #2a2318;text-align:right;color:#e9a13b;font-size:20px"><strong>${input.hotFilings}</strong></td></tr>
            <tr><td style="padding:12px 8px;border-bottom:1px solid #2a2318;color:#8d8375">Hottest cities</td><td style="padding:12px 8px;border-bottom:1px solid #2a2318;text-align:right;color:#f2ead9">${esc(input.topCities.join(", ") || "—")}</td></tr>
            <tr><td style="padding:12px 8px;border-bottom:1px solid #2a2318;color:#8d8375">Most common concepts</td><td style="padding:12px 8px;border-bottom:1px solid #2a2318;text-align:right;color:#f2ead9">${esc(input.topTypes.join(", ") || "—")}</td></tr>
          </table>
          ${input.sampleLeads.length ? `<h2 style="margin:26px 0 8px;font-size:18px;color:#e9a13b">A few priority leads you saw</h2><p style="font-family:monospace;color:#f2ead9;font-size:12px;line-height:1.8">${input.sampleLeads.map((l) => `◆ ${esc(l)}`).join("<br/>")}</p>` : ""}
          <div style="margin-top:26px;padding:18px;border:1px solid #2a2318;background:#14100a;border-radius:12px">
            <p style="margin:0;color:#f2ead9;font-weight:700">Save with annual billing or referrals</p>
            <p style="margin:8px 0 0;color:#8d8375;font-size:13px;line-height:1.7">Annual prepay: pay 10 months, get 12. Reply “annual” and we will switch your account.</p>
            <p style="margin:8px 0 0;color:#8d8375;font-size:13px;line-height:1.7">Refer one paying rep and get your next month free: <a href="${siteUrl()}/refer" style="color:#e9a13b">${esc(siteUrl())}/refer</a></p>
          </div>
          <p style="color:#8d8375;font-size:11px;margin-top:22px;line-height:1.7;font-family:monospace">
            <a href="${prefsUrl(input.email)}" style="color:#e9a13b">Preferences</a> ·
            <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a> ·
            <a href="mailto:${esc(PUBLIC_CONFIG.contactEmail)}" style="color:#e9a13b">Contact support</a><br />
            ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""} ·
            <a href="${PUBLIC_CONFIG.billingPortalUrl}" style="color:#5f5648">Manage subscription</a>
          </p>
        </div></body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }

  await db.insert(emailLog).values({
    toEmail: input.email,
    subject,
    status,
    detail,
    eventCount: input.monthFilings,
  });
  return { status, detail };
}

export async function sendWelcome(input: {
  email: string;
  states: string;
  plan: string;
}): Promise<{ status: SendStatus; detail: string }> {
  const prettyStates = formatStateNames(input.states);
  const subject = `Your ${BRAND.name} alerts are active`;
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — welcome email logged, not sent";
  const ready = isMailTransportConfigured();

  if (ready && missingAddress(input.email)) {
    status = "error";
    detail =
      "NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS is required before emailing customers (CAN-SPAM).";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(input.email);
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: input.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Arial,sans-serif">
        <div style="max-width:620px;margin:auto;padding:36px 20px">
          <p style="color:#e9a13b;font-size:11px;letter-spacing:3px;text-transform:uppercase">${esc(BRAND.name)} · Alerts active</p>
          <h1 style="font-family:Georgia,serif;font-size:30px">You are on the watch.</h1>
          <p style="color:#aaa;line-height:1.7">Your ${esc(input.plan)} plan is active for <strong style="color:#fff">${esc(prettyStates)}</strong>. When new matching filings appear, the next digest will arrive after the scheduled registry sweep.</p>
          <p style="color:#aaa;line-height:1.7">Want only certain ZIP codes, cities, venue types, or Slack/Discord alerts? Set that up here:</p>
          <p style="line-height:1.7"><a style="color:#e9a13b" href="${prefsUrl(input.email)}">Change ZIP codes, webhooks &amp; lead types →</a></p>
          <p style="margin-top:20px;padding:12px 14px;border:1px solid #3a2c1f;border-radius:8px;color:#c9bfae;font-size:12px;line-height:1.7"><strong style="color:#e9a13b">Gmail tip:</strong> if this email lands in Updates, drag it to Primary and choose &quot;Always do this&quot; so your morning digest is first thing you see.</p>
          <p style="color:#aaa;line-height:1.7">Questions? Reply to this email or contact <a style="color:#e9a13b" href="mailto:${esc(PUBLIC_CONFIG.contactEmail)}">${esc(PUBLIC_CONFIG.contactEmail)}</a>.</p>
          <p style="margin-top:28px;color:#777;font-size:11px;line-height:1.7">
            <a style="color:#e9a13b" href="${exportUrl(input.email)}">Download 30-day CSV</a> ·
            <a style="color:#e9a13b" href="${unsubscribe.page}">Stop alert emails</a><br />
            ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""} ·
            <a style="color:#5f5648" href="${PUBLIC_CONFIG.billingPortalUrl}">Manage subscription</a>
          </p>
        </div></body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }

  await db.insert(emailLog).values({
    toEmail: input.email,
    subject,
    status,
    detail,
    eventCount: 0,
  });
  return { status, detail };
}

export async function sendPackDelivered(input: {
  email: string;
  states: string;
}): Promise<{ status: SendStatus; detail: string }> {
  const prettyStates = formatStateNames(input.states);
  const primarySt = (input.states.split(",")[0] ?? "TX").trim().toUpperCase();
  const mapHref = `${siteUrl()}/map?state=${encodeURIComponent(primarySt)}&email=${encodeURIComponent(input.email)}&token=${encodeURIComponent(scopedToken(input.email, "unlock"))}`;
  const csvHref = exportUrl(input.email);
  const subject = `Your 30-Day ${prettyStates} New Bar Filings CSV is ready to download`;
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured";
  const ready = isMailTransportConfigured();

  if (ready) {
    const unsubscribe = unsubscribeUrls(input.email);
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: input.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Arial,sans-serif">
        <div style="max-width:620px;margin:auto;padding:36px 20px">
          ${emailBrandHeader("30-Day CRM CSV Pack · Instant Download")}
          <h1 style="font-family:Georgia,serif;font-size:28px;margin:10px 0">Your ${esc(prettyStates)} CSV is unlocked.</h1>
          <p style="color:#c9bfae;font-size:14px;line-height:1.7">Thank you for your order! Click below to download your full 19-column HubSpot / Salesforce / Excel CSV of newly-filed bars, restaurants &amp; liquor stores in <strong style="color:#fff">${esc(prettyStates)}</strong> (60–90 days pre-opening):</p>
          <div style="margin:22px 0">
            <a style="background:#e9a13b;color:#140b0e;padding:13px 24px;border-radius:9px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block" href="${csvHref}">⬇ DOWNLOAD FULL 30-DAY 19-COLUMN CSV →</a>
          </div>
          <p style="color:#c9bfae;font-size:13px;line-height:1.7">
            • <a style="color:#e9a13b;font-weight:700" href="${mapHref}">Open Interactive Territory Map &amp; Google Maps Route Planner →</a><br/>
            • <a style="color:#e9a13b" href="${prefsUrl(input.email)}">Switch state or filter specific cities/ZIPs before exporting →</a>
          </p>
          <p style="margin-top:24px;color:#8d8375;font-size:11px;line-height:1.7;font-family:monospace">
            Questions? Just reply to this email · ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""}
          </p>
        </div></body></html>`,
    });
    status = res.status;
    detail = res.detail;
  }

  await db
    .insert(emailLog)
    .values({ toEmail: input.email, subject, status, detail, eventCount: 1 })
    .catch(() => undefined);
  return { status, detail };
}

export async function sendDigest(
  sub: Subscriber,
  evts: FilingEvent[],
  opts: DigestOpts = {}
): Promise<{ status: SendStatus; detail: string }> {
  const subject = digestSubject(evts, opts.total);
  let status: SendStatus = "dry_run";
  let detail = "No mail transport configured — email logged, not sent";

  const ready = isMailTransportConfigured();
  if (ready && missingAddress(sub.email)) {
    status = "error";
    detail =
      "NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS is required before emailing customers (CAN-SPAM).";
  } else if (ready) {
    const unsubscribe = unsubscribeUrls(sub.email);
    const res = await sendTransactionalMail({
      from: alertFrom(),
      to: sub.email,
      replyTo: PUBLIC_CONFIG.contactEmail,
      subject,
      html: digestHtml(sub, evts, opts),
      headers: {
        "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    status = res.status;
    detail = res.detail;
  }

  await db.insert(emailLog).values({
    toEmail: sub.email,
    subject,
    status,
    detail,
    eventCount: evts.length,
  });
  return { status, detail };
}
