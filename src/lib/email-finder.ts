// Finds a REAL contact email on a company's own website (mailto: links or
// visible text on home/contact pages). Includes strict SSRF guards against
// private/loopback/metadata addresses.
import dns from "node:dns/promises";
import net from "node:net";

const PAGES = ["", "/contact", "/wholesale", "/contact-us"];
const BAD_LOCAL =
  /^(no-?reply|donotreply|do-not-reply|example|test|sentry|wixpress|webmaster|postmaster|hostmaster|sysadmin|webadmin|admin|root|abuse|privacy|unsubscribe|mailer-daemon|phishing|spam|security|fraud|report|reports|legal|compliance|hr|careers|jobs|recruiting|press|media|billing|accounting|noc|dmca|copyright|ethics|whistleblower|investor|investors|ir|claims|complaints|optout|opt-out|support-?abuse|admin-?abuse|customerservice|customer-?service|agencyservices|clientservice|clientsupport|helpdesk|supportdesk|escrow|closing|closings|title|underwriting|policy|policies|auto|claimsdept|accessibility|ada|loyalty|rewards|beergarden|taproom|tastingroom|tasting|reservations?|booking|bookings|events?|privateevents?|banquets?|catering|weddings?|tours?|merch|merchandise|giftshop|club|wineclub|mugclub|donations?|charity|volunteer|feedback)$/i;

const PARKED_OR_DEAD_SITE_RE =
  /\b(domain is for sale|buy this domain|this domain may be for sale|hugedomains|afternic|sedoparking|dan\.com|godaddy\.com\/forsale|parked free|website expired|account suspended|permanently closed|we have closed our doors)\b/i;
const TOP_BUYER_LOCAL =
  /^(sales|wholesale|distribution|distributor|commercial|hospitality|quotes?|newbusiness|partnerships|orders|trade|accounts|onpremise|offpremise)$/i;
const GOOD_LOCAL =
  /^(contact|info|office|hello|inquiries|inquiry|team)$/i;

const mxCache = new Map<string, boolean>();

async function domainHasMx(domain: string): Promise<boolean> {
  const clean = domain.trim().toLowerCase();
  const cached = mxCache.get(clean);
  if (cached !== undefined) return cached;
  try {
    const mx = await Promise.race([
      dns.resolveMx(clean),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("mx_timeout")), 2_000)),
    ]);
    const ok = Array.isArray(mx) && mx.length > 0 && mx.some((r) => Boolean(r.exchange?.trim()));
    mxCache.set(clean, ok);
    return ok;
  } catch {
    mxCache.set(clean, false);
    return false;
  }
}

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true; // cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (
      lower === "::1" ||
      lower === "::" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe80") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:169.254.") ||
      lower.startsWith("::ffff:192.168.")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function isSafePublicHost(hostname: string): Promise<boolean> {
  const lower = hostname.toLowerCase();
  if (
    !lower ||
    lower === "localhost" ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".localhost") ||
    !lower.includes(".")
  ) {
    return false;
  }
  if (net.isIP(lower)) {
    return !isPrivateIp(lower);
  }
  try {
    const addrs = await dns.lookup(lower, { all: true });
    if (!addrs.length) return false;
    return addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

function originOf(site: string): { origin: string; host: string; rawHost: string } | null {
  try {
    const u = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return {
      origin: u.origin,
      rawHost: u.hostname.toLowerCase(),
      host: u.hostname.toLowerCase().replace(/^www\./, ""),
    };
  } catch {
    return null;
  }
}

async function getText(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; LastCallLeadsBot/2.0)" },
      signal: AbortSignal.timeout(2_500),
      redirect: "manual",
      cache: "no-store",
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return "";
      const next = new URL(loc, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") return "";
      if (!(await isSafePublicHost(next.hostname))) return "";
      const res2 = await fetch(next.toString(), {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; LastCallLeadsBot/2.0)" },
        signal: AbortSignal.timeout(2_500),
        redirect: "manual",
        cache: "no-store",
      });
      if (!res2.ok) return "";
      const type2 = res2.headers.get("content-type") ?? "";
      if (!type2.includes("text/html") && !type2.includes("text/plain")) return "";
      return (await res2.text()).slice(0, 300_000);
    }
    if (!res.ok) return "";
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("text/html") && !type.includes("text/plain")) return "";
    return (await res.text()).slice(0, 300_000);
  } catch {
    return "";
  }
}

function sameCompany(emailDomain: string, host: string): boolean {
  const d = emailDomain.toLowerCase();
  return d === host || d.endsWith(`.${host}`) || host.endsWith(`.${d}`);
}

const BEVERAGE_CONTEXT_RE =
  /\b(wine|wines|winery|vineyard|spirits?|liquor|beer|brew|brewery|brewing|distill|distillery|cidery|cider|beverage|wholesale|distribut|importer|hospitality|cellar|taproom|mead|cocktails?|alcohol|bar|restaurant|tasting)\b/i;

export async function findRealEmail(
  site: string | null,
  opts: { requireBeverageContext?: boolean } = {}
): Promise<string | null> {
  if (!site) return null;
  const o = originOf(site);
  if (!o) return null;
  if (!(await isSafePublicHost(o.rawHost))) return null;

  const found = new Map<string, number>();
  let sawBeverageContext = !opts.requireBeverageContext;
  for (const path of PAGES) {
    const html = (await getText(o.origin + path))
      .replace(/&#64;|&commat;|%40/gi, "@")
      .replace(/%20/gi, " ")
      .replace(/\s*\[at\]\s*/gi, "@");
    if (!html) continue;
    if (PARKED_OR_DEAD_SITE_RE.test(html.slice(0, 25_000))) {
      return null;
    }
    if (!sawBeverageContext && BEVERAGE_CONTEXT_RE.test(html)) {
      sawBeverageContext = true;
    }
    const re = /[a-z0-9._+-]{1,64}@[a-z0-9.-]+\.[a-z]{2,}/gi;
    for (const m of html.matchAll(re)) {
      const email = m[0].toLowerCase().replace(/^mailto:/, "").trim();
      const [local, domain] = email.split("@");
      if (!local || !domain) continue;
      if (/^20[a-z]/.test(local) && domain.includes(".")) continue;
      if (/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(domain)) continue;
      if (BAD_LOCAL.test(local)) continue;
      if (!sameCompany(domain, o.host)) continue;
      const isGeneric = GOOD_LOCAL.test(local);
      const isNamedHuman =
        !isGeneric &&
        /^[a-z]{2,14}([._-][a-z]{2,14})?$/.test(local) &&
        local.length >= 3 &&
        local.length <= 24;
      const score = TOP_BUYER_LOCAL.test(local)
        ? 4
        : isNamedHuman
          ? 3
          : isGeneric
            ? 1
            : 2;
      found.set(email, Math.max(found.get(email) ?? 0, score));
    }
    // Fast exit: stop after homepage if we already hit a sales@/named rep (score >= 3),
    // or stop after any subpage (/contact, /wholesale) once any valid email is found!
    if (sawBeverageContext && ([...found.values()].some((v) => v >= 3) || (path !== "" && found.size > 0))) {
      break;
    }
  }
  if (!found.size || !sawBeverageContext) return null;
  const ranked = [...found.entries()].sort((a, b) => b[1] - a[1]);
  for (const [email] of ranked) {
    const domain = email.split("@")[1];
    if (domain && (await domainHasMx(domain))) {
      return email;
    }
  }
  return null;
}

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    })
  );
  return out;
}
