import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { ensureSchema } from "@/db/bootstrap";
import { emailLog, outreachSent } from "@/db/schema";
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
      humanGesture?: boolean;
    };

    if (body.humanGesture !== true) {
      return NextResponse.json({ ok: true, skipped: "no_gesture" });
    }

    const email = (body.email ?? "").trim().toLowerCase();
    const rawState = (body.state ?? "TX").trim().toUpperCase();
    const state = LIVE_STATE_SET.has(rawState) ? rawState : "TX";
    const company = (body.company ?? "").trim().slice(0, 90);
    const token = (body.token ?? "").trim();

    if (!email || !token || !verifyScopedToken(email, token, "unlock")) {
      return NextResponse.json({ ok: false }, { status: 403 });
    }

    await ensureSchema();

    // Enterprise mail firewalls (Microsoft 365 SafeLinks / Proofpoint / Mimecast) detonate
    // links inside a cloud Chrome container 10-90 seconds after SMTP delivery before placing
    // the message into the recipient's inbox. Ignore scans within 2 minutes of send!
    const justSent = await db
      .select({ id: outreachSent.id })
      .from(outreachSent)
      .where(
        and(
          eq(outreachSent.email, email),
          sql`(${outreachSent.sentAt} > now() - interval '2 minutes' OR ${outreachSent.followupSentAt} > now() - interval '2 minutes')`
        )
      )
      .limit(1)
      .catch(() => []);

    if (justSent.length > 0) {
      return NextResponse.json({ ok: true, skipped: "gateway_detonation" });
    }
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
          `Verified physical scroll/cursor interaction — reading 3 unlocked ${stateName} bar addresses right now!`,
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
