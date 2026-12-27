// Rate guard: no night becomes bookable at a leftover default price.
//
// Booking calendars roll: every day one more night comes into the window guests can book. If nobody has priced that
// night, Beds24 (or the channel) falls back to whatever default it holds, and a graduation weekend can be gone at a
// Tuesday-in-February price before anyone looks. So once a day the guard looks further ahead than any channel sells
// (18 months by default) and gives every night that has newly come into its view the Pricing page's price, which is
// never below the rate of the same night a year earlier (see lastYearRates in pricing.js). It only fills in or raises.
//
// Nights that were already in view when the guard first ran are the owner's own prices: those are never changed
// automatically, only listed for review, with one button to raise them.
import { getSetting, setSetting } from './db.js';
import { addDays, diffDays } from './sync.js';
import { syncCalendar } from './rates.js';
import { pricingSettings, recommend, applyNightly, seedEvents } from './pricing.js';

const TOLERANCE = 0.05;        // a price within 5% of the recommendation is left alone
const RETRY = 3 * 3600e3;      // a failed run waits this long (a sync happens every few minutes)
const BEDS24_WINDOW = 365;     // how far ahead the ordinary calendar sync reads, and Beds24 sells by default

const state = (db, id) => { try { return JSON.parse(getSetting(db, `rate_guard_${id}`) || '{}') || {}; } catch { return {}; } };
const save = (db, id, st) => setSetting(db, `rate_guard_${id}`, JSON.stringify(st));
const short = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const usd = n => '$' + Math.round(n).toLocaleString('en-US');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** What is wrong with the price Beds24 holds for an open night, or null when it is fine. */
function shortfall(n, s) {
  if (n.booked || n.blocked) return null;
  if (!(n.current > 0)) return { kind: 'missing', why: 'No price in Beds24' };
  if (n.price - n.current < Math.max(s.rounding || 1, n.price * TOLERANCE)) return null;
  if (n.lastYear?.held) return { kind: 'lastYear', why: `${usd(n.lastYear.rate)} ${n.lastYear.kind === 'booked' ? 'paid' : 'listed'} a year earlier` };
  if (n.event) return { kind: 'event', why: n.event };
  return { kind: 'low', why: 'Below the recommended price' };
}

/** The Beds24 change that fixes a night: the recommended price, and its minimum stay when that is longer. */
const fix = n => ({ date: n.date, price: n.price, ...(!(n.currentMinStay >= n.minStay) && { minStay: n.minStay }), before: n.current });

/**
 * Nights already in the guard's view for the owner to look at: no price at all, or a price below the same night a
 * year earlier or below an event's. (A price that is merely under the formula's is everyday pricing: the Pricing
 * page's "Apply to Beds24" covers it.)
 */
function reviewList(rec, st, s, today) {
  const ack = st.ack || {};
  return rec.nights.filter(n => !st.through || n.date <= st.through).flatMap(n => {
    const p = shortfall(n, s);
    // Close in, the usual rules (last-minute, gap nights) are in charge.
    if (!p || p.kind === 'low' || (p.kind !== 'missing' && diffDays(today, n.date) < Math.max(s.lastYearDays, 30))) return [];
    // Dismissed once: it comes back only if the recommendation has since gone up (a new event, say).
    if (ack[n.date] != null && n.price <= ack[n.date] * (1 + TOLERANCE)) return [];
    return [{ date: n.date, current: n.current, price: n.price, minStay: n.minStay, kind: p.kind, why: p.why, night: n }];
  });
}

const guarded = db => db.prepare('SELECT id, name FROM rooms WHERE id > 0').all()
  .map(r => ({ ...r, s: pricingSettings(db, r.id) })).filter(r => r.s.base && r.s.guard);

/**
 * Once a day per room: price every night that has newly come into view. `calendarError` is why this sync's calendar
 * read failed, if it did (a stale calendar is never acted on). Throws a summary after trying every room; each room's
 * own outcome is kept for the Pricing page and the phone (see guardStatus and guardNotices).
 */
