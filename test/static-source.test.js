'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../public/static-source');

const T0 = 1796364300000; // 2026-12-04 17:05 AEDT
const MIN = 60e3;

function data() {
    const boat = [];
    for (let m = 0; m <= 120; m += 1)
        boat.push([T0 + m * MIN, -33.8 + m / 1000, 151.3, 0.5, 4, m % 10 ? 'ais' : 'cyca']);
    const own = [];
    for (let s = 0; s <= 120 * 60; s += 10) own.push([T0 + s * 1000, -33.81, 151.31 + s / 1e6, 0.4, 3.9, 2.1]);
    return {
        version: 1,
        exportedAt: T0 + 200 * MIN,
        fromT: T0,
        toT: T0 + 90 * MIN,
        prefs: {up: 'course'},
        snapshot: {now: 0, start: {t: T0, src: 'override'}, boats: [{id: '503000001', nemesis: false}]},
        boats: {503000001: boat},
        own
    };
}

test('snapshot: now is the export time; nemesis marks change in memory only', async () => {
    const d = data();
    const src = create(d);
    assert.equal(src.static, true);
    const s = await src.get('/snapshot');
    assert.equal(s.now, d.toT);
    assert.equal((await src.put('setNemesis', {id: '503000001', nemesis: true})).statusCode, 200);
    assert.equal((await src.get('/snapshot')).boats[0].nemesis, true);
    assert.equal(d.snapshot.boats[0].nemesis, false, 'the baked data is unchanged');
    await assert.rejects(src.put('setTcf', {id: 'self', tcf: 1.1}), (e) => e.status === 405);
    await assert.rejects(src.get('/cyca/races'), (e) => e.status === 404);
});

test('tracks: the window ending at toT (never past the export time), sinceT, ids', async () => {
    const src = create(data());
    const t = await src.get('/tracks?periodS=1800');
    assert.equal(t.toT, T0 + 90 * MIN);
    assert.equal(t.fromT, T0 + 60 * MIN);
    const rs = t.boats['503000001'];
    assert.deepEqual([rs.length, rs[0].t, rs.at(-1).t], [31, T0 + 60 * MIN, T0 + 90 * MIN]);
    const {sd, ...r0} = rs[0];
    assert.ok(sd > 0, 'with its distance sailed');
    assert.deepEqual(r0, {t: T0 + 60 * MIN, lat: -33.8 + 60 / 1000, lon: 151.3, cogRad: 0.5, sogMs: 4, src: 'cyca'});
    assert.equal(t.own.length, 181);
    assert.deepEqual(Object.keys(t.own[0]), ['t', 'lat', 'lon', 'cogRad', 'sogMs', 'twdRad', 'sd']);
    const back = await src.get(`/tracks?periodS=600&toT=${T0 + 30 * MIN}`);
    assert.deepEqual([back.boats['503000001'][0].t, back.boats['503000001'].at(-1).t], [T0 + 20 * MIN, T0 + 30 * MIN]);
    const late = await src.get(`/tracks?periodS=600&toT=${T0 + 500 * MIN}`);
    assert.equal(late.toT, T0 + 90 * MIN, 'nothing after the export time');
    const inc = await src.get(`/tracks?periodS=1800&sinceT=${T0 + 85 * MIN}`);
    assert.deepEqual(
        inc.boats['503000001'].map((r) => (r.t - T0) / MIN),
        [86, 87, 88, 89, 90]
    );
    assert.deepEqual((await src.get('/tracks?periodS=600&ids=x')).boats, {});
});

