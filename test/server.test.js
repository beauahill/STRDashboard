import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeAnthropic } from './fake-anthropic.js';

const SERVER = new URL('../server/index.js', import.meta.url).pathname;
// PORT=0 lets the OS pick a free port; the server logs the one it got.
function start(env) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    env: { PATH: process.env.PATH, PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', port;
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  const exited = new Promise(r => child.on('exit', code => r(code)));
  const ready = new Promise((ok, no) => {
    child.stdout.on('data', () => { const m = out.match(/STR Dashboard on http:\/\/[^:]+:(\d+)/); if (m) { port = m[1]; ok(); } });
    exited.then(code => no(new Error(`exited ${code}: ${out}`)));
  });
  ready.catch(() => {}); // tests that expect a startup failure never await this
  return { child, ready, exited, output: () => out, url: p => `http://127.0.0.1:${port}${p}` };
}

const tmp = () => mkdtempSync(join(tmpdir(), 'str-'));
// Every write to /api/* must say it's JSON (a browser can't send that cross-site without a preflight).
const JSON_H = { 'content-type': 'application/json' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('password-protected server: health, login, lockout, logout', async t => {
  const s = start({ APP_PASSWORD: 'hunter2', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;

  assert.equal((await fetch(s.url('/healthz'))).status, 200);
  assert.equal((await fetch(s.url('/api/status'))).status, 401);

  // Railway's proxy appends the visitor's address as the last X-Forwarded-For hop; whatever the visitor sent comes first.
  const login = (password, ip = '1.1.1.1', forged = null) => fetch(s.url('/api/login'), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': forged ? `${forged}, ${ip}` : ip, 'x-real-ip': forged || ip },
    body: JSON.stringify({ password }),
  });

  const ok = await login('hunter2');
  assert.equal(ok.status, 200);
  const sid = ok.headers.get('set-cookie').split(';')[0];
  const status = await fetch(s.url('/api/status'), { headers: { cookie: sid } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).auth, true);
  assert.equal((await fetch(s.url('/api/status'), { headers: { cookie: 'sid=123.forged' } })).status, 401);

  for (let i = 0; i < 10; i++) assert.equal((await login('nope', '2.2.2.2', `9.9.9.${i}`)).status, 401);
  assert.equal((await login('hunter2', '2.2.2.2', '8.8.8.8')).status, 429, 'locked out after 10 failures, whatever addresses the client claims');
  assert.equal((await login('hunter2', '3.3.3.3')).status, 200, 'other IPs unaffected');
  assert.equal((await fetch(s.url('//a:b'))).status, 400, 'a malformed request target is a 400, not a crash');
  assert.equal((await fetch(s.url('/healthz'))).status, 200, 'still running');

  const secure = await fetch(s.url('/api/login'), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: '{"password":"hunter2"}',
  });
  assert.match(secure.headers.get('set-cookie'), /; Secure/);

  const out = await fetch(s.url('/api/logout'), { method: 'POST', headers: JSON_H });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
});

test('Railway: refuses to start without APP_PASSWORD', async () => {
  const s = start({ RAILWAY_PROJECT_ID: 'x', RAILWAY_VOLUME_MOUNT_PATH: tmp() });
  assert.equal(await s.exited, 1);
  assert.match(s.output(), /APP_PASSWORD is not set/);
});

test('Railway: refuses to start without a volume', async () => {
  const s = start({ RAILWAY_PROJECT_ID: 'x', APP_PASSWORD: 'pw' });
  assert.equal(await s.exited, 1);
  assert.match(s.output(), /No volume attached/);
});

test('Railway: stores the database on the volume', async t => {
  const vol = tmp();
  const s = start({ RAILWAY_PROJECT_ID: 'x', APP_PASSWORD: 'pw', RAILWAY_VOLUME_MOUNT_PATH: vol });
  t.after(() => s.child.kill());
  await s.ready;
  assert.equal((await fetch(s.url('/healthz'))).status, 200);
  assert.ok(existsSync(join(vol, 'str.db')));
});

test('shuts down cleanly on SIGTERM', async () => {
  const s = start({ DB_PATH: join(tmp(), 'db.sqlite') });
  await s.ready;
  s.child.kill('SIGTERM');
  assert.equal(await s.exited, 0);
});

test('SIGTERM does not wait on a connection that was opened and never used', async () => {
  const s = start({ DB_PATH: join(tmp(), 'db.sqlite') });
  await s.ready;
  // Browsers open spare connections ahead of time; one of those must not hold the shutdown for seconds.
  const spare = connect(Number(new URL(s.url('/')).port), '127.0.0.1');
  spare.on('error', () => {});
  await new Promise(ok => spare.once('connect', ok));
  assert.equal((await fetch(s.url('/healthz'))).status, 200);
  const t0 = performance.now();
  s.child.kill('SIGTERM');
  assert.equal(await s.exited, 0);
  assert.ok(performance.now() - t0 < 3000, `took ${Math.round(performance.now() - t0)} ms`);
  spare.destroy();
});

test('Railway: the login guard counts visitors by X-Real-IP, not by a proxy hop they all share', async t => {
  const s = start({ RAILWAY_PROJECT_ID: 'x', APP_PASSWORD: 'correct horse battery', RAILWAY_VOLUME_MOUNT_PATH: tmp() });
  t.after(() => s.child.kill());
  await s.ready;
  // Every request arrives with the same last X-Forwarded-For hop (an internal proxy); X-Real-IP is the visitor.
  const login = (password, realIp) => fetch(s.url('/api/login'), {
    method: 'POST', headers: { ...JSON_H, 'x-forwarded-for': `${realIp.split(',')[0]}, 100.64.0.2`, 'x-real-ip': realIp }, body: JSON.stringify({ password }) });
  for (let i = 0; i < 10; i++) assert.equal((await login('nope', '203.0.113.9')).status, 401);
  assert.equal((await login('correct horse battery', '203.0.113.9')).status, 429, 'the guesser is stopped');
  assert.equal((await login('correct horse battery', '198.51.100.7')).status, 200, 'the owner, elsewhere, is not');
  // A value the visitor sends along arrives in front of the edge's own; only the last one counts.
  for (let i = 0; i < 10; i++) assert.equal((await login('nope', `9.9.9.${i}, 203.0.113.50`)).status, 401);
  assert.equal((await login('correct horse battery', '8.8.8.8, 203.0.113.50')).status, 429, 'claiming other addresses buys no extra attempts');
});

test('the bookings list says when it was cut off at 500', async t => {
  const { openDb } = await import('../server/db.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  db.exec("INSERT INTO properties(id,name) VALUES(1,'House'); INSERT INTO rooms(id,property_id,name) VALUES(10,1,'House')");
  const add = db.prepare("INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights) VALUES(?,1,10,?,'Airbnb','2026-01-01','2026-01-02',1)");
  for (let i = 1; i <= 501; i++) add.run(i, i > 499 ? 'cancelled' : 'confirmed');
  db.close();
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const all = await fetch(s.url('/api/bookings'), { headers: { cookie: sid } });
  assert.equal(all.headers.get('x-truncated'), '1');
  assert.equal((await all.json()).length, 500);
  const some = await fetch(s.url('/api/bookings?status=confirmed'), { headers: { cookie: sid } });
  assert.equal(some.headers.get('x-truncated'), null);
  assert.equal((await some.json()).length, 499);
});

function fakeBeds24() {
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const body = u.pathname.endsWith('/authentication/setup') ? { token: 't', refreshToken: 'r', expiresIn: 86400 }
      : u.pathname.endsWith('/properties') ? { data: [{ id: 555001, name: 'Real Cabin', roomTypes: [{ id: 777001, name: 'Main', qty: 1 }] }], pages: {} }
      : u.pathname.endsWith('/bookings') ? { data: [{ id: 88800001, propertyId: 555001, roomId: 777001, status: 'confirmed', channel: 'airbnb',
          arrival: '2026-10-01', departure: '2026-10-04', firstName: 'Real', lastName: 'Guest', price: 600 }], pages: {} }
      : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body || { error: 'nope' }));
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

test('connecting to Beds24 clears demo data and blocks reloading it', async t => {
  const beds = await fakeBeds24();
  t.after(() => beds.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (path, method = 'GET', body) => fetch(s.url(path), { method, headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));

  assert.equal((await call('/api/demo', 'POST')).status, 200);
  assert.equal((await call('/api/properties')).json.length, 3);

  const c = await call('/api/connect', 'POST', { inviteCode: 'abc' });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const props = (await call('/api/properties')).json;
  assert.deepEqual(props.map(p => p.name), ['Real Cabin']);
  const bookings = (await call('/api/bookings')).json;
  assert.deepEqual(bookings.map(b => b.guest_name), ['Real Guest']);
  const st = (await call('/api/status')).json;
  assert.equal(st.connected, true); assert.equal(st.demo, false);

  assert.equal((await call('/api/demo', 'POST')).status, 400);
});

test('on startup, demo data left next to a Beds24 connection is removed', async t => {
  const { openDb, setSetting } = await import('../server/db.js');
  const { loadDemo } = await import('../server/demo.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  loadDemo(db);
  setSetting(db, 'beds24_refresh_token', 'r');
  db.close();

  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  assert.deepEqual(await (await fetch(s.url('/api/properties'), { headers: { cookie: sid } })).json(), []);
});

test('Guesty import endpoints: preview, import, bad file, remove', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (path, body) => fetch(s.url(path), { method: 'POST', headers: { cookie: sid, ...JSON_H }, body: JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  const csv = 'CHECK-IN,CHECK-OUT,CONFIRMATION CODE,LISTING,GUEST,STATUS,SOURCE,ACCOMMODATION FARE\n' +
    '2025-06-01,2025-06-04,GY-1,Laramie House,Pat,Confirmed,Airbnb,450\n2025-07-01,2025-07-02,GY-2,Laramie House,Ina,Inquiry,Airbnb,\n';

  const prev = await call('/api/import/guesty/preview', { csv });
  assert.equal(prev.status, 200);
  assert.equal(prev.json.summary.imported, 1);
  assert.deepEqual(prev.json.rooms, []);
  assert.ok(!JSON.stringify(prev.json).includes('Pat'), 'preview carries no guest details');

  const bad = await call('/api/import/guesty/preview', { csv: 'a,b\n1,2' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /Guesty/);

  const imp = await call('/api/import/guesty', { csv, mapping: { 'Laramie House': 'new' } });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  const status = await (await fetch(s.url('/api/status'), { headers: { cookie: sid } })).json();
  assert.equal(status.guestyImported, 1);
  assert.equal(status.empty, false);
  const get = async p => (await fetch(s.url(p), { headers: { cookie: sid } })).json();
  assert.equal((await get('/api/properties')).length, 1, 'the history sits in a placeholder property');
  assert.deepEqual((await get('/api/automations')).properties, [], 'which is not a place to send guest messages for');

  assert.deepEqual((await call('/api/import/guesty/remove', {})).json, { removed: 1 });
  const big = await call('/api/import/guesty/preview', { csv: 'x'.repeat(31e6) });
  assert.equal(big.status, 413);
});

/** Fake Beds24 with a calendar that remembers writes, and configurable token scopes. */
function fakeBeds24WithCalendar(scopes) {
  const cal = new Map(), posts = [];
  const iso = t => new Date(t).toISOString().slice(0, 10);
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let raw = ''; for await (const c of req) raw += c;
    const send = (status, b) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname.endsWith('/authentication/setup')) return send(200, { token: 't', refreshToken: 'r', expiresIn: 86400 });
    if (u.pathname.endsWith('/authentication/details')) return send(200, { validToken: true, token: { scopes } });
    if (u.pathname.endsWith('/properties')) return send(200, { data: [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }], pages: {} });
    if (u.pathname.endsWith('/bookings')) return send(200, { data: [], pages: {} });
    if (u.pathname.endsWith('/inventory/rooms/calendar') && req.method === 'GET') {
      const calendar = [];
      for (let t = Date.parse(u.searchParams.get('startDate')); t <= Date.parse(u.searchParams.get('endDate')); t += 86400000) {
        calendar.push({ from: iso(t), to: iso(t), price1: 180, minStay: 2, numAvail: 1, override: 'none', ...cal.get(iso(t)) });
      }
      return send(200, { data: [{ roomId: 600, propertyId: 500, calendar }], pages: {} });
    }
    if (u.pathname.endsWith('/inventory/rooms/calendar') && req.method === 'POST') {
      if (!scopes.some(s => /^(write|all):inventory$/.test(s))) return send(403, { success: false, error: 'missing write:inventory scope' });
      const body = JSON.parse(raw); posts.push(body);
      for (const r of body[0].calendar) for (let t = Date.parse(r.from); t <= Date.parse(r.to); t += 86400000) {
        const { from, to, ...v } = r; cal.set(iso(t), { ...cal.get(iso(t)), ...v });
      }
      return send(201, [{ success: true, modified: {} }]);
    }
    send(404, { error: 'nope' });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ srv, posts })));
}

