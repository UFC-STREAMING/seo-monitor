import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

// Section « Mon suivi » de /expires (Leo 27/10/2026, élargie le 02/12) : TOUS les domaines cochés (robot, posé à la main,
// ou « acheter si libre » / Regfree), sans limite de 7 jours, et où on en est : à toi, en cours, surveillé, perdu
// (chez qui : note écrite par expires_resultats.py ; Regfree : statut écrit par le sniper du Mini).
export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const since = new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { data, error } = await createAdminClient().from("expired_listings")
    .select("list_date, domain, platform, kind, max_bid, ends_at_ts, robot_requested, backorder_placed, robot_status, robot_note")
    .gte("list_date", since)
    .or("robot_requested.eq.true,backorder_placed.eq.true")
    .order("list_date", { ascending: false }).limit(5000);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Une ligne par domaine : nos plateformes + le résultat le plus parlant (à toi > en cours > surveillé > perdu).
  // Regfree : done = acheté (à toi), pending = robot qui achète dès que libre (surveillé), failed = achat raté.
  const rank = (s: string) => ({ won: 5, pending: 4, watching: 3, failed: 2, lost: 1 } as Record<string, number>)[s] ?? 0;
  const byDomain = new Map<string, { domain: string; list_date: string; platforms: string[]; status: string; note: string | null; winner: string | null }>();
  for (const r of data ?? []) {
    const rf = r.platform === "regfree";
    const status = rf
      ? (r.robot_status === "done" ? "won" : r.robot_status === "failed" ? "failed" : r.robot_status === "cancelled" ? "lost" : "watching")
      : r.robot_status === "won" ? "won" : r.robot_status === "lost" || r.robot_status === "cancelled" ? "lost" : r.robot_status === "failed" ? "failed" : "pending";
    const winner = status === "lost" && !rf ? (r.robot_note ?? "").replace(/^parti chez\s*/i, "").trim() || null : status === "won" ? "toi" : null;
    const prev = byDomain.get(r.domain);
    if (!prev) {
      byDomain.set(r.domain, { domain: r.domain, list_date: r.list_date, platforms: [r.platform], status, note: r.robot_note, winner });
    } else {
      if (!prev.platforms.includes(r.platform)) prev.platforms.push(r.platform);
      if (rank(status) > rank(prev.status)) Object.assign(prev, { status, note: r.robot_note, winner });
    }
  }
  const rows = [...byDomain.values()].sort((a, b) => rank(b.status) - rank(a.status) || b.list_date.localeCompare(a.list_date));
  const winners: Record<string, number> = {};
  for (const r of rows) if (r.status === "lost" && r.winner) winners[r.winner] = (winners[r.winner] ?? 0) + 1;
  return NextResponse.json({
    rows,
    totals: Object.fromEntries(["won", "pending", "watching", "failed", "lost"].map((k) => [k, rows.filter((r) => r.status === k).length])),
    winners: Object.entries(winners).sort((a, b) => b[1] - a[1]),
  });
}
