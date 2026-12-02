/* Cote Juste — static PWA. Data: data/*.json built by `python -m predictor.build`.
   Personal data (settings, typed odds, bet journal) stays in this browser (localStorage). */
"use strict";

const DEFAULT_SETTINGS = {
  bankroll: 100,          // €
  minEdge: 0.05,          // minimum expected value required (5 %)
  kellyFraction: 0.25,    // quarter Kelly
  maxStakePct: 0.02,      // never more than 2 % of bankroll on one bet
  dailyExposure: 0.10,    // all simultaneous recommended bets together: at most 10 % of bankroll
  monthlyLossLimit: 50,   // €
  books: ["Winamax", "Betclic", "Unibet", "PMU", "NetBet"],  // French bookmakers the user can bet with
};
const FR_BOOKS = ["Winamax", "Betclic", "Unibet", "PMU", "NetBet"];
const FR_MARKETS = ["home", "draw", "away", "over25", "under25"];

/* Best price among the French bookmakers the user selected: {odds, book} or null. */
function bestFr(m, key) {
  const books = m.french_odds?.books;
  if (!books) return null;
  let best = null;
  for (const [book, row] of Object.entries(books)) {
    if (!state.settings.books.includes(book)) continue;
    const o = row[key];
    if (o > 1 && (!best || o > best.odds)) best = { odds: o, book };
  }
  return best;
}

const MARKETS = [
  { key: "home", label: "1 · Victoire domicile", short: "1", hint: "domicile" },
  { key: "draw", label: "N · Match nul", short: "N", hint: "nul" },
  { key: "away", label: "2 · Victoire extérieur", short: "2", hint: "extérieur" },
  { key: "home_or_draw", label: "1N · Double chance", short: "1N", hint: "double chance" },
  { key: "away_or_draw", label: "N2 · Double chance", short: "N2", hint: "double chance" },
  { key: "home_or_away", label: "12 · Double chance", short: "12", hint: "double chance" },
  { key: "over25", label: "Plus de 2,5 buts", short: "+2,5", hint: "buts" },
  { key: "under25", label: "Moins de 2,5 buts", short: "−2,5", hint: "buts" },
  { key: "btts_yes", label: "Les 2 équipes marquent : oui", short: "BTTS", hint: "oui · modèle" },
  { key: "btts_no", label: "Les 2 équipes marquent : non", short: "BTTS", hint: "non · modèle" },
];
const MODEL_ONLY = new Set(["btts_yes", "btts_no"]);

const state = {
  tab: "matches",
  league: "all",
  data: null,
  backtest: null,
  ratings: null,
  results: {},
  settings: { ...DEFAULT_SETTINGS },
  bets: [],
  combo: [],          // accumulator slip: [{matchId, home, away, league, kickoff, market, label, p, o}]
  betMode: "normal",  // detail sheet: normal | boost | freebet
};

/* ------------------------------------------------------------------ storage */
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: ignore */ }
  },
};

/* ------------------------------------------------------------------ helpers */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (p, d = 0) => (p == null ? "–" : `${(p * 100).toFixed(d).replace(".", ",")} %`);
const odd = (o) => (o == null || !isFinite(o) ? "–" : o.toFixed(2).replace(".", ","));
const eur = (v) => `${v.toFixed(2).replace(".", ",")} €`;
const signedPct = (v) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1).replace(".", ",")} %`;
const parseOdds = (raw) => {
  const v = parseFloat(String(raw).replace(",", "."));
  return isFinite(v) && v > 1 ? v : null;
};
const safeUrl = (u) => (/^https:\/\//i.test(u || "") ? u : null);

const tzParis = "Europe/Paris";
const fmtTime = new Intl.DateTimeFormat("fr-FR", { timeZone: tzParis, hour: "2-digit", minute: "2-digit" });
const fmtDay = new Intl.DateTimeFormat("fr-FR", { timeZone: tzParis, weekday: "long", day: "numeric", month: "long" });
const fmtShort = new Intl.DateTimeFormat("fr-FR", { timeZone: tzParis, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const leagueLabel = (code) => {
  const l = state.data?.leagues?.[code];
  return l ? `${l.flag} ${l.name}` : code;
};
const minOdds = (p) => (p > 0 ? (1 + state.settings.minEdge) / p : null);
/* A bet is advised only with a fresh Pinnacle quote taken with the bookmakers' prices, on matches
   in the next ~36 h (audit 02/12/2026: other references selected bets that lost at the closing line). */
const adviceOk = (m, key) => !MODEL_ONLY.has(key)
  && Boolean(m?.advice?.[["over25", "under25"].includes(key) ? "ou" : "1x2"]);

function stakeFor(p, o) {
  const s = state.settings;
  if (!(o > 1)) return 0;
  const full = (p * o - 1) / (o - 1);
  const frac = Math.max(0, Math.min(s.maxStakePct, full * s.kellyFraction));
  return Math.round(frac * s.bankroll * 100) / 100;
}

function oddsKey(matchId, market) { return `odds:${matchId}:${market}`; }

/* ------------------------------------------------------------------ data */
async function fetchJson(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function load() {
  state.settings = { ...DEFAULT_SETTINGS, ...store.get("settings", {}) };
  state.bets = store.get("bets", []);
  state.combo = store.get("combo", []);
  try {
    const [pred, bt, rt, rs] = await Promise.all([
      fetchJson("data/predictions.json"),
      fetchJson("data/backtest.json").catch(() => null),
      fetchJson("data/ratings.json").catch(() => null),
      fetchJson("data/results.json").catch(() => ({ results: {} })),
    ]);
    state.data = pred;
    state.backtest = bt;
    state.ratings = rt;
    state.results = rs.results || {};
    settleBets();
    updateClv();
  } catch (err) {
    $("#updated").textContent = "Données indisponibles";
    $("#view").innerHTML = `<div class="notice bad">Impossible de charger les données (${esc(err.message)}). Vérifiez la connexion puis rechargez.</div>`;
    return;
  }
  const gen = new Date(state.data.generated_at);
  const ageH = (Date.now() - gen.getTime()) / 36e5;
  $("#updated").textContent = `Mis à jour ${fmtShort.format(gen)}`;
  if (ageH > 36) $("#updated").innerHTML += ` <span class="badge">ancien</span>`;
  render();
}

/* ------------------------------------------------------------------ bets */
function outcomeWon(market, hg, ag) {
  switch (market) {
    case "home": return hg > ag;
    case "draw": return hg === ag;
    case "away": return hg < ag;
    case "home_or_draw": return hg >= ag;
    case "away_or_draw": return hg <= ag;
    case "home_or_away": return hg !== ag;
    case "over25": return hg + ag >= 3;
    case "under25": return hg + ag <= 2;
    case "btts_yes": return hg > 0 && ag > 0;
    case "btts_no": return hg === 0 || ag === 0;
    default: return null;
  }
}

/* Closing line value: until kick-off, keep the latest fair probability of each pending bet.
   CLV = odds taken x latest fair probability - 1. Positive on average = you beat the market,
   the most reliable sign (used by professionals) that a method works, long before results do. */
/* Football matches + other sports (NBA: Pinnacle fair price only, no model). */
const allEvents = () => [...state.data.matches, ...(state.data.other_events || [])];
const pickLabel = (m, key) => m.sport && (key === "home" || key === "away")
  ? `Victoire ${key === "home" ? m.home : m.away}`
  : MARKETS.find((x) => x.key === key).label;
const sportIcon = (m) => (m.sport && state.data.leagues?.[m.sport]?.flag) || "";

function updateClv() {
  const byId = new Map(allEvents().map((m) => [m.id, m]));
  const now = Date.now();
  let changed = false;
  for (const bet of state.bets) {
    if (bet.clvV !== 2) { delete bet.closeProb; bet.clvV = 2; changed = true; }  // old CLV compared a bet to its own quote
    if (bet.status !== "pending") continue;
    const legs = bet.legs ? bet.legs.map((l) => ({ id: l.matchId, market: l.market })) : [{ id: bet.matchId, market: bet.market }];
    const placed = new Date(bet.createdAt || 0).getTime();
    const probs = legs.map((l) => {
      const m = byId.get(l.id);
      const later = m && m.reference_source === "Pinnacle" && m.reference_at && new Date(m.reference_at).getTime() > placed;
      return later && new Date(m.kickoff).getTime() > now ? m.prob[l.market] : null;
    });
    if (probs.some((p) => p == null)) continue;
    const closeProb = probs.reduce((s, p) => s * p, 1);
    if (bet.closeProb !== closeProb) { bet.closeProb = closeProb; changed = true; }
  }
  if (changed) store.set("bets", state.bets);
}

const clvOf = (b) => (b.closeProb && !b.freebet ? b.odds * b.closeProb - 1 : null);

function settleCombo(bet) {
  let allKnown = true;
  for (const leg of bet.legs) {
    const score = state.results[leg.matchId];
    if (!score) { allKnown = false; continue; }
    if (outcomeWon(leg.market, score[0], score[1]) === false) return "lost";
  }
  return allKnown ? "won" : null;
}

function settleBets() {
  let changed = false;
  for (const bet of state.bets) {
    if (bet.status !== "pending") continue;
    if (bet.legs) {
      const status = settleCombo(bet);
      if (status) {
        bet.status = status;
        bet.settledAt = new Date().toISOString();
        bet.auto = true;
        changed = true;
      }
      continue;
    }
    const score = state.results[bet.matchId];
    if (!score) continue;
    const won = outcomeWon(bet.market, score[0], score[1]);
    if (won == null) continue;
    bet.status = won ? "won" : "lost";
    bet.score = `${score[0]}-${score[1]}`;
    bet.settledAt = new Date().toISOString();
    bet.auto = true;
    changed = true;
  }
  if (changed) store.set("bets", state.bets);
}

function betProfit(b) {
  // A freebet stake is not returned and costs nothing when lost.
  if (b.freebet) return b.status === "won" ? b.stake * (b.odds - 1) : 0;
  if (b.status === "won") return b.stake * (b.odds - 1);
  if (b.status === "lost") return -b.stake;
  return 0;
}

const cashStake = (b) => (b.freebet ? 0 : b.stake);

function monthLoss() {
  const now = new Date();
  const ym = `${now.getFullYear()}-${now.getMonth()}`;
  return -state.bets
    .filter((b) => b.status !== "pending" && b.settledAt)
    .filter((b) => { const d = new Date(b.settledAt); return `${d.getFullYear()}-${d.getMonth()}` === ym; })
    .reduce((s, b) => s + betProfit(b), 0);
}

function limitBanner() {
  const loss = monthLoss();
  const limit = state.settings.monthlyLossLimit;
  if (limit > 0 && loss >= limit) {
    return `<div class="notice bad"><b>Limite mensuelle atteinte</b> (${eur(loss)} perdus ce mois-ci, limite ${eur(limit)}). Pause recommandée jusqu'au mois prochain.</div>`;
  }
  return "";
}

/* ------------------------------------------------------------------ views */
function render() {
  document.querySelectorAll(".tabbar button").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  const view = $("#view");
  if (!state.data) return;
  if (state.tab === "matches") view.innerHTML = viewMatches();
  else if (state.tab === "picks") view.innerHTML = viewPicks();
  else if (state.tab === "journal") view.innerHTML = viewJournal();
  else if (state.tab === "method") view.innerHTML = viewMethod();
  else if (state.tab === "settings") view.innerHTML = viewSettings();
  else { state.tab = "matches"; view.innerHTML = viewMatches(); }
  window.scrollTo({ top: 0 });
}

function viewMatches() {
  const matches = state.data.matches.filter((m) => state.league === "all" || m.league === state.league);
  const present = [...new Set(state.data.matches.map((m) => m.league))];
  const chips = [`<button class="chip ${state.league === "all" ? "active" : ""}" data-league="all">Toutes</button>`]
    .concat(present.map((c) => `<button class="chip ${state.league === c ? "active" : ""}" data-league="${c}">${esc(leagueLabel(c))}</button>`))
    .join("");
  let html = limitBanner() + `<div class="chips">${chips}</div>`;
  html += `<div class="notice info small">Pour chaque issue : <b>probabilité</b> et <b>cote minimale</b> à exiger (marge de sécurité ${pct(state.settings.minEdge)}). En dessous, le pari a une espérance négative.</div>`;
  if (!matches.length) {
    return html + `<div class="empty">Aucun match à venir pour l'instant.<br><span class="small">La liste est alimentée deux fois par semaine (mardi et vendredi en général).</span></div>`;
  }
  let lastDay = "";
  for (const m of matches) {
    const k = new Date(m.kickoff);
    const day = fmtDay.format(k);
    if (day !== lastDay) { html += `<div class="day">${esc(day)}</div>`; lastDay = day; }
    html += matchCard(m, k);
  }
  return html;
}

