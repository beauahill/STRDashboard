import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting } from '../server/db.js';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guideSettings, saveGuide, guideToken, bookingForToken, regenerateLinks, guideUrl, guideFor, renderGuide, saveCheckin, checkinFor, checkinId, pruneCheckins, guideOverview, checkinAllowed } from '../server/guide.js';
import { templateVars } from '../server/messages.js';

const T = s => Date.parse(s);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function setup() {
  const db = openDb();
  db.exec("INSERT INTO properties(id,name,city) VALUES(500,'Laramie Retreat','Laramie'); INSERT INTO rooms(id,property_id,name) VALUES(600,500,'Whole house');");
  setSetting(db, 'vars_500', JSON.stringify({ wifi_name: 'Retreat-5G', wifi_password: 'cowboys2026', address: '1234 Grand Ave, Laramie, WY' }));
  setSetting(db, 'listing_cache_500', JSON.stringify({ id: 500, propertyText: { houseRules: 'No parties.' }, rooms: [] }));
  const add = db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,adults,source) VALUES(?,500,600,?,?,?,?,2,?,2,'beds24')`);
  add.run(1, 'confirmed', 'Airbnb', '2026-10-20', '2026-10-22', 'Sam Rivers');
  add.run(2, 'confirmed', 'Direct', '2026-10-20', '2026-10-22', 'Dee Direct');
  add.run(3, 'cancelled', 'VRBO', '2026-10-20', '2026-10-22', 'Cal Cancel');
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES(1, '0142'), (2, '7788')");
  return db;
}

test('links only open their own booking, and can all be revoked', () => {
  const db = setup();
  const tok = guideToken(db, 1);
  assert.match(tok, /^1-[\w-]{22}$/);
  assert.equal(bookingForToken(db, tok), 1);
  assert.equal(bookingForToken(db, tok.replace(/^1-/, '2-')), null, 'another booking id with the same signature fails');
  assert.equal(bookingForToken(db, '1-abc'), null);
  regenerateLinks(db);
  assert.equal(bookingForToken(db, tok), null, 'old links stop working');
  assert.equal(guideUrl(db, 1), '', 'no link until the app knows its address');
  setSetting(db, 'app_origin', 'https://str.example.app');
  assert.equal(guideUrl(db, 1), `https://str.example.app/guide/${guideToken(db, 1)}`);
  setSetting(db, 'site', JSON.stringify({ 500: { enabled: true, domain: 'book.example.com' } }));
  assert.match(guideUrl(db, 1), /^https:\/\/book\.example\.com\/guide\//, 'the booking site\'s domain is used when there is one');
  assert.equal(templateVars(db, db.prepare('SELECT * FROM bookings WHERE id = 1').get()).guidebook_link, guideUrl(db, 1));
});

test('door code and address only from N days before check-in until checkout', () => {
  const db = setup();
  const before = guideFor(db, 1, T('2026-10-18T18:00:00Z'));
  assert.equal(before.phase, 'before');
  assert.equal(before.doorCode, null);
  assert.equal(before.address, null);
  assert.equal(before.codeFrom, '2026-10-19');
  const access = guideFor(db, 1, T('2026-10-19T15:00:00Z'));
  assert.equal(access.phase, 'access');
  assert.equal(access.doorCode, '0142');
  assert.equal(access.address, '1234 Grand Ave, Laramie, WY');
  assert.equal(access.guide.wifiPassword, 'cowboys2026', 'Wi-Fi comes from the property fill-ins');
  const after = guideFor(db, 1, T('2026-10-22T17:01:00Z'));   // after 11 AM checkout in Laramie
  assert.equal(after.phase, 'after');
  assert.equal(after.doorCode, null);
  assert.equal(guideFor(db, 3, T('2026-10-19T15:00:00Z')).phase, 'cancelled');
  saveGuide(db, 500, { codeDaysBefore: 3 });
  assert.equal(guideFor(db, 1, T('2026-10-17T15:00:00Z')).doorCode, '0142');
});

