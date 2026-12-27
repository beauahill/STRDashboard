import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getSetting, setSetting } from '../server/db.js';
import { Beds24Client } from '../server/beds24.js';
import { syncBeds24, reconcileDeleted, upsertProperties, addDays } from '../server/sync.js';
import { summary } from '../server/stats.js';
import { availability } from '../server/site.js';
import { DOOR_DEFAULTS, localToday } from '../server/doors.js';

const today = localToday(DOOR_DEFAULTS.tz);
const day = n => addDays(today, n);
const LONG_AGO = '2026-01-01 00:00:00';   // Beds24-style modifiedTime: untouched since well before any sync
const HOUR = 3600000;

/** Beds24 v2 behind a fetch() stand-in: bookings honour modifiedFrom/departureFrom, and any route can be overridden. */
function fakeBeds24() {
  const f = { bookings: [], calls: [], override: {} };
  f.json = (body, status = 200, type = 'application/json') => ({ ok: status < 400, status, headers: { get: () => type },
    json: async () => { if (type !== 'application/json') throw new SyntaxError('Unexpected token <'); return body; } });
  f.fetchImpl = async (url, opts = {}) => {
    const u = new URL(url), path = u.pathname.replace(/^.*\/api\/v2/, ''), q = u.searchParams;
    f.calls.push({ path, q: Object.fromEntries([...new Set(q.keys())].map(k => [k, q.getAll(k)])), signal: opts.signal });
    const r = f.override[path]?.(u, opts);
    if (r) return r;
    if (path === '/authentication/setup') return f.json({ token: 't-' + opts.headers.code, refreshToken: 'r-' + opts.headers.code, expiresIn: 86400 });
    if (path === '/authentication/token') return f.json({ token: 't-refreshed', expiresIn: 86400 });
    if (path === '/authentication/details') return f.json({ token: { scopes: ['all:bookings', 'all:properties'] } });
    if (path === '/properties') return f.json({ success: true, data: [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }], pages: {} });
    if (path === '/bookings') {
      const from = (q.get('modifiedFrom') || '').replace('T', ' '), dep = q.get('departureFrom') || '';
      // The spec's wording: "By default only upcoming bookings will be returned", and departureFrom is "departure date
      // after this" (f.exclusive reads that strictly). f.today switches the first on.
      const upcoming = b => !f.today || q.has('departureFrom') || b.departure >= f.today;
      return f.json({ success: true, data: f.bookings.filter(b => b.modifiedTime >= from && upcoming(b) && (f.exclusive ? b.departure > dep : b.departure >= dep)), pages: {} });
    }
    return f.json({ success: false, error: 'not found ' + path }, 404);
  };
  f.stay = (id, arrival, departure, over = {}) => ({ id, propertyId: 500, roomId: 600, status: 'confirmed', channel: 'airbnb', arrival, departure,
    price: 300, firstName: 'Guest ' + id, modifiedTime: LONG_AGO, ...over });
  return f;
}

const status = (db, id) => db.prepare('SELECT status FROM bookings WHERE id = ?').get(id)?.status;
const stale = db => setSetting(db, 'last_full_check', new Date(Date.now() - 25 * HOUR).toISOString());
async function connected(f) {
  const db = openDb(':memory:');
  const client = new Beds24Client(db, f.fetchImpl);
  await client.connect('x');
  return { db, client };
}

test('a 200 that is not the expected JSON fails the sync instead of passing as "nothing changed"', async () => {
  const cases = [
    ['HTML body', f => f.json('<html>maintenance</html>', 200, 'text/html'), /instead of JSON/],
    ['success:false', f => f.json({ success: false, code: 1001, error: 'Invalid token' }), /Invalid token/],
    ['no data list', f => f.json({ success: true }), /no data list/],
  ];
  for (const [name, reply, re] of cases) {
    const f = fakeBeds24();
    f.bookings.push(f.stay(1, day(3), day(5)));
    const { db, client } = await connected(f);
    f.override['/bookings'] = () => reply(f);
    await assert.rejects(syncBeds24(db, client), re, name);
    assert.equal(getSetting(db, 'last_sync'), null, `${name}: the watermark must not move`);
    assert.equal(status(db, 1), undefined, `${name}: nothing stored`);
  }
});

