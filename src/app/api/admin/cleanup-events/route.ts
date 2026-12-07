// One-time cleanup: removes the bulk-imported federal (TTB) rows that an
// earlier version of the importer logged as "new license" events. They made
// the feed, the digest and the CSV look like tens of thousands of brand-new
// licenses. The licence records themselves are NOT touched (the wholesaler
// list used for distributor outreach stays).
//   /api/admin/cleanup-events?key=ADMIN_KEY           -> only counts (safe)
//   /api/admin/cleanup-events?key=ADMIN_KEY&go=1      -> deletes in batches
// If "remaining" is above 0 after a delete run, just open the link again.
import { eq, inArray, like, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { events, prospects } from "@/db/schema";
import { isAdminKey } from "@/lib/auth";
import { verifyDistributorHomepage } from "@/lib/distributors";
import { mapLimit } from "@/lib/email-finder";
import { isJunkProspect } from "@/lib/prospects";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function countTtb(): Promise<number> {
  const row = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(like(events.licenseKey, "TTB-%"));
  return Number(row[0]?.n ?? 0);
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  if (!isAdminKey(url.searchParams.get("key"))) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  await ensureSchema();

  if (url.searchParams.get("purgeBadProspects") === "1") {
    const allRows = await db
      .select({
        id: prospects.id,
        category: prospects.category,
        osmKey: prospects.osmKey,
        name: prospects.name,
        website: prospects.website,
      })
      .from(prospects)
      .limit(8000);

    const badIds: number[] = [];
    const govdistWithSite: { id: number; website: string }[] = [];
    for (const r of allRows) {
      if (isJunkProspect(r.name, r.website, r.category)) {
        badIds.push(r.id);
        continue;
      }
      if (r.osmKey.startsWith("govdist/") && r.website) {
        govdistWithSite.push({ id: r.id, website: r.website });
      }
    }

    const go = url.searchParams.get("go") === "1";
    const skipDistVerify = url.searchParams.get("skipDistVerify") === "1";
    let unverifiedDist = 0;
    if (go) {
      if (!skipDistVerify) {
        const checks = await mapLimit(govdistWithSite.slice(0, 180), 12, (d) =>
          verifyDistributorHomepage(d.website)
        );
        checks.forEach((ok, idx) => {
          if (!ok) {
            badIds.push(govdistWithSite[idx].id);
            unverifiedDist++;
          }
        });
      }
      for (let i = 0; i < badIds.length; i += 500) {
        await db.delete(prospects).where(inArray(prospects.id, badIds.slice(i, i + 500)));
      }
    }

    return Response.json({
      ok: true,
      mode: go ? "purged-bad-prospects" : "count-bad-prospects",
      junkMatched: badIds.length - unverifiedDist,
      unverifiedDistChecked: govdistWithSite.length,
      unverifiedDistDeleted: unverifiedDist,
      totalDeleted: go ? badIds.length : 0,
    });
  }

  if (url.searchParams.get("purgeRenewals") === "1") {
    const go = url.searchParams.get("go") === "1";
    const condSql = sql`
      event_type = 'NEW_LICENSE'
      AND (
        license_key LIKE 'OR-L-%'
        OR EXISTS (
          SELECT 1 FROM licenses l
          WHERE l.state = events.state
            AND l.license_key = events.license_key
            AND (
              (l.state IN ('NY', 'TX') AND (l.filed_at IS NULL OR l.filed_at < now() - interval '90 days'))
              OR (l.state = 'CT' AND l.kind = 'active' AND events.detected_at > now() - interval '14 days')
            )
        )
      )
    `;
    const countRes = await db.execute(sql`SELECT count(*)::int AS n FROM events WHERE ${condSql}`);
    const matching = Number((countRes.rows[0] as { n?: number } | undefined)?.n ?? 0);
    if (!go) {
      return Response.json({ ok: true, mode: "count-renewals", wouldDelete: matching });
    }
    const delRes = await db.execute(sql`DELETE FROM events WHERE ${condSql}`);
    return Response.json({
      ok: true,
      mode: "purged-renewals",
      deleted: delRes.rowCount ?? matching,
    });
  }

  if (url.searchParams.get("go") !== "1") {
    return Response.json({ ok: true, mode: "count-only", wouldDelete: await countTtb() });
  }

  const started = Date.now();
  let deleted = 0;
  // Batches of 5,000, stop before the time limit; re-open the link to continue.
  while (Date.now() - started < 40_000) {
    const ids = await db
      .select({ id: events.id })
      .from(events)
      .where(like(events.licenseKey, "TTB-%"))
      .limit(5000);
    if (!ids.length) break;
    await db.delete(events).where(
      inArray(
        events.id,
        ids.map((r) => r.id)
      )
    );
    deleted += ids.length;
  }
  return Response.json({ ok: true, mode: "deleted", deleted, remaining: await countTtb() });
}