test('direct guests sign and upload an ID before the code appears; others are never asked', () => {
  const db = setup();
  saveGuide(db, 500, { requireDirect: true, idRetentionDays: 10 });
  const at = T('2026-10-19T15:00:00Z');
  assert.equal(guideFor(db, 1, at).needsCheckin, false, 'Airbnb guests are not asked');
  const d = guideFor(db, 2, at);
  assert.equal(d.needsCheckin, true);
  assert.equal(d.doorCode, null);
  assert.equal(d.address, null);
  assert.throws(() => saveCheckin(db, 2, { name: 'D', agree: true, idDataUrl: PNG }, {}, at), /full name/);
  assert.throws(() => saveCheckin(db, 2, { name: 'Dee Direct', agree: false, idDataUrl: PNG }, {}, at), /agree/);
  assert.throws(() => saveCheckin(db, 2, { name: 'Dee Direct', agree: true, idDataUrl: 'data:text/plain;base64,AAAA' }, {}, at), /photo of your ID/);
  assert.throws(() => saveCheckin(db, 3, { name: 'Cal Cancel', agree: true, idDataUrl: PNG }, {}, at), /can't be checked in/);
  saveCheckin(db, 2, { name: 'Dee Direct', agree: true, idDataUrl: PNG }, { ip: '1.2.3.4', userAgent: 'test' }, at);
  assert.equal(checkinFor(db, 2).name, 'Dee Direct');
  assert.equal(guideFor(db, 2, at).doorCode, '7788', 'code shows once checked in');
  assert.equal(checkinId(db, 2).id_mime, 'image/png');
  assert.equal(pruneCheckins(db, '2026-11-01'), 0, 'kept 10 days after checkout');
  assert.equal(pruneCheckins(db, '2026-11-02'), 1);
  assert.equal(checkinId(db, 2), null, 'ID photo deleted');
  assert.ok(checkinFor(db, 2).signed_at, 'the signature record stays');
  setSetting(db, 'app_origin', 'https://str.example.app');
  const o = guideOverview(db, 500, T('2026-10-19T15:00:00Z'));
  assert.deepEqual(o.map(s => s.id), [1, 2]);
  assert.ok(o[1].checkin.id_deleted_at);
});

test('settings validation and the page itself', () => {
  const db = setup();
  assert.throws(() => saveGuide(db, 500, { places: [{ name: 'Coal Creek', url: 'javascript:alert(1)' }] }), /must start with https/);
  assert.throws(() => saveGuide(db, 500, { codeDaysBefore: 30 }), /between 0 and 14/);
  saveGuide(db, 500, { welcome: 'Hi <b>there</b>', sections: [{ title: 'Heating', body: 'Nest in the hall.' }, { title: '', body: '' }],
    places: [{ name: 'Coal Creek Coffee', category: 'Coffee', note: 'Best latte', url: 'https://example.com/coal' }], phone: '307-555-0100' });
  const g = guideSettings(db, 500);
  assert.equal(g.sections.length, 1, 'empty sections dropped');
  const page = renderGuide(guideFor(db, 1, T('2026-10-19T15:00:00Z')), { token: guideToken(db, 1) });
  assert.match(page, /noindex/);
  assert.match(page, /Hi &lt;b&gt;there&lt;\/b&gt;/);
  assert.match(page, /<b>0142<\/b>/);
  assert.match(page, /Coal Creek Coffee/);
  assert.match(page, /Nest in the hall/);
  assert.match(page, /cowboys2026/);
  assert.match(page, /No parties/);
  const early = renderGuide(guideFor(db, 1, T('2026-10-10T15:00:00Z')), { token: 'x' });
  assert.ok(!early.includes('0142') && !early.includes('1234 Grand'), 'nothing secret before the window');
  assert.match(early, /appear here on Monday, October 19/);
});

test('an inquiry or pending request never sees the address or door code', () => {
  const db = setup();
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,adults,source) VALUES(4,500,600,'inquiry','Airbnb','2026-10-20','2026-10-22',2,'Ivy Inquirer',2,'beds24')`).run();
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,adults,source) VALUES(5,500,600,'request','VRBO','2026-10-20','2026-10-22',2,'Rex Request',2,'beds24')`).run();
  db.exec("INSERT INTO door_codes(booking_id, code) VALUES(5, '5555')");
  for (const id of [4, 5]) {
    const g = guideFor(db, id, T('2026-10-20T20:00:00Z'));   // check-in day
    assert.deepEqual([g.phase, g.address, g.doorCode], ['pending', null, null], `booking ${id}`);
  }
  assert.equal(guideFor(db, 1, T('2026-10-20T20:00:00Z')).address, '1234 Grand Ave, Laramie, WY', 'a confirmed stay does');
});

