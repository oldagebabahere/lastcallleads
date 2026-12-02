import { db } from "@/db";
import { emailLog, sourceHealth } from "@/db/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { cronAuthorized } from "@/lib/auth";
import { dodoConfigured } from "@/lib/dodo";
import { syncInboundRepliesToTelegram } from "@/lib/imap-inbox-sync";
import { ALL_STATE_SOURCES } from "@/lib/ingest-aggregator";
import {
  getOutreachSmtpAccounts,
  isAutoOutreachActive,
  isMailTransportConfigured,
} from "@/lib/mailer";
import { PUBLIC_CONFIG } from "@/lib/public-config";
import { getGenuineNewFilingsByState } from "@/lib/real-stats";

export const dynamic = "force-dynamic";

const INBOX_THROTTLE_MARKER = "imap-poll-throttle@lastcallleads.internal";
const INBOX_MIN_INTERVAL_MS = 30 * 60_000; // At most once every 30 mins to protect Vercel Fluid CPU!

let cachedSnapshot: {
  at: number;
  pausedSources: number;
  lastIngestHoursAgo: number | null;
  filings7dTotal: number;
  filings7dByState: Record<string, number>;
} | null = null;

export async function GET(req: Request) {
  let dbOk = false;
  let pausedSources = 0;
  let lastIngestHoursAgo: number | null = null;
  let filings7dTotal = 0;
  let filings7dByState: Record<string, number> = {};
  const activeLabels = ALL_STATE_SOURCES.map((s) => s.label);
  const now = Date.now();

  try {
    if (cachedSnapshot && now - cachedSnapshot.at < 5 * 60_000) {
      dbOk = true;
      pausedSources = cachedSnapshot.pausedSources;
      lastIngestHoursAgo = cachedSnapshot.lastIngestHoursAgo;
      filings7dTotal = cachedSnapshot.filings7dTotal;
      filings7dByState = cachedSnapshot.filings7dByState;
    } else {
      await db.execute(sql`select 1`);
      dbOk = true;
      const [pausedRow, latestRow, weekMap] = await Promise.all([
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(sourceHealth)
          .where(
            and(
              eq(sourceHealth.status, "paused"),
              inArray(sourceHealth.source, activeLabels)
            )
          )
          .catch(() => [{ n: 0 }]),
        db
          .select({ lastOk: sql<Date | string | null>`max(${sourceHealth.lastOkAt})` })
          .from(sourceHealth)
          .where(inArray(sourceHealth.source, activeLabels))
          .catch(() => [{ lastOk: null }]),
        getGenuineNewFilingsByState(7).catch(() => new Map<string, number>()),
      ]);
      pausedSources = pausedRow[0]?.n ?? 0;
      if (latestRow[0]?.lastOk) {
        lastIngestHoursAgo = Math.max(
          0,
          Math.round((now - new Date(latestRow[0].lastOk).getTime()) / 3_600_000)
        );
      }
      filings7dByState = Object.fromEntries(weekMap.entries());
      filings7dTotal = [...weekMap.values()].reduce((a, b) => a + b, 0);
      cachedSnapshot = {
        at: now,
        pausedSources,
        lastIngestHoursAgo,
        filings7dTotal,
        filings7dByState,
      };
    }
  } catch {
    dbOk = false;
  }

  const mailReady = isMailTransportConfigured();
  const outreachAccounts =
    getOutreachSmtpAccounts().length + (process.env.RESEND_API_KEY?.trim() ? 1 : 0);
  const missing: string[] = [];
  if (!dbOk) missing.push("DATABASE_URL");
  if (!mailReady) missing.push("RESEND_API_KEY or SMTP_USER+SMTP_PASS");
  if (!PUBLIC_CONFIG.postalAddress) missing.push("NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS");

  // Guarded IMAP sync: even if an external watchdog pings /api/health every 5 minutes,
  // only open Gmail IMAP sockets at most ONCE every 30 minutes to save 85%+ Vercel Fluid CPU!
  let inboxSync: unknown = null;
  if (dbOk && cronAuthorized(req)) {
    const lastPoll = await db
      .select({ id: emailLog.id, at: emailLog.createdAt })
      .from(emailLog)
      .where(eq(emailLog.toEmail, INBOX_THROTTLE_MARKER))
      .orderBy(desc(emailLog.id))
      .limit(1)
      .catch(() => []);
    const lastMs = lastPoll[0]?.at ? new Date(lastPoll[0].at).getTime() : 0;
    if (now - lastMs >= INBOX_MIN_INTERVAL_MS) {
      if (lastPoll[0]?.id) {
        await db
          .update(emailLog)
          .set({ createdAt: new Date() })
          .where(eq(emailLog.id, lastPoll[0].id))
          .catch(() => undefined);
      } else {
        await db
          .insert(emailLog)
          .values({
            toEmail: INBOX_THROTTLE_MARKER,
            subject: "[AUTO-RECEIPT] IMAP poll checkpoint",
            status: "received",
            detail: "throttle",
            eventCount: 0,
          })
          .catch(() => undefined);
      }
      inboxSync = await syncInboundRepliesToTelegram().catch(() => null);
    } else {
      inboxSync = { throttled: true, nextInMin: Math.ceil((INBOX_MIN_INTERVAL_MS - (now - lastMs)) / 60_000) };
    }
  }

  const status = dbOk ? 200 : 500;
  return Response.json(
    {
      ok: dbOk,
      db: dbOk ? "connected" : "error",
      mailReady,
      mailMode: process.env.RESEND_API_KEY?.trim()
        ? process.env.SMTP_USER?.trim()
          ? "resend+smtp_failover"
          : "resend"
        : process.env.SMTP_USER?.trim()
          ? "smtp"
          : "dry_run",
      dodoReady: dodoConfigured(),
      pausedSources,
      lastIngestHoursAgo,
      filings7dTotal,
      filings7dByState,
      outreachActive: isAutoOutreachActive(),
      outreachAccounts,
      telegramReady: Boolean(
        process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim()
      ),
      linkedinReady: Boolean(process.env.LINKEDIN_ACCESS_TOKEN?.trim()),
      ...(inboxSync ? { inboxSync } : {}),
      missingRecommended: missing,
    },
    { status }
  );
}
