import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, getSetting } from '../server/db.js';
import { upsertProperties, upsertBookings, addDays } from '../server/sync.js';
import { syncCalendar } from '../server/rates.js';
import { savePricingSettings, recommend, lastYearRates, seedEvents, listEvents, saveEvent, deleteEvent, autoPrice } from '../server/pricing.js';
import { rateGuard, guardStatus, guardNotices, fixReview, dismissReview } from '../server/rateguard.js';
import { collect, saveNotifySettings } from '../server/notify.js';

const TODAY = '2026-10-12';  // a Monday
const d = n => addDays(TODAY, n);

/** Beds24 calendar stand-in with inclusive ranges. */
class FakeCal {
  constructor() { this.days = new Map(); this.posts = []; this.reads = []; this.failFar = false; }
  set(from, to, v, roomId = 600) { for (let x = from; x <= to; x = addDays(x, 1)) this.days.set(`${roomId}|${x}`, { ...this.days.get(`${roomId}|${x}`), ...v }); }
  price(date, roomId = 600) { return this.days.get(`${roomId}|${date}`)?.price1 ?? null; }
  async getAll(path, q) {
    this.reads.push([q.startDate, q.endDate]);
    if (this.failFar && q.startDate > d(300)) throw new Error('date range too long');
    return q.roomId.map(roomId => ({ roomId, calendar: [...this.days.entries()].filter(([k]) => k.startsWith(roomId + '|'))
      .map(([k, v]) => ({ from: k.split('|')[1], to: k.split('|')[1], ...v })).filter(c => c.from >= q.startDate && c.from <= q.endDate) }));
  }
  async post(path, body) {
    this.posts.push(body);
    for (const { roomId, calendar } of body) for (const r of calendar) { const { from, to, ...v } = r; this.set(from, to, v, roomId); }
    return [{ success: true }];
  }
  get written() { return this.posts.flatMap(b => b.flatMap(x => x.calendar)); }
}

function setup(settings = {}, { events = false } = {}) {
  const db = openDb(':memory:');
  // Without the starter events, unless a test is about them (the guard itself keeps them rolling).
  if (events) seedEvents(db, TODAY); else setSetting(db, 'pricing_events_seeded', '1');
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  // Neutral rules: every ordinary night comes out at the base price.
  savePricingSettings(db, 600, { base: 200, dow: [0, 0, 0, 0, 0, 0, 0], season: Array(12).fill(0), lastMinuteDays: 0, farOutPct: 0,
    pacing: false, demand: false, gapPct: 0, rounding: 5, minStay: 2, ...settings });
  return db;
}
const night = (rec, date) => rec.nights.find(n => n.date === date);
const stay = (id, arrival, nights, price, extra = {}) => ({ id, propertyId: 500, roomId: 600, status: 'confirmed', arrival, departure: addDays(arrival, nights),
  firstName: 'Pat', lastName: 'Guest', price, bookingTime: addDays(arrival, -60) + 'T12:00:00Z', ...extra });
/** One day of the app: read the calendar the way a sync does, then run the guard. */
async function day(db, cal, today, opts = {}) {
  let calendarError = null;
  try { await syncCalendar(db, cal, today); } catch (e) { calendarError = e.message; }
  return rateGuard(db, cal, today, { now: Date.parse(today + 'T15:00:00Z'), calendarError, ...opts });
}

test('last year\'s rate: the same weekday a year back, from what a guest paid or what was listed, whichever is higher', () => {
  const db = setup();
  // Commencement weekend last year: Fri-Sun at $1,800 for three nights.
  upsertBookings(db, [stay(1, '2026-05-15', 3, 1800)]);
  db.prepare('INSERT INTO calendar_days(room_id,date,price) VALUES(600,?,?)').run('2026-05-15', 450);   // listed lower than paid
  db.prepare('INSERT INTO calendar_days(room_id,date,price) VALUES(600,?,?)').run('2026-05-20', 240);   // unsold, listed only
  const ly = lastYearRates(db, 600, '2027-05-10', 14);
  assert.deepEqual([...ly.keys()].sort(), ['2027-05-14', '2027-05-15', '2027-05-16', '2027-05-19']);
  assert.deepEqual(ly.get('2027-05-14'), { rate: 600, kind: 'booked', on: '2026-05-15', stay: ['2026-05-15', '2026-05-18'] });
  assert.equal(new Date('2027-05-14T00:00:00Z').getUTCDay(), 5, 'a Friday is compared with a Friday');
  assert.deepEqual(ly.get('2027-05-19'), { rate: 240, kind: 'listed', on: '2026-05-20' });
  // A cancelled stay, or an owner block with no price, is no evidence.
  upsertBookings(db, [stay(2, '2026-06-05', 2, 900, { status: 'cancelled' }), stay(3, '2026-06-12', 2, 0, { status: 'black' })]);
  assert.equal(lastYearRates(db, 600, '2027-06-01', 20).size, 0);
});