test('a Beds24 that never answers is given up on after the timeout', async () => {
  const db = openDb(':memory:');
  const hang = (url, opts) => new Promise((_, reject) => {
    const alive = setTimeout(() => {}, 10000);   // a real socket would keep the loop alive; here something must
    opts.signal.addEventListener('abort', () => { clearTimeout(alive); reject(opts.signal.reason); });
  });
  const client = new Beds24Client(db, hang, { timeoutMs: 50 });
  await assert.rejects(client.connect('x'), /didn't answer within/);
  setSetting(db, 'beds24_refresh_token', 'r');
  await assert.rejects(client.get('/properties'), /didn't answer within/);

  const f = fakeBeds24();
  const { client: ok } = await connected(f);
  await ok.get('/properties');
  assert.ok(f.calls.length >= 3 && f.calls.every(c => c.signal instanceof AbortSignal), 'every request has a deadline');
});

test('calls before connecting are refused with a 400, not a crash', async () => {
  const client = new Beds24Client(openDb(':memory:'), fakeBeds24().fetchImpl);
  await assert.rejects(client.get('/properties'), e => e.status === 400 && /Not connected/.test(e.message));
});

test('reconnecting starts over with a full sync', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, day(3), day(5)));
  const { db, client } = await connected(f);
  await syncBeds24(db, client);
  await syncBeds24(db, client);
  assert.ok(f.calls.filter(c => c.path === '/bookings').at(-1).q.modifiedFrom, 'the second sync is incremental');
  setSetting(db, 'messages_synced', '1');
  client.disconnect();
  await client.connect('second');
  for (const k of ['last_sync', 'messages_synced', 'last_full_check']) assert.equal(getSetting(db, k), null, k);
  f.calls.length = 0;
  await syncBeds24(db, client);
  const q = f.calls.find(c => c.path === '/bookings').q;
  assert.ok(q.departureFrom && !q.modifiedFrom, 'a full fetch, so the new connection\'s bookings are all loaded');
});

test('a booking deleted in Beds24 is marked deleted by the daily check and stops counting', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, day(5), day(8), { price: 900 }), f.stay(2, day(12), day(14), { price: 400 }));
  const { db, client } = await connected(f);
  await syncBeds24(db, client);
  assert.ok(getSetting(db, 'last_full_check'), 'the first sync counts as a full check');
  f.bookings.shift();   // deleted in Beds24: never modified again, so no incremental sync hears of it
  await syncBeds24(db, client);
  assert.equal(status(db, 1), 'confirmed', 'between daily checks nothing changes');
  stale(db);
  const r = await syncBeds24(db, client);
  assert.equal(r.deleted, 1);
  assert.equal(status(db, 1), 'deleted');
  assert.equal(status(db, 2), 'confirmed');
  assert.ok(f.calls.filter(c => c.path === '/bookings').at(-1).q.departureFrom, 'the check asks by departure date');
  assert.ok(Date.parse(getSetting(db, 'last_full_check')) > Date.now() - 60000, 'and is not repeated until tomorrow');

  for (let i = 0; i < 20; i++) db.prepare("INSERT INTO calendar_days(room_id,date,price,override) VALUES(600,?,200,'none')").run(day(i));
  const open = availability(db, 500, { days: 20 }).filter(n => n.open).map(n => n.date);
  assert.ok([day(5), day(6), day(7)].every(d => open.includes(d)), 'the freed nights are for sale again');
  assert.ok(!open.includes(day(12)), 'the remaining stay still takes its nights');
  const s = summary(db, day(0));
  assert.deepEqual(s.upcoming.map(b => b.id), [2]);
  assert.equal(s.next30.revenue, 400);
});

test('the daily check leaves everything alone when Beds24 answers with an empty list or an error', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, day(5), day(8)));
  const { db, client } = await connected(f);
  await syncBeds24(db, client);
  const check = u => u.searchParams.get('departureFrom') && !u.searchParams.get('modifiedFrom');
  stale(db);
  f.override['/bookings'] = u => (check(u) ? f.json({ success: true, data: [], pages: {} }) : null);
  await syncBeds24(db, client);
  assert.equal(status(db, 1), 'confirmed', 'an empty answer with stays on file is a hiccup, not a mass deletion');
  assert.ok(Date.parse(getSetting(db, 'last_full_check')) < Date.now() - 24 * HOUR, 'so the check is tried again next sync');
  f.override['/bookings'] = u => (check(u) ? f.json({ success: false, error: 'Something went wrong' }, 500) : null);
  const before = getSetting(db, 'last_sync');
  await assert.rejects(syncBeds24(db, client), /Something went wrong/);
  assert.equal(status(db, 1), 'confirmed');
  assert.equal(getSetting(db, 'last_sync'), before, 'a failed sync keeps its watermark');
});