test('a signed check-in can\'t be replaced through the link, and none is taken after the stay', () => {
  const db = setup();
  saveCheckin(db, 2, { name: 'Dee Direct', agree: true, idDataUrl: PNG }, { ip: '1.2.3.4' }, T('2026-10-18T12:00:00Z'));
  assert.throws(() => saveCheckin(db, 2, { name: 'Someone Else', agree: true, idDataUrl: PNG }, {}, T('2026-10-19T12:00:00Z')), /already checked in/);
  assert.equal(checkinFor(db, 2).name, 'Dee Direct');
  assert.throws(() => saveCheckin(db, 1, { name: 'Sam Rivers', agree: true, idDataUrl: PNG }, {}, T('2026-10-23T12:00:00Z')), /stay is over/);
});

test('the check-in form links to the rental agreement even when the booking site was never set up', () => {
  const db = setup();
  saveGuide(db, 500, { requireDirect: true });
  const page = renderGuide(guideFor(db, 2, T('2026-10-19T15:00:00Z')), { token: 'x' });
  assert.match(page, /href="\/stay\/laramie-retreat\/terms"/, 'the default web address from the property name');
});

test('a cancelled or long-finished stay sees a bare page, and the Wi-Fi password only shows around the stay', () => {
  const db = setup();
  saveGuide(db, 500, { phone: '307-555-0100', sections: [{ title: 'Heating', body: 'Nest in the hall.' }] });
  const page = (id, at) => renderGuide(guideFor(db, id, T(at)), { token: 'x' });
  const cancelled = page(3, '2026-10-20T20:00:00Z');
  assert.match(cancelled, /This booking was cancelled/);
  for (const secret of ['cowboys2026', 'Retreat-5G', '307-555-0100', 'Nest in the hall', '1234 Grand']) assert.ok(!cancelled.includes(secret), `the cancelled page has no ${secret}`);
  assert.ok(!page(1, '2026-10-10T15:00:00Z').includes('cowboys2026'), 'not before the window');
  assert.match(page(1, '2026-10-20T20:00:00Z'), /cowboys2026/, 'during the stay');
  assert.match(page(1, '2026-10-23T20:00:00Z'), /cowboys2026/, 'the day after checkout');
  const later = page(1, '2026-11-26T20:00:00Z');   // five weeks after checkout
  assert.ok(!later.includes('cowboys2026'), 'five weeks later');
  assert.match(later, /Nest in the hall/, 'the house guide is still there for a while');
  const gone = page(1, '2026-12-25T20:00:00Z');   // more than 60 days after checkout
  assert.match(gone, /This stay is over/);
  for (const secret of ['cowboys2026', 'Nest in the hall', '307-555-0100']) assert.ok(!gone.includes(secret), `the finished page has no ${secret}`);
});

