"use client";

import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";

type SniperBar = {
  state: string;
  name: string;
  city: string;
};

const TARGET_SEARCHES: {
  state: string;
  stateLabel: string;
  role: string;
  query: string;
}[] = [
  {
    state: "TX",
    stateLabel: "Texas",
    role: "Wine & Spirits Territory Reps (TX)",
    query: '"Territory Manager" OR "On-Premise Sales" ("Southern Glazer" OR "RNDC" OR "Republic National" OR "Specs" OR "Spirits" OR "Wine") Texas',
  },
  {
    state: "TX",
    stateLabel: "Texas",
    role: "Toast / SpotOn POS Reps (TX)",
    query: '"Account Executive" ("Toast" OR "SpotOn" OR "TouchBistro" OR "SkyTab") Texas',
  },
  {
    state: "NY",
    stateLabel: "New York",
    role: "Wine & Spirits Sales Reps (NY)",
    query: '"Sales Representative" OR "Territory Manager" ("Empire Merchants" OR "Southern Glazer" OR "Skurnik" OR "Bowler" OR "Wine" OR "Spirits") "New York"',
  },
  {
    state: "CA",
    stateLabel: "California",
    role: "Beverage & Craft Beer Reps (CA)",
    query: '"Territory Manager" OR "Account Executive" ("Reyes" OR "Southern Glazer" OR "Breakthru" OR "RNDC" OR "Brewing") California',
  },
  {
    state: "TX",
    stateLabel: "Texas",
    role: "Hospitality & Liquor Insurance (TX)",
    query: '"Commercial Insurance" ("Restaurant" OR "Hospitality" OR "Bar" OR "Liquor") Texas',
  },
  {
    state: "NY",
    stateLabel: "New York",
    role: "Toast / Restaurant POS Reps (NY)",
    query: '"Account Executive" ("Toast" OR "SpotOn") "New York"',
  },
];

export default function LinkedInSniper({ liveBars }: { liveBars: SniperBar[] }) {
  const [selectedState, setSelectedState] = useState<"TX" | "NY" | "CA">("TX");
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const stateName =
    selectedState === "TX" ? "Texas" : selectedState === "NY" ? "New York" : "California";
  const barsForState = liveBars.filter((b) => b.state === selectedState);
  const b1 = barsForState[0]
    ? `${barsForState[0].name} (${barsForState[0].city})`
    : `2 new bars in ${stateName}`;
  const b2 = barsForState[1] ? ` & ${barsForState[1].name} (${barsForState[1].city})` : "";

  const notes = [
    {
      title: "Connection Note (<280 chars — Safe for 10–15/day)",
      text: `Hey — saw you cover ${stateName} hospitality accounts. ${b1}${b2} just filed new ${stateName} liquor applications (60-90d pre-opening). Happy to send you their street addresses & LLCs free if helpful for your route!`,
    },
    {
      title: "Reply When They Accept / Say Yes",
      text: `Awesome — just turned on a free 7-day ${stateName} morning alert for you (no card needed) or you can grab all fresh ${stateName} bar addresses + Google Maps routes directly here: https://lastcallleads.com/?state=${selectedState}#pricing — let me know which cities/ZIPs you cover!`,
    },
  ];

  async function copyText(txt: string, idx: number) {
    try {
      await navigator.clipboard.writeText(txt);
      setCopiedIdx(idx);
      window.setTimeout(() => setCopiedIdx(null), 2000);
    } catch {
      // clipboard blocked
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-cream/80">
        <strong className="text-amber">Safe Zero-Ban Playbook (10 mins/day):</strong> Click a buyer
        group below, then ONLY click <strong>Connect → Add a note</strong> on people whose{" "}
        <strong>Current Company</strong> is a real restaurant/beverage supplier (e.g.{" "}
        <span className="text-cream">Toast, SpotOn, Southern Glazer&apos;s, RNDC, Reyes, Sysco</span>{" "}
        — skip unrelated HR/software reps like Workday!). Send <strong>10–15/day</strong> for a
        20–30% reply rate.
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
            {st === "TX" ? "Texas Pitch" : st === "NY" ? "New York Pitch" : "California Pitch"}
          </button>
        ))}
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {TARGET_SEARCHES.map((t) => {
          const url = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(t.query)}`;
          return (
            <a
              key={t.role}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-between gap-2 rounded-xl border border-line bg-ink px-3.5 py-3 text-xs text-cream transition-colors hover:border-amber/60 hover:text-amber"
            >
              <span className="font-medium">{t.role}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-amber" />
            </a>
          );
        })}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        {notes.map((n, idx) => (
          <div key={n.title} className="rounded-xl border border-line bg-ink/80 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-bold tracking-[0.14em] text-amber">
                {n.title.toUpperCase()}
              </span>
              <button
                type="button"
                onClick={() => void copyText(n.text, idx)}
                className="inline-flex items-center gap-1 rounded-md border border-amber/50 bg-amber/15 px-2.5 py-1 font-mono text-[10px] font-semibold text-amber hover:bg-amber hover:text-[#140b0e]"
              >
                {copiedIdx === idx ? (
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
            <p className="mt-2.5 text-xs leading-relaxed text-cream/90">{n.text}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
