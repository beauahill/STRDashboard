// Direct booking site: a public page per property with photos, the listing text, a live availability calendar
// with nightly prices and an estimate, and a "Book now" hand-off to the Beds24 booking page (which takes the
// payment through the owner's Stripe account and sends the guest Beds24's confirmation email).
// Only availability and prices are public: never guest names or booking details.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getSetting, setSetting } from './db.js';
import { LISTING_PRESET } from './preset/listing.js';
import { addDays } from './sync.js';
import { doorSettings, localToday } from './doors.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slugify = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40) || 'stay';

export const AGREEMENT_TEMPLATE = `By booking you agree to these terms. Please read them; if anything is unclear, ask before booking.

Guests and use: The home may be occupied by the registered guests only, up to the maximum number of guests in your booking. No parties or events.

Check-in and checkout: Check-in is from {check_in_time} and checkout is by {check_out_time}, unless agreed in writing.

House rules: Please follow the house rules shown on this page. No smoking or vaping inside. Pets only if agreed in writing before arrival.

Damage: You are responsible for damage caused during your stay beyond normal wear and tear. A refundable security deposit may be held on your card and released after checkout if there is no damage.

Cancellations: Cancellations are handled under the cancellation policy shown at booking.

Entry: We may enter the home in an emergency or with notice to carry out urgent repairs.

Liability: Use of the home and its amenities is at your own risk to the extent permitted by law.`;

// ---------- Settings ----------
function all(db) { try { return JSON.parse(getSetting(db, 'site') || '{}'); } catch { return {}; } }
const cachedListing = (db, pid) => { try { return JSON.parse(getSetting(db, `listing_cache_${pid}`) || 'null'); } catch { return null; } };

// Text sections of the page: [name, longest allowed]. A saved blank hides an optional section; the title, description
// and agreement can't be blank, so for those a blank goes back to the built-in or Beds24 text.
const TEXT_FIELDS = [['title', 120], ['intro', 10000], ['highlights', 3000], ['space', 10000], ['sleeping', 2000], ['amenities', 5000], ['goodToKnow', 4000],
  ['houseRules', 5000], ['neighbourhood', 5000], ['cancellation', 5000], ['perk', 200], ['contactEmail', 200], ['contactPhone', 40], ['agreement', 20000]];
const REQUIRED = ['title', 'intro', 'agreement'];
const presetFor = (db, pid) => Number(getSetting(db, 'site_preset')) === pid ? LISTING_PRESET : null;

/** The site settings for a property: what the owner saved, else the built-in listing, else the listing text read from Beds24. */
export function siteSettings(db, pid) {
  const p = db.prepare('SELECT * FROM properties WHERE id = ?').get(pid);
  if (!p) throw err('Unknown property.');
  const L = cachedListing(db, pid), t = L?.propertyText || {}, room = (L?.rooms || [])[0] || {}, P = presetFor(db, pid) || {};
  const saved = all(db)[pid] || {};
  const defaults = {
    enabled: false, slug: slugify(p.name), domain: '',
    bookingUrl: `https://beds24.com/booking2.php?propid=${pid}`,
    title: P.title || t.headline || p.name, intro: P.intro || t.propertyDescription || '', highlights: P.highlights || '',
    space: P.space || '', sleeping: P.sleeping || '', amenities: P.amenities || '', goodToKnow: P.goodToKnow || '',
    houseRules: P.houseRules || t.houseRules || '', neighbourhood: P.neighbourhood || t.locationDescription || '',
    cancellation: t.cancellationPolicy || '', perk: 'Book direct for the best price.',
    contactEmail: '', contactPhone: '', bedrooms: P.bedrooms || 0, beds: P.beds || 0, bathrooms: P.bathrooms || 0,
    maxGuests: Number(room.maxPeople) || 6, cleaningFee: Number(room.cleaningFee) || 0,
    agreement: AGREEMENT_TEMPLATE,
  };
  const kept = Object.fromEntries(Object.entries(saved).filter(([k, v]) => v != null && (v !== '' || !REQUIRED.includes(k))));
  return { ...defaults, ...kept, enabled: !!saved.enabled, domain: saved.domain || '',
    propertyId: pid, propertyName: p.name, city: p.city || '', listingCached: !!L, preset: P.name || null };
}