test('an imported Guesty total has the cleaning fee taken off before it counts as a nightly rate', () => {
  const db = setup();
  upsertBookings(db, [stay(1, '2026-05-15', 3, 1950)]);
  db.prepare("UPDATE bookings SET source = 'guesty' WHERE id = 1").run();
  assert.equal(lastYearRates(db, 600, '2027-05-14', 1).get('2027-05-14').rate, 650, 'fee not known: the total is all there is');
  setSetting(db, 'listing_cache_500', JSON.stringify({ rooms: [{ id: 600, cleaningFee: 150 }] }));
  assert.equal(lastYearRates(db, 600, '2027-05-14', 1).get('2027-05-14').rate, 600);
});

test('a night far ahead is never recommended below last year\'s rate; inside the release window the usual rules apply', () => {
  const db = setup();
  upsertBookings(db, [stay(1, '2026-05-15', 3, 1800), stay(2, '2025-11-06', 2, 800)]);
  const rec = recommend(db, 600, { days: 365, today: TODAY });
  const fri = night(rec, '2027-05-14');
  assert.equal(fri.price, 600);
  assert.deepEqual(fri.lastYear, { rate: 600, kind: 'booked', on: '2026-05-15', held: true });
  assert.match(fri.notes[0], /Held at the rate of the same night a year earlier: a guest paid \$600 a night for Fri, May 15, 2026\. Released 90 days before the night/);
  assert.equal(night(rec, '2027-05-17').price, 200, 'the Monday after is an ordinary night');
  // 2025-11-06 + 364 = 2026-11-05, 24 days out: last year's $400 is shown but not enforced.
  const soon = night(rec, '2026-11-05');
  assert.equal(soon.price, 200);
  assert.equal(soon.lastYear.held, false);
  // The owner's ceiling still wins, and switching the rule off removes the floor.
  savePricingSettings(db, 600, { max: 500 });
  const capped = night(recommend(db, 600, { days: 365, today: TODAY }), '2027-05-14');
  assert.equal(capped.price, 500);
  assert.match(capped.notes.join(' '), /Capped at your maximum of \$500/);
  savePricingSettings(db, 600, { max: null, lastYear: false });
  assert.equal(night(recommend(db, 600, { days: 365, today: TODAY }), '2027-05-14').price, 200);
  assert.throws(() => savePricingSettings(db, 600, { lastYearDays: 400 }), /between 0 and 365/);
  assert.throws(() => savePricingSettings(db, 600, { guardHorizon: 100 }), /between 365 and 730/);
});

test('yearly events roll forward: two years ahead, with the owner\'s own numbers, and never back after being deleted', () => {
  const db = openDb(':memory:');
  seedEvents(db, TODAY);
  const of = name => listEvents(db).filter(e => e.name === name).map(e => e.start_date.slice(0, 4));
  assert.deepEqual(of('UW Commencement weekend'), ['2027', '2028'], '2026\'s is past; 2028 is within two years');
  assert.deepEqual(of('Thanksgiving'), ['2026', '2027', '2028']);
  // The owner knows commencement is worth far more, renames nothing, and drops Frontier Days altogether.
  for (const e of listEvents(db).filter(e => e.name === 'UW Commencement weekend')) saveEvent(db, { ...e, pct: 200, min_stay: 3 });
  for (const e of listEvents(db).filter(e => /Frontier/.test(e.name))) deleteEvent(db, e.id);
  // One year's Labor Day is deleted; the event itself stays.
  deleteEvent(db, listEvents(db).find(e => e.name === 'Labor Day weekend' && e.start_date.startsWith('2028')).id);
  seedEvents(db, TODAY);
  assert.deepEqual(of('Labor Day weekend'), ['2027'], 'a deleted year is not added back');

  seedEvents(db, '2027-01-05');   // 2029 has come into view
  const c29 = listEvents(db).find(e => e.name === 'UW Commencement weekend' && e.start_date.startsWith('2029'));
  assert.deepEqual([c29.start_date, c29.end_date, c29.pct, c29.min_stay], ['2029-05-11', '2029-05-12', 200, 3]);
  assert.match(c29.source, /estimated/);
  assert.deepEqual(of('Labor Day weekend'), ['2027', '2029']);
  assert.deepEqual(of('Cheyenne Frontier Days (overflow)'), [], 'an event removed altogether stays removed');
  const n = listEvents(db).length;
  seedEvents(db, '2027-01-06');
  assert.equal(listEvents(db).length, n);
});