async function connectedApp(t, scopes) {
  const beds = await fakeBeds24WithCalendar(scopes);
  t.after(() => beds.srv.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.srv.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (path, body) => fetch(s.url(path), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/connect', { inviteCode: 'abc' })).status, 200);
  return { call, posts: beds.posts };
}

test('Rates: prices load from Beds24, preview, save, and show in the change log', async t => {
  const { call, posts } = await connectedApp(t, ['all:bookings', 'all:inventory', 'read:properties']);
  const today = new Date().toISOString().slice(0, 10);
  const d = n => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10);

  const rates = (await call(`/api/rates?start=${today}&days=10`)).json;
  assert.equal(rates.canWrite, true);
  assert.equal(rates.room.id, 600);
  assert.equal(rates.days[0].price, 180);
  assert.equal((await call('/api/status')).json.scopes.length, 3);

  const body = { roomId: 600, from: d(2), to: d(4), price: 225, minStay: 3 };
  const prev = await call('/api/rates/preview', body);
  assert.equal(prev.status, 200);
  assert.equal(prev.json.changes.length, 3);
  assert.equal(posts.length, 0, 'preview never writes');

  const saved = await call('/api/rates/apply', body);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.applied, 3);
  assert.deepEqual(saved.json.warnings, []);
  assert.deepEqual(posts[0], [{ roomId: 600, calendar: [{ from: d(2), to: d(4), price1: 225, minStay: 3 }] }]);

  const after = (await call(`/api/rates?start=${d(2)}&days=3`)).json;
  assert.deepEqual(after.days.map(x => [x.price, x.minStay]), [[225, 3], [225, 3], [225, 3]]);
  assert.equal(after.changes[0].summary, 'Price $225 · Min stay 3 nights');

  assert.equal((await call('/api/rates/preview', { ...body, from: d(-3) })).status, 400);
});

test('Rate guard over HTTP: status on the Pricing page, nights beyond the first year priced, raise and leave', async t => {
  const { call, posts } = await connectedApp(t, ['all:bookings', 'all:inventory', 'read:properties']);
  assert.equal((await call('/api/pricing/settings', { roomId: 600, base: 400 })).status, 200);
  assert.equal((await call('/api/sync', {})).status, 200);
  const P = (await call('/api/pricing?roomId=600')).json;
  assert.equal(P.guard.on, true);
  assert.ok(P.guard.through, 'the guard has run and knows how far it has looked');
  assert.ok(posts.length >= 1, 'nights beyond the first year were priced straight away');
  assert.ok(posts.flat().every(r => r.roomId === 600 && r.calendar.every(c => c.price1 >= 180)), 'never lowered');

  assert.equal((await call('/api/pricing/guard', { roomId: 600, action: 'sideways' })).status, 400);
  assert.equal((await call('/api/pricing/guard', { roomId: 999, action: 'raise' })).status, 400);
  const before = posts.length;
  const raised = await call('/api/pricing/guard', { roomId: 600, action: 'raise' });
  assert.equal(raised.status, 200, JSON.stringify(raised.json));
  if (P.guard.review?.length) assert.ok(posts.length > before, 'the listed nights went to Beds24');
  assert.equal((await call('/api/pricing/guard', { roomId: 600, action: 'dismiss' })).status, 200);
  assert.deepEqual((await call('/api/pricing?roomId=600')).json.guard.review, []);
  assert.deepEqual((await call('/api/summary')).json.rateGuard, []);
});

test('Rate guard over HTTP: a read-only invite code is refused with the reason', async t => {
  const { call, posts } = await connectedApp(t, ['read:bookings', 'read:inventory']);
  await call('/api/pricing/settings', { roomId: 600, base: 400 });
  await call('/api/sync', {});
  const r = await call('/api/pricing/guard', { roomId: 600, action: 'raise' });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /write access to Inventory/);
  assert.equal(posts.length, 0);
  assert.match((await call('/api/summary')).json.rateGuard[0].title, /./, 'the dashboard says the guard could not act');
});

