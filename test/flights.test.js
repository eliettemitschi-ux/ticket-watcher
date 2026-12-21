// The flight price watcher: shared logic (docs/flights.js) and the job (scripts/run-flights.js).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const FW = require('../docs/flights.js');
const { runFlights } = require('../scripts/run-flights.js');

const NOW = Date.parse('2026-12-20T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

// --- Airports ---
assert.deepStrictEqual(FW.expandAirports('lon'), ['LHR', 'LGW', 'STN', 'LTN', 'LCY']);
assert.deepStrictEqual(FW.expandAirports('REC, rec'), ['REC']);
assert.deepStrictEqual(FW.expandAirports('SAO gru'), ['GRU', 'CGH', 'VCP']);
assert.strictEqual(FW.expandAirports('London'), null);
assert.strictEqual(FW.expandAirports(''), null);

// --- A watch is checked before it is saved ---
const base = { from: 'LON', to: 'REC', dates: ['2027-02-06', '2027-02-04', '2027-02-04'], maxPrice: 600, maxHours: 20 };
const ok = FW.cleanWatch({ ...base, fromLabel: 'London', toLabel: 'Recife' }, NOW);
assert.deepStrictEqual(ok.watch.dates, ['2027-02-04', '2027-02-06']);
assert.strictEqual(ok.watch.from, 'LHR,LGW,STN,LTN,LCY');
assert.strictEqual(ok.watch.sprintDays, 7);
assert.ok(FW.cleanWatch({ ...base, from: 'x' }, NOW).error.includes('From'));
assert.ok(FW.cleanWatch({ ...base, dates: [] }, NOW).error.includes('date'));
assert.ok(FW.cleanWatch({ ...base, dates: ['2026-12-01'] }, NOW).error.includes('gone'));
assert.ok(FW.cleanWatch({ ...base, maxPrice: 0 }, NOW).error.includes('price'));
assert.ok(FW.cleanWatch({ ...base, maxHours: -1 }, NOW).error.includes('hours'));

// --- Reading a SerpApi answer, and what fits ---
const leg = (from, to, airline, time) => ({ airline, departure_airport: { id: from, time }, arrival_airport: { id: to } });
const answer = {
  best_flights: [
    { price: 517, total_duration: 735, flights: [leg('LHR', 'MAD', 'British Airways', '2027-02-06 07:00'), leg('MAD', 'REC', 'Iberia', '2027-02-06 10:00')], layovers: [{ id: 'MAD', duration: 65 }] },
  ],
  other_flights: [
    { price: 450, total_duration: 1500, flights: [leg('LGW', 'LIS', 'TAP', '2027-02-06 06:00'), leg('LIS', 'REC', 'TAP', '2027-02-06 20:00')], layovers: [{ id: 'LIS', duration: 600 }] },
    { price: 700, total_duration: 600, flights: [leg('LHR', 'REC', 'BA', '2027-02-06 09:00')] },
    { price: 0, total_duration: 100, flights: [] }, // no price: ignored
  ],
};
const rows = FW.parseOffers(answer);
assert.strictEqual(rows.length, 3);
assert.deepStrictEqual([rows[0].stops, rows[0].airlines, rows[0].layovers], [1, 'British Airways + Iberia', 'MAD 1h05']);
const watch = { ...ok.watch, id: 'w1' };
let s = FW.summarise(rows, watch);
assert.strictEqual(s.cheapest.price, 450); // cheapest overall, even though it is too slow
assert.strictEqual(s.fit.price, 517); // cheapest that fits price, hours and stops
assert.strictEqual(FW.summarise(rows, { ...watch, maxPrice: 400 }).fit, null);
assert.strictEqual(FW.summarise(rows, { ...watch, maxPrice: 800, directOnly: true }).fit.price, 700); // direct only
assert.strictEqual(FW.summarise([], watch).cheapest, null);

// --- Pacing and budget ---
const w2 = { ...watch, createdAt: iso(NOW - 2 * 86400000), sprintDays: 7 };
assert.strictEqual(FW.inSprint(w2, NOW), true);
assert.strictEqual(FW.inSprint({ ...w2, createdAt: iso(NOW - 8 * 86400000) }, NOW), false);
assert.strictEqual(FW.dueNow(w2, undefined, NOW), true); // never looked
assert.strictEqual(FW.dueNow(w2, iso(NOW - 30 * 60000), NOW), false); // 30 minutes ago, sprint
assert.strictEqual(FW.dueNow(w2, iso(NOW - 100 * 60000), NOW), false); // 100 minutes ago, sprint: not yet 2 hours
assert.strictEqual(FW.dueNow(w2, iso(NOW - 121 * 60000), NOW), true); // just over 2 hours ago
assert.strictEqual(FW.dueNow(w2, iso(NOW - 30 * 60000), NOW, true), true); // forced
const old = { ...w2, createdAt: iso(NOW - 9 * 86400000) };
assert.strictEqual(FW.dueNow(old, iso(NOW - 5 * 3600000), NOW), false); // after the sprint: about daily
assert.strictEqual(FW.dueNow(old, iso(NOW - 21 * 3600000), NOW), true);
assert.strictEqual(FW.searchesAllowed(100, 3), 3);
assert.strictEqual(FW.searchesAllowed(16, 3), 1); // 15 are kept back
assert.strictEqual(FW.searchesAllowed(15, 3), 0);
assert.strictEqual(FW.searchesAllowed(undefined, 3), 0);

// --- Alerts: first fit, cheaper fit, never the same price twice, and again after a gap ---
const fit517 = { price: 517, minutes: 735, stops: 1, airlines: 'BA', layovers: 'MAD 1h05' };
let d = FW.decideAlert(null, fit517, 'T1');
assert.deepStrictEqual([d.alert, d.remember.price], [true, 517]);
d = FW.decideAlert(d.remember, fit517, 'T2');
assert.strictEqual(d.alert, false);
d = FW.decideAlert({ price: 517, at: 'T1' }, { ...fit517, price: 480 }, 'T3');
assert.deepStrictEqual([d.alert, d.remember.price], [true, 480]);
d = FW.decideAlert({ price: 480, at: 'T3' }, { ...fit517, price: 490 }, 'T4');
assert.strictEqual(d.alert, false); // dearer than the last alert
d = FW.decideAlert({ price: 480, at: 'T3' }, null, 'T5');
assert.deepStrictEqual([d.alert, d.remember], [false, null]); // nothing fits: memory cleared
assert.strictEqual(FW.decideAlert(null, fit517, 'T6').alert, true); // so a fit returning alerts again
const text = FW.alertText(watch, '2027-02-06', fit517, { price: 560 });
assert.ok(text.title.startsWith('Flight £517: LON'.replace('LON', watch.fromLabel)) || text.title.startsWith('Flight £517:'));
assert.ok(text.message.includes('12h15') && text.message.includes('1 stop (MAD 1h05)') && text.message.includes('down from £560'));
assert.ok(text.url.startsWith('https://www.google.com/travel/flights?q='));

// --- Booking links: a Google Flights search for the route and date, using the city code ---
const link = FW.googleFlightsUrl(watch, '2027-02-06');
assert.ok(link.startsWith(`https://www.google.com/travel/flights?q=${encodeURIComponent('Flights from LON to REC on 2027-02-06 one way')}`), link);
assert.ok(link.includes('curr=GBP') && link.includes('hl=en') && link.includes('gl=uk'));
assert.ok(FW.googleFlightsUrl({ ...watch, from: 'LHR,LGW' }, '2027-02-06').includes(encodeURIComponent('from LHR LGW to')), 'a list with no city code is passed as typed');
assert.ok(FW.alertText(watch, '2027-02-06', { ...fit517, departs: '2027-02-06 07:30' }, null).message.includes('leaving 07:30'));
assert.ok(!FW.alertText(watch, '2027-02-06', fit517, null).message.includes('leaving'), 'no departure time, no mention');

// --- History is capped ---
const big = FW.appendHistory({ rows: new Array(19999).fill([0]) }, [[1], [2], [3]]);
assert.strictEqual(big.rows.length, 20000);
assert.deepStrictEqual(big.rows.slice(-3), [[1], [2], [3]]);

// --- The tab draws without scripts or errors ---
// "Price now" is the cheapest within the time (and direct) limits, whatever the price limit.
assert.strictEqual(s.fast.price, 517);
assert.strictEqual(FW.summarise(rows, { ...watch, maxPrice: 400 }).fast.price, 517);
assert.strictEqual(FW.summarise(rows, { ...watch, maxHours: 5 }).fast, null);
assert.strictEqual(FW.summarise(rows, { ...watch, directOnly: true }).fast.price, 700);

// --- Tendency: needs 3 looks over 6 hours; compares the first three with the last three ---
const HR = 3600000;
const pt = (h, p) => [NOW - h * HR, p];
assert.strictEqual(FW.trend([pt(30, 500), pt(20, 500)], NOW).dir, 'early'); // only 2 looks
assert.strictEqual(FW.trend([pt(2, 500), pt(1, 500), pt(0.5, 500)], NOW).dir, 'early'); // under 6 hours apart
let tr = FW.trend([pt(40, 600), pt(36, 600), pt(32, 600), pt(8, 560), pt(4, 560), pt(0, 560)], NOW);
assert.deepStrictEqual([tr.dir, tr.change, tr.hours], ['down', -40, 40]);
assert.strictEqual(FW.trend([pt(40, 500), pt(36, 500), pt(32, 500), pt(8, 530), pt(4, 530), pt(0, 530)], NOW).dir, 'up');
assert.strictEqual(FW.trend([pt(40, 500), pt(36, 505), pt(32, 500), pt(8, 503), pt(4, 500), pt(0, 502)], NOW).dir, 'flat'); // under £10
assert.strictEqual(FW.trend([pt(200, 900), pt(190, 900), pt(180, 900), pt(10, 500), pt(5, 500), pt(0, 500)], NOW).dir, 'flat'); // looks older than 3 days are ignored

// --- Cheapest ever ---
assert.deepStrictEqual(FW.cheapestEver([[1, 600], [2, 520], [3, 540]], { price: 530 }, 9), { price: 520, at: 2 });
assert.deepStrictEqual(FW.cheapestEver([[1, 600], [2, 520]], { price: 510 }, 9), { price: 510, at: 9 });
assert.strictEqual(FW.cheapestEver([], null, 9), null);

// --- Advice: buy, buy soon, or wait ---
const w500 = { ...watch, maxPrice: 500, currency: 'GBP' };
const stNow = (fast, extra) => ({ checkedAt: iso(NOW), fast, cheapest: fast, fit: null, ...extra });
const f517 = { price: 517, minutes: 735, stops: 1, airlines: 'BA' };
const far = '2027-04-01'; // months away
let a = FW.advice(w500, stNow(f517, { fit: { ...f517, price: 480 } }), { dir: 'flat', change: 0, hours: 0 }, far, NOW);
assert.deepStrictEqual([a.key, a.label], ['buy', 'Buy now']);
a = FW.advice(w500, stNow(null, { cheapest: { price: 631, minutes: 2295 } }), { dir: 'flat' }, far, NOW);
assert.deepStrictEqual([a.key, a.label], ['wait', 'Not yet']);
assert.ok(a.reason.includes('Nothing within your 20h limit') && a.reason.includes('£631'));
a = FW.advice(w500, stNow(f517), { dir: 'down', change: -43, hours: 40 }, far, NOW);
assert.deepStrictEqual([a.key, a.label], ['wait', 'Wait']);
assert.ok(a.reason.includes('Getting cheaper (£43 down in 40 hours)') && a.reason.includes('£17 over your £500 limit'));
a = FW.advice(w500, stNow(f517), { dir: 'up', change: 25, hours: 48 }, far, NOW);
assert.deepStrictEqual([a.key, a.label], ['soon', 'Buy soon']);
a = FW.advice(w500, stNow(f517), { dir: 'flat', change: 0, hours: 40 }, far, NOW);
assert.deepStrictEqual([a.key, a.label], ['wait', 'Wait']);
assert.ok(a.reason.includes('no movement'));
a = FW.advice(w500, stNow(f517), { dir: 'early' }, far, NOW);
assert.ok(a.reason.includes('too few looks'));
a = FW.advice(w500, stNow(f517), { dir: 'flat', change: 0, hours: 40 }, '2027-01-05', NOW); // 16 days to go
assert.deepStrictEqual([a.key, a.label], ['soon', 'Buy soon']);
assert.ok(a.reason.includes('days to go'));
assert.strictEqual(FW.advice(w500, undefined, { dir: 'early' }, far, NOW).key, 'none');

// --- The tab shows price now, cheapest ever, tendency and the advice ---
const hist = { rows: [[40, 560], [36, 560], [32, 560], [8, 517], [4, 517], [0, 517]].map(([h, p]) => [iso(NOW - h * HR).slice(0, 16), 'w1', '2027-02-06', p, null, 9, p]) };
const html = FW.tabHtml([w500], { watches: { w1: { dates: { '2027-02-06': stNow({ ...f517, departs: '2027-02-06 07:30' }, { cheapest: f517, source: 'apify' }) } } }, updatedAt: iso(NOW) }, hist, NOW);
for (const bit of ['Book: open this date on Google Flights', 'href="https://www.google.com/travel/flights?q=Flights%20from%20LON%20to%20REC', 'target="_blank" rel="noopener noreferrer"', 'leaves 07:30','>Wait<', 'Getting cheaper', 'Price now <strong>£517</strong>', 'Cheapest ever <strong>£517</strong>', 'Tendency: getting cheaper, £43 down in 40 hours', 'via Apify', '6 looks', 'data-fl-remove="w1"']) assert.ok(html.includes(bit), bit);
// Before any trend exists, it says so, and state saved before "price now" existed still reads.
const legacy = FW.tabHtml([w500], { watches: { w1: { dates: { '2027-02-06': { checkedAt: iso(NOW), cheapest: f517, fit: null } } } } }, { rows: [] }, NOW);
assert.ok(legacy.includes('Price now <strong>£517</strong>') && legacy.includes('too early to say'));
assert.ok(FW.tabHtml([w500], { watches: { w1: { dates: { '2027-02-06': { checkedAt: iso(NOW), cheapest: { price: 631, minutes: 2295, stops: 1, airlines: 'TAP' }, fast: null } } } } }, { rows: [] }, NOW).includes('nothing within your limits'));
assert.ok(FW.tabHtml([], null, null, NOW).includes('No flights watched'));
assert.ok(FW.statusLine(null, NOW).includes('No flight check has run yet'));
assert.ok(FW.statusLine({ updatedAt: iso(NOW), serpapi: { left: 200, limit: 250 } }, NOW).includes('200 of 250'));

// --- The job, end to end, with a fake SerpApi ---
async function job(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-flights-'));
  fs.writeFileSync(path.join(dir, 'flight-watches.json'), JSON.stringify({ watches: [{ ...watch, createdAt: iso(NOW - 3600000) }] }));
  if (state) fs.writeFileSync(path.join(dir, 'flight-state.json'), JSON.stringify(state));
  return dir;
}
const apifyFlight = (price, mins) => ({ type: 'flight', price, currency: 'GBP', stops: 1, totalDurationMinutes: mins, departAt: '2027-02-06T07:30', legs: [{ from: 'LHR', to: 'MAD', airline: 'British Airways' }, { from: 'MAD', to: 'REC', airline: 'Iberia' }], layovers: [{ airport: 'MAD', durationMinutes: 65 }] });
function fakeFetch(calls, left, price, apify = {}) {
  return async (url, init) => {
    calls.push(String(url).replace(/api_key=[^&]+/, 'api_key=***'));
    if (String(url).includes('api.apify.com/v2/users/me/limits')) {
      if (apify.accountFails) return { status: 401, text: async () => '{}' };
      return { status: 200, text: async () => JSON.stringify({ data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: apify.usedUsd || 0 } } }) };
    }
    if (String(url).includes('run-sync-get-dataset-items')) {
      calls.push(`apify input ${init.body}`);
      if (apify.fails) return { status: 500, text: async () => '{"error":"boom"}' };
      const items = [apifyFlight(apify.price || price, 735), { type: 'notice', notice: 'cheapest first' }];
      return { status: 201, text: async () => JSON.stringify(items) };
    }
    if (String(url).includes('account.json')) return { status: 200, text: async () => JSON.stringify({ plan_searches_left: left, this_month_usage: 250 - left, searches_per_month: 250 }) };
    const body = { best_flights: [{ price, total_duration: 735, flights: [leg('LHR', 'MAD', 'BA', 't'), leg('MAD', 'REC', 'Iberia', 't')], layovers: [{ id: 'MAD', duration: 65 }] }] };
    return { status: 200, text: async () => JSON.stringify(body) };
  };
}

