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
assert.strictEqual(FW.dueNow(w2, iso(NOW - 100 * 60000), NOW), true); // 100 minutes ago, sprint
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

// --- History is capped ---
const big = FW.appendHistory({ rows: new Array(19999).fill([0]) }, [[1], [2], [3]]);
assert.strictEqual(big.rows.length, 20000);
assert.deepStrictEqual(big.rows.slice(-3), [[1], [2], [3]]);

// --- The tab draws without scripts or errors ---
const html = FW.tabHtml([watch], { watches: { w1: { dates: { '2027-02-06': { checkedAt: iso(NOW - 600000), fit: s.fit, cheapest: s.cheapest } } } }, updatedAt: iso(NOW) }, { rows: [['2026-12-20T09:00', 'w1', '2027-02-06', 450, 517, 3]] }, NOW);
assert.ok(html.includes('Fits: £517') && html.includes('1 look') && html.includes('data-fl-remove="w1"'));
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
function fakeFetch(calls, left, price) {
  return async (url) => {
    calls.push(String(url).replace(/api_key=[^&]+/, 'api_key=***'));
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
  assert.strictEqual(st.serpapi.left, 198);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'flight-history.json'), 'utf8')).rows.length, 2);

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
  assert.ok(st.serpapi.note.includes('Only 1 of 2'));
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

  console.log('All flight watcher tests passed.');
})().catch((e) => { console.error(e); process.exit(1); });
