import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createNutraFactoryClient } from "@/lib/supabase/nutra-factory";
import { gscClient } from "@/lib/google/search-console";
import { discoverSitemapUrls } from "@/lib/indexation/sitemap-check";
import { sendTelegramMessage } from "@/lib/telegram";

export const maxDuration = 300;

// Rate limit GSC urlInspection: 2000 req/day/property, 600/min.
const DELAY_MS = 150;

// Scope: only ACTIVE NUTRA sites with at least one linked GSC property.
const ALLOWED_NICHE = "nutra";

// 25/11/2026 : l'ancienne version inspectait TOUT le sitemap de chaque site en
// un seul appel (~4 s par URL) et se faisait couper à 900 s par dash-cron.sh.
// Désormais : budget de temps global, plafond par site, priorités
// (fiches récentes et URL jamais inspectées d'abord) et rotation des sites.
// Le timer tourne plusieurs fois par jour ; chaque passage reprend là où le
// précédent s'est arrêté (tri par inspected_at).
const DEFAULT_BUDGET_S = 780; // < 900 s du curl de dash-cron.sh
const DEFAULT_PER_SITE_CAP = 60; // 12 passages/jour max = 720 < 2000/jour/propriété
const FICHE_LOOKBACK_DAYS = 45;
const FICHE_RECHECK_HOURS = 20; // fiche non indexée : revue chaque jour
const SITEMAP_RECHECK_DAYS = 3; // URL sitemap non indexée
const PASS_RECHECK_DAYS = 14; // URL indexée : contrôle de désindexation
const ALERT_AFTER_DAYS = 5; // fiche publiée depuis > 5 j et pas indexée = alerte
const ALERT_TYPE = "fiche_not_indexed";

interface SiteRow {
  id: string;
  domain: string;
  gsc_properties: { id: string; site_url: string }[] | null;
}

interface ExistingRow {
  url: string;
  verdict: string;
  inspected_at: string;
}

interface Candidate {
  url: string;
  prio: number;
  inspectedAt: number; // 0 = jamais
  publishedAt: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any;

function norm(u: string) {
  return u.replace(/\/+$/, "");
}

function lastSegment(u: string) {
  try {
    const p = new URL(u).pathname.replace(/\/+$/, "");
    return p.split("/").pop() ?? "";
  } catch {
    return "";
  }
}

/** Préfixe le plus fréquent des URL produit du sitemap (ex. "/produit/" ou "/"). */
function guessProductPrefix(urls: string[]): { origin: string; prefix: string } | null {
  const counts = new Map<string, number>();
  let origin: string | null = null;
  for (const u of urls) {
    try {
      const x = new URL(u);
      origin = origin ?? x.origin;
      const parts = x.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
      if (parts.length === 0) continue;
      const prefix = "/" + parts.slice(0, -1).map((p) => p + "/").join("");
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    } catch {
      /* ignore */
    }
  }
  if (!origin || counts.size === 0) return null;
  const [prefix] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { origin, prefix };
}

/** Fiches publiées récemment par nutra-factory, par domaine : slug + date. */
async function loadRecentFiches(domains: string[]) {
  const out = new Map<string, { slug: string; completedAt: string }[]>();
  if (domains.length === 0) return out;
  try {
    const nf = createNutraFactoryClient() as AnyClient;
    const { data: nfSites } = await nf.from("sites").select("id, domain").in("domain", domains);
    const idToDomain = new Map<string, string>(
      (nfSites ?? []).map((s: { id: string; domain: string }) => [s.id, s.domain])
    );
    if (idToDomain.size === 0) return out;
    const since = new Date(Date.now() - FICHE_LOOKBACK_DAYS * 86400_000).toISOString();
    const { data: rows } = await nf
      .from("content_queue")
      .select("site_id, slug, completed_at")
      .eq("status", "completed")
      .gte("completed_at", since)
      .in("site_id", [...idToDomain.keys()])
      .limit(5000);
    for (const r of (rows ?? []) as { site_id: string; slug: string | null; completed_at: string }[]) {
      const d = idToDomain.get(r.site_id);
      if (!d || !r.slug) continue;
      if (!out.has(d)) out.set(d, []);
      out.get(d)!.push({ slug: r.slug, completedAt: r.completed_at });
    }
  } catch (e) {
    console.error("[inspect-urls] NF fiches indisponibles:", e);
  }
  return out;
}

// 04/12/2026 : garde-fou anti-chevauchement. Un passage trop long (curl coupé à
// 900 s mais le serveur continue) + le timer suivant 2 h plus tard = plusieurs
// passages en parallèle → mémoire Node pleine → SEO Monitor planté.
// Un seul passage à la fois ; un verrou plus vieux que 30 min est ignoré.
let runningSince = 0;
const LOCK_STALE_MS = 30 * 60_000;

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!gscClient.isConfigured()) {
    return NextResponse.json({ error: "Google Service Account not configured" }, { status: 500 });
  }

  if (runningSince && Date.now() - runningSince < LOCK_STALE_MS) {
    return NextResponse.json(
      { error: "already_running", since: new Date(runningSince).toISOString() },
      { status: 409 }
    );
  }
  runningSince = Date.now();
  try {
    return await runInspection(request);
  } finally {
    runningSince = 0;
  }
}

