'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Current, newestOf, parseMap, LOOK_EVERY_MS, MAX_MAPS} = require('../lib/current');
const CUR = require('../public/current');
const {oceanSim, das, ascii} = require('./sim/ocean-sim');
const {tmpdir} = require('./sim/tmpdir');

// Linear in latitude and longitude, so between grid points is exact; land west of 150 E.
const field = (lat, lon) => (lon < 149.9 ? null : [(lon - 150) / 10, (lat + 40) / 10]);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

function setup({days = ['20261225T000000', '20261226T000000'], dataDir = tmpdir()} = {}) {
    let now = Date.UTC(2026, 11, 28, 23);
    const sim = oceanSim({days, field});
    const errors = [];
    const mk = () => new Current({dataDir, fetch: sim.fetch, clock: () => now, onError: (e) => errors.push(e)});
    const cur = mk();
    cur.start();
    const visit = async (c = cur) => {
        c.want();
        await c.busy;
    };
    return {sim, cur, mk, visit, dataDir, errors, pass: (ms) => (now += ms), setNow: (t) => (now = t)};
}

test('parseMap: the grid from the answer, m/s by its scale, null on land', () => {
    const m = parseMap(ascii(60, 200, 425, 525, field), das());
    assert.deepEqual([m.w, m.h, m.d], [101, 141, 0.2]);
    near(m.lat0, -48, 1e-4, 'south');
    near(m.lon0, 142, 1e-4, 'west');
    assert.equal(m.u.length, 101 * 141);
    assert.equal(m.u[0], null);
    // 45 S, 152 E: row 15, column 50.
    near(m.u[15 * 101 + 50], 0.2, 0.001, 'east');
    near(m.v[15 * 101 + 50], -0.5, 0.001, 'north');
    assert.throws(() => parseMap(ascii(60, 200, 425, 525, field).slice(0, 60000), das()), /cut short|no grid/);
    assert.throws(() => parseMap('<html>busy</html>', das()), /no grid/);
    assert.throws(() => parseMap(ascii(60, 200, 425, 525, field), 'Attributes {}'), /no scale/);
});

test('newestOf: the newest daily map listed, whatever the order; null for none', () => {
    const p = (s) => `IMOS/OceanCurrent/GSLA/NRT/2026/IMOS_OceanCurrent_HV_${s}Z_GSLA_FV02_NRT.nc`;
    const xml = ['20261226T000000', '20260101T180000'].map((s) => `<dataset urlPath="${p(s)}">`).join('\n');
    assert.deepEqual(newestOf(xml), {stamp: '20261226T000000', path: p('20261226T000000')});
    assert.equal(newestOf('<catalog/>'), null);
});

test('nothing asked until wanted; the newest map only, then a look every 3 hours', async () => {
    const x = setup();
    assert.equal(x.sim.log.length, 0);
    assert.deepEqual(x.cur.summary(), {maps: [], state: 'idle', error: null});
    x.cur.want();
    x.cur.want(); // a second screen: the one visit
    assert.equal(x.cur.summary().state, 'fetching');
    await x.cur.busy;
    assert.equal(x.sim.log.length, 3, 'the list, the scales, the part of the map');
    assert.deepEqual(x.cur.summary(), {
        maps: [{f: '20261226T000000', t: Date.UTC(2026, 11, 26)}],
        state: 'ok',
        error: null
    });
    const m = JSON.parse(fs.readFileSync(x.cur.mapPath('20261226T000000'), 'utf8'));
    assert.equal(m.t, Date.UTC(2026, 11, 26));
    assert.equal(m.v.length, m.w * m.h);
    await x.visit();
    assert.equal(x.sim.log.length, 3, 'not again so soon');
    x.pass(LOOK_EVERY_MS);
    await x.visit();
    assert.equal(x.sim.log.length, 4, 'the list only: nothing newer');
    x.sim.days.push('20261227T000000');
    x.pass(LOOK_EVERY_MS);
    await x.visit();
    assert.deepEqual(
        x.cur.summary().maps.map((k) => k.f),
        ['20261226T000000', '20261227T000000']
    );
    assert.deepEqual(x.errors, []);
});