function matchCard(m, k) {
  const p = m.prob;
  const flags = [];
  const absences = [...(m.news?.home || []), ...(m.news?.away || [])].filter((n) => n.absence_flag).length;
  if (absences) flags.push(`<span class="badge">📰 ${absences} info${absences > 1 ? "s" : ""} absence</span>`);
  if (m.divergence != null && m.divergence >= 0.1) flags.push(`<span class="badge info">modèle ≠ marché</span>`);
  if (!m.market) flags.push(`<span class="badge">cotes à venir · modèle seul</span>`);
  if (m.known_teams && !(m.known_teams[0] && m.known_teams[1])) flags.push(`<span class="badge">équipe peu connue</span>`);
  const cell = (lbl, key) => {
    const fr = bestFr(m, key);
    const ok = adviceOk(m, key) && fr && p[key] * fr.odds - 1 >= state.settings.minEdge;
    const frLine = fr ? `<div class="min ${ok ? "pos" : ""}">${ok ? "✅ " : ""}${esc(fr.book)} <b class="num">${odd(fr.odds)}</b></div>` : "";
    const minLine = m.market
      ? `<div class="min">min <b class="num">${odd(minOdds(p[key]))}</b></div>`
      : `<div class="min" title="indicatif : pas encore de cote de référence">~${odd(minOdds(p[key]))}</div>`;
    return `<div class="cell"><div class="lbl">${lbl}</div><div class="p num">${pct(p[key])}</div>${minLine}${frLine}</div>`;
  };
  const frValue = FR_MARKETS.some((k) => { const fr = bestFr(m, k); return adviceOk(m, k) && fr && p[k] * fr.odds - 1 >= state.settings.minEdge; });
  if (frValue) flags.unshift(`<span class="pill">✅ value chez vos bookmakers</span>`);
  return `<article class="card match" data-match="${esc(m.id)}">
    <div class="match-head"><span>${esc(leagueLabel(m.league))}</span><span class="num">${k.getTime() <= Date.now() ? "commencé · " : ""}${fmtTime.format(k)}</span></div>
    <div class="teams"><span>${esc(m.home)}</span><span class="vs">vs</span><span class="away">${esc(m.away)}</span></div>
    <div class="bar"><span class="h" style="width:${p.home * 100}%"></span><span class="d" style="width:${p.draw * 100}%"></span><span class="a" style="width:${p.away * 100}%"></span></div>
    <div class="triple">${cell("1", "home")}${cell("N", "draw")}${cell("2", "away")}</div>
    ${flags.length ? `<div class="badges" style="margin-top:8px">${flags.join("")}</div>` : ""}
  </article>`;
}

function detailHtml(m) {
  const k = new Date(m.kickoff);
  const rows = MARKETS.map((mk) => {
    const p = m.prob[mk.key];
    if (p == null) return "";
    const saved = store.get(oddsKey(m.id, mk.key), "");
    return `<tr data-market="${mk.key}">
      <td><b>${esc(mk.short)}</b><div class="muted" style="font-size:11px">${esc(mk.hint)}</div></td>
      <td class="num">${pct(p, 1)}</td>
      <td class="num">${odd(1 / p)}</td>
      <td class="num"><b>${odd(minOdds(p))}</b></td>
      <td><input class="odds-input" inputmode="decimal" placeholder="cote" value="${esc(saved)}" aria-label="Cote ${esc(mk.label)}"></td>
      <td class="verdict"></td>
    </tr>`;
  }).join("");

  const formRow = (team, list) => `<div class="row" style="justify-content:space-between;margin:6px 0">
      <span>${esc(team)}</span>
      <span class="form-chips">${list.map((f) => `<span class="fc ${f.result}" title="${esc(f.date)} ${f.venue === "D" ? "vs" : "@"} ${esc(f.opponent)} ${esc(f.score)}${f.xg ? ` (xG ${f.xg[0]}-${f.xg[1]})` : ""}">${f.result}</span>`).join("") || '<span class="muted small">pas d\'historique</span>'}</span>
    </div>`;

  const formDetails = (list) => list.map((f) => `<tr><td>${esc(f.date.slice(5))} ${f.venue === "D" ? "vs" : "@"} ${esc(f.opponent)}</td><td class="num">${esc(f.score)}</td><td class="num muted">${f.xg ? `${f.xg[0]}–${f.xg[1]}` : ""}</td></tr>`).join("");

  const newsList = (items) => items.length
    ? `<ul class="news">${items.map((n) => {
        const url = safeUrl(n.url);
        const when = n.published ? fmtShort.format(new Date(n.published)) : "";
        const title = url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>` : esc(n.title);
        return `<li class="${n.absence_flag ? "flag" : ""}">${title}<div class="muted small">${esc(n.source)} · ${esc(when)}</div></li>`;
      }).join("")}</ul>`
    : `<p class="muted small">Aucune actualité récente trouvée.</p>`;

  const mk = m.market;
  const published = mk ? refInfo(m).at : null;
  const ageH = published ? (Date.now() - published.getTime()) / 36e5 : null;
  const refDate = mk && m.reference_source !== "FR" && published
    ? `<p class="muted small" style="margin:6px 0 0">Référence : ${esc(refInfo(m).name)}, cotes relevées le ${esc(fmtShort.format(published))}.</p>${ageH > 48
        ? `<div class="notice warn small">Ces cotes datent de plus de 2 jours : une blessure ou une composition annoncée depuis n'y est pas prise en compte. Vérifiez l'actualité avant de parier.</div>` : ""}`
    : mk && m.reference_source === "FR" ? `<p class="muted small" style="margin:6px 0 0">Référence : médiane des bookmakers français (sans marge), faute de cotes Pinnacle/Betfair pour l'instant.</p>` : "";
  const cmp = mk ? `${refDate}<table>
      <tr><th></th><th>1</th><th>N</th><th>2</th><th>+2,5</th></tr>
      <tr><td>Marché (réf. ${esc(m.reference_source || "")})</td><td class="num">${pct(mk.home)}</td><td class="num">${pct(mk.draw)}</td><td class="num">${pct(mk.away)}</td><td class="num">${pct(mk.over25)}</td></tr>
      <tr><td>Modèle Dixon-Coles</td><td class="num">${pct(m.model.home)}</td><td class="num">${pct(m.model.draw)}</td><td class="num">${pct(m.model.away)}</td><td class="num">${pct(m.model.over25)}</td></tr>
    </table>
    ${m.divergence >= 0.1 ? `<div class="notice warn small">Le modèle et le marché divergent de ${pct(m.divergence)}. Historiquement le marché a raison plus souvent : cherchez une explication (blessure, rotation, actualité) avant de suivre le modèle.</div>` : ""}`
    : `<div class="notice warn small">Les cotes de référence ne sont pas encore publiées pour ce match (en général le mardi ou le vendredi). En attendant, les probabilités viennent du modèle seul, moins fiable que le marché : soyez plus exigeant sur la cote. Elles seront remplacées automatiquement dès la publication des cotes.</div>`;

  const odds = m.odds || {};
  const oddsRow = (name, o) => o ? `<tr><td>${name}</td><td class="num">${odd(o.home)}</td><td class="num">${odd(o.draw)}</td><td class="num">${odd(o.away)}</td></tr>` : "";

  return `<div class="grab"></div><button class="sheet-close" aria-label="Fermer">✕</button>
    <div class="muted small">${esc(leagueLabel(m.league))} · ${esc(fmtDay.format(k))} ${fmtTime.format(k)}</div>
    <h2 style="margin-top:4px">${esc(m.home)} – ${esc(m.away)}</h2>
    ${limitBanner()}
    <div class="card">
      <div class="row" style="justify-content:space-between"><span class="muted small">Buts attendus</span><b class="num">${m.expected_goals[0]} – ${m.expected_goals[1]}</b></div>
      <div class="row" style="justify-content:space-between;margin-top:4px"><span class="muted small">Scores les plus probables</span><span class="num small">${m.top_scores.map(([s, p]) => `${esc(s)} (${pct(p)})`).join(" · ")}</span></div>
    </div>

    <h3>Tester une cote</h3>
    <div class="card" style="padding:8px 10px">
      <div class="seg" role="tablist" aria-label="Type de pari">
        <button data-mode="normal" class="${state.betMode === "normal" ? "active" : ""}">Normal</button>
        <button data-mode="boost" class="${state.betMode === "boost" ? "active" : ""}">Cote boostée</button>
        <button data-mode="freebet" class="${state.betMode === "freebet" ? "active" : ""}">Freebet</button>
      </div>
      <p class="muted small" id="modeHelp" style="margin:0 0 6px"></p>
      <table class="markets">
        <tr><th>Issue</th><th>Proba</th><th>Juste</th><th>Min</th><th>Cote</th><th></th></tr>
        ${rows}
      </table>
      <p class="muted small" style="margin:8px 0 0">« Juste » = cote sans marge. « Min » = cote juste + ${pct(state.settings.minEdge)} de sécurité. Tapez la cote d'un bookmaker pour voir l'espérance et la mise conseillée.</p>
      <div id="addBet"></div>
    </div>

    ${frOddsBlock(m)}

    <h3>Modèle vs marché</h3>
    <div class="card">${cmp}</div>

    <h3>Forme (5 derniers matchs de championnat)</h3>
    <div class="card">${formRow(m.home, m.form.home)}${formRow(m.away, m.form.away)}
      <details style="margin-top:6px"><summary class="small muted">Détail des scores et xG</summary>
        <h3>${esc(m.home)}</h3><table>${formDetails(m.form.home)}</table>
        <h3>${esc(m.away)}</h3><table>${formDetails(m.form.away)}</table>
      </details>
    </div>

    ${m.h2h.length ? `<h3>Confrontations récentes</h3><div class="card"><table>${m.h2h.map((h) => `<tr><td>${esc(h.date)}</td><td>${esc(h.home)} – ${esc(h.away)}</td><td class="num">${esc(h.score)}</td></tr>`).join("")}</table></div>` : ""}

    <h3>Actualités</h3>
    <div class="card"><b>${esc(m.home)}</b>${newsList(m.news?.home || [])}</div>
    <div class="card"><b>${esc(m.away)}</b>${newsList(m.news?.away || [])}</div>
    <p class="muted small">Les titres signalés en jaune mentionnent une absence possible (blessure, suspension…). Vérifiez toujours la source.</p>

    <h3>Cotes du marché (1N2)</h3>
    <div class="card"><table><tr><th></th><th>1</th><th>N</th><th>2</th></tr>
      ${oddsRow(`Référence (${esc(m.reference_source || "–")})`, odds.reference)}${oddsRow("Moyenne bookmakers", odds.average)}${oddsRow("Meilleure cote", odds.best)}
    </table>${odds.average_margin != null ? `<p class="muted small">Marge moyenne des bookmakers : ${pct(odds.average_margin, 1)}.</p>` : ""}</div>`;
}

const NO_MARKET_HELP = "<b>Pas encore de cote de référence pour ce match</b> : l'app n'émet ni ✅ ni mise, car le modèle seul se trompe trop souvent sur la valeur (−18 % sur les tests). Revenez quand les cotes seront publiées.";
const NO_ADVICE_HELP = "<b>Pas de cote Pinnacle récente pour ce match</b> : chiffres indicatifs, ni ✅ ni mise. Les conseils arrivent dans les 30 h avant le match, quand Pinnacle et les bookmakers sont relevés ensemble.";
const MODE_HELP = {
  normal: "Tapez la cote proposée par le bookmaker.",
  boost: "Tapez la cote <b>boostée</b>. Les boosts dépassent parfois le juste prix : vérifiez-les.",
  freebet: "Freebet : la mise n'est pas rendue si vous gagnez. Le bon choix maximise la <b>conversion</b> = probabilité × (cote − 1), en général sur des cotes de 3 à 6.",
};