async function runInspection(request: NextRequest) {

  const startedAt = Date.now();
  const supabase = createAdminClient() as AnyClient;
  const { searchParams } = new URL(request.url);
  const onlyDomain = searchParams.get("domain"); // optional: inspect single site
  const budgetMs = Math.max(30, Number(searchParams.get("budget_s") ?? DEFAULT_BUDGET_S)) * 1000;
  const perSiteCap = Math.max(1, Number(searchParams.get("limit") ?? DEFAULT_PER_SITE_CAP));
  const noAlert = searchParams.get("alert") === "0";
  const outOfTime = () => Date.now() - startedAt > budgetMs;

  let sitesQuery = supabase
    .from("sites")
    .select("id, domain, gsc_properties(id, site_url)")
    .eq("is_active", true)
    .eq("niche", ALLOWED_NICHE);
  if (onlyDomain) sitesQuery = sitesQuery.eq("domain", onlyDomain);

  const { data: sitesData, error: sitesErr } = await sitesQuery;
  if (sitesErr || !sitesData) {
    return NextResponse.json({ error: "Failed to fetch sites", details: sitesErr }, { status: 500 });
  }
  const sites = sitesData as SiteRow[];

  // Rotation : les sites inspectés le moins récemment passent d'abord.
  const lastBySite = new Map<string, number>();
  for (const s of sites) {
    const { data } = await supabase
      .from("url_inspections")
      .select("inspected_at")
      .eq("site_id", s.id)
      .order("inspected_at", { ascending: false })
      .limit(1);
    lastBySite.set(s.id, data?.[0]?.inspected_at ? Date.parse(data[0].inspected_at) : 0);
  }
  sites.sort((a, b) => (lastBySite.get(a.id) ?? 0) - (lastBySite.get(b.id) ?? 0));

  const fichesByDomain = await loadRecentFiches(sites.map((s) => s.domain));

  const reports: Record<string, unknown>[] = [];
  let totalChecked = 0;
  let totalIndexed = 0;
  let totalNotIndexed = 0;
  let stoppedEarly = false;

  for (const site of sites) {
    if (outOfTime()) {
      stoppedEarly = true;
      reports.push({ domain: site.domain, skipped: "time_budget" });
      continue;
    }
    const gscProps = site.gsc_properties ?? [];
    if (gscProps.length === 0) {
      reports.push({ domain: site.domain, error: "no_gsc_property", checked: 0 });
      continue;
    }
    const property = gscProps.find((p) => p.site_url.startsWith("sc-domain:")) ?? gscProps[0];

    const { urls: sitemapUrls } = await discoverSitemapUrls(site.domain);

    // Déjà inspecté
    const existing = new Map<string, ExistingRow>();
    for (let from = 0; ; from += 1000) {
      const { data } = await supabase
        .from("url_inspections")
        .select("url, verdict, inspected_at")
        .eq("site_id", site.id)
        .range(from, from + 999);
      for (const r of (data ?? []) as ExistingRow[]) existing.set(norm(r.url), r);
      if (!data || data.length < 1000) break;
    }

    // Fiches récentes -> URL (sitemap si présente, sinon préfixe produit deviné :
    // le sitemap Rank Math de certains sites est figé et ne liste pas les fiches).
    const bySlug = new Map<string, string>();
    for (const u of sitemapUrls) bySlug.set(lastSegment(u), u);
    const prefix = guessProductPrefix(sitemapUrls);
    const ficheUrls = new Map<string, string>(); // url -> completed_at
    for (const f of fichesByDomain.get(site.domain) ?? []) {
      const u =
        bySlug.get(f.slug) ??
        (prefix ? `${prefix.origin}${prefix.prefix}${f.slug}/` : `https://${site.domain}/${f.slug}/`);
      ficheUrls.set(u, f.completedAt);
    }

    if (sitemapUrls.length === 0 && ficheUrls.size === 0) {
      reports.push({ domain: site.domain, error: "no_sitemap_found", checked: 0 });
      continue;
    }

    const now = Date.now();
    const cands = new Map<string, Candidate>();
    const consider = (url: string, isFiche: boolean, publishedAt: string | null) => {
      const ex = existing.get(norm(url));
      const at = ex ? Date.parse(ex.inspected_at) : 0;
      const ageH = ex ? (now - at) / 3600_000 : Infinity;
      let prio: number | null = null;
      if (!ex) prio = isFiche ? 0 : 1;
      else if (ex.verdict !== "PASS" && isFiche && ageH >= FICHE_RECHECK_HOURS) prio = 2;
      else if (ex.verdict !== "PASS" && ageH >= SITEMAP_RECHECK_DAYS * 24) prio = 3;
      else if (ex.verdict === "PASS" && ageH >= PASS_RECHECK_DAYS * 24) prio = 4;
      if (prio === null) return;
      const prev = cands.get(norm(url));
      if (!prev || prio < prev.prio) cands.set(norm(url), { url, prio, inspectedAt: at, publishedAt });
    };
    for (const [u, d] of ficheUrls) consider(u, true, d);
    for (const u of sitemapUrls) consider(u, false, null);

    const queue = [...cands.values()]
      .sort((a, b) => a.prio - b.prio || a.inspectedAt - b.inspectedAt)
      .slice(0, perSiteCap);

    let siteChecked = 0;
    let siteIndexed = 0;
    let siteNotIndexed = 0;
    let siteErrors = 0;

    for (const c of queue) {
      if (outOfTime()) {
        stoppedEarly = true;
        break;
      }
      const { result, error } = await gscClient.inspectUrl(property.site_url, c.url);
      siteChecked++;
      totalChecked++;

      const row: Record<string, unknown> = {
        site_id: site.id,
        url: c.url,
        gsc_property: property.site_url,
        inspected_at: new Date().toISOString(),
      };
      if (c.publishedAt) row.published_at = c.publishedAt;

      if (!result) {
        row.verdict = "ERROR";
        row.error = error ?? "unknown";
        siteErrors++;
        // Quota épuisé : inutile d'insister sur cette propriété aujourd'hui.
        if (String(error ?? "").includes("429") || /quota/i.test(String(error ?? ""))) {
          await supabase.from("url_inspections").upsert(row, { onConflict: "site_id,url" });
          break;
        }
      } else {
        row.verdict = result.verdict ?? "VERDICT_UNSPECIFIED";
        row.coverage_state = result.coverageState ?? null;
        row.indexing_state = result.indexingState ?? null;
        row.page_fetch_state = result.pageFetchState ?? null;
        row.robots_txt_state = result.robotsTxtState ?? null;
        row.last_crawl_time = result.lastCrawlTime ?? null;
        row.crawled_as = result.crawledAs ?? null;
        row.google_canonical = result.googleCanonical ?? null;
        row.user_canonical = result.userCanonical ?? null;
        row.error = null;
        if (result.verdict === "PASS") {
          siteIndexed++;
          totalIndexed++;
        } else {
          siteNotIndexed++;
          totalNotIndexed++;
        }
      }

      await supabase.from("url_inspections").upsert(row, { onConflict: "site_id,url" });
      await new Promise((r) => setTimeout(r, DELAY_MS));
    }

    reports.push({
      domain: site.domain,
      gsc_property: property.site_url,
      sitemap_urls: sitemapUrls.length,
      recent_fiches: ficheUrls.size,
      pending: cands.size,
      checked: siteChecked,
      indexed: siteIndexed,
      not_indexed: siteNotIndexed,
      errors: siteErrors,
    });
  }

  // Alerte : fiche publiée depuis > 5 j et toujours pas indexée.
  let alerts = 0;
  if (!noAlert) {
    try {
      alerts = await alertStaleFiches(supabase);
    } catch (e) {
      console.error("[inspect-urls] alert failed:", e);
    }
  }

  return NextResponse.json({
    success: true,
    stopped_early: stoppedEarly,
    duration_s: Math.round((Date.now() - startedAt) / 1000),
    summary: {
      total_sites: sites.length,
      total_checked: totalChecked,
      total_indexed: totalIndexed,
      total_not_indexed: totalNotIndexed,
      new_alerts: alerts,
    },
    reports,
  });
}

