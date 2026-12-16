// Automated guest messages. Each automation is "send this template at <anchor> + <offset>", where the anchor
// is the booking being made or cancelled, its dates changing, check-in or checkout. Rules that keep it safe:
//  - Turning an automation on never sends a backlog: only messages due from that moment on (plus last-minute
//    bookings first seen after that moment) are sent. A booking that reaches this app long after it was made (a
//    channel import, a first sync) is treated the same way: nothing that was due before the app knew it is sent.
//  - Every message has a deadline; anything not sent by then (app down, missing fill-in) is marked failed.
//  - A message whose template still has an unfilled {placeholder} waits instead of sending.
//  - Each automation sends to each booking once: per stay date for check-in/checkout messages (so a stay that moves
//    gets them again for its new dates), per date change for "dates changed".
//  - A send Beds24 never answered may have gone out: it is not tried again until the guest's thread shows it didn't.
//  - A guest Beds24 can't message (a direct booking) is never "sent" to: the message is kept for the owner to send.
import { addDays } from './sync.js';
import { doorSettings, zonedTimeToUtc } from './doors.js';
import { templateVars, fillTemplate, missingVars, sendMessage, messageOnThread, canMessage } from './messages.js';

const userError = msg => Object.assign(new Error(msg), { status: 400 });
const HOUR = 3600e3;
const NEW_WITHIN = 24 * HOUR;    // first seen within this long of being made: a new booking, not an import
const SETTLE = 10 * 60e3;        // how long Beds24 gets to show a message before "it isn't there" is believed
const MAX_TRIES = 3;             // sends with no answer before giving up and telling the owner
const DONE = ['sent', 'failed', 'skipped', 'manual', 'sent_manual'];
export const ANCHORS = ['booked', 'cancelled', 'dates_changed', 'arrival', 'departure'];
const CHANNELS = ['Airbnb', 'Booking.com', 'VRBO', 'Direct', 'Other'];

const STARTERS = [
  { name: 'Booking confirmation', anchor: 'booked', delay_minutes: 5,
    body: 'Hi {guest_first_name}, thank you for booking {property_name}! We\'re excited to host you from {check_in_date} to {check_out_date}. Check-in is from {check_in_time}; I\'ll send door code and arrival details a couple of days before. Let me know if you have any questions!' },
  { name: 'Check-in instructions', anchor: 'arrival', offset_days: -2, at_time: '10:00',
    body: 'Hi {guest_first_name}, your stay at {property_name} starts {check_in_date}!\n\nCheck-in: from {check_in_time}\nDoor code: {door_code} (works on both doors from check-in until {check_out_time} on {check_out_date})\n\nLet me know if you need anything before you arrive. Safe travels!' },
  { name: 'Check-in day', anchor: 'arrival', offset_days: 0, at_time: '09:00',
    body: 'Good morning {guest_first_name}! The house is ready for you from {check_in_time} today. Your door code is {door_code}. Enjoy Laramie!' },
  { name: 'Mid-stay check-in', anchor: 'arrival', offset_days: 1, at_time: '10:00', min_nights: 3,
    body: 'Hi {guest_first_name}, just checking in: is everything good at the house? Let me know if there\'s anything you need.' },
  { name: 'Checkout reminder', anchor: 'departure', offset_days: -1, at_time: '18:00',
    body: 'Hi {guest_first_name}, a quick reminder that checkout is tomorrow at {check_out_time}. Thanks so much for staying with us!' },
  { name: 'Review request', anchor: 'departure', offset_days: 1, at_time: '11:00',
    body: 'Hi {guest_first_name}, thanks again for staying at {property_name}! If you enjoyed it, a review would mean a lot to us. We\'d love to host you again.' },
  { name: 'Cancellation', anchor: 'cancelled', delay_minutes: 5,
    body: 'Hi {guest_first_name}, we\'re sorry your plans changed and your stay has been cancelled. We hope to host you another time!' },
  { name: 'Dates changed', anchor: 'dates_changed', delay_minutes: 5,
    body: 'Hi {guest_first_name}, your stay is now {check_in_date} to {check_out_date}. Check-in is from {check_in_time} and checkout is by {check_out_time}. Let me know if you have any questions!' },
];
// The first "Dates changed" starter also gave {door_code}, which a stay beyond the code window doesn't have yet: the
// message waited two days and failed. A copy the owner never edited is replaced.
const OLD_DATES_CHANGED = 'Hi {guest_first_name}, your stay is now {check_in_date} to {check_out_date}. Check-in is from {check_in_time}. Your door code is {door_code}.';