function frOddsBlock(m) {
  const fo = m.french_odds;
  if (!fo) return "";
  const rows = FR_MARKETS.map((key) => {
    const p = m.prob[key];
    if (p == null) return "";
    const fr = bestFr(m, key);
    if (!fr) return "";
    const ev = p * fr.odds - 1;
    const ok = adviceOk(m, key) && ev >= state.settings.minEdge;
    const others = Object.entries(fo.books)
      .filter(([b, r]) => state.settings.books.includes(b) && r[key] && b !== fr.book)
      .map(([b, r]) => `${esc(b)} ${odd(r[key])}`).join(" · ");
    const mk = MARKETS.find((x) => x.key === key);
    return `<tr><td><b>${esc(mk.short)}</b><div class="muted" style="font-size:11px">${others || "&nbsp;"}</div></td>
      <td class="num">${odd(minOdds(p))}</td>
      <td class="num"><b>${odd(fr.odds)}</b><div class="muted" style="font-size:11px">${esc(fr.book)}</div></td>
      <td class="verdict ${ok ? "good" : ev > 0 ? "" : "bad"}">${ok ? "✅" : ev > 0 ? "≈" : "❌"} ${signedPct(ev)}${ok ? `<br><button class="mini" data-frbet="${key}" data-book="${esc(fr.book)}" data-odds="${fr.odds}">+ suivi ${eur(stakeFor(p, fr.odds))}</button>` : ""}</td></tr>`;
  }).join("");
  if (!rows) return "";
  const when = fo.fetched_at ? fmtShort.format(new Date(fo.fetched_at)) : "";
  return `<h3>Cotes de vos bookmakers</h3>
    <div class="card" style="padding:8px 10px"><table class="markets">
      <tr><th>Issue</th><th>Min</th><th>Meilleure</th><th></th></tr>${rows}</table>
      <p class="muted small" style="margin:8px 0 0">Relevé du ${esc(when)} : les cotes bougent, vérifiez-la sur le site avant de parier. Bookmakers choisis dans Réglages.</p></div>`;
}

function updateVerdicts(m) {
  const sheet = $("#sheet");
  const mode = state.betMode;
  const help = sheet.querySelector("#modeHelp");
  if (help) help.innerHTML = !m.market ? NO_MARKET_HELP : m.advice?.["1x2"] ? MODE_HELP[mode] : NO_ADVICE_HELP;
  let best = null;
  sheet.querySelectorAll("tr[data-market]").forEach((tr) => {
    const key = tr.dataset.market;
    const p = m.prob[key];
    const input = tr.querySelector("input");
    const out = tr.querySelector(".verdict");
    const o = parseOdds(input.value);
    store.set(oddsKey(m.id, key), input.value.trim() ? input.value.trim() : "");
    if (!o) { out.textContent = ""; out.className = "verdict"; return; }
    const inCombo = state.combo.some((l) => l.matchId === m.id && l.market === key);
    const comboBtn = mode === "freebet" ? "" :
      `<br><button class="mini" data-combo="${key}" data-odds="${o}">${inCombo ? "✓ combiné" : "+ combiné"}</button>`;
    if (mode === "freebet") {
      const conv = p * (o - 1);
      out.innerHTML = `${(conv * 100).toFixed(0)} %<br><span class="small">conversion</span>`;
      out.className = "verdict";
      if (adviceOk(m, key) && (!best || conv > best.score)) best = { key, p, o, ev: conv, score: conv, stake: 0 };
      return;
    }
    const ev = p * o - 1;
    if (!adviceOk(m, key)) {
      // No fresh Pinnacle reference: not reliable enough to recommend a bet.
      out.innerHTML = `${signedPct(ev)}<br><span class="small">indicatif</span>`;
      out.className = "verdict";
      return;
    }
    if (ev >= state.settings.minEdge) {
      const stake = stakeFor(p, o);
      out.innerHTML = `✅ ${signedPct(ev)}<br><span class="small">mise ${eur(stake)}</span>${comboBtn}`;
      out.className = "verdict good";
      if (!best || ev > best.score) best = { key, p, o, ev, score: ev, stake };
    } else if (ev > 0) {
      out.innerHTML = `≈ ${signedPct(ev)}<br><span class="small">marge trop faible</span>${comboBtn}`;
      out.className = "verdict";
    } else {
      out.innerHTML = `❌ ${signedPct(ev)}${comboBtn}`;
      out.className = "verdict bad";
    }
  });
  const box = sheet.querySelector("#addBet");
  if (!box) return;
  if (!best) { box.innerHTML = ""; return; }
  const label = MARKETS.find((x) => x.key === best.key).label;
  const isFree = mode === "freebet";
  const summary = isFree
    ? `Meilleur usage du freebet : <b>${esc(label)}</b> à ${odd(best.o)} — chaque euro de freebet vaut en moyenne ${(best.ev).toFixed(2).replace(".", ",")} € réels.`
    : `Meilleure option : <b>${esc(label)}</b> à ${odd(best.o)}${mode === "boost" ? " (boostée)" : ""} (espérance ${signedPct(best.ev)}).`;
  box.innerHTML = `<div class="notice info small" style="margin-bottom:0">${summary}
      <div class="row" style="margin-top:8px">
        <label>${isFree ? "Montant du freebet (€)" : "Mise (€)"} <input id="stakeInput" class="odds-input" inputmode="decimal" value="${isFree ? "" : best.stake.toFixed(2)}"></label>
        <button class="btn small" id="addBetBtn" data-market="${best.key}" data-odds="${best.o}">Ajouter au suivi</button>
      </div></div>`;
}

function toggleComboLeg(m, market, o) {
  const existing = state.combo.findIndex((l) => l.matchId === m.id);
  const same = existing >= 0 && state.combo[existing].market === market;
  if (existing >= 0) state.combo.splice(existing, 1); // one selection per match
  if (!same) {
    state.combo.push({
      matchId: m.id, home: m.home, away: m.away, league: m.league, kickoff: m.kickoff,
      market, label: MARKETS.find((x) => x.key === market).label, p: m.prob[market], o,
    });
  }
  store.set("combo", state.combo);
}

function openDetail(id) {
  const m = state.data.matches.find((x) => x.id === id);
  if (!m) return;
  const sheet = $("#sheet");
  sheet.innerHTML = detailHtml(m);
  sheet.hidden = false;
  $("#sheetBackdrop").hidden = false;
  document.body.style.overflow = "hidden";
  sheet.scrollTop = 0;
  updateVerdicts(m);
  sheet.oninput = (e) => { if (e.target.classList.contains("odds-input") && e.target.id !== "stakeInput") updateVerdicts(m); };
  sheet.onclick = (e) => {
    if (e.target.closest(".sheet-close")) return closeDetail();
    const modeBtn = e.target.closest("[data-mode]");
    if (modeBtn) {
      state.betMode = modeBtn.dataset.mode;
      sheet.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("active", b === modeBtn));
      return updateVerdicts(m);
    }
    const frBtn = e.target.closest("[data-frbet]");
    if (frBtn) {
      const market = frBtn.dataset.frbet;
      const o = parseFloat(frBtn.dataset.odds);
      const p = m.prob[market];
      const raw = prompt(`Mise chez ${frBtn.dataset.book} à ${odd(o)} (€)`, stakeFor(p, o).toFixed(2));
      const stake = parseFloat(String(raw ?? "").replace(",", "."));
      if (!(stake > 0)) return;
      state.bets.unshift({
        id: `${Date.now()}`, matchId: m.id, league: m.league, kickoff: m.kickoff, home: m.home, away: m.away,
        market, label: MARKETS.find((x) => x.key === market).label, book: frBtn.dataset.book,
        odds: o, stake, prob: p, ev: p * o - 1, status: "pending", createdAt: new Date().toISOString(),
      });
      store.set("bets", state.bets);
      frBtn.textContent = "Ajouté ✓";
      frBtn.disabled = true;
      return;
    }
    const comboBtn = e.target.closest("[data-combo]");
    if (comboBtn) {
      toggleComboLeg(m, comboBtn.dataset.combo, parseFloat(comboBtn.dataset.odds));
      return updateVerdicts(m);
    }
    const add = e.target.closest("#addBetBtn");
    if (add) {
      const stake = parseFloat(String($("#stakeInput").value).replace(",", "."));
      if (!(stake > 0)) return alert("Montant invalide.");
      const market = add.dataset.market;
      const o = parseFloat(add.dataset.odds);
      state.bets.unshift({
        id: `${Date.now()}`,
        matchId: m.id, league: m.league, kickoff: m.kickoff, home: m.home, away: m.away,
        market, label: MARKETS.find((x) => x.key === market).label,
        odds: o, stake, prob: m.prob[market],
        ev: state.betMode === "freebet" ? m.prob[market] * (o - 1) : m.prob[market] * o - 1,
        freebet: state.betMode === "freebet", boosted: state.betMode === "boost",
        status: "pending", createdAt: new Date().toISOString(),
      });
      store.set("bets", state.bets);
      add.textContent = "Ajouté ✓";
      add.disabled = true;
    }
  };
}

function closeDetail() {
  $("#sheet").hidden = true;
  $("#sheetBackdrop").hidden = true;
  document.body.style.overflow = "";
  if (state.tab === "journal") render();
}

function comboBlock() {
  const legs = state.combo;
  if (!legs.length) {
    return `<div class="card small muted">Aucune sélection. Dans un match, tapez une cote puis « + combiné ». Une sélection par match.</div>`;
  }
  const p = legs.reduce((s, l) => s * l.p, 1);
  const product = legs.reduce((s, l) => s * l.o, 1);
  const typed = parseOdds(store.get("comboOdds", ""));
  const o = typed || product;
  const ev = p * o - 1;
  const evLegs = legs.map((l) => l.p * l.o - 1);
  const stake = ev >= state.settings.minEdge ? stakeFor(p, o) : 0;
  const verdict = ev >= state.settings.minEdge
    ? `<span class="verdict good">✅ ${signedPct(ev)} · mise ${eur(stake)}</span>`
    : `<span class="verdict bad">❌ ${signedPct(ev)}</span>`;
  return `<div class="card">
    ${legs.map((l, i) => `<div class="leg"><span>${esc(l.home)} – ${esc(l.away)}<br><span class="muted small">${esc(l.label)} · proba ${pct(l.p)}</span></span>
      <span class="num" style="text-align:right">${odd(l.o)}<br><span class="small ${evLegs[i] >= 0 ? "pos" : "neg"}">${signedPct(evLegs[i])}</span><br><button class="mini" data-unleg="${i}">retirer</button></span></div>`).join("")}
    <div class="row" style="justify-content:space-between;margin-top:8px"><span>Probabilité que tout passe</span><b class="num">${pct(p, 1)}</b></div>
    <div class="row" style="justify-content:space-between"><span>Cote juste du combiné</span><b class="num">${odd(1 / p)}</b></div>
    <label class="field"><span>Cote combinée (laissez vide = produit ${odd(product)} ; saisissez-la si un bonus combiné s'applique)</span>
      <input id="comboOdds" inputmode="decimal" value="${esc(store.get("comboOdds", ""))}" placeholder="${odd(product)}"></label>
    <div class="row" style="justify-content:space-between">${verdict}
      <span class="row"><button class="btn small secondary" id="comboClear">Vider</button>${stake > 0 ? `<button class="btn small" id="comboAdd" data-stake="${stake}">Ajouter au suivi</button>` : ""}</span></div>
    <p class="muted small" style="margin:8px 0 0">Les marges des bookmakers se multiplient : un combiné n'est intéressant que si <b>chaque</b> sélection est déjà ✅, ou si un bonus combiné compense.</p>
  </div>`;
}

/* ------------------------------------------------------------------ "Aujourd'hui" tab */
const LEG_MARKETS = ["home", "draw", "away", "home_or_draw", "away_or_draw", "home_or_away", "over25", "under25"];
const COMBO_TARGETS = [1.5, 2, 3, 5, 10];
const WINDOWS = { today: "Aujourd'hui", tomorrow: "Demain", "3d": "3 jours" };
const dayKey = (d) => new Intl.DateTimeFormat("fr-CA", { timeZone: tzParis }).format(d);

function inWindow(m, win) {
  const k = new Date(m.kickoff);
  const now = new Date();
  if (k <= now) return false;
  if (win === "today") return dayKey(k) === dayKey(now);
  if (win === "tomorrow") return dayKey(k) === dayKey(new Date(now.getTime() + 864e5));
  return k - now <= 3 * 864e5;
}

/* Price you can expect: your French bookmakers if known (real), else the market average (estimate). */
function estOdds(m, key) {
  const fr = bestFr(m, key);
  if (fr) return { odds: fr.odds, src: fr.book, real: true };
  const a = m.odds?.average;
  if (a && a[key]) return { odds: a[key], src: "moyenne marché", real: false };
  const pair = { home_or_draw: ["home", "draw"], away_or_draw: ["away", "draw"], home_or_away: ["home", "away"] }[key];
  if (pair && a && a[pair[0]] && a[pair[1]]) return { odds: 1 / (1 / a[pair[0]] + 1 / a[pair[1]]), src: "estimée", real: false };
  const ou = m.odds?.ou25_average;
  if (ou && key === "over25") return { odds: ou[0], src: "moyenne marché", real: false };
  if (ou && key === "under25") return { odds: ou[1], src: "moyenne marché", real: false };
  return null;
}