test('Rates: a read-only invite code can view but not save', async t => {
  const { call, posts } = await connectedApp(t, ['read:bookings', 'read:inventory']);
  const today = new Date().toISOString().slice(0, 10);
  const rates = (await call(`/api/rates?start=${today}&days=5`)).json;
  assert.equal(rates.canWrite, false);
  assert.equal(rates.days[0].price, 180, 'prices still visible');
  const res = await call('/api/rates/apply', { roomId: 600, from: today, to: today, price: 250 });
  assert.equal(res.status, 403);
  assert.match(res.json.error, /write access to Inventory/);
  assert.equal(posts.length, 0);
});

/** Fake Seam HTTP API: two Yale locks with a cleaner code set in the Yale app. */
function fakeSeamServer() {
  const managed = new Map(), calls = [];
  const unmanaged = [
    { access_code_id: 'u-front', device_id: 'front', name: 'Cleaner', code: '0198', is_managed: false, status: 'set' },
    { access_code_id: 'u-back', device_id: 'back', name: 'Cleaner', code: '0198', is_managed: false, status: 'set' },
  ];
  let n = 0;
  const srv = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ path: req.url, auth: req.headers.authorization, body });
    const send = (status, b) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.headers.authorization === 'Bearer seam_emptykey_1111111') return send(200, { devices: [] });   // a key for another, empty workspace
    if (req.headers.authorization !== 'Bearer seam_testkey_1234567') return send(401, { error: { type: 'unauthorized', message: 'bad key' } });
    switch (req.url) {
      case '/devices/list': return send(200, { devices: [
        { device_id: 'front', display_name: 'Front Door', device_type: 'yale_lock', can_program_online_access_codes: true, properties: { online: true, battery_level: 0.9 } },
        { device_id: 'back', display_name: 'Back Door', device_type: 'yale_lock', can_program_online_access_codes: true, properties: { online: false, battery_level: 0.2 } }] });
      case '/access_codes/list': return send(200, { access_codes: [...managed.values()].filter(c => c.device_id === body.device_id) });
      case '/access_codes/unmanaged/list': return send(200, { access_codes: unmanaged.filter(c => c.device_id === body.device_id) });
      case '/access_codes/create': { const c = { access_code_id: `ac${++n}`, status: 'unset', errors: [], warnings: [], is_managed: true, ...body }; managed.set(c.access_code_id, c); return send(200, { access_code: c }); }
      case '/access_codes/update': Object.assign(managed.get(body.access_code_id), body); return send(200, {});
      case '/access_codes/delete': managed.delete(body.access_code_id); return send(200, {});
      case '/access_codes/unmanaged/convert_to_managed': {
        const i = unmanaged.findIndex(c => c.access_code_id === body.access_code_id);
        managed.set(body.access_code_id, { ...unmanaged.splice(i, 1)[0], is_managed: true, errors: [] }); return send(200, {});
      }
      case '/connect_webviews/create': return send(200, { connect_webview: { connect_webview_id: 'cw1', url: 'https://connect.getseam.com/cw/abc', status: 'pending' } });
    }
    send(404, { error: { message: 'unknown route' } });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ srv, calls, managed })));
}