export function seedAutomations(db) {
  db.prepare("UPDATE automations SET body = ? WHERE anchor = 'dates_changed' AND body = ?").run(STARTERS.find(a => a.anchor === 'dates_changed').body, OLD_DATES_CHANGED);
  keyTimedSends(db);
  if (db.prepare('SELECT COUNT(*) n FROM automations').get().n) return;
  const add = db.prepare(`INSERT INTO automations(name,anchor,offset_days,at_time,delay_minutes,min_nights,body,sort,enabled) VALUES(?,?,?,?,?,?,?,?,0)`);
  STARTERS.forEach((a, i) => add.run(a.name, a.anchor, a.offset_days ?? 0, a.at_time ?? null, a.delay_minutes ?? 0, a.min_nights ?? null, a.body, i));
}

const parse = a => ({ ...a, channels: a.channels ? JSON.parse(a.channels) : null, enabled: !!a.enabled });
export const listAutomations = db => db.prepare('SELECT * FROM automations ORDER BY sort, id').all().map(parse);

export function saveAutomation(db, a) {
  const name = (a.name || '').trim(), body = (a.body || '').trim();
  if (!name || !body) throw userError('An automation needs a name and a message.');
  if (body.length > 5000) throw userError('Messages can be at most 5000 characters.');
  if (!ANCHORS.includes(a.anchor)) throw userError('Choose when the message is sent.');
  const timed = ['arrival', 'departure'].includes(a.anchor);
  const offset = timed ? Number(a.offset_days ?? 0) : 0;
  if (timed && !(Number.isInteger(offset) && offset >= -30 && offset <= 30)) throw userError('Days before/after must be between -30 and 30.');
  const at = timed ? a.at_time : null;
  if (timed && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at || '')) throw userError('Choose a send time like 10:00.');
  const delay = timed ? 0 : Number(a.delay_minutes ?? 0);
  if (!timed && !(Number.isInteger(delay) && delay >= 0 && delay <= 1440)) throw userError('Delay must be 0 to 1440 minutes.');
  const minNights = a.min_nights === '' || a.min_nights == null ? null : Number(a.min_nights);
  if (minNights != null && !(Number.isInteger(minNights) && minNights >= 1 && minNights <= 60)) throw userError('Minimum nights must be 1 to 60.');
  const channels = Array.isArray(a.channels) && a.channels.length && a.channels.length < CHANNELS.length ? a.channels.filter(c => CHANNELS.includes(c)) : null;
  const vals = [name, a.anchor, offset, at, delay, channels ? JSON.stringify(channels) : null, minNights, body];
  if (a.id) {
    const r = db.prepare('UPDATE automations SET name=?, anchor=?, offset_days=?, at_time=?, delay_minutes=?, channels=?, min_nights=?, body=? WHERE id=?').run(...vals, a.id);
    if (!r.changes) throw userError('That automation no longer exists.');
    return Number(a.id);
  }
  return Number(db.prepare('INSERT INTO automations(name,anchor,offset_days,at_time,delay_minutes,channels,min_nights,body,sort) VALUES(?,?,?,?,?,?,?,?,999)').run(...vals).lastInsertRowid);
}

/**
 * Switching on stamps the time, so nothing due before this moment is sent. Switching off drops what was still
 * waiting: it could never go out (switching back on sends no backlog) and would show as stuck for ever.
 */
export function setEnabled(db, id, enabled, now = new Date()) {
  const r = db.prepare('UPDATE automations SET enabled = ?, enabled_at = CASE WHEN ? THEN ? ELSE enabled_at END WHERE id = ?')
    .run(enabled ? 1 : 0, enabled ? 1 : 0, now.toISOString(), id);
  if (!r.changes) throw userError('That automation no longer exists.');
  if (!enabled) {
    db.prepare("UPDATE automation_sends SET status = 'skipped', error = 'Automation switched off', updated_at = ? WHERE automation_id = ? AND status IN ('pending','waiting')")
      .run(now.toISOString(), id);
  }
}
export const deleteAutomation = (db, id) => { db.prepare('DELETE FROM automations WHERE id = ?').run(id); db.prepare('DELETE FROM automation_sends WHERE automation_id = ?').run(id); };