test('offline: held maps kept, also over a restart; tried again after a minute, then less often', async () => {
    const x = setup();
    await x.visit();
    x.sim.fail = 503;
    const c = x.mk();
    fs.writeFileSync(path.join(x.dataDir, 'current', '20261227T000000.json.9.tmp'), 'torn');
    c.start();
    assert.equal(c.summary().maps.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(x.dataDir, 'current')), ['20261226T000000.json']);
    await x.visit(c);
    assert.deepEqual([c.summary().state, c.summary().error, c.summary().maps.length], ['error', 'HTTP 503', 1]);
    const n = x.sim.log.length;
    x.pass(59e3);
    await x.visit(c);
    assert.equal(x.sim.log.length, n, 'not yet');
    x.pass(2e3);
    await x.visit(c);
    assert.equal(x.sim.log.length, n + 1);
    x.pass(61e3);
    await x.visit(c);
    assert.equal(x.sim.log.length, n + 1, 'two minutes the second time');
    x.sim.fail = null;
    x.pass(60e3);
    await x.visit(c);
    assert.equal(c.summary().state, 'ok');
    // The clock set back a day: still looks.
    x.pass(-86400e3);
    const k = x.sim.log.length;
    await x.visit(c);
    assert.equal(x.sim.log.length, k + 1);
    c.stop();
    x.pass(5 * 86400e3);
    await x.visit(c);
    assert.equal(x.sim.log.length, k + 1, 'nothing once stopped');
});

test("1 January: last year's newest map, with no list for this year yet", async () => {
    const x = setup({days: ['20261230T000000']});
    x.setNow(Date.UTC(2027, 0, 1, 1));
    await x.visit();
    assert.deepEqual(
        x.cur.summary().maps.map((k) => k.f),
        ['20261230T000000']
    );
});

test('at most 14 maps held, the newest', async () => {
    const x = setup({days: []});
    for (let i = 1; i <= MAX_MAPS + 2; i++) {
        x.sim.days.push(`202612${String(i).padStart(2, '0')}T000000`);
        await x.visit();
        x.pass(LOOK_EVERY_MS);
    }
    const files = fs.readdirSync(path.join(x.dataDir, 'current')).sort();
    assert.equal(files.length, MAX_MAPS);
    assert.equal(files[0], '20261203T000000.json');
    assert.equal(x.cur.mapPath('20261201T000000'), null);
    assert.equal(x.cur.mapPath('../user'), null);
});

test('webapp: the current at a place, between grid points; none on land or off the map', () => {
    const m = parseMap(ascii(60, 200, 425, 525, field), das());
    const c = CUR.at(m, -42.33, 153.27);
    near(c.u, 0.327, 0.002, 'east');
    near(c.v, -0.233, 0.002, 'north');
    assert.equal(CUR.at(m, -42, 148), null, 'land');
    assert.equal(CUR.at(m, -50, 153), null, 'south of the map');
    assert.equal(CUR.at(m, -42, 163), null, 'east of it');
    assert.ok(CUR.at(m, -20.01, 161.99), 'its corner');
    // By the coast: the nearest grid point has a current, its neighbours to the west none.
    near(CUR.at(m, -42, 149.95).v, -0.2, 0.002, 'from the sea side only');
    assert.equal(CUR.at(m, -42, 149.85), null, 'nearest to land');
});

test('webapp: the map nearest the time shown, within a week; arrows 44 to 88 px apart', () => {
    const day = (d) => ({f: String(d), t: Date.UTC(2026, 11, d)});
    const maps = [day(24), day(26), day(27)];
    const at = (d, h = 0) => (CUR.pick(maps, Date.UTC(2026, 11, d, h)) || {}).f;
    assert.equal(at(29), '27');
    assert.equal(at(26, 11), '26');
    assert.equal(at(26, 13), '27');
    assert.equal(at(1), undefined);
    assert.equal(CUR.pick([], 0), null);
    for (const s of [256 * 2 ** 5, 256 * 2 ** 8.4, 256 * 2 ** 13.99]) {
        const px = CUR.stepFor(s) * s;
        assert.ok(px >= 44 && px < 88, `${px}`);
    }
});