(async () => {
  const sent = [];
  const notify = async (t) => { sent.push(t); return { sent: true }; };
  const quiet = () => {};

  // First run: both dates searched, one alert each (517 fits), state and history saved.
  let dir = await job();
  let calls = [];
  let r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch(calls, 200, 517), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual([r.checked, r.alerts], [2, 2]);
  assert.strictEqual(calls.filter((c) => c.includes('search.json')).length, 2);
  assert.ok(calls.every((c) => !c.includes('api_key=k')), 'the key is never logged');
  let st = JSON.parse(fs.readFileSync(path.join(dir, 'flight-state.json'), 'utf8'));
  assert.strictEqual(st.watches.w1.dates['2027-02-04'].fit.price, 517);
  assert.strictEqual(st.watches.w1.dates['2027-02-04'].fast.price, 517); // "price now"
  assert.strictEqual(st.serpapi.left, 198);
  const histRows = JSON.parse(fs.readFileSync(path.join(dir, 'flight-history.json'), 'utf8')).rows;
  assert.strictEqual(histRows.length, 2);
  assert.strictEqual(histRows[0][6], 517); // the history keeps price now for the trend

  // Soon after: nothing is due, so no searches and no repeat alerts.
  calls = [];
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch(calls, 198, 517), nowMs: NOW + 30 * 60000, notify, log: quiet });
  assert.strictEqual(r.checked, 0);
  assert.strictEqual(calls.length, 0);

  // Two hours on, same price: searched but not alerted again. Cheaper: alerted.
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 198, 517), nowMs: NOW + 2 * 3600000, notify, log: quiet });
  assert.deepStrictEqual([r.checked, r.alerts], [2, 0]);
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 196, 480), nowMs: NOW + 4 * 3600000, notify, log: quiet });
  assert.deepStrictEqual([r.checked, r.alerts], [2, 2]);
  assert.ok(sent[sent.length - 1].message.includes('down from £517'));

  // A price that does not fit never alerts.
  sent.length = 0;
  dir = await job();
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 200, 650), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual([r.checked, r.alerts, sent.length], [2, 0, 0]);

  // Low allowance: only what the reserve allows, and it says so.
  dir = await job();
  calls = [];
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch(calls, 16, 517), nowMs: NOW, notify, log: quiet });
  assert.strictEqual(r.checked, 1);
  st = JSON.parse(fs.readFileSync(path.join(dir, 'flight-state.json'), 'utf8'));
  assert.ok(st.serpapi.note.includes('1 due check was left for later'));
  dir = await job();
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 15, 517), nowMs: NOW, notify, log: quiet });
  assert.strictEqual(r.checked, 0);

  // No key: it does nothing and says so.
  dir = await job();
  r = await runFlights({ dir, env: {}, fetchImpl: fakeFetch([], 200, 517), nowMs: NOW, notify, log: quiet });
  assert.strictEqual(r.checked, 0);

  // A failed alert is retried on the next run.
  dir = await job();
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 200, 517), nowMs: NOW, notify: async () => { throw new Error('ntfy down'); }, log: quiet });
  assert.strictEqual(r.alerts, 0);
  r = await runFlights({ dir, env: { SERPAPI_KEY: 'k' }, fetchImpl: fakeFetch([], 198, 517), nowMs: NOW + 2 * 3600000, notify, log: quiet });
  assert.strictEqual(r.alerts, 2);

  // --- Two sources: Apify (a second view of Google Flights) alongside SerpApi ---
  const both = { SERPAPI_KEY: 'k', APIFY_TOKEN: 't' };
  const sourcesOf = (dir0) => { const s = JSON.parse(fs.readFileSync(path.join(dir0, 'flight-state.json'), 'utf8')); return Object.values(s.watches.w1.dates).map((d) => d.source); };

  // The source with the bigger share of its allowance goes first: Apify is untouched, SerpApi partly used.
  dir = await job();
  calls = [];
  r = await runFlights({ dir, env: both, fetchImpl: fakeFetch(calls, 200, 517), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual(sourcesOf(dir), ['apify', 'apify']);
  const input = JSON.parse(calls.find((c) => c.startsWith('apify input ')).slice('apify input '.length));
  assert.deepStrictEqual([input.origin, input.destination, input.sortBy, input.maxResults, input.currency], ['LON', 'REC', 'price', 20, 'GBP']);
  assert.ok(!calls.some((c) => c.includes('search.json')), 'SerpApi was not used');
  st = JSON.parse(fs.readFileSync(path.join(dir, 'flight-state.json'), 'utf8'));
  assert.strictEqual(st.apify.limitUsd, 5);
  assert.ok(st.apify.leftUsd < 5 && st.apify.recent.length === 2, 'what was just spent is remembered, as Apify bills with a delay');
  assert.strictEqual(st.watches.w1.dates['2027-02-04'].fit.airlines, 'British Airways + Iberia');

  // Apify nearly used up: SerpApi takes over.
  dir = await job();
  r = await runFlights({ dir, env: both, fetchImpl: fakeFetch([], 200, 517, { usedUsd: 4.8 }), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual(sourcesOf(dir), ['serpapi', 'serpapi']);

  // Apify fails: the same look is made with SerpApi instead, and nothing is lost.
  dir = await job();
  r = await runFlights({ dir, env: both, fetchImpl: fakeFetch([], 200, 517, { fails: true }), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual(sourcesOf(dir), ['serpapi', 'serpapi']);
  assert.strictEqual(r.checked, 2);

  // The Apify account cannot be read: SerpApi alone carries on.
  dir = await job();
  r = await runFlights({ dir, env: both, fetchImpl: fakeFetch([], 200, 517, { accountFails: true }), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual(sourcesOf(dir), ['serpapi', 'serpapi']);

  // Only an Apify token: it works alone. A list of airports with no city code cannot be sent to Apify.
  dir = await job();
  r = await runFlights({ dir, env: { APIFY_TOKEN: 't' }, fetchImpl: fakeFetch([], 0, 517), nowMs: NOW, notify, log: quiet });
  assert.deepStrictEqual(sourcesOf(dir), ['apify', 'apify']);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-flights-'));
  fs.writeFileSync(path.join(dir, 'flight-watches.json'), JSON.stringify({ watches: [{ ...watch, from: 'LHR,LGW', createdAt: iso(NOW - 3600000) }] }));
  r = await runFlights({ dir, env: { APIFY_TOKEN: 't' }, fetchImpl: fakeFetch([], 0, 517), nowMs: NOW, notify, log: quiet });
  assert.strictEqual(r.checked, 0, 'no source can serve it, so it waits');
  r = await runFlights({ dir, env: both, fetchImpl: fakeFetch([], 200, 517), nowMs: NOW, notify, log: quiet });
  assert.strictEqual(r.checked, 2);
  assert.deepStrictEqual(sourcesOf(dir), ['serpapi', 'serpapi']);

  // Both fail: the failure is recorded for the page, no alert is made and no price is invented.
  dir = await job();
  r = await runFlights({ dir, env: both, fetchImpl: async (url) => ({ status: String(url).includes('account') || String(url).includes('limits') ? 200 : 500, text: async () => (String(url).includes('limits') ? '{"data":{"limits":{"maxMonthlyUsageUsd":5},"current":{"monthlyUsageUsd":0}}}' : String(url).includes('account') ? '{"plan_searches_left":200,"this_month_usage":50,"searches_per_month":250}' : '{}') }), nowMs: NOW, notify, log: quiet });
  st = JSON.parse(fs.readFileSync(path.join(dir, 'flight-state.json'), 'utf8'));
  assert.ok(st.watches.w1.dates['2027-02-04'].lastError.includes('apify') && !st.watches.w1.dates['2027-02-04'].cheapest);

  // Reading Apify's answer, and the city-code rule.
  assert.deepStrictEqual(FW.parseApifyItems([apifyFlight(517, 735), { type: 'notice', notice: 'x' }, { type: 'flight', price: 0 }, null]).map((x) => [x.price, x.minutes, x.stops, x.airlines, x.route, x.layovers]), [[517, 735, 1, 'British Airways + Iberia', 'LHR>MAD MAD>REC', 'MAD 1h05']]);
  assert.strictEqual(FW.apifyPlace('LHR,LGW,STN,LTN,LCY'), 'LON');
  assert.strictEqual(FW.apifyPlace('rec'.toUpperCase()), 'REC');
  assert.strictEqual(FW.apifyPlace('LHR,LGW'), null);
  assert.ok(FW.statusLine({ updatedAt: iso(NOW), serpapi: { left: 200, limit: 250 }, apify: { leftUsd: 4.5, limitUsd: 5 } }, NOW).includes('Apify $4.50 of $5 credit left'));

  console.log('All flight watcher tests passed.');
})().catch((e) => { console.error(e); process.exit(1); });