test('tracks: our state at each report time (ownAtReports), as the plugin: our sample within 10 s before', async () => {
    const d = data();
    // Our samples stop 30 s before the 70th minute's report and resume after it.
    d.own = d.own.filter((o) => o[0] < T0 + 70 * MIN - 30e3 || o[0] > T0 + 70 * MIN);
    // A report 5 s after one of our samples.
    d.boats['503000001'].splice(91, 0, [T0 + 90 * MIN + 5e3, -33.7, 151.3, 0.5, 4, 'ais']);
    d.toT = T0 + 91 * MIN;
    const t = await create(d).get('/tracks?periodS=1800');
    const at = t.ownAtReports;
    const ts = at.map((o) => (o.t - T0) / MIN);
    assert.equal(at.length, 31, 'every report (61 to 91, and 90:05) but the one with no sample of ours near it');
    assert.ok(!ts.includes(70) && ts.includes(69) && ts.includes(71));
    const last = at.find((o) => o.t === T0 + 90 * MIN + 5e3);
    assert.ok(last, 'retimed to the report');
    assert.equal(last.lon, 151.31 + (90 * 60) / 1e6, 'the sample before it');
    assert.ok(
        at.every((o, i) => !i || at[i - 1].t < o.t),
        'in time order'
    );
});

test('trails: from the start to toT, ours every 2 min, a boat every minute', async () => {
    const src = create(data());
    const t = await src.get('/trails?id=503000001');
    assert.equal(t.fromT, T0);
    assert.equal(t.own.length, 46);
    assert.equal(t.own[1][0] - t.own[0][0], 120e3);
    assert.equal(t.boat.track.length, 91);
    assert.deepEqual(t.boat.track[0], [T0, -33.8, 151.3]);
    assert.equal((await src.get('/trails')).boat, null);
    const before = await src.get(`/trails?toT=${T0 - 1}`);
    assert.deepEqual([before.fromT, before.own], [null, []]);
});

test('tracks: each row carries its distance sailed since the start (sd), as the plugin', async () => {
    const d = data();
    const t = await create(d).get('/tracks?periodS=600');
    const rs = t.boats['503000001'];
    // 0.001 deg of latitude a minute, from the start at T0: about 111.2 m each.
    const geo = require('../lib/geo');
    const leg = geo.distance({lat: -33.8, lon: 151.3}, {lat: -33.801, lon: 151.3});
    for (const r of rs) {
        const min = (r.t - T0) / MIN;
        assert.ok(Math.abs(r.sd - min * leg) < 0.5, `${min} min: ${r.sd} vs ${min * leg}`);
    }
    assert.ok(t.own.every((o) => Number.isFinite(o.sd)));
    delete d.snapshot.start;
    assert.ok(
        (await create(d).get('/tracks?periodS=600')).boats['503000001'].every((r) => !('sd' in r)),
        'no start'
    );
});

test('refuses data it does not know', () => {
    assert.throws(() => create({version: 2}), /version 1/);
});

test('tracks: each report carries its held mark from a walk of the whole export (mk), as the plugin', async () => {
    const d = data();
    assert.ok(
        Object.values((await create(d).get('/tracks?periodS=600')).boats)[0].every((r) => !('mk' in r)),
        'no course'
    );
    // Start just behind the boat, the finish ahead (north).
    d.snapshot.course = [
        {found: true, lat: -33.81, lon: 151.3},
        {found: true, lat: -33.6, lon: 151.35},
        {found: false}
    ];
    const t = await create(d).get('/tracks?periodS=600');
    const rs = t.boats['503000001'];
    assert.ok(rs.length >= 10);
    assert.ok(
        rs.every((r) => r.mk === 1),
        JSON.stringify(rs.map((r) => r.mk))
    );
    assert.ok(t.own.length && t.own.every((o) => o.mk === 1));
});

test('static source: the ocean current maps exported, and none without', async () => {
    const base = {version: 1, toT: 1000, snapshot: {boats: []}, boats: {}, own: []};
    const map = {t: 1, u: [0.1], v: [null]};
    const s = create({...base, current: {maps: [{f: '20261226T000000', t: 1}], data: {'20261226T000000': map}}});
    assert.deepEqual(await s.get('/current/map?f=20261226T000000'), map);
    await assert.rejects(s.get('/current/map?f=20261227T000000'), /not in a review page/);
    await assert.rejects(create(base).get('/current/map?f=20261226T000000'), /not in a review page/);
});