/** Human description of when an automation sends. */
export function describe(a) {
  const time = t => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`; };
  const after = m => (m ? `${m} min after` : 'right after');
  if (a.anchor === 'booked') return `${after(a.delay_minutes)} a booking is made`;
  if (a.anchor === 'cancelled') return `${after(a.delay_minutes)} a booking is cancelled`;
  if (a.anchor === 'dates_changed') return `${after(a.delay_minutes)} a booking's dates change`;
  const what = a.anchor === 'arrival' ? 'check-in' : 'checkout';
  const n = Math.abs(a.offset_days);
  const when = a.offset_days === 0 ? `on ${what} day` : `${n} day${n === 1 ? '' : 's'} ${a.offset_days < 0 ? 'before' : 'after'} ${what}`;
  return `${when} at ${time(a.at_time)}`;
}

/** When this automation is due for this booking, and the last moment it's still worth sending. */
export function schedule(a, b, ds, eventAt = null) {
  const at = iso => new Date(iso);
  if (a.anchor === 'booked' || a.anchor === 'cancelled' || a.anchor === 'dates_changed') {
    // A request or inquiry becomes a booking when it's accepted (confirmed_at), however long after it was made. A
    // cancellation without Beds24's cancel time has no reliable moment: an edit to an old cancelled row isn't one.
    const base = a.anchor === 'booked' ? (b.confirmed_at || b.booked_at || b.first_seen) : a.anchor === 'cancelled' ? b.cancelled_at : eventAt;
    if (!base) return null;
    const when = new Date(Date.parse(base) + (a.delay_minutes || 0) * 60e3);
    return { when, expires: new Date(when.getTime() + 48 * HOUR) };
  }
  const date = addDays(a.anchor === 'arrival' ? b.arrival : b.departure, a.offset_days);
  const when = at(zonedTimeToUtc(date, a.at_time, ds.tz));
  const checkIn = at(zonedTimeToUtc(b.arrival, ds.checkin, ds.tz)), checkOut = at(zonedTimeToUtc(b.departure, ds.checkout, ds.tz));
  let expires;
  if (a.anchor === 'arrival') expires = when <= checkIn ? new Date(checkIn.getTime() + 12 * HOUR) : checkOut;
  else expires = when <= checkOut ? new Date(checkOut.getTime() + HOUR) : new Date(when.getTime() + 72 * HOUR);
  return { when, expires };
}

const timed = a => a.anchor === 'arrival' || a.anchor === 'departure';
/** What a send is recorded under: the stay date a check-in or checkout message hangs on ('' for the others). */
const sendKey = (a, b) => (a.anchor === 'arrival' ? b.arrival : a.anchor === 'departure' ? b.departure : '');

/**
 * Check-in and checkout messages used to be recorded once per booking (key ''). Those rows now stand for the stay's
 * dates as they are at this moment, so nothing already sent, skipped or failed goes out again after the upgrade.
 */
export function keyTimedSends(db) {
  db.prepare(`UPDATE OR IGNORE automation_sends SET key = (SELECT CASE a.anchor WHEN 'arrival' THEN b.arrival ELSE b.departure END
      FROM automations a, bookings b WHERE a.id = automation_sends.automation_id AND b.id = automation_sends.booking_id)
    WHERE key = '' AND automation_id IN (SELECT id FROM automations WHERE anchor IN ('arrival','departure'))
      AND booking_id IN (SELECT id FROM bookings)`).run();
}

/**
 * No backlog. A message that was due before its automation was switched on isn't sent, unless the booking is a new one
 * that only appeared after that (a last-minute booking whose check-in message time had already passed). A booking
 * first seen long after it was made (or with no booking time at all) isn't new: nothing due before the app saw it is sent.
 */
function backlog(a, b, sch) {
  const enabledAt = new Date(a.enabled_at || 0), firstSeen = b.first_seen ? new Date(b.first_seen) : null;
  const isNew = !!firstSeen && !!b.booked_at && firstSeen.getTime() - Date.parse(b.booked_at) <= NEW_WITHIN;
  if (isNew) return sch.when < enabledAt && firstSeen < enabledAt;
  return sch.when < enabledAt || (!!firstSeen && sch.when < firstSeen);
}

