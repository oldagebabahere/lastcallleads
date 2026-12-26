// Automated retention & owner ops tasks:
//   1) runTrialTips()    — day 1 / 3 / 5 onboarding tips to opted-in active trial users
//   2) runDbBackup()     — weekly CSV backup of subscribers & contact messages to OPS_EMAIL
//   3) buildSocialPost() — Mon/Wed/Fri social post auto-published via Zapier/Make/n8n webhooks
import { db } from "@/db";
import { contactMessages, emailLog, events, subscribers } from "@/db/schema";
import { and, desc, eq, gt, inArray, isNull, lt, notLike, or, sql } from "drizzle-orm";
import { BRAND } from "@/lib/brand";
import { PUBLIC_CONFIG } from "@/lib/public-config";
import { siteUrl } from "@/lib/site";
import { alertFrom, isOwnerAddress } from "@/lib/email";
import { isMailTransportConfigured, sendTransactionalMail } from "@/lib/mailer";
import { publishLinkedInOfficial, sendTelegramOwner } from "@/lib/notify";
import { formatStateNames, stateFullName } from "@/lib/states";
import { getGenuineNewFilingsByState } from "@/lib/real-stats";
import { checkoutUpgradeUrl, exportUrl, prefsUrl, scopedToken, unsubscribeUrls } from "@/lib/unsubscribe";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function footerHtml(): string {
  return `<p style="color:#8d8375;font-size:11px;line-height:1.7;font-family:monospace">
    ${esc(PUBLIC_CONFIG.legalName)}${PUBLIC_CONFIG.postalAddress ? ` · ${esc(PUBLIC_CONFIG.postalAddress)}` : ""}<br/>
    <a href="${siteUrl()}" style="color:#e9a13b">${esc(siteUrl().replace(/^https?:\/\//, ""))}</a>
  </p>`;
}

async function sendToOwner(opts: {
  subject: string;
  html: string;
  attachments?: { filename: string; content: string }[];
}): Promise<{ sent: boolean; detail: string }> {
  const ops = (process.env.OPS_EMAIL ?? process.env.SMTP_USER ?? "").trim().toLowerCase();
  if (!ops) return { sent: false, detail: "OPS_EMAIL not set" };
  if (!isMailTransportConfigured()) {
    await db.insert(emailLog).values({
      toEmail: ops,
      subject: opts.subject,
      status: "dry_run",
      detail: "No RESEND_API_KEY or SMTP_USER/SMTP_PASS set",
    });
    return { sent: false, detail: "dry_run" };
  }
  const res = await sendTransactionalMail({
    from: alertFrom(),
    to: ops,
    subject: opts.subject,
    html: opts.html,
    attachments: opts.attachments,
  });
  await db.insert(emailLog).values({
    toEmail: ops,
    subject: opts.subject,
    status: res.status,
    detail: res.detail.slice(0, 200),
  });
  return { sent: res.status === "sent", detail: res.detail };
}

/* ------------------------------------------------------------------ */
/* 1) TRIAL TIPS — day 1 / 3 / 5 of the 7-day trial                    */
/* ------------------------------------------------------------------ */
const TIPS: { minDay: number; subject: string; body: string }[] = [
  {
    minDay: 1,
    subject: "Tip 1 of 3 — plot your top 8 new bars on Google Maps in 1 click",
    body: `The highest-converting hospitality deals happen 60–90 days before opening night — before a venue picks its spirits distributor, POS, or liquor insurance. Open your live Territory Map, check the highest-scored FILED venues (70+), and launch a multi-stop Google Maps driving route right on your phone.`,
  },
  {
    minDay: 3,
    subject: "Tip 2 of 3 — get instant Slack pings + filter down to your exact ZIPs",
    body: `Don't sift through an entire state. Lock your feed down to your exact ZIP codes or connect your team's Slack/Discord webhook so your reps see every full-bar application the morning it posts — before competitors know the venue exists.`,
  },
  {
    minDay: 5,
    subject: "48 hours left on your trial — hold your territory seat (Max 5/state)",
    body: `Your 7-day trial ends in 2 days. Every state is strictly capped at 5 active subscribers so you're never sharing fresh bar openings with 50 competing reps. One landed full-bar account typically equals $18K–$60K+ in first-year wholesale orders — paying for Pro 70x over.`,
  },
];