function dayLegs(win) {
  const legs = [];
  for (const m of allEvents()) {
    if (!m.market || !inWindow(m, win)) continue; // model-only matches never feed advice (audit)
    for (const key of LEG_MARKETS) {
      const p = m.prob[key];
      const e = estOdds(m, key);
      if (!p || !e || e.odds <= 1.04) continue;
      legs.push({ m, key, p, o: e.odds, src: e.src, real: e.real, ev: p * e.odds - 1 });
    }
  }
  return legs;
}

/* Highest-probability selection whose total odds reach `target`, one leg per match, up to 4 legs.
   Maths: each extra leg adds a bookmaker margin, so fewer legs is always better at equal odds. */
function bestCombo(legs, target, minLegs = 1) {
  // Any leg can matter (a 46 % single at 2.04 beats two 67 % legs), so keep a wide pool;
  // the probability-bound pruning below keeps the search fast.
  const pool = legs.filter((l) => l.p >= 0.15 && l.o >= 1.08).sort((a, b) => b.p - a.p).slice(0, 60);
  let best = null;
  const walk = (start, chosen, prob, odds) => {
    if (chosen.length >= minLegs && odds >= target) {
      if (!best || prob > best.prob + 1e-9 || (Math.abs(prob - best.prob) < 1e-9 && odds > best.odds)) {
        best = { legs: [...chosen], prob, odds };
      }
      return;
    }
    if (chosen.length >= 4) return;
    for (let i = start; i < pool.length; i++) {
      const l = pool[i];
      if (chosen.some((c) => c.m.id === l.m.id)) continue;
      if (best && prob * l.p <= best.prob) continue; // cannot beat the best anymore
      chosen.push(l);
      walk(i + 1, chosen, prob * l.p, odds * l.o);
      chosen.pop();
    }
  };
  walk(0, [], 1, 1);
  return best;
}

function ticketText(c) {
  const lines = c.legs.map((l, i) => `${i + 1}) ${l.m.home} – ${l.m.away} (${fmtShort.format(new Date(l.m.kickoff))}) : ${pickLabel(l.m, l.key)} @ ${odd(l.o)}`);
  return `Ticket Cote Juste\n${lines.join("\n")}\nCote totale ≈ ${odd(c.odds)} · ${pct(c.prob)} de chances`;
}

function logTicket(c, odds, stake) {
  const now = new Date().toISOString();
  if (c.legs.length === 1) {
    const l = c.legs[0];
    state.bets.unshift({
      id: `${Date.now()}`, matchId: l.m.id, league: l.m.league, kickoff: l.m.kickoff, home: l.m.home, away: l.m.away,
      market: l.key, label: pickLabel(l.m, l.key), book: l.real ? l.src : undefined,
      odds, stake, prob: l.p, ev: l.p * odds - 1, status: "pending", createdAt: now,
    });
  } else {
    state.bets.unshift({
      id: `${Date.now()}`, matchId: null, league: null, kickoff: c.legs.map((l) => l.m.kickoff).sort().at(-1),
      legs: c.legs.map((l) => ({ matchId: l.m.id, home: l.m.home, away: l.m.away, market: l.key, label: pickLabel(l.m, l.key), o: l.o })),
      label: `Combiné ×${c.legs.length}`, odds, stake, prob: c.prob, ev: c.prob * odds - 1, status: "pending", createdAt: now,
    });
  }
  store.set("bets", state.bets);
}

function comboCard(c, title, id) {
  const ev = c.prob * c.odds - 1;
  const value = ev >= state.settings.minEdge && c.legs.every((l) => l.real && adviceOk(l.m, l.key));
  const stake = value ? stakeFor(c.prob, c.odds) : Math.round(Math.min(0.01, state.settings.maxStakePct) * state.settings.bankroll * 100) / 100;
  const gain = stake * (c.odds - 1);
  return `<div class="card" id="${id}">
    <div class="row" style="justify-content:space-between"><b>${title}</b><span class="pill ${value ? "" : "neutral"}">${pct(c.prob)} de chances</span></div>
    ${c.legs.map((l) => `<div class="leg"><span>${esc(l.m.home)} – ${esc(l.m.away)}<br><span class="muted small">${esc(pickLabel(l.m, l.key))} · ${pct(l.p)} · ${fmtShort.format(new Date(l.m.kickoff))}</span></span>
      <span class="num" style="text-align:right">${odd(l.o)}<br><span class="muted small">${esc(l.src)}</span></span></div>`).join("")}
    <div class="row" style="justify-content:space-between;margin-top:8px"><span>Cote totale ${c.legs.some((l) => !l.real) ? "estimée" : ""}</span><b class="num">${odd(c.odds)}</b></div>
    <div class="row" style="justify-content:space-between"><span>Cote juste (sans marge)</span><span class="num">${odd(1 / c.prob)}</span></div>
    <div class="row" style="justify-content:space-between"><span>Espérance</span><span class="num ${ev >= 0 ? "pos" : "neg"}">${signedPct(ev)}</span></div>
    <div class="notice ${value ? "info" : "warn"} small" style="margin-bottom:6px">${value
      ? `✅ Rentable en moyenne. Mise conseillée <b>${eur(stake)}</b> → gain possible ${eur(gain)}.`
      : `Mise plaisir uniquement : <b>${eur(stake)}</b> max (gain possible ${eur(gain)}). En moyenne le bookmaker garde ${signedPct(-ev).replace("+", "")} de la mise sur ce ticket.`}</div>
    <div class="row"><button class="btn small" data-copy="${id}">Copier le ticket</button>
      <button class="btn small secondary" data-play="${id}" data-stake="${stake}">J'ai joué ce ticket</button></div>
  </div>`;
}

/* ------------------------------------------------------------------ guaranteed-profit tools */
const OUTCOME_GROUPS = [["home", "draw", "away"], ["over25", "under25"]];
const outcomeGroups = (m) => (m.sport ? [["home", "away"]] : OUTCOME_GROUPS);
const TYPED = "Cote saisie";

/* Prices the user can actually take: the French books ticked in Settings (+ `extra`, e.g. the
   freebet's bookmaker) and the odds the user typed. */
function allPrices(m, extra = null) {
  const books = Object.fromEntries(
    Object.entries(m.french_odds?.books || {}).filter(([b]) => state.settings.books.includes(b) || b === extra),
  );
  const typed = {};
  for (const k of ["home", "draw", "away", "over25", "under25"]) {
    const o = parseOdds(store.get(oddsKey(m.id, k), ""));
    if (o) typed[k] = o;
  }
  if (Object.keys(typed).length) books[TYPED] = typed;
  return books;
}

const bestPrice = (books, key, exclude) => {
  let best = null;
  for (const [b, row] of Object.entries(books)) {
    if (b === exclude || !(row[key] > 1)) continue;
    if (!best || row[key] > best.odds) best = { odds: row[key], book: b };
  }
  return best;
};

/* Surebets: best prices covering all outcomes for less than 100 % -> profit whatever happens. */
function surebets() {
  const found = [];
  let closest = null;
  for (const m of state.data.matches) {
    if (new Date(m.kickoff) <= new Date()) continue;
    const books = allPrices(m);
    if (Object.keys(books).length < 2) continue;
    for (const group of OUTCOME_GROUPS) {
      const picks = group.map((k) => ({ key: k, ...(bestPrice(books, k) || {}) }));
      if (picks.some((p) => !p.odds)) continue;
      const sum = picks.reduce((s, p) => s + 1 / p.odds, 0);
      const item = { m, picks, sum };
      if (sum < 1) found.push(item);
      if (!closest || sum < closest.sum) closest = item;
    }
  }
  return { found: found.sort((a, b) => a.sum - b.sum), closest };
}

/* Freebet (stake not returned) on outcome X at the freebet's bookmaker, other outcomes covered
   elsewhere so that the profit is identical whatever the result:
   cover stake s_j = F (oX-1) / o_j, guaranteed profit = F (oX-1) (1 - sum 1/o_j). */
function freebetPlans(freeBook, amount) {
  const plans = [];
  for (const m of allEvents()) {
    if (new Date(m.kickoff) <= new Date()) continue;
    const books = allPrices(m, freeBook);
    const own = books[freeBook];
    if (!own) continue;
    for (const group of outcomeGroups(m)) {
      for (const X of group) {
        const oX = own[X];
        if (!(oX > 1)) continue;
        const covers = group.filter((k) => k !== X).map((k) => ({ key: k, ...(bestPrice(books, k, freeBook) || {}) }));
        if (covers.some((c) => !c.odds)) continue;
        const rate = (oX - 1) * (1 - covers.reduce((s, c) => s + 1 / c.odds, 0));
        if (rate <= 0) continue;
        plans.push({
          m, X, oX, rate,
          covers: covers.map((c) => ({ ...c, stake: Math.round((amount * (oX - 1) / c.odds) * 100) / 100 })),
          profit: Math.round(amount * rate * 100) / 100,
        });
      }
    }
  }
  return plans.sort((a, b) => b.rate - a.rate).slice(0, 5);
}

function guaranteedBlock() {
  const fbBook = FR_BOOKS.includes(store.get("fbBook", "Winamax")) ? store.get("fbBook", "Winamax") : "Winamax";
  const fbAmount = Number(store.get("fbAmount", 10)) || 10;
  const plans = freebetPlans(fbBook, fbAmount);
  state.fbPlans = plans;
  const { found, closest } = surebets();
  const lbl = (k) => MARKETS.find((x) => x.key === k).short;
  const bookOptions = FR_BOOKS.map((b) => `<option ${b === fbBook ? "selected" : ""}>${b}</option>`).join("");

  const planHtml = plans.length ? plans.map((p, i) => `<div class="card" style="padding:10px 12px">
      <div class="match-head"><span>${esc(leagueLabel(p.m.league))} · ${fmtShort.format(new Date(p.m.kickoff))}</span><span class="pill">+${eur(p.profit)} garantis</span></div>
      <div style="font-weight:650;margin:3px 0">${esc(p.m.home)} – ${esc(p.m.away)}</div>
      <div class="leg"><span>Freebet ${eur(fbAmount)} sur <b>${esc(lbl(p.X))}</b></span><span class="num">${esc(fbBook)} ${odd(p.oX)}</span></div>
      ${p.covers.map((c) => `<div class="leg"><span>Couvrir <b>${esc(lbl(c.key))}</b> : miser ${eur(c.stake)}</span><span class="num">${esc(c.book)} ${odd(c.odds)}</span></div>`).join("")}
      <div class="row" style="justify-content:space-between;margin-top:6px"><span class="muted small">Conversion ${pct(p.rate)} · vérifiez les cotes avant de miser</span>
        <button class="mini" data-fbplay="${i}">J'ai joué</button></div>
    </div>`).join("")
    : `<div class="card small muted">Aucune cote disponible pour ce bookmaker pour l'instant.</div>`;

  const sureHtml = found.length
    ? found.map((s) => `<div class="card" style="padding:10px 12px"><b>${esc(s.m.home)} – ${esc(s.m.away)}</b> · gain garanti ${pct(1 / s.sum - 1, 1)}
        ${s.picks.map((p) => `<div class="leg"><span>${esc(lbl(p.key))} : ${pct((1 / p.odds) / s.sum, 1)} de la mise totale</span><span class="num">${esc(p.book)} ${odd(p.odds)}</span></div>`).join("")}</div>`).join("")
    : `<div class="card small muted">Aucun surebet en ce moment${closest ? ` (le plus proche : ${esc(closest.m.home)} – ${esc(closest.m.away)}, ${pct(closest.sum, 1)} au lieu de moins de 100 %)` : ""}. C'est normal en France : la loi plafonne le taux de retour aux joueurs, les marges sont trop fortes pour l'arbitrage.</div>`;

  return `<h2>💰 Gains garantis</h2>
    <div class="notice info small">Les seuls gains <b>sûrs</b> accessibles à un particulier : convertir les freebets (bonus de bienvenue, promos) en argent réel en couvrant les autres issues chez un autre bookmaker, et les rares erreurs de cotes (surebets).</div>
    <h3>Convertir un freebet</h3>
    <div class="card"><div class="row">
      <label class="field" style="flex:1;margin:0"><span>Freebet chez</span><select id="fbBook">${bookOptions}</select></label>
      <label class="field" style="width:110px;margin:0"><span>Montant (€)</span><input id="fbAmount" inputmode="decimal" value="${fbAmount}"></label>
    </div><p class="muted small" style="margin:8px 0 0">Le freebet ne rend pas la mise : la meilleure conversion est en général sur une cote de 3 à 5, couverte ailleurs. Il faut un compte chez les bookmakers de couverture.</p></div>
    ${planHtml}
    <h3>Surebets</h3>${sureHtml}`;
}