test('Locks: connect Seam, assign locks, automatic guest codes, change a Yale-app code', async t => {
  const seam = await fakeSeamServer();
  t.after(() => seam.srv.close());
  const { openDb } = await import('../server/db.js');
  const { upsertProperties, upsertBookings } = await import('../server/sync.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver' }).format(new Date());
  const d = n => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10);
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  upsertBookings(db, [{ id: 42, propertyId: 500, roomId: 600, status: 'confirmed', channel: 'airbnb', arrival: d(1), departure: d(4), firstName: 'Pat', phone: '+1 307 555 4242', price: 500 }]);
  db.close();

  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path, SEAM_BASE: `http://127.0.0.1:${seam.srv.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));

  assert.equal((await call('/api/locks')).json.configured, false);
  assert.equal((await call('/api/locks/key', { apiKey: 'not-a-key' })).status, 400);
  assert.deepEqual((await call('/api/locks/key', { apiKey: 'seam_testkey_1234567' })).json, { locks: 2 });
  assert.ok(seam.calls.every(c => c.auth === 'Bearer seam_testkey_1234567'));

  let L = (await call('/api/locks')).json;
  assert.equal(L.keyHint, '…4567');
  assert.ok(!JSON.stringify(L).includes('seam_testkey'), 'the API key is never sent back to the browser');
  assert.deepEqual(L.locks.map(l => [l.name, l.online]), [['Back Door', 0], ['Front Door', 1]]);
  assert.equal(L.otherCodes[0].name, 'Cleaner');

  for (const id of ['front', 'back']) assert.equal((await call('/api/locks/assign', { deviceId: id, roomId: 600 })).status, 200);
  assert.equal(seam.managed.size, 0, 'nothing is created while automatic codes are off');
  const on = await call('/api/locks/settings', { auto: true });
  assert.equal(on.json.doors.created, 2);
  assert.ok([...seam.managed.values()].every(c => c.code === '4242'));

  const sum = (await call('/api/summary')).json;
  assert.equal(sum.doors[42].code, '4242');
  assert.deepEqual(sum.doorAlerts, []);

  L = (await call('/api/locks')).json;
  assert.equal(L.guestCodes[0].door.code, '4242');
  assert.equal(L.guestCodes[0].phone, undefined, 'phone numbers are not sent to the Locks page');
  const cleaner = L.otherCodes.find(c => c.name === 'Cleaner');
  assert.equal((await call('/api/locks/code/change', { entries: cleaner.locks, code: '5150' })).status, 200);
  assert.ok(['u-front', 'u-back'].every(id => seam.managed.get(id).code === '5150'));
  assert.equal((await call('/api/locks/code/change', { entries: [{ deviceId: 'elsewhere', accessCodeId: 'x' }], code: '1111' })).status, 400);

  const clash = await call('/api/locks/booking-code', { bookingId: 42, code: '5150' });
  assert.equal(clash.status, 400);
  assert.match(clash.json.error, /already used by "Cleaner"/);
  assert.equal((await call('/api/locks/booking-code', { bookingId: 42, code: '777888' })).status, 200);
  assert.ok([...seam.managed.values()].filter(c => c.name?.startsWith('Pat')).every(c => c.code === '777888'));

  assert.equal((await call('/api/locks/connect', {})).json.url, 'https://connect.getseam.com/cw/abc');
  assert.equal((await call('/api/locks/settings', { checkin: 'noon' })).status, 400);
  // A wrong key (rejected by Seam, or one that lists no locks) can't wipe the working connection.
  for (const apiKey of ['seam_wrongkey_0000000', 'seam_emptykey_1111111']) {
    assert.equal((await call('/api/locks/key', { apiKey })).status, 400, apiKey);
    assert.equal((await call('/api/locks')).json.keyHint, '…4567', `the working key stays after ${apiKey}`);
  }
  assert.equal((await call('/api/locks')).json.locks.length, 2, 'and so do its locks');
  // Changing a Yale-app code to a guest's code would swap it from under them.
  const taken = await call('/api/locks/code/change', { entries: cleaner.locks, code: '777888' });
  assert.equal(taken.status, 400);
  assert.match(taken.json.error, /Pat.*door code/);
});

/** Fake Beds24 with a message log (GET/POST/PATCH /bookings/messages). */
function fakeBeds24Messages() {
  const msgs = [{ id: 1, bookingId: 10, source: 'guest', message: 'Is there parking?', time: new Date(Date.now() - 3600e3).toISOString(), read: false }];
  const calls = [];
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let raw = ''; for await (const c of req) raw += c;
    const send = (status, b) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname.endsWith('/bookings/messages')) calls.push({ method: req.method, query: Object.fromEntries(u.searchParams), body: raw && JSON.parse(raw) });
    if (u.pathname.endsWith('/authentication/setup')) return send(200, { token: 't', refreshToken: 'r', expiresIn: 86400 });
    if (u.pathname.endsWith('/authentication/details')) return send(200, { token: { scopes: ['all:bookings'] } });
    if (u.pathname.endsWith('/properties')) return send(200, { data: [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }], pages: {} });
    if (u.pathname.endsWith('/bookings/messages')) {
      if (req.method === 'GET') {
        const ids = u.searchParams.getAll('bookingId').map(Number);
        return send(200, { data: msgs.filter(m => !ids.length || ids.includes(m.bookingId)), pages: {} });
      }
      if (req.method === 'POST') {
        for (const m of JSON.parse(raw)) msgs.push({ id: msgs.length + 1, bookingId: m.bookingId, source: 'host', message: m.message, time: new Date().toISOString(), read: true });
        return send(201, [{ success: true }]);
      }
      if (req.method === 'PATCH') { for (const m of msgs) if (u.searchParams.getAll('bookingId').map(Number).includes(m.bookingId)) m.read = true; return send(200, {}); }
    }
    if (u.pathname.endsWith('/bookings')) return send(200, { data: [{ id: 10, propertyId: 500, roomId: 600, status: 'confirmed', channel: 'airbnb',
      arrival: new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 10), departure: new Date(Date.now() + 6 * 86400e3).toISOString().slice(0, 10), firstName: 'Jordan',
      bookingTime: new Date(Date.now() - 600e3).toISOString() }], pages: {} });   // made ten minutes ago
    if (u.pathname.endsWith('/inventory/rooms/calendar')) return send(200, { data: [], pages: {} });
    send(404, { error: 'nope' });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ srv, calls, msgs })));
}

test('Inbox: messages sync, unread badge, open marks read, reply sends, polling is rate-limited', async t => {
  const beds = await fakeBeds24Messages();
  t.after(() => beds.srv.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.srv.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/connect', { inviteCode: 'abc' })).status, 200);

  assert.equal((await call('/api/status')).json.unreadMessages, 1);
  const inbox = (await call('/api/inbox')).json;
  assert.equal(inbox.conversations[0].guest_name, 'Jordan');
  assert.equal(inbox.conversations[0].unread, 1);

  const th = (await call('/api/inbox/thread?booking=10')).json;
  assert.equal(th.messages[0].body, 'Is there parking?');
  assert.equal(th.canReply, true);

  assert.deepEqual((await call('/api/inbox/read', { bookingId: 10 })).json, { changed: 1 });
  assert.deepEqual(beds.calls.find(c => c.method === 'PATCH'), { method: 'PATCH', query: { bookingId: '10' }, body: { read: true } });
  assert.equal((await call('/api/status')).json.unreadMessages, 0);

  const sent = await call('/api/inbox/send', { bookingId: 10, message: 'Yes, two spots.' });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.deepEqual(beds.calls.find(c => c.method === 'POST').body, [{ bookingId: 10, message: 'Yes, two spots.' }]);
  assert.equal(sent.json.messages.at(-1).body, 'Yes, two spots.');
  assert.equal((await call('/api/inbox/send', { bookingId: 10, message: '' })).status, 400);

  beds.msgs.push({ id: 99, bookingId: 10, source: 'guest', message: 'Thanks!', time: new Date().toISOString(), read: false });
  const gets = () => beds.calls.filter(c => c.method === 'GET' && c.query.maxAge).length;
  const before = gets();
  assert.equal((await call('/api/inbox/refresh', {})).json.unread, 1);
  await call('/api/inbox/refresh', {});
  assert.equal(gets() - before, 1, 'a second refresh within 30 seconds does not call Beds24 again');

  const replies = (await call('/api/replies')).json;
  assert.equal(replies.length, 4);
  assert.equal((await call('/api/replies', { title: 'Wi-Fi', body: 'Network: LaramieGuest' })).status, 200);
  assert.equal((await call('/api/replies')).json.length, 5);
});

test('Turno feed URL works without login, only with the right secret, and stops after regenerating', async t => {
  const { openDb } = await import('../server/db.js');
  const { upsertProperties, upsertBookings } = await import('../server/sync.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  const day = n => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  upsertBookings(db, [{ id: 1, propertyId: 500, roomId: 600, status: 'confirmed', arrival: day(2), departure: day(5), numAdult: 2 }]);
  db.close();
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const cl = await (await fetch(s.url('/api/cleaning'), { headers: { cookie: sid } })).json();
  const feedPath = new URL(cl.feeds[0].url).pathname;
  const ok = await fetch(s.url(feedPath));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /text\/calendar/);
  assert.match(await ok.text(), /SUMMARY:Reserved \(2 guests\)/);
  assert.equal((await fetch(s.url(feedPath.replace(/\/cal\/[^/]+/, '/cal/wrongwrongwrongwrongwrong')))).status, 404);
  assert.equal((await fetch(s.url('/api/cleaning'))).status, 401, 'the cleaning page itself still needs login');
  await fetch(s.url('/api/cleaning/regenerate'), { method: 'POST', headers: { cookie: sid, ...JSON_H } });
  assert.equal((await fetch(s.url(feedPath))).status, 404, 'old link stops working');
});

test('Automations: a due message for a newly synced booking is sent through Beds24 once', async t => {
  const beds = await fakeBeds24Messages();
  t.after(() => beds.srv.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.srv.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));

  const list = (await call('/api/automations')).json;
  assert.equal(list.automations.length, 8);
  assert.equal((await call('/api/automations', { name: 'x', body: '', anchor: 'booked' })).status, 400);
  // Due 4 days before arrival, i.e. already in the past for this booking: it's sent only because the booking was
  // just made and first appears after the automation was switched on (a last-minute booking).
  const { json: { id } } = await call('/api/automations', { name: 'Hello', anchor: 'arrival', offset_days: -4, at_time: '00:00', body: 'Hi {guest_first_name}, see you soon at {property_name}!' });
  await call('/api/automations/enable', { id, enabled: true });
  assert.equal((await call('/api/connect', { inviteCode: 'abc' })).status, 200);   // first sync runs automations

  const posts = beds.calls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(p => p.body), [[{ bookingId: 10, message: 'Hi Jordan, see you soon at Laramie Retreat!' }]]);
  await call('/api/automations/run', {});
  assert.equal(beds.calls.filter(c => c.method === 'POST').length, 1, 'not sent twice');
  const after = (await call('/api/automations')).json;
  assert.equal(after.history[0].status, 'sent');

  const pv = await call('/api/automations/preview', { body: 'Code {door_code}, Wi-Fi {wifi_password}', bookingId: 10 });
  assert.deepEqual(pv.json.missing, ['door_code', 'wifi_password']);
  assert.equal((await call('/api/property-vars', { propertyId: 500, vars: { wifi_password: 'pokes' } })).status, 200);
  assert.deepEqual((await call('/api/automations/preview', { body: 'Wi-Fi {wifi_password}', bookingId: 10 })).json, { text: 'Wi-Fi pokes', missing: [] });
});

test('Direct bookings over HTTP: no Beds24 send, the message to send by hand needs attention until marked sent', async t => {
  const { openDb, setSetting } = await import('../server/db.js');
  const { upsertProperties, upsertBookings } = await import('../server/sync.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  upsertProperties(db, [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }]);
  const day = n => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  upsertBookings(db, [{ id: 20, propertyId: 500, roomId: 600, status: 'confirmed', channel: 'bookingpage', arrival: day(2), departure: day(5), firstName: 'Dee', lastName: 'Direct', email: 'dee@example.com', phone: '+1 307 555 0101' }]);
  db.exec(`INSERT INTO automations(id,name,anchor,body,enabled) VALUES(1,'Booking confirmation','booked','Hi {guest_first_name}',1);
    INSERT INTO automation_sends(automation_id,booking_id,key,status,error,body,scheduled_at,updated_at) VALUES(1,20,'','manual','Beds24 can''t deliver messages for direct bookings','Hi Dee','${new Date().toISOString()}','${new Date().toISOString()}');
    INSERT INTO messages(id,booking_id,source,body,time) VALUES(1,20,'guest','Hello from your site','${new Date().toISOString()}')`);
  setSetting(db, 'beds24_refresh_token', 'r');   // connected, to a Beds24 that is not there: nothing may be sent to it anyway
  db.close();
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path, BEDS24_BASE: 'http://127.0.0.1:1' });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));

  const th = (await call('/api/inbox/thread?booking=20')).json;
  assert.deepEqual([th.canMessage, th.canReply], [false, true]);
  assert.equal((await call('/api/inbox')).json.conversations[0].canMessage, false);
  assert.deepEqual([th.byHand.email, th.byHand.phone], ['dee@example.com', '+1 307 555 0101'], 'how to reach the guest');
  assert.deepEqual(th.byHand.messages.map(m => [m.automation_id, m.key, m.automation, m.body]), [[1, '', 'Booking confirmation', 'Hi Dee']]);
  const refused = await call('/api/inbox/send', { bookingId: 20, message: 'Hi Dee' });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.error, 'Beds24 can\'t deliver messages for direct bookings. Email or text the guest instead.');

  const [issue] = (await call('/api/summary')).json.automationIssues;
  assert.deepEqual([issue.status, issue.automation_id, issue.booking_id, issue.key, issue.automation, issue.guest_name, issue.body, issue.email, issue.phone],
    ['manual', 1, 20, '', 'Booking confirmation', 'Dee Direct', 'Hi Dee', 'dee@example.com', '+1 307 555 0101']);
  const h = (await call('/api/automations')).json.history[0];
  assert.deepEqual([h.status, h.booking_id, h.body, h.email, h.phone], ['manual', 20, 'Hi Dee', 'dee@example.com', '+1 307 555 0101']);
  assert.equal((await fetch(s.url('/api/automations/manual-sent'), { method: 'POST', headers: JSON_H, body: '{"automationId":1,"bookingId":20,"key":""}' })).status, 401, 'owner only');
  assert.equal((await call('/api/automations/manual-sent', {})).status, 400);
  assert.equal((await call('/api/automations/manual-sent', { automationId: 1, bookingId: 20, key: 'other' })).status, 400);
  assert.deepEqual((await call('/api/automations/manual-sent', { automationId: 1, bookingId: 20, key: '' })).json, { ok: true });
  assert.deepEqual((await call('/api/summary')).json.automationIssues, []);
  assert.equal((await call('/api/automations')).json.history[0].status, 'sent_manual');
  assert.deepEqual((await call('/api/inbox/thread?booking=20')).json.byHand.messages, [], 'nothing left to send, the contact details stay');
});

function fakeBeds24Listing(scopes) {
  const prop = { id: 500, name: 'Laramie Retreat', propertyType: 'house', texts: [{ language: 'en', headline: 'Cozy house', propertyDescription: 'Three bedrooms.' }],
    roomTypes: [{ id: 600, name: 'Whole house', qty: 1, maxPeople: 6, texts: [{ language: 'en', roomDescription: 'Sleeps 6' }] }] };
  const posts = [];
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let raw = ''; for await (const c of req) raw += c;
    const send = (st, b) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname.endsWith('/authentication/setup')) return send(200, { token: 't', refreshToken: 'r', expiresIn: 86400 });
    if (u.pathname.endsWith('/authentication/details')) return send(200, { token: { scopes } });
    if (u.pathname.endsWith('/properties') && req.method === 'GET') return send(200, { data: [prop], pages: {} });
    if (u.pathname.endsWith('/properties') && req.method === 'POST') {
      if (!scopes.some(s => /^(write|all):properties$/.test(s))) return send(403, { success: false, error: 'missing write:properties scope' });
      const [b] = JSON.parse(raw); posts.push(b);
      for (const t of b.texts || []) Object.assign(prop.texts[0], t);
      if (b.name) prop.name = b.name;
      return send(201, [{ success: true }]);
    }
    if (u.pathname.endsWith('/bookings') || u.pathname.endsWith('/calendar') || u.pathname.endsWith('/messages')) return send(200, { data: [], pages: {} });
    send(404, { error: 'nope' });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ srv, posts })));
}

for (const [label, scopes, canSave] of [['write access', ['all:properties', 'all:bookings'], true], ['read-only', ['read:properties', 'read:bookings'], false]]) {
  test(`Listing editor over HTTP (${label})`, async t => {
    const beds = await fakeBeds24Listing(scopes);
    t.after(() => beds.srv.close());
    const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.srv.address().port}` });
    t.after(() => s.child.kill());
    await s.ready;
    const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
    const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
      .then(async r => ({ status: r.status, json: await r.json() }));
    await call('/api/connect', { inviteCode: 'abc' });
    const L = (await call('/api/listing')).json;
    assert.equal(L.canWrite, canSave);
    assert.equal(L.listing.propertyText.headline, 'Cozy house');
    const edited = { ...L.listing, propertyText: { ...L.listing.propertyText, headline: 'Walk to War Memorial Stadium' } };
    const pv = await call('/api/listing/preview', { propertyId: 500, edited });
    assert.deepEqual(pv.json.changes.map(c => [c.label, c.after]), [['Headline', 'Walk to War Memorial Stadium']]);
    const saved = await call('/api/listing/save', { propertyId: 500, edited });
    if (canSave) {
      assert.equal(saved.status, 200, JSON.stringify(saved.json));
      assert.deepEqual(beds.posts, [{ id: 500, texts: [{ language: 'en', headline: 'Walk to War Memorial Stadium' }] }]);
      assert.equal((await call('/api/listing')).json.log[0].ok, 1);
    } else {
      assert.equal(saved.status, 403);
      assert.match(saved.json.error, /write access to Properties/);
      assert.equal(beds.posts.length, 0);
    }
  });
}

