import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, getSetting } from '../server/db.js';
import {
  classify, connectHA, haSettings, saveEntities, saveHASettings, storeStates, evaluateAlerts, activeAlerts, occupancy, climatePhase, climateFor,
  runClimate, freezeProtect, runCheckoutLocks, pollHA, homeStatus, homeBrief, stayList, stayRecord, HAClient, disconnectHA,
} from '../server/ha.js';
import { saveNotifySettings, collect, runNotifications } from '../server/notify.js';

const T = s => Date.parse(s);
const NOW = T('2026-10-13T18:00:00Z');             // noon in Laramie
const st = (entity_id, state, attributes = {}) => ({ entity_id, state, attributes: { friendly_name: entity_id.split('.')[1].replace(/_/g, ' '), ...attributes } });
const DEVICES = () => [
  st('climate.living_room', 'heat', { current_temperature: 64, temperature: 62, hvac_modes: ['off', 'heat', 'cool', 'heat_cool'], min_temp: 45, max_temp: 90, hvac_action: 'idle' }),
  st('lock.front_door', 'locked'), st('lock.back_door', 'locked'),
  st('binary_sensor.kitchen_leak', 'off', { device_class: 'moisture' }),
  st('binary_sensor.smoke_alarm', 'off', { device_class: 'smoke' }),
  st('sensor.bedroom_temperature', '66', { device_class: 'temperature', unit_of_measurement: '°F' }),
  st('sensor.outdoor_temperature', '30', { device_class: 'temperature', unit_of_measurement: '°F' }),
  st('sensor.bedroom_humidity', '40', { device_class: 'humidity', unit_of_measurement: '%' }),
  st('sensor.living_pm2_5', '4', { device_class: 'pm25', unit_of_measurement: 'µg/m³' }),
  st('sensor.front_door_battery', '80', { device_class: 'battery', unit_of_measurement: '%' }),
  st('light.porch', 'on'), st('sensor.power', '120', { device_class: 'power' }),
];

function fakeHA(devices = DEVICES()) {
  const states = new Map(devices.map(d => [d.entity_id, d]));
  const calls = [];
  let down = false;
  const fetchImpl = async (url, opts) => {
    if (down) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const u = new URL(url);
    const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (opts.headers.authorization !== 'Bearer good-token') return res(401, { message: 'Unauthorized' });
    if (u.pathname === '/api/config') return res(200, { unit_system: { temperature: '°F' }, location_name: 'Laramie House' });
    if (u.pathname === '/api/states') return res(200, [...states.values()].map(s => structuredClone(s)));
    const m = u.pathname.match(/^\/api\/services\/(\w+)\/(\w+)$/);
    if (!m) return res(404, { message: 'not found' });
    const body = JSON.parse(opts.body), d = states.get(body.entity_id);
    calls.push([`${m[1]}.${m[2]}`, body]);
    if (m[2] === 'set_hvac_mode') d.state = body.hvac_mode;
    if (m[2] === 'set_temperature') Object.assign(d.attributes, Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'entity_id')));
    if (m[2] === 'lock') d.state = 'locked';
    return res(200, []);
  };
  return { fetchImpl, states, calls, set: (id, state, attrs = {}) => { const d = states.get(id); d.state = state; Object.assign(d.attributes, attrs); }, down: v => { down = v; } };
}