/** Whether this app ever saw the booking as a real stay (not only as an inquiry or a request). */
export function wasStay(db, b) {
  return !!b.confirmed_at || !!db.prepare("SELECT 1 FROM booking_snapshots WHERE booking_id = ? AND (status IS NULL OR status IN ('confirmed','new'))").get(b.id);
}

// Nothing went out for sure: Beds24 (or this app) said no. Anything else, no answer, a dropped connection, a server
// error, leaves it unknown.
const refused = e => !!e?.refused || (e?.status >= 400 && e?.status < 500);

// Beds24 also reports an expired inquiry and a declined request as 'cancelled': the cancellation message is only for a
// booking this app once saw as a real stay (`stayed`). A booking that vanished from Beds24 ('deleted') is neither.
const eligible = (a, b, stayed = () => false) => b.source === 'beds24' && b.id > 0 &&
  (a.anchor === 'cancelled' ? b.status === 'cancelled' && stayed(b) : ['confirmed', 'new'].includes(b.status)) &&
  (!a.channels || a.channels.includes(b.channel)) && (!a.min_nights || b.nights >= a.min_nights);

/**
 * Record date changes since the last run, and the moment a request or inquiry is accepted (the first sighting of a
 * booking just takes a snapshot). Snapshots from before statuses were recorded only ever covered stays.
 */
function detectDateChanges(db, now) {
  const changes = [];
  const snap = db.prepare('SELECT * FROM booking_snapshots WHERE booking_id = ?');
  const put = db.prepare('INSERT OR REPLACE INTO booking_snapshots(booking_id, arrival, departure, status) VALUES(?,?,?,?)');
  const confirm = db.prepare('UPDATE bookings SET confirmed_at = ? WHERE id = ?');
  const isStay = st => ['confirmed', 'new'].includes(st);
  for (const b of db.prepare("SELECT id, arrival, departure, status FROM bookings WHERE source = 'beds24' AND status IN ('confirmed','new','request','inquiry')").all()) {
    const s = snap.get(b.id);
    const moved = !!s && (s.arrival !== b.arrival || s.departure !== b.departure), wasStay = !!s && (!s.status || isStay(s.status));
    if (moved && wasStay && isStay(b.status)) changes.push({ bookingId: b.id, key: `${b.arrival}|${b.departure}`, at: now.toISOString() });
    if (s && !wasStay && isStay(b.status)) confirm.run(now.toISOString(), b.id);
    if (!s || moved || s.status !== b.status) put.run(b.id, b.arrival, b.departure, b.status);
  }
  return changes;
}

/**
 * Send everything that's due. Safe to call often (every few minutes): each message is sent at most once.
 * `send` and `delivered` are injectable for tests; they default to sending through Beds24 and to re-reading the
 * booking's thread from Beds24 to see whether a text is on it.
 */