export function saveSite(db, pid, input = {}) {
  const cur = siteSettings(db, pid), out = { ...(all(db)[pid] || {}) };
  // `reset` names text sections to hand back to the built-in / Beds24 text (a blank would hide them instead).
  if (Array.isArray(input.reset)) for (const k of input.reset) if (TEXT_FIELDS.some(([f]) => f === k)) delete out[k];
  const text = (k, max) => { if (k in input) { const v = String(input[k] ?? '').replace(/\r\n/g, '\n'); if (v.length > max) throw err(`${k} is too long (${max} characters at most).`); out[k] = v.trim(); } };
  for (const [k, max] of TEXT_FIELDS) text(k, max);
  if ('slug' in input) {
    const v = slugify(input.slug);
    if (Object.entries(all(db)).some(([id, s]) => Number(id) !== pid && (s.slug || '') === v)) throw err('Another property already uses that web address.');
    out.slug = v;
  }
  if ('domain' in input) {
    const v = String(input.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (v && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) throw err('Enter a domain like book.example.com (no https://).');
    out.domain = v;
  }
  if ('bookingUrl' in input) {
    const v = String(input.bookingUrl || '').trim();
    if (v && !/^https:\/\/[^\s]+$/.test(v)) throw err('The booking page link must start with https://.');
    out.bookingUrl = v;
  }
  const NUMS = [['maxGuests', 1, 50, 'Max guests'], ['cleaningFee', 0, 5000, 'Cleaning fee'], ['bedrooms', 0, 50, 'Bedrooms'], ['beds', 0, 100, 'Beds'], ['bathrooms', 0, 50, 'Bathrooms']];
  for (const [k, lo, hi, label] of NUMS) {
    if (!(k in input)) continue;
    if (input[k] === '' || input[k] == null) { if (k === 'maxGuests' || k === 'cleaningFee') throw err(`${label} must be between ${lo} and ${hi}.`); out[k] = 0; continue; }
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw err(`${label} must be between ${lo} and ${hi}.`);
    out[k] = n;
  }
  if ('enabled' in input) out.enabled = !!input.enabled;
  if (out.enabled && !db.prepare('SELECT 1 FROM rooms WHERE property_id = ? AND id > 0').get(pid)) throw err('This property has no Beds24 room to book.');
  setSetting(db, 'site', JSON.stringify({ ...all(db), [pid]: out }));
  return { ...cur, ...siteSettings(db, pid) };
}

// ---------- The built-in listing ----------
const PRESET_DIR = fileURLToPath(new URL('./preset/photos/', import.meta.url));
export const PRESET_NAME = LISTING_PRESET.name;

/** Add the built-in listing's photos that the property doesn't already have (compared by content), in listing order. */
function addPresetPhotos(db, pid) {
  const have = db.prepare('SELECT data FROM site_photos WHERE property_id = ? AND data IS NOT NULL').all(pid).map(r => Buffer.from(r.data));
  let sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 n FROM site_photos WHERE property_id = ?').get(pid).n, added = 0;
  const ins = db.prepare('INSERT INTO site_photos(property_id, sort, caption, mime, data, url, created_at) VALUES(?,?,?,?,?,NULL,?)');
  for (const [file, caption] of LISTING_PRESET.photos) {
    let data;
    try { data = readFileSync(PRESET_DIR + file); } catch { continue; }   // a missing file never stops the rest
    if (have.some(h => h.equals(data))) continue;
    ins.run(pid, sort++, caption, 'image/jpeg', data, new Date().toISOString());
    added++;
  }
  return added;
}

/**
 * Fill the booking site from the built-in listing. Without a property it happens once, on its own, as soon as there is
 * exactly one Beds24 property; with one (the "reload" button) it also hands the text sections back to the built-in text.
 * Photos are only added on the first run if the property has none, so the owner's own choice of photos is never mixed up.
 */
export function applyPreset(db, { propertyId = null } = {}) {
  const asked = propertyId != null;
  if (!asked && getSetting(db, 'site_preset')) return null;
  const props = db.prepare('SELECT id FROM properties WHERE id > 0').all().map(p => p.id);
  const pid = asked ? Number(propertyId) : props.length === 1 ? props[0] : null;
  if (!pid || !props.includes(pid)) { if (asked) throw err('Unknown property.'); return null; }
  setSetting(db, 'site_preset', String(pid));
  const sites = all(db), saved = sites[pid];
  if (saved) {
    // Blanks saved before the built-in text existed would hide its sections; a reload also drops the owner's edits to them.
    for (const [k] of TEXT_FIELDS) if (k !== 'agreement' && k !== 'perk' && !k.startsWith('contact') && (asked || saved[k] === '')) delete saved[k];
    for (const k of ['bedrooms', 'beds', 'bathrooms']) if (asked || !saved[k]) delete saved[k];
    setSetting(db, 'site', JSON.stringify(sites));
  }
  const empty = !db.prepare('SELECT 1 FROM site_photos WHERE property_id = ?').get(pid);
  return { propertyId: pid, photos: asked || empty ? addPresetPhotos(db, pid) : 0 };
}

/** Which property a public request is for: by path slug, or by the custom domain the request came in on. */
export function siteFor(db, { slug, host }) {
  for (const { id } of db.prepare('SELECT id FROM properties WHERE id > 0').all()) {
    const settings = siteSettings(db, id);
    if ((slug && settings.slug === slug) || (host && settings.domain && settings.domain === host.toLowerCase().replace(/:\d+$/, ''))) return settings;
  }
  return null;
}

// ---------- Photos ----------
export const listPhotos = (db, pid) => db.prepare('SELECT id, caption, url, mime, sort FROM site_photos WHERE property_id = ? ORDER BY sort, id').all(pid);

export function addPhoto(db, pid, { dataUrl, url, caption = '' }) {
  siteSettings(db, pid);
  const count = db.prepare('SELECT COUNT(*) n FROM site_photos WHERE property_id = ?').get(pid).n;
  if (count >= 60) throw err('60 photos at most.');
  let mime = null, data = null;
  if (dataUrl) {
    const m = String(dataUrl).match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw err('Upload a JPEG, PNG or WebP image.');
    data = Buffer.from(m[2], 'base64');
    if (data.length > 4e6) throw err('That image is too large (4 MB at most).');
    mime = m[1];
  } else if (!/^https:\/\/\S+$/.test(url || '')) throw err('No image.');
  const r = db.prepare('INSERT INTO site_photos(property_id, sort, caption, mime, data, url, created_at) VALUES(?,?,?,?,?,?,?)')
    .run(pid, count, String(caption).slice(0, 200), mime, data, data ? null : url, new Date().toISOString());
  return Number(r.lastInsertRowid);
}

export function updatePhotos(db, pid, { order, remove, captions } = {}) {
  if (Array.isArray(remove)) for (const id of remove) db.prepare('DELETE FROM site_photos WHERE id = ? AND property_id = ?').run(Number(id), pid);
  if (Array.isArray(order)) order.forEach((id, i) => db.prepare('UPDATE site_photos SET sort = ? WHERE id = ? AND property_id = ?').run(i, Number(id), pid));
  for (const [id, c] of Object.entries(captions || {})) db.prepare('UPDATE site_photos SET caption = ? WHERE id = ? AND property_id = ?').run(String(c).slice(0, 200), Number(id), pid);
  return listPhotos(db, pid);
}

/** Picture links Beds24 has for the property (the field isn't documented yet, so any image URLs under picture fields are taken). */
export async function importBeds24Photos(db, client, pid) {
  const res = await client.get('/properties', { id: [pid], includePictures: true, includeAllRooms: true });
  const urls = new Set();
  const walk = (v, inPictures) => {
    if (typeof v === 'string') { if (inPictures && /^https?:\/\/\S+$/i.test(v)) urls.add(v.replace(/^http:/, 'https:')); return; }
    if (Array.isArray(v)) return v.forEach(x => walk(x, inPictures));
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, inPictures || /picture|image|photo/i.test(k));
  };
  walk(res?.data || [], false);
  const have = new Set(listPhotos(db, pid).map(p => p.url));
  let added = 0;
  for (const u of urls) if (!have.has(u)) { addPhoto(db, pid, { url: u }); added++; }
  return { found: urls.size, added };
}