function setup() {
  const db = openDb();
  db.exec("INSERT INTO properties(id,name) VALUES(1,'Laramie House'); INSERT INTO rooms(id,property_id,name) VALUES(10,1,'Whole house');");
  // Arrives Wed Oct 14 (check-in 4 PM = 22:00 UTC), leaves Fri Oct 16 (11 AM = 17:00 UTC).
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,source) VALUES(1,1,10,'confirmed','Airbnb','2026-10-14','2026-10-16',2,'Sam Rivers','beds24')`).run();
  return db;
}
async function connected(ha = fakeHA()) {
  const db = setup();
  await connectHA(db, { url: 'https://ha.example.com/', token: 'good-token' }, ha.fetchImpl);
  return { db, ha };
}
const poll = (db, ha, at) => pollHA(db, { now: at, fetchImpl: ha.fetchImpl });

test('classify picks out the devices this app follows', () => {
  const roles = Object.fromEntries(DEVICES().map(d => [d.entity_id, classify(d)]));
  assert.equal(roles['climate.living_room'], 'thermostat');
  assert.equal(roles['lock.front_door'], 'lock');
  assert.equal(roles['binary_sensor.kitchen_leak'], 'leak');
  assert.equal(roles['binary_sensor.smoke_alarm'], 'safety');
  assert.equal(roles['sensor.bedroom_temperature'], 'temperature');
  assert.equal(roles['sensor.outdoor_temperature'], 'outdoor');
  assert.equal(roles['sensor.living_pm2_5'], 'pm25');
  assert.equal(roles['sensor.front_door_battery'], 'battery');
  assert.equal(roles['light.porch'], null);
  assert.equal(roles['sensor.power'], null);
});

test('connect: checks address and token, follows the relevant devices, never needs the token again', async () => {
  const ha = fakeHA();
  const db = setup();
  await assert.rejects(connectHA(db, { url: 'ha.example.com', token: 'x' }, ha.fetchImpl), /Enter your Home Assistant address/);
  await assert.rejects(connectHA(db, { url: 'https://ha.example.com', token: '' }, ha.fetchImpl), /long-lived access token/);
  await assert.rejects(connectHA(db, { url: 'https://ha.example.com', token: 'wrong' }, ha.fetchImpl), /rejected the access token/);
  const s = await connectHA(db, { url: 'https://ha.example.com/', token: 'good-token' }, ha.fetchImpl);
  assert.equal(s.url, 'https://ha.example.com');
  assert.equal(s.name, 'Laramie House');
  assert.equal(Object.keys(s.entities).length, 10);
  assert.deepEqual(s.entities['lock.front_door'], { role: 'lock', propertyId: 1 });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM ha_states').get().n, 10);
  const view = homeStatus(db, NOW);
  assert.ok(!JSON.stringify(view).includes('good-token'), 'the token is never in what the page gets');
  assert.equal(view.devices.find(d => d.id === 'climate.living_room').current, 64);
  // Reconnecting with a blank token keeps the saved one; the device choices are kept.
  saveEntities(db, { 'lock.front_door': { role: 'lock', propertyId: 1 } });
  await connectHA(db, { url: 'https://ha.example.com', token: '' }, ha.fetchImpl);
  assert.deepEqual(Object.keys(haSettings(db).entities), ['lock.front_door']);
  assert.throws(() => saveEntities(db, { 'lock.front_door': { role: 'toaster' } }), /Unknown device type/);
  assert.throws(() => saveEntities(db, { 'not an entity': { role: 'lock' } }), /isn't a Home Assistant entity/);
  await assert.rejects(new HAClient('https://ha.example.com', 'good-token', async () => { throw Object.assign(new Error('x'), { cause: { code: 'ENOTFOUND' } }); }).states(), /Couldn't reach Home Assistant at https:\/\/ha.example.com \(ENOTFOUND\)/);
});

test('alerts: leaks at once, freeze after 5 minutes, clear only after recovering, and keep the worst reading', async () => {
  const { db, ha } = await connected();
  ha.set('binary_sensor.kitchen_leak', 'on');
  ha.set('sensor.bedroom_temperature', '49');
  await poll(db, ha, NOW);
  assert.deepEqual(activeAlerts(db, NOW).map(a => a.title), ['Leak detected: kitchen leak']);
  assert.equal(activeAlerts(db, NOW)[0].priority, 5);
  assert.deepEqual(activeAlerts(db, NOW + 5 * 60e3).map(a => a.rule).sort(), ['freeze', 'leak']);
  ha.set('sensor.bedroom_temperature', '47');
  await poll(db, ha, NOW + 6 * 60e3);
  ha.set('sensor.bedroom_temperature', '51');      // above 50 but not by the 2° margin: still a problem
  await poll(db, ha, NOW + 7 * 60e3);
  assert.ok(activeAlerts(db, NOW + 7 * 60e3).some(a => a.rule === 'freeze'));
  ha.set('sensor.bedroom_temperature', '53');
  ha.set('binary_sensor.kitchen_leak', 'off');
  await poll(db, ha, NOW + 8 * 60e3);
  assert.equal(activeAlerts(db, NOW + 8 * 60e3).length, 0);
  const log = db.prepare("SELECT * FROM ha_alert_log WHERE rule = 'freeze'").get();
  assert.equal(log.peak, 47, 'lowest temperature kept');
  assert.equal(log.until, new Date(NOW + 8 * 60e3).toISOString());
});

test('alerts: unlocked only matters when nobody is staying; offline, battery and air quality', async () => {
  const { db, ha } = await connected();
  ha.set('lock.back_door', 'unlocked');
  ha.set('sensor.front_door_battery', '15');
  ha.set('sensor.living_pm2_5', '60');
  ha.set('binary_sensor.smoke_alarm', 'unavailable');
  await poll(db, ha, NOW);
  const later = NOW + 31 * 60e3;
  await poll(db, ha, later);
  const titles = activeAlerts(db, later).map(a => a.title);
  assert.ok(titles.includes('back door is unlocked with no guest staying'));
  assert.ok(titles.includes('front door battery: battery at 15%'));
  assert.ok(titles.includes('smoke alarm is offline'));
  const air = activeAlerts(db, later).find(a => a.rule === 'air');
  assert.equal(air.title, 'Air quality: PM2.5 60 µg/m³ (living pm2 5)');
  assert.equal(air.message, 'No guests staying.');
  // During the stay the door being unlocked is the guest's business, and smoke-like air is called out.
  const stay = T('2026-10-15T15:00:00Z');
  await poll(db, ha, stay);
  await poll(db, ha, stay + 31 * 60e3);
  const during = activeAlerts(db, stay + 31 * 60e3);
  assert.ok(!during.some(a => a.rule === 'unlocked'));
  assert.equal(during.find(a => a.rule === 'air').message, 'During a guest stay: possible smoking or vaping.');
});

test('alerts reach phone notifications once, including Home Assistant being unreachable', async () => {
  const { db, ha } = await connected();
  saveNotifySettings(db, { enabled: true }, NOW - 3600e3);
  ha.set('binary_sensor.kitchen_leak', 'on');
  await poll(db, ha, NOW);
  const items = collect(db, NOW).filter(i => i.refs[0][0] === 'home');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Leak detected: kitchen leak');
  assert.equal(items[0].priority, 5);
  const pushes = [];
  const fetchImpl = async (url, o) => { pushes.push(JSON.parse(o.body)); return { ok: true, status: 200, text: async () => '' }; };
  await runNotifications(db, { now: NOW, fetchImpl });
  await runNotifications(db, { now: NOW + 60e3, fetchImpl });
  assert.equal(pushes.length, 1);
  ha.down(true);
  await assert.rejects(poll(db, ha, NOW + 2 * 60e3), /Couldn't reach Home Assistant/);
  await assert.rejects(poll(db, ha, NOW + 33 * 60e3), /Couldn't reach/);
  assert.ok(activeAlerts(db, NOW + 33 * 60e3).some(a => a.title === 'Home Assistant can\'t be reached'));
  ha.down(false);
  await poll(db, ha, NOW + 34 * 60e3);
  assert.ok(!activeAlerts(db, NOW + 34 * 60e3).some(a => a.rule === 'unreachable'));
  saveNotifySettings(db, { home: false });
  assert.equal(collect(db, NOW + 34 * 60e3).filter(i => i.refs[0][0] === 'home').length, 0);
});

test('booking climate: eco when vacant, warm before check-in, set once per phase, back to eco after checkout', async () => {
  const { db, ha } = await connected();
  assert.throws(() => saveHASettings(db, { climate: { propertyId: 1, enabled: true } }), /at least one thermostat/);
  assert.throws(() => saveHASettings(db, { climate: { propertyId: 1, thermostats: ['lock.front_door'] } }), /Choose thermostats/);
  assert.throws(() => saveHASettings(db, { climate: { propertyId: 1, thermostats: ['climate.living_room'], vacantHeat: 45, freezeFloor: 50 } }), /below the freeze-protection/);
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });

  await poll(db, ha, NOW);
  assert.deepEqual(ha.calls, [['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]]);
  await poll(db, ha, NOW + 60e3);
  assert.equal(ha.calls.length, 1, 'not set again while still vacant');

  const preheat = T('2026-10-14T19:00:00Z');          // 3 hours before the 4 PM check-in
  await poll(db, ha, preheat - 60e3);
  assert.equal(ha.calls.length, 1);
  await poll(db, ha, preheat);
  assert.deepEqual(ha.calls[1], ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 68 }]);
  ha.set('climate.living_room', 'heat', { temperature: 72 });   // the guest turns it up
  await poll(db, ha, preheat + 3600e3);
  assert.equal(ha.calls.length, 2, 'the guest\'s choice is left alone during the stay');

  const setback = T('2026-10-16T17:30:00Z');          // 30 minutes after the 11 AM checkout
  await poll(db, ha, setback - 60e3);
  assert.equal(ha.calls.length, 2);
  await poll(db, ha, setback);
  assert.deepEqual(ha.calls[2], ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]);
  assert.match(homeStatus(db, setback).actions[0].detail, /^No guests \(eco\): heat to 58°F/);
});

test('booking climate: thermostat off, heat/cool range, °C, and failures notify once', async () => {
  const ha = fakeHA();
  ha.set('climate.living_room', 'off');
  const { db } = await connected(ha);
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });
  await poll(db, ha, NOW);
  assert.deepEqual(ha.calls, [['climate.set_hvac_mode', { entity_id: 'climate.living_room', hvac_mode: 'heat' }],
    ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]]);

  ha.set('climate.living_room', 'heat_cool', { target_temp_low: 60, target_temp_high: 80 });
  await poll(db, ha, NOW + 60e3);
  assert.equal(ha.calls.length, 2, 'not set again in the same phase');
  await runClimate(db, new HAClient('https://ha.example.com', 'good-token', ha.fetchImpl), NOW + 60e3, { force: true });
  assert.deepEqual(ha.calls.at(-1), ['climate.set_temperature', { entity_id: 'climate.living_room', target_temp_low: 58, target_temp_high: 82 }]);

  const s = haSettings(db);
  setSetting(db, 'ha', JSON.stringify({ ...s, unit: '°C' }));
  ha.set('climate.living_room', 'heat', { min_temp: 7, max_temp: 35 });
  await poll(db, ha, NOW + 2 * 60e3);
  await runClimate(db, new HAClient('https://ha.example.com', 'good-token', ha.fetchImpl), NOW + 2 * 60e3, { force: true });
  assert.deepEqual(ha.calls.at(-1), ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 14.5 }], '58°F sent as 14.5°C');

  setSetting(db, 'ha', JSON.stringify({ ...s, unit: '°F' }));
  setSetting(db, 'ha_climate_last', '{}');
  ha.set('climate.living_room', 'unavailable');
  await poll(db, ha, NOW + 3 * 60e3);
  await poll(db, ha, NOW + 4 * 60e3);
  const fails = db.prepare("SELECT * FROM ha_actions WHERE ok = 0 ORDER BY id").all();
  assert.equal(fails.length, 2, 'retried');
  assert.deepEqual(fails.map(f => f.notify), [1, 0], 'but notified only once');
  assert.match(fails[0].detail, /offline in Home Assistant/);
});

test('freeze protection turns the heat on when the house nears freezing', async () => {
  const ha = fakeHA();
  ha.set('climate.living_room', 'off', { current_temperature: 51 });
  const { db } = await connected(ha);
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'], offMode: 'leave' } });
  await poll(db, ha, NOW);
  assert.deepEqual(ha.calls, [['climate.set_hvac_mode', { entity_id: 'climate.living_room', hvac_mode: 'heat' }],
    ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 50 }]]);
  const a = db.prepare("SELECT * FROM ha_actions WHERE kind = 'freeze'").get();
  assert.match(a.detail, /house was at 51°F/);
  assert.equal(a.notify, 1);
  ha.set('climate.living_room', 'off');
  await poll(db, ha, NOW + 3600e3);
  assert.equal(ha.calls.filter(c => c[0] === 'climate.set_hvac_mode').length, 1, 'at most every 6 hours');
});

test('lock after checkout: locks an unlocked door once, leaves a locked one alone', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { checkoutLock: { propertyId: 1, enabled: true, locks: ['lock.front_door', 'lock.back_door'], minutes: 15 } });
  ha.set('lock.front_door', 'unlocked');
  const due = T('2026-10-16T17:15:00Z');
  await poll(db, ha, due - 60e3);
  assert.equal(ha.calls.length, 0);
  await poll(db, ha, due);
  assert.deepEqual(ha.calls, [['lock.lock', { entity_id: 'lock.front_door' }]]);
  ha.set('lock.front_door', 'unlocked');
  await poll(db, ha, due + 60e3);
  assert.equal(ha.calls.length, 1, 'once per stay');
  const log = db.prepare("SELECT detail FROM ha_actions WHERE kind = 'lock' ORDER BY id").all().map(r => r.detail);
  assert.deepEqual(log.sort(), ['Already locked after Sam Rivers\'s checkout', 'Locked after Sam Rivers\'s checkout']);
  assert.throws(() => saveHASettings(db, { checkoutLock: { propertyId: 1, locks: ['climate.living_room'] } }), /Choose locks/);
});

test('stay records: conditions during each stay, alerts and lock events', async () => {
  const { db, ha } = await connected();
  // Connecting sampled at the real clock (which may fall inside this stay); the polls below are at fixed instants.
  db.exec('DELETE FROM ha_samples'); setSetting(db, 'ha_last_sample', '0');
  const checkIn = T('2026-10-14T22:00:00Z');
  for (let i = 0; i < 6; i++) {
    ha.set('sensor.bedroom_temperature', String(68 + i));
    ha.set('sensor.living_pm2_5', i === 3 ? '80' : '5');
    if (i === 2) ha.set('lock.front_door', 'unlocked');
    if (i === 4) ha.set('lock.front_door', 'locked');
    await poll(db, ha, checkIn + i * 11 * 60e3);
  }
  const after = T('2026-10-17T12:00:00Z');
  const [s] = stayList(db, after);
  assert.equal(s.id, 1);
  assert.equal(s.current, false);
  assert.deepEqual(s.summary.pm25, { min: 5, max: 80, avg: 17.5 });
  assert.equal(s.summary.temperature.max, 73);
  assert.equal(s.alerts, 1, 'the PM2.5 spike');
  const r = stayRecord(db, 1, after);
  assert.deepEqual(r.events.map(e => e.to_state), ['unlocked', 'locked']);
  assert.ok(r.series.find(x => x.id === 'sensor.living_pm2_5').points.length === 6);
  assert.equal(r.alerts[0].rule, 'air');
  assert.equal(r.alerts[0].peak, 80);
  assert.equal(homeBrief(db, after).locks.length, 2);
});

test('occupancy and phases use the property\'s check-in and checkout times', async () => {
  const db = setup();
  const before = occupancy(db, 1, T('2026-10-14T21:59:00Z'));
  assert.equal(before.state, 'vacant');
  assert.equal(before.next.id, 1);
  assert.equal(occupancy(db, 1, T('2026-10-14T22:00:00Z')).state, 'occupied');
  assert.equal(occupancy(db, 1, T('2026-10-16T17:00:00Z')).state, 'vacant');
  const cfg = climateFor({ climate: {} }, 1);
  assert.equal(climatePhase(cfg, occupancy(db, 1, T('2026-10-16T17:29:00Z')), T('2026-10-16T17:29:00Z')).phase, 'occupied');
  disconnectHA(db);
  assert.equal(getSetting(db, 'ha') && JSON.parse(getSetting(db, 'ha')).token, '');
});

test('an empty threshold switches that alert off', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { alerts: { offlineMinutes: '', unlockedMinutes: '' } });
  ha.set('binary_sensor.smoke_alarm', 'unavailable');
  ha.set('lock.back_door', 'unlocked');
  await poll(db, ha, NOW);
  assert.equal(activeAlerts(db, NOW + 24 * 3600e3).length, 0);
  assert.throws(() => saveHASettings(db, { alerts: { freezeBelow: 5 } }), /Freeze alert must be between 32 and 70/);
});

test('stay records only cover properties with their own devices', async () => {
  const { db, ha } = await connected();
  db.exec("INSERT INTO properties(id,name) VALUES(2,'Other Place'); INSERT INTO rooms(id,property_id,name) VALUES(20,2,'Unit');");
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,source) VALUES(2,2,20,'confirmed','VRBO','2026-10-14','2026-10-16',2,'Elsewhere Guest','beds24')`).run();
  ha.set('sensor.front_door_battery', '10');
  await poll(db, ha, T('2026-10-15T12:00:00Z'));
  const list = stayList(db, T('2026-10-17T12:00:00Z'));
  assert.deepEqual(list.map(s => s.id), [1]);
  assert.equal(list[0].alerts, 0, 'a low battery is not something that happened during the stay');
  assert.deepEqual(stayRecord(db, 2, T('2026-10-17T12:00:00Z')).series, []);
});

