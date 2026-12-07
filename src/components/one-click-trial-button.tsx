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
  const [phase, setPhase] = useState<"idle" | "loading" | "done" | "error">("idle");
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

  async function activate() {
    if (phase === "loading") return;
    setPhase("loading");
    setMsg("");
    try {
      const res = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          states: [stateCode],
          plan: "solo",
          immediateCheckout: false,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        welcomeUrl?: string;
        checkoutUrl?: string;
        message?: string;
      };
      if (data.welcomeUrl) {
        window.location.href = data.welcomeUrl;
        return;
      }
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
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
    <div className="space-y-2.5">
      <button
        type="button"
        onClick={() => void activate()}
        disabled={phase === "loading"}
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
      {phase === "error" && <p className="font-mono text-xs text-blood">{msg}</p>}
    </div>
  );
}