export async function rateGuard(db, client, today, { now = Date.now(), calendarError = null } = {}) {
  try { seedEvents(db, today); } catch (e) { console.error('rolling events forward failed:', e.message); }
  const rooms = guarded(db), results = [], errors = [];
  const due = rooms.filter(r => { const st = state(db, r.id); return st.day !== today && !(st.retryAt > now); });
  if (!due.length) {
    for (const r of rooms) { const st = state(db, r.id); if (st.error) errors.push(`${r.name}: ${st.error}`); }
    if (errors.length) throw new Error(`Rate guard: ${errors.join('; ')}`);
    return results;
  }
  const fail = (r, message, wait = RETRY) => {
    save(db, r.id, { ...state(db, r.id), error: message, errorDay: today, retryAt: now + wait });
    errors.push(`${r.name}: ${message}`);
  };
  if (client?.canWriteInventory === false) {
    for (const r of due) fail(r, 'The Beds24 invite code can\'t change prices, so newly opened nights are not being priced. Create one with write access to Inventory and paste it in Settings.');
    throw new Error(`Rate guard: ${errors.join('; ')}`);
  }
  if (calendarError) {
    for (const r of due) fail(r, `The calendar couldn't be read from Beds24 (${calendarError}).`, 0);
    throw new Error(`Rate guard: ${errors.join('; ')}`);
  }
  // Beyond the ordinary sync's 12 months, read once for all rooms. If Beds24 won't give that range, the guard still
  // covers the 12 months it has, and says so.
  const far = Math.max(...due.map(r => r.s.guardHorizon));
  let farError = null;
  if (far > BEDS24_WINDOW) {
    try { await syncCalendar(db, client, addDays(today, BEDS24_WINDOW + 1), addDays(today, far)); }
    catch (e) { farError = e.message; }
  }
  for (const r of due) {
    const st = state(db, r.id);
    try {
      const horizon = farError ? BEDS24_WINDOW : r.s.guardHorizon, end = addDays(today, horizon);
      // The first run draws the line at what Beds24 sells by default: nights up to there are the owner's prices.
      const through = st.through || addDays(today, BEDS24_WINDOW);
      const rec = recommend(db, r.id, { days: horizon + 1, today });
      const fresh = rec.nights.filter(n => n.date > through).map(n => ({ n, p: shortfall(n, r.s) })).filter(x => x.p);
      const out = fresh.length ? await applyNightly(db, client, r.id, fresh.map(x => fix(x.n)), { label: 'Rate guard', today }) : { applied: 0, warnings: [] };
      const acted = fresh.length ? {
        day: today, nights: out.applied, from: fresh[0].n.date, to: fresh.at(-1).n.date, warnings: out.warnings,
        filled: fresh.filter(x => x.p.kind === 'missing').length,
        // A real price was sitting there, lower than it should be: the biggest catches first.
        raised: fresh.filter(x => x.p.kind !== 'missing').sort((a, b) => (b.n.price - b.n.current) - (a.n.price - a.n.current)).slice(0, 40).map(x => ({ date: x.n.date, from: x.n.current, to: x.n.price, why: x.p.why, kind: x.p.kind })),
      } : st.acted;
      const ack = Object.fromEntries(Object.entries(st.ack || {}).filter(([d]) => d >= today));
      // The nights already in view that are new on the review list since the last run are worth one message to the phone.
      const flagged = reviewList(rec, { ...st, through }, r.s, today).map(x => x.date);
      const news = flagged.filter(d => !(st.flagged || []).includes(d));
      save(db, r.id, { through: end > through ? end : through, day: today, at: new Date(now).toISOString(), acted, ack,
        flagged, flaggedNew: news.length ? { day: today, dates: news } : st.flaggedNew,
        farError: farError && r.s.guardHorizon > BEDS24_WINDOW ? farError : null });
      results.push({ roomId: r.id, applied: out.applied, warnings: out.warnings });
    } catch (e) { fail(r, e.message); }
  }
  if (errors.length) throw new Error(`Rate guard: ${errors.join('; ')}`);
  return results;
}

/** For the Pricing page: whether the guard is on, what it last did, and the nights waiting for review. */
export function guardStatus(db, roomId, today) {
  const s = pricingSettings(db, roomId), st = state(db, roomId);
  const base = { on: !!(s.base && s.guard), needsBase: !s.base, horizon: s.guardHorizon, through: st.through || null, lastRun: st.at || null,
    acted: st.acted || null, error: st.error || null, farError: st.farError || null, review: [], counts: {} };
  if (!base.on) return base;
  const days = (st.through ? Math.max(diffDays(today, st.through), 0) : BEDS24_WINDOW) + 1;
  const review = reviewList(recommend(db, roomId, { days, today }), st, s, today);
  const counts = {};
  for (const r of review) counts[r.kind] = (counts[r.kind] || 0) + 1;
  return { ...base, counts, review: review.map(({ night, ...r }) => r) };
}

/** Raise (or fill in) every night on the review list. Recalculated here, never taken from the browser. */
export async function fixReview(db, client, roomId, today) {
  const s = pricingSettings(db, roomId), st = state(db, roomId);
  if (!s.base) throw Object.assign(new Error('Set a base price first.'), { status: 400 });
  const days = (st.through ? Math.max(diffDays(today, st.through), 0) : BEDS24_WINDOW) + 1;
  const review = reviewList(recommend(db, roomId, { days, today }), st, s, today);
  return applyNightly(db, client, roomId, review.map(r => fix(r.night)), { label: 'Rate guard (reviewed)', today });
}

