import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting } from '../server/db.js';
import { Beds24Client } from '../server/beds24.js';
import { upsertProperties, upsertBookings } from '../server/sync.js';
import { zonedTimeToUtc } from '../server/doors.js';
import { templateVars, savePropertyVars, sendMessage } from '../server/messages.js';
import {
  seedAutomations, listAutomations, saveAutomation, setEnabled, describe, schedule, runAutomations, upcoming, skipSend, history,
  automationIssues, markManualSent,
} from '../server/automations.js';

const TZ = 'America/Denver';
const mt = (date, time) => new Date(zonedTimeToUtc(date, time, TZ));   // a Mountain-time moment

function setup() {
  const db = openDb(':memory:');
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  seedAutomations(db);
  const sent = [];
  const send = async (bookingId, text) => { sent.push({ bookingId, text }); };
  return { db, sent, send };
}
const auto = (db, name) => listAutomations(db).find(a => a.name === name);
// A booking as a sync would bring it in. When the app first saw it never comes from the real clock: it's the time
// given, else (for a booking not seen before) its booking time, else a fixed day long before every test's dates.
const book = (db, b, firstSeen) => {
  const known = !!db.prepare('SELECT 1 FROM bookings WHERE id = ?').get(b.id);
  upsertBookings(db, [{ propertyId: 500, roomId: 600, status: 'confirmed', channel: 'airbnb', firstName: 'Pat', lastName: 'Doe', numAdult: 2, ...b }]);
  const seen = firstSeen || (known ? null : new Date(b.bookingTime || '2026-08-01T00:00:00Z'));
  if (seen) db.prepare('UPDATE bookings SET first_seen = ? WHERE id = ?').run(seen.toISOString(), b.id);
};
const NONE = { sent: 0, waiting: 0, failed: 0, manual: 0 };
const enable = (db, name, at) => setEnabled(db, auto(db, name).id, true, at);

test('starters: eight automations, all off, described in plain words', () => {
  const { db } = setup();
  const a = listAutomations(db);
  assert.equal(a.length, 8);
  assert.ok(a.every(x => !x.enabled));
  assert.equal(describe(auto(db, 'Check-in instructions')), '2 days before check-in at 10 AM');
  assert.equal(describe(auto(db, 'Checkout reminder')), '1 day before checkout at 6 PM');
  assert.equal(describe(auto(db, 'Review request')), '1 day after checkout at 11 AM');
  assert.equal(describe(auto(db, 'Check-in day')), 'on check-in day at 9 AM');
  assert.equal(describe(auto(db, 'Booking confirmation')), '5 min after a booking is made');
  seedAutomations(db);
  assert.equal(listAutomations(db).length, 8, 'not seeded twice');
});

test('validation', () => {
  const { db } = setup();
  assert.throws(() => saveAutomation(db, { name: '', body: 'x', anchor: 'booked' }), /name and a message/);
  assert.throws(() => saveAutomation(db, { name: 'x', body: 'x', anchor: 'whenever' }), /when the message is sent/);
  assert.throws(() => saveAutomation(db, { name: 'x', body: 'x', anchor: 'arrival', offset_days: -2, at_time: '25:00' }), /send time/);
  assert.throws(() => saveAutomation(db, { name: 'x', body: 'x', anchor: 'arrival', offset_days: 90, at_time: '10:00' }), /-30 and 30/);
  const id = saveAutomation(db, { name: 'Wi-Fi', body: 'Wi-Fi: {wifi_name}', anchor: 'arrival', offset_days: 0, at_time: '16:30', channels: ['Airbnb', 'VRBO'] });
  assert.deepEqual(listAutomations(db).find(a => a.id === id).channels, ['Airbnb', 'VRBO']);
});

test('schedule: check-in instructions two days before at 10 AM Mountain, usable until the evening of arrival', () => {
  const { db } = setup();
  const s = schedule(auto(db, 'Check-in instructions'), { arrival: '2026-11-12', departure: '2026-11-15' }, { tz: TZ, checkin: '16:00', checkout: '11:00' });
  assert.equal(s.when.toISOString(), '2026-11-10T17:00:00.000Z');
  assert.equal(s.expires.toISOString(), new Date(mt('2026-11-12', '16:00').getTime() + 12 * 3600e3).toISOString());
});

test('sends once when due, never twice', async () => {
  const { db, sent, send } = setup();
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  assert.deepEqual(await runAutomations(db, null, mt('2026-11-10', '09:55'), send), NONE, 'not yet due');
  const r = await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  assert.equal(r.sent, 1);
  assert.match(sent[0].text, /Hi Pat, your stay at Laramie Retreat starts Thursday, November 12!/);
  assert.match(sent[0].text, /Door code: 4242/);
  await runAutomations(db, null, mt('2026-11-10', '14:00'), send);
  assert.equal(sent.length, 1, 'not sent again');
  assert.equal(history(db)[0].status, 'sent');
});

test('turning an automation on never sends a backlog', async () => {
  const { db, sent, send } = setup();
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', mt('2026-11-11', '08:00'));   // switched on after the message was due
  await runAutomations(db, null, mt('2026-11-11', '08:05'), send);
  assert.equal(sent.length, 0);
});

