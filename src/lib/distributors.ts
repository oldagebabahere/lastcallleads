// OFFICIAL WINE, SPIRITS & BEER DISTRIBUTOR HARVESTER (Zero API Key · Lifetime Self-Refilling).
//
// Pulls real, state-licensed alcohol wholesalers, distributors, importers, wineries,
// and distilleries directly from official US state registries:
//   • Texas TABC active wholesalers/distributors/wineries/distilleries (data.texas.gov)
//   • New York SLA active wholesalers/importers/wineries/distilleries (data.ny.gov)
//   • Colorado LED active wholesalers/wineries/distilleries (data.colorado.gov)
//   • Connecticut DCP active wholesalers/wineries/manufacturers (data.ct.gov)
//   • California, Washington, Oregon, Missouri & Illinois from our live `licenses` table
//
// Resolves each distributor's official domain at $0 cost via fast parallel DNS MX verification
// (plus optional Brave Search API if BRAVE_API_KEY is ever set), then verifies beverage
// relevance before any outreach email is ever sent.
import dns from "node:dns/promises";
import { and, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { licenses, prospects } from "@/db/schema";
import { isSafePublicHost, mapLimit } from "./email-finder";
import { isJunkProspect } from "./prospects";

type RawDist = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  city: string | null;
  state: string;
};

const STOP_WORDS = new Set([
  "llc", "inc", "corp", "corporation", "company", "co", "ltd", "limited", "lp", "llp",
  "dba", "the", "and", "of", "for", "group", "holdings", "enterprises", "ventures",
  "partners", "management", "international", "usa", "us", "america", "american",
]);

const GENERIC_SINGLE_DOMAINS = new Set([
  "distributors.com", "distributor.com", "distribution.com", "wholesale.com", "wholesalers.com",
  "beverages.com", "beverage.com", "imports.com", "importer.com", "importers.com",
  "spirits.com", "liquor.com", "wine.com", "wines.com", "beer.com", "brands.com",
  "sales.com", "standardsales.com", "midstate.com", "riverstone.com", "platinumbrands.com",
  "italianshot.com", "eveenterprise.com", "tequilawine.com", "favoritewine.com",
]);

const STRICT_PARKED_RE =
  /\b(buy this domain|domain is for sale|this domain may be for sale|inquire about this domain|hugedomains|afternic|sedoparking|parkingcrew|bodis|dan\.com|godaddy\.com\/forsale|parked free|website expired|account suspended|under construction|coming soon)\b/i;

const STRICT_BEV_HTML_RE =
  /\b(wholesale|distribut(?:or|ion|ing)|beverage|wine\s*&\s*spirits|spirits|liquor|craft\s+beer|brewing|importer|on-?premise|off-?premise|hospitality|portfolio|retailers|accounts)\b/i;

function candidateDomainsForCompany(rawName: string): string[] {
  // Prefer DBA name if "LEGAL LLC DBA TRADE NAME", then strip trailing "OF TEXAS / OF NORTH TEXAS" suffixes
  const dbaPart = (rawName.split(/\bdba\b/i).pop() ?? rawName).replace(
    /\s+\b(of|in)\s+(texas|new\s+york|california|colorado|connecticut|washington|oregon|missouri|illinois|chicago|north\s+texas|south\s+texas|central\s+texas|west\s+texas|east\s+texas|austin|houston|dallas|san\s+antonio|america|north\s+america|usa|ny|tx|ca|co|ct|wa|or|mo|il)\b.*$/i,
    ""
  );
  const cleanWords = dbaPart
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 1 && !STOP_WORDS.has(w));

  if (cleanWords.length === 0) return [];
  const joined = cleanWords.join("");
  const firstThree = cleanWords.slice(0, 3).join("");
  const firstTwo = cleanWords.slice(0, 2).join("");

  const out: string[] = [];
  if (joined.length >= 6 && joined.length <= 30) out.push(`${joined}.com`);
  if (firstThree.length >= 6 && firstThree !== joined && firstThree.length <= 26) {
    out.push(`${firstThree}.com`);
  }
  if (
    firstTwo.length >= 6 &&
    firstTwo !== joined &&
    firstTwo !== firstThree &&
    firstTwo.length <= 24
  ) {
    out.push(`${firstTwo}.com`);
  }
  return Array.from(new Set(out))
    .filter((d) => !GENERIC_SINGLE_DOMAINS.has(d))
    .slice(0, 3);
}

