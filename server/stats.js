import { addDays, diffDays, iso } from './sync.js';

const ACTIVE = "status IN ('confirmed','new')";
const ON_BOOKS_AT = "booked_at IS NOT NULL AND booked_at <= ? AND (status IN ('confirmed','new') OR (status = 'cancelled' AND cancelled_at > ?))";

function units(db, propertyId) {
  const row = propertyId
    ? db.prepare('SELECT COALESCE(SUM(qty),0) n FROM rooms WHERE property_id=?').get(propertyId)
    : db.prepare('SELECT COALESCE(SUM(qty),0) n FROM rooms').get();
  return Math.max(1, row.n);   // retired rooms (qty 0) don't count, but there is always one unit to divide by
}

/**
 * Occupancy / revenue / ADR for [from, to) with revenue prorated per night across the range. With `bookedBy` (a
 * timestamp) it is the period as it stood then: stays already booked by that moment and not yet cancelled.
 */
export function periodStats(db, from, to, propertyId = null, bookedBy = null) {
  const days = diffDays(from, to);
  const rows = db.prepare(
    `SELECT * FROM bookings WHERE ${bookedBy ? ON_BOOKS_AT : ACTIVE} AND arrival < ? AND departure > ?
     ${propertyId ? 'AND property_id = ?' : ''}`).all(...(bookedBy ? [bookedBy, bookedBy] : []), to, from, ...(propertyId ? [propertyId] : []));
  let nights = 0, revenue = 0;
  const byChannel = {};
  for (const b of rows) {
    const n = diffDays(b.arrival > from ? b.arrival : from, b.departure < to ? b.departure : to);
    const rev = b.nights ? (b.price * n) / b.nights : 0;
    nights += n; revenue += rev;
    const c = (byChannel[b.channel] ||= { nights: 0, revenue: 0, bookings: 0 });
    c.nights += n; c.revenue += rev; c.bookings++;
  }
  const available = units(db, propertyId) * days;
  return {
    from, to, nights, available, bookings: rows.length,
    revenue: Math.round(revenue * 100) / 100,
    occupancy: available ? nights / available : 0,
    adr: nights ? revenue / nights : 0,
    revpar: available ? revenue / available : 0,
    byChannel,
  };
}

const monthStart = (s, offset) => {
  const d = new Date(s + 'T00:00:00Z');
  return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
};

export function summary(db, today = iso(Date.now()), propertyId = null) {
  const pf = propertyId ? 'AND b.property_id = ?' : '';
  const args = propertyId ? [propertyId] : [];
  const list = (where, extra = []) => db.prepare(
    `SELECT b.*, r.name room_name, p.name property_name FROM bookings b
     LEFT JOIN rooms r ON r.id=b.room_id LEFT JOIN properties p ON p.id=b.property_id
     WHERE b.status IN ('confirmed','new') AND ${where} ${pf} ORDER BY b.arrival, b.departure`).all(...extra, ...args);

  const arrivals = list('b.arrival = ?', [today]);
  const departures = list('b.departure = ?', [today]);
  const inHouse = list('b.arrival < ? AND b.departure > ?', [today, today]);
  const upcoming = list('b.arrival > ? AND b.arrival <= ?', [today, addDays(today, 14)]);
  const turnovers = departures.filter(d => arrivals.some(a => a.room_id === d.room_id));

  const months = [];
  for (let o = -5; o <= 6; o++) {
    const m = periodStats(db, monthStart(today, o), monthStart(today, o + 1), propertyId);
    months.push({ month: m.from.slice(0, 7), occupancy: m.occupancy, revenue: m.revenue, adr: m.adr, future: o > 0 });
  }
  // Requests still waiting for an answer: live Beds24 ones for a stay that hasn't ended. An old one that was never
  // answered, or a "Reserved" row from the Guesty import, is history, not something to respond to.
  const pending = db.prepare(`SELECT COUNT(*) n FROM bookings b WHERE b.status='request' AND b.source = 'beds24' AND b.id > 0
    AND b.departure >= ? ${pf}`).get(today, ...args).n;

  return {
    today, arrivals, departures, inHouse, upcoming, turnovers, pending,
    thisMonth: periodStats(db, monthStart(today, 0), monthStart(today, 1), propertyId),
    next30: periodStats(db, today, addDays(today, 30), propertyId),
    last30: periodStats(db, addDays(today, -30), today, propertyId),
    months,
  };
}

export function calendar(db, start, days, propertyId = null) {
  const end = addDays(start, days);
  const listed = db.prepare(
    `SELECT r.id, r.name, r.property_id, p.name property_name, r.qty FROM rooms r JOIN properties p ON p.id=r.property_id
     ${propertyId ? 'WHERE r.property_id = ?' : ''} ORDER BY p.name, r.name`).all(...(propertyId ? [propertyId] : []));
  const ids = listed.map(r => r.id);
  if (!ids.length) return { start, days, end, rooms: [], bookings: [], nights: [] };
  const inRooms = `room_id IN (${ids.map(() => '?').join(',')})`;
  const bookings = db.prepare(
    `SELECT id, room_id, status, channel, arrival, departure, nights, guest_name, adults, children, price, source FROM bookings
     WHERE status IN ('confirmed','new','request','block') AND arrival < ? AND departure > ? AND ${inRooms}
     ORDER BY arrival`).all(end, start, ...ids);
  // A retired room (qty 0: Beds24 no longer lists it) gets a row only while one of its old stays is in view.
  const rooms = listed.filter(r => r.qty > 0 || bookings.some(b => b.room_id === r.id)).map(({ qty, ...r }) => r);
  // Nightly price and blocked nights from the Beds24 calendar copy (only exists from today forward).
  const nights = db.prepare(`SELECT room_id, date, price, override = 'blackout' AS blocked FROM calendar_days
     WHERE date >= ? AND date < ? AND ${inRooms}`).all(start, end, ...ids);
  return { start, days, end, rooms, bookings, nights };
}
