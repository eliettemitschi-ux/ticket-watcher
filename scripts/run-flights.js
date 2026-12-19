#!/usr/bin/env node
// scripts/run-flights.js
//
// The flight price job. For every watch in flight-watches.json it looks up each travel date
// on Google Flights through SerpApi, keeps the result in flight-state.json and the price
// history in flight-history.json, and sends an alert when a flight fits ALL the limits
// (price, total journey time, direct-only). Price is the only trigger.
//
// Pacing: during a watch's 7-day sprint each date is looked up about every 90 minutes; after
// it, about once a day. 15 searches are always kept back so the monthly allowance is never
// emptied. Run by .github/workflows/flights.yml with the files in private-data/.
//
// Usage: node scripts/run-flights.js [folder-with-the-json-files]   (FLIGHTS_FORCE=1 ignores the pacing)

const fs = require('fs');
const path = require('path');
const FW = require('../docs/flights.js');

const WATCHES = 'flight-watches.json';
const STATE = 'flight-state.json';
const HISTORY = 'flight-history.json';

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

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json };
}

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

const compact = (r) => (r ? { price: r.price, minutes: r.minutes, stops: r.stops, airlines: r.airlines, route: r.route, layovers: r.layovers, departs: r.departs } : null);

/**
 * @param {object} o
 * @param {string} o.dir folder holding the three JSON files
 */
async function runFlights({ dir, env = process.env, fetchImpl = fetch, nowMs = Date.now(), notify = defaultNotify, log = console.log, force = false } = {}) {
  const key = env.SERPAPI_KEY;
  const watches = (readJson(path.join(dir, WATCHES), { watches: [] }).watches || []).filter((w) => w && !w.paused);
  const state = readJson(path.join(dir, STATE), { watches: {} });
  state.watches = state.watches || {};
  let history = readJson(path.join(dir, HISTORY), { rows: [] });
  const nowIso = new Date(nowMs).toISOString();
  const today = FW.londonToday(nowMs);
  const summary = { checked: 0, alerts: 0, skipped: 0 };

  if (!key) { log('SERPAPI_KEY is not set; nothing to do.'); return summary; }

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

  const account = await serpAccount(fetchImpl, key);
  if (!account) { log('Could not read the SerpApi allowance; skipping this run.'); state.serpapi = { ...(state.serpapi || {}), note: 'The last run could not read the allowance.' }; state.updatedAt = state.updatedAt || nowIso; writeIfChanged(path.join(dir, STATE), state); return summary; }
  const allowed = FW.searchesAllowed(account.left, due.length);
  state.serpapi = { left: account.left, used: account.used, limit: account.limit, note: allowed < due.length ? `Only ${allowed} of ${due.length} due checks run, to keep ${FW.RESERVE} searches back.` : '' };
  if (allowed === 0) {
    log(`Allowance too low (${account.left} left); skipping.`);
    state.updatedAt = nowIso;
    writeIfChanged(path.join(dir, STATE), state);
    return summary;
  }

  const newRows = [];
  let made = 0;
  for (const { w, date } of due.slice(0, allowed)) {
    const ws = (state.watches[w.id] = state.watches[w.id] || { dates: {} });
    ws.dates = ws.dates || {};
    const st = (ws.dates[date] = ws.dates[date] || {});
    let result;
    try {
      result = await serpSearch(fetchImpl, key, w, date);
    } catch (err) {
      result = { error: String(err.message || err).split(key).join('***').slice(0, 120) };
    }
    made += 1;
    summary.checked += 1;
    st.checkedAt = nowIso;
    if (result.error) {
      st.lastError = result.error;
      log(`${w.id} ${date}: ${result.error}`);
      continue;
    }
    delete st.lastError;
    const s = FW.summarise(result.rows, w);
    st.count = s.count;
    st.cheapest = compact(s.cheapest);
    st.fit = compact(s.fit);
    newRows.push([nowIso.slice(0, 16), w.id, date, s.cheapest ? s.cheapest.price : null, s.fit ? s.fit.price : null, s.count]);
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
      log(`${w.id} ${date}: ${s.count} itineraries, cheapest ${s.cheapest ? s.cheapest.price : 'none'}, ${s.fit ? `fits at ${s.fit.price}` : 'nothing fits'}`);
    }
    if (decision.remember) st.alert = decision.remember;
    else delete st.alert;
  }

  state.serpapi.left = Math.max(0, account.left - made);
  state.serpapi.used = (account.used || 0) + made;
  state.updatedAt = nowIso;
  history = FW.appendHistory(history, newRows);
  writeIfChanged(path.join(dir, STATE), state);
  writeIfChanged(path.join(dir, HISTORY), history);
  summary.skipped = due.length - made;
  log(`Done: ${summary.checked} checked, ${summary.alerts} alert(s), ${summary.skipped} left for later. About ${state.serpapi.left} searches left.`);
  return summary;
}

if (require.main === module) {
  runFlights({ dir: path.resolve(process.argv[2] || 'private-data'), force: process.env.FLIGHTS_FORCE === '1' })
    .catch((err) => { console.error('Flight job failed:', String(err.message || err).replace(process.env.SERPAPI_KEY || '\u0000', '***')); process.exit(1); });
}

module.exports = { runFlights, serpSearch };
