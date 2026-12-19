#!/usr/bin/env node
// Temporary test: one-way Google Flights searches through SerpApi, printed as short summaries.
// SEARCHES is a ';' separated list of FROM>TO@DATE, each airport list comma separated.
// Never prints a key. The account lookups are free; each search uses one search.

const SERP = process.env.SERPAPI_KEY;
const SEARCHES = (process.env.SEARCHES || '').split(';').map((s) => s.trim()).filter(Boolean);
const MAX_MIN = Number(process.env.FLIGHT_MAX_MINUTES || 20 * 60);

const fmt = (mins) => `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}`;

async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, json };
}

async function left() {
  const { status, json } = await getJson(`https://serpapi.com/account.json?api_key=${encodeURIComponent(SERP)}`);
  if (status === 200 && json) console.log(`SerpApi: ${json.this_month_usage} used this month, ${json.plan_searches_left} left of ${json.searches_per_month}.`);
}

async function run(spec) {
  const m = /^(.+?)>(.+?)@(\d{4}-\d{2}-\d{2})$/.exec(spec);
  if (!m) return console.log(`Bad search "${spec}"`);
  const [, from, to, date] = m;
  const q = new URLSearchParams({ engine: 'google_flights', departure_id: from, arrival_id: to, outbound_date: date, type: '2', currency: 'GBP', hl: 'en', gl: 'uk', adults: '1', api_key: SERP });
  const { status, json } = await getJson(`https://serpapi.com/search.json?${q}`);
  if (status !== 200 || !json) return console.log(`${spec}: failed (HTTP ${status}).`);
  if (json.error) return console.log(`${spec}: ${json.error}`);
  const rows = [...(json.best_flights || []), ...(json.other_flights || [])]
    .map((f) => ({ price: f.price, minutes: f.total_duration, stops: (f.flights || []).length - 1, airlines: [...new Set((f.flights || []).map((x) => x.airline))].join(' + '), route: (f.flights || []).map((x) => `${x.departure_airport && x.departure_airport.id}>${x.arrival_airport && x.arrival_airport.id}`).join(' '), layover: (f.layovers || []).map((x) => `${x.id} ${fmt(x.duration)}`).join(', ') }))
    .filter((r) => r.price)
    .sort((a, b) => a.price - b.price);
  const within = rows.filter((r) => r.minutes <= MAX_MIN);
  const line = (r) => `£${r.price}  ${fmt(r.minutes)}  ${r.stops} stop(s)  ${r.airlines}  [${r.route}]${r.layover ? `  layover ${r.layover}` : ''}`;
  console.log(`\n${from} > ${to} on ${date}: ${rows.length} itineraries.`);
  if (rows[0]) console.log(`  Cheapest: ${line(rows[0])}`);
  if (within[0]) console.log(`  Cheapest within ${fmt(MAX_MIN)}: ${line(within[0])}`);
  else console.log(`  None within ${fmt(MAX_MIN)}.`);
}

(async () => {
  if (!SERP) return console.log('SERPAPI_KEY is not set.');
  await left();
  for (const s of SEARCHES) await run(s);
  console.log('\n--- after ---');
  await left();
})().catch((e) => { console.error('Test failed:', e.message); process.exit(1); });
