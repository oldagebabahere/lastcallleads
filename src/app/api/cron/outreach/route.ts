// Dedicated daily 14:00 UTC (9:00 AM EST / 8:00 AM CST) Autonomous Beverage Outreach Cron.
// Runs in its own clean 60-second Vercel execution window at peak US distributor inbox hours
// so feed ingestion never starves daily B2B customer acquisition!
import { cronAuthorized } from "@/lib/auth";
import { runAutoOutreach } from "@/lib/auto-outreach";
import { sendTelegramOwner } from "@/lib/notify";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (!cronAuthorized(req)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const url = new URL(req.url);
  if (url.searchParams.get("onlyWarmup") === "1") {
    return Response.json({
      ok: true,
      ranAt: new Date().toISOString(),
      disabled: true,
      reason: "Peer warm-up emails disabled",
    });
  }
  const state = url.searchParams.get("state") ?? undefined;
  // Ensure every scheduled wave sends a solid batch (floor 12, default 20) up to the safe 60/day global ceiling!
  const parsedLimit = Number(url.searchParams.get("limit") ?? 20) || 20;
  const limit = Math.max(12, Math.min(35, parsedLimit));
  const dryRun = url.searchParams.get("dry") === "1";

  const report = await runAutoOutreach({ state, limit, dryRun });

  if (!dryRun && (report.sent > 0 || report.followupsSent > 0)) {
    await sendTelegramOwner(
      [
        `🥃 Beverage Outreach Autopilot (${report.stateName})`,
        `Fresh beverage suppliers emailed: ${report.sent}`,
        `Day-3 / Day-7 follow-ups sent: ${report.followupsSent}`,
        report.inboxSync?.autoClosed
          ? `🤖 Hot replies auto-closed into trials: ${report.inboxSync.autoClosed}`
          : "",
        report.inboxSync?.bouncesStopped
          ? `🛡️ Dead bounces suppressed: ${report.inboxSync.bouncesStopped}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    ).catch(() => undefined);
  }

  return Response.json({ ranAt: new Date().toISOString(), ...report });
}
