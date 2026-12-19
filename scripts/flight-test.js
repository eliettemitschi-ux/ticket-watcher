// Temporary: one small Apify Google Flights test. Prints the shape of the answer, never the token.
const TOKEN = process.env.APIFY_TOKEN;
const ACTOR = 'lergassy~google-flights-scraper';
async function run(input) {
  const url = `https://api.apify.com/v2/acts/${ACTOR}/run-sync-get-dataset-items?maxTotalChargeUsd=0.05&timeout=120`;
  const t0 = Date.now();
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  const text = await res.text();
  let items = null; try { items = JSON.parse(text); } catch { /* */ }
  console.log(`\n== origin "${input.origin}" -> HTTP ${res.status}, ${Date.now() - t0}ms, ${Array.isArray(items) ? items.length : 'no array'} items`);
  if (!Array.isArray(items)) { console.log(text.slice(0, 300)); return; }
  for (const it of items.slice(0, 6)) console.log(`  item: type=${it.type || it.recordType || '-'} price=${it.price} ${it.currency || ''} mins=${it.totalDurationMinutes} stops=${it.stops} depart=${it.departAt}`);
  const first = items.find((i) => typeof i.price === 'number');
  if (first) console.log('  FIRST FLIGHT KEYS:', Object.keys(first).join(', '), '\n  LEG0:', JSON.stringify((first.legs || [])[0]), '\n  LAYOVERS:', JSON.stringify(first.layovers));
  const sum = items.find((i) => i.search || i.type === 'search' || i.priceHistory);
  if (sum) console.log('  SUMMARY KEYS:', Object.keys(sum).join(', '));
  const rest = items.filter((i) => typeof i.price !== 'number').slice(0, 2).map((i) => Object.keys(i).slice(0, 12).join(','));
  if (rest.length) console.log('  NON-FLIGHT ROWS KEYS:', rest.join(' || '));
}
(async () => {
  const me = await (await fetch('https://api.apify.com/v2/users/me/limits', { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const d = me.data || {};
  console.log('Apify usage before:', JSON.stringify({ used: d.current && d.current.monthlyUsageUsd, max: d.limits && d.limits.maxMonthlyUsageUsd }));
  const base = { destination: 'REC', departureDate: '2027-02-06', adults: 1, currency: 'GBP', market: 'GB', maxResults: 12, sortBy: 'price' };
  await run({ ...base, origin: 'LON' });
  await run({ ...base, origin: 'LHR,LGW,STN,LTN,LCY' });
  const me2 = await (await fetch('https://api.apify.com/v2/users/me/limits', { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  console.log('\nApify usage after:', JSON.stringify({ used: me2.data.current.monthlyUsageUsd }));
})().catch((e) => { console.error('failed:', e.message); process.exit(1); });