/* ------------------------------------------------------------------ bonus plan (matched betting)
   The only gain open to everyone: bookmakers' bonuses. Every bet is covered at another bookmaker,
   so the result of the match does not matter. Bonuses are typed by the user (no public source). */
const BONUS_TYPES = {
  refund_fb: "1er pari remboursé en freebet",
  refund_cash: "1er pari remboursé en argent",
  freebet: "Freebet offert",
};
const FB_VALUE = 0.65;      // a freebet converts to about 65 % of its value in cash (conservative)
const CASH_VALUE = 0.95;    // cash refund, usually to wager once more
const QUAL_MIN_ODDS = 1.5;  // usual minimum odds of welcome offers
const round2 = (v) => Math.round(v * 100) / 100;
const loadBonus = () => store.get("bonus", {});
const saveBonus = (b) => store.set("bonus", b);

/* "First bet refunded": stake A on X at the bonus bookmaker, the other outcomes covered elsewhere.
   Cover c_j = A (oX - r) / o_j makes every result worth the same:
   profit = A (oX - 1) - sum c_j  (r = value of the refund: freebet ~0.65, cash ~0.95). */
function qualifyingPlans(book, amount, r) {
  const plans = [];
  const now = Date.now();
  for (const m of allEvents()) {
    const k = new Date(m.kickoff).getTime();
    if (k <= now + 30 * 60e3 || k > now + 3 * 864e5) continue;
    const books = allPrices(m, book);
    const own = books[book];
    if (!own) continue;
    for (const group of outcomeGroups(m)) {
      for (const X of group) {
        const oX = own[X];
        if (!(oX >= QUAL_MIN_ODDS) || oX <= r) continue;
        const covers = group.filter((x) => x !== X).map((x) => ({ key: x, ...(bestPrice(books, x, book) || {}) }));
        if (covers.some((c) => !c.odds)) continue;
        const cs = covers.map((c) => ({ ...c, stake: round2(amount * (oX - r) / c.odds) }));
        const cost = cs.reduce((t, c) => t + c.stake, 0);
        plans.push({ m, X, oX, covers: cs, cost, profit: round2(amount * (oX - 1) - cost) });
      }
    }
  }
  return plans.sort((a, b) => b.profit - a.profit);
}

const matchLine = (m) => `${sportIcon(m) ? `${sportIcon(m)} ` : ""}${esc(m.home)} – ${esc(m.away)} · ${esc(fmtShort.format(new Date(m.kickoff)))}`;
const betLine = (n, book, stake, label, o, note = "") => `<div class="leg"><span><b>${n}.</b> Chez <b>${esc(book)}</b> : misez <b class="num">${eur(stake)}</b>${note} sur <b>${esc(label)}</b></span><span class="num">${odd(o)}</span></div>`;

function gainPlanBlock() {
  const bonus = loadBonus();
  const entries = FR_BOOKS.filter((b) => bonus[b]?.type).map((b) => [b, bonus[b]]);
  const earned = entries.reduce((t, [, x]) => t + (x.gain || 0), 0);
  const ctx = state.planCtx = {};
  let html = `<div class="row" style="justify-content:space-between;align-items:baseline;margin:4px 0 8px">
      <span style="font-size:19px;font-weight:750">💰 Plan de gain</span>
      ${entries.length ? `<span class="pill ${earned >= 0 ? "" : "neutral"}">Bilan ${earned >= 0 ? "+" : ""}${eur(earned)}</span>` : ""}</div>`;

  // 1. Bets waiting for their result
  for (const [book, x] of entries.filter(([, e]) => e.stage === "waiting" && e.bet)) {
    const b = x.bet;
    const score = state.results[b.matchId];
    const known = score ? outcomeWon(b.X, score[0], score[1]) : null;
    const hint = known == null ? "" : `<p class="small" style="margin:6px 0 0">Score connu ${score[0]}-${score[1]} : le pari chez ${esc(book)} a <b>${known ? "gagné" : "perdu"}</b>.</p>`;
    const started = new Date(b.kickoff) <= new Date();
    html += `<div class="card"><div class="match-head"><span>${esc(book)} · en attente</span><span class="num">${esc(fmtShort.format(new Date(b.kickoff)))}</span></div>
      <div style="margin:4px 0">${esc(b.home)} – ${esc(b.away)} : <b>${esc(b.label)}</b> à ${odd(b.oX)} chez ${esc(book)}</div>
      ${started ? `<div class="small">Après le match : ce pari a-t-il gagné ?</div>${hint}
        <div class="row" style="margin-top:8px"><button class="btn small good" data-plan="won" data-book="${esc(book)}">Gagné</button>
        <button class="btn small bad" data-plan="lost" data-book="${esc(book)}">Perdu${x.type === "refund_fb" ? " (freebet reçu)" : " (remboursé)"}</button></div>`
        : `<div class="muted small">Rien à faire avant la fin du match.</div>`}</div>`;
  }

  // 2. The next action: a freebet to convert first, then a qualifying bet
  const fb = entries.find(([, e]) => e.stage === "freebet");
  const qual = entries.find(([, e]) => e.stage === "qualify");
  if (fb) {
    const [book, x] = fb;
    const p = freebetPlans(book, x.amount)[0];
    if (p) {
      ctx.fb = { book, p };
      html += `<div class="card"><div class="match-head"><span>Étape du jour · convertir le freebet ${esc(book)}</span><span class="pill">+${eur(p.profit)} garantis</span></div>
        <div style="font-weight:650;margin:4px 0">${matchLine(p.m)}</div>
        ${betLine(1, book, x.amount, pickLabel(p.m, p.X), p.oX, " de <b>freebet</b>")}
        ${p.covers.map((c, i) => betLine(i + 2, c.book, c.stake, pickLabel(p.m, c.key), c.odds)).join("")}
        <p class="small" style="margin:8px 0 4px">Quel que soit le résultat, vous gagnez <b>${eur(p.profit)}</b> en argent réel.</p>
        <p class="muted small" style="margin:0 0 6px">Argent à avancer : ${eur(p.covers.reduce((t, c) => t + c.stake, 0))}, rendu après le match.</p>
        <div class="row" style="justify-content:space-between"><span class="muted small">Vérifiez les cotes avant de miser.</span>
          <button class="btn small" data-plan="fbdone">C'est fait</button></div></div>`;
    } else {
      html += `<div class="card small">Freebet ${esc(book)} de ${eur(x.amount)} à convertir : pas de match couvrable pour l'instant (il faut des cotes chez ${esc(book)} et un compte chez un autre bookmaker). Revenez après le prochain relevé des cotes.</div>`;
    }
  } else if (qual) {
    const [book, x] = qual;
    const r = x.type === "refund_cash" ? CASH_VALUE : FB_VALUE;
    const p = qualifyingPlans(book, x.amount, r)[0];
    if (p) {
      ctx.qual = { book, p };
      const lost = round2(x.amount * (p.oX - r) - x.amount - p.cost);
      html += `<div class="card"><div class="match-head"><span>Étape du jour · bonus ${esc(book)}</span><span class="pill ${p.profit >= 0 ? "" : "neutral"}">${p.profit >= 0 ? "+" : ""}${eur(p.profit)} prévus</span></div>
        <div style="font-weight:650;margin:4px 0">${matchLine(p.m)}</div>
        ${betLine(1, book, x.amount, pickLabel(p.m, p.X), p.oX, " (votre 1er pari)")}
        ${p.covers.map((c, i) => betLine(i + 2, c.book, c.stake, pickLabel(p.m, c.key), c.odds)).join("")}
        <p class="small" style="margin:8px 0 4px">Si le pari ${esc(book)} gagne : <b>${eur(p.profit)}</b> tout de suite. S'il perd : ${eur(lost)} tout de suite + ${x.type === "refund_fb" ? `un freebet de ${eur(x.amount)} que l'app vous fera convertir (≈ ${eur(x.amount * r)})` : `${eur(x.amount)} remboursés`}.</p>
        <p class="muted small" style="margin:0 0 6px">Argent à avancer : ${eur(x.amount + p.cost)} au total, rendu après le match.</p>
        <div class="row" style="justify-content:space-between"><span class="muted small">Vérifiez les cotes et la cote minimale de l'offre.</span>
          <button class="btn small" data-plan="qualdone">C'est fait</button></div></div>`;
    } else {
      html += `<div class="card small">Bonus ${esc(book)} : pas de match couvrable pour l'instant (cote ≥ ${odd(QUAL_MIN_ODDS)} chez ${esc(book)} + un compte chez un autre bookmaker). Revenez après le prochain relevé des cotes.</div>`;
    }
  } else if (!entries.some(([, e]) => e.stage === "waiting")) {
    html += `<div class="card small">${entries.length
      ? "✓ Tous vos bonus sont convertis. Ajoutez le prochain (freebet, promo, offre de bienvenue) ci-dessous."
      : "Les bookmakers offrent des bonus (1er pari remboursé, freebets). L'app les transforme en argent réel <b>quel que soit le résultat</b> : chaque pari est couvert chez un autre bookmaker. Indiquez vos bonus ci-dessous, l'app vous dit quoi miser et où."}</div>`;
  }

  // 3. Bonus list
  const rows = FR_BOOKS.map((b) => {
    const x = bonus[b] || {};
    const st = !x.type ? "" : x.stage === "done" ? `✓ fait${x.gain ? ` (${x.gain >= 0 ? "+" : ""}${eur(x.gain)})` : ""} <button class="mini" data-plan="again" data-book="${b}">Nouveau</button>`
      : x.stage === "waiting" ? "en attente" : x.stage === "freebet" ? "freebet à convertir" : "à jouer";
    return `<div class="row" style="padding:6px 0;border-top:1px solid var(--line);flex-wrap:wrap;gap:6px">
      <b style="width:74px">${b}</b>
      <select data-bonus="${b}" data-field="type" style="flex:1;min-width:150px"><option value="">Pas de bonus</option>
        ${Object.entries(BONUS_TYPES).map(([k, v]) => `<option value="${k}" ${x.type === k ? "selected" : ""}>${v}</option>`).join("")}</select>
      <input data-bonus="${b}" data-field="amount" inputmode="decimal" style="width:64px" value="${x.amount ?? ""}" placeholder="€">
      <span class="muted small" style="width:100%">${st}</span></div>`;
  }).join("");
  html += `<details id="bonusSetup" class="card" ${!entries.length || store.get("bonusOpen", false) ? "open" : ""}>
    <summary><b>Mes bonus</b> <span class="muted small">offres de bienvenue, freebets</span></summary>
    <p class="muted small">Recopiez l'offre affichée par le bookmaker (montant maximum). Pour couvrir, il faut un compte chez au moins un autre bookmaker (Réglages → Mes bookmakers). Les sommes de couverture restent bloquées jusqu'au match.</p>
    ${rows}</details>`;
  return html;
}

/* ------------------------------------------------------------------ betting assistant */
const REF_NAMES = { Pinnacle: "Pinnacle", Betfair: "la bourse Betfair", PS: "Pinnacle", BFE: "la bourse Betfair",
  Avg: "la moyenne du marché", FR: "le consensus des bookmakers français" };
const SHARP_SOURCES = new Set(["Pinnacle", "Betfair", "PS", "BFE"]);

function refInfo(m) {
  const src = m.reference_source;
  const pub = state.data.reference_odds_published;
  const at = m.reference_at ? new Date(m.reference_at) : (src && src !== "FR" && pub ? new Date(pub) : null);
  return { name: REF_NAMES[src] || src || "–", sharp: SHARP_SOURCES.has(src), at };
}

/* Value bets at the user's bookmakers: real prices only, best probability first
   (the user wants the bets most likely to win among the profitable ones). */