test('an inquiry, a pending request or a booking removed in Beds24 sees a bare page, whatever the date', () => {
  const db = setup();
  saveGuide(db, 500, { phone: '307-555-0100', arrival: 'Key box is behind the gas meter.', sections: [{ title: 'Garage', body: 'Garage keypad is 4321.' }] });
  const add = db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,adults,source) VALUES(?,500,600,?,'Airbnb','2026-10-20','2026-10-22',2,'Ivy Inquirer',2,'beds24')`);
  add.run(4, 'inquiry'); add.run(5, 'request'); add.run(6, 'deleted'); add.run(7, 'block');
  // Before, during, on the would-be checkout day, the day after, and weeks later.
  for (const id of [4, 5, 6, 7]) for (const when of ['2026-10-10T20:00:00Z', '2026-10-21T20:00:00Z', '2026-10-22T20:00:00Z', '2026-10-23T20:00:00Z', '2026-11-20T20:00:00Z']) {
    const G = guideFor(db, id, T(when)), page = renderGuide(G, { token: 'x' });
    assert.equal(G.phase, id === 6 ? 'cancelled' : 'pending');
    assert.match(page, id === 6 ? /This booking was cancelled/ : /isn&#39;t confirmed yet|isn't confirmed yet/);
    for (const secret of ['cowboys2026', 'Retreat-5G', 'gas meter', '4321', '1234 Grand', '307-555-0100', 'No parties']) assert.ok(!page.includes(secret), `booking ${id} at ${when} doesn't see ${secret}`);
    assert.equal(G.guide.wifiPassword, '');
  }
});

test('a direct guest who has not checked in online yet does not get the Wi-Fi password either', () => {
  const db = setup();
  saveGuide(db, 500, { requireDirect: true });
  const at = T('2026-10-20T20:00:00Z');
  assert.equal(guideFor(db, 2, at).guide.wifiPassword, '');
  assert.ok(!renderGuide(guideFor(db, 2, at), { token: 'x' }).includes('cowboys2026'));
  assert.equal(guideFor(db, 1, at).guide.wifiPassword, 'cowboys2026', 'an Airbnb guest is not asked, so sees it');
  saveCheckin(db, 2, { name: 'Dee Direct', agree: true, idDataUrl: PNG }, {}, at);
  assert.equal(checkinFor(db, 2).signed_at, '2026-10-20T20:00:00.000Z');
  assert.equal(guideFor(db, 2, at).guide.wifiPassword, 'cowboys2026');
});

test('the check-in upload is limited per booking and per address', () => {
  const t0 = T('2026-10-19T15:00:00Z');
  for (let i = 0; i < 8; i++) assert.equal(checkinAllowed(901, `10.0.0.${i}`, t0 + i), true);
  assert.equal(checkinAllowed(901, '10.0.0.99', t0 + 60e3), false, 'a ninth try on one booking within ten minutes');
  assert.equal(checkinAllowed(902, '10.0.0.98', t0 + 60e3), true, 'another booking is not affected');
  assert.equal(checkinAllowed(901, '10.0.0.97', t0 + 11 * 60e3), true, 'and it opens again later');
  for (let i = 0; i < 20; i++) assert.equal(checkinAllowed(1000 + i, '10.9.9.9', t0), true);
  assert.equal(checkinAllowed(2000, '10.9.9.9', t0 + 1), false, 'one address trying many links');
});

