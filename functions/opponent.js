/**
 * 2.3.0: Gegnercheck – Kennzahlen des nächsten Gegners aus den EHV-Spielberichten.
 *
 * GET …/opponent?team=A&opp=<EHV-Teamname>
 * Liefert NUR Rückennummern, nie Namen (wie die eigenen Statistiken).
 * Spielberichte werden höchstens alle 12 Stunden neu geholt, das Ergebnis je Gegner
 * höchstens alle 3 Stunden neu berechnet – bleibt im kostenlosen Rahmen.
 */
const { onRequest } = require("firebase-functions/v2/https");
const { _ehv } = require("./standings");
const { fetchApi, DIVISIONS, isFinished } = _ehv;

const API = "https://api.hockeydata.net/data/ih";
const API_KEY = "f4b71c8702bd3a6eadc89becf6da5a4e"; // öffentlicher Schlüssel der EHV-Seite
const ALLOWED_ORIGINS = ["https://jazm1309.github.io"];
const OWN = /bergkamen|grizzlys/i;
const SCHED_MS = 30 * 60 * 1000, REPORT_MS = 12 * 60 * 60 * 1000, RESULT_MS = 3 * 60 * 60 * 1000;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const jersey = (p) => { const n = String((p && p.playerJerseyNr) ?? "").trim(); return /^\d{1,3}$/.test(n) ? n : ""; };

const schedCache = new Map(), tableCache = new Map(), reportCache = new Map(), resultCache = new Map();

async function cached(map, key, ms, load) {
  const hit = map.get(key);
  if (hit && Date.now() - hit.ts < ms) return hit.v;
  try { const v = await load(); map.set(key, { ts: Date.now(), v }); return v; }
  catch (e) { if (hit) return hit.v; throw e; }
}

async function report(gameId) {
  return cached(reportCache, gameId, REPORT_MS, async () => {
    const url = `${API}/GetGameReport?apiKey=${API_KEY}&gameId=${encodeURIComponent(gameId)}&lang=de&referer=www.ehv-nrw.de&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    if (!d || d.statusId !== 1 || !d.data || !d.data.gameData) throw new Error("Unerwartete Antwort");
    return d.data;
  });
}

async function build(team, opp) {
  const div = DIVISIONS[team];
  const sched = await cached(schedCache, div, SCHED_MS, () => fetchApi("Schedule", div));
  const table = await cached(tableCache, div, SCHED_MS, () => fetchApi("Standings", div)).catch(() => null);
  const mine = sched.data.rows.filter((x) => isFinished(x) && x.id && (x.homeTeamLongName === opp || x.awayTeamLongName === opp))
    .sort((a, b) => num(a.gameUtcTimestamp) - num(b.gameUtcTimestamp)).slice(-30);
  const out = { opp, team, games: mine.length, gf: 0, ga: 0, w: 0, l: 0, pim: 0, ppG: 0, ppO: 0, pkS: 0, pkN: 0, stats: 0, form: [], h2h: [], scorers: [], bad: [] };
  const row = table && Array.isArray(table.data.rows) ? table.data.rows.find((r) => String(r.teamLongname || r.teamName || "") === opp) : null;
  if (row) { out.rank = num(row.tableRank || row.rank); out.pts = num(row.points); out.gp = num(row.gamesPlayed); }
  const P = new Map();
  const pl = (nr) => { let o = P.get(nr); if (!o) { o = { nr, g: 0, a: 0, pim: 0, pen: 0, gp: 0 }; P.set(nr, o); } return o; };
  const reps = await Promise.allSettled(mine.map((x) => report(String(x.id))));
  mine.forEach((x, i) => {
    const home = x.homeTeamLongName === opp, gs = num(home ? x.homeTeamScore : x.awayTeamScore), os = num(home ? x.awayTeamScore : x.homeTeamScore);
    const win = gs > os, d = String(x.scheduledGameStart || "").slice(0, 10), ot = x.isOvertime === true, so = x.isShootOut === true;
    out.gf += gs; out.ga += os; win ? out.w++ : out.l++;
    const other = home ? x.awayTeamLongName : x.homeTeamLongName;
    out.form.push({ d, w: win, gs, os, home, ot, so, vs: String(other || "").slice(0, 80) });
    if (OWN.test(String(other || ""))) out.h2h.push({ d, gs: os, os: gs, home: !home, ot, so }); // aus Sicht der Grizzlys
    const r = reps[i]; if (r.status !== "fulfilled") return;
    const side = home ? "home" : "away", S = r.value[side + "TeamStats"] || {};
    out.stats++; out.pim += num(S.penaltyMinutes); out.ppG += num(S.powerplayGoals); out.ppO += num(S.powerplayOpportunities);
    out.pkS += num(S.penaltykillSuccesses); out.pkN += num(S.penaltykillSituations);
    (r.value[side + "FieldPlayers"] || []).forEach((p) => { const nr = jersey(p); if (!nr) return; const o = pl(nr); o.gp++; o.g += num(p.goals); o.a += num(p.assists); o.pim += num(p.penaltyMinutes); });
    (r.value[side + "Penalties"] || []).forEach((p) => { const nr = jersey(p.offender); if (nr) pl(nr).pen++; });
  });
  const L = [...P.values()];
  out.scorers = L.filter((o) => o.g + o.a > 0).sort((a, b) => b.g + b.a - (a.g + a.a) || b.g - a.g).slice(0, 5).map(({ nr, g, a, gp }) => ({ nr, g, a, gp }));
  out.bad = L.filter((o) => o.pim > 0).sort((a, b) => b.pim - a.pim || b.pen - a.pen).slice(0, 5).map(({ nr, pim, pen, gp }) => ({ nr, pim, pen, gp }));
  out.form = out.form.slice(-5);
  out.ts = Date.now();
  return out;
}

exports.opponent = onRequest(
  { region: "europe-west1", cors: ALLOWED_ORIGINS, maxInstances: 2, memory: "256MiB", timeoutSeconds: 60 },
  async (req, res) => {
    if (req.method !== "GET") { res.status(405).json({ error: "Nur GET" }); return; }
    const team = String(req.query.team || ""), opp = String(req.query.opp || "").slice(0, 120);
    if (!DIVISIONS[team] || !opp || OWN.test(opp)) { res.status(400).json({ error: "team/opp fehlt" }); return; }
    try {
      const body = await cached(resultCache, team + "|" + opp, RESULT_MS, () => build(team, opp));
      res.set("Cache-Control", "public, max-age=1800");
      res.status(200).json(body);
    } catch (err) {
      console.error("opponent:", err && err.message);
      res.status(502).json({ error: "Gegnercheck derzeit nicht verfügbar" });
    }
  }
);
