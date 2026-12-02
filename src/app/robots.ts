import type { MetadataRoute } from "next";
import { siteUrl } from "@/lib/site";

// Allow search engines & live answer engines that send real human buyers;
// block aggressive AI training / SEO scraper crawlers that burn serverless CPU.
const BLOCKED_SCRAPER_BOTS = [
  "CCBot",
  "GPTBot",
  "ClaudeBot",
  "anthropic-ai",
  "Google-Extended",
  "Bytespider",
  "Amazonbot",
  "Meta-ExternalAgent",
  "Applebot-Extended",
  "cohere-ai",
  "AhrefsBot",
  "SemrushBot",
  "MJ12bot",
  "DotBot",
  "BLEXBot",
  "DataForSeoBot",
  "PetalBot",
];

export default function robots(): MetadataRoute.Robots {
  const base = siteUrl();
  return {
    rules: [
      {
        userAgent: BLOCKED_SCRAPER_BOTS,
        disallow: ["/"],
      },
      {
        userAgent: "*",
        allow: "/",
        disallow: ["/api/", "/dashboard", "/unlock", "/welcome", "/prefs", "/coverage-page"],
      },
    ],
    sitemap: `${base}/sitemap.xml`,
    host: base,
  };
}
