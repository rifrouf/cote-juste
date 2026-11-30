/* Cote Juste — static PWA. Data: data/*.json built by `python -m predictor.build`.
   Personal data (settings, typed FDJ odds, bet journal) stays in this browser (localStorage). */
"use strict";

const DEFAULT_SETTINGS = {
  bankroll: 100,          // €
  minEdge: 0.05,          // minimum expected value required (5 %)
  kellyFraction: 0.25,    // quarter Kelly
  maxStakePct: 0.02,      // never more than 2 % of bankroll on one bet
  monthlyLossLimit: 50,   // €
};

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

function stakeFor(p, o) {
  const s = state.settings;
  if (!(o > 1)) return 0;
  const full = (p * o - 1) / (o - 1);
  const frac = Math.max(0, Math.min(s.maxStakePct, full * s.kellyFraction));
  return Math.round(frac * s.bankroll * 100) / 100;
}

function fdjKey(matchId, market) { return `fdj:${matchId}:${market}`; }

/* ------------------------------------------------------------------ data */
async function fetchJson(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

async function load() {
  state.settings = { ...DEFAULT_SETTINGS, ...store.get("settings", {}) };
  state.bets = store.get("bets", []);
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

function settleBets() {
  let changed = false;
  for (const bet of state.bets) {
    if (bet.status !== "pending") continue;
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
  if (b.status === "won") return b.stake * (b.odds - 1);
  if (b.status === "lost") return -b.stake;
  return 0;
}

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
  else if (state.tab === "journal") view.innerHTML = viewJournal();
  else if (state.tab === "method") view.innerHTML = viewMethod();
  else view.innerHTML = viewSettings();
  window.scrollTo({ top: 0 });
}

function viewMatches() {
  const matches = state.data.matches.filter((m) => state.league === "all" || m.league === state.league);
  const present = [...new Set(state.data.matches.map((m) => m.league))];
  const chips = [`<button class="chip ${state.league === "all" ? "active" : ""}" data-league="all">Toutes</button>`]
    .concat(present.map((c) => `<button class="chip ${state.league === c ? "active" : ""}" data-league="${c}">${esc(leagueLabel(c))}</button>`))
    .join("");
  let html = limitBanner() + `<div class="chips">${chips}</div>`;
  html += `<div class="notice info small">Pour chaque issue : <b>probabilité</b> et <b>cote FDJ minimale</b> à exiger (marge de sécurité ${pct(state.settings.minEdge)}). En dessous, le pari a une espérance négative.</div>`;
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
  const cell = (lbl, key) => `<div class="cell"><div class="lbl">${lbl}</div><div class="p num">${pct(p[key])}</div><div class="min">min <b class="num">${odd(minOdds(p[key]))}</b></div></div>`;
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
    const saved = store.get(fdjKey(m.id, mk.key), "");
    return `<tr data-market="${mk.key}">
      <td><b>${esc(mk.short)}</b><div class="muted" style="font-size:11px">${esc(mk.hint)}</div></td>
      <td class="num">${pct(p, 1)}</td>
      <td class="num">${odd(1 / p)}</td>
      <td class="num"><b>${odd(minOdds(p))}</b></td>
      <td><input class="odds-input" inputmode="decimal" placeholder="cote" value="${esc(saved)}" aria-label="Cote FDJ ${esc(mk.label)}"></td>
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
  const cmp = mk ? `<table>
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

    <h3>Paris : entrez la cote FDJ</h3>
    <div class="card" style="padding:8px 10px">
      <table class="markets">
        <tr><th>Issue</th><th>Proba</th><th>Juste</th><th>Min FDJ</th><th>FDJ</th><th></th></tr>
        ${rows}
      </table>
      <p class="muted small" style="margin:8px 0 0">« Juste » = cote sans marge. « Min FDJ » = cote juste + ${pct(state.settings.minEdge)} de sécurité. Tapez la cote affichée sur ParionsSport pour voir l'espérance et la mise conseillée.</p>
      <div id="addBet"></div>
    </div>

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
    </table>${odds.average_margin != null ? `<p class="muted small">Marge moyenne des bookmakers : ${pct(odds.average_margin, 1)}. La marge FDJ est en général plus élevée.</p>` : ""}</div>`;
}

function updateVerdicts(m) {
  const sheet = $("#sheet");
  let best = null;
  sheet.querySelectorAll("tr[data-market]").forEach((tr) => {
    const key = tr.dataset.market;
    const p = m.prob[key];
    const input = tr.querySelector("input");
    const out = tr.querySelector(".verdict");
    const o = parseOdds(input.value);
    store.set(fdjKey(m.id, key), input.value.trim() ? input.value.trim() : "");
    if (!o) { out.textContent = ""; out.className = "verdict"; return; }
    const ev = p * o - 1;
    if (ev >= state.settings.minEdge) {
      const stake = stakeFor(p, o);
      out.innerHTML = `✅ ${signedPct(ev)}<br><span class="small">mise ${eur(stake)}</span>`;
      out.className = "verdict good";
      if (!best || ev > best.ev) best = { key, p, o, ev, stake };
    } else if (ev > 0) {
      out.innerHTML = `≈ ${signedPct(ev)}<br><span class="small">marge trop faible</span>`;
      out.className = "verdict";
    } else {
      out.innerHTML = `❌ ${signedPct(ev)}`;
      out.className = "verdict bad";
    }
  });
  const box = sheet.querySelector("#addBet");
  if (!box) return;
  if (!best) { box.innerHTML = ""; return; }
  const label = MARKETS.find((x) => x.key === best.key).label;
  box.innerHTML = `<div class="notice info small" style="margin-bottom:0">
      Meilleure option : <b>${esc(label)}</b> à ${odd(best.o)} (espérance ${signedPct(best.ev)}).
      <div class="row" style="margin-top:8px">
        <label>Mise (€) <input id="stakeInput" class="odds-input" inputmode="decimal" value="${best.stake.toFixed(2)}"></label>
        <button class="btn small" id="addBetBtn" data-market="${best.key}" data-odds="${best.o}">Ajouter au suivi</button>
      </div></div>`;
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
    const add = e.target.closest("#addBetBtn");
    if (add) {
      const stake = parseFloat(String($("#stakeInput").value).replace(",", "."));
      if (!(stake > 0)) return alert("Mise invalide.");
      const market = add.dataset.market;
      const o = parseFloat(add.dataset.odds);
      state.bets.unshift({
        id: `${Date.now()}`,
        matchId: m.id, league: m.league, kickoff: m.kickoff, home: m.home, away: m.away,
        market, label: MARKETS.find((x) => x.key === market).label,
        odds: o, stake, prob: m.prob[market], ev: m.prob[market] * o - 1,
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

function viewJournal() {
  const bets = state.bets;
  const settled = bets.filter((b) => b.status === "won" || b.status === "lost");
  const staked = settled.reduce((s, b) => s + b.stake, 0);
  const profit = settled.reduce((s, b) => s + betProfit(b), 0);
  const roi = staked ? profit / staked : 0;
  const expected = settled.reduce((s, b) => s + b.stake * (b.ev || 0), 0);
  let html = limitBanner() + `<div class="kpis">
    <div class="kpi"><div class="v num ${profit >= 0 ? "pos" : "neg"}">${eur(profit)}</div><div class="l">Bénéfice (${settled.length} paris réglés)</div></div>
    <div class="kpi"><div class="v num ${roi >= 0 ? "pos" : "neg"}">${signedPct(roi)}</div><div class="l">Rendement (ROI)</div></div>
    <div class="kpi"><div class="v num">${eur(staked)}</div><div class="l">Total misé</div></div>
    <div class="kpi"><div class="v num">${eur(expected)}</div><div class="l">Gain « attendu » d'après l'espérance</div></div>
  </div>
  <p class="muted small">Sur moins de 200 paris, l'écart entre gain réel et gain attendu est surtout dû au hasard. Jugez la méthode sur la durée.</p>`;
  if (!bets.length) {
    return html + `<div class="empty">Aucun pari enregistré.<br><span class="small">Ouvrez un match, tapez la cote FDJ, puis « Ajouter au suivi ».</span></div>` + journalTools();
  }
  html += bets.map((b) => {
    const status = { pending: "⏳ en cours", won: "✅ gagné", lost: "❌ perdu", void: "↩️ annulé" }[b.status];
    const pr = betProfit(b);
    return `<div class="card" data-bet="${esc(b.id)}">
      <div class="match-head"><span>${esc(leagueLabel(b.league))} · ${fmtShort.format(new Date(b.kickoff))}</span><span>${status}${b.score ? ` · ${esc(b.score)}` : ""}</span></div>
      <div style="font-weight:650;margin:4px 0">${esc(b.home)} – ${esc(b.away)}</div>
      <div class="row small" style="justify-content:space-between">
        <span>${esc(b.label)} @ <b class="num">${odd(b.odds)}</b> · mise ${eur(b.stake)}</span>
        <span class="num ${pr > 0 ? "pos" : pr < 0 ? "neg" : ""}">${b.status === "pending" ? `EV ${signedPct(b.ev || 0)}` : eur(pr)}</span>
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
      <li><b>Marché « sharp »</b> : cotes de Pinnacle ou de la bourse Betfair, dont on retire la marge (méthode « power », qui corrige le biais des outsiders).</li>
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
    <p>La seule stratégie défendable : jouer uniquement quand une cote dépasse la cote juste. Test sur la période récente en prenant la <b>meilleure cote</b> disponible parmi une dizaine de bookmakers :</p>
    <div class="card"><table>
      <tr><th>Marge exigée</th><th>Paris</th><th>Réussite</th><th>ROI</th></tr>
      ${(bt.line_shopping_best_odds || []).map((r) => `<tr><td>≥ ${pct(r.threshold)}</td><td class="num">${r.bets}</td><td class="num">${pct(r.hit_rate)}</td><td class="num ${r.roi >= 0 ? "pos" : "neg"}">${r.roi == null ? "–" : signedPct(r.roi)}</td></tr>`).join("")}
    </table>
    <p class="muted small">Avec la cote <i>moyenne</i> des bookmakers, de telles opportunités sont rarissimes (${(bt.line_shopping_avg_odds || []).map((r) => r.bets).join(" / ")} paris) et perdantes. Les cotes FDJ étant en général sous la moyenne, attendez-vous à peu de paris « value ».</p></div>
    <div class="notice warn"><b>Conclusion honnête :</b> aucun résultat ne prouve un avantage durable. Utilisez l'app pour <b>éviter les mauvais paris</b> (cote trop basse), choisir les moins mauvais, et contrôler vos mises, pas comme une promesse de gains.</div>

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
      <label class="field"><span>Limite de perte mensuelle (€, 0 = aucune)</span><input type="number" min="0" step="5" data-setting="monthlyLossLimit" value="${s.monthlyLossLimit}"></label>
      <p class="muted small">Pas de martingale : la mise ne dépend jamais des pertes précédentes.</p>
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
  if (card) return openDetail(card.dataset.match);
  if (e.target.id === "sheetBackdrop") return closeDetail();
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
  const key = e.target.dataset?.setting;
  if (key) {
    const v = parseFloat(e.target.value);
    if (isFinite(v) && v >= 0) {
      state.settings[key] = v;
      store.set("settings", state.settings);
    }
    return;
  }
  if (e.target.id === "ratingsLeague") { store.set("ratingsLeague", e.target.value); return render(); }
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

document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#sheet").hidden) closeDetail(); });

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

load();