// The tests below run on a fixed clock: every date is relative to NOW, never to the day the suite runs.
const NOW = Date.parse('2026-12-16T18:00:00Z'), TODAY = '2026-12-16';
const on = n => addDays(TODAY, n);
const at = ms => new Date(ms).toISOString();
const quiet = async fn => {   // skipped rows are logged; keep the log out of the test output and hand it back
  const real = console.error, lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { console.error = real; }
  return lines;
};

test('the daily check keeps a stay that checked out exactly 30 days ago, however Beds24 reads departureFrom', async () => {
  for (const exclusive of [false, true]) {
    const f = fakeBeds24();
    f.exclusive = exclusive;
    f.bookings.push(f.stay(1, on(-33), on(-30), { price: 900 }), f.stay(2, on(-2), on(2)), f.stay(3, on(-20), on(-17)));
    const { db, client } = await connected(f);
    await syncBeds24(db, client, { now: NOW });
    const r = await syncBeds24(db, client, { now: NOW + 25 * HOUR });
    assert.equal(r.deleted, 0, `exclusive=${exclusive}`);
    assert.equal(status(db, 1), 'confirmed', `exclusive=${exclusive}: a 30-day-old checkout is not a deletion`);
    f.bookings.pop();   // really deleted in Beds24
    assert.equal((await syncBeds24(db, client, { now: NOW + 50 * HOUR })).deleted, 1);
    assert.deepEqual([1, 2, 3].map(id => status(db, id)), ['confirmed', 'confirmed', 'deleted']);
  }
});

test('a booking marked deleted that Beds24 still lists is restored by the next check', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, on(-12), on(-9), { price: 900 }), f.stay(2, on(3), on(5)));
  const { db, client } = await connected(f);
  await syncBeds24(db, client, { now: NOW });
  db.prepare("UPDATE bookings SET status = 'deleted' WHERE id = 1").run();
  assert.equal(summary(db, TODAY).last30.revenue, 0);
  const r = await reconcileDeleted(db, client, TODAY);
  assert.deepEqual(r, { deleted: 0, restored: 1, skipped: false });
  assert.equal(status(db, 1), 'confirmed');
  assert.equal(summary(db, TODAY).last30.revenue, 900, 'and counts again');
  f.bookings.shift();
  db.prepare("UPDATE bookings SET status = 'deleted' WHERE id = 1").run();
  await reconcileDeleted(db, client, TODAY);
  assert.equal(status(db, 1), 'deleted', 'one Beds24 no longer lists stays deleted');
});

test('stays an earlier version marked deleted when their checkout turned 30 days old come back too', async () => {
  for (const exclusive of [false, true]) {
    const f = fakeBeds24();
    f.exclusive = exclusive;
    f.bookings.push(f.stay(1, on(-75), on(-70), { price: 700 }), f.stay(2, on(-44), on(-40)), f.stay(3, on(3), on(5)));
    const { db, client } = await connected(f);
    await syncBeds24(db, client, { now: NOW });
    db.prepare("UPDATE bookings SET status = 'deleted' WHERE id IN (1, 2)").run();
    f.calls.length = 0;
    const r = await syncBeds24(db, client, { now: NOW + 25 * HOUR });
    assert.deepEqual([1, 2, 3].map(id => status(db, id)), ['confirmed', 'confirmed', 'confirmed'], `exclusive=${exclusive}`);
    assert.equal(r.deleted, 0);
    const asked = f.calls.filter(c => c.path === '/bookings').at(-1).q.departureFrom[0];
    assert.equal(asked, on(-71), 'the check reaches back to the day before the oldest of them left');
  }
});