export function photo(db, pid, id) {
  return db.prepare('SELECT * FROM site_photos WHERE id = ? AND property_id = ?').get(id, pid) || null;
}

// ---------- Availability ----------
/**
 * Each night from today for `days` days: open (no stay or block, not closed in Beds24, a price set), its price and
 * the minimum stay for arriving that night. Nothing about who has booked.
 */
export function availability(db, pid, { days = 365, now = Date.now() } = {}) {
  const today = localToday(doorSettings(db).tz, now), end = addDays(today, days);
  const rooms = db.prepare('SELECT id FROM rooms WHERE property_id = ? AND id > 0 ORDER BY id').all(pid).map(r => r.id);
  if (!rooms.length) return [];
  const room = rooms[0];
  const cal = Object.fromEntries(db.prepare('SELECT date, price, min_stay, num_avail, override FROM calendar_days WHERE room_id = ? AND date >= ? AND date < ?').all(room, today, end).map(c => [c.date, c]));
  const taken = new Set();
  for (const b of db.prepare(`SELECT arrival, departure FROM bookings WHERE room_id = ? AND status IN ('confirmed','new','request','block') AND departure > ? AND arrival < ?`).all(room, today, end)) {
    for (let d = b.arrival > today ? b.arrival : today; d < b.departure && d < end; d = addDays(d, 1)) taken.add(d);
  }
  const out = [];
  for (let d = today; d < end; d = addDays(d, 1)) {
    const c = cal[d];
    const open = !taken.has(d) && !!c && c.override !== 'blackout' && c.num_avail !== 0 && c.price > 0;
    out.push({ date: d, open, price: open ? Math.round(c.price) : null, minStay: c?.min_stay || 1 });
  }
  return out;
}

/** An estimate for a stay (the Beds24 booking page has the final price, taxes included). */
export function quote(nights, s, checkin, checkout, guests) {
  const byDate = Object.fromEntries(nights.map(n => [n.date, n]));
  const list = [];
  for (let d = checkin; d < checkout; d = addDays(d, 1)) list.push(byDate[d]);
  if (!list.length || list.length > 60) return { ok: false, reason: 'Choose your dates.' };
  if (list.some(n => !n?.open)) return { ok: false, reason: 'Some of those nights are booked.' };
  if (list.length < (byDate[checkin]?.minStay || 1)) return { ok: false, reason: `The minimum stay for those dates is ${byDate[checkin].minStay} nights.` };
  if (guests > s.maxGuests) return { ok: false, reason: `Up to ${s.maxGuests} guests.` };
  const rooms = list.reduce((a, n) => a + n.price, 0);
  return { ok: true, nights: list.length, rooms, cleaning: s.cleaningFee, total: rooms + s.cleaningFee };
}

export function checkoutUrl(s, { checkin, nights, adults = 2, children = 0 }) {
  const u = new URL(s.bookingUrl);
  u.searchParams.set('checkin', checkin); u.searchParams.set('numnight', String(nights));
  u.searchParams.set('numadult', String(adults)); if (children) u.searchParams.set('numchild', String(children));
  u.searchParams.set('referer', 'Direct site');
  return u.toString();
}