export async function runTrialTips(): Promise<{ sent: number; skipped: number }> {
  const now = Date.now();
  const trialRows = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.status, "trial"),
        eq(subscribers.emailOptOut, false),
        gt(subscribers.trialEndsAt, new Date(now))
      )
    );

  let sent = 0;
  let skipped = 0;
  const mailReady = isMailTransportConfigured();

  for (const s of trialRows) {
    if (!s.trialEndsAt) continue;
    const started = s.trialEndsAt.getTime() - 7 * 86_400_000;
    const day = Math.floor((now - started) / 86_400_000) + 1;

    // Pick the latest eligible tip that has not been sent yet (resilient to skipped days).
    const eligible = TIPS.filter((t) => day >= t.minDay);
    if (!eligible.length) {
      skipped++;
      continue;
    }

    const prior = await db
      .select({ subject: emailLog.subject })
      .from(emailLog)
      .where(eq(emailLog.toEmail, s.email));
    const alreadySent = new Set(prior.map((p) => p.subject));
    const nextTip = eligible.find((t) => !alreadySent.has(t.subject));
    if (!nextTip) {
      skipped++;
      continue;
    }

    if (mailReady && !PUBLIC_CONFIG.postalAddress && !isOwnerAddress(s.email)) {
      skipped++;
      continue;
    }

    if (mailReady) {
      try {
        const unsubscribe = unsubscribeUrls(s.email);
        const primarySt = (s.states.split(",")[0] ?? "TX").trim().toUpperCase();
        const stateCount = s.states.split(",").map((x) => x.trim()).filter(Boolean).length;
        const preferSolo = stateCount <= 1 && s.plan !== "pro";
        const mapHref = `${siteUrl()}/map?state=${encodeURIComponent(primarySt)}&email=${encodeURIComponent(s.email)}&token=${encodeURIComponent(scopedToken(s.email, "unlock"))}`;
        const proHref = checkoutUpgradeUrl(s.email, "pro");
        const soloHref = checkoutUpgradeUrl(s.email, "solo");
        const ctaHref =
          nextTip.minDay === 5
            ? preferSolo
              ? soloHref
              : proHref
            : nextTip.minDay === 3
              ? prefsUrl(s.email)
              : mapHref;
        const ctaLabel =
          nextTip.minDay === 5
            ? preferSolo
              ? `LOCK IN MY ${stateFullName(primarySt).toUpperCase()} SEAT ($129/MO · ~$4/DAY) →`
              : "LOCK IN PRO SEAT ($249/MO · 3 STATES) →"
            : nextTip.minDay === 3
              ? "SET MY ZIP CODES & SLACK ALERTS →"
              : "OPEN MY UNLOCKED TERRITORY MAP →";

        const logoSrc = `${siteUrl()}/brand-logo.png`;
        const prettySt = formatStateNames(s.states);

        const res = await sendTransactionalMail({
          from: alertFrom(),
          to: s.email,
          replyTo: PUBLIC_CONFIG.contactEmail,
          subject: nextTip.subject,
          headers: {
            "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
            <div style="max-width:620px;margin:auto;padding:32px 20px">
              <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:18px">
                <tr>
                  <td style="width:44px;vertical-align:middle;padding-right:10px">
                    <img src="${logoSrc}" alt="${esc(BRAND.name)}" width="38" height="38" style="display:block;width:38px;height:38px;border-radius:9px;border:1px solid #e9a13b66" />
                  </td>
                  <td style="vertical-align:middle">
                    <div style="font-size:11px;letter-spacing:0.22em;color:#e9a13b;text-transform:uppercase;font-family:monospace;font-weight:700">${esc(BRAND.name)} · TRIAL DAY ${day} OF 7</div>
                    <div style="font-size:10px;color:#988689;font-family:monospace;margin-top:2px">Territory: ${esc(prettySt)}</div>
                  </td>
                </tr>
              </table>
              <p style="color:#d6c7ba;font-size:15px;line-height:1.8">${esc(nextTip.body)}</p>
              <p style="margin:24px 0">
                <a href="${ctaHref}" style="background:#e9a13b;color:#140b0e;padding:12px 22px;border-radius:8px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block">${ctaLabel}</a>
              </p>
              <div style="margin:20px 0;padding:14px 16px;border:1px solid #3a222a;border-radius:10px;background:#190e12;font-family:monospace;font-size:11px;color:#c9bfae;line-height:1.7">
                No subscription needed?
                <a href="${checkoutUpgradeUrl(s.email, "pack")}" style="color:#e9a13b;font-weight:700;margin-left:6px">⚡ Buy 30-Day CSV Once ($49 One-Time) →</a>
                <br/>Or lock daily 7 AM alerts:
                <a href="${soloHref}" style="color:#e9a13b;margin-left:6px">Solo 1-State ($129/mo)</a>
                &nbsp;·&nbsp;
                <a href="${proHref}" style="color:#c9bfae">Pro 3-State ($249/mo)</a>
              </div>
              <p style="color:#8d8375;font-size:11px;line-height:1.7;font-family:monospace">
                <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a>
              </p>
              ${footerHtml()}
            </div>
          </body></html>`,
        });
        if (res.status !== "sent") throw new Error(res.detail);
        await db.insert(emailLog).values({
          toEmail: s.email,
          subject: nextTip.subject,
          status: "sent",
          detail: `trial tip day ${nextTip.minDay}`,
        });
        sent++;
      } catch {
        skipped++;
      }
    } else {
      await db.insert(emailLog).values({
        toEmail: s.email,
        subject: nextTip.subject,
        status: "dry_run",
        detail: "No mail transport configured",
      });
      skipped++;
    }
  }
  return { sent, skipped };
}

/* ------------------------------------------------------------------ */
/* 1.25) EXPIRED-TRIAL WIN-BACK — One-time FOMO follow-up 2-35d after */
/*       trial expiry showing real missed filings + $49 1-click CSV!  */
/* ------------------------------------------------------------------ */
export async function runExpiredTrialWinback(): Promise<{ sent: number; skipped: number }> {
  const now = Date.now();
  const minEnded = new Date(now - 35 * 86_400_000);
  const maxEnded = new Date(now - 2 * 86_400_000);
  const expiredRows = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.status, "trial"),
        eq(subscribers.emailOptOut, false),
        gt(subscribers.trialEndsAt, minEnded),
        lt(subscribers.trialEndsAt, maxEnded)
      )
    )
    .limit(100);

  if (!expiredRows.length) return { sent: 0, skipped: 0 };
  const mailReady = isMailTransportConfigured();
  let sent = 0;
  let skipped = 0;

  for (const s of expiredRows) {
    if (!s.trialEndsAt) {
      skipped++;
      continue;
    }
    if (mailReady && !PUBLIC_CONFIG.postalAddress && !isOwnerAddress(s.email)) {
      skipped++;
      continue;
    }
    const prior = await db
      .select({ id: emailLog.id })
      .from(emailLog)
      .where(
        and(
          eq(emailLog.toEmail, s.email),
          sql`${emailLog.detail} = 'expired_trial_winback'`
        )
      )
      .limit(1);
    if (prior.length > 0) {
      skipped++;
      continue;
    }

    const stateList = s.states
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    if (!stateList.length) {
      skipped++;
      continue;
    }
    const primarySt = stateList[0];
    const prettySt = formatStateNames(s.states);

    const missed = await db
      .select({
        tradeName: events.tradeName,
        city: events.city,
        typeName: events.typeName,
      })
      .from(events)
      .where(
        and(
          inArray(events.state, stateList),
          inArray(events.eventType, ["NEW_PENDING", "NEW_LICENSE"]),
          gt(events.occurredAt, s.trialEndsAt),
          sql`${events.occurredAt} <= now() + interval '1 day'`,
          or(isNull(events.licenseKey), notLike(events.licenseKey, "TTB-%"))
        )
      )
      .orderBy(desc(events.occurredAt))
      .limit(120)
      .catch(() => []);

    if (missed.length < 2) {
      skipped++;
      continue;
    }

    const example = missed.find((m) => m.tradeName && m.city) ?? missed[0];
    const exampleLine = example?.tradeName
      ? `${example.tradeName}${example.city ? ` (${example.city}, ${primarySt})` : ""}`
      : `several brand-new bars in ${prettySt}`;
    const subject = `${missed.length} new ${prettySt} bar filings posted since your trial paused`;
    const packHref = checkoutUpgradeUrl(s.email, "pack");
    const soloHref = checkoutUpgradeUrl(s.email, "solo");
    const unsubscribe = unsubscribeUrls(s.email);

    if (mailReady) {
      try {
        const res = await sendTransactionalMail({
          from: alertFrom(),
          to: s.email,
          replyTo: PUBLIC_CONFIG.contactEmail,
          subject,
          headers: {
            "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
            <div style="max-width:620px;margin:auto;padding:32px 20px">
              <div style="font-size:11px;letter-spacing:0.22em;color:#e9a13b;text-transform:uppercase;font-family:monospace;font-weight:700">${esc(BRAND.name)} · MISSED FILINGS ALERT</div>
              <h1 style="font-size:24px;margin:12px 0 8px">${missed.length} new ${esc(prettySt)} venues filed since your feed paused.</h1>
              <p style="color:#d6c7ba;font-size:14px;line-height:1.75">Quick heads-up — since your ${esc(prettySt)} trial wrapped up, <strong style="color:#e9a13b">${missed.length} new bar, restaurant &amp; liquor-store filings</strong> posted on the official state portal (including <strong style="color:#fff">${esc(exampleLine)}</strong>).</p>
              <p style="color:#d6c7ba;font-size:14px;line-height:1.75">If you didn&apos;t want a recurring subscription, we just added a <strong style="color:#e9a13b">$49 one-time 30-day CSV pack</strong> — download all newly-filed ${esc(prettySt)} addresses, LLCs, phones &amp; Maps links in 1 click with zero monthly commitment:</p>
              <p style="margin:22px 0">
                <a href="${packHref}" style="background:#e9a13b;color:#140b0e;padding:13px 22px;border-radius:8px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block">⚡ DOWNLOAD FULL 30-DAY ${esc(prettySt.toUpperCase())} CSV ($49 ONE-TIME) →</a>
              </p>
              <p style="font-family:monospace;font-size:11px;color:#c9bfae">
                Or restart ongoing 7 AM daily alerts: <a href="${soloHref}" style="color:#e9a13b;text-decoration:underline">Solo 1-State ($129/mo) →</a>
              </p>
              <p style="color:#8d8375;font-size:11px;margin-top:22px;font-family:monospace">
                <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a>
              </p>
              ${footerHtml()}
            </div>
          </body></html>`,
        });
        if (res.status !== "sent") throw new Error(res.detail);
        await db.insert(emailLog).values({
          toEmail: s.email,
          subject,
          status: "sent",
          detail: "expired_trial_winback",
          eventCount: missed.length,
        });
        sent++;
      } catch {
        skipped++;
      }
    } else {
      skipped++;
    }
  }
  return { sent, skipped };
}