export async function runAutomations(db, client, now = new Date(), send = (bookingId, text) => sendMessage(db, client, bookingId, text),
  delivered = (bookingId, text, afterId) => messageOnThread(db, client, bookingId, text, afterId)) {
  const result = { sent: 0, waiting: 0, failed: 0, manual: 0 };
  keyTimedSends(db);
  const autos = listAutomations(db).filter(a => a.enabled);
  const changes = detectDateChanges(db, now);
  if (!autos.length) return result;
  const ds = doorSettings(db);
  const stayed = b => wasStay(db, b);
  const getSend = db.prepare('SELECT * FROM automation_sends WHERE automation_id = ? AND booking_id = ? AND key = ?');
  const putSend = db.prepare(`INSERT INTO automation_sends(automation_id,booking_id,key,status,scheduled_at,sent_at,error,body,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(automation_id,booking_id,key) DO UPDATE SET status=excluded.status, scheduled_at=excluded.scheduled_at, sent_at=excluded.sent_at,
    error=excluded.error, body=excluded.body, updated_at=excluded.updated_at`);
  // A send in doubt: when it was tried, how often, and the newest message the thread had before the first try.
  const setTry = db.prepare('UPDATE automation_sends SET tried_at = ?, attempts = ?, after_msg = ? WHERE automation_id = ? AND booking_id = ? AND key = ?');
  const lastMsg = db.prepare('SELECT MAX(id) id FROM messages WHERE booking_id = ?');
  // Stays near today (arrival/departure messages: offsets up to 30 days, plus up to 72 hours to send), and any stay
  // booked, cancelled or changed in the last few days whatever its dates (those messages are due right after the
  // event: within a day's delay, and stale 48 hours later). A confirmation for a stay months away must still go out.
  const today = now.toISOString().slice(0, 10);
  const horizon = addDays(today, 32), past = addDays(today, -35), recent = addDays(today, -4);
  const bookings = db.prepare(`SELECT b.*, p.name property_name FROM bookings b LEFT JOIN properties p ON p.id = b.property_id
    WHERE b.source = 'beds24' AND b.id > 0 AND ((b.departure >= ? AND b.arrival <= ?)
      OR substr(COALESCE(b.confirmed_at, b.booked_at, b.first_seen, ''), 1, 10) >= ? OR substr(COALESCE(b.cancelled_at, ''), 1, 10) >= ?)`)
    .all(past, horizon, recent, recent);
  const byId = new Map(bookings.map(b => [b.id, b]));
  const oneBooking = db.prepare('SELECT b.*, p.name property_name FROM bookings b LEFT JOIN properties p ON p.id = b.property_id WHERE b.id = ?');
  const stamp = now.toISOString();

  for (const a of autos) {
    const enabledAt = new Date(a.enabled_at || 0);
    // Messages still waiting (or waiting to be sent by hand) whose moment has gone (the booking was cancelled or no
    // longer matches, the stay moved to other dates) are dropped rather than left asking for ever.
    for (const w of db.prepare("SELECT * FROM automation_sends WHERE automation_id = ? AND status IN ('pending','waiting','manual')").all(a.id)) {
      const b = byId.get(w.booking_id) || oneBooking.get(w.booking_id);
      if (!b) continue;
      const moved = timed(a) ? w.key !== sendKey(a, b) : a.anchor === 'dates_changed' && w.status === 'manual' && w.key !== `${b.arrival}|${b.departure}`;
      const why = !eligible(a, b, stayed) ? 'The booking was cancelled or no longer matches' : moved ? 'The stay\'s dates changed' : null;
      if (why) putSend.run(a.id, b.id, w.key, 'skipped', w.scheduled_at, null, why + (w.tried_at ? ' (an earlier try may have reached the guest)' : ''), w.body, stamp);
    }
    let jobs;
    if (a.anchor === 'dates_changed') {
      // A date change is only noticed once, so it's recorded straight away as a pending message; later runs
      // send it when its delay is up (or once a missing fill-in arrives). If the dates change again before
      // it goes out, the old message is dropped in favour of the new one.
      for (const c of changes) {
        if (!getSend.get(a.id, c.bookingId, c.key) && Date.parse(c.at) >= enabledAt.getTime()) {
          const due = new Date(Date.parse(c.at) + (a.delay_minutes || 0) * 60e3).toISOString();
          putSend.run(a.id, c.bookingId, c.key, 'pending', due, null, null, null, now.toISOString());
        }
      }
      jobs = [];
      for (const w of db.prepare("SELECT * FROM automation_sends WHERE automation_id = ? AND status IN ('pending','waiting')").all(a.id)) {
        const b = byId.get(w.booking_id) || oneBooking.get(w.booking_id);
        if (!b) continue;
        if (w.key !== `${b.arrival}|${b.departure}`) { putSend.run(a.id, b.id, w.key, 'skipped', w.scheduled_at, null, 'Dates changed again', null, now.toISOString()); continue; }
        jobs.push({ b, key: w.key, eventAt: new Date(Date.parse(w.scheduled_at) - (a.delay_minutes || 0) * 60e3).toISOString() });
      }
    } else jobs = bookings.map(b => ({ b, key: sendKey(a, b) }));
    for (const { b, key, eventAt } of jobs) {
      if (!eligible(a, b, stayed)) continue;
      const prev = getSend.get(a.id, b.id, key);
      if (prev && DONE.includes(prev.status)) continue;
      const sch = schedule(a, b, ds, eventAt);
      if (!sch || now < sch.when) continue;
      if (backlog(a, b, sch)) continue;
      const when = sch.when.toISOString();
      let attempts = prev?.attempts || 0;
      if (prev?.tried_at) {
        // The last try got no answer (or the app stopped mid-send), so the guest may already have this message. Ask
        // Beds24 before doing anything else: on the thread means sent; not there, a while after the try, means it can
        // go again; no answer to the question means keep waiting. Never a blind resend.
        let there = null;
        try { there = !!(await delivered(b.id, prev.body, prev.after_msg || 0)); } catch { /* asked again on the next run */ }
        if (there) { putSend.run(a.id, b.id, key, 'sent', when, prev.tried_at, null, prev.body, stamp); result.sent++; continue; }
        const absent = there === false && now.getTime() - Date.parse(prev.tried_at) >= SETTLE;
        if (now > sch.expires || (absent && attempts >= MAX_TRIES)) {
          const why = absent ? `Beds24 didn't answer ${attempts} sends and the message isn't on the guest's thread` : 'Beds24 didn\'t answer and the guest\'s thread couldn\'t be checked, so it may or may not have arrived';
          putSend.run(a.id, b.id, key, 'failed', when, null, `${why}. Look at the conversation before sending it by hand.${prev.error ? ` (${prev.error})` : ''}`, prev.body, stamp);
          result.failed++;
          continue;
        }
        if (!absent) { result.waiting++; continue; }
        setTry.run(null, attempts, null, a.id, b.id, key);
      } else if (now > sch.expires) {
        if (prev) { putSend.run(a.id, b.id, key, 'failed', when, null, `Not sent before its deadline${prev.error ? ': ' + prev.error : ''}`, prev.body, stamp); result.failed++; }
        continue;
      }
      const vars = templateVars(db, b);
      const text = fillTemplate(a.body, vars), missing = missingVars(a.body, vars);
      if (missing.length) {
        putSend.run(a.id, b.id, key, 'waiting', when, null, `Waiting for: ${missing.map(m => `{${m}}`).join(', ')}`, null, stamp);
        result.waiting++;
        continue;
      }
      if (!canMessage(b)) {
        // Beds24 has no way to reach this guest (a direct booking): the text is kept for the owner to send by hand.
        putSend.run(a.id, b.id, key, 'manual', when, null, `Beds24 can't deliver messages for ${b.channel === 'Direct' ? 'direct' : b.channel || 'these'} bookings: email or text this to the guest.`, text, stamp);
        result.manual++;
        continue;
      }
      // Recorded as under way before it goes: if the app stops mid-send, the next run checks the thread first.
      const after = lastMsg.get(b.id)?.id || 0;
      putSend.run(a.id, b.id, key, 'waiting', when, null, 'Sending', text, stamp);
      setTry.run(stamp, attempts, after, a.id, b.id, key);
      try {
        await send(b.id, text);
        putSend.run(a.id, b.id, key, 'sent', when, stamp, null, text, stamp);
        result.sent++;
      } catch (e) {
        if (refused(e)) {
          // Refused outright: nothing went out, so it's simply tried again on later runs until the deadline.
          putSend.run(a.id, b.id, key, 'waiting', when, null, e.message, text, stamp);
          setTry.run(null, attempts, null, a.id, b.id, key);
        } else {
          putSend.run(a.id, b.id, key, 'waiting', when, null, `No answer from Beds24 (${e.message}); checking the guest's thread before trying again`, text, stamp);
          setTry.run(stamp, attempts + 1, after, a.id, b.id, key);
        }
        result.waiting++;
      }
    }
  }
  return result;
}

