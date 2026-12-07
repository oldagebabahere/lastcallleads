"use client";

import { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, LoaderCircle } from "lucide-react";

export default function OneClickTrialButton({
  email,
  stateCode,
  stateName,
  token,
  company,
}: {
  email: string;
  stateCode: string;
  stateName: string;
  token?: string;
  company?: string;
}) {
  const [phase, setPhase] = useState<"idle" | "loading" | "checkout" | "done" | "error">("idle");
  const [msg, setMsg] = useState("");

  useEffect(() => {
    if (!token) return;
    if (typeof navigator !== "undefined" && navigator.webdriver) return;
    const timer = window.setTimeout(() => {
      void fetch("/api/unlock-ping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          state: stateCode,
          company: company ?? "",
          token,
        }),
      }).catch(() => undefined);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [email, stateCode, company, token]);

  async function activate(mode: "trial" | "pack" | "solo" = "trial") {
    if (phase === "loading" || phase === "checkout") return;
    const immediateCheckout = mode !== "trial";
    setPhase(immediateCheckout ? "checkout" : "loading");
    setMsg("");
    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          states: [stateCode],
          plan: mode === "pack" ? "pack" : "solo",
          immediateCheckout,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        welcomeUrl?: string;
        checkoutUrl?: string;
        message?: string;
      };
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
        return;
      }
      if (data.welcomeUrl) {
        window.location.href = data.welcomeUrl;
        return;
      }
      if (data.ok) {
        setPhase("done");
        setMsg(
          data.message ??
            `Done! Tomorrow morning's fresh ${stateName} filings will hit ${email} at 7:00 AM.`
        );
      } else {
        setPhase("error");
        setMsg(data.message ?? "Could not activate right now — please try again.");
      }
    } catch {
      setPhase("error");
      setMsg("Network hiccup — please tap once more.");
    }
  }

  if (phase === "done") {
    return (
      <div className="mx-auto flex max-w-lg items-start gap-3 rounded-xl border border-leaf/45 bg-leaf/10 p-4 text-left">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-leaf" />
        <div>
          <p className="text-sm font-semibold text-cream">Your 7-day {stateName} feed is live.</p>
          <p className="mt-1 font-mono text-xs text-smoke">{msg}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <button
        type="button"
        onClick={() => void activate("trial")}
        disabled={phase === "loading" || phase === "checkout"}
        className="btn-mint mx-auto justify-center px-8 py-4 text-sm font-semibold sm:text-base disabled:opacity-60"
      >
        {phase === "loading" ? (
          <>
            <LoaderCircle className="h-4 w-4 animate-spin" />
            Unlocking Your 7-Day {stateName} Feed…
          </>
        ) : (
          <>
            Send Me Tomorrow&apos;s New {stateName} Bars Free (1 Click · No Card)
            <ArrowRight className="h-4 w-4" />
          </>
        )}
      </button>
      <p className="font-mono text-[11px] text-smoke">
        Pre-filled for <span className="text-amber">{email}</span> · 7 days free · cancel in 1 click
      </p>
      <div className="pt-1.5 flex flex-col items-center gap-2">
        <button
          type="button"
          onClick={() => void activate("pack")}
          disabled={phase === "loading" || phase === "checkout"}
          className="inline-flex items-center gap-1.5 rounded-lg border border-amber/60 bg-amber/15 px-5 py-2.5 font-mono text-xs font-bold text-amber transition hover:border-amber hover:bg-amber hover:text-[#140b0e] disabled:opacity-60"
        >
          {phase === "checkout" ? (
            <>
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              Opening Instant {stateName} Checkout…
            </>
          ) : (
            <>
              ⚡ Download All 30-Day {stateName} Bar Filings CSV Now — $49 One-Time (No Subscription) →
            </>
          )}
        </button>
        <button
          type="button"
          onClick={() => void activate("solo")}
          disabled={phase === "loading" || phase === "checkout"}
          className="font-mono text-[11px] text-smoke underline underline-offset-4 hover:text-amber disabled:opacity-60"
        >
          Or lock ongoing daily 7 AM {stateName} territory seat ($129/mo) →
        </button>
      </div>
      {phase === "error" && <p className="font-mono text-xs text-blood">{msg}</p>}
    </div>
  );
}