test('Analytics and AI assistant over HTTP: key stays on the server, answers come back', async t => {
  const ai = await fakeAnthropic();
  t.after(() => ai.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), ANTHROPIC_BASE_URL: ai.url });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (path, method = 'GET', body) => fetch(s.url(path), { method, headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', 'POST')).status, 200);

  const a = await call('/api/analytics?range=ytd');
  assert.equal(a.status, 200);
  assert.equal(a.json.range, 'ytd');
  assert.ok(a.json.monthly.length > 6 && a.json.channels.length > 0);

  assert.equal((await call('/api/status')).json.ai, false);
  const notSet = await call('/api/ai/ask', 'POST', { question: 'How was September?' });
  assert.equal(notSet.status, 400);
  assert.match(notSet.json.error, /Add your Anthropic API key/);

  const bad = await call('/api/ai/key', 'POST', { apiKey: 'sk-ant-bad-0000000000000000000000' });
  assert.equal(bad.status, 400, 'a rejected key is a 400, not a 401 that would look like a logged-out session');
  const key = 'sk-ant-api03-http-test-key-0000000000';
  const saved = await call('/api/ai/key', 'POST', { apiKey: key });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.keyHint, '…0000');
  for (const path of ['/api/ai', '/api/status', '/api/settings']) {
    const r = await fetch(s.url(path), { headers: { cookie: sid } }).then(r => r.text());
    assert.ok(!r.includes(key), `${path} never contains the key`);
  }
  assert.equal((await call('/api/status')).json.ai, true);

  const ask = await call('/api/ai/ask', 'POST', { question: 'How was January?', history: [] });
  assert.equal(ask.status, 200, JSON.stringify(ask.json));
  assert.match(ask.json.text, /From the data/);
  const booking = (await call('/api/bookings?status=confirmed')).json[0];
  const draft = await call('/api/ai/draft', 'POST', { bookingId: booking.id, instructions: 'keep it short' });
  assert.equal(draft.status, 200, JSON.stringify(draft.json));
  assert.ok(ai.requests.every(r => r.headers['x-api-key'] === key || r.headers['x-api-key']?.includes('bad')));
  const usage = (await call('/api/ai')).json;
  assert.equal(usage.month.requests, 2);
});

test('Phone notifications: test message, then a new guest message is pushed to ntfy once', async t => {
  const beds = await fakeBeds24Messages();
  t.after(() => beds.srv.close());
  const pushes = [];
  const ntfy = createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { pushes.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(b) }); res.end('{}'); }); });
  await new Promise(ok => ntfy.listen(0, '127.0.0.1', ok));
  t.after(() => ntfy.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), BEDS24_BASE: `http://127.0.0.1:${beds.srv.address().port}`, RAILWAY_PUBLIC_DOMAIN: 'str.example.app' });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/connect', { inviteCode: 'abc' })).status, 200);

  const n = (await call('/api/notify')).json;
  assert.equal(n.settings.enabled, false);
  assert.match(n.settings.topic, /^str-/);
  const saved = await call('/api/notify', { server: `http://127.0.0.1:${ntfy.address().port}`, token: 'tk_private' });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.settings.tokenSet, true);
  assert.ok(!JSON.stringify((await call('/api/notify')).json).includes('tk_private'), 'the token is never sent to the browser');

  assert.equal((await call('/api/notify/test', {})).status, 200);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].path, '/');
  assert.equal(pushes[0].auth, 'Bearer tk_private');
  assert.equal(pushes[0].body.topic, n.settings.topic);

  assert.equal((await call('/api/notify', { enabled: true })).status, 200);
  await call('/api/inbox/refresh', {});
  await new Promise(r => setTimeout(r, 300));
  assert.equal(pushes.length, 1, 'messages from before notifications were switched on are not sent');

  beds.msgs.push({ id: 100, bookingId: 10, source: 'guest', message: 'Can we check in early?', time: new Date(Date.now() + 1000).toISOString(), read: false });
  assert.equal((await call('/api/sync', {})).status, 200);   // the sync sends notifications before it returns
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].body.title, 'Message from Jordan (Airbnb)');
  assert.match(pushes[1].body.message, /^Can we check in early\?/);
  assert.equal(pushes[1].body.click, 'https://str.example.app/#/inbox/10');
  assert.equal((await call('/api/notify')).json.recent[0].ok, 1);
  assert.equal((await call('/api/sync', {})).status, 200);
  assert.equal(pushes.length, 2, 'not sent twice');
});