/** What will be sent in the next `days` days (date-based automations), and what each would say. */
export function upcoming(db, now = new Date(), days = 14) {
  keyTimedSends(db);
  const ds = doorSettings(db);
  const end = new Date(now.getTime() + days * 24 * HOUR);
  const bookings = db.prepare(`SELECT b.*, p.name property_name FROM bookings b LEFT JOIN properties p ON p.id = b.property_id
    WHERE b.source = 'beds24' AND b.id > 0 AND b.status IN ('confirmed','new') AND b.departure >= ? AND b.arrival <= ?`)
    .all(addDays(now.toISOString().slice(0, 10), -35), addDays(now.toISOString().slice(0, 10), days + 31));
  const out = [];
  for (const a of listAutomations(db).filter(x => x.enabled && ['arrival', 'departure'].includes(x.anchor))) {
    for (const b of bookings) {
      if (!eligible(a, b)) continue;
      const done = db.prepare('SELECT status FROM automation_sends WHERE automation_id = ? AND booking_id = ? AND key = ?').get(a.id, b.id, sendKey(a, b));
      if (done && DONE.includes(done.status)) continue;
      const sch = schedule(a, b, ds);
      if (sch.when > end || now > sch.expires) continue;
      if (backlog(a, b, sch)) continue;   // the same rule the sender uses
      const vars = templateVars(db, b);
      out.push({ automationId: a.id, automation: a.name, bookingId: b.id, guest: b.guest_name, channel: b.channel, byHand: !canMessage(b),
        when: sch.when.toISOString(), status: done?.status || 'scheduled', missing: missingVars(a.body, vars), preview: fillTemplate(a.body, vars) });
    }
  }
  return out.sort((x, y) => x.when.localeCompare(y.when));
}