function assistantBlock(legs, win) {
  const minEdge = state.settings.minEdge;
  const bestPerMatch = new Map();  // one bet per match: outcomes of a match are correlated
  for (const l of legs) {
    if (!l.real || l.ev < minEdge || !adviceOk(l.m, l.key)) continue;
    const cur = bestPerMatch.get(l.m.id);
    if (!cur || l.ev > cur.ev) bestPerMatch.set(l.m.id, l);
  }
  const toPlay = [...bestPerMatch.values()].sort((a, b) => b.p - a.p || b.ev - a.ev);
  state.todayPicks = toPlay;
  // Portfolio rule (as pros do): simultaneous bets share one exposure budget.
  const rawStakes = toPlay.map((l) => stakeFor(l.p, l.o));
  const budget = state.settings.dailyExposure * state.settings.bankroll;
  const totalRaw = rawStakes.reduce((s, x) => s + x, 0);
  const scale = totalRaw > budget && totalRaw > 0 ? budget / totalRaw : 1;
  const stakes = rawStakes.map((s) => Math.round(s * scale * 100) / 100);
  const fetched = state.data.french_odds?.fetched_at ? new Date(state.data.french_odds.fetched_at) : null;
  const when = { today: "aujourd'hui", tomorrow: "demain", "3d": "sur 3 jours" }[win];

  if (!fetched) {
    return `<div class="card">Cotes des bookmakers indisponibles pour l'instant.</div>`;
  }
  if (!toPlay.length) {
    return `<div class="card" style="text-align:center;padding:22px 16px">
        <div style="font-size:34px">✋</div>
        <div style="font-size:19px;font-weight:750;margin:6px 0">Rien à jouer ${esc(when)}</div>
        <div>Ne misez pas.</div>
        <p class="muted small" style="margin:10px 0 0">Cotes vérifiées le ${esc(fmtShort.format(fetched))}.</p>
      </div>`;
  }
  let html = `<div style="font-size:19px;font-weight:750;margin:4px 0 8px">✅ ${toPlay.length} pari${toPlay.length > 1 ? "s" : ""} à jouer ${esc(when)}</div>`;
  html += toPlay.map((l, i) => {
    const k = new Date(l.m.kickoff);
    const icon = sportIcon(l.m);
    return `<article class="card"${l.m.sport ? "" : ` data-match="${esc(l.m.id)}"`}>
      <div class="match-head"><span>${icon ? `${icon} ` : ""}${esc(l.m.home)} – ${esc(l.m.away)}</span><span class="num">${esc(fmtShort.format(k))}</span></div>
      <div style="font-size:17px;font-weight:750;margin:6px 0 2px">${esc(pickLabel(l.m, l.key))}</div>
      <div style="font-size:15px">chez <b>${esc(l.src)}</b> · cote <b class="num">${odd(l.o)}</b> · mise <b class="num">${eur(stakes[i])}</b></div>
      <div class="row" style="justify-content:space-between;margin-top:8px">
        <span class="muted small">${pct(l.p)} de chances · seulement si cote ≥ ${odd(minOdds(l.p))}</span>
        <button class="mini" data-single="${i}" data-stake="${stakes[i]}">J'ai joué</button></div>
    </article>`;
  }).join("");
  html += `<p class="muted small">Vérifiez la cote sur le site avant de miser. Ces paris sont au juste prix ou mieux, sans gain garanti : votre CLV (Suivi) dira sur la durée s'ils vous rapportent.</p>`;
  return html;
}

/* ------------------------------------------------------------------ boosted-odds checker */
function boostMatches() {
  const now = new Date();
  return state.data.matches.filter((m) => m.market && new Date(m.kickoff) > now); // no advice without reference odds
}

function boostResultHtml() {
  const m = state.data.matches.find((x) => x.id === store.get("boostMatch", ""));
  const key = store.get("boostMarket", "home");
  const p = m?.prob[key];
  if (!m || !p) return `<p class="muted small" style="margin:6px 0 0">Choisissez le match et l'issue du boost.</p>`;
  if (!adviceOk(m, key)) return `<p class="muted small" style="margin:6px 0 0">Pas de cote Pinnacle récente pour ce match : impossible de juger un boost de façon fiable. Réessayez dans les 30 h avant le match.</p>`;
  const o = parseOdds(store.get("boostOdds", ""));
  const head = `<div class="row" style="justify-content:space-between;margin-top:6px"><span class="small">Probabilité ${pct(p, 1)} · juste ${odd(1 / p)}</span></div>
    <div class="row" style="justify-content:space-between"><span>Boost rentable si cote ≥</span><b class="num" style="font-size:17px">${odd(minOdds(p))}</b></div>`;
  if (!o) return head;
  const ev = p * o - 1;
  const stake = stakeFor(p, o);
  const verdict = ev >= state.settings.minEdge
    ? `<div class="notice info small" style="margin:6px 0 0"><span class="verdict good">✅ ${signedPct(ev)}</span> Boost rentable. Mise conseillée <b>${eur(stake)}</b> (souvent plafonnée par le bookmaker sur les boosts).
        <div style="margin-top:6px"><button class="btn small" id="boostPlay" data-stake="${stake}">J'ai joué ce boost</button></div></div>`
    : ev > 0
      ? `<div class="notice small" style="margin:6px 0 0"><span class="verdict">≈ ${signedPct(ev)}</span> Légèrement positif, sous la marge de sécurité de ${pct(state.settings.minEdge)} : à éviter ou mise minimale.</div>`
      : `<div class="notice warn small" style="margin:6px 0 0"><span class="verdict bad">❌ ${signedPct(ev)}</span> Même boostée, cette cote reste sous la cote juste : le boost est un appât.</div>`;
  return head + verdict;
}

function boostBlock() {
  const list = boostMatches();
  if (!list.length) return "";
  let sel = store.get("boostMatch", "");
  if (!list.some((m) => m.id === sel)) { sel = list[0].id; store.set("boostMatch", sel); }
  const key = store.get("boostMarket", "home");
  const matchOptions = list.map((m) => `<option value="${esc(m.id)}" ${m.id === sel ? "selected" : ""}>${esc(fmtShort.format(new Date(m.kickoff)))} · ${esc(m.home)} – ${esc(m.away)}</option>`).join("");
  const marketOptions = LEG_MARKETS.map((k) => `<option value="${k}" ${k === key ? "selected" : ""}>${esc(MARKETS.find((x) => x.key === k).label)}</option>`).join("");
  return `<h2>🚀 Vérifier une cote boostée</h2>
    <div class="card">
      <p class="small" style="margin:0 0 6px">Les cotes boostées (« super cotes ») dépassent parfois le juste prix : vérifiez-les ici avant de jouer.</p>
      <label class="field" style="margin:6px 0"><span>Match</span><select id="boostMatch">${matchOptions}</select></label>
      <div class="row">
        <label class="field" style="flex:1;margin:0"><span>Issue boostée</span><select id="boostMarket">${marketOptions}</select></label>
        <label class="field" style="width:100px;margin:0"><span>Cote boostée</span><input id="boostOdds" inputmode="decimal" placeholder="cote" value="${esc(store.get("boostOdds", ""))}"></label>
      </div>
      <div id="boostResult">${boostResultHtml()}</div>
      <p class="muted small" style="margin:8px 0 0">Boost sur plusieurs matchs : ajoutez chaque sélection au combiné perso (« Mon combiné perso », plus bas) et tapez la cote boostée totale.</p>
    </div>`;
}

function viewPicks() {
  const win = store.get("todayWindow", "today");
  const target = store.get("comboTarget", 2);
  const legs = dayLegs(win);
  const chipsWin = Object.entries(WINDOWS).map(([k, v]) => `<button class="chip ${k === win ? "active" : ""}" data-window="${k}">${v}</button>`).join("");
  let html = limitBanner() + `<div class="chips">${chipsWin}</div>`;

  html += gainPlanBlock();
  html += `<h2 style="margin-top:18px">Paris au-dessus du juste prix</h2>`;
  html += assistantBlock(legs, win);

  // Everything else stays out of the way: one closed block at the bottom.
  html += `<details id="moreTools" class="card" style="margin-top:18px" ${store.get("toolsOpen", false) ? "open" : ""}>
    <summary><b>Autres outils</b> <span class="muted small">boosts, freebets, combinés</span></summary>`;
  html += boostBlock();
  html += guaranteedBlock();


  // 3. Combo of the day
  const chipsTarget = COMBO_TARGETS.map((t) => `<button class="chip ${t === target ? "active" : ""}" data-target="${t}">cote ≥ ${odd(t)}</button>`).join("");
  html += `<h2>Le ticket le plus sûr</h2><div class="chips">${chipsTarget}</div>`;
  const best = bestCombo(legs, target, 1);
  const bestMulti = bestCombo(legs, target, 2);
  state.todayCombos = { best, bestMulti };
  if (!best) {
    html += `<div class="card small muted">Pas assez de matchs avec cotes pour atteindre une cote de ${odd(target)} sur cette période.</div>`;
  } else {
    html += comboCard(best, best.legs.length === 1 ? "Pari simple le plus sûr" : `Combiné ${best.legs.length} matchs`, "ticket-best");
    if (best.legs.length === 1 && bestMulti) {
      html += `<p class="muted small">Combiné le plus sûr pour la même cote : ${pct(bestMulti.prob)} de chances seulement (contre ${pct(best.prob)} en simple). Chaque match ajouté ajoute une marge du bookmaker.</p>`
        + comboCard(bestMulti, `Combiné ${bestMulti.legs.length} matchs`, "ticket-multi");
    }
  }
  html += `<p class="muted small">« Le plus sûr » = la plus forte probabilité de passer pour la cote visée. Une cote plus haute rapporte plus mais passe moins souvent : à espérance égale, on ne peut pas avoir les deux.</p>`;

  html += `<h2>Mon combiné perso</h2>${comboBlock()}
    <h2>Freebets et cotes boostées</h2>
    <div class="card small">
      <p><b>Cote boostée</b> : utilisez « Vérifier une cote boostée » plus haut, ou ouvrez le match et choisissez « Cote boostée ». Les boosts dépassent souvent la cote juste : c'est une source de valeur fréquente.</p>
      <p><b>Freebet</b> : ouvrez un match, choisissez « Freebet » et tapez les cotes du bookmaker. L'app indique l'issue qui convertit le mieux le freebet en argent réel (souvent une cote de 3 à 6, pas un favori).</p>
    </div></details>`;
  return html;
}

function viewJournal() {
  const bets = state.bets;
  const settled = bets.filter((b) => b.status === "won" || b.status === "lost");
  const staked = settled.reduce((s, b) => s + cashStake(b), 0);
  const profit = settled.reduce((s, b) => s + betProfit(b), 0);
  const roi = staked ? profit / staked : 0;
  const expected = settled.reduce((s, b) => s + b.stake * (b.ev || 0), 0);
  let html = limitBanner() + `<div class="kpis">
    <div class="kpi"><div class="v num ${profit >= 0 ? "pos" : "neg"}">${eur(profit)}</div><div class="l">Bénéfice (${settled.length} paris réglés)</div></div>
    <div class="kpi"><div class="v num ${roi >= 0 ? "pos" : "neg"}">${signedPct(roi)}</div><div class="l">Rendement (ROI)</div></div>
    <div class="kpi"><div class="v num">${eur(staked)}</div><div class="l">Total misé</div></div>
    <div class="kpi"><div class="v num">${eur(expected)}</div><div class="l">Gain « attendu » d'après l'espérance</div></div>
    ${(() => {
      const clvs = bets.map(clvOf).filter((v) => v != null);
      if (!clvs.length) return "";
      const avg = clvs.reduce((s, v) => s + v, 0) / clvs.length;
      return `<div class="kpi" style="grid-column:1/-1"><div class="v num ${avg >= 0 ? "pos" : "neg"}">${signedPct(avg)}</div>
        <div class="l">CLV moyen sur ${clvs.length} paris : votre cote comparée au dernier prix Pinnacle relevé après votre pari, avant le match. Positif sur la durée = vous battez le marché, même si les résultats tardent. C'est le juge le plus rapide : une centaine de paris suffit à se faire une idée.</div></div>`;
    })()}
  </div>
  <p class="muted small">Sur moins de 200 paris, l'écart entre gain réel et gain attendu est surtout dû au hasard. Jugez la méthode sur la durée.</p>`;
  if (!bets.length) {
    return html + `<div class="empty">Aucun pari enregistré.<br><span class="small">Dans « Aujourd'hui », appuyez sur « J'ai joué » après avoir misé.</span></div>` + journalTools();
  }
  html += bets.map((b) => {
    const status = { pending: "⏳ en cours", won: "✅ gagné", lost: "❌ perdu", void: "↩️ annulé" }[b.status];
    const pr = betProfit(b);
    const kind = b.freebet ? ' <span class="pill neutral">freebet</span>' : b.boosted ? ' <span class="pill neutral">boost</span>' : "";
    const title = b.legs
      ? `Combiné ${b.legs.length} sélections${kind}<div class="muted small" style="font-weight:400">${b.legs.map((l) => `${esc(l.home)}–${esc(l.away)} : ${esc(l.label)} @ ${odd(l.o)}`).join("<br>")}</div>`
      : `${esc(b.home)} – ${esc(b.away)}${kind}`;
    return `<div class="card" data-bet="${esc(b.id)}">
      <div class="match-head"><span>${b.league ? esc(leagueLabel(b.league)) + " · " : ""}${fmtShort.format(new Date(b.kickoff))}</span><span>${status}${b.score ? ` · ${esc(b.score)}` : ""}</span></div>
      <div style="font-weight:650;margin:4px 0">${title}</div>
      <div class="row small" style="justify-content:space-between">
        <span>${esc(b.label)} @ <b class="num">${odd(b.odds)}</b>${b.book ? ` (${esc(b.book)})` : ""} · ${b.freebet ? "freebet" : "mise"} ${eur(b.stake)}</span>
        <span class="num ${pr > 0 ? "pos" : pr < 0 ? "neg" : ""}">${b.status === "pending" ? `EV ${signedPct(b.ev || 0)}` : eur(pr)}${clvOf(b) != null ? `<br><span class="small ${clvOf(b) >= 0 ? "pos" : "neg"}">CLV ${signedPct(clvOf(b))}</span>` : ""}</span>
      </div>
      <div class="row" style="margin-top:8px">
        ${b.status === "pending" ? `<button class="btn small good" data-act="won">Gagné</button><button class="btn small bad" data-act="lost">Perdu</button><button class="btn small secondary" data-act="void">Annulé</button>` : `<button class="btn small secondary" data-act="pending">Rouvrir</button>`}
        <button class="btn small secondary" data-act="delete">Supprimer</button>
      </div>
    </div>`;
  }).join("");
  return html + journalTools();
}