test('Smart home over HTTP: connect Home Assistant, status without the token, automations, refresh', async t => {
  const devices = [
    { entity_id: 'climate.living_room', state: 'heat', attributes: { friendly_name: 'Living room', current_temperature: 64, temperature: 62, hvac_modes: ['off', 'heat'] } },
    { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front door' } },
    { entity_id: 'binary_sensor.kitchen_leak', state: 'off', attributes: { friendly_name: 'Kitchen leak', device_class: 'moisture' } },
  ];
  const calls = [];
  const ha = createServer((req, res) => {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      if (req.headers.authorization !== 'Bearer ha-token') { res.writeHead(401); return res.end('{"message":"Unauthorized"}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/config') return res.end(JSON.stringify({ unit_system: { temperature: '°F' }, location_name: 'Rental' }));
      if (req.url === '/api/states') return res.end(JSON.stringify(devices));
      calls.push([req.url, JSON.parse(b)]); res.end('[]');
    });
  });
  await new Promise(ok => ha.listen(0, '127.0.0.1', ok));
  t.after(() => ha.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', {})).status, 200);
  assert.equal((await call('/api/home')).json.configured, false);
  const url = `http://127.0.0.1:${ha.address().port}`;
  assert.equal((await call('/api/home/connect', { url, token: 'nope' })).status, 400);
  const c = await call('/api/home/connect', { url, token: 'ha-token' });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.devices, 3);
  assert.equal((await call('/api/status')).json.home, true);
  const raw = await fetch(s.url('/api/home'), { headers: { cookie: sid } }).then(r => r.text());
  assert.ok(!raw.includes('ha-token'), 'the token is never sent to the browser');
  const home = JSON.parse(raw);
  assert.equal(home.devices.find(d => d.id === 'climate.living_room').current, 64);
  assert.deepEqual([home.tailscale.enabled, home.tailscale.used], [false, false], 'no TS_AUTHKEY: Tailscale stays off');
  const pid = home.properties[0].id;
  const saved = await call('/api/home/settings', { climate: { propertyId: pid, enabled: true, thermostats: ['climate.living_room'] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.ok(calls.some(([u]) => u === '/api/services/climate/set_temperature'), 'the thermostat is set as soon as the schedule is switched on');
  assert.equal((await call('/api/home/refresh', {})).status, 200);
  const dev = (await call('/api/home/devices')).json;
  assert.equal(dev.devices.length, 3);
  assert.equal((await call('/api/home/devices', { entities: { 'lock.front_door': { role: 'lock', propertyId: pid } } })).status, 200);
  assert.deepEqual((await call('/api/home')).json.devices.map(d => d.id), ['lock.front_door']);
  assert.ok((await call('/api/summary')).json.home.locks.length === 1);
  assert.equal((await call('/api/home/disconnect', {})).status, 200);
  assert.equal((await call('/api/home')).json.configured, false);
});

test('Direct booking site: hidden until switched on, preview for the owner, live page, photos and custom domain', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', {})).status, 200);
  const site = (await call('/api/site')).json;
  const pid = site.site.propertyId, path = `/stay/${site.site.slug}`;
  assert.equal((await fetch(s.url(path))).status, 404, 'off: not public');
  const preview = await fetch(s.url(path), { headers: { cookie: sid } });
  assert.equal(preview.status, 200, 'the signed-in owner sees a preview');
  assert.match(await preview.text(), /only you can see it/);
  const up = await call('/api/site/photos', { propertyId: pid, dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' });
  assert.equal(up.status, 200);
  assert.equal((await call('/api/site', { propertyId: pid, enabled: true, domain: 'book.example.com', perk: 'Best price here' })).status, 200);
  const live = await fetch(s.url(path));
  assert.equal(live.status, 200);
  const html = await live.text();
  assert.match(html, /Best price here/);
  assert.ok(!/only you can see it/.test(html));
  const av = await (await fetch(s.url(`${path}/availability.json`))).json();
  assert.ok(Array.isArray(av.nights) && av.nights.length === 365);
  assert.ok(!JSON.stringify(av).match(/guest|name/i), 'no guest details in the public data');
  const img = await fetch(s.url(`${path}/photo/${up.json.id}`));
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(s.url(`${path}/photo/999`))).status, 404);
  assert.match(await (await fetch(s.url(`${path}/terms`))).text(), /Rental agreement/);
  const byDomain = await fetch(s.url('/'), { headers: { 'x-forwarded-host': 'book.example.com' } });
  assert.match(await byDomain.text(), /Best price here/, 'the custom domain opens the site');
  assert.match(await (await fetch(s.url('/'))).text(), /STR Dashboard/, 'the app itself is unchanged on its own address');
  const linksWork = async host => (await (await fetch(s.url('/api/notify'), { headers: { cookie: sid, 'x-forwarded-host': host } })).json()).linksWork;
  assert.equal(await linksWork('book.example.com'), false, 'the booking site\'s domain is not remembered as the dashboard\'s address');
  assert.equal(await linksWork('dash.example.com'), true);
});

test('Guidebook over HTTP: private link, online check-in for direct guests, ID only for the signed-in owner', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), RAILWAY_PUBLIC_DOMAIN: 'str.example.app' });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', {})).status, 200);
  const g = (await call('/api/guide')).json;
  const pid = g.guide.propertyId;
  assert.equal((await call('/api/guide', { propertyId: pid, requireDirect: true, welcome: 'Howdy from Laramie' })).status, 200);
  const stays = (await call(`/api/guide?property=${pid}`)).json.stays;
  const direct = stays.find(x => x.channel === 'Direct');
  assert.ok(direct, 'the demo data has an upcoming direct booking');
  assert.match(direct.url, /^https:\/\/str\.example\.app\/guide\/\d+-[\w-]{22}$/);
  const path = new URL(direct.url).pathname;
  const page = await fetch(s.url(path));
  assert.equal(page.status, 200, 'no login needed for the guest');
  assert.match(await page.text(), /Howdy from Laramie/);
  assert.equal((await fetch(s.url(path.replace(/-[\w-]{22}$/, '-' + 'x'.repeat(22))))).status, 404, 'a guessed link fails');
  {
    const bad = await fetch(s.url(path + '/checkin'), { method: 'POST', body: JSON.stringify({ name: 'Dee', agree: false }) });
    assert.equal(bad.status, 400);
    const ok = await fetch(s.url(path + '/checkin'), { method: 'POST', body: JSON.stringify({ name: 'Dee Direct', agree: true,
      idDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }) });
    assert.equal(ok.status, 200);
    assert.equal((await fetch(s.url(`/api/guide/id?booking=${direct.id}`))).status, 401, 'IDs are never public');
    const id = await fetch(s.url(`/api/guide/id?booking=${direct.id}`), { headers: { cookie: sid } });
    assert.equal(id.headers.get('content-type'), 'image/png');
    // The link can't be used to pour uploads into the server: a handful of tries per booking, then a wait.
    const again = () => fetch(s.url(path + '/checkin'), { method: 'POST', body: JSON.stringify({ name: 'Dee Direct', agree: true, idDataUrl: 'data:image/png;base64,AAAA' }) });
    for (let i = 0; i < 6; i++) assert.equal((await again()).status, 400, 'already checked in');
    const limited = await again();
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).error, /Too many tries/);
    assert.equal((await fetch(s.url(path))).status, 200, 'the guidebook itself still opens');
  }
  const vars = await call(`/api/inbox/thread?booking=${direct.id}`);
  assert.equal(vars.status, 200);
  assert.equal(vars.json.vars.guidebook_link, direct.url, '{guidebook_link} fill-in');
});

