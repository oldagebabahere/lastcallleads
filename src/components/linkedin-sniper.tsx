"use client";

import { useState } from "react";
import { Check, CheckCircle2, Copy, ExternalLink, Phone } from "lucide-react";

export type SniperBar = {
  state: string;
  name: string;
  city: string;
};

export type DirectBuyerLead = {
  id: number;
  name: string;
  category: string;
  website: string;
  phone: string | null;
  city: string | null;
  state: string;
};

function shortHost(url: string): string {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`)
      .hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

export default function LinkedInSniper({
  liveBars,
  directBuyers = [],
  adminKey = "",
}: {
  liveBars: SniperBar[];
  directBuyers?: DirectBuyerLead[];
  adminKey?: string;
}) {
  const [selectedState, setSelectedState] = useState<"TX" | "NY" | "CA">("TX");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [doneIds, setDoneIds] = useState<number[]>([]);
  const [savingId, setSavingId] = useState<number | null>(null);

  const stateName =
    selectedState === "TX" ? "Texas" : selectedState === "NY" ? "New York" : "California";
  const barsForState = liveBars.filter((b) => b.state === selectedState);
  const b1 = barsForState[0]
    ? `${barsForState[0].name} (${barsForState[0].city})`
    : `2 newly filed bars in ${stateName}`;
  const b2 = barsForState[1] ? ` and ${barsForState[1].name} (${barsForState[1].city})` : "";

  const contactFormPitch = `Hi team — quick heads-up for your ${stateName} sales rep: ${b1}${b2} just filed official ${stateName} liquor license applications (60-90 days before opening night, before suppliers, insurance, or POS are chosen). You can view a free live sample dossier with street addresses & LLCs at https://lastcallleads.com/sample — happy to send 3 free local leads in your exact city if helpful!`;

  const redditPostPitch = `I built a script that checks official state liquor-license portals (TABC, NY SLA, CA ABC, etc.) every morning for brand-new bar & restaurant applications 60-90 days before they open. Happy to drop 5 free newly-filed bar addresses + LLCs for anyone selling POS, alcohol, foodservice, or commercial insurance — comment your city/state and I'll reply with them free.`;

  const doneSet = new Set(doneIds);
  const remainingInState = directBuyers.filter(
    (b) => b.state === selectedState && !doneSet.has(b.id)
  );
  const visibleBuyers = remainingInState.slice(0, 9);

  async function copyText(txt: string, key: string) {
    try {
      await navigator.clipboard.writeText(txt);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // clipboard blocked
    }
  }

  async function markSent(b: DirectBuyerLead) {
    if (savingId === b.id) return;
    setSavingId(b.id);
    setDoneIds((prev) => [...prev, b.id]);
    if (adminKey) {
      await fetch(`/api/admin/customers?key=${encodeURIComponent(adminKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_manual_outreach",
          company: b.name,
          state: b.state,
          category: b.category,
          website: shortHost(b.website),
        }),
      }).catch(() => undefined);
    }
    setSavingId(null);
  }

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-cream/85">
        <strong className="text-leaf">100% Real Verified Websites (0% Parked Domains!):</strong>{" "}
        Open any {stateName} company below → click their <strong>Contact Us</strong> page → paste
        the pitch → tap <strong className="text-amber">MARK DONE ✓</strong> and a brand-new
        company slides in immediately! (Done companies also auto-rotate out daily.)
      </p>

      <div className="flex flex-wrap gap-2">
        {(["TX", "NY", "CA"] as const).map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setSelectedState(st)}
            className={`rounded-lg border px-3.5 py-1.5 font-mono text-xs font-semibold transition-colors ${
              selectedState === st
                ? "border-amber bg-amber text-[#140b0e]"
                : "border-line bg-ink text-cream/80 hover:border-amber/50"
            }`}
          >
            {st === "TX" ? "Texas Buyers" : st === "NY" ? "New York Buyers" : "California Buyers"}
          </button>
        ))}
      </div>

      {/* Copyable Scripts */}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-line bg-ink/80 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] font-bold tracking-[0.14em] text-amber">
              1. WEBSITE &ldquo;CONTACT US&rdquo; FORM PITCH (100% INBOX · ZERO BAN)
            </span>
            <button
              type="button"
              onClick={() => void copyText(contactFormPitch, "form")}
              className="inline-flex items-center gap-1 rounded-md border border-amber/50 bg-amber/15 px-2.5 py-1 font-mono text-[10px] font-semibold text-amber hover:bg-amber hover:text-[#140b0e]"
            >
              {copiedKey === "form" ? (
                <>
                  <Check className="h-3 w-3" /> COPIED
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" /> COPY
                </>
              )}
            </button>
          </div>
          <p className="mt-2.5 text-xs leading-relaxed text-cream/90">{contactFormPitch}</p>
        </div>

        <div className="rounded-xl border border-line bg-ink/80 p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[10px] font-bold tracking-[0.14em] text-leaf">
              2. REDDIT / FB GROUP VALUE POST (r/sales · r/InsurancePros — NO LINK!)
            </span>
            <button
              type="button"
              onClick={() => void copyText(redditPostPitch, "reddit")}
              className="inline-flex items-center gap-1 rounded-md border border-leaf/50 bg-leaf/15 px-2.5 py-1 font-mono text-[10px] font-semibold text-leaf hover:bg-leaf hover:text-[#06231a]"
            >
              {copiedKey === "reddit" ? (
                <>
                  <Check className="h-3 w-3" /> COPIED
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" /> COPY
                </>
              )}
            </button>
          </div>
          <p className="mt-2.5 text-xs leading-relaxed text-cream/90">{redditPostPitch}</p>
        </div>
      </div>

      {/* Live Uncontacted High-Ticket Buyers from DB */}
      {visibleBuyers.length > 0 ? (
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="font-mono text-[10px] font-semibold tracking-[0.16em] text-smoke">
              UNCONTACTED {stateName.toUpperCase()} BUYERS ({remainingInState.length} QUEUED ·{" "}
              {doneIds.length} DONE TODAY):
            </p>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {visibleBuyers.map((b) => {
              const href = /^https?:\/\//i.test(b.website) ? b.website : `https://${b.website}`;
              const host = shortHost(b.website);
              return (
                <div
                  key={b.id}
                  className="flex flex-col justify-between gap-2 rounded-xl border border-line bg-ink px-3.5 py-3 text-xs"
                >
                  <div>
                    <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-amber">
                      {b.category} · {b.city ?? b.state}
                    </span>
                    <p className="mt-0.5 truncate font-medium text-cream" title={b.name}>
                      {b.name}
                    </p>
                    <p className="mt-0.5 truncate font-mono text-[10px] text-smoke">{host}</p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-2">
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-leaf hover:underline"
                    >
                      OPEN SITE <ExternalLink className="h-3 w-3" />
                    </a>
                    <div className="flex items-center gap-2">
                      {b.phone && (
                        <span
                          className="hidden items-center gap-1 font-mono text-[10px] text-faint sm:inline-flex"
                          title={b.phone}
                        >
                          <Phone className="h-2.5 w-2.5" />
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void markSent(b)}
                        className="inline-flex items-center gap-1 rounded border border-amber/40 bg-amber/10 px-2 py-0.5 font-mono text-[9px] font-semibold text-amber hover:bg-amber hover:text-[#140b0e]"
                        title="Remove from list & swap in next company"
                      >
                        <CheckCircle2 className="h-2.5 w-2.5" /> MARK DONE
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <p className="rounded-lg border border-line bg-ink/70 px-4 py-3 font-mono text-xs text-smoke">
          All queued {stateName} buyers in this batch are marked done! Switch states above or
          refresh after the daily sweep for fresh companies.
        </p>
      )}
    </div>
  );
}