test('incremental syncs ask a year back by departure, so changes to past and in-house stays arrive', async () => {
  const f = fakeBeds24();
  f.today = TODAY;
  f.bookings.push(f.stay(1, on(-5), on(-2), { price: 600 }), f.stay(2, on(-1), on(3)));
  const { db, client } = await connected(f);
  await syncBeds24(db, client, { now: NOW });
  // Refunded after checkout: modified an hour after the last sync, departure in the past.
  Object.assign(f.bookings[0], { price: 450, modifiedTime: at(NOW + HOUR).slice(0, 19).replace('T', ' ') });
  f.calls.length = 0;
  await syncBeds24(db, client, { now: NOW + 2 * HOUR });
  const q = f.calls.find(c => c.path === '/bookings').q;
  assert.deepEqual(q.departureFrom, [on(-365)]);
  assert.deepEqual(q.modifiedFrom, [at(NOW - 24 * HOUR).slice(0, 19)], 'a day behind the last sync, whichever time zone Beds24 reads it in');
  assert.equal(db.prepare('SELECT price FROM bookings WHERE id = 1').get().price, 450);
});

test('the sync watermark is the time the sync started, not when it finished', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, on(3), on(5)));
  const { db, client } = await connected(f);
  const r = await syncBeds24(db, client, { now: NOW });
  assert.equal(getSetting(db, 'last_sync'), at(NOW));
  assert.equal(r.at, at(NOW));
  assert.equal(getSetting(db, 'last_full_check'), at(NOW));
});

test('one booking that cannot be stored is skipped and logged; the rest of the batch and the watermark go through', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, on(3), on(5)), f.stay(2, '0000-00-00', on(9)), f.stay(3, on(10), on(12), { email: { odd: true } }), f.stay(4, on(14), on(16)));
  const { db, client } = await connected(f);
  let r;
  const log = await quiet(async () => { r = await syncBeds24(db, client, { now: NOW }); });
  assert.equal(r.skipped, 2);
  assert.deepEqual(db.prepare('SELECT id FROM bookings ORDER BY id').all().map(b => b.id), [1, 4]);
  assert.equal(getSetting(db, 'last_sync'), at(NOW), 'the sync is not stuck behind the bad rows');
  assert.ok(log.some(l => /booking 2 skipped/.test(l)) && log.some(l => /booking 3 skipped/.test(l)), log.join('|'));
});

test('one property or room that cannot be stored does not stop the others, or retire a room Beds24 still lists', async () => {
  const db = openDb(':memory:');
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  const log = await quiet(() => upsertProperties(db, [
    { id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: null, qty: 1 }, { id: 601, name: 'Studio', qty: 1 }] },
    { id: 501, name: null, roomTypes: [{ id: 610, name: 'Cabin', qty: 1 }] }]));
  assert.deepEqual(db.prepare('SELECT id, name, qty FROM rooms ORDER BY id').all().map(r => ({ ...r })),
    [{ id: 600, name: 'Whole house', qty: 1 }, { id: 601, name: 'Studio', qty: 1 }]);
  assert.equal(log.length, 2, log.join('|'));
});

test('a sync the owner asks for checks for deleted bookings straight away', async () => {
  const f = fakeBeds24();
  f.bookings.push(f.stay(1, on(5), on(8)), f.stay(2, on(12), on(14)));
  const { db, client } = await connected(f);
  await syncBeds24(db, client, { now: NOW });
  f.bookings.shift();
  assert.equal((await syncBeds24(db, client, { now: NOW + HOUR })).deleted, 0, 'the timed sync waits for the daily check');
  assert.equal((await syncBeds24(db, client, { now: NOW + 2 * HOUR, check: true })).deleted, 1);
  assert.equal(status(db, 1), 'deleted');
});

test('callers that find the token expired at the same moment share one refresh', async () => {
  const f = fakeBeds24();
  const { db, client } = await connected(f);
  setSetting(db, 'beds24_token_exp', 1);   // long expired
  f.calls.length = 0;
  f.override['/authentication/token'] = () => new Promise(r => setTimeout(() => r(f.json({ token: 't-refreshed', expiresIn: 86400 })), 20));
  await Promise.all([1, 2, 3, 4].map(() => client.get('/properties')));
  assert.equal(f.calls.filter(c => c.path === '/authentication/token').length, 1);
  assert.equal(getSetting(db, 'beds24_token'), 't-refreshed');
  setSetting(db, 'beds24_token_exp', 1);
  f.override['/authentication/token'] = () => f.json({ success: false, error: 'Token invalid' }, 401);
  await assert.rejects(client.get('/properties'), /Token invalid/);
  delete f.override['/authentication/token'];
  await client.get('/properties');   // a failed refresh is not remembered
});
