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
    const winner = status === "lost" && !rf ? winnerOf(r.robot_note) : status === "won" ? "toi" : null;
    const prev = byDomain.get(r.domain);
    if (!prev) {
      byDomain.set(r.domain, { domain: r.domain, list_date: r.list_date, platforms: [r.platform], status, note: r.robot_note, winner });
    } else {
      if (!prev.platforms.includes(r.platform)) prev.platforms.push(r.platform);
      if (rank(status) > rank(prev.status)) Object.assign(prev, { status, note: r.robot_note, winner });
    }
  }
  const rows = [...byDomain.values()].sort((a, b) => rank(b.status) - rank(a.status) || b.list_date.localeCompare(a.list_date));
  // [qui, nb, Leo n'a pas de compte chez ce backorder] : les services à ajouter pour augmenter ses chances (Leo 03/12)
  const winners = new Map<string, [string, number, boolean]>();
  for (const r of rows) {
    if (r.status !== "lost" || !r.winner) continue;
    const w = winners.get(r.winner) ?? [r.winner, 0, /PAS inscrit/.test(r.note ?? "")];
    w[1] += 1;
    winners.set(r.winner, w);
  }
  return NextResponse.json({
    rows,
    totals: Object.fromEntries(["won", "pending", "watching", "failed", "lost"].map((k) => [k, rows.filter((r) => r.status === k).length])),
    winners: [...winners.values()].sort((a, b) => Number(b[2]) - Number(a[2]) || b[1] - a[1]),
  });
}

// Note écrite par expires_resultats.py (Mini). Depuis le 03/12 le juge lit le registrar du whois :
// « capté par X — … » = backorder qui a gagné ; « repris chez X — … » = propriétaire / achat classique ;
// « parti chez X » = ancien format ou registre qui cache le registrar (d'après les DNS, moins fiable).
function winnerOf(note: string | null): string | null {
  const n = (note ?? "").trim();
  const capte = n.match(/^capté par (.+?) —/);
  if (capte) return capte[1];
  if (/^repris chez /.test(n)) return "propriétaire / achat classique";
  const parti = n.match(/^parti chez (.+?)(?: \(registrar caché.*)?$/);
  if (parti) return `${parti[1]} (d'après les DNS)`;
  return n || null;
}