test('yearly events on an install from before they rolled: recognised by name and carried on', () => {
  const db = openDb(':memory:');
  // What the older version left: this year's and next year's rows, no series, no year marker.
  const add = db.prepare('INSERT INTO pricing_events(name,start_date,end_date,pct,min_stay,source) VALUES(?,?,?,?,?,?)');
  add.run('UW Commencement weekend', '2027-05-07', '2027-05-08', 120, 2, 'edited');
  add.run('Thanksgiving', '2026-11-25', '2026-11-28', 15, 2, 'holiday');
  add.run('Thanksgiving', '2027-11-24', '2027-11-27', 15, 2, 'holiday');
  add.run('Brewfest', '2027-06-04', '2027-06-05', 20, 2, 'added');
  setSetting(db, 'pricing_events_seeded', '1');
  seedEvents(db, TODAY);
  const ev = listEvents(db);
  const c28 = ev.find(e => e.name === 'UW Commencement weekend' && e.start_date.startsWith('2028'));
  assert.equal(c28.pct, 120, 'next year copies the owner\'s number');
  assert.equal(ev.filter(e => e.name === 'Thanksgiving').length, 3);
  assert.equal(ev.filter(e => e.name === 'Brewfest').length, 1, 'the owner\'s own events are theirs to repeat');
  assert.ok(!ev.some(e => e.name === 'Labor Day weekend'), 'events the owner no longer had are not brought back');
});

test('rate guard: nights coming into view are priced; nights already on sale are only listed for review', async () => {
  const db = setup({}, { events: true });
  const cal = new FakeCal();
  cal.set(d(0), d(365), { price1: 200, minStay: 2 });            // the owner's calendar: a flat price for the next year
  cal.set(d(400), d(420), { price1: 150, minStay: 1 });          // a leftover default further out
  upsertBookings(db, [
    stay(1, '2026-05-15', 3, 1800),                               // last year's commencement: $600 a night (inside the year)
    stay(2, addDays(d(410), -364), 2, 1000),                      // $500 a night a year before day 410-411
    stay(3, d(450), 2, 500),                                      // already booked far ahead
  ]);
  cal.set(d(460), d(460), { override: 'blackout' });

  const r = await day(db, cal, TODAY);
  assert.deepEqual(cal.reads.at(-2), [d(366), d(540)], 'the months beyond the ordinary sync are read first');
  assert.equal(r[0].applied, 175 - 3, 'every open night from day 366 to day 540 (two booked, one blocked)');
  // Inside the first year nothing was touched, however low.
  assert.equal(cal.price('2027-05-14'), 200);
  assert.ok(cal.written.every(c => c.from > d(365)));
  // Beyond it: an empty night gets the recommended price and minimum stay, a default price is raised, and last
  // year's rate and events count.
  assert.deepEqual(cal.days.get(`600|${d(370)}`), { price1: 200, minStay: 2 });
  assert.equal(cal.price(d(405)), 200, 'raised from the $150 default');
  assert.equal(cal.price(d(410)), 500, 'last year\'s rate');
  assert.equal(cal.days.get(`600|${d(410)}`).minStay, 2, 'and a longer minimum stay replaces a shorter one');
  const thanks = listEvents(db).find(e => e.name === 'Thanksgiving' && e.start_date.startsWith('2027'));
  assert.equal(cal.price(thanks.start_date), 230, 'an event that far out is priced as an event from the start');
  assert.equal(cal.price(d(450)), null, 'booked nights are left alone');
  assert.equal(cal.days.get(`600|${d(460)}`).price1, undefined, 'blocked nights too');
  assert.equal(db.prepare("SELECT summary FROM change_log ORDER BY id DESC").get().summary, 'Rate guard: 172 nights repriced');

  const st = guardStatus(db, 600, TODAY);
  assert.equal(st.on, true);
  assert.equal(st.through, d(540));
  assert.equal(st.acted.nights, 172);
  assert.equal(st.acted.raised.length, 21, 'the 21 nights that had the leftover default');
  // Review: the commencement nights sit below last year's rate. They are listed, not changed.
  assert.deepEqual(st.review.filter(x => x.kind === 'lastYear').map(x => [x.date, x.current, x.price]),
    [['2027-05-14', 200, 600], ['2027-05-15', 200, 600], ['2027-05-16', 200, 600]]);
  assert.ok(st.review.some(x => x.kind === 'event'), 'event nights priced as ordinary nights are listed too');
  assert.ok(!st.review.some(x => x.date < d(90) && x.kind !== 'missing'), 'close-in nights are everyday pricing, not the guard\'s');

  // The same day again: nothing more.
  const posts = cal.posts.length;
  assert.deepEqual(await day(db, cal, TODAY), []);
  assert.equal(cal.posts.length, posts);

  // Next morning one more night has come into view, with nothing set: it is priced, and only it.
  await day(db, cal, d(1));
  assert.equal(cal.posts.length, posts + 1);
  assert.deepEqual(cal.posts.at(-1), [{ roomId: 600, calendar: [{ from: d(541), to: d(541), price1: 200, minStay: 2 }] }]);
  assert.equal(guardStatus(db, 600, d(1)).through, d(541));
});

