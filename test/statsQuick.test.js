// The "Quick answers" block and weekday chart at the top of the Stats tab.
const assert = require('assert');
const S = require('../docs/stats.js');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const DAY = 86400000;

// 12 travel days per direction: first seen not on sale, tickets appear 10 days
// before travel, price rises 2 days later, tickets gone 4 days before travel.
// With comeback = true, every other date also gets one comeback: back 6 hours
// after going, at a higher price, lasting 5 hours.
function history(comeback) {
  const events = [];
  for (let d = 0; d < 12; d++) {
    const travel = Date.parse('2026-11-05T00:00:00Z') + d * DAY;
    const date = new Date(travel).toISOString().slice(0, 10);
    for (const route of ['london-paris', 'paris-london']) {
      events.push([iso(travel - 14 * DAY), route, date, null, 'i']);
      events.push([iso(travel - 10 * DAY + 3600000), route, date, 40, 'n']);
      events.push([iso(travel - 8 * DAY), route, date, 55, 'c']);
      events.push([iso(travel - 4 * DAY), route, date, null, 'g']);
      if (comeback && d % 2 === 0) {
        events.push([iso(travel - 4 * DAY + 6 * 3600000), route, date, 60, 'n']);
        events.push([iso(travel - 4 * DAY + 11 * 3600000), route, date, null, 'g']);
      }
    }
  }
  events.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { since: '2026-10-22T00:00Z', events };
}

const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

// Empty history must not throw and still shows every section.
let html = S.html(S.analyse({ since: null, events: [] }, NOW));
for (const q of ['1. When to book', '2. Wait or buy?', '3. Will tickets appear?', '4. Second chances', 'When tickets appear and run out']) assert.ok(html.includes(q), q);

// With data and no comebacks.
let out = text(S.html(S.analyse(history(false), NOW)));
assert.ok(out.includes('about 10 days before travel'));
assert.ok(out.includes("Don't wait."));
assert.ok(out.includes('Yes. Every date we watched'));
assert.ok(out.includes('Rarely. None of the 24 dates that sold out had tickets come back'));
assert.ok(out.includes('Never later than 10 days before travel'));

// With comebacks: how often, how long the windows last, and what they cost.
const stats = S.analyse(history(true), NOW);
const sec = S.secondFigures(stats, 'both');
assert.strictEqual(sec.everWent, 24);
assert.strictEqual(sec.returned, 12);
assert.strictEqual(sec.windows, 12);
assert.strictEqual(Math.round(sec.gapH), 6);
assert.strictEqual(Math.round(sec.openH), 5);
assert.strictEqual(sec.first.higher, 12); // back dearer than the first price
assert.strictEqual(sec.before.higher, 12); // and dearer than just before it went
out = text(S.html(stats));
assert.ok(out.includes('Yes, often. Tickets came back on 12 of 24 dates'));
assert.ok(out.includes('a median of 5 hours'));

// Per weekday: how many comebacks, after how long, for how long, and drawn in the chart.
const mon = S.secondFigures(stats, 'both', 0);
assert.strictEqual(mon.everWent, 4); // two Mondays, two directions
assert.strictEqual(mon.windows, 2);
assert.strictEqual(mon.perDateAvg, 0.5);
assert.strictEqual(Math.round(mon.gapH), 6);
assert.ok(out.includes('Once gone, tickets came back'));
assert.ok(out.includes('typically after 6 hours'));
assert.ok(out.includes('Price: on average never cheaper than first release (median +£20)'));

// The worked example: appears 10 days before, gone, back, gone for good, in weekday words.
const story = S.typicalStory(stats, 'both', 3).replace(/<[^>]+>/g, ''); // Thursday trips
assert.ok(story.startsWith('A typical Thursday trip: tickets appear'), story);
assert.ok(story.includes('(10 days before)'), story);
assert.ok(story.includes('are gone by'), story);
assert.ok(story.includes('come back'), story);
assert.ok(story.includes('then gone for good by'), story);
// No comebacks, no "come back".
const noBack = S.typicalStory(S.analyse(history(false), NOW), 'both', 3).replace(/<[^>]+>/g, '');
assert.ok(noBack.endsWith('and they do not come back.'), noBack);
assert.ok(S.html(stats).includes('wk-back')); // comeback windows are drawn
assert.ok(out.includes('· back ~'));

// The weekday chart: tickets appear 10 days before, gone 4 days before, and
// every ticket went 4 days 6 hours after appearing (so none within 24 hours).
const w = S.weekdayFigures(stats, 'both', 0);
assert.strictEqual(w.appear, 10);
assert.strictEqual(w.out, 4);
assert.strictEqual(w.h24, 0);
const one = S.weekdayFigures(stats, 'london-paris', 0);
assert.ok(one.n > 0 && one.n < w.n);

// A date that never got tickets is named, not hidden.
const miss = history(false);
miss.events.push(['2026-11-17T00:00Z', 'london-paris', '2026-11-30', null, 'i']); // seen 13 days ahead, before release
out = text(S.html(S.analyse(miss, NOW)));
assert.ok(out.includes('Almost always'));
assert.ok(out.includes('No tickets ever appeared for: London → Paris'));

// Ranking the weekdays by how easy a ticket is to get, and by price.
// 28 travel days per direction. Tuesday tickets stay on sale (gone 4 days before travel),
// every other day's are gone 2 hours after they appear; Tuesdays also cost more.
function rankHistory() {
  const events = [];
  for (let d = 0; d < 28; d++) {
    const travel = Date.parse('2026-11-02T00:00:00Z') + d * DAY;
    const date = new Date(travel).toISOString().slice(0, 10);
    const tuesday = new Date(travel).getUTCDay() === 2;
    for (const route of ['london-paris', 'paris-london']) {
      events.push([iso(travel - 14 * DAY), route, date, null, 'i']);
      events.push([iso(travel - 10 * DAY + 3600000), route, date, tuesday ? 55 : 40, 'n']);
      events.push([iso(tuesday ? travel - 4 * DAY : travel - 10 * DAY + 3 * 3600000), route, date, null, 'g']);
    }
  }
  events.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { since: '2026-10-10T00:00Z', events };
}
const rankStats = S.analyse(rankHistory(), Date.parse('2027-01-10T12:00:00Z'));
const ranking = S.rankedDays(rankStats);
assert.strictEqual(ranking.ranked.length, 7);
assert.strictEqual(ranking.ranked[0].name, 'Tuesday');
assert.strictEqual(ranking.ranked[0].still24, 100);
assert.strictEqual(ranking.ranked[0].price, 55);
assert.strictEqual(ranking.ranked[6].still24, 0);
out = text(S.html(rankStats));
assert.ok(out.includes('Which days are easiest?'));
assert.ok(out.includes('Easiest: Tuesday (100% still on sale after a day)'));
assert.ok(out.includes('Hardest: Monday'));
// Everything identical: a tie is said as a tie, not as one winner.
assert.ok(text(S.html(S.analyse(history(false), NOW))).includes('are both the easiest and the cheapest'));
// Too little data: no ranking is made up.
assert.ok(text(S.html(S.analyse({ since: null, events: [] }, NOW))).includes('Not enough data yet to rank the days.'));

console.log('All quick-answer tests passed.');