test('the schedule and freeze protection don\'t fight in the same minute', async () => {
  const ha = fakeHA();
  ha.set('climate.living_room', 'off', { current_temperature: 50 });
  const { db } = await connected(ha);
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });
  await poll(db, ha, NOW);
  assert.deepEqual(ha.calls, [['climate.set_hvac_mode', { entity_id: 'climate.living_room', hvac_mode: 'heat' }],
    ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]]);
  await poll(db, ha, NOW + 60e3);
  assert.equal(ha.calls.length, 2, 'heat at 58°F is above the floor: nothing more to do');
});

test('a followed sensor that disappears from Home Assistant goes offline instead of freezing at its last reading', async () => {
  const { db, ha } = await connected();
  await poll(db, ha, NOW);
  ha.states.delete('sensor.bedroom_temperature');
  await poll(db, ha, NOW + 60e3);
  await poll(db, ha, NOW + 32 * 60e3);
  assert.ok(activeAlerts(db, NOW + 32 * 60e3).some(a => a.title === 'bedroom temperature is offline'));
});

test('lock-up after checkout never runs once the next guest has arrived', async () => {
  const { db, ha } = await connected();
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,source) VALUES(2,1,10,'confirmed','VRBO','2026-10-16','2026-10-18',2,'Next Guest','beds24')`).run();
  saveHASettings(db, { checkoutLock: { propertyId: 1, enabled: true, locks: ['lock.front_door'], minutes: 15 } });
  ha.set('lock.front_door', 'unlocked');
  const late = T('2026-10-16T22:30:00Z');   // 4:30 PM: the app was down all day, and the next guest checked in at 4
  storeStates(db, haSettings(db), [...ha.states.values()], late);
  await runCheckoutLocks(db, new HAClient('https://ha.example.com', 'good-token', ha.fetchImpl), late);
  assert.ok(!ha.calls.some(c => c[0] === 'lock.lock'), 'the new guest is not locked out');
});

test('freeze protection sets a low/high range on a thermostat in heat/cool mode', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'], freezeFloor: 50 } });
  ha.set('climate.living_room', 'heat_cool', { current_temperature: 49, temperature: null, target_temp_low: 45, target_temp_high: 75 });
  storeStates(db, haSettings(db), [...ha.states.values()], NOW);
  await freezeProtect(db, new HAClient('https://ha.example.com', 'good-token', ha.fetchImpl), NOW, new Set());
  const call = ha.calls.find(c => c[0] === 'climate.set_temperature');
  assert.deepEqual([call[1].target_temp_low, call[1].target_temp_high, call[1].temperature], [50, 75, undefined]);
});

test('a leak alert keeps trying to reach the phone through an ntfy outage', async () => {
  const { db, ha } = await connected();
  saveNotifySettings(db, { enabled: true }, NOW - 3600e3);
  ha.set('binary_sensor.kitchen_leak', 'on');
  await poll(db, ha, NOW);
  let ok = false;
  const pushes = [];
  const fetchImpl = async (url, o) => { if (!ok) throw new Error('ntfy unreachable'); pushes.push(JSON.parse(o.body)); return { ok: true, status: 200, text: async () => '' }; };
  for (let i = 0; i < 6; i++) await runNotifications(db, { now: NOW + i * 60e3, fetchImpl });   // five failures in five minutes
  ok = true;
  await runNotifications(db, { now: NOW + 7 * 60e3, fetchImpl });
  assert.equal(pushes.length, 0, 'waits five minutes between tries after the first few');
  await runNotifications(db, { now: NOW + 11 * 60e3, fetchImpl });
  assert.equal(pushes.filter(p => /Leak detected/.test(p.title)).length, 1, 'still delivered once ntfy is back');
});

test('freeze protection tries again ten minutes after a failed call, and says so once', async () => {
  const ha = fakeHA();
  ha.set('climate.living_room', 'off', { current_temperature: 49 });
  const { db } = await connected(ha);
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'], freezeFloor: 50 } });
  let broken = true;
  const tries = [];
  const flaky = async (url, opts) => {
    if (/\/api\/services\//.test(url)) tries.push(url.split('/').pop());
    return broken && /\/api\/services\//.test(url) ? { ok: false, status: 500, text: async () => '{"message":"Internal Server Error"}' } : ha.fetchImpl(url, opts);
  };
  const c = new HAClient('https://ha.example.com', 'good-token', flaky);
  const at = async m => { storeStates(db, haSettings(db), [...ha.states.values()], NOW + m * 60e3); await freezeProtect(db, c, NOW + m * 60e3, new Set()); };
  await at(0);
  assert.deepEqual(tries, ['set_hvac_mode']);
  await at(1); await at(5);
  assert.deepEqual(tries, ['set_hvac_mode'], 'not hammered every minute');
  await at(10);
  assert.deepEqual(tries, ['set_hvac_mode', 'set_hvac_mode'], 'tried again after ten minutes');
  assert.deepEqual(db.prepare("SELECT ok, notify FROM ha_actions WHERE kind = 'freeze' ORDER BY id").all().map(a => [a.ok, a.notify]), [[0, 1], [0, 0]], 'one push per episode');
  broken = false;
  await at(20);
  assert.deepEqual(ha.calls, [['climate.set_hvac_mode', { entity_id: 'climate.living_room', hvac_mode: 'heat' }],
    ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 50 }]]);
  assert.deepEqual({ ...db.prepare("SELECT ok, notify FROM ha_actions WHERE kind = 'freeze' ORDER BY id").all().at(-1) }, { ok: 1, notify: 1 });
});

test('pre-heat keeps trying while the thermostat is offline, and warms the house when it comes back', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });
  await poll(db, ha, NOW);                              // eco
  const preheat = T('2026-10-14T19:00:00Z');            // 3 hours before the 4 PM check-in
  ha.set('climate.living_room', 'unavailable');
  for (let m = 0; m < 45; m++) await poll(db, ha, preheat + m * 60e3);
  assert.equal(ha.calls.length, 1, 'nothing can be set while it is offline');
  const fails = db.prepare("SELECT at, notify FROM ha_actions WHERE kind = 'climate' AND ok = 0 ORDER BY id").all();
  const mins = fails.map(f => (Date.parse(f.at) - preheat) / 60e3);
  assert.deepEqual(mins, [0, 1, 2, 3, 4, 34], 'the first five tries and the reminder are logged, not every retry');
  assert.deepEqual(fails.map(f => f.notify), [1, 0, 0, 0, 0, 1], 'the phone hears at once and again half an hour later');
  const tries = JSON.parse(getSetting(db, 'ha_climate_last'))['climate.living_room'];
  assert.equal(tries.fails, 9, 'five tries a minute apart, then every ten minutes (minutes 14, 24, 34, 44)');
  ha.set('climate.living_room', 'heat');
  await poll(db, ha, preheat + 50 * 60e3);
  await poll(db, ha, preheat + 55 * 60e3);
  assert.deepEqual(ha.calls.slice(1), [['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 68 }]], 'warmed once, as soon as a retry is due after it is back');
  const ok = db.prepare("SELECT detail, notify FROM ha_actions WHERE kind = 'climate' AND ok = 1 ORDER BY id DESC").get();
  assert.match(ok.detail, /heat to 68°F \(after 9 failed tries\)/);
  assert.equal(ok.notify, 1, 'and the phone hears that it worked');
  // The same on the way back to eco.
  const setback = T('2026-10-16T17:30:00Z');
  ha.set('climate.living_room', 'unavailable');
  for (let m = 0; m < 12; m++) await poll(db, ha, setback + m * 60e3);
  ha.set('climate.living_room', 'heat');
  await poll(db, ha, setback + 20 * 60e3);
  assert.deepEqual(ha.calls.at(-1), ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]);
});

test('a booking that drops out of the list for a moment mid-stay does not turn the heat down on the guest', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });
  const mid = T('2026-10-15T08:00:00Z');                // 2 AM, guest asleep
  await poll(db, ha, mid);
  assert.deepEqual(ha.calls, [['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 68 }]]);
  ha.set('climate.living_room', 'heat', { temperature: 71 });
  db.exec("UPDATE bookings SET status = 'request' WHERE id = 1");
  await poll(db, ha, mid + 60e3);
  await poll(db, ha, mid + 5 * 60e3);
  db.exec("UPDATE bookings SET status = 'confirmed' WHERE id = 1");
  await poll(db, ha, mid + 6 * 60e3);
  assert.equal(ha.calls.length, 1, 'the guest\'s 71°F is left alone');
  // A second blip later gets its own wait, and a stay that really is gone goes to eco ten minutes on.
  db.exec("UPDATE bookings SET status = 'cancelled' WHERE id = 1");
  await poll(db, ha, mid + 3600e3);
  await poll(db, ha, mid + 3600e3 + 9 * 60e3);
  assert.equal(ha.calls.length, 1);
  await poll(db, ha, mid + 3600e3 + 10 * 60e3);
  assert.deepEqual(ha.calls.at(-1), ['climate.set_temperature', { entity_id: 'climate.living_room', temperature: 58 }]);
});

test('the log names the arrival date even with a late check-in time', async () => {
  const { db, ha } = await connected();
  setSetting(db, 'door_checkin', '19:00');              // 7 PM in Laramie is already the 15th in UTC
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'] } });
  await poll(db, ha, T('2026-10-15T02:00:00Z'));
  assert.match(homeStatus(db, T('2026-10-15T02:00:00Z')).actions[0].detail, /^Guest stay \(Sam Rivers, checking in Oct 14\)/);
});

test('a stay that is extended after the lock-up ran is locked up again at the new checkout', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { checkoutLock: { propertyId: 1, enabled: true, locks: ['lock.front_door'], minutes: 15 } });
  ha.set('lock.front_door', 'unlocked');
  await poll(db, ha, T('2026-10-16T17:15:00Z'));
  assert.equal(ha.calls.length, 1);
  db.exec("UPDATE bookings SET departure = '2026-10-17', nights = 3 WHERE id = 1");   // one more night, added that afternoon
  ha.set('lock.front_door', 'unlocked');
  await poll(db, ha, T('2026-10-16T18:00:00Z'));
  assert.equal(ha.calls.length, 1, 'not while they are still staying');
  await poll(db, ha, T('2026-10-17T17:15:00Z'));
  assert.deepEqual(ha.calls, [['lock.lock', { entity_id: 'lock.front_door' }], ['lock.lock', { entity_id: 'lock.front_door' }]]);
  ha.set('lock.front_door', 'unlocked');
  await poll(db, ha, T('2026-10-17T17:16:00Z'));
  assert.equal(ha.calls.length, 2, 'still once per checkout');
});

test('a leak, alarm or freeze alert stays when its sensor drops offline; an offline sensor raises nothing new', async () => {
  const { db, ha } = await connected();
  ha.set('binary_sensor.kitchen_leak', 'on');
  ha.set('sensor.bedroom_temperature', '45');
  ha.set('climate.living_room', 'heat', { current_temperature: 44 });
  ha.set('binary_sensor.smoke_alarm', 'unavailable');
  await poll(db, ha, NOW);
  ha.set('binary_sensor.kitchen_leak', 'unavailable');
  ha.set('sensor.bedroom_temperature', 'unknown');
  ha.set('climate.living_room', 'heat', { current_temperature: null });   // the thermostat answers, without a reading
  await poll(db, ha, NOW + 60e3);
  const later = NOW + 40 * 60e3;
  await poll(db, ha, later);
  const alerts = activeAlerts(db, later);
  assert.deepEqual(alerts.map(a => `${a.rule}:${a.entity}`).sort(), ['freeze:climate.living_room', 'freeze:sensor.bedroom_temperature', 'leak:binary_sensor.kitchen_leak',
    'offline:binary_sensor.kitchen_leak', 'offline:binary_sensor.smoke_alarm', 'offline:sensor.bedroom_temperature']);
  assert.equal(alerts.find(a => a.entity === 'sensor.bedroom_temperature' && a.rule === 'freeze').title, 'Freeze risk: bedroom temperature at 45°F', 'with the last reading');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ha_alert_log WHERE rule IN ('leak','freeze') AND until IS NOT NULL").get().n, 0, 'the episodes are still open');
  // Back and reading clear: the alerts end.
  ha.set('binary_sensor.kitchen_leak', 'off');
  ha.set('sensor.bedroom_temperature', '66');
  ha.set('climate.living_room', 'heat', { current_temperature: 66 });
  await poll(db, ha, later + 60e3);
  assert.deepEqual(activeAlerts(db, later + 60e3).map(a => a.rule), ['offline']);
});

test('disconnecting, or no longer following a device, ends its open alerts instead of leaving them on later stays', async () => {
  const { db, ha } = await connected();
  db.prepare(`INSERT INTO bookings(id,property_id,room_id,status,channel,arrival,departure,nights,guest_name,source) VALUES(2,1,10,'confirmed','VRBO','2026-11-01','2026-11-03',2,'Later Guest','beds24')`).run();
  ha.set('binary_sensor.kitchen_leak', 'on');
  ha.set('sensor.living_pm2_5', '90');
  await poll(db, ha, NOW);
  const { ['sensor.living_pm2_5']: dropped, ...rest } = haSettings(db).entities;
  saveEntities(db, rest);
  assert.ok(db.prepare("SELECT until FROM ha_alert_log WHERE rule = 'air'").get().until, 'the air-quality episode of the dropped sensor is closed');
  assert.equal(db.prepare("SELECT until FROM ha_alert_log WHERE rule = 'leak'").get().until, null, 'the leak is still going');
  disconnectHA(db, NOW + 3600e3);
  assert.equal(db.prepare("SELECT until FROM ha_alert_log WHERE rule = 'leak'").get().until, new Date(NOW + 3600e3).toISOString());
  ha.set('binary_sensor.kitchen_leak', 'off');
  await connectHA(db, { url: 'https://ha.example.com/', token: 'good-token' }, ha.fetchImpl);
  await poll(db, ha, NOW + 2 * 3600e3);
  assert.deepEqual(stayRecord(db, 2, T('2026-11-04T00:00:00Z')).alerts, [], 'a stay three weeks later has no leak on its record');
});

test('freeze protection: a fan-only thermostat is not heating, a one-setpoint auto mode is switched to heat, and the floor respects the thermostat\'s minimum', async () => {
  const { db, ha } = await connected();
  saveHASettings(db, { climate: { propertyId: 1, enabled: true, thermostats: ['climate.living_room'], freezeFloor: 50 } });
  const c = new HAClient('https://ha.example.com', 'good-token', ha.fetchImpl);
  const run = async (state, attrs) => {
    ha.calls.length = 0; setSetting(db, 'ha_freeze_last', '{}');
    ha.set('climate.living_room', state, attrs);
    storeStates(db, haSettings(db), [...ha.states.values()], NOW);
    await freezeProtect(db, c, NOW, new Set());
    return ha.calls.map(([name, body]) => [name, body.hvac_mode ?? body.temperature]);
  };
  assert.deepEqual(await run('fan_only', { current_temperature: 46, temperature: 68 }), [['climate.set_hvac_mode', 'heat'], ['climate.set_temperature', 50]], 'a 68°F setpoint heats nothing in fan-only');
  assert.deepEqual(await run('heat', { current_temperature: 46, temperature: 68 }), [], 'already heating to 68°F: nothing to add');
  assert.deepEqual(await run('auto', { current_temperature: 46, temperature: 45 }), [['climate.set_hvac_mode', 'heat'], ['climate.set_temperature', 50]], 'no low/high pair on this thermostat');
  assert.deepEqual(await run('off', { current_temperature: 46, temperature: 45, min_temp: 55 }), [['climate.set_hvac_mode', 'heat'], ['climate.set_temperature', 55]], 'not below what the thermostat accepts');
});
