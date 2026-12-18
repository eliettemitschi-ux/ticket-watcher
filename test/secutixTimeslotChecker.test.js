// parseSlots / toPerformances for a Secutix time-slot list.
const assert = require('assert');
const { parseSlots, toPerformances, dayLabel } = require('../checkers/secutixTimeslotChecker');

const slot = (time, cls, amount) =>
  `<li class="timeslot" data-id="1"><span class="simple_availability ${cls} availability_ribbon"><span class="availability_bullet"></span></span><div class="timeslot_time "> ${time} </div><div class="timeslot_from_price "><span class="from">From <span class="amount amount_EUR " data-amount="${amount}"><span class="int_part">${amount}</span></span></span></div></li>`;

const html =
  '<h2>Available visits for the Saturday, 2 January 2027</h2><ul>' +
  slot('16:30', 'available', 0) +
  slot('17:00', 'sold_out', 0) +
  slot('17:30', 'available', 0) +
  slot('18:00', 'limited', 15) +
  slot('18:30', 'mystery', 0) +
  '</ul>';

const slots = parseSlots(html);
assert.deepStrictEqual(slots.map((s) => [s.time, s.status, s.amount]), [
  ['16:30', 'available', 0], ['17:00', 'sold_out', 0], ['17:30', 'available', 0], ['18:00', 'limited', 15], ['18:30', 'mystery', 0],
]);
assert.strictEqual(dayLabel(html), 'Sat 2 Jan 2027');

// From 17:00, free only: earlier slots are ignored; an open slot that is not free is pending;
// a status we have never seen is unknown (never a guess).
const perfs = toPerformances(slots, dayLabel(html), { minTime: '17:00', freeOnly: true });
assert.deepStrictEqual(perfs.map((p) => [p.label, p.state]), [
  ['Sat 2 Jan 2027, 17:00', 'sold_out'],
  ['Sat 2 Jan 2027, 17:30', 'available'],
  ['Sat 2 Jan 2027, 18:00', 'pending'],
  ['Sat 2 Jan 2027, 18:30', 'unknown'],
]);

// Without freeOnly, any open slot counts.
assert.strictEqual(toPerformances(slots, 'X', { minTime: '17:00' })[2].state, 'available');

assert.deepStrictEqual(parseSlots('<html>no slots</html>'), []);

console.log('All time-slot parser tests passed.');