test('a last-minute booking still gets its check-in message right away', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (2, '1111')").run();
  book(db, { id: 2, arrival: '2026-11-12', departure: '2026-11-14', bookingTime: mt('2026-11-11', '19:58').toISOString() }, mt('2026-11-11', '20:00'));  // booked the night before
  await runAutomations(db, null, mt('2026-11-11', '20:05'), send);
  assert.equal(sent.length, 1);
});

test('a missing fill-in waits, sends once available, and fails after the deadline', async () => {
  const { db, sent, send } = setup();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 2, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  const r = await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  assert.equal(r.waiting, 2); assert.equal(sent.length, 0);
  assert.match(history(db)[0].error, /Waiting for: \{door_code\}/);
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  await runAutomations(db, null, mt('2026-11-10', '12:00'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [1]);
  const late = await runAutomations(db, null, mt('2026-11-13', '09:00'), send);   // past the arrival-evening deadline
  assert.equal(late.failed, 1);
  assert.match(history(db).find(h => h.booking_id === 2).error, /Not sent before its deadline/);
});

test('channel and minimum-night filters; Guesty and inquiry bookings are never messaged', async () => {
  const { db, sent, send } = setup();
  const a = auto(db, 'Mid-stay check-in');   // min 3 nights
  saveAutomation(db, { ...a, channels: ['Airbnb'] });
  enable(db, 'Mid-stay check-in', new Date('2026-11-01T00:00:00Z'));
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-16' }, new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 2, arrival: '2026-11-12', departure: '2026-11-14' }, new Date('2026-10-01T00:00:00Z'));          // 2 nights
  book(db, { id: 3, arrival: '2026-11-12', departure: '2026-11-16', channel: 'vrbo' }, new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 4, arrival: '2026-11-12', departure: '2026-11-16', status: 'inquiry' }, new Date('2026-10-01T00:00:00Z'));
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,source) VALUES(-9,500,600,'confirmed','Airbnb','2026-11-12','2026-11-16',4,'guesty')`).run();
  await runAutomations(db, null, mt('2026-11-13', '10:05'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [1]);
});

test('booking made and booking cancelled', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Booking confirmation', mt('2026-11-01', '00:00'));
  enable(db, 'Cancellation', mt('2026-11-01', '00:00'));
  book(db, { id: 1, arrival: '2026-12-01', departure: '2026-12-03', bookingTime: '2026-11-05T15:00:00Z' }, new Date('2026-11-05T15:01:00Z'));
  book(db, { id: 2, arrival: '2026-12-01', departure: '2026-12-03', bookingTime: '2026-10-01T15:00:00Z' }, new Date('2026-10-01T15:01:00Z'));  // made before turning on
  await runAutomations(db, null, new Date('2026-11-05T15:03:00Z'), send);
  assert.equal(sent.length, 0, 'waits for the 5-minute delay');
  await runAutomations(db, null, new Date('2026-11-05T15:06:00Z'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [1]);
  assert.match(sent[0].text, /thank you for booking Laramie Retreat/);
  book(db, { id: 1, status: 'cancelled', arrival: '2026-12-01', departure: '2026-12-03', bookingTime: '2026-11-05T15:00:00Z', cancelTime: '2026-11-07T09:00:00Z' });
  await runAutomations(db, null, new Date('2026-11-07T09:10:00Z'), send);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /stay has been cancelled/);
});

test('dates changed: noticed once, retried while waiting for the door code, dropped if dates change again', async () => {
  const { db, sent, send } = setup();
  saveAutomation(db, { ...auto(db, 'Dates changed'), body: 'Hi {guest_first_name}, your stay is now {check_in_date} to {check_out_date}. Your door code is {door_code}.' });
  enable(db, 'Dates changed', new Date('2026-11-01T00:00:00Z'));
  book(db, { id: 1, arrival: '2026-12-01', departure: '2026-12-03' }, new Date('2026-10-01T00:00:00Z'));
  await runAutomations(db, null, new Date('2026-11-05T10:00:00Z'), send);   // first sighting: snapshot only
  book(db, { id: 1, arrival: '2026-12-02', departure: '2026-12-05' });
  await runAutomations(db, null, new Date('2026-11-05T10:15:00Z'), send);   // change noticed; 5-minute delay not up yet
  const r1 = await runAutomations(db, null, new Date('2026-11-05T10:21:00Z'), send);
  assert.equal(r1.waiting, 1, 'due now, but needs a door code');
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '5150')").run();
  await runAutomations(db, null, new Date('2026-11-05T10:25:00Z'), send);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /now Wednesday, December 2 to Saturday, December 5.*5150/s);
  book(db, { id: 1, arrival: '2026-12-03', departure: '2026-12-05' });
  await runAutomations(db, null, new Date('2026-11-06T10:00:00Z'), send);
  book(db, { id: 1, arrival: '2026-12-04', departure: '2026-12-06' });       // changed again before the first went out
  await runAutomations(db, null, new Date('2026-11-06T10:02:00Z'), send);
  await runAutomations(db, null, new Date('2026-11-06T10:10:00Z'), send);
  assert.equal(sent.length, 2, 'one message for the latest dates only');
  assert.match(sent[1].text, /Friday, December 4 to Sunday, December 6/);
  assert.ok(history(db).some(h => h.status === 'skipped' && /changed again/.test(h.error)));
});

test('a send Beds24 refuses outright is retried until the deadline', async () => {
  const { db, sent } = setup();
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  let fail = true;
  const flaky = async (id, text) => { if (fail) throw Object.assign(new Error('Beds24 rate limit hit'), { refused: true }); sent.push({ id, text }); };
  const never = async () => { throw new Error('a refusal needs no check of the thread'); };
  await runAutomations(db, null, mt('2026-11-10', '10:05'), flaky, never);
  assert.match(history(db)[0].error, /rate limit/);
  fail = false;
  await runAutomations(db, null, mt('2026-11-10', '10:10'), flaky, never);
  assert.equal(sent.length, 1);
});

test('upcoming shows what will be sent and can be skipped', async () => {
  const { db, sent, send } = setup();
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 2, arrival: '2026-11-13', departure: '2026-11-15' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  const up = upcoming(db, mt('2026-11-09', '12:00'));
  assert.deepEqual(up.map(u => u.bookingId), [1, 2]);
  assert.match(up[0].preview, /Door code: 4242/);
  assert.deepEqual(up[1].missing, ['door_code']);
  skipSend(db, auto(db, 'Check-in instructions').id, 1);
  assert.deepEqual(upcoming(db, mt('2026-11-09', '12:00')).map(u => u.bookingId), [2]);
  await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  assert.equal(sent.length, 0, 'skipped one is not sent; the other waits for its code');
});

test('property details become fill-ins; built-in names are protected', () => {
  const { db } = setup();
  assert.throws(() => savePropertyVars(db, 500, { door_code: 'x' }), /filled in automatically/);
  assert.throws(() => savePropertyVars(db, 500, { 'Wi-Fi': 'x' }), /isn't a valid name/);
  savePropertyVars(db, 500, { wifi_name: 'LaramieGuest', wifi_password: 'pokes2026', '': '' });
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  const v = templateVars(db, db.prepare('SELECT * FROM bookings WHERE id = 1').get());
  assert.equal(v.wifi_password, 'pokes2026');
  assert.equal(v.guests, 2);
  assert.equal(v.property_name, 'Laramie Retreat');
});

test('re-syncing a booking keeps when it was first seen, and records the cancellation time', () => {
  const { db } = setup();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  const first = db.prepare('SELECT first_seen FROM bookings WHERE id = 1').get().first_seen;
  assert.ok(first);
  book(db, { id: 1, status: 'cancelled', arrival: '2026-11-12', departure: '2026-11-15', cancelTime: '2026-11-02T10:00:00Z' });
  const after = db.prepare('SELECT first_seen, cancelled_at, status FROM bookings WHERE id = 1').get();
  assert.equal(after.first_seen, first);
  assert.equal(after.cancelled_at, '2026-11-02T10:00:00Z');
  assert.equal(after.status, 'cancelled');
});

test('a confirmation goes out for a stay months away, and late departure messages still send', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  // Booked on Oct 14 for Dec 20: far outside the window of stays near today.
  book(db, { id: 70, arrival: '2026-12-20', departure: '2026-12-23', bookingTime: '2026-10-14T15:00:00Z' }, new Date('2026-10-14T15:00:00Z'));
  await runAutomations(db, null, new Date('2026-10-14T15:10:00Z'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [70], 'sent within minutes of the booking');

  // A departure message a week after checkout (offsets go up to +30 days).
  saveAutomation(db, { name: 'One week later', anchor: 'departure', offset_days: 7, at_time: '10:00', body: 'Hope you made it home, {guest_first_name}!' });
  enable(db, 'One week later', new Date('2026-09-01T00:00:00Z'));
  book(db, { id: 71, arrival: '2026-09-28', departure: '2026-10-01', bookingTime: '2026-09-01T00:00:00Z' }, new Date('2026-09-01T00:05:00Z'));
  await runAutomations(db, null, mt('2026-10-08', '10:05'), send);
  assert.ok(sent.some(s => s.bookingId === 71 && /made it home, Pat/.test(s.text)));
});

test('a message Beds24 accepted is not sent again when reading the thread back fails', async () => {
  const { db } = setup();
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 72, arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-14T15:00:00Z' }, new Date('2026-10-14T15:00:00Z'));
  let posts = 0;
  const client = {
    post: async () => { posts++; return [{ success: true }]; },
    getAll: async () => { throw Object.assign(new Error('Beds24: too many requests'), { status: 429 }); },
  };
  for (const at of ['2026-10-14T15:10:00Z', '2026-10-14T15:15:00Z', '2026-10-14T15:20:00Z']) await runAutomations(db, client, new Date(at));
  assert.equal(posts, 1, 'sent once');
  assert.equal(db.prepare("SELECT status FROM automation_sends WHERE booking_id = 72").get().status, 'sent');
});

test('a cancellation message only goes to a guest who really had a booking', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Cancellation', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 1, status: 'inquiry', arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-13T15:00:00Z' });
  book(db, { id: 2, status: 'request', channel: 'vrbo', arrival: '2026-12-01', departure: '2026-12-04', bookingTime: '2026-10-13T16:00:00Z' });
  await runAutomations(db, null, new Date('2026-10-13T16:10:00Z'), send);
  // The inquiry expired and the request was declined: Beds24 reports both as cancelled. A booking cancelled long
  // before the app existed (no cancel time) is re-synced because something else about it changed.
  book(db, { id: 1, status: 'cancelled', arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-13T15:00:00Z', cancelTime: '2026-10-14T15:00:00Z' });
  book(db, { id: 2, status: 'cancelled', channel: 'vrbo', arrival: '2026-12-01', departure: '2026-12-04', bookingTime: '2026-10-13T16:00:00Z', cancelTime: '2026-10-14T16:00:00Z' });
  book(db, { id: 3, status: 'cancelled', arrival: '2026-03-01', departure: '2026-03-04', bookingTime: '2026-01-02T10:00:00Z', modifiedTime: '2026-10-14T12:00:00Z' });
  await runAutomations(db, null, new Date('2026-10-14T16:10:00Z'), send);
  assert.deepEqual(sent, []);
  assert.equal(schedule(auto(db, 'Cancellation'), { status: 'cancelled', modified_at: '2026-10-14T12:00:00Z' }, { tz: TZ }), null, 'no cancel time, no cancellation moment');
});

test('a booking request accepted late still gets its confirmation, once', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  // Asked on Oct 10, accepted on Oct 13: the message is due from the acceptance, not from the request.
  book(db, { id: 1, status: 'request', channel: 'vrbo', arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-10T15:00:00Z' }, new Date('2026-10-10T15:01:00Z'));
  await runAutomations(db, null, new Date('2026-10-10T15:10:00Z'), send);
  assert.equal(sent.length, 0, 'a request is not a booking yet');
  book(db, { id: 1, status: 'confirmed', channel: 'vrbo', arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-10T15:00:00Z', modifiedTime: '2026-10-13T09:00:00Z' });
  await runAutomations(db, null, new Date('2026-10-13T09:02:00Z'), send);
  assert.equal(sent.length, 0, 'the 5-minute delay runs from the acceptance');
  await runAutomations(db, null, new Date('2026-10-13T09:08:00Z'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [1]);
  assert.match(sent[0].text, /thank you for booking/);
  await runAutomations(db, null, new Date('2026-10-13T09:20:00Z'), send);
  assert.equal(sent.length, 1, 'not again');
  assert.equal(db.prepare('SELECT status FROM booking_snapshots WHERE booking_id = 1').get().status, 'confirmed');
  // Accepted within the delay: one confirmation, not two.
  book(db, { id: 2, status: 'request', arrival: '2026-11-25', departure: '2026-11-27', bookingTime: '2026-10-14T10:00:00Z' }, new Date('2026-10-14T10:00:30Z'));
  await runAutomations(db, null, new Date('2026-10-14T10:01:00Z'), send);
  book(db, { id: 2, status: 'confirmed', arrival: '2026-11-25', departure: '2026-11-27', bookingTime: '2026-10-14T10:00:00Z' });
  for (const m of ['10:02', '10:06', '10:09', '10:30']) await runAutomations(db, null, new Date(`2026-10-14T${m}:00Z`), send);
  assert.deepEqual(sent.map(s => s.bookingId), [1, 2]);
});

test('a guest name shaped like a placeholder is sent as plain text, not treated as a missing fill-in', async () => {
  const { db, sent, send } = setup();
  db.prepare("INSERT INTO door_codes(booking_id, code) VALUES (1, '4242')").run();
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15', firstName: '{door_code}', lastName: 'Smith' }, new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-11-01T00:00:00Z'));
  const r = await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  assert.deepEqual([r.sent, r.waiting], [1, 0]);
  assert.match(sent[0].text, /^Hi door_code, your stay at Laramie Retreat/);
  assert.match(sent[0].text, /Door code: 4242/);
});

// ---------- A send Beds24 never answered ----------
/** A Beds24 whose message log is real but whose answer to a send can be lost (`mode`): 'ok', 'lost' (relayed, no answer), 'dead' (nothing arrives), or an HTTP status. */
function fakeBeds24(db, { timeoutMs = 20 } = {}) {
  setSetting(db, 'beds24_refresh_token', 'r'); setSetting(db, 'beds24_token', 't'); setSetting(db, 'beds24_token_exp', Date.now() + 3600e3);
  const state = { mode: 'ok', readable: true, thread: [], posts: 0, nextId: 100 };
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: new Map() });
  const fetchImpl = (url, opts) => new Promise((ok, no) => {
    if (opts.method === 'POST') {
      state.posts++;
      const relay = () => state.thread.push({ id: state.nextId++, bookingId: JSON.parse(opts.body)[0].bookingId, source: 'host', message: JSON.parse(opts.body)[0].message, time: '2026-10-14T15:10:00Z', read: true });
      if (state.mode === 'ok') { relay(); return ok(json(200, [{ success: true }])); }
      if (typeof state.mode === 'number') return ok(json(state.mode, {}));
      if (state.mode === 'lost') relay();
      // The answer never comes back. (The client's timeout doesn't keep Node alive on its own, so something must.)
      const keep = setInterval(() => {}, 1000);
      return opts.signal.addEventListener('abort', () => { clearInterval(keep); no(opts.signal.reason); });
    }
    if (!state.readable) return ok(json(502, {}));
    ok(json(200, { data: state.thread, pages: { nextPageExists: false } }));
  });
  return { client: new Beds24Client(db, fetchImpl, { timeoutMs }), state };
}
const confirmation = db => {
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 1, arrival: '2026-11-20', departure: '2026-11-22', bookingTime: '2026-10-14T15:00:00Z' });
  return () => db.prepare('SELECT * FROM automation_sends WHERE booking_id = 1').get();
};
const runs = async (db, client, times) => { for (const t of times) await runAutomations(db, client, new Date(`2026-10-14T${t}:00Z`)); };

test('a message Beds24 relayed but never answered is not sent again: the thread shows it went', async () => {
  const { db } = setup();
  const { client, state } = fakeBeds24(db);
  const row = confirmation(db);
  state.mode = 'lost';
  await runs(db, client, ['15:10']);
  assert.equal(row().status, 'waiting');
  assert.match(row().error, /No answer from Beds24.*checking the guest's thread/);
  await runs(db, client, ['15:15', '15:20', '15:25', '16:30']);
  assert.equal(state.posts, 1, 'the guest got it once');
  assert.equal(row().status, 'sent');
  assert.equal(row().sent_at, '2026-10-14T15:10:00.000Z', 'sent when it was tried');
});

test('after no answer, nothing is sent again until Beds24 has shown the message is not on the thread', async () => {
  const { db } = setup();
  const { client, state } = fakeBeds24(db);
  const row = confirmation(db);
  state.mode = 'dead';
  await runs(db, client, ['15:10']);
  state.mode = 'ok';   // Beds24 is back, but the thread can't be read yet
  state.readable = false;
  await runs(db, client, ['15:15', '15:20', '15:40', '18:00']);
  assert.equal(state.posts, 1, 'no blind resend while the check can\'t be made');
  assert.equal(row().status, 'waiting');
  state.readable = true;
  state.mode = 'dead';
  await runs(db, client, ['15:12']);   // readable and not there, but only two minutes after the try: Beds24 may still be working on it
  assert.equal(state.posts, 1);
  state.mode = 'ok';
  await runs(db, client, ['18:05', '18:10']);
  assert.equal(state.posts, 2, 'confirmed absent, so it goes once more');
  assert.equal(row().status, 'sent');
});

test('a server error is in doubt, a refusal is not; three sends with no answer and the owner is told', async () => {
  const { db } = setup();
  const { client, state } = fakeBeds24(db);
  const row = confirmation(db);
  state.mode = 400;
  await runs(db, client, ['15:10', '15:15']);
  assert.equal(state.posts, 2, 'a 4xx is a plain no: tried again on the next run, as before');
  assert.equal(row().tried_at, null);
  state.mode = 503;
  await runs(db, client, ['15:20', '15:25', '15:31', '15:36', '15:42', '15:47', '15:53']);
  assert.equal(state.posts, 5, 'each further send only once the thread was read and ten minutes had passed');
  assert.equal(row().status, 'failed');
  assert.match(row().error, /didn't answer 3 sends.*isn't on the guest's thread.*before sending it by hand/);
  await runs(db, client, ['16:30']);
  assert.equal(state.posts, 5, 'failed is final');
});

test('unconfirmed at its deadline: failed, saying it may have arrived', async () => {
  const { db } = setup();
  const { client, state } = fakeBeds24(db);
  const row = confirmation(db);
  state.mode = 'lost'; state.readable = false;
  await runs(db, client, ['15:10', '15:15']);
  await runAutomations(db, client, new Date('2026-10-16T15:06:00Z'));   // 48 hours on
  assert.equal(state.posts, 1);
  assert.equal(row().status, 'failed');
  assert.match(row().error, /may or may not have arrived/);
});

test('the app stopping in the middle of a send leads to a check of the thread, not a second send', async () => {
  for (const relayed of [true, false]) {
    const { db } = setup();
    const row = confirmation(db);
    let sends = 0;
    // The process dies while Beds24 is being asked: this run never returns.
    runAutomations(db, null, new Date('2026-10-14T15:10:00Z'), () => { sends++; return new Promise(() => {}); });
    await new Promise(r => setImmediate(r));
    assert.deepEqual([row().status, row().tried_at, row().attempts], ['waiting', '2026-10-14T15:10:00.000Z', 0], 'recorded as under way before it went');
    const send = async () => { sends++; }, asked = [];
    const delivered = async (id, text, after) => { asked.push([id, after]); return relayed; };
    await runAutomations(db, null, new Date('2026-10-14T15:11:00Z'), send, delivered);
    assert.equal(sends, 1, 'a minute later: no resend either way');
    await runAutomations(db, null, new Date('2026-10-14T15:25:00Z'), send, delivered);
    assert.equal(sends, relayed ? 1 : 2);
    assert.equal(row().status, 'sent');
    assert.deepEqual(asked[0], [1, 0]);
  }
});

test('only messages newer than the try count as the one in doubt', async () => {
  const { db } = setup();
  const row = confirmation(db);
  db.prepare("INSERT INTO messages(id,booking_id,source,body,time) VALUES(7,1,'guest','Hello','2026-10-14T15:01:00Z')").run();
  let after;
  await runAutomations(db, null, new Date('2026-10-14T15:10:00Z'), async () => { throw new Error('socket hang up'); });
  await runAutomations(db, null, new Date('2026-10-14T15:15:00Z'), async () => {}, async (id, text, a) => { after = a; return true; });
  assert.equal(after, 7);
  assert.equal(row().status, 'sent');
});

// ---------- Bookings that arrive in bulk, dates that move, bookings that go away ----------
test('bookings that reach the app long after they were made get nothing that was already due', async () => {
  const { db, sent, send } = setup();
  const now = mt('2026-11-10', '12:00');
  for (const a of listAutomations(db)) setEnabled(db, a.id, true, new Date('2026-11-01T00:00:00Z'));
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES (1,'4242'),(2,'4343'),(4,'4545'),(5,'4444')");
  // A channel is connected to Beds24 and its existing bookings all appear at once.
  const old = { bookingTime: '2026-09-01T10:00:00Z' };
  book(db, { ...old, id: 1, firstName: 'InHouse', arrival: '2026-11-08', departure: '2026-11-13' }, now);
  book(db, { ...old, id: 2, firstName: 'Tomorrow', arrival: '2026-11-11', departure: '2026-11-13' }, now);
  book(db, { ...old, id: 3, firstName: 'LeftYesterday', arrival: '2026-11-06', departure: '2026-11-09' }, now);
  book(db, { id: 4, firstName: 'NoBookingTime', arrival: '2026-11-11', departure: '2026-11-14' }, now);
  // Booked an hour ago for tonight: a real last-minute booking.
  book(db, { id: 5, firstName: 'Tonight', arrival: '2026-11-10', departure: '2026-11-12', bookingTime: mt('2026-11-10', '11:00').toISOString() }, now);
  await runAutomations(db, null, mt('2026-11-10', '12:10'), send);
  assert.deepEqual(sent.map(s => s.bookingId).sort(), [4, 5, 5, 5],
    'the new booking gets its confirmation and both check-in messages; the one without a booking time only a confirmation dated from when it was seen');
  assert.ok(!upcoming(db, mt('2026-11-10', '12:10')).some(u => ['Mid-stay check-in', 'Check-in instructions'].includes(u.automation) && [1, 2].includes(u.bookingId) && Date.parse(u.when) < now.getTime()),
    'and the preview doesn\'t promise what won\'t be sent');
  sent.length = 0;
  await runAutomations(db, null, mt('2026-11-11', '09:05'), send);
  assert.deepEqual(sent.map(s => s.bookingId).sort(), [2, 4], 'what falls due after the import is sent as usual (check-in day)');
});

test('a stay that moves gets its check-in messages again for the new dates', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Check-in instructions', new Date('2026-10-01T00:00:00Z'));
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES (1,'4242')");
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  assert.equal(sent.length, 1);
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-16' });   // a night longer: same check-in, nothing new to say
  await runAutomations(db, null, mt('2026-11-10', '12:00'), send);
  assert.equal(sent.length, 1);
  book(db, { id: 1, arrival: '2026-12-12', departure: '2026-12-15' });
  await runAutomations(db, null, mt('2026-11-10', '13:00'), send);
  assert.equal(sent.length, 1, 'not before its new time');
  await runAutomations(db, null, mt('2026-12-10', '10:05'), send);
  await runAutomations(db, null, mt('2026-12-10', '10:10'), send);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /starts Saturday, December 12/);
  assert.deepEqual(db.prepare('SELECT key, status FROM automation_sends ORDER BY key').all().map(r => `${r.key} ${r.status}`), ['2026-11-12 sent', '2026-12-12 sent']);
});

test('upgrade: messages recorded before sends were kept per stay date are not sent again', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Check-in instructions', new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Checkout reminder', new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES (1,'4242'),(2,'4343')");
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  book(db, { id: 2, arrival: '2026-11-12', departure: '2026-11-15' });
  // As the previous version left them: one row per automation and booking, key ''.
  const old = db.prepare("INSERT INTO automation_sends(automation_id,booking_id,key,status,scheduled_at,updated_at) VALUES(?,?,'',?,'2026-11-10T17:00:00.000Z','2026-11-10T17:05:00.000Z')");
  old.run(auto(db, 'Check-in instructions').id, 1, 'sent');
  old.run(auto(db, 'Check-in instructions').id, 2, 'skipped');
  old.run(auto(db, 'Booking confirmation').id, 1, 'sent');
  seedAutomations(db);   // what startup does
  assert.deepEqual(db.prepare('SELECT booking_id, key, status FROM automation_sends ORDER BY automation_id, booking_id').all().map(r => `${r.booking_id} ${r.key || "''"} ${r.status}`),
    ["1 '' sent", '1 2026-11-12 sent', '2 2026-11-12 skipped'], 'check-in rows now stand for the stay\'s dates; the confirmation keeps its key');
  await runAutomations(db, null, mt('2026-11-10', '10:10'), send);
  await runAutomations(db, null, mt('2026-11-11', '12:00'), send);
  assert.deepEqual(sent, [], 'nothing already handled goes out again');
  assert.deepEqual(upcoming(db, mt('2026-11-11', '12:00')).map(u => u.automation), ['Checkout reminder', 'Checkout reminder']);
  // Without a restart the run itself does it, and a date change after the upgrade still re-sends.
  old.run(auto(db, 'Checkout reminder').id, 1, 'sent');
  await runAutomations(db, null, mt('2026-11-14', '18:05'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [2]);
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-16' });
  await runAutomations(db, null, mt('2026-11-15', '18:05'), send);
  assert.deepEqual(sent.map(s => s.bookingId), [2, 1], 'the stay was extended: a reminder for the new checkout day');
});

test('skipping an upcoming message applies to the stay\'s dates', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Check-in day', new Date('2026-10-01T00:00:00Z'));
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES (1,'4242')");
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  skipSend(db, auto(db, 'Check-in day').id, 1);
  assert.equal(db.prepare('SELECT key FROM automation_sends').get().key, '2026-11-12');
  await runAutomations(db, null, mt('2026-11-12', '09:05'), send);
  assert.equal(sent.length, 0);
});

test('a message still waiting when the booking is cancelled, or its automation is switched off, is dropped', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Check-in instructions', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 1, arrival: '2026-11-12', departure: '2026-11-15' });
  book(db, { id: 2, arrival: '2026-11-12', departure: '2026-11-15' });
  await runAutomations(db, null, mt('2026-11-10', '10:05'), send);   // both wait for a door code
  assert.equal(automationIssues(db, mt('2026-11-10', '12:00').getTime()).length, 2);
  book(db, { id: 1, status: 'cancelled', arrival: '2026-11-12', departure: '2026-11-15', cancelTime: mt('2026-11-10', '11:00').toISOString() });
  await runAutomations(db, null, mt('2026-11-10', '11:05'), send);
  const rows = () => Object.fromEntries(db.prepare('SELECT booking_id, status, error FROM automation_sends').all().map(r => [r.booking_id, r]));
  assert.equal(rows()[1].status, 'skipped');
  assert.match(rows()[1].error, /cancelled/);
  assert.equal(rows()[2].status, 'waiting');
  setEnabled(db, auto(db, 'Check-in instructions').id, false, mt('2026-11-10', '11:30'));
  assert.equal(rows()[2].status, 'skipped');
  assert.deepEqual(automationIssues(db, mt('2026-12-30', '12:00').getTime()), [], 'nothing left asking for attention');
  assert.equal(sent.length, 0);
});

test('the "Dates changed" starter needs no door code, and an unedited old copy is replaced', async () => {
  const { db, sent, send } = setup();
  const a = auto(db, 'Dates changed');
  assert.ok(!a.body.includes('{door_code}'));
  const OLD = 'Hi {guest_first_name}, your stay is now {check_in_date} to {check_out_date}. Check-in is from {check_in_time}. Your door code is {door_code}.';
  db.prepare('UPDATE automations SET body = ? WHERE id = ?').run(OLD, a.id);
  seedAutomations(db);
  assert.equal(auto(db, 'Dates changed').body, a.body, 'a database seeded by the earlier version');
  db.prepare('UPDATE automations SET body = ? WHERE id = ?').run(OLD + ' See you soon!', a.id);
  seedAutomations(db);
  assert.match(auto(db, 'Dates changed').body, /See you soon!$/, 'the owner\'s own wording is left alone');
  db.prepare('UPDATE automations SET body = ? WHERE id = ?').run(a.body, a.id);
  // A stay beyond the door-code window: the message goes out rather than waiting two days and failing.
  enable(db, 'Dates changed', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 1, arrival: '2026-12-20', departure: '2026-12-23' });
  await runAutomations(db, null, new Date('2026-10-14T15:00:00Z'), send);
  book(db, { id: 1, arrival: '2026-12-21', departure: '2026-12-24' });
  await runAutomations(db, null, new Date('2026-10-14T16:00:00Z'), send);
  await runAutomations(db, null, new Date('2026-10-14T16:10:00Z'), send);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /now Monday, December 21 to Thursday, December 24\. Check-in is from 4 PM and checkout is by 11 AM/);
});

// ---------- Guests Beds24 can't message ----------
test('a direct booking is never "sent" to: the message is kept for the owner to send by hand, once', async () => {
  const { db, sent, send } = setup();
  enable(db, 'Booking confirmation', new Date('2026-10-01T00:00:00Z'));
  enable(db, 'Check-in instructions', new Date('2026-10-01T00:00:00Z'));
  book(db, { id: 1, channel: 'bookingpage', arrival: '2026-11-12', departure: '2026-11-15', bookingTime: '2026-10-14T15:00:00Z', email: 'pat@example.com', phone: '+1 307 555 0198' });
  book(db, { id: 2, channel: 'expedia', arrival: '2026-11-12', departure: '2026-11-15', bookingTime: '2026-10-14T15:00:00Z' });   // normalised to "Other"
  const r = await runAutomations(db, null, new Date('2026-10-14T15:10:00Z'), send);
  assert.deepEqual(r, { ...NONE, manual: 2 });
  assert.deepEqual(sent, [], 'Beds24 is never asked');
  const row = db.prepare('SELECT * FROM automation_sends WHERE booking_id = 1').get();
  assert.equal(row.status, 'manual');
  assert.match(row.body, /^Hi Pat, thank you for booking Laramie Retreat!/);
  assert.match(row.error, /can't deliver messages for direct bookings/);
  db.prepare('UPDATE automations SET body = ? WHERE name = ?').run('Changed {guest_first_name}', 'Booking confirmation');
  assert.deepEqual(await runAutomations(db, null, new Date('2026-10-14T15:15:00Z'), send), NONE, 'not rendered or counted again');
  assert.match(db.prepare('SELECT body FROM automation_sends WHERE booking_id = 1').get().body, /^Hi Pat, thank you/);

  const issues = automationIssues(db, Date.parse('2026-10-20T00:00:00Z')).sort((x, y) => x.booking_id - y.booking_id);
  assert.deepEqual(issues.map(i => [i.status, i.booking_id, i.automation, i.guest_name, i.email, i.phone]),
    [['manual', 1, 'Booking confirmation', 'Pat Doe', 'pat@example.com', '+1 307 555 0198'], ['manual', 2, 'Booking confirmation', 'Pat Doe', null, null]]);
  assert.match(issues.find(i => i.booking_id === 1).body, /thank you for booking/);
  const h = history(db).find(x => x.booking_id === 1);
  assert.deepEqual([h.status, h.email, h.phone, h.automation], ['manual', 'pat@example.com', '+1 307 555 0198', 'Booking confirmation']);

  assert.throws(() => markManualSent(db, row.automation_id, 1, 'nope'), /isn't waiting to be sent by hand/);
  markManualSent(db, row.automation_id, 1, row.key, new Date('2026-10-14T16:00:00Z'));
  const done = db.prepare('SELECT status, sent_at FROM automation_sends WHERE booking_id = 1').get();
  assert.deepEqual([done.status, done.sent_at], ['sent_manual', '2026-10-14T16:00:00.000Z']);
  assert.deepEqual(automationIssues(db, Date.parse('2026-10-20T00:00:00Z')).map(i => i.booking_id), [2]);
  assert.throws(() => markManualSent(db, row.automation_id, 1, row.key), /isn't waiting/);

  // Same timing, fill-in and date rules as a message Beds24 sends.
  await runAutomations(db, null, mt('2026-11-10', '10:05'), send);
  const ci = () => db.prepare('SELECT key, status, body FROM automation_sends WHERE booking_id = 1 AND automation_id = ? ORDER BY key').all(auto(db, 'Check-in instructions').id);
  assert.deepEqual(ci().map(x => [x.key, x.status, x.body]), [['2026-11-12', 'waiting', null]], 'waits for the door code like any other');
  assert.ok(upcoming(db, mt('2026-11-09', '12:00')).find(u => u.bookingId === 1).byHand);
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES (1,'4242')");
  await runAutomations(db, null, mt('2026-11-10', '10:10'), send);
  assert.deepEqual(ci().map(x => [x.key, x.status]), [['2026-11-12', 'manual']]);
  assert.match(ci()[0].body, /Door code: 4242/);
  book(db, { id: 1, channel: 'bookingpage', arrival: '2026-11-13', departure: '2026-11-16', bookingTime: '2026-10-14T15:00:00Z' });
  await runAutomations(db, null, mt('2026-11-11', '10:05'), send);
  assert.deepEqual(ci().map(x => [x.key, x.status]), [['2026-11-12', 'skipped'], ['2026-11-13', 'manual']], 'moved dates: the old text is dropped, a new one for the new dates');
  assert.match(ci()[1].body, /Door code: 4242/);
  assert.deepEqual(sent, []);
  // A cancelled stay stops asking the owner to send its messages.
  db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id IN (1, 2)").run();
  await runAutomations(db, null, mt('2026-11-11', '10:10'), send);
  assert.deepEqual(ci().map(x => x.status), ['skipped', 'skipped']);
  assert.deepEqual(automationIssues(db, mt('2026-11-11', '10:10').getTime()), []);
  db.prepare("UPDATE bookings SET status = 'confirmed' WHERE id = 1").run();
  await assert.rejects(sendMessage(db, { post: async () => { throw new Error('must not be called'); } }, 1, 'Hi'), e => e.status === 400 && /can't deliver messages for direct bookings/.test(e.message));
});