export async function verifyDistributorHomepage(websiteUrl: string): Promise<boolean> {
  try {
    const u = new URL(/^https?:\/\//i.test(websiteUrl) ? websiteUrl : `https://${websiteUrl}`);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (GENERIC_SINGLE_DOMAINS.has(host)) return false;
    if (!(await isSafePublicHost(u.hostname))) return false;

    const res = await fetch(u.toString(), {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; LastCallLeadsBot/2.0)" },
      signal: AbortSignal.timeout(3_500),
      redirect: "follow",
      cache: "no-store",
    });
    if (!res.ok) return false;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("text/html")) return false;
    // If redirected to a parking/for-sale domain, reject!
    const finalHost = new URL(res.url).hostname.toLowerCase().replace(/^www\./, "");
    if (GENERIC_SINGLE_DOMAINS.has(finalHost)) return false;
    if (/(sedoparking|afternic|hugedomains|dan\.com|godaddy\.com|parking)/i.test(finalHost)) {
      return false;
    }

    const html = (await res.text()).slice(0, 80_000);
    const stripped = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (stripped.length < 350) return false;
    if (STRICT_PARKED_RE.test(html) || STRICT_PARKED_RE.test(stripped)) return false;
    if (!STRICT_BEV_HTML_RE.test(stripped)) return false;
    return true;
  } catch {
    return false;
  }
}

async function resolveVerifiedDomainByDns(rawName: string): Promise<string | null> {
  const candidates = candidateDomainsForCompany(rawName);
  for (const domain of candidates) {
    try {
      const mx = await Promise.race([
        dns.resolveMx(domain),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("dns_timeout")), 1500)),
      ]);
      if (!Array.isArray(mx) || mx.length === 0) continue;
      if (!(await isSafePublicHost(domain))) continue;
      const url = `https://${domain}`;
      if (await verifyDistributorHomepage(url)) {
        return url;
      }
    } catch {
      // domain does not exist, parked, or lacks beverage context — skip cleanly
    }
  }
  return null;
}

async function fetchSocrataRows(url: string): Promise<Record<string, unknown>[]> {
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; LastCallLeads/2.0)",
      },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  } catch {
    return [];
  }
}

async function pullOfficialStateDistributors(state: string): Promise<RawDist[]> {
  const st = state.toUpperCase();
  const out: RawDist[] = [];

  if (st === "TX") {
    const q = new URLSearchParams({
      $where: "primary_status='Active' AND license_type in('W','X','LX','BB','BC')",
      $order: "status_change_date DESC",
      $limit: "1200",
    });
    const rows = await fetchSocrataRows(`https://data.texas.gov/resource/7hf9-qc9f.json?${q}`);
    for (const r of rows) {
      const name = String(r.trade_name ?? r.owner ?? "").trim();
      const id = String(r.license_id ?? "").trim();
      if (!name || !id) continue;
      out.push({
        id: `tx-${id}`,
        name,
        phone: r.phone ? String(r.phone).trim() : null,
        address: r.address ? String(r.address).trim() : null,
        city: r.city ? String(r.city).trim() : null,
        state: "TX",
      });
    }
  } else if (st === "NY") {
    const q = new URLSearchParams({
      $where:
        "upper(description) like '%WHOLESAL%' OR upper(description) like '%IMPORTER%'",
      $limit: "1200",
    });
    const rows = await fetchSocrataRows(`https://data.ny.gov/resource/9s3h-dpkz.json?${q}`);
    for (const r of rows) {
      const name = String(r.dba ?? r.legalname ?? "").trim();
      const id = String(r.licensepermitid ?? "").trim();
      if (!name || !id) continue;
      out.push({
        id: `ny-${id}`,
        name,
        phone: null,
        address: r.actualaddressofpremises ? String(r.actualaddressofpremises).trim() : null,
        city: r.city ? String(r.city).trim() : null,
        state: "NY",
      });
    }
  } else if (st === "CO") {
    const q = new URLSearchParams({
      $where:
        "upper(license_type) like '%WHOLESAL%' OR upper(license_type) like '%IMPORTER%'",
      $limit: "900",
    });
    const rows = await fetchSocrataRows(`https://data.colorado.gov/resource/ier5-5ms2.json?${q}`);
    for (const r of rows) {
      const name = String(r.doing_business_as ?? r.licensee_name ?? "").trim();
      const id = String(r.license_number ?? "").trim();
      if (!name || !id) continue;
      out.push({
        id: `co-${id}`,
        name,
        phone: null,
        address: r.street_address ? String(r.street_address).trim() : null,
        city: r.city ? String(r.city).trim() : null,
        state: "CO",
      });
    }
  } else if (st === "CT") {
    const q = new URLSearchParams({
      $where: "upper(credential) like '%WHOLESAL%' OR credential like 'LIW.%'",
      $limit: "600",
    });
    const rows = await fetchSocrataRows(`https://data.ct.gov/resource/ngch-56tr.json?${q}`);
    for (const r of rows) {
      const name = String(r.dba ?? r.businessname ?? r.name ?? "").trim();
      const id = String(r.credentialid ?? r.credentialnumber ?? "").trim();
      if (!name || !id) continue;
      out.push({
        id: `ct-${id}`,
        name,
        phone: null,
        address: r.address ? String(r.address).trim() : null,
        city: r.city ? String(r.city).trim() : null,
        state: "CT",
      });
    }
  }

  // Universal supplement for CA, WA, OR, MO, IL (and all states):
  // Pull licensed wholesalers, distributors & importers already in our live `licenses` table!
  if (out.length < 250) {
    const dbRows = await db
      .select({
        key: licenses.licenseKey,
        trade: licenses.tradeName,
        owner: licenses.ownerName,
        phone: licenses.phone,
        address: licenses.address,
        city: licenses.city,
      })
      .from(licenses)
      .where(
        and(
          eq(licenses.state, st),
          or(
            ilike(licenses.typeName, "%wholesal%"),
            ilike(licenses.typeName, "%distribut%"),
            ilike(licenses.typeName, "%importer%"),
            ilike(licenses.typeName, "%rectifier%"),
            inArray(licenses.licenseType, ["09", "12", "13", "17", "18", "W", "X", "LX", "BB", "BC"])
          )
        )
      )
      .orderBy(sql`random()`)
      .limit(900);

    for (const r of dbRows) {
      const name = (r.trade ?? r.owner ?? "").trim();
      if (!name || name.length < 3) continue;
      out.push({
        id: `lic-${r.key}`,
        name,
        phone: r.phone,
        address: r.address,
        city: r.city,
        state: st,
      });
    }
  }

  // Deduplicate by normalized company name
  const seen = new Set<string>();
  return out.filter((d) => {
    const k = d.name.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!k || k.length < 3 || seen.has(k)) return false;
    if (isJunkProspect(d.name, null, "distributor")) return false;
    seen.add(k);
    return true;
  });
}