/* ------------------------------------------------------------------ */
/* 1.5) ANNUAL PREPAY UPSELL — Day 21+ happy paying subscribers       */
/*      (Pay 10 months, get 12 = $2,490 Pro / $1,290 Solo upfront!)   */
/* ------------------------------------------------------------------ */
const ANNUAL_SUBJECT = "2 free months on your territory — annual prepay seat lock";

export async function runAnnualUpsells(): Promise<{ sent: number; skipped: number }> {
  const cutoff21d = new Date(Date.now() - 21 * 86_400_000);
  const activeSubs = await db
    .select()
    .from(subscribers)
    .where(
      and(
        eq(subscribers.status, "active"),
        eq(subscribers.emailOptOut, false),
        lt(subscribers.createdAt, cutoff21d)
      )
    )
    .limit(100);

  if (!activeSubs.length) return { sent: 0, skipped: 0 };
  const mailReady = isMailTransportConfigured();
  let sent = 0;
  let skipped = 0;

  for (const s of activeSubs) {
    if (mailReady && !PUBLIC_CONFIG.postalAddress && !isOwnerAddress(s.email)) {
      skipped++;
      continue;
    }
    const already = await db
      .select({ id: emailLog.id })
      .from(emailLog)
      .where(and(eq(emailLog.toEmail, s.email), eq(emailLog.subject, ANNUAL_SUBJECT)))
      .limit(1);
    if (already.length) {
      skipped++;
      continue;
    }

    const isPro = s.plan === "pro";
    const annualPrice = isPro ? "$2,490/yr" : "$1,290/yr";
    const savings = isPro ? "$498" : "$258";
    const planName = isPro ? "Pro Multi-State (3 States)" : "Territory (1 State)";
    const prettySt = formatStateNames(s.states);
    const contactHref = `${siteUrl()}/contact?subject=${encodeURIComponent(`Annual Prepay — ${planName} (${annualPrice})`)}`;
    const unsubscribe = unsubscribeUrls(s.email);
    const logoSrc = `${siteUrl()}/brand-logo.png`;

    if (mailReady) {
      try {
        const res = await sendTransactionalMail({
          from: alertFrom(),
          to: s.email,
          replyTo: PUBLIC_CONFIG.contactEmail,
          subject: ANNUAL_SUBJECT,
          headers: {
            "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
            <div style="max-width:620px;margin:auto;padding:32px 20px">
              <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:18px">
                <tr>
                  <td style="width:44px;vertical-align:middle;padding-right:10px">
                    <img src="${logoSrc}" alt="${esc(BRAND.name)}" width="38" height="38" style="display:block;width:38px;height:38px;border-radius:9px;border:1px solid #e9a13b66" />
                  </td>
                  <td style="vertical-align:middle">
                    <div style="font-size:11px;letter-spacing:0.22em;color:#e9a13b;text-transform:uppercase;font-family:monospace;font-weight:700">${esc(BRAND.name)} · VIP ANNUAL OFFER</div>
                    <div style="font-size:10px;color:#988689;font-family:monospace;margin-top:2px">Active Territory: ${esc(prettySt)}</div>
                  </td>
                </tr>
              </table>
              <h1 style="font-size:26px;margin:8px 0 10px">Pay 10 months, get 12 full months.</h1>
              <p style="color:#d6c7ba;font-size:15px;line-height:1.75">Since your morning alerts for <strong style="color:#fff">${esc(prettySt)}</strong> have been running smoothly, we wanted to offer you our founding annual rate: lock in <strong style="color:#e9a13b">${planName} at ${annualPrice}</strong> (2 full months free — save ${savings}) with guaranteed 12-month territory seat protection.</p>
              <p style="margin:24px 0">
                <a href="${contactHref}" style="background:#e9a13b;color:#140b0e;padding:12px 22px;border-radius:8px;font-family:monospace;font-size:12px;font-weight:700;letter-spacing:0.08em;text-decoration:none;display:inline-block">SWITCH TO ANNUAL (${annualPrice} · SAVE ${savings}) →</a>
              </p>
              <p style="color:#c9bfae;font-size:13px;line-height:1.7">Or simply reply <strong>&ldquo;ANNUAL&rdquo;</strong> to this email and we&rsquo;ll send your one-click Dodo Payments annual link and credit your remaining month automatically.</p>
              <p style="color:#8d8375;font-size:11px;line-height:1.7;font-family:monospace;margin-top:22px">
                <a href="${unsubscribe.page}" style="color:#e9a13b">Stop alert emails</a>
              </p>
              ${footerHtml()}
            </div>
          </body></html>`,
        });
        if (res.status === "sent") {
          sent++;
          await db.insert(emailLog).values({
            toEmail: s.email,
            subject: ANNUAL_SUBJECT,
            status: "sent",
            detail: `annual upsell (${annualPrice})`,
          });
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
    } else {
      skipped++;
    }
  }
  return { sent, skipped };
}

/* ------------------------------------------------------------------ */
/* 2) WEEKLY DB BACKUP                                                */
/* ------------------------------------------------------------------ */
function toCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const q = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => q(r[c])).join(","))].join("\n");
}

export async function runDbBackup(): Promise<{ sent: boolean; detail: string }> {
  const subs = await db.select().from(subscribers).orderBy(desc(subscribers.id));
  const msgs = await db
    .select()
    .from(contactMessages)
    .orderBy(desc(contactMessages.id))
    .limit(2000);
  const subCsv = toCsv(
    subs.map((s) => ({
      id: s.id,
      email: s.email,
      name: s.name,
      status: s.status,
      plan: s.plan,
      states: s.states,
      trial_ends_at: s.trialEndsAt?.toISOString() ?? "",
      created_at: s.createdAt?.toISOString() ?? "",
    }))
  );
  const msgCsv = toCsv(
    msgs.map((m) => ({
      id: m.id,
      name: m.name,
      email: m.email,
      company: m.company,
      subject: m.subject,
      message: m.message,
      created_at: m.createdAt?.toISOString() ?? "",
    }))
  );
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  return sendToOwner({
    subject: `Weekly backup — ${subs.length} subscribers, ${msgs.length} messages`,
    html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
      <div style="max-width:620px;margin:auto;padding:36px 20px">
        <div style="font-size:11px;letter-spacing:0.25em;color:#e9a13b;text-transform:uppercase;font-family:monospace">${esc(BRAND.name)} · WEEKLY BACKUP</div>
        <h1 style="font-size:24px;margin:12px 0">Your customer list, backed up.</h1>
        <p style="color:#8d8375;font-size:14px;line-height:1.7">Attached: subscribers.csv and messages.csv.</p>
        <p style="color:#8d8375;font-size:14px">Stats: <strong style="color:#f2ead9">${subs.length}</strong> subscribers (<strong style="color:#f2ead9">${subs.filter((s) => s.status === "active").length}</strong> active), <strong style="color:#f2ead9">${msgs.length}</strong> contact messages.</p>
        ${footerHtml()}
      </div>
    </body></html>`,
    attachments: [
      { filename: "subscribers.csv", content: b64(subCsv) },
      { filename: "messages.csv", content: b64(msgCsv) },
    ],
  });
}

/* ------------------------------------------------------------------ */
/* 3) SOCIAL POST — auto-post via webhook (Zapier / Make / n8n)       */
/* ------------------------------------------------------------------ */
async function postViaWebhook(
  url: string,
  payload: Record<string, string>
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 80) };
  }
}

export async function buildSocialPost(): Promise<{
  sent: boolean;
  detail: string;
  posted: string[];
}> {
  const byStateMap = await getGenuineNewFilingsByState(7);
  const allWeek = [...byStateMap.entries()]
    .filter(([, n]) => n > 0)
    .map(([state, n]) => ({ state, n }))
    .sort((a, b) => b.n - a.n);
  const week = allWeek.slice(0, 5);
  const total = allWeek.reduce((a, b) => a + b.n, 0);
  if (!week.length || total === 0) {
    return { sent: false, detail: "no filings this week", posted: [] };
  }

  // One showcase venue — strictly from UNLOCKED (>9 days old) filings.
  const showcase = await db
    .select({ name: events.tradeName, city: events.city, state: events.state })
    .from(events)
    .where(
      and(
        eq(events.eventType, "NEW_LICENSE"),
        sql`${events.occurredAt} < now() - interval '9 days'`,
        sql`${events.tradeName} IS NOT NULL`,
        or(isNull(events.licenseKey), notLike(events.licenseKey, "TTB-%"))
      )
    )
    .orderBy(desc(events.occurredAt))
    .limit(1);
  const venue = showcase[0];
  const venueLine = venue
    ? `Recent example: "${venue.name}" in ${venue.city ?? ""} ${venue.state ?? ""} — our members saw that filing the morning it posted.`
    : "";

  const link = siteUrl();

  const linkedin = `Most wine, spirits & craft beer reps call new bars the week they open.

By then, the well spirits are poured, the draft handles are signed, and the wine list is printed.

This week alone, ${total.toLocaleString()} brand-new bars, restaurants & package stores filed official liquor license paperwork across ${allWeek.length} US states:
${week.map((w) => `• ${stateFullName(w.state)}: ${w.n.toLocaleString()} new filings`).join("\n")}

Every single filing is a verified commercial lease 60–90 days BEFORE opening night.

${venueLine}

We sweep 18 official state portals every morning and drop the street address, legal LLC, estimated alcohol spend, and 1-click Google Maps route in your inbox at 7:00 AM.

See a live sample dossier (or grab a 7-day free trial — no card):
${link}/sample

#wineandspirits #craftbeer #beveragedistribution #hospitalitysales #bars #restaurants`;

  const xRaw = `${total.toLocaleString()} new bar & restaurant liquor filings landed this week across ${allWeek.length} states — every one is a buyer 60–90 days from opening.

We deliver them the morning they post.

${link}`;
  const x = xRaw.length > 279 ? xRaw.slice(0, 276).replace(/\s+\S*$/, "") + "…" : xRaw;
  const pinterest = `New bar opening near you? Liquor filings happen 60–90 days before doors open — we list every new filing daily so reps and distributors get there first. ${total.toLocaleString()} filings this week. ${link} #baropening #restaurantbusiness #hospitalitysales`;

  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const doneToday = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(emailLog)
    .where(
      and(
        gt(emailLog.createdAt, todayStart),
        sql`(${emailLog.subject} LIKE '✓ Posted to%' OR ${emailLog.subject} LIKE 'Social post ready%')`
      )
    );
  if ((doneToday[0]?.n ?? 0) > 0) {
    return { sent: false, detail: "already handled today (dedupe)", posted: [] };
  }

  const platforms = [
    { id: "x", label: "X", envName: "ZAPIER_X_WEBHOOK_URL", text: x },
    { id: "linkedin", label: "LinkedIn", envName: "ZAPIER_LINKEDIN_WEBHOOK_URL", text: linkedin },
    { id: "pinterest", label: "Pinterest", envName: "ZAPIER_PINTEREST_WEBHOOK_URL", text: pinterest },
  ];
  const ops = (process.env.OPS_EMAIL ?? "").trim().toLowerCase();
  const outcomes = await Promise.all(
    platforms.map(async (p) => {
      // Official LinkedIn REST API takes priority when configured (100% safe, zero Zapier cost)
      if (p.id === "linkedin" && process.env.LINKEDIN_ACCESS_TOKEN?.trim()) {
        const liRes = await publishLinkedInOfficial(p.text);
        if (liRes.ok) {
          await db
            .insert(emailLog)
            .values({
              toEmail: ops || "owner",
              subject: `✓ Posted to LinkedIn — ${total} filings this week`,
              status: "sent",
              detail: liRes.detail,
            })
            .catch(() => undefined);
          return { p, status: "posted" as const };
        }
        return { p, status: "failed" as const, error: liRes.detail };
      }

      const hook = (process.env[p.envName] ?? "").trim();
      if (!hook) return { p, status: "manual" as const };
      const r = await postViaWebhook(hook, {
        text: p.text,
        link,
        image_url: `${link}/og.png`,
      });
      if (r.ok) {
        await db
          .insert(emailLog)
          .values({
            toEmail: ops || "owner",
            subject: `✓ Posted to ${p.label} — ${total} filings this week`,
            status: "sent",
            detail: "webhook auto-post",
          })
          .catch(() => undefined);
        return { p, status: "posted" as const };
      }
      return { p, status: "failed" as const, error: r.error };
    })
  );
  const posted = outcomes.filter((o) => o.status === "posted").map((o) => o.p.id);

  // Ping owner's free Telegram bot with the ready-to-share LinkedIn post!
  // If Telegram delivers cleanly, skip emailing the draft to save Resend/Gmail quota for customers.
  const tgSocial = await sendTelegramOwner(
    `📣 ${BRAND.name} Social Post (${posted.includes("linkedin") ? "AUTO-POSTED TO LINKEDIN" : "COPY & SHARE"})\n\n${linkedin}`
  ).catch(() => ({ ok: false }));

  if (tgSocial.ok) {
    await db
      .insert(emailLog)
      .values({
        toEmail: "telegram@owner",
        subject: posted.length
          ? `✓ Posted to ${posted.join(" + ")} — ${total} filings this week`
          : `Social post ready — ${total} filings this week`,
        status: "logged",
        detail: "delivered via Telegram (saved email quota)",
      })
      .catch(() => undefined);
    return {
      sent: true,
      detail: posted.length ? `auto: ${posted.join(",")}; telegram` : "telegram only",
      posted,
    };
  }
  const autoLabels = outcomes
    .filter((o) => o.status === "posted")
    .map((o) => o.p.label)
    .join(" + ");

  const parts: string[] = [];
  for (const o of outcomes) {
    const tag =
      o.status === "posted"
        ? `<span style="color:#7fbf7f">✓ AUTO-POSTED</span>`
        : o.status === "failed"
          ? `<span style="color:#d98c6f">⚠ AUTO FAILED (${esc(o.error ?? "")}) — paste manually:</span>`
          : `<span style="color:#8d8375">• webhook not set — paste manually:</span>`;
    parts.push(`
      <p style="font-size:11px;letter-spacing:0.2em;color:#e9a13b;font-family:monospace;margin-top:24px">${esc(o.p.label.toUpperCase())} — ${tag}</p>
      <div style="background:#17100f;border:1px solid #2c1d20;border-radius:10px;padding:16px;font-size:13px;line-height:1.8;white-space:pre-wrap;color:#c9bfae">${esc(o.p.text)}</div>`);
  }

  const res = await sendToOwner({
    subject: posted.length
      ? `✓ Posted to ${autoLabels} — ${total} filings this week`
      : `Social post ready — ${total} filings this week`,
    html: `<!doctype html><html><body style="margin:0;background:#0b0906;color:#f2ead9;font-family:Georgia,serif">
      <div style="max-width:680px;margin:auto;padding:36px 20px">
        <div style="font-size:11px;letter-spacing:0.25em;color:#e9a13b;text-transform:uppercase;font-family:monospace">${esc(BRAND.name)} · SOCIAL POST</div>
        <h1 style="font-size:24px;margin:12px 0">${posted.length ? `Auto-posted to ${esc(autoLabels)}.` : `Today's social post is ready.`}</h1>
        <p style="color:#8d8375;font-size:13px;line-height:1.7">Generated from live database totals (${total.toLocaleString()} filings across ${allWeek.length} states).</p>
        ${parts.join("")}
        ${footerHtml()}
      </div>
    </body></html>`,
  });

  const detail = posted.length
    ? `auto: ${posted.join(",")}; email: ${res.detail}`
    : `draft (no webhooks); email: ${res.detail}`;
  return { sent: res.sent, detail, posted };
}
