#!/usr/bin/env node
// scripts/run-flights.js
//
// The flight price job. For every watch in flight-watches.json it looks up each travel date
// on Google Flights, keeps the result in flight-state.json and the price history in
// flight-history.json, and sends an alert when a flight fits ALL the limits (price, total
// journey time, direct-only). Price is the only trigger.
//
// Two sources of the same Google Flights data, used in turn:
//   - SerpApi (SERPAPI_KEY): a monthly allowance of searches (250 on the free plan).
//   - Apify's "Google Flights Scraper" (APIFY_TOKEN): paid per flight row from the free monthly credit.
// Each look goes to whichever has the larger share of its allowance left, so both last the
// month, and if one fails the other is tried. Either can be missing: the job uses what it has.
//
// Pacing: during a watch's 7-day sprint each date is looked up about every 2 hours; after
// it, about once a day. A reserve is always kept back (15 SerpApi searches, $0.30 of Apify credit).
// Run by .github/workflows/flights.yml with the files in private-data/.
//
// Usage: node scripts/run-flights.js [folder-with-the-json-files]   (FLIGHTS_FORCE=1 ignores the pacing)

const fs = require('fs');
const path = require('path');
const FW = require('../docs/flights.js');

const WATCHES = 'flight-watches.json';
const STATE = 'flight-state.json';
const HISTORY = 'flight-history.json';

const APIFY_ACTOR = 'lergassy~google-flights-scraper';
const APIFY_MAX_ROWS = 20; // flight rows per search, cheapest first ($0.001 each, so at most 2 cents)
const APIFY_MAX_CHARGE = 0.03; // hard cap per search, in USD
const APIFY_EST_USD = 0.02; // what one search is budgeted at
const APIFY_RESERVE_USD = 0.3;
const APIFY_ROW_USD = 0.001;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeIfChanged(file, data) {
  const next = `${JSON.stringify(data, null, 1)}\n`;
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === next) return false;
  fs.writeFileSync(file, next);
  return true;
}

async function defaultNotify({ title, message, url }) {
  if (!process.env.NTFY_TOPIC) return { skipped: true };
  const { postNtfy } = require('../notify');
  return postNtfy(process.env.NTFY_TOPIC, { title, message, url });
}

async function getJson(fetchImpl, url, init) {
  const res = await fetchImpl(url, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json };
}

// --- SerpApi ---------------------------------------------------------------------------------

async function serpAccount(fetchImpl, key) {
  const { status, json } = await getJson(fetchImpl, `https://serpapi.com/account.json?api_key=${encodeURIComponent(key)}`);
  if (status !== 200 || !json) return null;
  return { left: json.plan_searches_left, used: json.this_month_usage, limit: json.searches_per_month };
}

