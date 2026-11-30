// scripts/publish-snap-stats.js: only summaries are published, and the same log gives the same file.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPublicStats } = require('../scripts/publish-snap-stats.js');
const S = require('../docs/stats.js');

const iso = (ms) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const DAY = 86400000;
const events = [];
for (let d = 0; d < 10; d++) {
  const travel = Date.parse('2026-11-05T00:00:00Z') + d * DAY;
  const date = new Date(travel).toISOString().slice(0, 10);
  for (const route of ['london-paris', 'paris-london']) {
    events.push([iso(travel - 14 * DAY), route, date, null, 'i']);
    events.push([iso(travel - 10 * DAY + 3600000), route, date, 40, 'n']);
    events.push([iso(travel - 4 * DAY), route, date, null, 'g']);
  }
}
events.sort((a, b) => (a[0] < b[0] ? -1 : 1));
const history = { since: '2026-10-22T00:00Z', checkedAt: '2026-11-20T10:07:00.000Z', events };

const stats = buildPublicStats(history);

// Summaries only: no raw log, no per-date tables.
assert.strictEqual(stats.events, events.length); // a count, not the events themselves
for (const route of Object.values(stats.routes)) {
  for (const key of ['appearances', 'firstPrices', 'status']) assert.ok(!(key in route), key);
}

// Same log, same output (so the workflow only commits when the log changes).
assert.strictEqual(JSON.stringify(buildPublicStats(history)), JSON.stringify(stats));

// It still draws the shared section, after a round trip through JSON as the friends' page does.
const html = S.publicHtml(JSON.parse(JSON.stringify(stats)));
for (const q of ['1. When to book', '2. Wait or buy?', '3. Will tickets appear?', '4. Second chances', 'When tickets appear and run out']) assert.ok(html.includes(q), q);
assert.ok(!html.includes('When will tickets appear for my date?')); // the owner-only date box is left out

// The CLI writes the file once, then reports it unchanged.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-stats-'));
const inFile = path.join(dir, 'snap-history.json');
const outFile = path.join(dir, 'snap-stats.json');
fs.writeFileSync(inFile, JSON.stringify(history));
const { execFileSync } = require('child_process');
const run = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'publish-snap-stats.js'), inFile, outFile]).toString();
assert.ok(run().includes('Wrote'));
const first = fs.readFileSync(outFile, 'utf8');
assert.ok(run().includes('unchanged'));
assert.strictEqual(fs.readFileSync(outFile, 'utf8'), first);
assert.ok(!first.includes('"london-paris","2026')); // no raw log rows in the published file

console.log('All published-stats tests passed.');