// ---------- The public page ----------
const lines = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);
const blocks = t => String(t || '').split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
const paras = t => blocks(t).map(p => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
// "Label: the rest" paragraphs get a bold label (the neighbourhood section); a URL or a time is not a label.
const labelled = t => blocks(t).map(p => {
  const m = p.match(/^([^:\n.!?]{2,40}): (?!\/)([\s\S]+)$/);
  return m ? `<p><strong>${esc(m[1])}</strong><br>${esc(m[2][0].toUpperCase() + m[2].slice(1)).replace(/\n/g, '<br>')}</p>` : `<p>${esc(p).replace(/\n/g, '<br>')}</p>`;
}).join('');
// A block whose first line is a short title ("Main floor") becomes a sub-heading with its text under it.
const titled = t => blocks(t).map(b => {
  const [first, ...rest] = b.split('\n');
  const isTitle = first.length <= 40 && !/[.!?:,]$/.test(first) && (rest.length || b.split(' ').length <= 5);
  return isTitle ? `<h3>${esc(first)}</h3>${rest.length ? `<p>${esc(rest.join('\n')).replace(/\n/g, '<br>')}</p>` : ''}` : `<p>${esc(b).replace(/\n/g, '<br>')}</p>`;
}).join('');
// Several one-line entries read better as a list; anything with paragraphs stays as written.
const listOrParas = t => { const l = lines(t); return /\n{2,}/.test(String(t).trim()) || l.length < 2 ? paras(t) : `<ul class="plain">${l.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`; };
const clock = v => { const [h, m] = v.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`; };
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

const SITE_CSS = `
:root{--ink:#1c1d1f;--mut:#63666c;--line:#e6e3dd;--acc:#1f2124;--on-acc:#fff;--bg:#fbfaf8;--card:#fff;--soft:#f2f0eb;--sel:#1f212414;--bad:#b42318;color-scheme:light dark}
@media (prefers-color-scheme: dark){:root{--ink:#ecebe8;--mut:#a3a29e;--line:#2e2f33;--acc:#ecebe8;--on-acc:#17181a;--bg:#121314;--card:#1b1c1e;--soft:#202123;--sel:#ecebe81f;--bad:#f97066}}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}
@media (prefers-reduced-motion: reduce){html{scroll-behavior:auto}}
a{color:inherit;text-underline-offset:3px}:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.wrap{max-width:1120px;margin:0 auto;padding:24px 20px 72px}h1{font-size:32px;line-height:1.15;letter-spacing:-.02em;margin:6px 0 6px}
h2{font-size:21px;letter-spacing:-.01em;margin:0 0 12px}h3{font-size:16px;margin:18px 0 4px}p{margin:0 0 12px}
section{padding:28px 0;border-top:1px solid var(--line)}section:first-child{border-top:0;padding-top:8px}section[id]{scroll-margin-top:16px}
.sub{color:var(--mut);font-size:14px}.facts{display:flex;flex-wrap:wrap;gap:4px 10px;color:var(--mut);font-size:15px}.facts b{color:var(--ink);font-weight:600}.facts span+span::before{content:"·";margin-right:10px}
.preview{background:#fdf1cf;color:#6f3d0c;padding:8px 16px;text-align:center;font-size:14px}
.gwrap{position:relative;margin:18px 0 6px}.gallery{display:grid;gap:8px;grid-template-columns:2fr 1fr 1fr;grid-template-rows:210px 210px;border-radius:16px;overflow:hidden}
.gallery button{all:unset;display:block;cursor:zoom-in;overflow:hidden;background:var(--soft)}.gallery button:first-child{grid-row:span 2}
.gallery img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .3s}.gallery button:hover img{transform:scale(1.02)}.gallery button:focus-visible{outline:3px solid var(--acc);outline-offset:-3px}
.gallery.n1{grid-template-columns:1fr;grid-template-rows:440px}.gallery.n2{grid-template-columns:1fr 1fr;grid-template-rows:420px}.gallery.n2 button:first-child{grid-row:auto}
.gallery.n3,.gallery.n4{grid-template-columns:2fr 1fr}.gallery.n4{grid-template-rows:140px 140px 140px}.gallery.n4 button:first-child{grid-row:span 3}
.allph{position:absolute;right:14px;bottom:14px;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:8px 14px;font:inherit;font-size:14px;font-weight:600;cursor:pointer;box-shadow:0 2px 10px #0003}
@media (max-width:720px){.wrap{padding:16px 16px 110px}h1{font-size:26px}.gwrap{margin:14px -16px 6px}
.gallery,.gallery.n1,.gallery.n2,.gallery.n3,.gallery.n4{display:flex;gap:0;border-radius:0;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none;grid-template-rows:none}
.gallery::-webkit-scrollbar{display:none}.gallery button,.gallery button:first-child{flex:0 0 100%;height:270px;scroll-snap-align:start}}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 370px;gap:44px;align-items:start;margin-top:10px}@media (max-width:900px){.cols{grid-template-columns:minmax(0,1fr);gap:0}}
.box{border:1px solid var(--line);border-radius:16px;padding:20px;position:sticky;top:16px;background:var(--card);box-shadow:0 8px 28px #0000000f}
@media (max-width:900px){.box{position:static;margin-top:8px}}
.box .price{font-size:22px;font-weight:700;letter-spacing:-.01em}.box .price small{font-size:14px;font-weight:400;color:var(--mut)}
.perk{background:var(--soft);border-radius:10px;padding:9px 12px;font-size:14px;margin:12px 0}
.row{display:flex;gap:8px}.row label{flex:1;min-width:0;font-size:11px;font-weight:600;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}
input,select{width:100%;font:inherit;font-size:16px;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:4px;min-height:44px}
.btn{display:block;width:100%;text-align:center;background:var(--acc);color:var(--on-acc);border:0;border-radius:12px;padding:14px;font:inherit;font-weight:650;margin-top:14px;cursor:pointer;text-decoration:none}
.btn[aria-disabled=true]{opacity:.4;pointer-events:none}.lines{font-size:15px;margin-top:12px}.lines div{display:flex;justify-content:space-between;gap:12px;padding:3px 0}
.lines .tot{border-top:1px solid var(--line);margin-top:8px;padding-top:10px;font-weight:700}.err{color:var(--bad);font-size:14px;margin-top:8px}
.hl{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:8px 22px;padding:0;margin:0;list-style:none}.hl li{padding-left:26px;position:relative}
.hl li::before{content:"";position:absolute;left:2px;top:.42em;width:12px;height:7px;border-left:2px solid var(--ink);border-bottom:2px solid var(--ink);transform:rotate(-45deg)}
ul.plain{margin:0;padding-left:20px}ul.plain li{margin:6px 0}
.beds{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}.bed{border:1px solid var(--line);border-radius:14px;padding:14px 16px;background:var(--card)}
.bed b{display:block;font-weight:600}.bed span{color:var(--mut);font-size:15px}
.am{columns:2 240px;column-gap:32px}.am>div{break-inside:avoid;margin-bottom:20px}.am h3{margin:0 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--mut)}
.am ul{margin:0;padding:0;list-style:none}.am li{padding:2px 0}
.note{background:var(--soft);border-radius:14px;padding:16px 18px}.note ul.plain li:first-child{margin-top:0}.note ul.plain li:last-child{margin-bottom:0}
.times{display:flex;gap:12px;flex-wrap:wrap}.times div{flex:1;min-width:150px;border:1px solid var(--line);border-radius:14px;padding:12px 16px;background:var(--card)}.times b{display:block;font-size:18px}
.calhead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}.calhead h2{margin:0}
.calnav{display:flex;gap:8px}.calnav button{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;width:40px;height:40px;font-size:18px;cursor:pointer}.calnav button:disabled{opacity:.35;cursor:default}
.cal{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(290px,100%),1fr));gap:24px}.mon h3{margin:0 0 8px;font-size:15px}
.days{display:grid;grid-template-columns:repeat(7,1fr);gap:3px;text-align:center;font-size:14px}.days .wd{color:var(--mut);font-size:11px;padding-bottom:2px}
.d{font:inherit;color:inherit;background:none;border:1px solid transparent;border-radius:10px;padding:6px 0 4px;cursor:pointer;min-height:48px}.d small{display:block;font-size:10.5px;color:var(--mut)}
.d:disabled{cursor:default}.d.off{color:var(--mut);text-decoration:line-through;opacity:.5}.d.past{color:var(--mut);opacity:.3}.pad{visibility:hidden}
.d.in{background:var(--sel);border-radius:0}.d.end{background:var(--acc);color:var(--on-acc)}.d.end small{color:var(--on-acc);opacity:.8}.d:not(:disabled):hover{border-color:var(--acc)}
footer{margin-top:8px;color:var(--mut);font-size:14px;border-top:1px solid var(--line);padding-top:18px}
.bar{display:none}@media (max-width:900px){.bar{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:5;align-items:center;gap:12px;background:var(--card);border-top:1px solid var(--line);
padding:10px 16px calc(10px + env(safe-area-inset-bottom));box-shadow:0 -6px 24px #0000001a}.bar div{flex:1;min-width:0;font-size:14px;line-height:1.3}.bar b{display:block;font-size:16px}.bar .btn{width:auto;margin:0;padding:12px 18px;white-space:nowrap}}
dialog{border:0;padding:0;background:#000;color:#fff;max-width:100vw;max-height:100vh;width:100vw;height:100vh;height:100dvh}dialog::backdrop{background:#000}
.lb{display:grid;grid-template-rows:auto 1fr auto;height:100%}.lbtop{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;font-size:14px}
.lb button{background:#ffffff1f;color:#fff;border:0;border-radius:999px;width:44px;height:44px;font-size:20px;cursor:pointer}.lb button:hover{background:#ffffff38}
.lbmid{position:relative;min-height:0;display:flex;align-items:center;justify-content:center}.lbmid img{max-width:100%;max-height:100%;object-fit:contain}
.lbmid button{position:absolute;top:50%;transform:translateY(-50%)}#lbprev{left:12px}#lbnext{right:12px}.lbcap{text-align:center;padding:12px 16px calc(14px + env(safe-area-inset-bottom));font-size:15px;min-height:50px}
`;

export function renderSite(db, s, { base, preview = false, origin = '' }) {
  const photos = listPhotos(db, s.propertyId);
  const ds = doorSettings(db);
  const highlights = lines(s.highlights);
  // Absolute links (the shared-link picture) use the site's own address: its domain if it has one.
  const home = s.domain ? `https://${s.domain}` : origin ? `${origin}${base}` : '';
  const facts = [s.bedrooms && plural(s.bedrooms, 'bedroom'), s.beds && plural(s.beds, 'bed'), s.bathrooms && plural(s.bathrooms, 'bathroom'), `Up to ${s.maxGuests} guests`].filter(Boolean);
  const beds = lines(s.sleeping).map(l => { const i = l.indexOf(':'); return i > 0 ? [l.slice(0, i).trim(), l.slice(i + 1).trim()] : [l, '']; });
  const loose = [], groups = [];
  for (const l of lines(s.amenities)) {
    const i = l.indexOf(':'), items = (i > 0 ? l.slice(i + 1) : l).split(',').map(x => x.trim()).filter(Boolean);
    if (i > 0) groups.push([l.slice(0, i).trim(), items]); else loose.push(...items);
  }
  if (loose.length) groups.unshift(['', loose]);
  const data = { base, maxGuests: s.maxGuests, cleaningFee: s.cleaningFee, bookingUrl: s.bookingUrl, photos: photos.map(p => ({ id: p.id, caption: p.caption || '' })) };
  const desc = s.intro.replace(/\s+/g, ' ').trim();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(s.title)}${s.city ? ` · ${esc(s.city)}` : ''}</title>
<meta name="description" content="${esc(desc.slice(0, 160))}">
${home ? `<link rel="canonical" href="${esc(home)}/">` : ''}
<meta property="og:type" content="website"><meta property="og:title" content="${esc(s.title)}"><meta property="og:description" content="${esc(desc.slice(0, 200))}">
${photos[0] && home ? `<meta property="og:image" content="${esc(home)}/photo/${photos[0].id}"><meta name="twitter:card" content="summary_large_image">` : ''}
${preview ? '<meta name="robots" content="noindex">' : ''}
<style>${SITE_CSS}</style></head><body>
${preview ? `<div class="preview">Preview: ${s.enabled ? 'this site is live.' : 'this site is switched off, so only you can see it.'}</div>` : ''}
<div class="wrap">
<h1>${esc(s.title)}</h1><div class="facts">${[s.city && `<b>${esc(s.city)}</b>`, ...facts.map(esc)].filter(Boolean).map(f => `<span>${f}</span>`).join('')}</div>
${photos.length ? `<div class="gwrap"><div class="gallery n${Math.min(photos.length, 5)}">${photos.slice(0, 5).map((p, i) =>
    `<button type="button" data-ph="${i}" aria-label="Open photo ${i + 1} of ${photos.length}"><img src="${base}/photo/${p.id}" alt="${esc(p.caption || s.title)}"${i ? ' loading="lazy"' : ' fetchpriority="high"'}></button>`).join('')}</div>
${photos.length > 1 ? `<button type="button" class="allph" data-ph="0">Show all ${photos.length} photos</button>` : ''}</div>` : ''}
<div class="cols"><div>
<section>${paras(s.intro)}
${highlights.length ? `<ul class="hl" style="margin-top:18px">${highlights.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}</section>
${s.space ? `<section><h2>The space</h2>${titled(s.space)}</section>` : ''}
${beds.length ? `<section><h2>Where you'll sleep</h2><div class="beds">${beds.map(([n, b]) => `<div class="bed"><b>${esc(n)}</b>${b ? `<span>${esc(b)}</span>` : ''}</div>`).join('')}</div></section>` : ''}
${groups.length ? `<section><h2>What this place offers</h2><div class="am">${groups.map(([g, items]) => `<div>${g ? `<h3>${esc(g)}</h3>` : ''}<ul>${items.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`).join('')}</div></section>` : ''}
<section id="dates"><div class="calhead"><h2>Availability</h2><div class="calnav"><button type="button" id="prev" aria-label="Earlier months">‹</button><button type="button" id="next" aria-label="Later months">›</button></div></div>
<div class="cal" id="cal"><div class="sub">Loading…</div></div>
<div class="sub" style="margin-top:10px">Pick your check-in date, then your checkout date. Prices are per night.</div></section>
${s.goodToKnow ? `<section><h2>Good to know</h2><div class="note">${listOrParas(s.goodToKnow)}</div></section>` : ''}
${s.neighbourhood ? `<section><h2>The neighbourhood</h2>${labelled(s.neighbourhood)}</section>` : ''}
<section><h2>House rules</h2><div class="times"><div><span class="sub">Check-in</span><b>From ${clock(ds.checkin)}</b></div><div><span class="sub">Checkout</span><b>By ${clock(ds.checkout)}</b></div></div>
${s.houseRules ? `<div style="margin-top:16px">${listOrParas(s.houseRules)}</div>` : ''}</section>
${s.cancellation ? `<section><h2>Cancellation policy</h2>${paras(s.cancellation)}</section>` : ''}
</div>
<aside class="box" id="book"><div class="price" id="headline">Book your stay</div>
${s.perk ? `<div class="perk">${esc(s.perk)}</div>` : ''}
<div class="row"><label>Check-in<input type="date" id="ci"></label><label>Checkout<input type="date" id="co"></label></div>
<div class="row" style="margin-top:8px"><label>Adults<select id="ad">${Array.from({ length: s.maxGuests }, (_, i) => `<option ${i === 1 ? 'selected' : ''}>${i + 1}</option>`).join('')}</select></label>
<label>Children<select id="ch">${Array.from({ length: s.maxGuests }, (_, i) => `<option>${i}</option>`).join('')}</select></label></div>
<div class="lines" id="lines"></div><div class="err" id="why" role="status"></div>
<a class="btn" id="go" aria-disabled="true" href="#dates">Book now</a>
<div class="sub" style="margin-top:10px">You'll finish on our secure booking page, where taxes and the final total are shown before you pay.</div>
${s.contactEmail || s.contactPhone ? `<div class="sub" style="margin-top:10px">Questions? ${[s.contactEmail && `<a href="mailto:${esc(s.contactEmail)}">${esc(s.contactEmail)}</a>`, s.contactPhone && `<a href="tel:${esc(s.contactPhone.replace(/[^\d+]/g, ''))}">${esc(s.contactPhone)}</a>`].filter(Boolean).join(' · ')}</div>` : ''}
</aside></div>
<footer>${s.agreement ? `<a href="${base}/terms">Rental agreement</a> · ` : ''}${esc(s.title)}${s.city ? `, ${esc(s.city)}` : ''}</footer></div>
<div class="bar"><div id="barinfo"><b>Book your stay</b>Pick your dates</div><a class="btn" id="bargo" href="#dates">Check dates</a></div>
<dialog id="zoom" aria-label="Photos"><div class="lb"><div class="lbtop"><span id="lbn"></span><button type="button" id="lbx" aria-label="Close">✕</button></div>
<div class="lbmid"><button type="button" id="lbprev" aria-label="Previous photo">‹</button><img id="lbimg" alt=""><button type="button" id="lbnext" aria-label="Next photo">›</button></div><div class="lbcap" id="lbcap"></div></div></dialog>
<script type="application/json" id="site-data">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>
<script>
(() => {
  const D = JSON.parse(document.getElementById('site-data').textContent);
  const $ = id => document.getElementById(id);
  const add = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  const money = n => '$' + Math.round(n).toLocaleString('en-US');
  const monthOf = d => d.slice(0, 7) + '-01';
  const shift = (m, k) => { const d = new Date(m + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + k); return d.toISOString().slice(0, 10); };
  let nights = [], byDate = {}, month = null, sel = { ci: null, co: null };
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  function draw() {
    const cal = $('cal');
    if (!nights.length) { cal.innerHTML = '<div class="sub">No dates are open for booking right now.</div>'; $('prev').disabled = $('next').disabled = true; return; }
    const lo = monthOf(nights[0].date), hi = monthOf(nights[nights.length - 1].date);
    if (!month || month < lo) month = lo;
    if (month > hi) month = hi;
    $('prev').disabled = month <= lo; $('next').disabled = shift(month, 1) >= hi;
    let html = '';
    for (let k = 0; k < 2; k++) {
      const m = shift(month, k), d0 = new Date(m + 'T00:00:00Z'), len = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + 1, 0)).getUTCDate();
      let cells = ['S','M','T','W','T','F','S'].map(w => '<div class="wd">' + w + '</div>').join('') + '<div class="pad"></div>'.repeat(d0.getUTCDay());
      for (let i = 1; i <= len; i++) {
        const date = m.slice(0, 8) + String(i).padStart(2, '0'), n = byDate[date];
        const inSel = sel.ci && sel.co && date > sel.ci && date < sel.co, end = date === sel.ci || date === sel.co;
        // A booked night can still be someone's checkout day, so it stays clickable right after a chosen check-in.
        const past = date < nights[0].date, canLeave = sel.ci && !sel.co && date > sel.ci && byDate[add(date, -1)] && byDate[add(date, -1)].open;
        const off = !past && (!n || !n.open) && !canLeave && !end;
        const label = MONTHS[d0.getUTCMonth()] + ' ' + i + (past ? ', past' : off ? ', not available' : n && n.open ? ', $' + n.price + ' a night' : '');
        cells += '<button type="button" class="d' + (past ? ' past' : '') + (off ? ' off' : '') + (inSel ? ' in' : '') + (end ? ' end' : '') + '" data-d="' + date + '"' + (past || off ? ' disabled' : '')
          + ' aria-label="' + label + '"' + (end ? ' aria-pressed="true"' : '') + '>' + i + (n && n.open ? '<small>$' + n.price + '</small>' : '<small>&nbsp;</small>') + '</button>';
      }
      html += '<div class="mon"><h3>' + MONTHS[d0.getUTCMonth()] + ' ' + d0.getUTCFullYear() + '</h3><div class="days">' + cells + '</div></div>';
    }
    cal.innerHTML = html;
    cal.querySelectorAll('.d:not(:disabled)').forEach(el => el.onclick = () => { pick(el.dataset.d); const again = cal.querySelector('[data-d="' + el.dataset.d + '"]'); if (again) again.focus(); });
  }
  function pick(d) {
    if (!sel.ci || sel.co || d <= sel.ci) sel = { ci: d, co: null }; else sel.co = d;
    $('ci').value = sel.ci || ''; $('co').value = sel.co || ''; draw(); update();
  }
  function from() {
    const open = nights.filter(n => n.open).slice(0, 90);
    return open.length ? Math.min.apply(null, open.map(n => n.price)) : null;
  }
  function update() {
    const ci = $('ci').value, co = $('co').value, ad = +$('ad').value, ch = +$('ch').value;
    const go = $('go'), bargo = $('bargo'), why = $('why'), lines = $('lines'), f = from();
    go.setAttribute('aria-disabled', 'true'); go.href = '#dates'; why.textContent = ''; lines.innerHTML = '';
    bargo.textContent = 'Check dates'; bargo.href = '#dates'; bargo.removeAttribute('target');
    $('headline').innerHTML = f ? 'From ' + money(f) + ' <small>/ night</small>' : 'Book your stay';
    $('barinfo').innerHTML = '<b>' + (f ? 'From ' + money(f) + ' / night' : 'Book your stay') + '</b>' + (ci && !co ? 'Now pick your checkout date' : 'Pick your dates');
    const fail = msg => { why.textContent = msg; $('barinfo').innerHTML = '<b>Those dates don\\'t work</b>' + msg; };
    if (!ci || !co) return;
    if (co <= ci) return fail('Checkout must be after check-in.');
    const list = []; for (let d = ci; d < co; d = add(d, 1)) list.push(byDate[d]);
    if (list.length > 60) return fail('For stays over 60 nights, please contact us.');
    if (list.some(n => !n || !n.open)) return fail('Some of those nights are booked. Try other dates.');
    const min = byDate[ci].minStay || 1;
    if (list.length < min) return fail('The minimum stay for those dates is ' + min + ' nights.');
    if (ad + ch > D.maxGuests) return fail('Up to ' + D.maxGuests + ' guests.');
    const rooms = list.reduce((a, n) => a + n.price, 0), nts = list.length + ' night' + (list.length > 1 ? 's' : '');
    lines.innerHTML = '<div><span>' + money(rooms / list.length) + ' × ' + nts + '</span><span>' + money(rooms) + '</span></div>'
      + (D.cleaningFee ? '<div><span>Cleaning fee</span><span>' + money(D.cleaningFee) + '</span></div>' : '')
      + '<div class="tot"><span>Estimated total</span><span>' + money(rooms + D.cleaningFee) + '</span></div><div class="sub">Plus taxes, shown at checkout.</div>';
    $('headline').innerHTML = money(rooms / list.length) + ' <small>/ night</small>';
    const u = new URL(D.bookingUrl);
    u.searchParams.set('checkin', ci); u.searchParams.set('numnight', list.length); u.searchParams.set('numadult', ad);
    if (ch) u.searchParams.set('numchild', ch); u.searchParams.set('referer', 'Direct site');
    go.href = bargo.href = u.toString(); go.setAttribute('aria-disabled', 'false');
    bargo.textContent = 'Book now';
    $('barinfo').innerHTML = '<b>' + money(rooms + D.cleaningFee) + ' total</b>' + nts + ', before taxes';
  }
  ['ci', 'co', 'ad', 'ch'].forEach(id => $(id).addEventListener('change', () => { sel = { ci: $('ci').value || null, co: $('co').value || null }; if (sel.ci) month = monthOf(sel.ci); draw(); update(); }));
  $('prev').onclick = () => { month = shift(month, -1); draw(); };
  $('next').onclick = () => { month = shift(month, 1); draw(); };

  // Photo viewer: arrows, swipe and the keyboard move through every photo.
  const z = $('zoom'); let at = 0, x0 = null;
  const show = i => { const n = D.photos.length; at = (i + n) % n; const p = D.photos[at]; $('lbimg').src = D.base + '/photo/' + p.id; $('lbimg').alt = p.caption; $('lbcap').textContent = p.caption; $('lbn').textContent = (at + 1) + ' / ' + n; };
  document.querySelectorAll('[data-ph]').forEach(b => b.onclick = () => { show(+b.dataset.ph); z.showModal(); });
  $('lbx').onclick = () => z.close(); $('lbprev').onclick = () => show(at - 1); $('lbnext').onclick = () => show(at + 1);
  z.addEventListener('keydown', e => { if (e.key === 'ArrowLeft') show(at - 1); if (e.key === 'ArrowRight') show(at + 1); });
  z.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  z.addEventListener('touchend', e => { if (x0 == null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null; if (Math.abs(dx) > 50) show(at + (dx < 0 ? 1 : -1)); });

  fetch(D.base + '/availability.json').then(r => r.json()).then(j => {
    nights = j.nights || []; byDate = Object.fromEntries(nights.map(n => [n.date, n]));
    $('ci').min = $('co').min = nights[0] ? nights[0].date : ''; draw(); update();
  }).catch(() => { $('cal').innerHTML = '<div class="sub">Couldn\\'t load availability. Please refresh.</div>'; });
})();
</script></body></html>`;
}

export function renderTerms(db, s, { base, back = true }) {
  const ds = doorSettings(db);
  const text = s.agreement.replaceAll('{check_in_time}', clock(ds.checkin)).replaceAll('{check_out_time}', clock(ds.checkout)).replaceAll('{property_name}', s.title);
  // While the site is switched off the agreement is still linked from the guidebook, but there is no page to go back to.
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Rental agreement · ${esc(s.title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1c1d1f;background:#fbfaf8}main{max-width:760px;margin:0 auto;padding:24px 16px 60px}a{color:inherit}
@media (prefers-color-scheme: dark){body{background:#121314;color:#ecebe8}}</style></head>
<body><main>${back ? `<p><a href="${base}">← ${esc(s.title)}</a></p>` : ''}<h1>Rental agreement</h1>${paras(text)}</main></body></html>`;
}