/** One Google Flights search; { rows } on success, { error } otherwise. */
async function serpSearch(fetchImpl, key, watch, date) {
  const q = new URLSearchParams({
    engine: 'google_flights', departure_id: watch.from, arrival_id: watch.to, outbound_date: date, type: '2',
    currency: watch.currency, hl: 'en', gl: 'uk', adults: '1', api_key: key,
  });
  if (watch.directOnly) q.set('stops', '1');
  const { status, json } = await getJson(fetchImpl, `https://serpapi.com/search.json?${q}`);
  if (json && json.error) {
    if (/hasn't returned any results/i.test(json.error)) return { rows: [] };
    return { error: String(json.error).slice(0, 120) };
  }
  if (status !== 200 || !json) return { error: `HTTP ${status}` };
  return { rows: FW.parseOffers(json) };
}

// --- Apify -----------------------------------------------------------------------------------

async function apifyAccount(fetchImpl, token) {
  const { status, json } = await getJson(fetchImpl, 'https://api.apify.com/v2/users/me/limits', { headers: { Authorization: `Bearer ${token}` } });
  const d = json && json.data;
  if (status !== 200 || !d || !d.limits || !d.current) return null;
  const limitUsd = Number(d.limits.maxMonthlyUsageUsd);
  const usedUsd = Number(d.current.monthlyUsageUsd);
  if (!(limitUsd > 0) || !Number.isFinite(usedUsd)) return null;
  return { limitUsd, usedUsd };
}

/** One Google Flights search through Apify; { rows, usd } on success, { error } otherwise. */
async function apifySearch(fetchImpl, token, watch, date) {
  const origin = FW.apifyPlace(watch.from);
  const destination = FW.apifyPlace(watch.to);
  if (!origin || !destination) return { error: 'Apify cannot search that list of airports' };
  const input = { origin, destination, departureDate: date, adults: 1, currency: watch.currency, market: 'GB', maxResults: APIFY_MAX_ROWS, sortBy: 'price' };
  if (watch.directOnly) input.maxStops = '0';
  const url = `https://api.apify.com/v2/acts/${APIFY_ACTOR}/run-sync-get-dataset-items?maxTotalChargeUsd=${APIFY_MAX_CHARGE}&timeout=90`;
  const { status, json } = await getJson(fetchImpl, url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  if (!Array.isArray(json)) return { error: `HTTP ${status}` };
  const rows = FW.parseApifyItems(json);
  if (!rows.length) {
    // No flight rows is never taken as "no flights": the other source is tried instead.
    const note = json.find((i) => i && (i.notice || i.error));
    return { error: `no flights returned${note ? `: ${String(note.notice || note.error).slice(0, 80)}` : ''}` };
  }
  return { rows, usd: rows.length * APIFY_ROW_USD };
}

const compact = (r) => (r ? { price: r.price, minutes: r.minutes, stops: r.stops, airlines: r.airlines, route: r.route, layovers: r.layovers, departs: r.departs } : null);

/**
 * @param {object} o
 * @param {string} o.dir folder holding the three JSON files
 */
async function runFlights({ dir, env = process.env, fetchImpl = fetch, nowMs = Date.now(), notify = defaultNotify, log = console.log, force = false } = {}) {
  const serpKey = env.SERPAPI_KEY;
  const apifyToken = env.APIFY_TOKEN;
  const watches = (readJson(path.join(dir, WATCHES), { watches: [] }).watches || []).filter((w) => w && !w.paused);
  const state = readJson(path.join(dir, STATE), { watches: {} });
  state.watches = state.watches || {};
  let history = readJson(path.join(dir, HISTORY), { rows: [] });
  const nowIso = new Date(nowMs).toISOString();
  const today = FW.londonToday(nowMs);
  const summary = { checked: 0, alerts: 0, skipped: 0 };

  if (!serpKey && !apifyToken) { log('Neither SERPAPI_KEY nor APIFY_TOKEN is set; nothing to do.'); return summary; }

  // What is due now.
  const due = [];
  for (const w of watches) {
    for (const date of w.dates || []) {
      if (date < today) continue;
      const st = ((state.watches[w.id] || {}).dates || {})[date];
      if (FW.dueNow(w, st && st.checkedAt, nowMs, force)) due.push({ w, date });
    }
  }
  if (!due.length) { log('Nothing is due yet.'); return summary; }

  // How much of each allowance is left.
  const serpAcc = serpKey ? await serpAccount(fetchImpl, serpKey).catch(() => null) : null;
  const apiAcc = apifyToken ? await apifyAccount(fetchImpl, apifyToken).catch(() => null) : null;
  const recent = ((state.apify && state.apify.recent) || []).filter((r) => nowMs - Date.parse(r.at) < 60 * 60000); // billed with a delay
  const pendingUsd = recent.reduce((a, r) => a + r.usd, 0);
  const serp = serpAcc ? { name: 'serpapi', left: serpAcc.left, used: serpAcc.used, limit: serpAcc.limit } : null;
  const apify = apiAcc ? { name: 'apify', limitUsd: apiAcc.limitUsd, leftUsd: Math.max(0, apiAcc.limitUsd - apiAcc.usedUsd - pendingUsd) } : null;
  if (!serp && !apify) {
    log('Could not read either allowance; skipping this run.');
    state.serpapi = { ...(state.serpapi || {}), note: 'The last run could not read the allowances.' };
    writeIfChanged(path.join(dir, STATE), state);
    return summary;
  }

  const canUse = (p, w) => (p.name === 'serpapi' ? p.left - FW.RESERVE > 0 : p.leftUsd - APIFY_RESERVE_USD >= APIFY_EST_USD && Boolean(FW.apifyPlace(w.from) && FW.apifyPlace(w.to)));
  const share = (p) => (p.name === 'serpapi' ? (p.left - FW.RESERVE) / Math.max(1, p.limit - FW.RESERVE) : (p.leftUsd - APIFY_RESERVE_USD) / Math.max(0.01, p.limitUsd - APIFY_RESERVE_USD));
  const newRecent = [...recent];
  const newRows = [];
  let made = 0;
  let unserved = 0;

  for (const { w, date } of due) {
    // The source with the bigger share of its allowance left goes first; the other is the fallback.
    const order = [serp, apify].filter((p) => p && canUse(p, w)).sort((a, b) => share(b) - share(a) || (a.name === 'serpapi' ? -1 : 1));
    if (!order.length) { unserved += 1; continue; }

    let result = null;
    let source = null;
    const errors = [];
    for (const p of order) {
      let r;
      try {
        r = p.name === 'serpapi' ? await serpSearch(fetchImpl, serpKey, w, date) : await apifySearch(fetchImpl, apifyToken, w, date);
      } catch (err) {
        r = { error: String(err.message || err).split(serpKey || '\u0000').join('***').split(apifyToken || '\u0000').join('***').slice(0, 120) };
      }
      if (p.name === 'serpapi') { p.left -= 1; p.used = (p.used || 0) + 1; }
      else { const usd = r.usd || 0; p.leftUsd = Math.max(0, p.leftUsd - usd); if (usd) newRecent.push({ at: nowIso, usd }); }
      if (r.error) { errors.push(`${p.name}: ${r.error}`); continue; }
      result = r;
      source = p.name;
      break;
    }

    const ws = (state.watches[w.id] = state.watches[w.id] || { dates: {} });
    ws.dates = ws.dates || {};
    const st = (ws.dates[date] = ws.dates[date] || {});
    made += 1;
    summary.checked += 1;
    st.checkedAt = nowIso;
    if (!result) {
      st.lastError = errors.join('; ').slice(0, 160);
      log(`${w.id} ${date}: ${st.lastError}`);
      continue;
    }
    delete st.lastError;
    st.source = source;
    const s = FW.summarise(result.rows, w);
    st.count = s.count;
    st.cheapest = compact(s.cheapest);
    st.fast = compact(s.fast); // cheapest within the journey limits: "the price now"
    st.fit = compact(s.fit);
    newRows.push([nowIso.slice(0, 16), w.id, date, s.cheapest ? s.cheapest.price : null, s.fit ? s.fit.price : null, s.count, s.fast ? s.fast.price : null]);
    const decision = FW.decideAlert(st.alert || null, s.fit, nowIso);
    if (decision.alert) {
      const text = FW.alertText(w, date, s.fit, st.alert || null);
      try {
        const outcome = await notify(text);
        summary.alerts += 1;
        log(`${w.id} ${date}: ALERT ${text.title} ${JSON.stringify(outcome)}`);
      } catch (err) {
        log(`${w.id} ${date}: alert failed (${err.message}); will retry next time`);
        continue; // keep the old memory so the next run alerts again
      }
    } else {
      log(`${w.id} ${date}: ${source}, ${s.count} itineraries, cheapest ${s.cheapest ? s.cheapest.price : 'none'}, ${s.fit ? `fits at ${s.fit.price}` : 'nothing fits'}`);
    }
    if (decision.remember) st.alert = decision.remember;
    else delete st.alert;
  }

  const note = unserved ? `${unserved} due check${unserved === 1 ? ' was' : 's were'} left for later, to keep the allowances in reserve.` : '';
  if (serp) state.serpapi = { left: Math.max(0, serp.left), used: serp.used, limit: serp.limit, note };
  if (apify) state.apify = { leftUsd: Math.round(apify.leftUsd * 1000) / 1000, limitUsd: apify.limitUsd, note: serp ? '' : note, recent: newRecent };
  state.updatedAt = nowIso;
  history = FW.appendHistory(history, newRows);
  writeIfChanged(path.join(dir, STATE), state);
  writeIfChanged(path.join(dir, HISTORY), history);
  summary.skipped = unserved;
  log(`Done: ${summary.checked} checked, ${summary.alerts} alert(s), ${summary.skipped} left for later.${serp ? ` SerpApi ~${Math.max(0, serp.left)} left.` : ''}${apify ? ` Apify ~$${apify.leftUsd.toFixed(2)} left.` : ''}`);
  return summary;
}

if (require.main === module) {
  runFlights({ dir: path.resolve(process.argv[2] || 'private-data'), force: process.env.FLIGHTS_FORCE === '1' })
    .catch((err) => {
      let msg = String(err.message || err);
      for (const secret of [process.env.SERPAPI_KEY, process.env.APIFY_TOKEN]) if (secret) msg = msg.split(secret).join('***');
      console.error('Flight job failed:', msg);
      process.exit(1);
    });
}

module.exports = { runFlights, serpSearch, apifySearch };