export async function harvestDistributors(
  state: string,
  maxLookups = 50
): Promise<{ ok: boolean; looked: number; found: number; added: number; error?: string }> {
  try {
    await ensureSchema();
    const st = state.toUpperCase();

    const existing = new Set(
      (
        await db
          .select({ k: prospects.osmKey })
          .from(prospects)
          .where(and(eq(prospects.state, st), eq(prospects.category, "distributor")))
      ).map((r) => r.k)
    );

    const raw = await pullOfficialStateDistributors(st);
    const unseen = raw.filter((d) => !existing.has(`govdist/${d.id}`));
    // Shuffle unseen rows so runs never stall on the first 50 unresolvable LLC names!
    for (let i = unseen.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = unseen[i];
      unseen[i] = unseen[j];
      unseen[j] = tmp;
    }
    const fresh = unseen.slice(0, Math.min(120, Math.max(10, maxLookups)));

    if (!fresh.length) {
      return { ok: true, looked: 0, found: 0, added: 0 };
    }

    // Fast parallel DNS MX + HTTP beverage homepage verification (12 concurrent)
    const resolvedSites = await mapLimit(fresh, 12, (d) => resolveVerifiedDomainByDns(d.name));

    let found = 0;
    const toInsert = [];
    for (let i = 0; i < fresh.length; i++) {
      const d = fresh[i];
      const website = resolvedSites[i];
      if (!website) continue; // Only insert distributors with a 100% HTTP-verified beverage website!
      found++;
      toInsert.push({
        category: "distributor",
        osmKey: `govdist/${d.id}`,
        name: d.name,
        phone: d.phone,
        website,
        address: d.address,
        city: d.city,
        state: st,
        lat: null,
        lng: null,
      });
    }

    let added = 0;
    for (let j = 0; j < toInsert.length; j += 200) {
      const r = await db
        .insert(prospects)
        .values(toInsert.slice(j, j + 200))
        .onConflictDoNothing()
        .returning({ id: prospects.id });
      added += r.length;
    }

    return { ok: true, looked: fresh.length, found, added };
  } catch (err) {
    return {
      ok: false,
      looked: 0,
      found: 0,
      added: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
