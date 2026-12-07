import { BRAND } from "@/lib/brand";

function cleanPostalAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/gorakhpur\s+barhalganj/i.test(trimmed)) {
    return "Barhalganj, Gorakhpur, Uttar Pradesh, India";
  }
  return trimmed.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

export const PUBLIC_CONFIG = {
  contactEmail:
    process.env.NEXT_PUBLIC_CONTACT_EMAIL?.trim() || "support@lastcallleads.com",
  founderName: process.env.NEXT_PUBLIC_FOUNDER_NAME?.trim() || "",
  legalName:
    process.env.NEXT_PUBLIC_BUSINESS_LEGAL_NAME?.trim() || BRAND.name,
  postalAddress: cleanPostalAddress(
    process.env.NEXT_PUBLIC_BUSINESS_POSTAL_ADDRESS ?? ""
  ),
  effectiveDate: "September 5, 2026",
  // Where customers manage billing, cancel, and download invoices.
  // Dodo is the Merchant of Record, so their portal handles all of it —
  // the customer never has to email support to cancel.
  billingPortalUrl:
    process.env.NEXT_PUBLIC_BILLING_PORTAL_URL?.trim() ||
    "https://customer.dodopayments.com",
};
