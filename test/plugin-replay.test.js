'use strict';
/*
 * End to end: GC2026 recorded race -> seeded AIS simulator -> Signal K deltas
 * (split per path) -> plugin ingest -> REST snapshot.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const {NM, toDelta} = require('./sim/ais-sim');
const {replayTo} = require('./sim/replay');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';

test('snapshot after 6 h of simulated AIS', async () => {
    const {app, plugin} = await replayTo(6);
    const {status, body} = await app.call('GET', API + '/snapshot');
    assert.equal(status, 200);
    assert.ok(body.own, 'own state present');
    assert.ok(body.boats.length > 3, `boats ${body.boats.length}`);
    assert.ok(!body.boats.some((b) => b.id === app.selfId), 'self not listed as competitor');

    // The nav PC's RMB next point is the waypoint (no Course API destination in the fake app).
    assert.equal(body.waypoint.src, 'nmea');
    assert.equal(body.waypoint.id, 'nmea:FINISH');
    const calibre = body.boats.find((b) => b.name === 'Calibre 12');
    assert.ok(calibre, 'Calibre 12 heard and named');
    assert.ok(
        body.boats.every((b) => b.name),
        'every boat named'
    );
    assert.ok(
        body.boats.every((b) => b.shipType === 36),
        'every boat has its AIS ship type'
    );

    for (const b of body.boats) {
        assert.equal(b.current, b.ageMs <= body.staleMs, `${b.name} current flag`);
        // Range uses our state at their report time, and the simulator drops >= 20 nm.
        assert.ok(b.rangeM != null && b.rangeM < 20 * NM, `${b.name} range ${b.rangeM}`);
        assert.equal(typeof b.latest.cogRad, 'number');
    }
    plugin.stop();
    assert.equal(app.subscriptionCount(), 0, 'unsubscribed on stop');
});

test('track history is bounded and in time order', async () => {
    const {app, plugin} = await replayTo(12, {config: {historyHours: 1, maxReportsPerBoat: 15}});
    const {body} = await app.call('GET', API + '/tracks', {query: {periodS: '86400'}});
    for (const [id, rs] of Object.entries(body.boats)) {
        assert.ok(rs.length <= 15, `${id} has ${rs.length}`);
        for (let i = 1; i < rs.length; i++) assert.ok(rs[i].t > rs[i - 1].t);
        assert.ok(rs[rs.length - 1].t - rs[0].t <= 3600e3);
    }
    assert.ok(body.ownAtReports.length > 0);
    plugin.stop();
});

test('reads are served on both the plugin mount and the Signal K API mount', async () => {
    const {app, plugin} = await replayTo(2);
    const a = await app.call('GET', '/plugins/signalk-nemesis/user');
    const b = await app.call('GET', API + '/user');
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, b.body);
    plugin.stop();
});

test('nemesis and TCF PUT handlers validate and persist', async () => {
    const {app, plugin} = await replayTo(1);
    assert.equal((await app.put(PUT_PATHS.setNemesis, {id: '1', nemesis: 'yes'})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setNemesis, {nemesis: true})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setTcf, {id: '1', tcf: -1})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setNemesis, {id: '1', nemesis: true})).status, 200);
    assert.equal((await app.put(PUT_PATHS.setTcf, {id: '1', tcf: 1.1})).status, 200);
    const user = (await app.call('GET', API + '/user')).body;
    assert.deepEqual(user.nemesis, ['1']);
    assert.equal(user.tcf['1'], 1.1);

    // stopped: reads and writes refuse cleanly
    plugin.stop();
    assert.equal((await app.call('GET', API + '/snapshot')).status, 503);
    assert.equal((await app.put(PUT_PATHS.setNemesis, {id: '2', nemesis: true})).status, 503);

    // restart: state comes back from disk
    plugin.start({});
    assert.deepEqual((await app.call('GET', API + '/user')).body.nemesis, ['1']);
    plugin.stop();
});

test('start time: PUT override shows in the snapshot and survives restart', async () => {
    const {app, plugin} = await replayTo(3, {racerStart: false});
    assert.equal((await app.call('GET', API + '/snapshot')).body.start, null);
    assert.equal((await app.put(PUT_PATHS.setStartTime, {})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setStartTime, {startTime: 'soon'})).status, 400);
    const iso = new Date(Date.now() - 3 * 3600e3).toISOString();
    assert.equal((await app.put(PUT_PATHS.setStartTime, {startTime: iso})).status, 200);
    assert.deepEqual((await app.call('GET', API + '/snapshot')).body.start, {t: Date.parse(iso), src: 'override'});
    plugin.stop();
    plugin.start({});
    assert.equal((await app.call('GET', API + '/snapshot')).body.start.src, 'override');
    assert.equal((await app.put(PUT_PATHS.setStartTime, {startTime: null})).status, 200);
    assert.equal((await app.call('GET', API + '/snapshot')).body.start, null);
    plugin.stop();
});

test('track history survives a plugin restart (journal)', async () => {
    const {app, plugin, dataDir} = await replayTo(12);
    await plugin.whenReady();
    const before = (await app.call('GET', API + '/snapshot')).body;
    const tracksBefore = (await app.call('GET', API + '/tracks', {query: {periodS: '86400'}})).body;
    plugin.stop();

    // A fresh server process: new app, nothing delivered, same data dir.
    const {fakeApp} = require('./sim/fake-app');
    const app2 = fakeApp({dataDir});
    const plugin2 = require('../index')(app2);
    plugin2.signalKApiRoutes(app2.apiRouter);
    plugin2.start({});
    await plugin2.whenReady();
    const after = (await app2.call('GET', API + '/snapshot')).body;
    assert.equal(after.boats.length, before.boats.length);
    for (const b of before.boats) {
        const a = after.boats.find((x) => x.id === b.id);
        assert.ok(a, b.name);
        assert.equal(a.name, b.name);
        assert.equal(a.shipType, b.shipType, `${b.name} ship type`);
        assert.deepEqual(a.latest, b.latest);
        assert.equal(a.rangeM, b.rangeM, `${b.name} range`);
    }
    // Instant replay processes each boat's last report only after everything is
    // delivered, so a boat last heard more than the 6 h own-state window ago has no
    // stored own state. Live, reports are processed within 250 ms. Most have a range.
    assert.ok(after.boats.filter((b) => b.rangeM != null).length >= after.boats.length * 0.8);
    const tracksAfter = (await app2.call('GET', API + '/tracks', {query: {periodS: '86400'}})).body;
    for (const [id, rs] of Object.entries(tracksBefore.boats)) {
        assert.equal(tracksAfter.boats[id].length, rs.length, `track length ${id}`);
    }
    plugin2.stop();
});

test('snapshot carries the TCF VMG period, racer start and oldest history time', async () => {
    const {app, plugin, now} = await replayTo(6);
    const s = (await app.call('GET', API + '/snapshot')).body;
    assert.equal(s.tcfVmgMs, 600e3, 'default 10 min');
    assert.equal(s.start.src, 'racer');
    assert.ok(Math.abs(s.start.t - (now - 6 * 3600e3)) < 1000, 'start 6 h ago');
    assert.ok(s.oldestT <= now - 5 * 3600e3, 'history goes back toward the start');
    assert.equal(s.tcfUs, 1);
    assert.equal((await app.put(PUT_PATHS.setTcf, {id: 'self', tcf: 1.05})).status, 200);
    assert.equal((await app.call('GET', API + '/snapshot')).body.tcfUs, 1.05);
    plugin.stop();
});

test('tracks: window ending at toT, incremental sinceT, own track thinned', async () => {
    const {app, plugin, now} = await replayTo(6);
    const get = async (query) => (await app.call('GET', API + '/tracks', {query})).body;
    const all = await get({periodS: '3600'});
    const reports = Object.values(all.boats).flat();
    assert.ok(reports.length > 50, `reports ${reports.length}`);
    assert.ok(reports.every((r) => r.t >= all.fromT && r.t <= all.toT));
    assert.ok(
        all.own.length >= 55 && all.own.length <= 121,
        `own samples ${all.own.length} (sim: 1 per min; at most 1 per 30 s)`
    );
    assert.ok(all.ownAtReports.length > 0);

    const maxT = Math.max(...reports.map((r) => r.t));
    const inc = await get({periodS: '3600', sinceT: String(maxT - 600e3)});
    const incReports = Object.values(inc.boats).flat();
    assert.ok(incReports.length > 0 && incReports.every((r) => r.t > maxT - 600e3), 'only newer');
    assert.ok(incReports.length < reports.length);

    const back = await get({periodS: '3600', toT: String(now - 3 * 3600e3)});
    const backReports = Object.values(back.boats).flat();
    assert.ok(backReports.length > 0 && backReports.every((r) => r.t <= now - 3 * 3600e3), 'history window');
    assert.equal((await app.call('GET', API + '/tracks', {query: {toT: 'x'}})).status, 400);
    plugin.stop();
});

test('config: history in hours, waypoint names default to [nemesis]', () => {
    const {withDefaults} = require('../index');
    const d = withDefaults({});
    assert.equal(d.historyHours, 120);
    assert.equal(d.recentHours, 6);
    assert.deepEqual(d.waypointNames, ['nemesis']);
    assert.equal(d.waypoint, undefined, 'no fixed waypoint');
    assert.deepEqual(withDefaults({waypointNames: []}).waypointNames, [], 'empty: no fallback');
    // Repeats are kept: a course can pass a mark twice (out and back).
    assert.deepEqual(withDefaults({waypointNames: [' A ', '', 'A', 'B', 3]}).waypointNames, ['A', 'A', 'B']);
    assert.deepEqual(withDefaults({waypointName: 'Old'}).waypointNames, ['Old'], 'old single name still works');
    assert.equal(withDefaults({historyHours: 2, recentHours: 6}).recentHours, 2, 'recent capped at history');
});

test('configured boats: name used in the snapshot for that MMSI only, nemesis and TCF seeded', async () => {
    const {withDefaults} = require('../index');
    const c = withDefaults({
        boats: [
            {mmsi: ' 500018921 ', name: ' Nemo ', tcf: 1.1},
            {mmsi: '500018921', name: 'dup'},
            {mmsi: '12345', name: 'bad'},
            {mmsi: '500018866'}
        ]
    });
    assert.deepEqual(c.boats, [
        {mmsi: '500018921', name: 'Nemo', tcf: 1.1},
        {mmsi: '500018866', name: null, tcf: null}
    ]);
    assert.deepEqual([...c.names], [['500018921', 'Nemo']]);

    const {app, plugin} = await replayTo(6, {config: {boats: [{mmsi: '500018921', name: 'Nemo', tcf: 1.1}]}});
    const s = (await app.call('GET', API + '/snapshot')).body;
    const b = s.boats.find((x) => x.id === '500018921');
    assert.deepEqual([b.name, b.aisName, b.nemesis, b.tcf, b.configured], ['Nemo', 'Ambition', true, 1.1, true]);
    const other = s.boats.find((x) => x.id === '500018866');
    assert.equal(other.name, other.aisName, 'other boats keep their AIS name');
    assert.equal(other.nemesis, false);
    assert.equal(other.configured, false);
    assert.equal(app.getPath('vessels.urn:mrn:imo:mmsi:500018921.name'), 'Ambition', 'Signal K data unchanged');
    plugin.stop();
});

test('the snapshot carries our vessel name (null when the server has none)', async () => {
    const a = await replayTo(1, {selfName: 'Kanreki'});
    assert.equal((await a.app.call('GET', API + '/snapshot')).body.ownName, 'Kanreki');
    a.plugin.stop();
    const b = await replayTo(1);
    assert.equal((await b.app.call('GET', API + '/snapshot')).body.ownName, null);
    b.plugin.stop();
});

test('trails: our track and one boat back to the race start, past the 6 h own window, after a restart', async () => {
    const {app, plugin, now, dataDir} = await replayTo(12);
    await plugin.whenReady();
    const get = async (a, query) => (await a.call('GET', API + '/trails', {query})).body;
    const snap = (await app.call('GET', API + '/snapshot')).body;
    const start = snap.start.t;
    const t = await get(app, {});
    assert.equal(t.fromT, start);
    // One point per 2 min (thinSeconds) from the start, though full rate is kept only 6 h.
    assert.ok(t.own.length > 300 && t.own.length <= 12 * 30 + 2, `own points ${t.own.length}`);
    assert.ok(t.own[0][0] - start < 5 * 60e3, 'from the start');
    assert.ok(now - t.own[t.own.length - 1][0] < 5 * 60e3, 'to now');
    for (let i = 1; i < t.own.length; i++) assert.ok(t.own[i][0] - t.own[i - 1][0] >= 120e3);
    assert.equal(t.boat, null);
    // A boat: its reports from the start, at most one a minute.
    const id = snap.boats.find((b) => b.latest).id;
    const b = await get(app, {id});
    assert.equal(b.boat.id, id);
    assert.ok(b.boat.track.length > 50, `boat points ${b.boat.track.length}`);
    assert.ok(b.boat.track.every((p) => p[0] >= start && p[0] <= now && p.length === 3));
    for (let i = 1; i < b.boat.track.length; i++) assert.ok(b.boat.track[i][0] - b.boat.track[i - 1][0] >= 60e3);
    // Up to a time in the past.
    const back = await get(app, {toT: String(now - 6 * 3600e3)});
    assert.ok(back.own.every((p) => p[0] <= now - 6 * 3600e3) && back.own.length > 150);
    assert.equal((await app.call('GET', API + '/trails', {query: {toT: 'x'}})).status, 400);
    plugin.stop();

    // Rebuilt from the journal by a fresh process.
    const {fakeApp} = require('./sim/fake-app');
    const app2 = fakeApp({dataDir});
    const plugin2 = require('../index')(app2);
    plugin2.signalKApiRoutes(app2.apiRouter);
    plugin2.start({});
    await plugin2.whenReady();
    assert.equal((await app2.put(PUT_PATHS.setStartTime, {startTime: new Date(start).toISOString()})).status, 200);
    const t2 = await get(app2, {toT: String(now)});
    assert.ok(Math.abs(t2.own.length - t.own.length) <= 2, `after restart ${t2.own.length} vs ${t.own.length}`);
    plugin2.stop();
});

test('trails: none without a start time', async () => {
    const {app, plugin} = await replayTo(2, {racerStart: false});
    const t = (await app.call('GET', API + '/trails')).body;
    assert.deepEqual([t.fromT, t.own, t.boat], [null, [], null]);
    plugin.stop();
});

test('tracks: after the rev of an earlier answer, only what is new; another run or a bad rev, everything', async (t) => {
    const {app, plugin} = await replayTo(3);
    t.after(() => plugin.stop());
    const get = async (q) => (await app.call('GET', '/signalk/v1/api/nemesis/tracks', {query: q})).body;
    await app.call('GET', '/signalk/v1/api/nemesis/snapshot'); // walks the tracks: distances sailed
    const full = await get({periodS: '3600'});
    const count = (r) => Object.values(r.boats).reduce((n, a) => n + a.length, 0);
    assert.ok(count(full) > 100 && !full.inc);
    const inc = await get({periodS: '3600', after: full.rev});
    assert.equal(inc.inc, true);
    assert.ok(count(inc) < count(full) / 10, `${count(inc)} of ${count(full)}`);
    for (const after of ['x', full.rev.replace(/^[^:]*/, 'other'), full.rev.replace(/:\d+$/, ':-1')]) {
        const r = await get({periodS: '3600', after});
        assert.equal(r.inc, undefined, after);
        assert.equal(count(r), count(full), after);
    }
});

test('tracks: a late report got between a snapshot and the tracks is sent again with its distance sailed', async (t) => {
    const {app, plugin, sim, now} = await replayTo(3);
    t.after(() => plugin.stop());
    const get = async (p, q = {}) => (await app.call('GET', '/signalk/v1/api/nemesis' + p, {query: q})).body;
    const id = sim.reports.filter((r) => r.t <= now).at(-1).boatId;
    const late = {t: now - 20 * 60e3 + 7, lat: -33.5, lon: 151.4, cogRad: 1, sogMs: 3};
    const of = (r) => (r.boats[id] || []).find((x) => x.t === late.t);
    await get('/snapshot');
    app.deliver(toDelta('vessels.urn:mrn:imo:mmsi:' + id, late));
    await sleep(300);
    const first = await get('/tracks', {periodS: '3600'});
    assert.ok(of(first) && of(first).sd === undefined, 'not walked yet');
    await get('/snapshot');
    const next = await get('/tracks', {periodS: '3600', after: first.rev});
    assert.equal(next.inc, true);
    assert.ok(Number.isFinite(of(next).sd));
});