test('Money over HTTP: profit and loss, expenses with receipts (owner only), payouts, tax', async t => {
  const dbPath = join(tmp(), 'db.sqlite');
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: dbPath });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', {})).status, 200);
  const before = (await call('/api/money')).json;
  assert.ok(before.pnl.total.gross > 0);
  const year = before.year;
  const add = await call('/api/money/expense', { date: `${year}-01-15`, category: 'Utilities', amount: 120.5, vendor: 'Rocky Mountain Power',
    receipt: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' });
  assert.equal(add.status, 200, JSON.stringify(add.json));
  const after = (await call(`/api/money?year=${year}`)).json;
  assert.equal(after.pnl.months[0].expenses - before.pnl.months[0].expenses, 120.5);
  assert.equal((await fetch(s.url(`/api/money/receipt?id=${add.json.id}`))).status, 401, 'receipts are never public');
  const receipt = () => fetch(s.url(`/api/money/receipt?id=${add.json.id}`), { headers: { cookie: sid } });
  const shown = await receipt();
  assert.equal(shown.headers.get('content-type'), 'image/png');
  assert.equal(shown.headers.get('content-disposition'), 'inline');
  assert.match(shown.headers.get('content-security-policy'), /^sandbox;/, 'a stored upload can never act as a page of the app');
  assert.equal(shown.headers.get('x-content-type-options'), 'nosniff');
  // Should a row ever hold a type the upload form refuses (a restored or hand-edited database), it downloads.
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.prepare("UPDATE expenses SET receipt_mime = 'image/svg+xml', receipt_data = ? WHERE id = ?").run(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), add.json.id);
  raw.close();
  const odd = await receipt();
  assert.equal(odd.headers.get('content-type'), 'application/octet-stream');
  assert.equal(odd.headers.get('content-disposition'), 'attachment');
  assert.match(odd.headers.get('content-security-policy'), /^sandbox;/);
  const p = after.payouts[0];
  assert.ok(p, 'demo checkouts in the last 90 days');
  assert.equal((await call('/api/money/payout', { bookingId: p.id, amount: p.expected })).status, 200);
  assert.equal((await call('/api/money')).json.payouts.find(x => x.id === p.id).status, 'ok');
  assert.equal((await call('/api/money/settings', { taxes: [{ name: 'Lodging', pct: 5 }] })).status, 200);
  assert.ok((await call('/api/money')).json.tax.total.due > 0, 'direct and Booking.com stays are taxable by you');
});

test('Pricing over HTTP: demand numbers, event scout scan, adding and dismissing its finds', async t => {
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const finds = [
    { name: 'Border War', first_night: day(500), last_night: day(501), city: 'Laramie', category: 'sports', impact: 'very_high', suggested_pct: 70,
      suggested_min_stay: 2, confidence: 'confirmed', evidence: 'Schedule.', source_url: 'https://example.org/schedule', matches_event_id: 0 },
    { name: 'Craft fair', first_night: day(530), last_night: day(530), city: 'Laramie', category: 'festival', impact: 'low', suggested_pct: 5,
      suggested_min_stay: 0, confidence: 'estimated', evidence: 'Usually early December.', source_url: '', matches_event_id: 0 },
  ];
  const ai = await fakeAnthropic({ searches: 2, toolCall: () => ({ name: 'report_events', input: { events: finds, notes: '' } }) });
  t.after(() => ai.close());
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite'), ANTHROPIC_BASE_URL: ai.url });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/demo', {})).status, 200);
  const room = (await call('/api/pricing')).json.room.id;
  assert.equal((await call('/api/pricing/settings', { roomId: room, base: 150 })).status, 200);

  const P = (await call('/api/pricing')).json;
  assert.deepEqual(P.forward.map(w => w.days), [30, 60, 90]);
  assert.ok(P.forward[0].now.occupancy >= 0 && P.forward[0].now.available > 0);
  assert.equal(P.next90.length, 90);
  assert.ok(P.next90.every(n => ['low', 'mid', 'high', 'vhigh'].includes(n.level)));
  assert.ok(P.nights.every(n => n.demand && n.demand.parts.length), 'every night explains its demand');
  assert.deepEqual(P.levels.map(l => l.key), ['vhigh', 'high', 'mid', 'low']);
  assert.equal(P.scout.aiReady, false);

  const noKey = await call('/api/pricing/scout', {});
  assert.equal(noKey.status, 400);
  assert.match(noKey.json.error, /Add your Anthropic API key/);
  assert.equal((await call('/api/ai/key', { apiKey: 'sk-ant-api03-http-test-key-0000000000' })).status, 200);
  assert.equal((await call('/api/pricing/scout/settings', { months: 0 })).status, 400);
  const st = await call('/api/pricing/scout/settings', { months: 12, auto: true, area: 'Laramie, WY' });
  assert.deepEqual([st.status, st.json.auto, st.json.area], [200, true, 'Laramie, WY']);

  const scan = await call('/api/pricing/scout', {});
  assert.equal(scan.status, 200, JSON.stringify(scan.json));
  assert.deepEqual([scan.json.found, scan.json.added], [2, 0], 'beyond the 12-month look-ahead: skipped');
  [[40, 41], [70, 70]].forEach(([a, b], i) => { finds[i].first_night = day(a); finds[i].last_night = day(b); });
  const scan2 = await call('/api/pricing/scout', {});
  assert.deepEqual([scan2.json.found, scan2.json.added], [2, 2]);
  const sug = (await call('/api/pricing')).json.suggestions;
  assert.deepEqual(sug.map(x => x.name), ['Border War', 'Craft fair']);
  const before = (await call('/api/pricing')).json.events.length;
  assert.equal((await call('/api/pricing/suggestions/add', { id: sug[0].id, pct: '60', min_stay: '2' })).status, 200);
  assert.equal((await call('/api/pricing/suggestions/dismiss', { id: sug[1].id })).status, 200);
  assert.equal((await call('/api/pricing/suggestions/dismiss', { id: sug[1].id })).status, 400, 'already handled');
  const after = (await call('/api/pricing')).json;
  assert.equal(after.events.length, before + 1);
  assert.deepEqual(after.events.filter(e => e.name === 'Border War').map(e => [e.pct, e.min_stay]), [[60, 2]]);
  assert.deepEqual(after.suggestions, []);
  assert.equal(after.scout.last.added, 2);
});

test('a request body is decoded whole: an accented letter split across two network chunks survives', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const body = Buffer.from(JSON.stringify({ title: 'Café', body: 'Bienvenue au café, à bientôt' }));
  const cut = body.indexOf(Buffer.from('é')) + 1;   // in the middle of the two bytes of "é"
  await new Promise((ok, no) => {
    const u = new URL(s.url('/api/replies'));
    const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { cookie: sid, 'content-type': 'application/json', 'content-length': body.length } },
      res => { res.resume(); res.on('end', ok); });
    req.on('error', no);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 50);
  });
  const replies = await fetch(s.url('/api/replies'), { headers: { cookie: sid } }).then(r => r.json());
  assert.ok(replies.some(r => r.title === 'Café' && r.body === 'Bienvenue au café, à bientôt'));
});

// ---------- Second review: login wall, session revocation, bodies, static errors, cross-site writes, boot sync ----------

