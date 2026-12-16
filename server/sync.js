import { getSetting, setSetting } from './db.js';

const DAY = 86400000, HOUR = 3600000;
export const iso = d => new Date(d).toISOString().slice(0, 10);
export const addDays = (s, n) => iso(new Date(s + 'T00:00:00Z').getTime() + n * DAY);
export const diffDays = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
// Inquiries (questions before booking) are included so their messages appear in the inbox.
const STATUSES = ['confirmed', 'new', 'request', 'cancelled', 'black', 'inquiry'];

/** Beds24 channel codes vary; collapse them to the four we care about. */
export function normalizeChannel(b) {
  const raw = `${b.channel || ''} ${b.referer || ''}`.toLowerCase();
  if (raw.includes('airbnb')) return 'Airbnb';
  // A channel named outright wins over "direct"/"manual": a VRBO stay typed into Beds24 by hand (channel "direct",
  // referrer "VRBO") is still a VRBO stay.
  if (/vrbo|homeaway/.test(raw)) return 'VRBO';
  if (/booking\.com/.test(raw)) return 'Booking.com';
  // Beds24's own booking page is channel "bookingpage": a direct booking, not Booking.com.
  if (/bookingpage|direct|beds24|manual/.test(raw)) return 'Direct';
  if (raw.includes('booking')) return 'Booking.com';
  if (!b.channel) return 'Direct';
  return 'Other';
}

export function mapBooking(b) {
  const status = b.status === 'black' ? 'block' : (b.status || 'confirmed');
  const name = [b.firstName, b.lastName].filter(Boolean).join(' ') || b.title || '';
  return {
    id: b.id, property_id: b.propertyId ?? null, room_id: b.roomId ?? null,
    status, channel: normalizeChannel(b),
    arrival: b.arrival, departure: b.departure, nights: Math.max(0, diffDays(b.arrival, b.departure)),
    guest_name: name, email: b.email || null, phone: b.phone || b.mobile || null,
    adults: b.numAdult || 0, children: b.numChild || 0,
    price: Number(b.price) || 0, currency: b.currency || null,
    commission: b.commission == null ? null : Number(b.commission) || 0, tax: b.tax == null ? null : Number(b.tax) || 0,
    notes: [b.notes, b.comments].filter(Boolean).join('\n') || null,
    channel_ref: b.apiReference || null,
    booked_at: b.bookingTime || null, modified_at: b.modifiedTime || null, cancelled_at: b.cancelTime || null,
  };
}