/** Leave the nights on the review list as they are, and stop listing them. */
export function dismissReview(db, roomId, today) {
  const s = pricingSettings(db, roomId), st = state(db, roomId);
  const days = (st.through ? Math.max(diffDays(today, st.through), 0) : BEDS24_WINDOW) + 1;
  const ack = { ...(st.ack || {}) };
  for (const r of s.base ? reviewList(recommend(db, roomId, { days, today }), st, s, today) : []) ack[r.date] = r.price;
  save(db, roomId, { ...st, ack });
  return { dismissed: Object.keys(ack).length };
}

/** A short list like "May 14, 2027 ($185 → $450)", grouped where nights run together. */
function describe(items, max = 4) {
  const runs = [];
  for (const i of items) {
    const last = runs.at(-1);
    if (last && addDays(last.to, 1) === i.date && last.price === i.price && last.current === i.current) last.to = i.date;
    else runs.push({ from: i.date, to: i.date, price: i.price, current: i.current, why: i.why });
  }
  return runs.slice(0, max).map(r => `${short(r.from)}${r.to !== r.from ? ` to ${short(r.to)}` : ''}: ${r.current > 0 ? `${usd(r.current)} → ` : 'no price → '}${usd(r.price)}${r.why ? ` (${r.why})` : ''}`)
    .join('\n') + (runs.length > max ? `\n…and more` : '');
}

/**
 * What the owner should hear about: a guard that can't run, a default price it caught on a newly opened night, and
 * nights in view that sit below the year-before rate or an event's price (or have no price). `dashboard` ones are shown
 * for as long as they are true; `push` ones go to the phone once (their `ref` changes only when there is news).
 */
export function guardNotices(db, today) {
  const out = [];
  for (const r of guarded(db)) {
    const st = state(db, r.id), s = r.s;
    if (st.error) out.push({ ref: `error:${r.id}:${today}`, roomId: r.id, level: 'bad', push: true, dashboard: true, title: `Rate guard isn't running for ${r.name}`, message: st.error });
    // A default price caught on a night with a reason to cost more. (Topping up an ordinary night is routine: no message.)
    const caught = st.acted?.day && diffDays(st.acted.day, today) <= 1 ? (st.acted.raised || []).filter(x => x.kind !== 'low').sort((a, b) => a.date.localeCompare(b.date)) : [];
    if (caught.length) {
      out.push({ ref: `raised:${r.id}:${st.acted.day}`, roomId: r.id, level: 'info', push: true,
        title: `Rate guard raised ${plural(caught.length, 'newly opened night')}`,
        message: `These came into the booking window priced too low at ${r.name}:\n${describe(caught.map(x => ({ date: x.date, price: x.to, current: x.from, why: x.why })))}` });
    }
    const days = (st.through ? Math.max(diffDays(today, st.through), 0) : BEDS24_WINDOW) + 1;
    const review = reviewList(recommend(db, r.id, { days, today }), st, s, today);
    // One kind of problem is named outright; a mix is counted by kind, so the headline matches the nights listed under it.
    const titled = list => {
      const n = k => list.filter(x => x.kind === k).length, ly = n('lastYear'), ev = n('event'), miss = n('missing');
      if (ly === list.length) return `${plural(ly, 'night')} priced below the same night a year earlier`;
      if (ev === list.length) return `${plural(ev, 'night')} priced below an event's rate`;
      if (miss === list.length) return `${plural(miss, 'open night')} with no price`;
      return `${plural(list.length, 'night')} to check: ${[ly && `${ly} below the same night a year earlier`, ev && `${ev} below an event's rate`, miss && `${miss} with no price`].filter(Boolean).join(', ')}`;
    };
    if (review.length) out.push({ ref: `review:${r.id}`, roomId: r.id, level: 'warn', dashboard: true, count: review.length, title: titled(review), message: `${r.name}: ${describe(review, 3).replace(/\n/g, '; ')}` });
    const news = st.flaggedNew && diffDays(st.flaggedNew.day, today) <= 1 ? review.filter(x => st.flaggedNew.dates.includes(x.date)) : [];
    if (news.length) out.push({ ref: `review:${r.id}:${st.flaggedNew.day}`, roomId: r.id, level: 'warn', push: true, count: news.length, title: titled(news),
      message: `${r.name}:\n${describe(news)}\nOpen Pricing to raise them or leave them.` });
  }
  return out;
}