test('rate guard: the night that would have gone at a default price is caught the day it appears', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(540), { price1: 200, minStay: 2 });
  await day(db, cal, TODAY);                                         // everything in view is fine
  assert.equal(cal.posts.length, 0);
  // A year before day 542-543 a guest paid $650 a night; Beds24 opens those nights at its default.
  upsertBookings(db, [stay(1, addDays(d(542), -364), 2, 1300)]);
  cal.set(d(541), d(545), { price1: 180, minStay: 1 });
  for (let i = 1; i <= 3; i++) await day(db, cal, d(i));
  assert.deepEqual([d(541), d(542), d(543)].map(x => cal.price(x)), [200, 650, 650]);
  const n = guardNotices(db, d(3)).find(x => x.ref.startsWith('raised:'));
  assert.equal(n.push, true);
  assert.match(n.title, /Rate guard raised 1 newly opened night/);
  assert.match(n.message, /\$180 → \$650 \(\$650 paid a year earlier\)/);
  // The phone hears about it once.
  saveNotifySettings(db, { enabled: true }, Date.parse(TODAY + 'T00:00:00Z'));
  setSetting(db, 'beds24_refresh_token', 'x');
  const now = Date.parse(d(3) + 'T16:00:00Z');
  const sent = collect(db, now).filter(x => x.refs[0][0] === 'rateguard');
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /Rate guard raised/);
});

test('rate guard: a night that opens copies the price its year-earlier night holds now, even though that night is still to come', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(540), { price1: 200, minStay: 2 });
  await day(db, cal, TODAY);
  // The owner has next autumn's big weekend at $475. A year after it, two nights come into view at the default.
  cal.set(d(178), d(179), { price1: 475, minStay: 3 });
  cal.set(d(541), d(543), { price1: 180, minStay: 1 });
  await day(db, cal, d(1)); await day(db, cal, d(2)); await day(db, cal, d(3));
  assert.deepEqual([541, 542, 543].map(i => cal.price(d(i))), [200, 475, 475]);
  assert.equal(addDays(d(542), -364), d(178));
  const st = guardStatus(db, 600, d(3));
  assert.match(st.acted.raised[0].why, /\$475 listed a year earlier/);
  // Seen on the Pricing page as the reason for that night's price.
  const n = night(recommend(db, 600, { start: d(542), days: 1, today: d(3) }), d(542));
  assert.match(n.notes[0], /it is listed at \$475 for /);
});

test('rate guard: review can be raised in one go or dismissed, and a dismissed night returns only if its price goes up', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(540), { price1: 200, minStay: 2 });
  upsertBookings(db, [stay(1, '2026-05-15', 3, 1800), stay(2, '2026-08-21', 2, 900)]);
  await day(db, cal, TODAY);
  const dates = () => guardStatus(db, 600, TODAY).review.map(x => x.date);
  assert.deepEqual(dates(), ['2027-05-14', '2027-05-15', '2027-05-16', '2027-08-20', '2027-08-21']);
  const dash = guardNotices(db, TODAY).find(n => n.dashboard);
  assert.equal(dash.title, '5 nights priced below the same night a year earlier');
  assert.match(dash.message, /May 14, 2027 to May 16, 2027: \$200 → \$600/);
  // The phone is told once about what is new on the list, not every day it stays there.
  const push = guardNotices(db, TODAY).filter(n => n.push);
  assert.equal(push.length, 1);
  await day(db, cal, d(1)); await day(db, cal, d(2));
  assert.equal(guardNotices(db, d(2)).filter(n => n.push).length, 0);
  assert.equal(guardNotices(db, d(2)).filter(n => n.dashboard).length, 1);

  dismissReview(db, 600, TODAY);
  assert.deepEqual(dates(), []);
  assert.equal(guardNotices(db, TODAY).length, 0);
  // A new event over two of those nights makes them worth another look; the rest stay dismissed.
  saveEvent(db, { name: 'Rodeo finals', start_date: '2027-08-20', end_date: '2027-08-21', pct: 150 });
  assert.deepEqual(dates(), ['2027-08-20', '2027-08-21']);
  await syncCalendar(db, cal, TODAY);
  const r = await fixReview(db, cal, 600, TODAY);
  assert.equal(r.applied, 2);
  assert.equal(cal.price('2027-08-20'), 500);
  assert.equal(cal.price('2027-05-14'), 200, 'dismissed nights are left as the owner had them');
  assert.deepEqual(dates(), []);
  assert.equal(db.prepare('SELECT summary FROM change_log ORDER BY id DESC').get().summary, 'Rate guard (reviewed): 2 nights repriced');
});

