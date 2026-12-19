#!/usr/bin/env node
// Temporary test: checks that the SerpApi and Apify keys work, how much allowance is left,
// and what a one-way London to Recife search returns. Prints summaries only, never a key.
// Uses 2 SerpApi searches (the account lookups are free).

const SERP = process.env.SERPAPI_KEY;
const APIFY = process.env.APIFY_TOKEN;
const DATES = (process.env.FLIGHT_DATES || '2027-02-04,2027-02-05').split(',');
const FROM = process.env.FLIGHT_FROM || 'LHR,LGW,STN,LTN,LCY';
const TO = process.env.FLIGHT_TO || 'REC';
const MAX_MIN = Number(process.env.FLIGHT_MAX_MINUTES || 20 * 60);
const MAX_PRICE = Number(process.env.FLIGHT_MAX_PRICE || 500);

const fmt = (mins) => `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}`;

async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json, text };
}

async function serpAccount() {
  if (!SERP) return console.log('SERPAPI_KEY is not set.');
  const { status, json } = await getJson(`https://serpapi.com/account.json?api_key=${encodeURIComponent(SERP)}`);
  if (status !== 200 || !json) return console.log(`SerpApi account lookup failed (HTTP ${status}).`);
  console.log(`SerpApi: plan "${json.plan_name}", ${json.this_month_usage} used this month, ${json.plan_searches_left} left of ${json.searches_per_month} (hourly limit ${json.account_rate_limit_per_hour}).`);
}

async function apifyAccount() {
  if (!APIFY) return console.log('APIFY_TOKEN is not set.');
  const me = await getJson(`https://api.apify.com/v2/users/me?token=${encodeURIComponent(APIFY)}`);
  if (me.status !== 200 || !me.json) return console.log(`Apify account lookup failed (HTTP ${me.status}).`);
  const d = me.json.data || {};
  console.log(`Apify: plan "${d.plan && d.plan.id}", monthly usage credit "${d.plan && d.plan.monthlyUsageCreditsUsd}" USD.`);
  const lim = await getJson(`https://api.apify.com/v2/users/me/limits?token=${encodeURIComponent(APIFY)}`);
  const l = lim.json && lim.json.data;
  if (l && l.current) console.log(`Apify: used ${l.current.monthlyUsageUsd} of ${l.limits && l.limits.maxMonthlyUsageUsd} USD this month.`);
}

async function search(date) {
  const q = new URLSearchParams({
    engine: 'google_flights', departure_id: FROM, arrival_id: TO, outbound_date: date, type: '2',
    currency: 'GBP', hl: 'en', gl: 'uk', adults: '1', api_key: SERP,
  });
  const { status, json } = await getJson(`https://serpapi.com/search.json?${q}`);
  if (status !== 200 || !json) return console.log(`${date}: search failed (HTTP ${status}).`);
  if (json.error) return console.log(`${date}: ${json.error}`);
  const all = [...(json.best_flights || []), ...(json.other_flights || [])];
  const rows = all.map((f) => ({
    price: f.price,
    minutes: f.total_duration,
    stops: (f.flights || []).length - 1,
    airlines: [...new Set((f.flights || []).map((x) => x.airline))].join(' + '),
    route: (f.flights || []).map((x) => `${x.departure_airport && x.departure_airport.id}>${x.arrival_airport && x.arrival_airport.id}`).join(' '),
    layover: (f.layovers || []).map((x) => `${x.id} ${fmt(x.duration)}`).join(', '),
  })).filter((r) => r.price);
  rows.sort((a, b) => a.price - b.price);
  const fits = rows.filter((r) => r.price <= MAX_PRICE && r.minutes <= MAX_MIN);
  console.log(`\n${date}: ${rows.length} itineraries. Cheapest overall: ${rows[0] ? `£${rows[0].price} (${fmt(rows[0].minutes)}, ${rows[0].stops} stop(s))` : 'none'}.`);
  console.log(`  Under £${MAX_PRICE} and ${fmt(MAX_MIN)}: ${fits.length}.`);
  for (const r of (fits.length ? fits : rows).slice(0, 6)) console.log(`  £${r.price}  ${fmt(r.minutes)}  ${r.stops} stop(s)  ${r.airlines}  [${r.route}]${r.layover ? `  layover ${r.layover}` : ''}`);
  if (json.price_insights) console.log(`  Google's view: lowest £${json.price_insights.lowest_price}, typical £${(json.price_insights.typical_price_range || []).join('-')}, level "${json.price_insights.price_level}".`);
  console.log(`  Search metadata: status ${json.search_metadata && json.search_metadata.status}, cached ${json.search_metadata && json.search_metadata.cached ? 'yes' : 'no'}, took ${json.search_metadata && json.search_metadata.total_time_taken}s.`);
}

(async () => {
  await serpAccount();
  await apifyAccount();
  if (!SERP) return;
  for (const date of DATES) await search(date);
  console.log('\n--- after the test ---');
  await serpAccount();
})().catch((e) => { console.error('Test failed:', e.message); process.exit(1); });
