// secutixTimeslotChecker.js
//
// Watches one day's time-slot list on a Secutix ticket shop (e.g. the Bourse de Commerce,
// billetterie.pinaultcollection.com/selection/timeslotpass?productId=...&date=DD.MM.YYYY).
// The slot list is in the server-rendered HTML, so no browser is needed. Each slot is a
// <li> holding a class of available, limited or sold_out, its time, and the lowest price
// ("From 0.00 EUR" means a free ticket type exists for that slot).
//
// recipe.minTime ('17:00') ignores earlier slots, and recipe.freeOnly counts a slot as
// available only when its lowest price is 0 (a slot that is open but not free reads
// 'pending', so it never alerts as a free one).
//
// A page with no slots at all is an error, never "everything sold out", so a changed
// layout can not silently stop the watch or invent a flip.

const fetch = require('node-fetch');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36 ticket-watcher/1.0 (personal availability checker)';

const DAYS = { Monday: 'Mon', Tuesday: 'Tue', Wednesday: 'Wed', Thursday: 'Thu', Friday: 'Fri', Saturday: 'Sat', Sunday: 'Sun' };

/** "Available visits for the Saturday, 2 January 2027" -> "Sat 2 Jan 2027" (null if not found). */
function dayLabel(html) {
  const m = /Available visits for the (\w+),\s*(\d{1,2})\s+(\w+)\s+(\d{4})/.exec(html);
  if (!m) return null;
  return `${DAYS[m[1]] || m[1]} ${m[2]} ${m[3].slice(0, 3)} ${m[4]}`;
}

/** Pulls { time, status, amount } for every slot in the page. */
function parseSlots(html) {
  const slots = [];
  for (const m of html.matchAll(/<li\b[^>]*>(?:(?!<\/li>)[\s\S])*?timeslot_time[\s\S]*?<\/li>/g)) {
    const block = m[0];
    const time = /timeslot_time[^>]*>\s*(\d{1,2}:\d{2})\s*</.exec(block);
    if (!time) continue;
    const status = /simple_availability\s+([a-z_]+)/.exec(block);
    const amount = /data-amount="([\d.]+)"/.exec(block);
    slots.push({ time: time[1].padStart(5, '0'), status: status ? status[1] : 'unknown', amount: amount ? Number(amount[1]) : null });
  }
  return slots;
}

function toPerformances(slots, day, { minTime, freeOnly } = {}) {
  const out = [];
  for (const s of slots) {
    if (minTime && s.time < minTime) continue;
    const open = s.status === 'available' || s.status === 'limited';
    let state = 'sold_out';
    if (open) state = freeOnly && s.amount !== 0 ? 'pending' : 'available';
    else if (s.status !== 'sold_out') state = 'unknown'; // a status we have not seen before: never guess
    out.push({
      label: `${day || 'Day'}, ${s.time}`,
      state,
      matched: s.status,
      snippet: `${s.time}: ${s.status.replace('_', ' ')}${s.amount !== null ? `, from ${s.amount === 0 ? 'free' : `${s.amount} EUR`}` : ''}`,
    });
  }
  return out;
}

/**
 * @param {{slotsUrl: string, minTime?: string, freeOnly?: boolean}} recipe
 */
async function checkSecutixTimeslots(recipe) {
  try {
    const res = await fetch(recipe.slotsUrl, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return { state: 'error', error: `HTTP ${res.status} fetching the slot page` };
    const html = await res.text();
    const slots = parseSlots(html);
    if (slots.length === 0) return { state: 'error', error: 'no time slots found on the page' };
    const performances = toPerformances(slots, dayLabel(html), recipe);
    if (performances.length === 0) return { state: 'error', error: `no slots from ${recipe.minTime} onward on the page` };
    return performances;
  } catch (err) {
    return { state: 'error', error: err.message };
  }
}

module.exports = { checkSecutixTimeslots, parseSlots, toPerformances, dayLabel };
