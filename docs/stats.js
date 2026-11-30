// docs/stats.js -- works out, from the hourly Snap price log (snap-history.json in
// the private repo), when tickets appear, how prices move and how long tickets
// last. Used by the owner-only Stats tab; nothing private is in this file.
//
// The log holds only CHANGES, as flat events [time, route, date, price, kind]
// (see trains/history.js for what each kind means). A "date" is a travel day, and
// each one goes through a life: first seen (usually not on sale yet), tickets
// appear at some price, the price may change, tickets may go.
//
// Every figure comes with how many dates it is based on, and anything under
// THIN dates is flagged: a few weeks of data is a small sample.

(function (root) {
  'use strict';

  const TZ = 'Europe/London';
  const THIN = 8;
  const ROUTE_NAMES = { 'london-paris': 'London → Paris', 'paris-london': 'Paris → London' };
  const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  // A date whose tickets go with at most this many days to travel is "closed late":
  // we cannot tell sold out from the sale simply ending.
  const LATE_DAYS = 1;

  // --- Small helpers -----------------------------------------------------------

  const ms = (t) => Date.parse(String(t).replace(/Z$/, ':00Z'));
  const londonFmt = (opts) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...opts });
  const londonDate = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ms(t)));
  const londonHour = (t) => Number(londonFmt({ hour: 'numeric', hourCycle: 'h23' }).format(new Date(ms(t))));
  const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
  const weekdayIndex = (date) => (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0

  const sortNum = (xs) => [...xs].sort((a, b) => a - b);
  function median(xs) {
    if (!xs.length) return null;
    const s = sortNum(xs);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function mode(xs) {
    const counts = new Map();
    for (const x of xs) counts.set(x, (counts.get(x) || 0) + 1);
    let best = null;
    for (const [x, n] of counts) if (best === null || n > best.n || (n === best.n && x < best.x)) best = { x, n };
    return best ? best.x : null;
  }
  const round1 = (x) => (x === null ? null : Math.round(x * 10) / 10);
  const histogram = (xs) => {
    const counts = new Map();
    for (const x of xs) counts.set(x, (counts.get(x) || 0) + 1);
    return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([value, count]) => ({ value, count }));
  };
  const summary = (xs) => ({ n: xs.length, median: round1(median(xs)), min: xs.length ? Math.min(...xs) : null, max: xs.length ? Math.max(...xs) : null });

  // --- The life of each travel day ------------------------------------------------

  // Walks one day's events (oldest first) and notes what happened to it.
  function lifeOf(date, events) {
    // timeline: every state change in order, price null meaning "not on sale" (gone).
    const life = { date, firstSeen: null, appearedAt: null, appearedPrice: null, alreadyOnSale: false, prices: [], changes: [], goneAt: null, returns: 0, onSale: false, price: null, timeline: [] };
    let sawNull = false;
    for (const [t, , , price, kind] of events) {
      if (kind === 'i') {
        life.firstSeen = t;
        if (price === null) sawNull = true;
        else { life.alreadyOnSale = true; life.onSale = true; life.price = price; life.prices.push({ t, price }); }
        life.timeline.push({ t, price });
      } else if (kind === 'n') {
        if (life.appearedAt === null && sawNull) { life.appearedAt = t; life.appearedPrice = price; } else if (life.goneAt) life.returns += 1;
        life.onSale = true; life.price = price; life.prices.push({ t, price });
        life.timeline.push({ t, price });
      } else if (kind === 'c') {
        const was = life.price;
        life.changes.push({ t, from: was, to: price });
        life.price = price; life.prices.push({ t, price });
        life.timeline.push({ t, price });
      } else if (kind === 'g') {
        if (life.goneAt === null) life.goneAt = t;
        life.onSale = false; life.price = null;
        life.timeline.push({ t, price: null });
      }
    }
    return life;
  }

  // --- Wait or buy? ----------------------------------------------------------------

  // Days before travel at which we compare "what you would have faced if you waited".
  const WAIT_POINTS = [7, 5, 3, 2, 1];
  // Tickets that appeared this many days (or fewer) before travel were not watched from "not on sale".
  const EARLY_LEAD = 11;

  const stateAt = (life, atMs) => {
    let last = null;
    for (const e of life.timeline) if (ms(e.t) <= atMs) last = e; else break;
    return last;
  };

  // The "windows" in which a gone ticket came back: when it returned, how long after it went,
  // the price it came back at against the price just before it went, and how long it stayed
  // (openH null while it is still on sale).
  function windowsOf(life) {
    const out = [];
    let everOn = false;
    let lastPrice = null;
    let priceBeforeGone = null;
    let goneT = null;
    let cur = null;
    for (const e of life.timeline) {
      if (e.price !== null) {
        if (everOn && goneT !== null && !cur) {
          cur = { gapH: (ms(e.t) - ms(goneT)) / 3600000, priceBefore: priceBeforeGone, priceBack: e.price, backT: e.t, openH: null };
          out.push(cur);
          goneT = null;
        }
        everOn = true;
        lastPrice = e.price;
      } else if (everOn && lastPrice !== null) {
        if (cur) { cur.openH = (ms(e.t) - ms(cur.backT)) / 3600000; cur = null; }
        priceBeforeGone = lastPrice;
        goneT = e.t;
        lastPrice = null;
      }
    }
    return out.map(({ backT, ...rest }) => rest);
  }

  // For each wait point: of the days that already had tickets at the time of the first price,
  // what had happened to the ticket and its price k days before travel?
  function waitStats(lives, nowMs) {
    return WAIT_POINTS.map((k) => {
      const diffs = [];
      let n = 0, gone = 0, higher = 0, lower = 0, same = 0;
      for (const l of lives) {
        if (!l.prices.length) continue;
        const cut = Date.parse(`${l.date}T00:00:00Z`) - k * 86400000;
        if (cut > nowMs) continue; // that moment has not happened yet
        const firstT = ms(l.prices[0].t);
        if (firstT > cut) continue; // tickets were not even on sale by then
        const st = stateAt(l, cut);
        n += 1;
        if (!st || st.price === null) { gone += 1; continue; }
        const d = st.price - l.prices[0].price;
        diffs.push(d);
        if (d > 0) higher += 1; else if (d < 0) lower += 1; else same += 1;
      }
      return { k, n, gone, higher, lower, same, diffs };
    });
  }

  // Hours the tickets stayed on sale, from when they appeared to when they first went.
  const hoursOnSale = (life) => (life.appearedAt && life.goneAt ? (ms(life.goneAt) - ms(life.appearedAt)) / 3600000 : null);

  function analyseRoute(routeEvents, nowMs) {
    const byDate = new Map();
    for (const e of routeEvents) {
      if (!e[2]) continue; // gap markers have no date
      if (!byDate.has(e[2])) byDate.set(e[2], []);
      byDate.get(e[2]).push(e);
    }
    const lives = [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, evs]) => lifeOf(date, evs));

    // When tickets appear (only days whose "not on sale yet" start we actually saw).
    const appeared = lives.filter((l) => l.appearedAt);
    const lead = appeared.map((l) => daysBetween(londonDate(l.appearedAt), l.date));
    const hours = appeared.map((l) => londonHour(l.appearedAt));
    const byWeekday = WEEKDAYS.map((name, i) => {
      const day = lives.filter((l) => weekdayIndex(l.date) === i);
      const dayAppeared = day.filter((l) => l.appearedAt);
      const firsts = day.filter((l) => l.prices.length).map((l) => l.prices[0].price);
      return { name, dates: day.length, n: dayAppeared.length, medianLead: round1(median(dayAppeared.map((l) => daysBetween(londonDate(l.appearedAt), l.date)))), medianFirstPrice: median(firsts) };
    });

    // How prices move once tickets are on sale.
    const priced = lives.filter((l) => l.prices.length);
    const firsts = priced.map((l) => l.prices[0].price);
    const withChange = priced.filter((l) => l.changes.length);
    const anyDrop = priced.filter((l) => l.changes.some((c) => c.to < c.from));
    const anyRise = priced.filter((l) => l.changes.some((c) => c.to > c.from));
    const net = (l) => l.prices[l.prices.length - 1].price - l.prices[0].price;
    const netLower = priced.filter((l) => net(l) < 0);
    const netHigher = priced.filter((l) => net(l) > 0);
    const netChanges = withChange.map(net);
    const hoursToFirstChange = withChange.map((l) => (ms(l.changes[0].t) - ms(l.prices[0].t)) / 3600000);
    const biggestDrop = anyDrop.map((l) => ({ date: l.date, from: l.prices[0].price, to: Math.min(...l.prices.map((p) => p.price)) })).sort((a, b) => (b.from - b.to) - (a.from - a.to))[0] || null;

    // How long tickets last.
    const gone = lives.filter((l) => l.goneAt);
    const goneLate = gone.filter((l) => daysBetween(londonDate(l.goneAt), l.date) <= LATE_DAYS);
    const goneEarly = gone.filter((l) => daysBetween(londonDate(l.goneAt), l.date) > LATE_DAYS);
    const lasted = lives.map(hoursOnSale).filter((h) => h !== null);
    // Per travel day, for the same-date comparison and for saying where a chosen date stands.
    const appearances = {};
    for (const l of appeared) appearances[l.date] = ms(l.appearedAt);
    const firstPrices = {};
    for (const l of priced) firstPrices[l.date] = l.prices[0].price;
    const status = {};
    for (const l of lives) status[l.date] = l.onSale ? { state: 'on', price: l.price } : l.goneAt ? { state: 'gone' } : { state: 'not-yet' };

    // Will tickets appear? Only days first seen well before the usual release count,
    // and only once their travel day has passed (so there is a final answer).
    const todayIso = londonDate(`${new Date(nowMs).toISOString().slice(0, 16)}Z`);
    const watched = lives.filter((l) => l.firstSeen && l.alreadyOnSale === false && daysBetween(londonDate(l.firstSeen), l.date) >= EARLY_LEAD && l.date <= todayIso);
    const reliability = { n: watched.length, appeared: watched.filter((l) => l.appearedAt).length, missed: watched.filter((l) => !l.appearedAt).map((l) => l.date) };
    const overdue = lives.filter((l) => !l.onSale && !l.goneAt && !l.prices.length && l.date > todayIso && lead.length && daysBetween(todayIso, l.date) < Math.max(...lead)).length;

    // Per travel weekday: raw figures, so both directions can be combined later.
    // appear / out are days before travel; hrs is how long after appearing the ticket first went.
    const weekdayRaw = WEEKDAYS.map(() => ({ appear: [], out: [], hrs: [], firstPrices: [], finished: 0, soldOut: 0 }));
    for (const l of appeared) {
      const w = weekdayRaw[weekdayIndex(l.date)];
      w.appear.push(daysBetween(londonDate(l.appearedAt), l.date));
      if (l.prices.length) w.firstPrices.push(l.prices[0].price);
      const wentAfter = l.goneAt && ms(l.goneAt) >= ms(l.appearedAt);
      w.hrs.push({ h: wentAfter ? (ms(l.goneAt) - ms(l.appearedAt)) / 3600000 : null, age: (nowMs - ms(l.appearedAt)) / 3600000 });
      if (l.date <= todayIso) {
        w.finished += 1;
        if (wentAfter) {
          const out = daysBetween(londonDate(l.goneAt), l.date);
          if (out > LATE_DAYS) { w.soldOut += 1; w.out.push(out); }
        }
      }
    }

    // Second chances: tickets that came back after going. Each return opens a "window".
    const everWent = lives.filter((l) => l.goneAt && l.prices.length);
    const windows = [];
    const perDate = [];
    for (const l of lives) {
      const ws = windowsOf(l);
      if (l.goneAt && l.prices.length) perDate.push({ wd: weekdayIndex(l.date), n: ws.length });
      for (const w of ws) windows.push({ ...w, date: l.date, dFirst: l.prices.length ? w.priceBack - l.prices[0].price : null });
    }
    const second = { everWent: everWent.length, returned: perDate.filter((p) => p.n > 0).length, perDate, windows };

    return {
      reliability,
      overdue,
      weekdayRaw,
      second,
      wait: waitStats(lives, nowMs),
      tracked: lives.length,
      notOnSaleYet: lives.filter((l) => !l.onSale && !l.goneAt && !l.prices.length).length,
      alreadyOnSale: lives.filter((l) => l.alreadyOnSale).length,
      appearances,
      firstPrices,
      status,
      appear: { leadValues: sortNum(lead), lead: { ...summary(lead), mode: mode(lead), histogram: histogram(lead) }, hour: { n: hours.length, mode: mode(hours), median: median(hours), histogram: histogram(hours) } },
      byWeekday,
      price: {
        n: priced.length,
        firstPrice: summary(firsts),
        withChange: withChange.length, anyDrop: anyDrop.length, anyRise: anyRise.length, netLower: netLower.length, netHigher: netHigher.length,
        medianNetChange: round1(median(netChanges)),
        hoursToFirstChange: { n: hoursToFirstChange.length, median: round1(median(hoursToFirstChange)) },
        biggestDrop,
      },
      lasts: { onSaleNow: lives.filter((l) => l.onSale).length, goneEarly: goneEarly.length, goneLate: goneLate.length, returns: lives.reduce((n, l) => n + l.returns, 0), hours: { n: lasted.length, median: round1(median(lasted)) } },
    };
  }

  // Hours Snap did not answer, from the 'b' (blocked) and 'o' (ok again) markers.
  function gapHours(events, nowMs) {
    let hours = 0;
    const open = {};
    for (const [t, route, , , kind] of events) {
      if (kind === 'b') open[route] = ms(t);
      if (kind === 'o' && open[route] !== undefined) { hours += (ms(t) - open[route]) / 3600000; delete open[route]; }
    }
    for (const since of Object.values(open)) hours += (nowMs - since) / 3600000;
    return round1(hours);
  }

  /**
   * @param {object} history  the parsed snap-history.json
   * @param {number} nowMs
   */
  function analyse(history, nowMs) {
    const events = (history && history.events) || [];
    const routes = {};
    for (const id of Object.keys(ROUTE_NAMES)) routes[id] = analyseRoute(events.filter((e) => e[1] === id), nowMs);
    const sinceMs = history && history.since ? ms(history.since) : nowMs;
    const checkedMs = history && history.checkedAt ? Date.parse(history.checkedAt) : null;
    return {
      since: history && history.since ? history.since : null,
      daysCollected: round1((nowMs - sinceMs) / 86400000),
      checkedAt: history && history.checkedAt ? history.checkedAt : null,
      hoursSinceCheck: checkedMs === null ? null : round1((nowMs - checkedMs) / 3600000),
      events: events.length,
      capped: Boolean(history && history.capped),
      blocked: (history && history.blocked) || {},
      gapHours: gapHours(events, nowMs),
      routes,
    };
  }

  // --- Direction comparison and the estimate for a chosen date ----------------------------

  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  const addDaysIso = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const A_ID = 'london-paris';
  const B_ID = 'paris-london';
  const MIN_FOR_ESTIMATE = 3; // fewer than this many appearances and we say there is not enough data
  const WATCHED_DAYS = 21; // how far ahead the hourly job looks (HORIZON_DAYS in trains/history.js)

  /**
   * How sure to be about a lead-time estimate. Needs both enough dates and a tight
   * spread: High is 20+ dates with 80%+ within a day of the typical lead, Medium is
   * 8+ dates with 60%+, anything else is Low.
   */
  function confidenceFor(leads) {
    const n = leads.length;
    const med = median(leads);
    const within1 = n ? leads.filter((x) => Math.abs(x - med) <= 1).length / n : 0;
    const level = n >= 20 && within1 >= 0.8 ? 'High' : n >= 8 && within1 >= 0.6 ? 'Medium' : 'Low';
    return { level, n, within1 };
  }

  /**
   * When tickets for one travel date usually appear, on one route.
   * @param {object} route   one route from analyse().routes
   * @param {string} date    the travel day, YYYY-MM-DD
   * @param {string} todayIso today in London, YYYY-MM-DD
   */
  function estimate(route, date, todayIso) {
    if (!ISO_DATE.test(date || '')) return { kind: 'pick' };
    if (date < todayIso) return { kind: 'past' };
    const status = route.status[date];
    const out = { daysAway: daysBetween(todayIso, date), status: status ? status.state : 'unwatched', price: status && status.price !== undefined ? status.price : null };
    const leads = route.appear.leadValues;
    const n = leads.length;
    if (n < MIN_FOR_ESTIMATE) return { ...out, kind: 'thin', n };
    const sorted = sortNum(leads);
    const typical = Math.round(median(leads));
    // 90% of dates had appeared by this many days before travel.
    const byLead = [...sorted].reverse()[Math.ceil(0.9 * n) - 1];
    const lo = n >= 10 ? sorted[Math.floor(0.1 * (n - 1))] : sorted[0];
    const hi = n >= 10 ? sorted[Math.ceil(0.9 * (n - 1))] : sorted[n - 1];
    const hour = route.appear.hour;
    const hourCount = hour.histogram.find((h) => h.value === hour.mode);
    return {
      ...out,
      kind: 'estimate',
      n,
      typical,
      usualDate: addDaysIso(date, -typical),
      byLead,
      byDate: addDaysIso(date, -byLead),
      earliest: addDaysIso(date, -hi),
      latest: addDaysIso(date, -lo),
      range: [lo, hi],
      hourMode: hour.mode,
      hourCount: hourCount ? hourCount.count : 0,
      hourN: hour.n,
      confidence: confidenceFor(leads),
    };
  }

  // The same dates in both directions: who appears first, and who is cheaper.
  function pairedDates(a, b, pick) {
    return Object.keys(pick(a)).filter((d) => d in pick(b)).sort();
  }

  function compare(stats) {
    const a = stats.routes[A_ID];
    const b = stats.routes[B_ID];
    // When tickets appear: overall, and on the dates both directions have.
    const timingDates = pairedDates(a, b, (r) => r.appearances);
    const gaps = timingDates.map((d) => (b.appearances[d] - a.appearances[d]) / 3600000); // hours: positive means London → Paris was first
    const sameTime = gaps.filter((g) => Math.abs(g) <= 1).length;
    const aEarlier = gaps.filter((g) => g > 1).length; // B - A is positive: London → Paris appeared first
    const bEarlier = gaps.filter((g) => g < -1).length; // B - A is negative: Paris → London appeared first
    const leadA = a.appear.lead;
    const leadB = b.appear.lead;
    const enough = leadA.n >= THIN && leadB.n >= THIN;
    const leadDiff = enough ? round1(leadB.median - leadA.median) : null;
    // Price level: the first price on the same travel dates.
    const priceDates = pairedDates(a, b, (r) => r.firstPrices);
    const diffs = priceDates.map((d) => b.firstPrices[d] - a.firstPrices[d]); // negative: Paris → London cheaper
    const bCheaper = diffs.filter((x) => x < 0).length;
    const aCheaper = diffs.filter((x) => x > 0).length;
    const priceEnough = priceDates.length >= THIN;
    // Price changes after tickets appear.
    const chA = a.price;
    const chB = b.price;
    const chEnough = chA.n >= THIN && chB.n >= THIN;
    const shareA = chA.n ? chA.withChange / chA.n : null;
    const shareB = chB.n ? chB.withChange / chB.n : null;
    return {
      timing: {
        a: { n: leadA.n, median: leadA.median, mode: leadA.mode, hourMode: a.appear.hour.mode, hourN: a.appear.hour.n },
        b: { n: leadB.n, median: leadB.median, mode: leadB.mode, hourMode: b.appear.hour.mode, hourN: b.appear.hour.n },
        enough,
        leadDiff, // days: positive means Paris → London appears earlier (a bigger lead)
        paired: { n: timingDates.length, aEarlier, bEarlier, sameTime, medianGapHours: round1(median(gaps)) },
      },
      price: {
        a: { n: chA.n, median: chA.firstPrice.median },
        b: { n: chB.n, median: chB.firstPrice.median },
        paired: { n: priceDates.length, aCheaper, bCheaper, equal: diffs.length - aCheaper - bCheaper, medianDiff: round1(median(diffs)) },
        enough: priceEnough,
      },
      changes: {
        a: { n: chA.n, withChange: chA.withChange, anyDrop: chA.anyDrop, anyRise: chA.anyRise },
        b: { n: chB.n, withChange: chB.withChange, anyDrop: chB.anyDrop, anyRise: chB.anyRise },
        enough: chEnough,
        shareDiff: chEnough ? round1(100 * (shareB - shareA)) : null, // percentage points
      },
    };
  }

  // --- Showing it -------------------------------------------------------------------

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pounds = (x) => (x === null || x === undefined ? 'n/a' : `£${Number.isInteger(x) ? x : x.toFixed(1)}`);
  // +£2.5, −£15 or £0: the sign comes first.
  const signed = (x) => (x === null || x === undefined ? 'n/a' : x < 0 ? `−${pounds(-x)}` : x > 0 ? `+${pounds(x)}` : pounds(0));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');
  const hourLabel = (h) => `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`;
  const thin = (n) => (n < THIN ? ' <span class="stat-thin">few dates, treat as a hint</span>' : '');
  const dayLabel = (date) => londonFmt({ weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T12:00:00Z`));

  function bars(items, label) {
    const max = Math.max(1, ...items.map((i) => i.count));
    return `<div class="stat-bars">${items.map((i) => `<div class="stat-bar-row"><span class="stat-bar-label">${esc(label(i.value))}</span><span class="stat-bar-track"><span class="stat-bar-fill" style="width:${Math.round((100 * i.count) / max)}%"></span></span><span class="stat-bar-n">${i.count}</span></div>`).join('')}</div>`;
  }

  function routeHtml(id, r) {
    const lead = r.appear.lead;
    const parts = [`<h2 class="section-title">${esc(ROUTE_NAMES[id])}</h2>`];
    parts.push(`<div class="event-card"><div class="event-main">
      <p class="event-name">${plural(r.tracked, 'travel day', 'travel days')} watched</p>
      <p class="event-venue">${r.lasts.onSaleNow} on sale now · ${r.notOnSaleYet} not on sale yet · ${r.alreadyOnSale} already on sale when first seen (so their start is unknown)</p></div></div>`);

    parts.push('<h3 class="stat-head">When tickets appear</h3><div class="event-card"><div class="event-main">');
    if (!lead.n) parts.push('<p class="hint">No day has gone from "not on sale" to "on sale" since collecting began, so there is nothing to report yet.</p>');
    else {
      parts.push(`<p class="stat-line"><strong>${lead.mode} days before travel</strong> is the most common (median ${lead.median}, from ${lead.min} to ${lead.max}). Based on ${plural(lead.n, 'day', 'days')}.${thin(lead.n)}</p>`);
      parts.push(bars(lead.histogram, (v) => `${v} days before`));
      const hr = r.appear.hour;
      parts.push(`<p class="stat-line">Most often they appear between <strong>${hourLabel(hr.mode)}</strong> London time (${hr.histogram.find((h) => h.value === hr.mode).count} of ${hr.n}).${thin(hr.n)}</p>`);
      parts.push(bars(hr.histogram, (v) => hourLabel(v)));
    }
    parts.push('</div></div>');

    const p = r.price;
    parts.push('<h3 class="stat-head">Do prices change?</h3><div class="event-card"><div class="event-main">');
    if (!p.n) parts.push('<p class="hint">No prices seen yet.</p>');
    else {
      parts.push(`<p class="stat-line">First price seen: median <strong>${pounds(p.firstPrice.median)}</strong>, from ${pounds(p.firstPrice.min)} to ${pounds(p.firstPrice.max)} (${plural(p.n, 'day', 'days')}).${thin(p.n)}</p>`);
      parts.push(`<p class="stat-line"><strong>${p.withChange} of ${p.n}</strong> days (${pct(p.withChange, p.n)}) changed price after tickets appeared. A drop at some point on ${p.anyDrop} (${pct(p.anyDrop, p.n)}), a rise on ${p.anyRise} (${pct(p.anyRise, p.n)}).</p>`);
      parts.push(`<p class="stat-line">By the last look, ${p.netLower} were cheaper than their first price, ${p.netHigher} dearer, and ${p.n - p.netLower - p.netHigher} the same.${p.withChange ? ` Among the ones that changed, the typical net change was ${signed(p.medianNetChange)}, first coming a median of ${p.hoursToFirstChange.median} hours after tickets appeared.` : ''}</p>`);
      if (p.biggestDrop) parts.push(`<p class="stat-line">Biggest drop: ${esc(dayLabel(p.biggestDrop.date))}, ${pounds(p.biggestDrop.from)} to ${pounds(p.biggestDrop.to)}.</p>`);
    }
    parts.push('</div></div>');

    const l = r.lasts;
    parts.push('<h3 class="stat-head">How long tickets last</h3><div class="event-card"><div class="event-main">');
    parts.push(`<p class="stat-line">${plural(l.goneEarly, 'day', 'days')} ${l.goneEarly === 1 ? 'has' : 'have'} gone with more than 1 day to travel (sold out), and ${l.goneLate} within a day of travel (sold out or the sale simply closed). ${l.returns ? `Tickets came back on ${plural(l.returns, 'occasion', 'occasions')}. ` : ''}${l.hours.n ? `Tickets that went lasted a median of <strong>${l.hours.median} hours</strong> (${plural(l.hours.n, 'day', 'days')}).${thin(l.hours.n)}` : 'No ticket has gone since it appeared, so there is no length of time yet.'}</p>`);
    parts.push('</div></div>');

    const rows = r.byWeekday.filter((w) => w.dates).map((w) => `<div class="owner-row"><div class="owner-row-main"><span class="owner-row-title">${w.name}</span><div class="owner-row-sub">${plural(w.dates, 'date', 'dates')} · ${w.n ? `appear a median ${w.medianLead} days ahead` : 'no appearance seen'} · first price ${w.medianFirstPrice === null ? 'n/a' : `median ${pounds(w.medianFirstPrice)}`}</div></div></div>`);
    if (rows.length) parts.push(`<h3 class="stat-head">By travel day</h3><div class="owner-list">${rows.join('')}</div>`);
    return parts.join('');
  }

  // The comparison, in plain words: only says "X is ..." when both directions have enough days.
  function compareHtml(stats) {
    const c = compare(stats);
    const t = c.timing;
    const p = c.price;
    const ch = c.changes;
    const A = ROUTE_NAMES[A_ID];
    const B = ROUTE_NAMES[B_ID];
    const cell = (v) => `<span class="cmp-cell">${v}</span>`;
    const row = (label, x, y) => `<div class="cmp-row"><span class="cmp-label">${label}</span>${cell(x)}${cell(y)}</div>`;
    const lead = (d) => (d.n ? `${d.median} days ahead <small>(${plural(d.n, 'date', 'dates')})</small>` : 'none seen yet');
    const hr = (d) => (d.n ? `${hourLabel(d.hourMode)}` : 'n/a');
    const price = (d) => (d.n ? `${pounds(d.median)} <small>(${plural(d.n, 'date', 'dates')})</small>` : 'none seen yet');
    const changed = (d) => (d.n ? `${d.withChange} of ${d.n} <small>(${pct(d.withChange, d.n)})</small>` : 'n/a');
    const dropped = (d) => (d.n ? `${d.anyDrop} of ${d.n} <small>(${pct(d.anyDrop, d.n)})</small>` : 'n/a');

    const verdict = (text) => `<p class="stat-line stat-verdict">${text}</p>`;
    const early = (what) => `Too early to tell ${what}. It needs ${THIN}+ dates in each direction.`;

    const timingVerdict = !t.enough
      ? early('which direction appears earlier')
      : t.leadDiff === 0 || Math.abs(t.leadDiff) < 1 ? 'No clear difference in how early tickets appear.'
        : `${t.leadDiff > 0 ? B : A} tends to appear about ${Math.abs(t.leadDiff)} ${Math.abs(t.leadDiff) === 1 ? 'day' : 'days'} earlier.`;
    const pairedTiming = t.paired.n
      ? `On the ${plural(t.paired.n, 'date', 'dates')} that appeared in both directions, ${A} came first on ${t.paired.aEarlier}, ${B} on ${t.paired.bEarlier}, and they appeared within an hour of each other on ${t.paired.sameTime}${t.paired.n >= 1 ? ` (median gap ${Math.abs(t.paired.medianGapHours)} hours${t.paired.medianGapHours > 0 ? `, ${A} first` : t.paired.medianGapHours < 0 ? `, ${B} first` : ''})` : ''}.${thin(t.paired.n)}`
      : 'No date has appeared in both directions yet.';

    let priceVerdict;
    if (!p.enough) priceVerdict = `Too early to tell which direction is cheaper. It needs ${THIN}+ travel dates priced in both (so far ${p.paired.n}).`;
    else {
      const most = Math.max(p.paired.aCheaper, p.paired.bCheaper);
      priceVerdict = most / p.paired.n >= 0.7
        ? `${p.paired.bCheaper > p.paired.aCheaper ? B : A} is usually cheaper: ${most} of ${p.paired.n} dates, by a median of ${pounds(Math.abs(p.paired.medianDiff))}.`
        : 'No clear difference in price between the two directions.';
    }
    const pairedPrice = p.paired.n
      ? `On the ${plural(p.paired.n, 'date', 'dates')} priced in both directions, ${B} was cheaper on ${p.paired.bCheaper}, ${A} on ${p.paired.aCheaper}, and they were equal on ${p.paired.equal}.${thin(p.paired.n)}`
      : 'No date has been priced in both directions yet.';

    const changeVerdict = !ch.enough
      ? early('which direction changes price more often')
      : Math.abs(ch.shareDiff) < 15 ? 'No clear difference in how often prices change.'
        : `Prices change more often in ${ch.shareDiff > 0 ? B : A} (${Math.abs(ch.shareDiff)} percentage points more).`;

    return `<h2 class="section-title">Direction comparison</h2>
      <div class="event-card"><div class="event-main">
        <div class="cmp-grid">
          <div class="cmp-row cmp-head"><span class="cmp-label"></span>${cell(A)}${cell(B)}</div>
          ${row('Tickets appear', lead(t.a), lead(t.b))}
          ${row('Most common hour', hr(t.a), hr(t.b))}
          ${row('First price (median)', price(p.a), price(p.b))}
          ${row('Changed price after appearing', changed(ch.a), changed(ch.b))}
          ${row('Dropped at some point', dropped(ch.a), dropped(ch.b))}
        </div>
        <h3 class="stat-head">When tickets appear</h3>${verdict(timingVerdict)}<p class="stat-line">${pairedTiming}</p>
        <h3 class="stat-head">Price level</h3>${verdict(priceVerdict)}<p class="stat-line">${pairedPrice}</p>
        <h3 class="stat-head">Price changes</h3>${verdict(changeVerdict)}
      </div></div>`;
  }

  // The estimate for one travel date, one card per direction. Run again whenever the date changes.
  function estimateCard(id, e, date, todayIso) {
    const name = ROUTE_NAMES[id];
    const parts = [];
    if (e.kind === 'thin') {
      parts.push(`<p class="stat-line">Not enough data yet: ${plural(e.n, 'date has', 'dates have')} gone from "not on sale" to "on sale" so far, and it needs ${MIN_FOR_ESTIMATE}.</p>`);
    } else {
      const state = e.status === 'on' ? `<strong>On sale now</strong>${e.price !== null ? ` (from ${pounds(e.price)})` : ''}.`
        : e.status === 'gone' ? '<strong>Tickets for this date have gone</strong> (sold out or the sale closed).'
          : e.status === 'not-yet' ? (e.usualDate > todayIso ? '<strong>Not on sale yet.</strong>' : e.byDate < todayIso ? '<strong>Not on sale yet, and later than usual</strong>: about 90% of dates had tickets by now.' : '<strong>Not on sale yet, but due about now.</strong>')
            : e.daysAway > WATCHED_DAYS ? `<strong>${e.daysAway} days away is further ahead than we watch</strong> (${WATCHED_DAYS} days), so this is only the usual pattern.`
              : '<strong>No record for this date</strong> (collection began after it came into view), so this is only the usual pattern.';
      parts.push(`<p class="stat-line">${state}</p>`);
      parts.push(`<p class="stat-line">Tickets usually appear about <strong>${e.typical} days before travel</strong>, which for ${esc(dayLabel(date))} is around <strong>${esc(dayLabel(e.usualDate))}</strong>${e.range[0] === e.range[1] ? '' : `, within ${esc(dayLabel(e.earliest))} to ${esc(dayLabel(e.latest))}`}. About 90% of dates had them by ${e.byLead} days before travel (${esc(dayLabel(e.byDate))}), most often at ${hourLabel(e.hourMode)} London time (${e.hourCount} of ${e.hourN}).</p>`);
      const c = e.confidence;
      parts.push(`<p class="stat-line"><span class="conf conf-${c.level.toLowerCase()}">Confidence: ${c.level}</span> Based on ${plural(c.n, 'date', 'dates')}; ${Math.round(100 * c.within1)}% within a day of the typical ${e.typical} days, range ${e.range[0]}${e.range[0] === e.range[1] ? '' : `–${e.range[1]}`} days.${c.level === 'Low' ? (c.n < THIN ? ' Few dates so far.' : ' The timing varies a lot.') : ''}</p>`);
    }
    return `<div class="event-card"><div class="event-main"><p class="event-name">${esc(name)}</p>${parts.join('')}</div></div>`;
  }

  function estimateHtml(stats, date, todayIso) {
    if (!ISO_DATE.test(date || '')) return '<p class="hint">Pick a travel date above.</p>';
    if (date < todayIso) return '<p class="hint">That date has already gone. Pick one in the future.</p>';
    return Object.keys(ROUTE_NAMES).map((id) => estimateCard(id, estimate(stats.routes[id], date, todayIso), date, todayIso)).join('');
  }

  function estimateShell() {
    return `<h2 class="section-title">When will tickets appear for my date?</h2>
      <p class="hint">Pick the travel date you want. This uses every date seen so far and updates as more data comes in.</p>
      <label class="city-pick" for="est-date">Travel date <input type="date" id="est-date" class="owner-input" aria-label="Travel date to estimate" /></label>
      <div id="est-body"></div>`;
  }

  // --- Quick answers: short, answer first --------------------------------------------

  const ROUTE_IDS = Object.keys(ROUTE_NAMES);
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const days1 = (x) => (Math.round(x * 10) / 10).toString();
  // A length of time in words that mean something: hours up to two days, then days and hours.
  function hoursText(h) {
    if (h === null || h === undefined) return 'n/a';
    if (h < 1) return 'under an hour';
    const total = Math.round(h);
    if (total < 48) return `${total} ${total === 1 ? 'hour' : 'hours'}`;
    const d = Math.floor(total / 24);
    const r = total - d * 24;
    return r ? `${d} days ${r} ${r === 1 ? 'hour' : 'hours'}` : `${d} days`;
  }
  const routesFor = (stats, dir) => (dir === 'both' ? ROUTE_IDS : [dir]).map((id) => stats.routes[id]);

  // One weekday's figures, pooled over the chosen direction(s).
  function weekdayFigures(stats, dir, i) {
    const raws = routesFor(stats, dir).map((r) => r.weekdayRaw[i]);
    const appear = raws.flatMap((w) => w.appear);
    const out = raws.flatMap((w) => w.out);
    const hrs = raws.flatMap((w) => w.hrs);
    const within = (H) => {
      const eligible = hrs.filter((x) => x.h !== null || x.age >= H);
      const hit = eligible.filter((x) => x.h !== null && x.h <= H);
      return eligible.length ? Math.round((100 * hit.length) / eligible.length) : null;
    };
    return {
      name: WEEKDAYS[i],
      n: appear.length,
      appear: mean(appear),
      out: mean(out),
      finished: raws.reduce((a, w) => a + w.finished, 0),
      soldOut: raws.reduce((a, w) => a + w.soldOut, 0),
      h24: within(24),
      h48: within(48),
      medianHours: median(hrs.filter((x) => x.h !== null).map((x) => x.h)),
      price: median(raws.flatMap((w) => w.firstPrices || [])), // typical first price
      still24: within(24) === null ? null : 100 - within(24), // % still on sale 24 hours after appearing
    };
  }

  // Everything about tickets that come back after going, pooled over the chosen direction(s).
  // wd (0 = Monday) limits it to one travel weekday.
  function secondFigures(stats, dir, wd = null) {
    const rs = routesFor(stats, dir).map((r) => r.second);
    const windows = rs.flatMap((s) => s.windows).filter((w) => wd === null || weekdayIndex(w.date) === wd);
    const dates = rs.flatMap((s) => s.perDate).filter((p) => wd === null || p.wd === wd);
    const closed = windows.filter((w) => w.openH !== null);
    const before = windows.filter((w) => w.priceBefore !== null).map((w) => w.priceBack - w.priceBefore);
    const first = windows.filter((w) => w.dFirst !== null).map((w) => w.dFirst);
    const counts = dates.map((p) => p.n).filter((n) => n > 0);
    return {
      everWent: dates.length,
      returned: dates.filter((p) => p.n > 0).length,
      windows: windows.length,
      perDateAvg: dates.length ? windows.length / dates.length : null, // comebacks per date that sold out
      multi: counts.filter((n) => n > 1).length,
      perDateMedian: median(counts),
      perDateMax: counts.length ? Math.max(...counts) : 0,
      gapH: median(windows.map((w) => w.gapH)),
      gapMeanH: mean(windows.map((w) => w.gapH)),
      openH: median(closed.map((w) => w.openH)),
      openMeanH: mean(closed.map((w) => w.openH)),
      brief: closed.filter((w) => w.openH <= 2).length,
      closed: closed.length,
      before: { n: before.length, higher: before.filter((x) => x > 0).length, lower: before.filter((x) => x < 0).length, same: before.filter((x) => x === 0).length },
      first: { n: first.length, higher: first.filter((x) => x > 0).length, lower: first.filter((x) => x < 0).length, same: first.filter((x) => x === 0).length, median: median(first) },
    };
  }

  function quickHtml(stats) {
    const rs = ROUTE_IDS.map((id) => ({ id, r: stats.routes[id] }));
    const card = (title, verdict, lines) => `<div class="event-card"><div class="event-main"><p class="event-name">${esc(title)}</p><p class="stat-line stat-verdict">${verdict}</p>${lines.map((l) => `<p class="stat-line">${l}</p>`).join('')}</div></div>`;

    // 1. When to book
    const leads = rs.filter(({ r }) => r.appear.lead.n);
    const lead = leads.length ? Math.round(median(leads.flatMap(({ r }) => r.appear.leadValues))) : null;
    const hourMode = leads.length ? mode(leads.map(({ r }) => r.appear.hour.mode)) : null;
    const q1 = card(
      '1. When to book',
      lead === null ? 'Not enough data yet.' : `Tickets appear about <strong>${lead} days before travel</strong>, most often ${hourLabel(hourMode)} London time.`,
      ['Set a reminder for that day. The chart below shows it for each weekday.'],
    );

    // 2. Wait or buy now (judged at 3 days before travel, so no date is counted twice)
    const w3 = rs.map(({ r }) => r.wait.find((w) => w.k === 3)).reduce((a, w) => ({ n: a.n + w.n, gone: a.gone + w.gone, higher: a.higher + w.higher, lower: a.lower + w.lower }), { n: 0, gone: 0, higher: 0, lower: 0 });
    const w3line = w3.n ? `Wait until 3 days before: gone on ${pct(w3.gone, w3.n)}, dearer on ${pct(w3.higher, w3.n)}, cheaper on ${pct(w3.lower, w3.n)} (${plural(w3.n, 'date', 'dates')}).` : '';
    const q2 = card(
      '2. Wait or buy?',
      w3.n < THIN ? 'Too early to tell.' : w3.lower / w3.n < 0.1 ? "<strong>Don't wait.</strong> Waiting almost never got a lower price." : `Waiting got a lower price on ${pct(w3.lower, w3.n)} of dates but lost the ticket on ${pct(w3.gone, w3.n)}.`,
      [w3line, 'Prices step up a few pounds at a time, so the price you first see is usually the cheapest.'].filter(Boolean),
    );

    // 3. Will tickets appear
    const rel = rs.reduce((a, { r }) => ({ n: a.n + r.reliability.n, appeared: a.appeared + r.reliability.appeared }), { n: 0, appeared: 0 });
    const earliest = leads.length ? Math.min(...leads.map(({ r }) => r.appear.lead.min)) : null;
    const overdue = rs.reduce((a, { r }) => a + r.overdue, 0);
    const missed = rs.flatMap(({ id, r }) => r.reliability.missed.map((date) => `${ROUTE_NAMES[id]}, ${dayLabel(date)}`));
    const q3 = card(
      '3. Will tickets appear?',
      rel.n < 1 ? 'Not enough data yet.' : rel.appeared === rel.n ? `<strong>Yes.</strong> Every date we watched from before release got tickets (${rel.appeared} of ${rel.n}).` : `<strong>${rel.appeared / rel.n >= 0.9 ? 'Almost always' : 'Not always'}.</strong> ${rel.appeared} of ${rel.n} dates watched from before release got tickets.`,
      [
        missed.length ? `No tickets ever appeared for: ${missed.map(esc).join('; ')}.` : '',
        earliest !== null ? `Never later than ${earliest} days before travel, so a date closer than that with nothing on sale is unlikely to appear.` : '',
        overdue ? `${plural(overdue, 'date is', 'dates are')} overdue right now.` : '',
      ].filter(Boolean),
    );

    // 4. Second chances
    const s = secondFigures(stats, 'both');
    const q4 = s.everWent < THIN
      ? card('4. Second chances', 'Too early to tell.', [])
      : s.returned === 0
        ? card('4. Second chances', `<strong>Rarely.</strong> None of the ${s.everWent} dates that sold out had tickets come back.`, [])
        : card(
        '4. Second chances',
        `<strong>Yes, often.</strong> Tickets came back on ${s.returned} of ${s.everWent} dates that sold out (${pct(s.returned, s.everWent)}), typically ${hoursText(s.gapH)} later.`,
        [
          `Each comeback lasts a median of <strong>${hoursText(s.openH)}</strong>, and ${pct(s.brief, s.closed)} last 2 hours or less (probably single seats). ${s.multi ? `${s.multi} dates had several windows, usually ${days1(s.perDateMedian)}, up to ${s.perDateMax}.` : ''}`,
          s.before.n >= THIN
            ? `Price: ${s.first.median > 0 ? `on average <strong>never cheaper than first release</strong> (median ${signed(s.first.median)})` : `back at or below first release on average (median ${signed(s.first.median)})`}.`
            : '',
        ].filter(Boolean),
      );

    return `<h2 class="section-title">Quick answers</h2>${q1}${q2}${q3}${q4}`;
  }

  // --- The weekday chart ------------------------------------------------------------------

  const AXIS_DAYS = 11; // the chart runs from 11 days before travel to the travel day
  const leftPct = (d) => Math.max(0, Math.min(100, ((AXIS_DAYS - d) / AXIS_DAYS) * 100));
  let wkDir = 'both';
  let wkSel = 0;

  // The comeback windows for one weekday: after the first sell-out, the average number of
  // times tickets returned, each after the typical gap and lasting the typical window.
  function comebackBars(stats, i, outPct) {
    const s = secondFigures(stats, wkDir, i);
    if (s.everWent < 3 || !s.perDateAvg || s.gapH === null || s.openH === null) return { html: '', times: 0 };
    const times = Math.min(4, Math.max(1, Math.round(s.perDateAvg)));
    const dayPct = 100 / AXIS_DAYS;
    let cursor = outPct;
    let html = '';
    for (let k = 0; k < times; k++) {
      const start = cursor + (s.gapH / 24) * dayPct;
      if (start >= 100) break;
      const width = Math.min(100 - start, Math.max(1.2, (s.openH / 24) * dayPct));
      html += `<span class="wk-on wk-back" style="left:${start}%;width:${width}%"></span>`;
      cursor = start + width;
    }
    return { html, times: s.perDateAvg };
  }

  function weekdayRowsHtml(stats) {
    return WEEKDAYS.map((name, i) => {
      const f = weekdayFigures(stats, wkDir, i);
      const short = name.slice(0, 3);
      if (f.appear === null) return `<div class="wk-row"><span class="wk-day">${short}</span><span class="wk-track"></span><span class="wk-note">no data yet</span></div>`;
      const a = leftPct(f.appear);
      const o = f.out === null ? null : leftPct(f.out);
      const on = o === null ? '' : `<span class="wk-gone" style="left:${Math.max(o, a + 1.5)}%;right:0"></span><span class="wk-on" style="left:${a}%;width:${Math.max(1.5, o - a)}%"></span>`;
      const back = o === null ? { html: '', times: 0 } : comebackBars(stats, i, Math.max(o, a + 1.5));
      const onNoOut = o === null ? `<span class="wk-on" style="left:${a}%;right:0"></span>` : '';
      const note = f.out === null
        ? `appears ~${days1(f.appear)} days before · none sold out early`
        : `appears ~${days1(f.appear)} days before · gone ~${days1(f.out)} days before${back.times ? ` · back ~${days1(back.times)}×` : ''}`;
      return `<button type="button" class="wk-row${i === wkSel ? ' wk-sel' : ''}" data-wk="${i}"><span class="wk-day">${short}</span><span class="wk-track"><span class="wk-pre" style="width:${a}%"></span>${on}${back.html}${onNoOut}</span><span class="wk-note">${note}</span></button>`;
    }).join('');
  }

  // A worked example for one travel weekday, in plain days and times of day:
  // "tickets appear Monday just after midnight, are gone by Monday morning, come back ...".
  const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  function partOfDay(h) {
    if (h < 1.5) return 'just after midnight';
    if (h < 5) return 'in the early hours';
    if (h < 12) return 'in the morning';
    if (h < 17) return 'in the afternoon';
    if (h < 21) return 'in the evening';
    return 'late in the evening';
  }
  const whenText = (t) => {
    const d = new Date(t);
    return `${DAY_NAMES[d.getUTCDay()]} ${partOfDay(d.getUTCHours() + d.getUTCMinutes() / 60)}`;
  };

  function typicalStory(stats, dir, i) {
    const raws = routesFor(stats, dir).map((r) => r.weekdayRaw[i]);
    const appear = raws.flatMap((w) => w.appear);
    const firstGone = raws.flatMap((w) => w.hrs).filter((x) => x.h !== null).map((x) => x.h);
    if (appear.length < 3 || firstGone.length < 3) return '';
    const lead = Math.round(median(appear));
    const hour = mode(routesFor(stats, dir).filter((r) => r.appear.hour.n).map((r) => r.appear.hour.mode));
    const HOUR = 3600000;
    const travel = Date.UTC(2026, 0, 5 + i); // any date that falls on this weekday (5 Jan 2026 is a Monday)
    const b = (t) => `<strong>${whenText(t)}</strong>`;
    let t = travel - lead * 24 * HOUR + ((hour === null ? 0 : hour) + 0.5) * HOUR;
    const steps = [`tickets appear ${b(t)} (${lead} days before)`];
    t += median(firstGone) * HOUR;
    steps.push({ gone: t });
    const s = secondFigures(stats, dir, i);
    const times = s.windows && s.everWent >= 3 && s.gapH !== null && s.openH !== null ? Math.min(3, Math.max(1, Math.round(s.perDateAvg))) : 0;
    for (let k = 0; k < times; k++) {
      const back = t + s.gapH * HOUR;
      if (back >= travel) break; // the story ends at the trip
      const end = back + s.openH * HOUR;
      const brief = s.openH <= 3 ? 'briefly come back' : 'come back';
      if (end >= travel) { steps.push(`${brief} ${b(back)} and stay on sale until the trip`); t = null; break; }
      steps.push(`${brief} ${b(back)}${s.openH <= 3 ? '' : ` for about ${hoursText(s.openH)}`}`);
      steps.push({ gone: end });
      t = end;
    }
    const lastGone = steps.map((x, idx) => (typeof x === 'object' ? idx : -1)).filter((idx) => idx >= 0).pop();
    const text = steps.map((x, idx) => {
      if (typeof x === 'string') return x;
      if (idx === 1) return `are gone by ${b(x.gone)}`;
      return idx === lastGone && t !== null ? `then gone for good by ${b(x.gone)}` : `gone again by ${b(x.gone)}`;
    });
    const ending = !times || steps.length === 2 ? ', and they do not come back' : '';
    return `A typical <strong>${WEEKDAYS[i]}</strong> trip: ${text.join(', ')}${ending}.`;
  }
  function weekdaySentence(stats) {
    const f = weekdayFigures(stats, wkDir, wkSel);
    const name = WEEKDAYS[wkSel];
    if (f.h24 === null) return `No ${name} ticket has been seen yet.`;
    const first = `If you see a <strong>${name}</strong> ticket, <strong>${f.h24}% were gone within 24 hours</strong> (${f.h48}% within 48), typically after ${hoursText(f.medianHours)}.${f.n < THIN ? ' <span class="stat-thin">few dates, treat as a hint</span>' : ''} <span class="stat-n">Based on ${plural(f.n, 'date', 'dates')}.</span>`;
    const s = secondFigures(stats, wkDir, wkSel);
    if (s.everWent < 3) return first;
    const second = s.windows
      ? ` Once gone, tickets came back <strong>${days1(s.perDateAvg)} times</strong> per date on average, typically after <strong>${hoursText(s.gapH)}</strong> and for <strong>${hoursText(s.openH)}</strong> each time (average ${hoursText(s.openMeanH)}). <span class="stat-n">${plural(s.windows, 'comeback', 'comebacks')} on ${plural(s.everWent, 'sold-out date', 'sold-out dates')}.</span>`
      : ` Once gone, tickets did not come back on any of the ${s.everWent} sold-out dates.`;
    const cheaper = s.first.n
      ? ` <strong>Price:</strong> ${s.first.median > 0 ? `on average never cheaper than first release (median ${signed(s.first.median)})` : `back at or below first release on average (median ${signed(s.first.median)})`}.`
      : '';
    const story = typicalStory(stats, wkDir, wkSel);
    return `${first}<br>${second.trim()}${cheaper ? `<br>${cheaper.trim()}` : ''}${story ? `<br>${story}` : ''}`;
  }
  function weekdayShell(stats) {
    const dirs = [['both', 'Both directions'], ['london-paris', ROUTE_NAMES['london-paris']], ['paris-london', ROUTE_NAMES['paris-london']]];
    return `<h2 class="section-title">When tickets appear and run out</h2>
      <div class="wk-dirs" id="wk-dirs">${dirs.map(([id, label]) => `<button type="button" class="wk-dir${id === wkDir ? ' wk-sel' : ''}" data-dir="${id}">${esc(label)}</button>`).join('')}</div>
      <div class="event-card"><div class="event-main">
        <div class="wk-legend"><span><i class="wk-key wk-key-on"></i>on sale</span><span><i class="wk-key wk-key-gone"></i>nothing left</span><span><i class="wk-key wk-key-pre"></i>not on sale yet</span></div>
        <div id="wk-rows">${weekdayRowsHtml(stats)}</div>
        <div class="wk-axis"><span>11</span><span>8</span><span>5</span><span>2</span><span>travel day</span></div>
        <p class="hint">Days before the travel day, averages. Tap a day for the odds.</p>
        <p class="stat-line" id="wk-sentence">${weekdaySentence(stats)}</p>
      </div></div>`;
  }

  // --- Which days are easiest? ------------------------------------------------------------
  // Easiness = how often a ticket was still on sale 24 hours after it first appeared.
  // Price = the typical first price. Ranked for the direction chosen in the chart above.

  let rankSort = 'easy';

  // The weekdays with enough dates to rank, in the chosen order.
  function rankedDays(stats) {
    const all = WEEKDAYS.map((name, i) => ({ i, ...weekdayFigures(stats, wkDir, i) }));
    const ok = all.filter((r) => r.n >= 3 && r.still24 !== null && r.price !== null);
    const byEasy = (a, b) => b.still24 - a.still24 || a.price - b.price;
    const byCheap = (a, b) => a.price - b.price || b.still24 - a.still24;
    return { ranked: [...ok].sort(rankSort === 'cheap' ? byCheap : byEasy), thin: all.filter((r) => !ok.includes(r)), ok };
  }

  function rankVerdictHtml(stats) {
    const { ok } = rankedDays(stats);
    if (ok.length < 3) return 'Not enough data yet to rank the days.';
    const maxEasy = Math.max(...ok.map((r) => r.still24));
    const minEasy = Math.min(...ok.map((r) => r.still24));
    const minPrice = Math.min(...ok.map((r) => r.price));
    const easiest = ok.filter((r) => r.still24 === maxEasy);
    const hardest = ok.filter((r) => r.still24 === minEasy);
    const cheapest = ok.filter((r) => r.price === minPrice);
    const names = (days) => days.map((r) => r.name).join(' and ');
    const same = easiest.length === cheapest.length && easiest.every((r) => cheapest.includes(r));
    const lead = same
      ? `<strong>${names(easiest)} ${easiest.length > 1 ? 'are' : 'is'} both the easiest and the cheapest</strong> (${maxEasy}% still on sale after a day, typically ${pounds(minPrice)}).`
      : `<strong>Easiest: ${names(easiest)}</strong> (${maxEasy}% still on sale after a day). <strong>Cheapest: ${names(cheapest)}</strong> (typically ${pounds(minPrice)}).`;
    return `${lead} Hardest: ${names(hardest)} (${minEasy}% still on sale after a day).`;
  }
  function rankRowsHtml(stats) {
    const { ranked, thin: few } = rankedDays(stats);
    if (!ranked.length) return '<p class="hint">Not enough data yet.</p>';
    const best = Math.min(...ranked.map((r) => r.price));
    const rows = ranked.map((r, idx) => `<div class="rk-row"><span class="rk-n">${idx + 1}</span><span class="rk-day">${r.name.slice(0, 3)}</span><span class="rk-bar"><span class="rk-fill" style="width:${r.still24}%"></span></span><span class="rk-pct">${r.still24}%</span><span class="rk-price${r.price === best ? ' rk-best' : ''}">${pounds(r.price)}</span></div>`);
    const note = few.length ? `<p class="hint">Not ranked yet (fewer than 3 dates): ${few.map((r) => r.name).join(', ')}.</p>` : '';
    return `${rows.join('')}${note}`;
  }

  function rankShell(stats) {
    const sorts = [['easy', 'Easiest first'], ['cheap', 'Cheapest first']];
    return `<h2 class="section-title">Which days are easiest?</h2>
      <div class="wk-dirs" id="rk-sort">${sorts.map(([id, label]) => `<button type="button" class="wk-dir${id === rankSort ? ' wk-sel' : ''}" data-sort="${id}">${label}</button>`).join('')}</div>
      <div class="event-card"><div class="event-main">
        <p class="stat-line stat-verdict" id="rk-verdict">${rankVerdictHtml(stats)}</p>
        <div class="rk-head"><span></span><span>Day</span><span>Still on sale 24 hours after release</span><span>Typical price</span></div>
        <div id="rk-rows">${rankRowsHtml(stats)}</div>
        <p class="hint">Easiness is how often a ticket was still there a day after it first appeared (higher is easier). Price is the typical first price. It follows the direction chosen above.</p>
      </div></div>`;
  }

  // Wires the direction buttons and weekday rows. Called after the page is inserted.
  function bindWeekday(stats) {
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc) return;
    const rows = doc.getElementById('wk-rows');
    const dirs = doc.getElementById('wk-dirs');
    if (!rows || !dirs) return;
    const rankRows = doc.getElementById('rk-rows');
    const sortBar = doc.getElementById('rk-sort');
    const redraw = () => {
      rows.innerHTML = weekdayRowsHtml(stats);
      doc.getElementById('wk-sentence').innerHTML = weekdaySentence(stats);
      for (const b of dirs.querySelectorAll('.wk-dir')) b.classList.toggle('wk-sel', b.dataset.dir === wkDir);
      if (rankRows) {
        rankRows.innerHTML = rankRowsHtml(stats);
        doc.getElementById('rk-verdict').innerHTML = rankVerdictHtml(stats);
      }
      if (sortBar) for (const b of sortBar.querySelectorAll('.wk-dir')) b.classList.toggle('wk-sel', b.dataset.sort === rankSort);
    };
    if (sortBar) {
      sortBar.addEventListener('click', (e) => {
        const b = e.target.closest('.wk-dir');
        if (!b) return;
        rankSort = b.dataset.sort;
        redraw();
      });
    }
    dirs.addEventListener('click', (e) => {
      const b = e.target.closest('.wk-dir');
      if (!b) return;
      wkDir = b.dataset.dir;
      redraw();
    });
    rows.addEventListener('click', (e) => {
      const b = e.target.closest('.wk-row[data-wk]');
      if (!b) return;
      wkSel = Number(b.dataset.wk);
      redraw();
    });
  }

  // The part shared with friends: the quick answers and the weekday chart, from summary
  // numbers only (see scripts/publish-snap-stats.js). Wire the chart with bindWeekday().
  function publicHtml(stats) {
    return [
      `<p class="hint">From our own hourly price log: ${plural(stats.events, 'change', 'changes')} over ${stats.daysCollected} days. A few weeks is a small sample, so treat it as a guide.</p>`,
      quickHtml(stats),
      weekdayShell(stats),
      rankShell(stats),
    ].join('');
  }

  function html(stats) {
    const out = [];
    const notes = [];
    if (stats.capped) notes.push('The log is full, so nothing new is being recorded. Tell Claude to archive it.');
    if (Object.keys(stats.blocked).length) notes.push(`Snap is not answering for ${Object.keys(stats.blocked).map((r) => ROUTE_NAMES[r]).join(' and ')} right now, so those days are not being updated.`);
    if (stats.hoursSinceCheck !== null && stats.hoursSinceCheck > 7) notes.push(`The last check was ${Math.round(stats.hoursSinceCheck)} hours ago, so the hourly job may have stopped.`);
    out.push(`<p class="subtitle">Collecting since ${stats.since ? esc(londonFmt({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms(stats.since)))) : 'not yet'} · ${stats.daysCollected} days · ${plural(stats.events, 'change', 'changes')} logged · ${stats.gapHours} hours Snap did not answer</p>`);
    for (const n of notes) out.push(`<p class="form-msg error">${esc(n)}</p>`);
    out.push(quickHtml(stats));
    out.push(weekdayShell(stats));
    out.push(rankShell(stats));
    out.push(estimateShell());
    out.push('<h2 class="section-title">Full detail</h2><p class="hint">Cheapest price per day, checked every hour. Every figure shows how many days it is based on; a few weeks is a small sample, and one month before Christmas may not match the rest of the year.</p>');
    out.push(compareHtml(stats));
    for (const id of Object.keys(ROUTE_NAMES)) out.push(routeHtml(id, stats.routes[id]));
    return out.join('');
  }

  const api = { analyse, html, publicHtml, bindWeekday, weekdayFigures, rankedDays, secondFigures, typicalStory, estimate, estimateHtml, compare, confidenceFor, median, mode, ROUTE_NAMES, THIN, MIN_FOR_ESTIMATE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SnapStats = api;
})(typeof window !== 'undefined' ? window : globalThis);