test('the ID photo upload works when the browser cannot shrink the photo, or says so plainly', async () => {
  const db = setup();
  saveGuide(db, 500, { requireDirect: true });
  const page = renderGuide(guideFor(db, 2, T('2026-10-19T15:00:00Z')), { token: guideToken(db, 2) });
  const script = page.match(/<script>([\s\S]*)<\/script>/)[1];
  // Just enough of a browser to run the page's own script. `can` says what this "browser" manages to do with the photo.
  const submit = async (file, can) => {
    const posted = [], errBox = { textContent: '' }, button = { disabled: false, textContent: 'Check in' };
    const form = { elements: { idphoto: { files: [file] }, fullname: { value: 'Dee Direct' }, agree: { checked: true } }, querySelector: () => button };
    const canvas = () => ({ getContext: () => ({ drawImage() { if (!can.draw) throw new Error('tainted'); } }), toDataURL: () => (can.jpeg === false ? 'data:image/png;base64,AAAA' : 'data:image/jpeg;base64,SHRUNK') });
    class Image { set src(v) { queueMicrotask(() => (can.img ? (this.naturalWidth = 4000, this.naturalHeight = 3000, this.onload()) : this.onerror())); } }
    class FileReader { readAsDataURL(f) { queueMicrotask(() => { this.result = `data:${f.type};base64,ORIGINAL`; this.onload(); }); } }
    const sandbox = { document: { querySelectorAll: () => [], getElementById: id => (id === 'ck' ? form : errBox), createElement: canvas }, localStorage: { getItem: () => null, setItem() {} },
      navigator: {}, location: { pathname: '/guide/tok/', reload() { posted.push('reloaded'); } }, URL: { createObjectURL: () => 'blob:x' }, Image, FileReader, queueMicrotask,
      fetch: async (url, o) => { posted.push([url, JSON.parse(o.body).idDataUrl]); return { ok: true, json: async () => ({}) }; } };
    if (can.bitmap !== undefined) sandbox.createImageBitmap = async () => { if (!can.bitmap) throw new Error('InvalidStateError'); return { width: 4000, height: 3000 }; };
    vm.runInNewContext(script, sandbox);
    await form.onsubmit({ preventDefault() {} });
    return { posted, error: errBox.textContent, button };
  };
  const jpeg = { type: 'image/jpeg', size: 2e6 }, heic = { type: 'image/heic', size: 2e6 };
  assert.deepEqual((await submit(jpeg, { bitmap: true, draw: true })).posted, [['/guide/tok/checkin', 'data:image/jpeg;base64,SHRUNK'], 'reloaded'], 'the usual way');
  assert.deepEqual((await submit(heic, { bitmap: false, img: true, draw: true })).posted[0][1], 'data:image/jpeg;base64,SHRUNK', 'createImageBitmap fails: decoded through an <img>');
  assert.deepEqual((await submit(jpeg, { img: true, draw: true })).posted[0][1], 'data:image/jpeg;base64,SHRUNK', 'no createImageBitmap at all');
  assert.deepEqual((await submit(jpeg, { bitmap: false, img: false })).posted[0][1], 'data:image/jpeg;base64,ORIGINAL', 'cannot be drawn, but it is a JPEG: sent as it is');
  assert.deepEqual((await submit(jpeg, { bitmap: true, draw: true, jpeg: false })).posted[0][1], 'data:image/jpeg;base64,ORIGINAL', 'a canvas that gives no JPEG back');
  const stuck = await submit(heic, { bitmap: false, img: false });
  assert.deepEqual(stuck.posted, []);
  assert.match(stuck.error, /couldn't be read on this device.*JPEG or PNG/);
  assert.deepEqual([stuck.button.disabled, stuck.button.textContent], [false, 'Check in'], 'and the guest can try again');
  assert.match((await submit({ type: 'image/png', size: 9e6 }, { bitmap: false, img: false })).error, /under 5 MB/);
});

test('a deleted ID photo is gone from the database file, not just unlinked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'str-guide-'));
  try {
    const path = join(dir, 'str.db'), db = openDb(path);
    db.exec("INSERT INTO properties(id,name,city) VALUES(500,'Laramie Retreat','Laramie'); INSERT INTO rooms(id,property_id,name) VALUES(600,500,'Whole house');");
    db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,adults,source) VALUES(2,500,600,'confirmed','Direct','2026-10-20','2026-10-22',2,'Dee Direct',2,'beds24')`).run();
    const marker = Buffer.from('IDPHOTO-MARKER-'.repeat(4000));   // a 60 KB "photo"
    saveCheckin(db, 2, { name: 'Dee Direct', agree: true, idDataUrl: 'data:image/jpeg;base64,' + marker.toString('base64') }, {}, T('2026-10-19T12:00:00Z'));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const copies = () => readFileSync(path).toString('latin1').split('IDPHOTO-MARKER-').length - 1;
    assert.ok(copies() > 0, 'stored');
    assert.equal(pruneCheckins(db, '2026-12-16'), 1);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(copies(), 0);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