test('rate guard: nights with no price inside the first year are listed whatever their distance', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(20), { price1: 200, minStay: 2 });
  cal.set(d(25), d(540), { price1: 200, minStay: 2 });
  await day(db, cal, TODAY);
  const st = guardStatus(db, 600, TODAY);
  assert.deepEqual(st.review.map(x => [x.date, x.kind]), [21, 22, 23, 24].map(i => [d(i), 'missing']));
  assert.deepEqual(st.counts, { missing: 4 });
  assert.equal(guardNotices(db, TODAY).find(n => n.dashboard).title, '4 open nights with no price');
});

test('rate guard: says so when it cannot run, and never acts on a calendar it could not read', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(365), { price1: 200, minStay: 2 });
  // A read-only invite code.
  cal.canWriteInventory = false;
  await assert.rejects(day(db, cal, TODAY), /can't change prices/);
  assert.match(guardStatus(db, 600, TODAY).error, /write access to Inventory/);
  const n = guardNotices(db, TODAY).find(x => x.level === 'bad');
  assert.ok(n.push && n.dashboard);
  assert.equal(cal.posts.length, 0);
  // Fixed: it runs at the next try and the error goes.
  cal.canWriteInventory = true;
  await day(db, cal, TODAY, { now: Date.parse(TODAY + 'T19:00:00Z') });
  assert.equal(guardStatus(db, 600, TODAY).error, null);
  assert.ok(cal.posts.length > 0);

  // The day's calendar read failed: nothing is changed on yesterday's picture.
  const posts = cal.posts.length;
  await assert.rejects(rateGuard(db, cal, d(1), { now: Date.parse(d(1) + 'T15:00:00Z'), calendarError: 'Beds24 500' }), /calendar couldn't be read from Beds24 \(Beds24 500\)/);
  assert.equal(cal.posts.length, posts);
  await day(db, cal, d(1));
  assert.equal(guardStatus(db, 600, d(1)).error, null);
  assert.equal(guardStatus(db, 600, d(1)).through, d(541));
});

test('rate guard: if Beds24 will not give more than a year, the year it has is still guarded, and the page says so', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(365), { price1: 200, minStay: 2 });
  cal.failFar = true;
  await day(db, cal, TODAY);
  let st = guardStatus(db, 600, TODAY);
  assert.equal(st.through, d(365));
  assert.match(st.farError, /date range too long/);
  assert.equal(cal.posts.length, 0);
  await day(db, cal, d(1));
  assert.deepEqual(cal.posts.at(-1), [{ roomId: 600, calendar: [{ from: d(366), to: d(366), price1: 200, minStay: 2 }] }]);
});

test('rate guard: off without a base price or when switched off; auto-pricing respects last year\'s rate too', async () => {
  const db = setup();
  const cal = new FakeCal();
  cal.set(d(0), d(365), { price1: 200, minStay: 2 });
  savePricingSettings(db, 600, { guard: false });
  assert.deepEqual(await day(db, cal, TODAY), []);
  assert.equal(guardStatus(db, 600, TODAY).on, false);
  assert.equal(cal.posts.length, 0);
  assert.equal(getSetting(db, 'rate_guard_600'), null);

  // Auto-pricing over the whole year: the commencement nights go up to last year's rate (a quarter a day at most).
  upsertBookings(db, [stay(1, '2026-05-15', 3, 1800)]);
  savePricingSettings(db, 600, { auto: true, autoHorizon: 365, autoMaxChangePct: 100 });
  await autoPrice(db, cal, TODAY);
  assert.equal(cal.price('2027-05-15'), 400, 'capped at +100% today');
  await syncCalendar(db, cal, d(1));
  await autoPrice(db, cal, d(1));
  assert.equal(cal.price('2027-05-15'), 600);
  assert.equal(cal.price('2027-05-18'), 200);
});