async function alertStaleFiches(supabase: AnyClient): Promise<number> {
  const olderThan = new Date(Date.now() - ALERT_AFTER_DAYS * 86400_000).toISOString();
  const since = new Date(Date.now() - FICHE_LOOKBACK_DAYS * 86400_000).toISOString();
  const { data: stale } = await supabase
    .from("url_inspections")
    .select("site_id, url, verdict, coverage_state, published_at, sites!inner(domain, is_active)")
    .eq("sites.is_active", true)
    .neq("verdict", "PASS")
    .lt("published_at", olderThan)
    .gte("published_at", since)
    .limit(500);
  if (!stale || stale.length === 0) return 0;

  // Une alerte par URL tous les 7 jours max.
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const { data: recent } = await supabase
    .from("alerts")
    .select("message")
    .eq("alert_type", ALERT_TYPE)
    .gte("created_at", weekAgo)
    .limit(5000);
  const already = new Set<string>(
    (recent ?? []).map((r: { message: string }) => (r.message.match(/https?:\/\/\S+/) ?? [""])[0])
  );

  const fresh = (stale as {
    site_id: string;
    url: string;
    coverage_state: string | null;
    published_at: string;
    sites: { domain: string };
  }[]).filter((s) => !already.has(s.url));
  if (fresh.length === 0) return 0;

  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const days = (d: string) => Math.floor((Date.now() - Date.parse(d)) / 86400_000);
  const { error: insertErr } = await supabase.from("alerts").insert(
    fresh.map((s) => ({
      site_id: s.site_id,
      alert_type: ALERT_TYPE,
      severity: "warning",
      message: `Fiche non indexée depuis ${days(s.published_at)} j (${s.coverage_state ?? "état inconnu"}) : ${s.url}`,
    }))
  );
  if (insertErr) {
    console.error("[inspect-urls] alerts insert failed:", insertErr.message);
    return 0;
  }

  const lines = fresh
    .slice(0, 25)
    .map((s) => `• ${esc(s.url.replace(/^https?:\/\//, ""))} : ${days(s.published_at)} j, ${esc(s.coverage_state ?? "?")}`);
  const more = fresh.length > 25 ? `\n… et ${fresh.length - 25} autres (page Indexation)` : "";
  await sendTelegramMessage(
    `<b>Fiches nutra non indexées (&gt; ${ALERT_AFTER_DAYS} j)</b> : ${fresh.length}\n${lines.join("\n")}${more}`
  );
  return fresh.length;
}