function journalTools() {
  return `<h3>Sauvegarde</h3>
    <p class="muted small">Le suivi est stocké uniquement sur ce téléphone. Exportez-le de temps en temps.</p>
    <div class="row"><button class="btn secondary small" id="exportBets">Exporter</button>
    <label class="btn secondary small">Importer<input type="file" id="importBets" accept="application/json" hidden></label></div>`;
}

function viewMethod() {
  const bt = state.backtest;
  let html = `<div class="notice info"><b>En bref.</b> L'application estime la vraie probabilité de chaque issue, puis vous dit à partir de quelle cote un pari devient rentable en moyenne. Elle ne garantit aucun gain.</div>`;
  if (!bt || !bt.available) return html + `<p class="muted">Backtest indisponible.</p>` + responsible();

  const s = bt.scores_1x2;
  const w = bt.weights;
  html += `<h2>1. D'où viennent les probabilités</h2>
    <p>Deux sources sont comparées sur ${bt.records.toLocaleString("fr-FR")} matchs passés (${esc(bt.period.from)} → ${esc(bt.period.to)}), sans jamais utiliser d'information postérieure au match :</p>
    <ul>
      <li><b>Modèle Dixon-Coles</b> : force d'attaque et de défense de chaque équipe, avantage du terrain, matchs récents pondérés davantage, xG utilisés quand ils existent.</li>
      <li><b>Marché « sharp »</b> : cotes dont on retire la marge (méthode « power », la meilleure des trois testées). Historique : Pinnacle jusqu'en 2025-26, puis la bourse Betfair (football-data.co.uk ne publie plus Pinnacle). Pour les conseils du jour : Pinnacle, relevé en même temps que les bookmakers français (The Odds API).</li>
    </ul>
    <div class="card"><table>
      <tr><th>Méthode (${bt.test_period.matches} matchs de test)</th><th>Log loss</th><th>Brier</th></tr>
      <tr><td>Hasard (1/3 chacun)</td><td class="num">${bt.baseline_uniform.logloss}</td><td class="num">${bt.baseline_uniform.brier}</td></tr>
      <tr><td>Modèle Dixon-Coles</td><td class="num">${s.model.logloss}</td><td class="num">${s.model.brier}</td></tr>
      <tr><td>Marché sharp</td><td class="num"><b>${s.market.logloss}</b></td><td class="num"><b>${s.market.brier}</b></td></tr>
    </table><p class="muted small">Plus c'est bas, mieux c'est.</p></div>
    <p>Résultat : le marché sharp prédit mieux que le modèle dans toutes les ligues. Le poids optimal du modèle, choisi sur la première moitié de la période, est de <b>${pct(w.model_1x2)}</b> en 1N2 et <b>${pct(w.model_ou25)}</b> en plus/moins de 2,5 buts. L'app suit donc surtout le marché, et le modèle sert de second avis (forme, xG, divergences à expliquer) et de solution de repli quand aucune cote n'existe.</p>

    <h2>2. Calibration</h2>
    <p class="muted small">Quand l'app annonce X %, l'issue arrive-t-elle X % du temps ? Les points doivent suivre la diagonale.</p>
    <div class="card">${calibrationSvg(bt.calibration)}</div>

    <h2>3. Peut-on gagner ?</h2>
    ${clvStudyBlock(bt.clv_study)}

    <h2>4. Par championnat</h2>
    <div class="card"><table><tr><th>Ligue</th><th>Matchs</th><th>Modèle</th><th>Marché</th></tr>
      ${Object.entries(bt.per_league || {}).map(([c, v]) => `<tr><td>${esc(leagueLabel(c))}</td><td class="num">${v.matches}</td><td class="num">${v.model_logloss}</td><td class="num">${v.market_logloss}</td></tr>`).join("")}
    </table></div>
    ${ratingsBlock()}
    <h2>Sources</h2>
    <p class="small">Résultats, xG et cotes : <a href="https://www.football-data.co.uk" target="_blank" rel="noopener">football-data.co.uk</a> · Actualités : Google Actualités (titres et liens vers les médias). Données mises à jour automatiquement chaque jour.</p>
    ${responsible()}`;
  return html;
}

/* Closing-line test of the assistant's rule (predictor/clv_study.py). */
function clvStudyBlock(cs) {
  const intro = `<p>La règle de l'assistant : jouer quand la cote d'un bookmaker dépasse le juste prix du marché « sharp ». Le juge le plus fiable n'est pas le bénéfice (trop dépendant de la chance) mais la <b>CLV</b> : la cote prise comparée au juste prix à la <b>clôture</b>, juste avant le match.</p>`;
  if (!cs?.references) return intro + `<p class="muted small">Étude disponible au prochain calcul du backtest.</p>`;
  const span = (b) => b.to == null ? `≥ ${signedPct(b.from)}` : `${signedPct(b.from)} à ${signedPct(b.to)}`;
  const table = (name, r) => `<div class="card"><b>Référence : ${esc(name === "Betfair" ? "bourse Betfair (avant-match)" : "Pinnacle")}</b>
      <table><tr><th>Avantage affiché</th><th>Paris</th><th>Affiché</th><th>À la clôture</th></tr>
      ${r.buckets.filter((b) => b.from >= 0).map((b) => `<tr><td>${span(b)}</td><td class="num">${b.bets}</td><td class="num">${signedPct(b.shown)}</td><td class="num ${b.closing >= 0 ? "pos" : "neg"}">${signedPct(b.closing)} <span class="muted small">± ${pct(b.ci95, 1)}</span></td></tr>`).join("")}
      </table></div>`;
  return intro + `<p class="small">Test sur ${esc(cs.soft_books)} (substituts des bookmakers français, dont l'historique n'est pas public ; leur marge est deux fois plus faible : c'est le cas le plus favorable).</p>
    ${Object.entries(cs.references).map(([n, r]) => table(n, r)).join("")}
    <div class="notice warn"><b>Conclusion honnête :</b> avec Pinnacle, l'avantage affiché disparaît à la clôture (≈ 0 %) : ces paris sont au juste prix, sans avantage prouvé. Avec la bourse Betfair d'avant-match, les « bonnes affaires » perdent nettement à la clôture : l'app ne s'en sert donc plus pour conseiller. Les conseils exigent désormais Pinnacle relevé en même temps que les bookmakers, moins de 36 h avant le match, et un seul pari par match. Votre CLV dans Suivi dira, après une centaine de paris, si cela vous rapporte réellement. Seul gain démontré : la conversion des bonus et freebets (Autres outils).</div>`;
}

function ratingsBlock() {
  const r = state.ratings;
  if (!r) return "";
  const codes = Object.keys(r);
  const sel = store.get("ratingsLeague", codes.includes("F1") ? "F1" : codes[0]);
  const t = r[sel];
  return `<h2>5. Classement de force (modèle)</h2>
    <select id="ratingsLeague" class="chip" style="padding:7px 10px">${codes.map((c) => `<option value="${c}" ${c === sel ? "selected" : ""}>${esc(leagueLabel(c))}</option>`).join("")}</select>
    <div class="card" style="margin-top:8px"><table><tr><th>#</th><th style="text-align:left">Équipe</th><th>Attaque</th><th>Défense</th></tr>
      ${(t?.teams || []).map((x, i) => `<tr><td>${i + 1}</td><td style="text-align:left">${esc(x.team)}</td><td class="num">${x.attack.toFixed(2)}</td><td class="num">${x.defence.toFixed(2)}</td></tr>`).join("")}
    </table><p class="muted small">Attaque : buts marqués vs moyenne (×). Défense : buts encaissés vs moyenne (×, plus bas = meilleur). Avantage domicile : ×${t ? Math.exp(t.home_advantage).toFixed(2) : "–"}.</p></div>`;
}

function calibrationSvg(points) {
  if (!points?.length) return `<p class="muted">–</p>`;
  const W = 300, H = 300, pad = 30;
  const x = (v) => pad + v * (W - 2 * pad);
  const y = (v) => H - pad - v * (H - 2 * pad);
  const maxN = Math.max(...points.map((p) => p.count));
  const dots = points.map((p) => `<circle cx="${x(p.predicted)}" cy="${y(p.observed)}" r="${3 + 6 * Math.sqrt(p.count / maxN)}" fill="var(--accent)" opacity=".85"><title>prévu ${pct(p.predicted)} · observé ${pct(p.observed)} · ${p.count} issues</title></circle>`).join("");
  const ticks = [0, .25, .5, .75, 1].map((t) => `<text x="${x(t)}" y="${H - 10}" font-size="10" text-anchor="middle" fill="var(--muted)">${t * 100}%</text><text x="12" y="${y(t) + 3}" font-size="10" fill="var(--muted)">${t * 100}%</text>`).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Calibration">
    <rect x="${pad}" y="${pad}" width="${W - 2 * pad}" height="${H - 2 * pad}" fill="none" stroke="var(--line)"/>
    <line x1="${x(0)}" y1="${y(0)}" x2="${x(1)}" y2="${y(1)}" stroke="var(--muted)" stroke-dasharray="4 4"/>
    ${ticks}${dots}
    <text x="${W / 2}" y="${H - 0}" font-size="10" text-anchor="middle" fill="var(--muted)">probabilité annoncée</text>
  </svg>`;
}

function responsible() {
  return `<h2>Jouer de façon responsable</h2>
    <div class="notice warn small">Les paris sportifs comportent des risques : endettement, isolement, dépendance. Ne misez que ce que vous pouvez perdre, jamais pour « vous refaire ». Besoin d'aide : <b>Joueurs Info Service — 09 74 75 13 13</b> (appel non surtaxé) · <a href="https://www.joueurs-info-service.fr" target="_blank" rel="noopener">joueurs-info-service.fr</a>. Interdit aux mineurs.</div>`;
}

function viewSettings() {
  const s = state.settings;
  return `<h2>Bankroll et prudence</h2>
    <div class="card">
      <label class="field"><span>Bankroll (capital dédié aux paris, €)</span><input type="number" min="0" step="1" data-setting="bankroll" value="${s.bankroll}"></label>
      <label class="field"><span>Marge de sécurité exigée (espérance minimale)</span>
        <select data-setting="minEdge">${[0.02, 0.03, 0.05, 0.08, 0.1].map((v) => `<option value="${v}" ${v === s.minEdge ? "selected" : ""}>${pct(v)}</option>`).join("")}</select></label>
      <label class="field"><span>Fraction de Kelly</span>
        <select data-setting="kellyFraction">${[0.1, 0.25, 0.5].map((v) => `<option value="${v}" ${v === s.kellyFraction ? "selected" : ""}>${v === 0.25 ? "1/4 (conseillé)" : v === 0.1 ? "1/10 (très prudent)" : "1/2 (agressif)"}</option>`).join("")}</select></label>
      <label class="field"><span>Mise maximale par pari (% de la bankroll)</span>
        <select data-setting="maxStakePct">${[0.01, 0.02, 0.03, 0.05].map((v) => `<option value="${v}" ${v === s.maxStakePct ? "selected" : ""}>${pct(v)}</option>`).join("")}</select></label>
      <label class="field"><span>Exposition maximale simultanée (tous les paris conseillés ensemble)</span>
        <select data-setting="dailyExposure">${[0.05, 0.1, 0.15, 0.2].map((v) => `<option value="${v}" ${v === s.dailyExposure ? "selected" : ""}>${pct(v)} de la bankroll</option>`).join("")}</select></label>
      <label class="field"><span>Limite de perte mensuelle (€, 0 = aucune)</span><input type="number" min="0" step="5" data-setting="monthlyLossLimit" value="${s.monthlyLossLimit}"></label>
      <p class="muted small">Pas de martingale : la mise ne dépend jamais des pertes précédentes.</p>
    </div>
    <h2>Mes bookmakers</h2>
    <div class="card">
      <p class="small muted" style="margin-top:0">Cotes récupérées automatiquement une fois par jour. Cochez seulement ceux où vous avez un compte.</p>
      ${FR_BOOKS.map((b) => `<label class="row" style="padding:6px 0"><input type="checkbox" data-book="${b}" ${s.books.includes(b) ? "checked" : ""}> ${b}</label>`).join("")}
    </div>
    <h2>Installer l'application</h2>
    <div class="card small">
      <p><b>Android (Chrome)</b> : menu ⋮ → « Ajouter à l'écran d'accueil » / « Installer l'application ».</p>
      <p><b>iPhone (Safari)</b> : bouton Partager → « Sur l'écran d'accueil ».</p>
    </div>
    ${responsible()}`;
}