test('login: a hundred wrong passwords from a hundred addresses slow guessing down but never lock the owner out', async t => {
  const s = start({ APP_PASSWORD: 'hunter2', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const login = (password, ip) => fetch(s.url('/api/login'), { method: 'POST', headers: { ...JSON_H, 'x-forwarded-for': ip }, body: JSON.stringify({ password }) });
  const codes = await Promise.all(Array.from({ length: 100 }, (_, i) => login('nope', `10.0.0.${i}`).then(r => r.status)));
  assert.ok(codes.every(c => c === 401));
  let t0 = Date.now();
  assert.equal((await login('hunter2', '192.0.2.1')).status, 200, 'the right password gets in whatever the rest of the internet is doing');
  assert.ok(Date.now() - t0 < 1000, 'and without waiting');
  t0 = Date.now();
  assert.equal((await login('nope', '192.0.2.2')).status, 401);
  assert.ok(Date.now() - t0 >= 1400, 'wrong answers are slowed down while guessing is heavy');
});

test('logging out revokes the cookie; "sign out everywhere" revokes every session', async t => {
  const s = start({ APP_PASSWORD: 'hunter2', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const login = () => fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"hunter2"}' }).then(r => r.headers.get('set-cookie').split(';')[0]);
  const status = sid => fetch(s.url('/api/status'), { headers: { cookie: sid } }).then(r => r.status);
  const post = (p, sid) => fetch(s.url(p), { method: 'POST', headers: { ...JSON_H, cookie: sid } });
  const sid = await login();
  assert.equal(await status(sid), 200);
  const out = await post('/api/logout', sid);
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(await status(sid), 401, 'a copied cookie is useless after logout');
  const a = await login(), b = await login();
  assert.equal(await status(a), 200); assert.equal(await status(b), 200);
  assert.equal((await post('/api/logout-all', a)).status, 200);
  assert.equal(await status(a), 401); assert.equal(await status(b), 401);
  assert.equal((await post('/api/logout-all', b)).status, 401, 'needs a live session');
});

/** One raw HTTP request over a socket: the first response line, and how much of a body was written before it came. */
function rawRequest(s, head, { total = 0, chunked = false, timeout = 1000 } = {}) {
  return new Promise((ok, no) => {
    const sock = connect(Number(new URL(s.url('/')).port), '127.0.0.1');
    let reply = '', written = 0;
    const timer = setTimeout(() => { sock.destroy(); no(new Error(`no reply within ${timeout} ms`)); }, timeout);
    sock.on('error', () => {});
    sock.on('data', d => { reply += d; if (reply.includes('\r\n')) { clearTimeout(timer); sock.destroy(); ok({ line: reply.split('\r\n')[0], written }); } });
    sock.on('connect', async () => {
      sock.write(head);
      const data = Buffer.alloc(65536, 0x20);
      const chunk = chunked ? Buffer.concat([Buffer.from(data.length.toString(16) + '\r\n'), data, Buffer.from('\r\n')]) : data;
      while (written < total && !reply && !sock.destroyed) {
        if (!sock.write(chunk)) await new Promise(r => { sock.once('drain', r); sock.once('close', r); });
        written += data.length;
      }
      if (chunked && !reply && !sock.destroyed) sock.write('0\r\n\r\n');
    });
  });
}

test('bodies: null, arrays, bad dates and oversized uploads are clean 4xx answers, never a crash or a swallowed upload', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const post = (p, body, extra = {}) => fetch(s.url(p), { method: 'POST', headers: { ...JSON_H, cookie: sid, ...extra }, body }).then(async r => ({ status: r.status, json: await r.json() }));
  const nul = await post('/api/login', 'null', { cookie: '' });
  assert.equal(nul.status, 400);
  assert.match(nul.json.error, /JSON object/);
  for (const body of ['null', '[1]', '"x"', '12']) assert.equal((await post('/api/connect', body)).status, 400, body);
  assert.equal((await post('/api/automations/skip', '{}')).status, 400);
  assert.equal((await post('/api/locks/assign', '{}')).status, 400);
  for (const p of ['/api/calendar?start=garbage', '/api/rates?start=2026-13-45', '/api/pricing?start=2026-02-30', '/api/bookings?from=yesterday']) {
    assert.equal((await fetch(s.url(p), { headers: { cookie: sid } })).status, 400, p);
  }
  assert.equal((await fetch(s.url('/api/calendar?start=2026-02-28'), { headers: { cookie: sid } })).status, 200);
  const up = await rawRequest(s, 'POST /api/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5000000000\r\n\r\n');
  assert.match(up.line, /^HTTP\/1\.1 413/, 'a 5 GB Content-Length is refused before any of it is read');
  const total = 64 * 1024 * 1024;   // well past what loopback buffers absorb before the client has to yield
  const mid = await rawRequest(s, 'POST /api/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n', { total, chunked: true, timeout: 5000 });
  assert.match(mid.line, /^HTTP\/1\.1 413/);
  assert.ok(mid.written < total, `answered after ${mid.written} bytes, not after all ${total}`);
  assert.equal((await fetch(s.url('/healthz'))).status, 200, 'still up');
  assert.ok(!/Cannot destructure|Invalid time value|TypeError|RangeError/.test(s.output()), `nothing crashed:\n${s.output()}`);
});

test('static files: a path with a trailing slash is a plain 404, not a 500 that names the install directory', async t => {
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  for (const p of ['/icon.svg/', '/app.js/x', '/style.css/']) {
    const r = await fetch(s.url(p));
    assert.equal(r.status, 404, p);
    assert.ok(!(await r.text()).includes('/home'), `no install path in the answer to ${p}`);
  }
  assert.ok(!s.output().includes('ENOTDIR'), `nothing logged as an error:\n${s.output()}`);
});

test('no-password mode: cross-site writes are refused and the API only answers to localhost', async t => {
  const s = start({ DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  const port = new URL(s.url('/')).port;
  const post = (headers, title) => fetch(s.url('/api/replies'), { method: 'POST', headers, body: JSON.stringify({ title, body: 'x' }) }).then(r => r.status);
  assert.equal(await post({ 'content-type': 'text/plain', origin: 'https://evil.example' }, 'planted'), 415, 'a "simple" cross-site POST');
  assert.equal(await post({ ...JSON_H, origin: 'https://evil.example' }, 'planted2'), 403, 'JSON from another site');
  assert.equal(await post({ ...JSON_H, origin: `http://127.0.0.1:${port}` }, 'own'), 200, 'the app itself');
  assert.equal(await post(JSON_H, 'own2'), 200, 'and a client that sends no Origin');
  const titles = (await (await fetch(s.url('/api/replies'))).json()).map(r => r.title);
  assert.ok(!titles.some(x => x.startsWith('planted')) && titles.includes('own') && titles.includes('own2'), JSON.stringify(titles));
  const rebind = await new Promise((ok, no) => httpRequest({ host: '127.0.0.1', port, path: '/api/status', headers: { host: 'attacker.example' } }, r => { r.resume(); ok(r.statusCode); }).on('error', no).end());
  assert.equal(rebind, 403, 'a page that rebound its DNS to 127.0.0.1 sees nothing');
  assert.equal((await fetch(s.url('/api/status'))).status, 200);
});

test('HTTPS visitors get HSTS, and a short APP_PASSWORD is warned about at boot', async t => {
  const s = start({ APP_PASSWORD: 'short', DB_PATH: join(tmp(), 'db.sqlite') });
  t.after(() => s.child.kill());
  await s.ready;
  for (let i = 0; i < 40 && !/12 characters/.test(s.output()); i++) await sleep(25);
  assert.match(s.output(), /APP_PASSWORD.*12 characters/);
  assert.equal((await fetch(s.url('/healthz'))).headers.get('strict-transport-security'), null);
  assert.equal((await fetch(s.url('/healthz'), { headers: { 'x-forwarded-proto': 'https' } })).headers.get('strict-transport-security'), 'max-age=31536000');
});

/** Fake Beds24 that honours a stored refresh token and takes its time over the bookings list. */
function fakeBeds24Slow(delay) {
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = b => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname.endsWith('/authentication/token')) return send({ token: 't', expiresIn: 86400 });
    if (u.pathname.endsWith('/authentication/setup')) return send({ token: 't', refreshToken: 'r', expiresIn: 86400 });
    if (u.pathname.endsWith('/authentication/details')) return send({ token: { scopes: ['all:bookings'] } });
    if (u.pathname.endsWith('/properties')) return send({ data: [{ id: 500, name: 'Laramie Retreat', roomTypes: [{ id: 600, name: 'Whole house', qty: 1 }] }], pages: {} });
    if (u.pathname.endsWith('/bookings')) await sleep(delay);
    send({ data: [], pages: {} });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

test('a sync runs at boot, and Sync pressed while one is running is a 409, never a silent nothing', async t => {
  const beds = await fakeBeds24Slow(2500);
  t.after(() => beds.close());
  const { openDb, setSetting } = await import('../server/db.js');
  const path = join(tmp(), 'db.sqlite');
  const db = openDb(path);
  setSetting(db, 'beds24_refresh_token', 'r');
  db.close();
  const s = start({ APP_PASSWORD: 'pw', DB_PATH: path, BEDS24_BASE: `http://127.0.0.1:${beds.address().port}` });
  t.after(() => s.child.kill());
  await s.ready;
  const sid = (await fetch(s.url('/api/login'), { method: 'POST', headers: JSON_H, body: '{"password":"pw"}' })).headers.get('set-cookie').split(';')[0];
  const call = (p, body) => fetch(s.url(p), { method: body ? 'POST' : 'GET', headers: { cookie: sid, ...JSON_H }, body: body && JSON.stringify(body) })
    .then(async r => ({ status: r.status, json: await r.json() }));
  assert.equal((await call('/api/status')).json.syncing, true, 'syncing straight after boot');
  const busy = await call('/api/sync', {});
  assert.equal(busy.status, 409);
  assert.match(busy.json.error, /already running/);
  assert.equal((await call('/api/connect', { inviteCode: 'abc' })).status, 409);
  for (let i = 0; i < 60 && (await call('/api/status')).json.syncing; i++) await sleep(100);
  const st = (await call('/api/status')).json;
  assert.equal(st.syncing, false);
  assert.ok(st.lastSync, 'the boot sync finished and recorded itself');
  assert.equal(st.lastSyncError, null);
  assert.equal((await call('/api/sync', {})).status, 200, 'and a sync can run again');
});
