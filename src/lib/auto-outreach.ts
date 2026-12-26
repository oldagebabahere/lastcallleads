// Autonomous B2B Customer Acquisition Engine (Zero Manual Mazdoori, $0 Budget Ready).
// Features:
//   1) Multi-account free Gmail / Outlook SMTP rotation (`OUTREACH_SMTP_ACCOUNTS`) OR Resend API
//   2) Automatic per-mailbox daily safety cap (`OUTREACH_PER_ACCOUNT_CAP`, default 15/day per Gmail)
//   3) Warm Day-3 Follow-Up Engine — automatically follows up ONCE 3 days later from the EXACT
//      same sender mailbox (only if prospect has NOT subscribed yet), doubling reply/trial rates
//   4) Real local proof — every cold email shows 3 freshly filed bars in the prospect's own state
//   5) Permanent dedupe in `outreach_sent` (dry runs NEVER block real prospects later)
import { and, desc, eq, gt, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { emailLog, events, outreachSent, prospects, subscribers } from "@/db/schema";
import { BRAND } from "./brand";
import { PUBLIC_CONFIG } from "./public-config";
import { findRealEmail, mapLimit } from "./email-finder";
import { harvestDistributors } from "./distributors";
import { isJunkEntity } from "./lead-score";
import { isJunkProspect } from "./prospects";
import { getGenuineNewFilingsByState } from "./real-stats";
import { runByState } from "./ingest-aggregator";
import { sendTelegramOwner } from "./notify";
import { syncInboundRepliesToTelegram, type InboxSyncReport } from "./imap-inbox-sync";
import {
  getOutreachSmtpAccounts,
  isOutreachTransportConfigured,
  sendTransactionalMail,
  sendViaSmtpAccount,
  type SmtpAccount,
} from "./mailer";
import { LIVE_STATE_CODES, stateFullName } from "./states";
import { siteUrl } from "./site";
import { scopedToken } from "./unsubscribe";

export type AutoOutreachReport = {
  ok: boolean;
  state: string;
  stateName: string;
  attempted: number;
  sent: number;
  followupsSent: number;
  dryRun: number;
  skipped: number;
  accountsAvailable: number;
  inboxSync?: InboxSyncReport;
  reason?: string;
};

// Uses the owner's free GROQ_API_KEY (already configured on Vercel!) to generate
// a unique, natural, non-template opening line per prospect so Gmail/Outlook spam
// filters never see identical copy-paste blasts. Always falls back cleanly in <3.5s.
async function craftGroqOpener(opts: {
  company: string;
  city: string | null;
  category: string;
  stateName: string;
  barNames: string[];
}): Promise<string | null> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) return null;

  const angle =
    opts.category === "insurance"
      ? "commercial liquor liability insurance before their landlord asks for a COI"
      : opts.category === "attorney"
        ? "monitoring new pending liquor filings and transfers in their county"
        : opts.category === "equipment"
          ? "quoting POS systems, ice machines, draft lines, and bar build-out equipment 60-90 days before opening"
          : opts.category === "brewery"
            ? "getting craft draft handles and cold-box cans locked in before opening night"
            : "getting opening spirits, wine list, and beverage accounts locked in 60-90 days before doors open";

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "llama-3.1-8b-instant",
        temperature: 0.7,
        max_tokens: 90,
        messages: [
          {
            role: "system",
            content:
              "Write ONE short, casual, plain-English opening sentence (max 28 words, no greeting, no personal name, no emojis, no hype, no exclamation spam) for a hospitality research desk emailing a US beverage supplier about newly filed state liquor applications.",
          },
          {
            role: "user",
            content: `Prospect: ${opts.company} (${opts.category}, ${opts.city ?? opts.stateName}). New local bars that just filed in ${opts.stateName}: ${opts.barNames.join(", ")}. Angle: ${angle}.`,
          },
        ],
      }),
      signal: AbortSignal.timeout(3_500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const text = data.choices?.[0]?.message?.content?.trim().replace(/^["']|["']$/g, "");
    if (!text || text.length < 20 || text.length > 260) return null;
    return text;
  } catch {
    return null;
  }
}

function defaultFromLabel(): string {
  return (
    process.env.OUTREACH_FROM_EMAIL?.trim() ||
    process.env.ALERT_FROM_EMAIL?.trim() ||
    `${PUBLIC_CONFIG.founderName || `${BRAND.name} Desk`} <${PUBLIC_CONFIG.contactEmail}>`
  );
}

async function getAccountWarmupStats(): Promise<{
  todayCount: Map<string, number>;
  ageDays: Map<string, number>;
}> {
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  const [todayRows, firstRows] = await Promise.all([
    db
      .select({
        sender: outreachSent.senderAccount,
        n: sql<number>`count(*)::int`,
      })
      .from(outreachSent)
      .where(
        and(
          eq(outreachSent.status, "sent"),
          sql`(${outreachSent.sentAt} >= ${todayStart} OR ${outreachSent.followupSentAt} >= ${todayStart})`
        )
      )
      .groupBy(outreachSent.senderAccount),
    db
      .select({
        sender: outreachSent.senderAccount,
        firstAt: sql<Date | string>`min(${outreachSent.sentAt})`,
      })
      .from(outreachSent)
      .where(eq(outreachSent.status, "sent"))
      .groupBy(outreachSent.senderAccount),
  ]);

  const todayCount = new Map<string, number>();
  for (const r of todayRows) {
    if (r.sender) todayCount.set(r.sender.toLowerCase(), r.n);
  }
  const ageDays = new Map<string, number>();
  const now = Date.now();
  for (const r of firstRows) {
    if (r.sender && r.firstAt) {
      const days = Math.max(0, Math.floor((now - new Date(r.firstAt).getTime()) / 86_400_000));
      ageDays.set(r.sender.toLowerCase(), days);
    }
  }
  return { todayCount, ageDays };
}

function cleanCompanyName(raw: string): string {
  let s = raw
    .replace(/\b(l\.?l\.?c\.?|inc\.?|corp\.?|corporation|ltd\.?|limited|l\.?p\.?|co\.?)\b/gi, "")
    .replace(/[,\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) s = raw.trim();
  // Convert ALL-CAPS legal registry names ("EMPIRE MERCHANTS NORTH") into natural Title Case
  if (s === s.toUpperCase() && /[A-Z]{4,}/.test(s)) {
    s = s
      .toLowerCase()
      .replace(/\b([a-z])/g, (m) => m.toUpperCase())
      .replace(/\b(Usa|Ny|Tx|Ca|Wa|Or|Co|Ct|Mo|Il|Dba|Mj|Rwb)\b/g, (m) => m.toUpperCase());
  }
  return s;
}

const GENERIC_LOCAL_RE =
  /^(info|contact|hello|office|sales|wholesale|distribution|orders|trade|accounts|inquiries|inquiry|team|support|marketing|admin|mail|general|customerservice|hola|makers|manager|staff|desk|brew|beer|wine|spirits)$/i;

function extractGreeting(email: string, cleanCompany: string): string {
  const local = (email.split("@")[0] ?? "").toLowerCase().trim();
  if (local && !GENERIC_LOCAL_RE.test(local)) {
    const firstToken = local.split(/[._-]/)[0] ?? "";
    if (/^[a-z]{3,12}$/.test(firstToken) && !GENERIC_LOCAL_RE.test(firstToken)) {
      const firstName = firstToken.charAt(0).toUpperCase() + firstToken.slice(1);
      return `Hi ${firstName},`;
    }
  }
  return `Hi ${cleanCompany} team,`;
}

// Gentle automatic warm-up ramp per Gmail/Outlook mailbox so brand-new accounts
// build rock-solid sender reputation without ever tripping spam blocks:
//   Days 0-2  -> 4/day  |  Days 3-6  -> 8/day  |  Days 7-13 -> 13/day  |  Day 14+ -> maxCap (18/day)
export function warmupCapForAccount(ageDays: number | undefined, maxCap: number): number {
  const d = ageDays ?? 0;
  if (d < 3) return Math.min(4, maxCap);
  if (d < 7) return Math.min(8, maxCap);
  if (d < 14) return Math.min(13, maxCap);
  return maxCap;
}

async function deliverOutreach(opts: {
  smtpPool: SmtpAccount[];
  preferredAccountId?: string | null;
  accountUsage: Map<string, number>;
  accountAgeDays: Map<string, number>;
  failedAccounts: Set<string>;
  perAccountCap: number;
  rrIndex: { current: number };
  forceDry: boolean;
  to: string;
  subject: string;
  text: string;
}): Promise<{
  status: "sent" | "dry_run" | "error";
  detail: string;
  senderId: string;
  capped?: boolean;
}> {
  const from = defaultFromLabel();

  if (opts.forceDry) {
    return {
      status: "dry_run",
      detail: isOutreachTransportConfigured()
        ? "dry-run preview (live sending disabled for this test)"
        : "dry-run (set OUTREACH_SMTP_ACCOUNTS or SMTP_USER/SMTP_PASS or RESEND_API_KEY)",
      senderId: opts.smtpPool[0]?.id ?? "dry_run",
    };
  }

  // Prefer rotating free Gmail/Outlook SMTP pool with automatic warm-up ramp + failover!
  if (opts.smtpPool.length > 0) {
    const capOf = (id: string) =>
      warmupCapForAccount(opts.accountAgeDays.get(id), opts.perAccountCap);

    const ordered: SmtpAccount[] = [];
    if (opts.preferredAccountId) {
      const pref = opts.smtpPool.find(
        (a) =>
          a.id === opts.preferredAccountId?.toLowerCase() &&
          !opts.failedAccounts.has(a.id) &&
          (opts.accountUsage.get(a.id) ?? 0) < capOf(a.id)
      );
      if (pref) ordered.push(pref);
    }
    for (let step = 0; step < opts.smtpPool.length; step++) {
      const idx = (opts.rrIndex.current + step) % opts.smtpPool.length;
      const cand = opts.smtpPool[idx];
      if (
        !opts.failedAccounts.has(cand.id) &&
        (opts.accountUsage.get(cand.id) ?? 0) < capOf(cand.id) &&
        !ordered.some((o) => o.id === cand.id)
      ) {
        ordered.push(cand);
      }
    }

    if (ordered.length === 0) {
      // If all SMTP accounts hit cap/error and Resend is configured, fail over cleanly to Resend!
      if (process.env.RESEND_API_KEY?.trim() && process.env.OUTREACH_FROM_EMAIL?.trim()) {
        const fallback = await sendTransactionalMail({
          from,
          to: opts.to,
          replyTo: PUBLIC_CONFIG.contactEmail,
          subject: opts.subject,
          text: opts.text,
        });
        return { ...fallback, senderId: "resend_failover" };
      }
      return {
        status: "dry_run",
        detail: `all ${opts.smtpPool.length} SMTP accounts reached daily safety cap (${opts.perAccountCap}/day)`,
        senderId: "capped",
        capped: true,
      };
    }

    let lastErr = "";
    // CRITICAL DELIVERABILITY RULE: Keep Reply-To strictly equal to From (`chosen.user`)
    // on @gmail.com SMTP sends! Cross-domain From != Reply-To is a top Gmail/Outlook spam trigger.
    // Send pure plain-text (`text` only, ZERO HTML tags/buttons) so messages land in Primary Inbox!
    for (const chosen of ordered) {
      const res = await sendViaSmtpAccount(chosen, {
        from,
        to: opts.to,
        replyTo: chosen.user,
        subject: opts.subject,
        text: opts.text,
      });
      if (res.status === "sent") {
        opts.accountUsage.set(chosen.id, (opts.accountUsage.get(chosen.id) ?? 0) + 1);
        const idx = opts.smtpPool.findIndex((a) => a.id === chosen.id);
        opts.rrIndex.current = (idx + 1) % opts.smtpPool.length;
        return { ...res, senderId: chosen.id };
      }
      // Mark this mailbox unhealthy for the rest of this batch and fail over to the next healthy account!
      opts.failedAccounts.add(chosen.id);
      lastErr = res.detail;
    }

    return { status: "error", detail: lastErr || "all SMTP accounts failed", senderId: "smtp_failed" };
  }

  // Otherwise use Resend transactional transport
  const res = await sendTransactionalMail({
    from,
    to: opts.to,
    replyTo: PUBLIC_CONFIG.contactEmail,
    subject: opts.subject,
    text: opts.text,
  });
  return { ...res, senderId: "resend" };
}

export async function runAutoOutreach(
  opts: {
    state?: string;
    limit?: number;
    dryRun?: boolean;
    force?: boolean;
  } = {}
): Promise<AutoOutreachReport> {
  const runStartedAt = Date.now();
  const hardDeadlineMs = runStartedAt + 42_000;
  await ensureSchema();

  // US HOLIDAY & SUNDAY GUARD: Never waste cold outreach or final Follow-Up #2s
  // on US Sundays or Christmas Eve / Christmas Day / New Year's Day when offices are closed!
  if (!opts.dryRun && !opts.force) {
    const nowUtc = new Date();
    // Shift UTC-5 for US Eastern calendar check
    const est = new Date(nowUtc.getTime() - 5 * 3_600_000);
    const estDow = est.getUTCDay(); // 0 = Sunday
    const estMonth = est.getUTCMonth() + 1;
    const estDay = est.getUTCDate();
    const isMajorHoliday =
      (estMonth === 12 && (estDay === 24 || estDay === 25)) ||
      (estMonth === 1 && estDay === 1);
    if (estDow === 0 || isMajorHoliday) {
      return {
        ok: true,
        state: (opts.state ?? "US").toUpperCase(),
        stateName: "Paused (US Sunday/Holiday)",
        attempted: 0,
        sent: 0,
        followupsSent: 0,
        dryRun: 0,
        skipped: 0,
        accountsAvailable: getOutreachSmtpAccounts().length,
        reason: isMajorHoliday
          ? "paused for major US holiday (protects reply rates)"
          : "paused on US Sunday (resumes Monday morning)",
      };
    }
  }

  const dailyCap = Math.min(
    Math.max(opts.limit ?? (Number(process.env.OUTREACH_DAILY_LIMIT ?? 28) || 28), 1),
    42
  );
  const perAccountCap = Math.min(
    Math.max(Number(process.env.OUTREACH_PER_ACCOUNT_CAP ?? 18) || 18, 12),
    25
  );

  // Pick a live market — automatically prefer markets with >= 3 genuine recent filings
  // so every cold email showcases 3 real newly-filed local bars instead of a 1-bar week!
  let state = (opts.state ?? "").trim().toUpperCase();
  if (!state || !LIVE_STATE_CODES.includes(state)) {
    const recentByState = await getGenuineNewFilingsByState(21).catch(
      () => new Map<string, number>()
    );
    const activePool = LIVE_STATE_CODES.filter((c) => (recentByState.get(c) ?? 0) >= 3);
    const poolToUse = activePool.length > 0 ? activePool : ["TX", "NY", "CA", "CT", "OR"];
    // Rotate markets every 3 hours so multi-wave daily runs (56-60/day) hit TX, NY, CA, CO, WA, MO
    // evenly instead of starving one small state down to 1 fresh email/wave!
    const slotIndex = Math.floor(Date.now() / (3 * 3_600_000));
    state = poolToUse[slotIndex % poolToUse.length];
  }
  const fullState = stateFullName(state);

  const smtpPool = getOutreachSmtpAccounts();
  const hasTransport = isOutreachTransportConfigured();
  const forceDry = opts.dryRun === true || !hasTransport;

  // Sync any inbound replies across all Gmail accounts -> Telegram FIRST (and auto-pause follow-ups!)
  const inboxSync = !forceDry
    ? await syncInboundRepliesToTelegram().catch(() => undefined)
    : undefined;

  const warmupStats = await getAccountWarmupStats().catch(() => ({
    todayCount: new Map<string, number>(),
    ageDays: new Map<string, number>(),
  }));
  const accountUsage = warmupStats.todayCount;
  const accountAgeDays = warmupStats.ageDays;

  // CPU GUARD: Enforce a safe daily ceiling across repeated external cron pings!
  // With 4+ warmed-up Gmail accounts (14+ days old), 56-60 plain-text emails/day (~14/mailbox)
  // keeps deliverability rock-solid while reaching ~1,700 real beverage companies/month!
  const envGlobal = Number(process.env.OUTREACH_GLOBAL_DAILY_MAX ?? 60);
  const globalMaxToday = Math.min(
    Math.max(Number.isFinite(envGlobal) && envGlobal > 0 ? Math.max(envGlobal, 56) : 60, dailyCap),
    75
  );
  const sentTodayAlready = [...accountUsage.values()].reduce((a, b) => a + b, 0);
  if (!opts.dryRun && !opts.force && sentTodayAlready >= globalMaxToday) {
    return {
      ok: true,
      state,
      stateName: fullState,
      attempted: 0,
      sent: 0,
      followupsSent: 0,
      dryRun: 0,
      skipped: 0,
      accountsAvailable: smtpPool.length || (process.env.RESEND_API_KEY ? 1 : 0),
      reason: `global daily quota already met (${sentTodayAlready}/${globalMaxToday} sent today)`,
    };
  }
  const failedAccounts = new Set<string>();
  const rrIndex = { current: 0 };
  const base = siteUrl();

  let sent = 0;
  let followupsSent = 0;
  let dryRun = 0;

  // =========================================================================
  // PHASE 1 — WARM DAY-3 & DAY-7 FOLLOW-UPS (2-3x B2B replies & free trials!)
  // =========================================================================
  const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
  const fourDaysAgo = new Date(Date.now() - 4 * 86_400_000);
  const followupBudget = Math.min(10, Math.max(3, Math.floor(dailyCap * 0.35)));
  const dueFollowups = await db
    .select()
    .from(outreachSent)
    .where(
      and(
        eq(outreachSent.status, "sent"),
        sql`(
          (${outreachSent.followupCount} = 0 AND ${outreachSent.sentAt} < ${threeDaysAgo})
          OR
          (${outreachSent.followupCount} = 1 AND ${outreachSent.followupSentAt} IS NOT NULL AND ${outreachSent.followupSentAt} < ${fourDaysAgo})
        )`
      )
    )
    .orderBy(outreachSent.followupCount, outreachSent.sentAt)
    .limit(followupBudget);

  if (dueFollowups.length > 0) {
    const fEmails = dueFollowups.map((r) => r.email.toLowerCase());
    const alreadySub = await db
      .select({ email: subscribers.email })
      .from(subscribers)
      .where(inArray(subscribers.email, fEmails));
    const subSet = new Set(alreadySub.map((r) => r.email.toLowerCase()));

    for (const row of dueFollowups) {
      if (subSet.has(row.email.toLowerCase())) {
        // Already converted to trial/paid — mark done so we never follow up again!
        await db
          .update(outreachSent)
          .set({ followupCount: 2, followupSentAt: new Date() })
          .where(eq(outreachSent.id, row.id));
        continue;
      }

      // Never waste follow-up quota on legacy junk prospects sent before the quality filter
      if (isJunkProspect(row.company, null, row.category)) {
        await db
          .update(outreachSent)
          .set({ followupCount: 2, followupSentAt: new Date() })
          .where(eq(outreachSent.id, row.id));
        continue;
      }

      const nextTouch = row.followupCount + 1;
      const rowStateName = stateFullName(row.state);
      let barLine = `several new bars & restaurants in ${rowStateName}`;
      try {
        const parsed = row.barsJson ? (JSON.parse(row.barsJson) as string[]) : [];
        if (parsed.length >= 2) {
          barLine = `${parsed[0]} and ${parsed[1]} in ${rowStateName}`;
        } else if (parsed.length === 1) {
          barLine = `${parsed[0]} in ${rowStateName}`;
        }
      } catch {
        // fallback text
      }

      const origSubj =
        row.lastSubject || `New ${rowStateName} liquor filings`;
      const subject = origSubj.toLowerCase().startsWith("re:") ? origSubj : `Re: ${origSubj}`;
      const isFinalTouch = nextTouch >= 2;
      const founder = PUBLIC_CONFIG.founderName || "Research Desk";
      const footerLine = `${PUBLIC_CONFIG.legalName}${PUBLIC_CONFIG.postalAddress ? ` | ${PUBLIC_CONFIG.postalAddress}` : ""}`;
      const unlockUrl = `${base}/unlock?e=${encodeURIComponent(row.email.toLowerCase())}&s=${encodeURIComponent(row.state)}&c=${encodeURIComponent(row.company)}&t=${encodeURIComponent(scopedToken(row.email.toLowerCase(), "unlock"))}`;
      const cleanRowCompany = cleanCompanyName(row.company);
      const rowGreeting = extractGreeting(row.email, cleanRowCompany);
      const text = isFinalTouch
        ? [
            rowGreeting,
            ``,
            `Last quick note from me — I unlocked 3 freshly filed ${rowStateName} bar & restaurant applications (street addresses + LLC names) for ${cleanRowCompany} here:`,
            `${unlockUrl}`,
            ``,
            `(No subscription needed if you just want this month's full ${rowStateName} CSV once — or reply with your city and I'll filter it for you. Otherwise I won't bother you again.)`,
            ``,
            `Best,`,
            `${founder}`,
            `${BRAND.name}`,
            `--`,
            `Reply "no thanks" to opt out. ${footerLine}`,
          ].join("\n")
        : [
            rowGreeting,
            ``,
            `Quick bump in case this got buried — ${barLine} just filed state liquor applications in ${rowStateName} (usually 60-90 days before opening orders lock in).`,
            ``,
            `I unlocked the street addresses and LLC info for 3 new ${rowStateName} venues here (no login needed):`,
            `${unlockUrl}`,
            ``,
            `Best,`,
            `${founder}`,
            `${BRAND.name}`,
            `--`,
            `Reply "no thanks" and I won't follow up again. ${footerLine}`,
          ].join("\n");

      const res = await deliverOutreach({
        smtpPool,
        preferredAccountId: row.senderAccount,
        accountUsage,
        accountAgeDays,
        failedAccounts,
        perAccountCap,
        rrIndex,
        forceDry,
        to: row.email,
        subject,
        text,
      });

      if (res.capped) break;

      if (res.status === "sent") {
        followupsSent++;
        await db
          .update(outreachSent)
          .set({ followupCount: nextTouch, followupSentAt: new Date() })
          .where(eq(outreachSent.id, row.id));
      } else if (res.status === "dry_run") {
        dryRun++;
      }

      if (!forceDry) {
        await db
          .insert(emailLog)
          .values({
            toEmail: row.email,
            subject: `[FOLLOWUP #${nextTouch}] ${subject}`,
            status: res.status,
            detail: res.detail,
            eventCount: 1,
          })
          .catch(() => undefined);
      }
    }
  }

  // =========================================================================
  // PHASE 2 — FRESH PERSONALIZED OUTREACH WITH REAL LOCAL BAR PROOF
  // (Auto-bootstraps state filings if DB is fresh — zero manual clicks ever!)
  // =========================================================================
  const freshBudget = Math.max(3, dailyCap - followupsSent);
  const monthAgo = new Date(Date.now() - 30 * 86_400_000);
  const fetchRecentBars = async () => {
    const rows = await db
      .select({
        tradeName: events.tradeName,
        city: events.city,
        typeName: events.typeName,
        eventType: events.eventType,
      })
      .from(events)
      .where(
        and(
          eq(events.state, state),
          inArray(events.eventType, ["NEW_PENDING", "NEW_LICENSE"]),
          isNotNull(events.tradeName),
          gt(events.occurredAt, monthAgo),
          sql`${events.occurredAt} <= now() + interval '1 day'`
        )
      )
      .orderBy(
        sql`CASE WHEN ${events.eventType} = 'NEW_PENDING' THEN 0 ELSE 1 END`,
        desc(events.occurredAt)
      )
      .limit(18);
    const seenNames = new Set<string>();
    return rows
      .filter((r) => {
        const key = (r.tradeName ?? "").trim().toLowerCase();
        if (!key || seenNames.has(key)) return false;
        if (isJunkEntity(r.tradeName, null, r.typeName)) return false;
        seenNames.add(key);
        return true;
      })
      .slice(0, 6);
  };

  let recentBars = await fetchRecentBars();
  if (recentBars.length === 0) {
    // Brand-new deploy? Pull this state's official filings automatically right now!
    await runByState(state, false).catch(() => undefined);
    recentBars = await fetchRecentBars();
  }

  if (recentBars.length === 0) {
    return {
      ok: true,
      state,
      stateName: fullState,
      attempted: followupsSent,
      sent,
      followupsSent,
      dryRun,
      skipped: 0,
      accountsAvailable: smtpPool.length || (process.env.RESEND_API_KEY ? 1 : 0),
      reason: `no recent pending filings in ${fullState} yet to use as real proof`,
    };
  }

  // 100% PURE BEVERAGE & BAR-SUPPLIER TARGETING ONLY:
  // Heavily prioritize high-budget licensed Wine/Spirits/Beer Distributors & Commercial
  // Bar/Kitchen Equipment Wholesalers first (capped at 32 sites w/ 14x concurrency -> <6s scrape
  // so Vercel's 60s wall NEVER kills Phase 2 fresh sends!).
  const TARGET_CATEGORIES = ["distributor", "equipment", "brewery"];
  const candidateLimit = Math.min(32, Math.max(18, freshBudget * 3));
  const rotationSalt = `${new Date().toISOString().slice(0, 10)}-${new Date().getUTCHours()}`;

  const loadCandidates = async () => {
    const catSql = sql.join(
      TARGET_CATEGORIES.map((c) => sql`${c}`),
      sql`, `
    );
    const res = await db.execute(sql`
      SELECT id, category, osm_key AS "osmKey", name, phone, website, address, city, state, lat, lng, first_seen_at AS "firstSeenAt"
      FROM (
        SELECT p.*,
          ROW_NUMBER() OVER (
            PARTITION BY p.category
            ORDER BY md5(p.id::text || ${rotationSalt})
          ) AS rn
        FROM prospects p
        WHERE p.state = ${state}
          AND p.category IN (${catSql})
          AND p.website IS NOT NULL
          AND p.website <> ''
          AND NOT EXISTS (
            SELECT 1 FROM outreach_sent os
            WHERE lower(os.company) = lower(p.name)
              AND (
                os.status = 'bounced'
                OR (os.status = 'sent' AND os.sent_at > now() - interval '120 days')
              )
          )
      ) ranked
      WHERE (category IN ('distributor', 'equipment') AND rn <= 24)
         OR (category = 'brewery' AND rn <= 12)
      ORDER BY
        CASE category
          WHEN 'distributor' THEN 1
          WHEN 'equipment' THEN 2
          WHEN 'brewery' THEN 3
          ELSE 4
        END ASC,
        rn ASC
      LIMIT ${candidateLimit + 10}
    `);

    const raw = res.rows as (typeof prospects.$inferSelect)[];
    return raw
      .filter((c) => !isJunkProspect(c.name, c.website, c.category))
      .slice(0, candidateLimit);
  };

  let candidates = await loadCandidates();

  // Auto-harvest Official Beverage Distributors ONLY if we still have ample time budget
  const distCount = candidates.filter((c) => c.category === "distributor").length;
  if (distCount < 4 && Date.now() < hardDeadlineMs - 16_000) {
    await Promise.race([
      harvestDistributors(state, 40).catch(() => undefined),
      new Promise((r) => setTimeout(r, 5_500)),
    ]);
    candidates = await loadCandidates();
  }

  if (candidates.length === 0) {
    return {
      ok: true,
      state,
      stateName: fullState,
      attempted: followupsSent,
      sent,
      followupsSent,
      dryRun,
      skipped: 0,
      accountsAvailable: smtpPool.length || (process.env.RESEND_API_KEY ? 1 : 0),
      reason: `no website prospects in ${fullState} yet`,
    };
  }

  // Strictly bound scraping so Phase 2 ALWAYS completes well inside Vercel's 60s window!
  const foundEmails = await mapLimit(candidates, 14, (c) => {
    if (Date.now() > hardDeadlineMs - 10_000) return Promise.resolve(null);
    return findRealEmail(c.website, {
      requireBeverageContext: c.osmKey.startsWith("govdist/"),
    });
  });

  const resolvedPairs: { company: string; city: string | null; category: string; email: string }[] =
    [];
  const seenLocal = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const email = foundEmails[i]?.trim().toLowerCase();
    if (!email || seenLocal.has(email)) continue;
    seenLocal.add(email);
    resolvedPairs.push({
      company: candidates[i].name,
      city: candidates[i].city,
      category: candidates[i].category,
      email,
    });
  }

  if (!resolvedPairs.length) {
    return {
      ok: true,
      state,
      stateName: fullState,
      attempted: followupsSent,
      sent,
      followupsSent,
      dryRun,
      skipped: candidates.length,
      accountsAvailable: smtpPool.length || (process.env.RESEND_API_KEY ? 1 : 0),
      reason: "no public contact emails found on candidate websites",
    };
  }

  const emails = resolvedPairs.map((r) => r.email);
  const cooldownCutoff = new Date(Date.now() - 120 * 86_400_000);
  const [alreadySent, existingSubs] = await Promise.all([
    db
      .select({ email: outreachSent.email })
      .from(outreachSent)
      .where(
        and(
          inArray(outreachSent.email, emails),
          or(
            eq(outreachSent.status, "bounced"),
            and(eq(outreachSent.status, "sent"), gt(outreachSent.sentAt, cooldownCutoff))
          )
        )
      ),
    db
      .select({ email: subscribers.email })
      .from(subscribers)
      .where(inArray(subscribers.email, emails)),
  ]);
  const blocked = new Set([
    ...alreadySent.map((r) => r.email.toLowerCase()),
    ...existingSubs.map((r) => r.email.toLowerCase()),
  ]);

  const queue = resolvedPairs.filter((r) => !blocked.has(r.email)).slice(0, freshBudget);
  const sampleBars = recentBars.slice(0, 3);
  const sampleBarNames = sampleBars.map((b) => b.tradeName ?? "New Bar").filter(Boolean);
  const barsListText = sampleBars
    .map(
      (b) =>
        `- ${b.tradeName ?? "New Venue"} (${b.city ?? fullState}) — ${b.typeName ?? "Liquor Application"}`
    )
    .join("\n");
  const founder = PUBLIC_CONFIG.founderName || "Amrit";
  const footerLine = `${PUBLIC_CONFIG.legalName}${PUBLIC_CONFIG.postalAddress ? ` | ${PUBLIC_CONFIG.postalAddress}` : ""}`;

  for (let qi = 0; qi < queue.length; qi++) {
    if (Date.now() > hardDeadlineMs) break;
    const target = queue[qi];
    const cleanName = cleanCompanyName(target.company);
    const greeting = extractGreeting(target.email, cleanName);
    const aiOpener = await craftGroqOpener({
      company: cleanName,
      city: target.city,
      category: target.category,
      stateName: fullState,
      barNames: sampleBarNames,
    });
    const openerParagraph =
      aiOpener ||
      `Quick question — do you handle new bar & restaurant accounts in ${fullState} for ${cleanName}? Spotted 3 venues that just filed state liquor applications this week (usually 60-90 days before doors open):`;

    // Rotate natural human subject lines so Gmail never fingerprints identical bulk subjects!
    const cityLabel = target.city ?? fullState;
    const firstBar = sampleBarNames[0] ?? "new bars";
    const subjectPool = [
      `Quick question for ${cleanName}`,
      `${firstBar} + 2 new ${fullState} bar filings`,
      `New ${cityLabel} bar permits this week`,
      `${cleanName} — ${fullState} new openings`,
      `3 new ${fullState} bar applications this week`,
    ];
    const subject = subjectPool[(qi + new Date().getUTCHours()) % subjectPool.length];

    // CRITICAL 2026 DELIVERABILITY RULE: ZERO URLs / tracking query strings on Touch #1!
    // Link-free plain-text human emails from Gmail land in 90%+ Primary Inbox instead of Spam.
    // When they reply "yes", our AI Auto-Closer drops the 3 street addresses + LLCs + $49 CSV link!
    const text = [
      greeting,
      ``,
      openerParagraph,
      ``,
      barsListText,
      ``,
      `Want me to send over the street addresses and LLC owner names for these 3? Just reply "yes" (or your city if you only cover one metro) and I'll send them right over.`,
      ``,
      `Best,`,
      `${founder}`,
      `${BRAND.name}`,
      `--`,
      `Not relevant? Reply "no thanks" and I won't reach out again. ${footerLine}`,
    ].join("\n");

    const res = await deliverOutreach({
      smtpPool,
      accountUsage,
      accountAgeDays,
      failedAccounts,
      perAccountCap,
      rrIndex,
      forceDry,
      to: target.email,
      subject,
      text,
    });

    if (res.capped) break;

    if (res.status === "sent") {
      sent++;
      await db
        .insert(outreachSent)
        .values({
          email: target.email,
          company: target.company,
          state,
          category: target.category,
          status: "sent",
          senderAccount: res.senderId,
          lastSubject: subject,
          barsJson: JSON.stringify(sampleBarNames),
          followupCount: 0,
        })
        .onConflictDoUpdate({
          target: outreachSent.email,
          set: {
            company: target.company,
            state,
            category: target.category,
            status: "sent",
            senderAccount: res.senderId,
            lastSubject: subject,
            barsJson: JSON.stringify(sampleBarNames),
            followupCount: 0,
            followupSentAt: null,
            sentAt: new Date(),
          },
        });
    } else if (res.status === "dry_run") {
      dryRun++;
    }

    if (!forceDry) {
      await db
        .insert(emailLog)
        .values({
          toEmail: target.email,
          subject: `[OUTREACH] ${subject}`,
          status: res.status,
          detail: res.detail,
          eventCount: sampleBars.length,
        })
        .catch(() => undefined);
    }
  }

  if (failedAccounts.size > 0) {
    await sendTelegramOwner(
      `⚠️ Outreach SMTP Failover Notice\nSkipped unhealthy mailbox(es): ${[...failedAccounts].join(", ")}\nSystem automatically failed over to healthy accounts (${sent} fresh + ${followupsSent} follow-ups sent).`
    ).catch(() => undefined);
  }

  return {
    ok: true,
    state,
    stateName: fullState,
    attempted: queue.length + dueFollowups.length,
    sent,
    followupsSent,
    dryRun,
    skipped: candidates.length - queue.length,
    accountsAvailable: smtpPool.length || (process.env.RESEND_API_KEY ? 1 : 0),
    ...(inboxSync ? { inboxSync } : {}),
  };
}
