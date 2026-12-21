// docs/flights.js -- the flight price watcher: shared logic, plus the owner's Flights tab.
//
// A "watch" is a route, one or more travel dates, a price limit, a longest total journey
// time and an optional direct-only switch. A scheduled job (scripts/run-flights.js, run by
// .github/workflows/flights.yml) looks the prices up, keeps what it finds, and sends an
// alert only when a flight fits ALL the limits. Price is the only thing that triggers an alert.
//
// This file is used twice: the job loads it in Node for the pure logic below, and the owner
// page loads it in the browser to draw the tab. There is nothing private in it.

(function (root) {
  'use strict';

  const TZ = 'Europe/London';
  const DAY_MS = 86400000;

  // City codes people type, expanded to the airports Google Flights wants.
  const ALIASES = {
    LON: ['LHR', 'LGW', 'STN', 'LTN', 'LCY'],
    SAO: ['GRU', 'CGH', 'VCP'],
    PAR: ['CDG', 'ORY', 'BVA'],
    NYC: ['JFK', 'EWR', 'LGA'],
    MIL: ['MXP', 'LIN', 'BGY'],
    ROM: ['FCO', 'CIA'],
    RIO: ['GIG', 'SDU'],
    TYO: ['HND', 'NRT'],
    WAS: ['IAD', 'DCA', 'BWI'],
  };

  // How the job paces itself.
  const SPRINT_GAP_MIN = 120; // during the sprint: about one look every 2 hours (the job is started every 5 minutes)
  const SLOW_GAP_HOURS = 20; // afterwards: about one look a day
  const RESERVE = 15; // searches never spent, so the monthly allowance is never emptied
  const HISTORY_CAP = 20000;

  // --- Small helpers -----------------------------------------------------------------

  const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().startsWith(s);
  const londonToday = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (x, cur) => `${cur === 'GBP' || !cur ? '£' : `${cur} `}${Number.isInteger(x) ? x : x.toFixed(2)}`;
  const fmtMinutes = (m) => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  const fmtDay = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${iso}T12:00:00Z`));
  const fmtWhen = (iso, nowMs) => {
    const mins = Math.round((nowMs - Date.parse(iso)) / 60000);
    if (!Number.isFinite(mins)) return 'never';
    if (mins < 2) return 'just now';
    if (mins < 90) return `${mins} minutes ago`;
    if (mins < 36 * 60) return `${Math.round(mins / 60)} hours ago`;
    return `${Math.round(mins / 1440)} days ago`;
  };

  /** "LON, gru" -> ['LHR','LGW',...,'GRU']; null if anything is not a 3-letter airport or city code. */
  function expandAirports(input) {
    const parts = String(input || '').toUpperCase().split(/[\s,;]+/).filter(Boolean);
    if (!parts.length) return null;
    const out = [];
    for (const p of parts) {
      if (ALIASES[p]) out.push(...ALIASES[p]);
      else if (/^[A-Z]{3}$/.test(p)) out.push(p);
      else return null;
    }
    return [...new Set(out)];
  }

  /** The cleaned-up watch, or { error } saying what is wrong. */
  function cleanWatch(input, nowMs) {
    const from = expandAirports(input.from);
    const to = expandAirports(input.to);
    if (!from) return { error: 'From needs airport codes such as LHR or LON.' };
    if (!to) return { error: 'To needs airport codes such as REC.' };
    const today = londonToday(nowMs);
    const dates = [...new Set((input.dates || []).filter(isIso))].sort();
    if (!dates.length) return { error: 'Add at least one travel date.' };
    if (dates.some((d) => d < today)) return { error: 'One of those dates has already gone.' };
    const maxPrice = Number(input.maxPrice);
    const maxHours = Number(input.maxHours);
    if (!(maxPrice > 0)) return { error: 'The price limit must be above zero.' };
    if (!(maxHours > 0)) return { error: 'The longest journey must be above zero hours.' };
    return {
      watch: {
        id: input.id || `f${nowMs.toString(36)}`,
        name: String(input.name || '').trim().slice(0, 60),
        from: from.join(','),
        fromLabel: String(input.fromLabel || String(input.from).toUpperCase()).trim().slice(0, 24),
        to: to.join(','),
        toLabel: String(input.toLabel || String(input.to).toUpperCase()).trim().slice(0, 24),
        dates,
        maxPrice,
        maxHours,
        directOnly: Boolean(input.directOnly),
        currency: String(input.currency || 'GBP').toUpperCase(),
        sprintDays: Number.isInteger(input.sprintDays) ? input.sprintDays : 7,
        createdAt: input.createdAt || new Date(nowMs).toISOString(),
      },
    };
  }

  // --- Reading a Google Flights answer from SerpApi ----------------------------------------

  /** Every itinerary in the answer as a small flat record. */
  function parseOffers(json) {
    const all = [...((json && json.best_flights) || []), ...((json && json.other_flights) || [])];
    const rows = [];
    for (const f of all) {
      if (!f || !(f.price > 0) || !(f.total_duration > 0)) continue;
      const legs = f.flights || [];
      rows.push({
        price: f.price,
        minutes: f.total_duration,
        stops: Math.max(0, legs.length - 1),
        airlines: [...new Set(legs.map((x) => x.airline).filter(Boolean))].join(' + '),
        route: legs.map((x) => `${x.departure_airport && x.departure_airport.id}>${x.arrival_airport && x.arrival_airport.id}`).join(' '),
        layovers: (f.layovers || []).map((x) => `${x.id} ${fmtMinutes(x.duration)}`).join(', '),
        departs: legs[0] && legs[0].departure_airport ? legs[0].departure_airport.time || null : null,
      });
    }
    return rows;
  }

  /** The same flat records from the Apify "Google Flights Scraper" answer (rows with type "flight"). */
  function parseApifyItems(items) {
    const rows = [];
    for (const f of Array.isArray(items) ? items : []) {
      if (!f || f.type !== 'flight' || !(f.price > 0) || !(f.totalDurationMinutes > 0)) continue;
      const legs = Array.isArray(f.legs) ? f.legs : [];
      rows.push({
        price: f.price,
        minutes: f.totalDurationMinutes,
        stops: Number.isInteger(f.stops) ? f.stops : Math.max(0, legs.length - 1),
        airlines: [...new Set(legs.map((x) => x.airline).filter(Boolean))].join(' + ') || String(f.airline || ''),
        route: legs.map((x) => `${x.from}>${x.to}`).join(' '),
        layovers: (Array.isArray(f.layovers) ? f.layovers : []).map((x) => `${x.airport} ${fmtMinutes(x.durationMinutes)}`).join(', '),
        departs: f.departAt ? String(f.departAt).replace('T', ' ') : null,
      });
    }
    return rows;
  }

  /** What to send Apify for a list of airports: a city code that covers exactly them, a single airport, or null. */
  function apifyPlace(csv) {
    const codes = String(csv || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (codes.length === 1) return codes[0];
    const key = Object.keys(ALIASES).find((k) => ALIASES[k].length === codes.length && ALIASES[k].every((c) => codes.includes(c)));
    return key || null;
  }

  // Within the journey limits (total time, and direct only), whatever the price.
  const inLimits = (row, watch) => row.minutes <= watch.maxHours * 60 && (!watch.directOnly || row.stops === 0);
  const fits = (row, watch) => row.price <= watch.maxPrice && inLimits(row, watch);
  const cheaper = (a, b) => (!b || a.price < b.price || (a.price === b.price && a.minutes < b.minutes) ? a : b);

  /**
   * { count, cheapest, fast, fit }: cheapest of all; cheapest within the time and direct limits
   * ("the price now", the one that matters when the limits are real); and cheapest that also
   * fits the price limit (the only one that sends an alert).
   */
  function summarise(rows, watch) {
    let cheapest = null;
    let fast = null;
    let fit = null;
    for (const r of rows) {
      cheapest = cheaper(r, cheapest);
      if (inLimits(r, watch)) fast = cheaper(r, fast);
      if (fits(r, watch)) fit = cheaper(r, fit);
    }
    return { count: rows.length, cheapest, fast, fit };
  }

  // --- Price now, cheapest ever, tendency and advice ---------------------------------------------

  // The price series for one date: [timeMs, price] for every look that recorded the "within limits" price.
  function series(history, watchId, date) {
    return ((history && history.rows) || [])
      .filter((r) => r[1] === watchId && r[2] === date && typeof r[6] === 'number')
      .map((r) => [Date.parse(`${r[0]}:00Z`), r[6]]);
  }

  /** Cheapest within-limits price ever seen for the date, and when. */
  function cheapestEver(points, nowFast, nowMs) {
    let best = null;
    for (const [t, p] of points) if (!best || p < best.price) best = { price: p, at: t };
    if (nowFast && (!best || nowFast.price < best.price)) best = { price: nowFast.price, at: nowMs };
    return best;
  }

  const TREND_WINDOW_H = 72;
  const TREND_MIN_H = 6;

  /**
   * Which way the price is going, from the last 3 days of looks: the average of the first
   * three against the average of the last three, so one odd reading does not decide it.
   * "up" or "down" needs a move of at least £10 and 3%.
   * @returns {{dir: 'up'|'down'|'flat'|'early', change: number, hours: number}}
   */
  function trend(points, nowMs) {
    const recent = points.filter(([t]) => nowMs - t <= TREND_WINDOW_H * 3600000).sort((a, b) => a[0] - b[0]);
    if (recent.length < 3 || (recent[recent.length - 1][0] - recent[0][0]) / 3600000 < TREND_MIN_H) return { dir: 'early', change: 0, hours: 0 };
    const avg = (xs) => xs.reduce((a, [, p]) => a + p, 0) / xs.length;
    const k = Math.min(3, Math.floor(recent.length / 2));
    const first = avg(recent.slice(0, k));
    const last = avg(recent.slice(-k));
    const change = Math.round(last - first);
    const hours = Math.round((recent[recent.length - 1][0] - recent[0][0]) / 3600000);
    const big = Math.abs(change) >= Math.max(10, first * 0.03);
    return { dir: !big ? 'flat' : change > 0 ? 'up' : 'down', change, hours };
  }

  const spanText = (h) => (h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`);

  /**
   * Buy or wait, for one date, from the data alone. A rule of thumb, not a forecast.
   * @returns {{key: 'buy'|'soon'|'wait'|'none', label: string, reason: string}}
   */
  function advice(watch, st, tr, date, nowMs) {
    const cur = watch.currency;
    if (!st || !st.checkedAt || (st.lastError && !st.cheapest)) return { key: 'none', label: 'No advice yet', reason: 'No price has been read yet.' };
    const now = st.fast || null;
    if (st.fit) return { key: 'buy', label: 'Buy now', reason: `${money(st.fit.price, cur)} is within your ${money(watch.maxPrice, cur)} limit.` };
    if (!now) return { key: 'wait', label: 'Not yet', reason: `Nothing within your ${watch.maxHours}h limit${st.cheapest ? ` (cheapest overall is ${money(st.cheapest.price, cur)}, ${fmtMinutes(st.cheapest.minutes)})` : ''}.` };
    const over = now.price - watch.maxPrice;
    const overText = `${money(over, cur)} over your ${money(watch.maxPrice, cur)} limit`;
    const daysLeft = Math.round((Date.parse(`${date}T12:00:00Z`) - nowMs) / 86400000);
    if (tr.dir === 'down') return { key: 'wait', label: 'Wait', reason: `Getting cheaper (${money(-tr.change, cur)} down in ${spanText(tr.hours)}); still ${overText}.` };
    if (tr.dir === 'up') return { key: 'soon', label: 'Buy soon', reason: `Getting dearer (${money(tr.change, cur)} up in ${spanText(tr.hours)}); ${overText}. Buy if you need to go.` };
    if (daysLeft >= 0 && daysLeft <= 28) return { key: 'soon', label: 'Buy soon', reason: `${overText}, and only ${daysLeft} days to go: fares usually rise close to departure.` };
    return { key: 'wait', label: 'Wait', reason: `${overText}${tr.dir === 'early' ? '; too few looks to see a trend yet' : ', no movement'}. You'll be alerted if it drops under the limit.` };
  }

  // --- Pacing and budget -------------------------------------------------------------------

  const sprintEndMs = (watch) => Date.parse(watch.createdAt) + (watch.sprintDays || 0) * DAY_MS;
  const inSprint = (watch, nowMs) => nowMs < sprintEndMs(watch);

  /** Is this date due a look now? Sprint: about every 2 hours. After: about daily. */
  function dueNow(watch, checkedAt, nowMs, force) {
    if (force || !checkedAt) return true;
    const gap = nowMs - Date.parse(checkedAt);
    return gap >= (inSprint(watch, nowMs) ? SPRINT_GAP_MIN * 60000 : SLOW_GAP_HOURS * 3600000);
  }

  /** How many of `wanted` searches may be spent, keeping RESERVE back. */
  const searchesAllowed = (left, wanted) => Math.max(0, Math.min(wanted, (Number.isFinite(left) ? left : 0) - RESERVE));

  // --- Alerts -----------------------------------------------------------------------------

  /**
   * Alert when something fits and it is the first time, or cheaper than the last alert.
   * When nothing fits any more the memory is cleared, so a fit returning alerts again.
   * @returns {{alert: boolean, remember: object|null}}
   */
  function decideAlert(prevAlert, fit, nowIso) {
    if (!fit) return { alert: false, remember: null };
    if (!prevAlert || fit.price < prevAlert.price) return { alert: true, remember: { price: fit.price, at: nowIso } };
    return { alert: false, remember: prevAlert };
  }

  // A Google Flights search for the route and date, in the watch's currency. A city code (LON) covers a
  // list of airports; a list with no city code is passed as typed.
  const place = (csv) => apifyPlace(csv) || String(csv).split(',').join(' ');
  const googleFlightsUrl = (watch, date) => `https://www.google.com/travel/flights?q=${encodeURIComponent(`Flights from ${place(watch.from)} to ${place(watch.to)} on ${date} one way`)}&curr=${watch.currency}&hl=en&gl=uk`;
  const leaves = (row) => (row && row.departs && /\d{2}:\d{2}/.test(row.departs) ? row.departs.slice(11, 16) : null);
  const routeName = (w) => `${w.fromLabel} → ${w.toLabel}`;

  function alertText(watch, date, fit, prevAlert) {
    const stops = fit.stops === 0 ? 'direct' : `${fit.stops} stop${fit.stops === 1 ? '' : 's'}${fit.layovers ? ` (${fit.layovers})` : ''}`;
    return {
      title: `Flight ${money(fit.price, watch.currency)}: ${routeName(watch)} ${fmtDay(date)}`,
      message: `${fmtMinutes(fit.minutes)}, ${stops}, ${fit.airlines}${leaves(fit) ? `, leaving ${leaves(fit)}` : ''}. Within your ${money(watch.maxPrice, watch.currency)} and ${watch.maxHours}h limits${prevAlert ? `; down from ${money(prevAlert.price, watch.currency)}` : ''}.`,
      url: googleFlightsUrl(watch, date),
    };
  }

  /** Adds rows to the price history, keeping only the newest HISTORY_CAP. */
  function appendHistory(history, rows) {
    const all = [...((history && history.rows) || []), ...rows];
    return { rows: all.length > HISTORY_CAP ? all.slice(all.length - HISTORY_CAP) : all };
  }

  // --- The owner's Flights tab: drawing ------------------------------------------------------

  const compactLine = (r, cur) => `${money(r.price, cur)} · ${fmtMinutes(r.minutes)} · ${r.stops === 0 ? 'direct' : `${r.stops} stop${r.stops === 1 ? '' : 's'}`} · ${esc(r.airlines)}`;

  // What the history says about one date: how many looks, and the cheapest and dearest price seen.
  function seenRange(history, watchId, date) {
    const rows = ((history && history.rows) || []).filter((r) => r[1] === watchId && r[2] === date);
    const prices = rows.map((r) => r[3]).filter((x) => typeof x === 'number');
    return { looks: rows.length, low: prices.length ? Math.min(...prices) : null, high: prices.length ? Math.max(...prices) : null };
  }

  const BADGE = { buy: 'available', soon: 'pending', wait: 'unknown', none: 'unknown' };
  const arrow = { up: '\u2191', down: '\u2193', flat: '\u2192' };

  function trendText(tr, cur) {
    if (tr.dir === 'early') return 'Tendency: too early to say (it needs a few looks over about 6 hours).';
    if (tr.dir === 'flat') return `${arrow.flat} Tendency: flat for the last ${spanText(tr.hours)}.`;
    return `${arrow[tr.dir]} Tendency: ${tr.dir === 'up' ? `getting more expensive, ${money(tr.change, cur)} up` : `getting cheaper, ${money(-tr.change, cur)} down`} in ${spanText(tr.hours)}.`;
  }

  function dateRow(watch, date, st, history, nowMs) {
    const today = londonToday(nowMs);
    const title = `<span class="owner-row-title">${esc(fmtDay(date))}</span>`;
    if (date < today) return `<div class="owner-row"><div class="owner-row-main">${title}<div class="owner-row-sub">Date has gone</div></div></div>`;
    const cur = watch.currency;
    if (!st || !st.checkedAt) return `<div class="owner-row"><div class="owner-row-main">${title}<div class="owner-row-sub"><span class="badge pending">Not checked yet</span></div></div></div>`;
    // State saved before "price now" was recorded: the cheapest overall counts if it is within the limits.
    const fast = st.fast !== undefined ? st.fast : st.cheapest && inLimits(st.cheapest, watch) ? st.cheapest : null;
    const points = series(history, watch.id, date);
    const tr = trend(points, nowMs);
    const adv = advice(watch, { ...st, fast }, tr, date, nowMs);
    const ever = cheapestEver(points, fast, nowMs);
    const lines = [];
    lines.push(`<span class="badge ${BADGE[adv.key]}">${esc(adv.label)}</span> <span class="hint">${esc(adv.reason)}</span>`);
    if (st.lastError && !st.cheapest) lines.push(`<span class="hint">Last check failed: ${esc(st.lastError)}</span>`);
    else {
      lines.push(fast
        ? `Price now <strong>${money(fast.price, cur)}</strong> <span class="hint">${compactLine(fast, cur).replace(/^[^·]*· /, '')}${leaves(fast) ? ` · leaves ${leaves(fast)}` : ''}</span>`
        : `Price now: nothing within your limits${st.cheapest ? ` <span class="hint">(cheapest overall ${compactLine(st.cheapest, cur)})</span>` : ''}`);
      if (ever) lines.push(`Cheapest ever <strong>${money(ever.price, cur)}</strong> <span class="hint">seen ${esc(fmtDay(new Date(ever.at).toISOString().slice(0, 10)))}</span>`);
      lines.push(`<span class="hint">${esc(trendText(tr, cur))}</span>`);
    }
    const seen = seenRange(history, watch.id, date);
    const sub = [
      `checked ${fmtWhen(st.checkedAt, nowMs)}${st.source ? ` via ${st.source === 'apify' ? 'Apify' : 'SerpApi'}` : ''}`,
      seen.looks ? `${seen.looks} look${seen.looks === 1 ? '' : 's'}` : null,
    ].filter(Boolean).join(' · ');
    const book = `<a class="fl-book" href="${esc(googleFlightsUrl(watch, date))}" target="_blank" rel="noopener noreferrer">Book: open this date on Google Flights \u2197</a>`;
    return `<div class="owner-row"><div class="owner-row-main">${title}${lines.map((l) => `<div class="owner-row-sub">${l}</div>`).join('')}<div class="owner-row-sub">${book}</div><div class="owner-row-sub hint">${sub}</div></div></div>`;
  }
  function watchCard(watch, state, history, nowMs) {
    const ws = (state && state.watches && state.watches[watch.id]) || {};
    const sprint = inSprint(watch, nowMs);
    const endLine = sprint
      ? `Sprint until ${esc(fmtDay(new Date(sprintEndMs(watch)).toISOString().slice(0, 10)))}: checked about every 2 hours, then daily.`
      : 'Sprint over: checked about once a day.';
    const limits = `${money(watch.maxPrice, watch.currency)} or less · ${watch.maxHours}h or less${watch.directOnly ? ' · direct only' : ' · stops allowed'}`;
    return `<div class="event-card" data-watch="${esc(watch.id)}"><div class="event-main">
      <p class="event-name">${esc(watch.name || routeName(watch))}</p>
      <p class="event-venue">${esc(routeName(watch))} · ${esc(limits)}</p>
      <p class="hint">${endLine}</p>
      <p class="hint">Price now is the cheapest option within your time limit. The advice is a rule of thumb from this tracker's own price history, not a forecast.</p>
      <div class="owner-list">${watch.dates.map((d) => dateRow(watch, d, (ws.dates || {})[d], history, nowMs)).join('')}</div>
      <div class="fl-edit">
        <label>Price limit <input type="number" min="1" step="1" class="owner-input fl-num" data-field="maxPrice" value="${esc(watch.maxPrice)}" /></label>
        <label>Longest (hours) <input type="number" min="1" step="0.5" class="owner-input fl-num" data-field="maxHours" value="${esc(watch.maxHours)}" /></label>
        <label class="fl-check"><input type="checkbox" data-field="directOnly" ${watch.directOnly ? 'checked' : ''} /> Direct only</label>
      </div>
      <div class="fl-actions">
        <button type="button" class="chip" data-fl-save="${esc(watch.id)}">Save limits</button>
        <button type="button" class="chip" data-fl-restart="${esc(watch.id)}">Restart 7-day sprint</button>
        <button type="button" class="settings-btn" data-fl-remove="${esc(watch.id)}">Remove</button>
      </div>
    </div></div>`;
  }

  function statusLine(state, nowMs) {
    if (!state || !state.updatedAt) return 'No flight check has run yet. The first one runs within a couple of hours, or start it from the Actions tab on GitHub.';
    const s = state.serpapi || {};
    const a = state.apify || {};
    const serp = typeof s.left === 'number' ? `SerpApi ${s.left} of ${s.limit} searches left` : 'SerpApi allowance unknown';
    const apify = typeof a.leftUsd === 'number' ? ` · Apify $${a.leftUsd.toFixed(2)} of $${a.limitUsd} credit left` : '';
    const note = [s.note, a.note].filter(Boolean).join(' ');
    return `Last check ${fmtWhen(state.updatedAt, nowMs)} · ${serp}${apify}.${note ? ` ${note}` : ''}`;
  }

  function tabHtml(watches, state, history, nowMs) {
    const live = (watches || []).filter(Boolean);
    return live.length
      ? live.map((w) => watchCard(w, state, history, nowMs)).join('')
      : '<div class="empty-state">No flights watched. Add one above.</div>';
  }

  // --- The owner's Flights tab: the form and the buttons (browser only) -------------------------

  const CITY_NAMES = { LON: 'London', SAO: 'São Paulo', PAR: 'Paris', NYC: 'New York', MIL: 'Milan', ROM: 'Rome', RIO: 'Rio', TYO: 'Tokyo', WAS: 'Washington', REC: 'Recife', LIS: 'Lisbon', MAD: 'Madrid', OPO: 'Porto', LHR: 'Heathrow', LGW: 'Gatwick', STN: 'Stansted', GRU: 'São Paulo' };
  const labelFor = (input) => {
    const parts = String(input || '').toUpperCase().split(/[\s,;]+/).filter(Boolean);
    return parts.length === 1 && CITY_NAMES[parts[0]] ? CITY_NAMES[parts[0]] : parts.join(', ');
  };

  const formHtml = () => `
    <h2 class="section-title">Watch a flight</h2>
    <p class="hint">One-way. Give the airports (or a city code such as LON, SAO, PAR, NYC), the travel dates, your price limit and the longest total journey. Only the price triggers an alert, and only when a flight fits every limit. For the first 7 days each date is checked about every 2 hours, then about daily.</p>
    <div class="trip-form">
      <input type="text" id="fl-name" class="owner-input" placeholder="Name (optional)" maxlength="60" autocomplete="off" aria-label="Name for this watch" />
      <div class="route-row">
        <label class="city-pick" for="fl-from">From <input type="text" id="fl-from" class="owner-input" placeholder="LON" autocomplete="off" autocapitalize="characters" spellcheck="false" /></label>
        <label class="city-pick" for="fl-to">To <input type="text" id="fl-to" class="owner-input" placeholder="REC" autocomplete="off" autocapitalize="characters" spellcheck="false" /></label>
      </div>
      <div class="trip-date-row"><input type="date" id="fl-date" class="owner-input" aria-label="Travel date" /><button type="button" class="chip" id="fl-add-date">Add date</button></div>
      <p class="hint" id="fl-dates">No dates yet.</p>
      <div class="fl-edit">
        <label>Price limit (£) <input type="number" id="fl-price" min="1" step="1" class="owner-input fl-num" value="500" /></label>
        <label>Longest (hours) <input type="number" id="fl-hours" min="1" step="0.5" class="owner-input fl-num" value="20" /></label>
        <label class="fl-check"><input type="checkbox" id="fl-direct" /> Direct only</label>
      </div>
      <div class="fl-actions"><button type="button" class="chip" id="fl-add">Add watch</button></div>
      <p class="form-msg" id="fl-msg" role="status" aria-live="polite"></p>
    </div>
    <h2 class="section-title">Watching <span class="count" id="fl-count"></span></h2>
    <p class="hint" id="fl-status"></p>
    <section id="fl-list"></section>`;

  let ui = null;

  /** Draws the tab into `container`; `files` = { read(name, fallback), write(name, data, sha, message) }. */
  function mount(container, files) {
    if (ui) return ui.reload();
    container.innerHTML = formHtml();
    const $ = (id) => container.querySelector(`#${id}`);
    const me = { watches: [], state: null, history: null, dates: [], busy: false };
    const say = (text, kind) => { const el = $('fl-msg'); el.textContent = text || ''; el.className = `form-msg${kind ? ` ${kind}` : ''}`; };

    function draw() {
      const now = Date.now();
      $('fl-count').textContent = `(${me.watches.length})`;
      $('fl-status').textContent = statusLine(me.state, now);
      $('fl-list').innerHTML = tabHtml(me.watches, me.state, me.history, now);
      $('fl-dates').textContent = me.dates.length ? `Dates: ${me.dates.map(fmtDay).join(', ')} (tap Add watch to save)` : 'No dates yet.';
      container.querySelectorAll('button').forEach((b) => { b.disabled = me.busy; });
    }

    async function reload() {
      if (me.busy) return;
      try {
        const [w, s, h] = await Promise.all([files.read('flight-watches.json', { watches: [] }), files.read('flight-state.json', null), files.read('flight-history.json', { rows: [] })]);
        me.watches = (w.data && w.data.watches) || [];
        me.state = s.data;
        me.history = h.data;
      } catch (err) {
        say(err.status === 401 || err.status === 403 ? 'Your token was rejected. Lock this device and unlock again with a new one.' : `Couldn't refresh (${err.message}). Showing the last data.`, 'error');
      }
      draw();
    }

    // Applies one change to the freshest copy of flight-watches.json, retrying once if it changed underneath us.
    async function save(change, message) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { data, sha } = await files.read('flight-watches.json', { watches: [] });
        const next = change((data && data.watches) || []);
        try {
          await files.write('flight-watches.json', { watches: next }, sha, message);
          me.watches = next;
          return;
        } catch (err) {
          if (attempt === 1 || (err.status !== 409 && err.status !== 422)) throw err;
        }
      }
    }

    async function run(working, done, failed, change, message) {
      if (me.busy) return false;
      me.busy = true;
      say(working);
      draw();
      let ok = false;
      try {
        await save(change, message);
        say(done, 'ok');
        ok = true;
      } catch (err) {
        say(`${failed}: ${err.message}. Nothing was changed.`, 'error');
      } finally {
        me.busy = false;
        draw();
      }
      return ok;
    }

    container.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.id === 'fl-add-date') {
        const d = $('fl-date').value;
        if (!isIso(d)) return say('Pick a date first.', 'error');
        if (d < londonToday(Date.now())) return say('That date has already gone.', 'error');
        if (!me.dates.includes(d)) me.dates = [...me.dates, d].sort();
        $('fl-date').value = '';
        say('');
        draw();
      } else if (btn.id === 'fl-add') {
        const made = cleanWatch({
          name: $('fl-name').value, from: $('fl-from').value, to: $('fl-to').value, fromLabel: labelFor($('fl-from').value), toLabel: labelFor($('fl-to').value),
          dates: me.dates, maxPrice: $('fl-price').value, maxHours: $('fl-hours').value, directOnly: $('fl-direct').checked,
        }, Date.now());
        if (made.error) return say(made.error, 'error');
        run('Adding…', `Added ${routeName(made.watch)}. The first check runs within about 2 hours.`, 'Not added', (list) => [...list, made.watch], 'Add flight watch')
          .then((ok) => { if (ok) { me.dates = []; draw(); } });
      } else if (btn.dataset.flRemove) {
        run('Removing…', 'Stopped watching that flight.', 'Not removed', (list) => list.filter((w) => w.id !== btn.dataset.flRemove), 'Remove flight watch');
      } else if (btn.dataset.flRestart) {
        run('Restarting…', 'Sprint restarted: checks about every 2 hours for 7 more days.', 'Not restarted', (list) => list.map((w) => (w.id === btn.dataset.flRestart ? { ...w, createdAt: new Date().toISOString() } : w)), 'Restart flight sprint');
      } else if (btn.dataset.flSave) {
        const card = btn.closest('[data-watch]');
        const maxPrice = Number(card.querySelector('[data-field="maxPrice"]').value);
        const maxHours = Number(card.querySelector('[data-field="maxHours"]').value);
        const directOnly = card.querySelector('[data-field="directOnly"]').checked;
        if (!(maxPrice > 0) || !(maxHours > 0)) return say('The price limit and the longest journey must be above zero.', 'error');
        run('Saving…', 'Limits saved. They apply from the next check.', 'Not saved', (list) => list.map((w) => (w.id === btn.dataset.flSave ? { ...w, maxPrice, maxHours, directOnly } : w)), 'Update flight limits');
      }
    });

    ui = { reload };
    return reload();
  }

  const api = {
    ALIASES, RESERVE, SPRINT_GAP_MIN, SLOW_GAP_HOURS, mount,
    expandAirports, cleanWatch, parseOffers, parseApifyItems, apifyPlace, summarise, fits, inLimits,
    series, cheapestEver, trend, advice, trendText,
    inSprint, sprintEndMs, dueNow, searchesAllowed, decideAlert, alertText, appendHistory, googleFlightsUrl,
    fmtMinutes, fmtDay, money, londonToday, seenRange, statusLine, tabHtml, watchCard, esc,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FlightWatch = api;
})(typeof window !== 'undefined' ? window : globalThis);