/** Skip an upcoming check-in or checkout message for the stay's dates as they are now. */
export function skipSend(db, automationId, bookingId) {
  const a = db.prepare('SELECT anchor FROM automations WHERE id = ?').get(automationId), b = db.prepare('SELECT arrival, departure FROM bookings WHERE id = ?').get(bookingId);
  db.prepare(`INSERT INTO automation_sends(automation_id,booking_id,key,status,updated_at) VALUES(?,?,?,'skipped',?)
    ON CONFLICT(automation_id,booking_id,key) DO UPDATE SET status='skipped', updated_at=excluded.updated_at`).run(automationId, bookingId, a && b ? sendKey(a, b) : '', new Date().toISOString());
}

/** The log, newest first. A message to send by hand comes with the guest's email and phone (owner-only). */
export const history = (db, limit = 50) => db.prepare(`SELECT s.*, a.name automation, b.guest_name, b.channel, b.email, b.phone FROM automation_sends s
  JOIN automations a ON a.id = s.automation_id LEFT JOIN bookings b ON b.id = s.booking_id
  ORDER BY s.updated_at DESC LIMIT ?`).all(limit);

/**
 * What needs the owner: every message waiting to be sent by hand, then messages that failed in the last week or have
 * been stuck waiting for over an hour past their time.
 */
export function automationIssues(db, now = Date.now()) {
  return db.prepare(`SELECT s.status, s.error, s.automation_id, s.booking_id, s.key, s.body, s.scheduled_at, a.name automation, b.guest_name, b.channel, b.email, b.phone
    FROM automation_sends s JOIN automations a ON a.id = s.automation_id LEFT JOIN bookings b ON b.id = s.booking_id
    WHERE s.status = 'manual' OR (s.status = 'failed' AND s.updated_at >= ?) OR (s.status = 'waiting' AND s.scheduled_at <= ?)
    ORDER BY s.status = 'manual' DESC, s.updated_at DESC LIMIT 20`).all(new Date(now - 7 * 86400e3).toISOString(), new Date(now - 3600e3).toISOString());
}

/** The owner sent a by-hand message themselves: it's done, and stops asking for attention. */
export function markManualSent(db, automationId, bookingId, key = '', now = new Date()) {
  const r = db.prepare("UPDATE automation_sends SET status = 'sent_manual', sent_at = ?, updated_at = ? WHERE automation_id = ? AND booking_id = ? AND key = ? AND status = 'manual'")
    .run(now.toISOString(), now.toISOString(), automationId, bookingId, String(key ?? ''));
  if (!r.changes) throw userError('That message isn\'t waiting to be sent by hand.');
}

/** Render an automation for one booking, for the editor's preview. */
export function previewFor(db, body, bookingId) {
  const b = db.prepare('SELECT b.*, p.name property_name FROM bookings b LEFT JOIN properties p ON p.id = b.property_id WHERE b.id = ?').get(bookingId);
  if (!b) throw userError('Choose a booking to preview with.');
  const vars = templateVars(db, b);
  return { text: fillTemplate(body || '', vars), missing: missingVars(body || '', vars) };
}
