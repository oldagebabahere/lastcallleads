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
import { buildSocialPost, runAnnualUpsells, runDbBackup, runTrialTips } from "@/lib/owner-tasks";
import { harvestProspects, todaysState } from "@/lib/prospects";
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
  //    with 5x concurrency and a strict 34s time budget so digests always complete cleanly.
  const ingest = await runAllSources(false, {
    tier: "all",
    concurrency: 5,
    budgetMs: 34_000,
  });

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

  // 5) Automatic PourWatch self-healing (re-probes paused feeds every 12h + Socrata catalog replacement!)
  const healed =
    Date.now() - started < 44_000
      ? await reprobeAndHealPaused(false).catch(() => [])
      : [];

  // 5.5) Zero-touch pure beverage prospect pipeline growth across all 9 live states:
  //      only distributors, commercial bar/kitchen equipment wholesalers, and distributing breweries!
  if (Date.now() - started < 44_000) {
    const harvestSt = todaysState();
    const catCycle = ["distributor", "equipment", "brewery"] as const;
    const harvestCat = catCycle[dow % catCycle.length];
    await Promise.race([
      harvestProspects(harvestSt, [harvestCat]).catch(() => undefined),
      new Promise((r) => setTimeout(r, 11_000)),
    ]);
  }

  // 6) Monday housekeeping (briefings, DB pruning & CSV backup; outreach runs daily at 14:00 UTC in /api/cron/outreach!).
  if (dow === 1 && Date.now() - started < 52_000) {
    await runBriefings().catch(() => undefined);
    await runMaintenance().catch(() => undefined);
    if (new Date().getUTCDate() <= 7) {
      await runMonthlyRecaps().catch(() => undefined);
    }
    if (Date.now() - started < 55_000) {
      await runDbBackup().catch(() => undefined);
    }
  }

  const okFeeds = ingest.results.filter((r) => r.ok).length;
  const failedList = ingest.results.filter((r) => !r.ok);
  const failedFeeds = failedList.length;
  const failedLabelNote = failedFeeds
    ? ` [${failedList.map((f) => f.label).join(", ")} — auto-retries next sweep]`
    : "";

  // 7) Optional free phone report via Telegram Bot (no-op if not configured).
  await sendTelegramOwner(
    [
      `🍸 Last Call Leads — Daily Autopilot Report`,
      `Feeds: ${okFeeds}/${ALL_STATE_SOURCES.length} OK (${failedFeeds} failed, ${healed.length} self-healed)${failedLabelNote}`,
      `Digests sent: ${digest.sent ?? 0}`,
      `Beverage Outreach: scheduled for 14:00 UTC (9:00 AM EST inbox window)`,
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
    annualUpsells,
    ...(socialPost ? { socialPost } : {}),
  });
}
