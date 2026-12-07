import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { emailLog } from "@/db/schema";
import { sendTelegramOwner } from "@/lib/notify";
import { LIVE_STATE_SET, stateFullName } from "@/lib/states";
import { verifyScopedToken } from "@/lib/unsubscribe";

const SCANNER_UA_RE =
  /(bot|spider|crawl|headless|phantom|selenium|puppeteer|playwright|curl|wget|python|go-http|java\/|okhttp|mimecast|barracuda|proofpoint|safelinks|microsoftoffice|urlscan|virustotal|googleimageproxy|yahoomailproxy|preview)/i;

export async function POST(req: Request) {
  try {
    const ua = req.headers.get("user-agent") ?? "";
    if (!ua || SCANNER_UA_RE.test(ua)) {
      return NextResponse.json({ ok: true, skipped: "scanner" });
    }

    const body = (await req.json().catch(() => ({}))) as {
      email?: string;
      state?: string;
      company?: string;
      token?: string;
    };

    const email = (body.email ?? "").trim().toLowerCase();
    const rawState = (body.state ?? "TX").trim().toUpperCase();
    const state = LIVE_STATE_SET.has(rawState) ? rawState : "TX";
    const company = (body.company ?? "").trim().slice(0, 90);
    const token = (body.token ?? "").trim();

    if (!email || !token || !verifyScopedToken(email, token, "unlock")) {
      return NextResponse.json({ ok: false }, { status: 403 });
    }

    await ensureSchema();
    const stateName = stateFullName(state);
    const spySubject = `[AUTO-RECEIPT] Prospect opened unlock dossier (${state})`;

    const recentPing = await db
      .select({ id: emailLog.id })
      .from(emailLog)
      .where(
        and(
          eq(emailLog.toEmail, email),
          eq(emailLog.subject, spySubject),
          sql`${emailLog.createdAt} > now() - interval '12 hours'`
        )
      )
      .limit(1)
      .catch(() => []);

    if (recentPing.length === 0) {
      await db
        .insert(emailLog)
        .values({
          toEmail: email,
          subject: spySubject,
          status: "received",
          detail: company || state,
          eventCount: 1,
        })
        .catch(() => undefined);

      await sendTelegramOwner(
        [
          `👀🔥 REAL HUMAN BUYER VIEWING UNLOCK PAGE!`,
          company ? `🏢 Company: ${company}` : "",
          `📧 Email: ${email}`,
          `📍 Territory: ${stateName} (${state})`,
          `Verified real browser session (1.5s dwell) — viewing 3 unlocked ${stateName} bar addresses right now!`,
        ]
          .filter(Boolean)
          .join("\n")
      ).catch(() => undefined);
    }

    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