/* ------------------------------------------------------------------ events */
document.addEventListener("click", (e) => {
  const tab = e.target.closest(".tabbar button");
  if (tab) { state.tab = tab.dataset.tab; return render(); }
  const chip = e.target.closest("[data-league]");
  if (chip) { state.league = chip.dataset.league; return render(); }
  const card = e.target.closest("[data-match]");
  if (card && !e.target.closest("button")) return openDetail(card.dataset.match);
  if (e.target.id === "sheetBackdrop") return closeDetail();
  const planBtn = e.target.closest("[data-plan]");
  if (planBtn) return planAction(planBtn.dataset.plan, planBtn.dataset.book);
  const fbPlay = e.target.closest("[data-fbplay]");
  if (fbPlay) {
    const p = state.fbPlans?.[Number(fbPlay.dataset.fbplay)];
    if (!p) return;
    const amount = Number(store.get("fbAmount", 10)) || 10;
    const book = store.get("fbBook", "Winamax");
    const base = { matchId: p.m.id, league: p.m.league, kickoff: p.m.kickoff, home: p.m.home, away: p.m.away, status: "pending" };
    const now = Date.now();
    const lab = (k) => pickLabel(p.m, k);
    state.bets.unshift({ ...base, id: `${now}`, market: p.X, label: lab(p.X), book, odds: p.oX, stake: amount, freebet: true,
      prob: p.m.prob[p.X], ev: p.m.prob[p.X] * (p.oX - 1), createdAt: new Date().toISOString() });
    p.covers.forEach((c, i) => state.bets.unshift({ ...base, id: `${now + i + 1}`, market: c.key, label: `${lab(c.key)} (couverture)`, book: c.book,
      odds: c.odds, stake: c.stake, prob: p.m.prob[c.key], ev: p.m.prob[c.key] * c.odds - 1, createdAt: new Date().toISOString() }));
    store.set("bets", state.bets);
    fbPlay.textContent = "Ajouté ✓";
    fbPlay.disabled = true;
    return;
  }
  const winChip = e.target.closest("[data-window]");
  if (winChip) { store.set("todayWindow", winChip.dataset.window); return render(); }
  const targetChip = e.target.closest("[data-target]");
  if (targetChip) { store.set("comboTarget", Number(targetChip.dataset.target)); return render(); }
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const c = copyBtn.dataset.copy === "ticket-best" ? state.todayCombos?.best : state.todayCombos?.bestMulti;
    if (!c) return;
    const text = ticketText(c);
    (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(
      () => { copyBtn.textContent = "Copié ✓"; },
      () => { prompt("Copiez le ticket :", text); },
    );
    return;
  }
  const playBtn = e.target.closest("[data-play]");
  if (playBtn) {
    const c = playBtn.dataset.play === "ticket-best" ? state.todayCombos?.best : state.todayCombos?.bestMulti;
    if (!c) return;
    const rawOdds = prompt("Cote obtenue (totale) :", odd(c.odds));
    const o = parseOdds(rawOdds ?? "");
    if (!o) return;
    const rawStake = prompt("Mise (€) :", playBtn.dataset.stake);
    const stake = parseFloat(String(rawStake ?? "").replace(",", "."));
    if (!(stake > 0)) return;
    logTicket(c, o, stake);
    playBtn.textContent = "Ajouté au suivi ✓";
    playBtn.disabled = true;
    return;
  }
  const singleBtn = e.target.closest("[data-single]");
  if (singleBtn) {
    const l = state.todayPicks?.[Number(singleBtn.dataset.single)];
    if (!l) return;
    const rawStake = prompt(`Mise chez ${l.src} à ${odd(l.o)} (€) :`, singleBtn.dataset.stake);
    const stake = parseFloat(String(rawStake ?? "").replace(",", "."));
    if (!(stake > 0)) return;
    logTicket({ legs: [l], prob: l.p, odds: l.o }, l.o, stake);
    singleBtn.textContent = "Ajouté ✓";
    singleBtn.disabled = true;
    return;
  }
  if (e.target.id === "boostPlay") {
    const m = state.data.matches.find((x) => x.id === store.get("boostMatch", ""));
    const key = store.get("boostMarket", "home");
    const o = parseOdds(store.get("boostOdds", ""));
    if (!m || !o) return;
    const rawStake = prompt(`Mise à ${odd(o)} (€) :`, e.target.dataset.stake);
    const stake = parseFloat(String(rawStake ?? "").replace(",", "."));
    if (!(stake > 0)) return;
    state.bets.unshift({
      id: `${Date.now()}`, matchId: m.id, league: m.league, kickoff: m.kickoff, home: m.home, away: m.away,
      market: key, label: MARKETS.find((x) => x.key === key).label, book: undefined,
      odds: o, stake, prob: m.prob[key], ev: m.prob[key] * o - 1, boosted: true,
      status: "pending", createdAt: new Date().toISOString(),
    });
    store.set("bets", state.bets);
    e.target.textContent = "Ajouté au suivi ✓";
    e.target.disabled = true;
    return;
  }
  const unleg = e.target.closest("[data-unleg]");
  if (unleg) {
    state.combo.splice(Number(unleg.dataset.unleg), 1);
    store.set("combo", state.combo);
    return render();
  }
  if (e.target.id === "comboClear") {
    state.combo = [];
    store.set("combo", []);
    store.set("comboOdds", "");
    return render();
  }
  if (e.target.id === "comboAdd") {
    const legs = state.combo;
    const p = legs.reduce((s, l) => s * l.p, 1);
    const o = parseOdds(store.get("comboOdds", "")) || legs.reduce((s, l) => s * l.o, 1);
    const raw = prompt("Mise du combiné (€)", e.target.dataset.stake);
    const stake = parseFloat(String(raw ?? "").replace(",", "."));
    if (!(stake > 0)) return;
    state.bets.unshift({
      id: `${Date.now()}`, matchId: null, league: null,
      kickoff: legs.map((l) => l.kickoff).sort().at(-1),
      legs: legs.map((l) => ({ matchId: l.matchId, home: l.home, away: l.away, market: l.market, label: l.label, o: l.o })),
      label: `Combiné ×${legs.length}`, odds: Math.round(o * 100) / 100, stake, prob: p, ev: p * o - 1,
      status: "pending", createdAt: new Date().toISOString(),
    });
    store.set("bets", state.bets);
    state.combo = [];
    store.set("combo", []);
    store.set("comboOdds", "");
    state.tab = "journal";
    return render();
  }
  const act = e.target.closest("[data-act]");
  if (act) {
    const id = act.closest("[data-bet]").dataset.bet;
    const bet = state.bets.find((b) => b.id === id);
    if (!bet) return;
    if (act.dataset.act === "delete") {
      if (!confirm("Supprimer ce pari du suivi ?")) return;
      state.bets = state.bets.filter((b) => b.id !== id);
    } else {
      bet.status = act.dataset.act;
      bet.settledAt = bet.status === "pending" ? null : new Date().toISOString();
      bet.auto = false;
    }
    store.set("bets", state.bets);
    return render();
  }
  if (e.target.id === "exportBets") {
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), settings: state.settings, bets: state.bets }, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `cote-juste-suivi-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
});

document.addEventListener("change", (e) => {
  const book = e.target.dataset?.book;
  if (book && e.target.type === "checkbox") {
    const set = new Set(state.settings.books);
    if (e.target.checked) set.add(book); else set.delete(book);
    state.settings.books = FR_BOOKS.filter((b) => set.has(b));
    store.set("settings", state.settings);
    return;
  }
  const key = e.target.dataset?.setting;
  if (key) {
    const v = parseFloat(e.target.value);
    if (isFinite(v) && v >= 0) {
      state.settings[key] = v;
      store.set("settings", state.settings);
    }
    return;
  }
  const bBook = e.target.dataset?.bonus;
  if (bBook) {
    const bonus = loadBonus();
    const x = bonus[bBook] || { gain: 0 };
    if (e.target.dataset.field === "type") {
      if (!e.target.value && !x.gain) delete bonus[bBook];
      else {
        x.type = e.target.value || null;
        x.stage = x.type === "freebet" ? "freebet" : x.type ? "qualify" : "done";
        x.bet = null;
        x.amount = x.amount || 10;
        bonus[bBook] = x;
      }
    } else {
      const v = parseFloat(String(e.target.value).replace(",", "."));
      if (!(v > 0)) return;
      x.amount = v;
      bonus[bBook] = x;
    }
    saveBonus(bonus);
    return render();
  }
  if (e.target.id === "ratingsLeague") { store.set("ratingsLeague", e.target.value); return render(); }
  if (e.target.id === "comboOdds") { store.set("comboOdds", e.target.value.trim()); return render(); }
  if (e.target.id === "fbBook") { store.set("fbBook", e.target.value); return render(); }
  if (e.target.id === "boostMatch" || e.target.id === "boostMarket") {
    store.set(e.target.id, e.target.value);
    const out = $("#boostResult");
    if (out) out.innerHTML = boostResultHtml();
    return;
  }
  if (e.target.id === "fbAmount") {
    const v = parseFloat(String(e.target.value).replace(",", "."));
    if (v > 0) store.set("fbAmount", v);
    return render();
  }
  if (e.target.id === "importBets" && e.target.files?.[0]) {
    e.target.files[0].text().then((txt) => {
      try {
        const data = JSON.parse(txt);
        if (!Array.isArray(data.bets)) throw new Error("format");
        const known = new Set(state.bets.map((b) => b.id));
        const added = data.bets.filter((b) => b && b.id && !known.has(b.id));
        state.bets = [...state.bets, ...added].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
        store.set("bets", state.bets);
        alert(`${added.length} pari(s) importé(s).`);
        render();
      } catch { alert("Fichier invalide."); }
    });
  }
});

function planAction(act, book) {
  const bonus = loadBonus();
  const ctx = state.planCtx || {};
  if (act === "qualdone" && ctx.qual) {
    const { book: b, p } = ctx.qual;
    Object.assign(bonus[b], { stage: "waiting", bet: { matchId: p.m.id, home: p.m.home, away: p.m.away, kickoff: p.m.kickoff,
      X: p.X, label: pickLabel(p.m, p.X), oX: p.oX, cost: p.cost } });
  } else if (act === "fbdone" && ctx.fb) {
    const { book: b, p } = ctx.fb;
    Object.assign(bonus[b], { stage: "done", gain: round2((bonus[b].gain || 0) + p.profit) });
  } else if ((act === "won" || act === "lost") && bonus[book]?.bet) {
    const x = bonus[book];
    const A = x.amount;
    const r = x.type === "refund_cash" ? 1 : 0;   // a freebet is counted when converted
    const cash = act === "won" ? A * (x.bet.oX - 1) - x.bet.cost
      : A * (x.bet.oX - (x.type === "refund_cash" ? CASH_VALUE : FB_VALUE)) - A - x.bet.cost + r * A;
    Object.assign(x, { gain: round2((x.gain || 0) + cash), stage: act === "lost" && x.type === "refund_fb" ? "freebet" : "done", bet: null });
  } else if (act === "again" && bonus[book]) {
    bonus[book].stage = bonus[book].type === "freebet" ? "freebet" : "qualify";
  } else return;
  saveBonus(bonus);
  render();
}

/* Remember whether "Autres outils" is open, so re-renders inside it do not fold it back. */
document.addEventListener("toggle", (e) => {
  if (e.target.id === "moreTools") store.set("toolsOpen", e.target.open);
  if (e.target.id === "bonusSetup") store.set("bonusOpen", e.target.open);
}, true);

/* Boosted odds: live verdict while typing, without re-rendering (keeps the keyboard open). */
document.addEventListener("input", (e) => {
  if (e.target.id !== "boostOdds") return;
  store.set("boostOdds", e.target.value.trim());
  const out = $("#boostResult");
  if (out) out.innerHTML = boostResultHtml();
});

document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#sheet").hidden) closeDetail(); });

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

load();
