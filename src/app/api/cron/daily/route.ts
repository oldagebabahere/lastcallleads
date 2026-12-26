// DAILY SWEEP — 100% Native Vercel Hobby (60s-safe, zero GitHub Actions).
// Runs all 18 live retail feeds across our 9 verified markets in ~12-18s,
// refreshes Texas Comptroller revenue receipts, then delivers enriched morning
// beverage dossiers + trial tips + Mon/Wed/Fri social post.
import { ensureSchema } from "@/db/bootstrap";
import { cronAuthorized } from "@/lib/auth";
import {
  ALL_STATE_SOURCES,
  HEAVY_SOURCE_LABELS,
  reprobeAndHealPaused,
  runAllSources,
} from "@/lib/ingest-aggregator";
import { sweepStale } from "@/lib/pourwatch";
import { runBriefings, runDigest, runMonthlyRecaps } from "@/lib/digest";
import { runReceiptsIngest } from "@/lib/ingest-receipts";
import { runMaintenance } from "@/lib/maintenance";
import {
  buildSocialPost,
  runAnnualUpsells,
  runDbBackup,
  runExpiredTrialWinback,
  runTrialTips,
} from "@/lib/owner-tasks";
import { runAutoOutreach } from "@/lib/auto-outreach";
import { harvestProspects, todaysState } from "@/lib/prospects";
import { isAutoOutreachActive } from "@/lib/mailer";
import { sendTelegramOwner } from "@/lib/notify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  await ensureSchema();

  // 1) PourWatch staleness check across all 18 retail feeds.
  const staleBumped = await sweepStale(
    ALL_STATE_SOURCES.map((s) => s.label),
    HEAVY_SOURCE_LABELS
  ).catch(() => []);

  // 2) Pull ALL 18 retail feeds across our 9 live markets (CA included — fast 180d window!)
  //    with 5x concurrency and a strict 30s time budget so digests + outreach always complete cleanly.
  //    First immediately auto-heal/reprobe any previously paused feeds (`reprobeAll = true`)!
  const preHealed = await reprobeAndHealPaused(true).catch(() => []);
  const ingest = await runAllSources(false, {
    tier: "all",
    concurrency: 5,
    budgetMs: 30_000,
  });

  // 2.1) INSTANT INLINE SELF-HEAL: If any source failed or got paused during this sweep,
  //      immediately force-retry / catalog-heal it RIGHT NOW before moving on!
  const justFailed = ingest.results.filter((r) => !r.ok).map((r) => r.label);
  const postHealed =
    (justFailed.length > 0 || ingest.skipped.length > 0) &&
    Date.now() - started < 34_000
      ? await reprobeAndHealPaused(true, justFailed).catch(() => [])
      : [];
  const healed = [...preHealed, ...postHealed].filter((h) => h.ok);
  const healedSet = new Set(healed.map((h) => h.label));

  // 2.5) TX Comptroller monthly alcohol receipts (Tue/Thu/Sat when budget allows).
  const dow = new Date().getUTCDay();
  const receipts =
    (dow === 2 || dow === 4 || dow === 6) && Date.now() - started < 38_000
      ? await runReceiptsIngest(4000).catch((e) => ({
          ok: false,
          rowsSeen: 0,
          stored: 0,
          error: String(e),
        }))
      : { ok: true, rowsSeen: 0, stored: 0, skipped: "scheduled/budget" };

  // 3) Enriched beverage-buyer morning digests (always runs — active + live trials).
  const digest = await runDigest().catch((e) => ({
    ok: false,
    sent: 0,
    error: String(e),
  }));

  // 4) Trial retention tips + Day-21 annual prepay upsell + Mon/Wed/Fri social post.
  const trialTips =
    Date.now() - started < 50_000
      ? await runTrialTips().catch((e) => ({
          sent: 0,
          skipped: 0,
          error: String(e),
        }))
      : { sent: 0, skipped: 0, deferred: true };

  const trialWinbacks =
    Date.now() - started < 50_000
      ? await runExpiredTrialWinback().catch(() => ({ sent: 0, skipped: 0 }))
      : { sent: 0, skipped: 0 };

  const annualUpsells =
    Date.now() - started < 50_000
      ? await runAnnualUpsells().catch(() => ({ sent: 0, skipped: 0 }))
      : { sent: 0, skipped: 0 };

  let socialPost: { sent: boolean; detail: string } | null = null;
  if ((dow === 1 || dow === 3 || dow === 5) && Date.now() - started < 50_000) {
    socialPost = await buildSocialPost().catch((e) => ({
      sent: false,
      detail: String(e).slice(0, 120),
    }));
  }

  // 5.5) Zero-touch pure beverage prospect pipeline growth across all 9 live states:
  //      only distributors, commercial bar/kitchen equipment wholesalers, and distributing breweries!
  if (Date.now() - started < 36_000) {
    const harvestSt = todaysState();
    const catCycle = ["distributor", "equipment", "brewery"] as const;
    const harvestCat = catCycle[dow % catCycle.length];
    await Promise.race([
      harvestProspects(harvestSt, [harvestCat]).catch(() => undefined),
      new Promise((r) => setTimeout(r, 7_000)),
    ]);
  }

  // 6) Autonomous zero-mazdoori Pure-Beverage Outreach — Wave 1 runs right here inside
  //    the morning daily sweep (so 1:00 PM IST / 11:00 UTC ALWAYS delivers fresh outreach!),
  //    and Wave 2 runs at 14:00 UTC (/api/cron/outreach) up to the global daily safety cap!
  let autoOutreach: Awaited<ReturnType<typeof runAutoOutreach>> | null = null;
  if (isAutoOutreachActive() && Date.now() - started < 47_000) {
    autoOutreach = await runAutoOutreach({
      limit: 12,
    }).catch((e) => ({
      ok: false,
      state: "ERR",
      stateName: "Error",
      attempted: 0,
      sent: 0,
      followupsSent: 0,
      dryRun: 0,
      skipped: 0,
      accountsAvailable: 0,
      reason: String(e).slice(0, 120),
    }));
  }

  // 6.5) Monday housekeeping (briefings, DB pruning & CSV backup).
  if (dow === 1 && Date.now() - started < 53_000) {
    await runBriefings().catch(() => undefined);
    await runMaintenance().catch(() => undefined);
    if (new Date().getUTCDate() <= 7) {
      await runMonthlyRecaps().catch(() => undefined);
    }
    if (Date.now() - started < 56_000) {
      await runDbBackup().catch(() => undefined);
    }
  }

  const failedList = ingest.results.filter((r) => !r.ok && !healedSet.has(r.label));
  const failedFeeds = failedList.length;
  const okFeeds = ALL_STATE_SOURCES.length - failedFeeds;
  const failedLabelNote = failedFeeds
    ? ` [${failedList.map((f) => f.label).join(", ")} — auto-retries next sweep]`
    : "";

  // 7) Optional free phone report via Telegram Bot (no-op if not configured).
  await sendTelegramOwner(
    [
      `🍸 Last Call Leads — Daily Autopilot Report`,
      `Feeds: ${okFeeds}/${ALL_STATE_SOURCES.length} OK (${failedFeeds} failed, ${healed.length} self-healed)${failedLabelNote}`,
      `Digests sent: ${digest.sent ?? 0}`,
      autoOutreach
        ? `Beverage Outreach (${autoOutreach.stateName}): ${autoOutreach.sent} fresh + ${autoOutreach.followupsSent} follow-ups (Wave 2 at 14:00 UTC)`
        : `Beverage Outreach: Wave 2 scheduled at 14:00 UTC`,
      `Elapsed: ${Math.round((Date.now() - started) / 1000)}s`,
    ].join("\n")
  ).catch(() => undefined);

  return Response.json({
    ok: true,
    elapsedMs: Date.now() - started,
    ranAt: new Date().toISOString(),
    staleBumped,
    healedCount: healed.length,
    ingest: {
      total: ALL_STATE_SOURCES.length,
      ok: okFeeds,
      failed: failedFeeds,
      skipped: ingest.skipped,
      deferred: ingest.deferred,
    },
    receipts: {
      ok: receipts.ok,
      rowsSeen: receipts.rowsSeen,
      stored: receipts.stored ?? 0,
    },
    digest: { ok: digest.ok, sent: digest.sent ?? 0 },
    trialTips,
    trialWinbacks,
    annualUpsells,
    ...(socialPost ? { socialPost } : {}),
    ...(autoOutreach ? { autoOutreach } : {}),
  });
}
