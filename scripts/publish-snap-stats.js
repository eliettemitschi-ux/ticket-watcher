#!/usr/bin/env node
// scripts/publish-snap-stats.js
//
// Turns the PRIVATE hourly Snap price log (snap-history.json) into docs/snap-stats.json,
// the summary numbers behind the "When to book" section on the friends' page. Only
// summaries are published: when tickets appear, how long they last, comebacks, price
// moves, as worked out by docs/stats.js. The raw log (every price change) never leaves
// the private repo, and the per-date tables are dropped here as well.
//
// The numbers are worked out "as of" the log's own last-checked time, not the clock,
// so the file only changes when the log does (about hourly) and the workflow does not
// commit a new copy every five minutes for nothing.
//
// Usage: node scripts/publish-snap-stats.js [history-file] [output-file]

const fs = require('fs');
const path = require('path');
const { analyse } = require('../docs/stats.js');

const ROOT = path.resolve(__dirname, '..');
// Per-date tables used by the owner's detail view only; not needed for the shared section.
const PRIVATE_FIELDS = ['appearances', 'firstPrices', 'status'];

function buildPublicStats(history) {
  const asOf = history && history.checkedAt ? Date.parse(history.checkedAt) : Date.parse(`${history.since || '1970-01-01T00:00'}Z`.replace(/Z+$/, 'Z'));
  const stats = analyse(history, asOf);
  for (const route of Object.values(stats.routes)) for (const key of PRIVATE_FIELDS) delete route[key];
  return stats;
}

function main() {
  const input = path.resolve(process.argv[2] || path.join(ROOT, 'private-data', 'snap-history.json'));
  const output = path.resolve(process.argv[3] || path.join(ROOT, 'docs', 'snap-stats.json'));
  if (!fs.existsSync(input)) {
    console.log(`No history file at ${input}; nothing to publish.`);
    return;
  }
  const history = JSON.parse(fs.readFileSync(input, 'utf8').replace(/^﻿/, ''));
  if (!history || !Array.isArray(history.events) || history.events.length === 0) {
    console.log('History is empty; nothing to publish.');
    return;
  }
  const next = JSON.stringify(buildPublicStats(history));
  if (fs.existsSync(output) && fs.readFileSync(output, 'utf8') === next) {
    console.log('Snap stats unchanged.');
    return;
  }
  fs.writeFileSync(output, next);
  console.log(`Wrote ${output} (${next.length} bytes).`);
}

if (require.main === module) main();

module.exports = { buildPublicStats };