export function upsertProperties(db, props) {
  const p = db.prepare(`INSERT INTO properties(id,name,city,currency) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, city=excluded.city, currency=excluded.currency`);
  const r = db.prepare(`INSERT INTO rooms(id,property_id,name,qty) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET property_id=excluded.property_id, name=excluded.name, qty=excluded.qty`);
  db.exec('BEGIN');
  try {
    const seen = [];
    for (const x of props) {
      const rooms = x?.roomTypes || x?.rooms || [];
      // Listed is listed, even if the row can't be stored: a malformed entry must not retire the room below.
      for (const room of rooms) if (Number.isInteger(room?.id)) seen.push(room.id);
      // One entry that can't be stored is skipped and logged; it must not stop the others (or the whole sync).
      try { p.run(x.id, x.name, x.city || null, x.currency || 'USD'); }
      catch (e) { console.error(`Beds24 property ${x?.id} skipped:`, e.message); continue; }
      for (const room of rooms) {
        // qty 0 is a retired room type: kept as given, so it isn't counted as a sellable unit.
        try { r.run(room.id, x.id, room.name, room.qty == null || !Number.isFinite(Number(room.qty)) ? 1 : Number(room.qty)); }
        catch (e) { console.error(`Beds24 room ${room?.id} skipped:`, e.message); }
      }
    }
    // Rooms Beds24 no longer lists are retired, not deleted: their bookings still point at them. An empty reply is left alone.
    if (seen.length) db.prepare(`UPDATE rooms SET qty = 0 WHERE id > 0 AND id NOT IN (${seen.map(() => '?').join(',')})`).run(...seen);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function upsertBookings(db, list) {
  const cols = ['id','property_id','room_id','status','channel','arrival','departure','nights','guest_name','email',
    'phone','adults','children','price','commission','tax','currency','notes','channel_ref','booked_at','modified_at','cancelled_at'];
  // Update only Beds24's fields so app-side columns (first_seen) survive every sync.
  const stmt = db.prepare(`INSERT INTO bookings(${cols},first_seen) VALUES(${cols.map(() => '?')},?)
    ON CONFLICT(id) DO UPDATE SET ${cols.filter(c => c !== 'id').map(c => `${c}=excluded.${c}`).join(', ')}`);
  const now = new Date().toISOString();
  let skipped = 0;
  db.exec('BEGIN');
  try {
    for (const b of list) {
      if (!b?.id || !b.arrival || !b.departure) continue;
      // One booking that can't be stored (an unreadable date, an unexpected value) is skipped and logged: left to
      // throw, it would undo the whole batch on every sync, and nothing after it would ever arrive.
      try {
        const m = mapBooking(b);
        stmt.run(...cols.map(c => m[c]), now);
      } catch (e) { skipped++; console.error(`Beds24 booking ${b.id} skipped:`, e.message); }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { skipped };
}

/**
 * A booking deleted in Beds24 (removed, not cancelled) is never modified again, so no incremental sync hears of it.
 * Compare the ids Beds24 still holds from 30 days back with ours and mark the missing ones `deleted`: kept for
 * history, excluded from every count. `rows` is a fetch that already covers the window (the first, full sync).
 * A booking marked deleted that Beds24 does still list is restored from what it sent.
 */
export async function reconcileDeleted(db, client, today = iso(Date.now()), rows = null) {
  const since = addDays(today, -30);
  // Beds24 documents departureFrom as "departure date after this": whether that includes the day itself or not, it
  // covers every departure later than `since`, so only those are compared. (With >= here and "after" meaning later,
  // each stay would be marked deleted the day its checkout turned 30 days old.)
  const live = db.prepare(`SELECT id FROM bookings WHERE source = 'beds24' AND id > 0 AND departure > ?
    AND status NOT IN ('cancelled','deleted')`).all(since).map(r => r.id);
  // Bookings marked deleted in the last year are asked about again (so the question reaches back to the oldest of
  // them): one Beds24 does still list was marked by mistake, as earlier versions could do.
  const marked = db.prepare(`SELECT id, departure FROM bookings WHERE source = 'beds24' AND id > 0 AND status = 'deleted'
    AND departure > ? ORDER BY departure`).all(addDays(today, -365));
  if (!live.length && !marked.length) return { deleted: 0, restored: 0, skipped: false };
  const from = marked.length && marked[0].departure <= since ? addDays(marked[0].departure, -1) : since;
  const list = rows || await client.getAll('/bookings', { departureFrom: from, status: STATUSES });
  const remote = new Set(list.map(b => b.id));
  // An empty answer with stays on file is a Beds24 hiccup until proven otherwise: never mass-delete on it.
  if (!remote.size && live.length) return { deleted: 0, restored: 0, skipped: true };
  const gone = live.filter(id => !remote.has(id));
  const mark = db.prepare("UPDATE bookings SET status = 'deleted', modified_at = ? WHERE id = ?");
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const id of gone) mark.run(now, id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const wrongly = new Set(marked.map(r => r.id)), back = list.filter(b => wrongly.has(b.id));
  upsertBookings(db, back);
  return { deleted: gone.length, restored: back.length, skipped: false };
}

/**
 * Full sync on first run (1 year back), incremental via modifiedFrom afterwards. `now` is when the sync started;
 * `check` forces the deleted-bookings check (a sync the owner asked for shouldn't wait a day to notice a deletion).
 */
export async function syncBeds24(db, client, { now = Date.now(), check = false } = {}) {
  // The watermark is the moment before anything is fetched: taken afterwards, a booking changed while a slow fetch
  // was under way would fall before it and never be asked for again.
  const started = new Date(now).toISOString(), today = iso(now);
  const props = await client.getAll('/properties', { includeAllRooms: true });
  upsertProperties(db, props);

  const last = getSetting(db, 'last_sync');
  // departureFrom is always sent: without a date filter Beds24 returns upcoming bookings only, and a change to a
  // stay in the house or just ended (extended, cancelled, repriced) would be missed.
  // modifiedFrom reaches a day behind the last sync. Beds24's spec gives its format (YYYY-MM-DDTHH:MM:SS) but, unlike
  // bookingTimeFrom, doesn't say it is UTC: if it were read in the account's time zone, a UTC time sent from the
  // Americas would lie hours ahead and skip every recent change. Re-reading a day's changes costs nothing.
  const query = { departureFrom: addDays(today, -365),
    ...(last && { modifiedFrom: new Date(Date.parse(last) - DAY).toISOString().slice(0, 19) }) };
  const bookings = await client.getAll('/bookings', { ...query, status: STATUSES });
  const { skipped } = upsertBookings(db, bookings);

  // Deletions never show up as modifications: once a day (and on a fresh connection) check what is still there.
  const checked = getSetting(db, 'last_full_check');
  let deleted = 0;
  if (check || !checked || Date.parse(checked) < now - 24 * HOUR) {
    const r = await reconcileDeleted(db, client, today, last ? null : bookings);
    deleted = r.deleted;
    if (!r.skipped) setSetting(db, 'last_full_check', started);
  }

  setSetting(db, 'last_sync', started);
  setSetting(db, 'last_sync_error', null);
  return { properties: props.length, bookings: bookings.length, skipped, deleted, at: started };
}
