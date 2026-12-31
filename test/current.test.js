'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Current, listOf, parseMap, LOOK_EVERY_MS, MAX_MAPS} = require('../lib/current');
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

test('listOf: the daily maps listed, oldest first', () => {
    const p = (s) => `IMOS/OceanCurrent/GSLA/NRT/2026/IMOS_OceanCurrent_HV_${s}Z_GSLA_FV02_NRT.nc`;
    const xml = ['20261226T000000', '20260101T180000'].map((s) => `<dataset urlPath="${p(s)}">`).join('\n');
    assert.deepEqual(
        listOf(xml),
        ['20260101T180000', '20261226T000000'].map((stamp) => ({stamp, path: p(stamp)}))
    );
    assert.deepEqual(listOf('<catalog/>'), []);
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

test("the race's maps: those out so far, the rest as they come, kept after newer ones", async () => {
    const stampOf = (t) => new Date(t).toISOString().replace(/[-:]/g, '').slice(0, 15);
    const start = Date.UTC(2026, 11, 26, 2);
    const DAY = 86400e3;
    // Each day's map comes out 2 days and 23 hours after its time.
    const x = setup({days: []});
    const publish = (now) => {
        x.sim.days.length = 0;
        for (let t = Date.UTC(2026, 11, 20); t + 71 * 3600e3 <= now; t += DAY) x.sim.days.push(stampOf(t));
        x.setNow(now);
    };
    const visit = async (startT) => {
        x.cur.want(startT);
        await x.cur.busy;
    };
    const held = () => x.cur.summary().maps.map((m) => m.f.slice(4, 8));
    publish(Date.UTC(2026, 11, 29));
    await visit(null);
    assert.deepEqual(held(), ['1226'], 'no race known: the newest only');
    await visit(start);
    assert.deepEqual(held(), ['1226'], 'the one nearest the start is the newest');
    // Not looked at again until the race is over, over the new year.
    publish(Date.UTC(2027, 0, 4));
    await visit(start);
    assert.deepEqual(held(), ['1226', '1227', '1228', '1229', '1230', '1231', '0101']);
    const log = x.sim.log.length;
    x.pass(LOOK_EVERY_MS);
    await visit(start);
    assert.equal(x.sim.log.length, log + 2, 'nothing fetched twice: the two lists only');
    // Weeks later, the newest each day: the race's are still held.
    for (let d = 8; d <= 30; d++) {
        publish(Date.UTC(2027, 0, d));
        await visit(start);
    }
    const all = held();
    for (const d of ['1226', '1227', '1231', '0101', '0105', '0127']) assert.ok(all.includes(d), `${d} in ${all}`);
    assert.ok(all.length <= MAX_MAPS + 12, `bounded: ${all.length}`);
    // The Chart then has, at each time of the race, the map of within half a day.
    for (let t = start; t < start + 7 * DAY; t += 3 * 3600e3)
        assert.ok(Math.abs(CUR.pick(x.cur.summary().maps, t).t - t) <= DAY / 2, new Date(t).toISOString());
    // Another race: its maps at once, this one's dropped but for the newest.
    await visit(Date.UTC(2026, 11, 21, 2));
    assert.ok(held().includes('1221') && x.cur.summary().state === 'ok', held().join());
    assert.deepEqual(x.errors, []);
});

test("the race's maps: a break part way keeps those got, and goes on from there", async () => {
    const x = setup({days: ['20261225T000000', '20261226T000000', '20261227T000000', '20261228T000000']});
    const fetch = x.sim.fetch;
    let n = 0;
    x.cur.fetch = (u, o) => (++n > 5 ? Promise.reject(new Error('offline')) : fetch(u, o));
    const start = Date.UTC(2026, 11, 25, 2);
    x.cur.want(start);
    await x.cur.busy;
    assert.deepEqual([x.cur.summary().state, x.cur.summary().maps.length], ['error', 2]);
    x.cur.fetch = fetch;
    x.pass(61e3);
    x.cur.want(start);
    await x.cur.busy;
    assert.deepEqual([x.cur.summary().state, x.cur.summary().maps.length], ['ok', 4]);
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

test("webapp: a map's age at the time shown, or how much later it is", () => {
    const t = Date.UTC(2026, 11, 26);
    const at = (h) => CUR.ageText(t, t + h * 3600e3);
    assert.deepEqual([75.2, 1, 0.4, -0.4, -1, -11.6].map(at), [
        '75 hours old',
        '1 hour old',
        'under 1 hour old',
        'under 1 hour old',
        '1 hour later',
        '12 hours later'
    ]);
});

test('webapp: a colour each half knot, the last from 2 kn, further from the background the stronger', () => {
    assert.deepEqual([0.1, 0.49, 0.5, 1, 1.6, 2, 4].map(CUR.band), [0, 0, 1, 2, 3, 4, 4]);
    const lum = (hex) =>
        [1, 3, 5]
            .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
            .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
            .reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i], 0);
    const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    for (const [colors, bg] of [
        [CUR.COLORS, '#ffffff'],
        [CUR.COLORS_DARK, '#2f4f4f']
    ]) {
        const c = colors.map((x) => contrast(x, bg));
        assert.ok(c[0] >= 2.2, `the weakest is seen: ${c[0]}`);
        for (let i = 1; i < c.length; i++) assert.ok(c[i] / c[i - 1] >= 1.2, `step ${i} on ${bg}: ${c.join()}`);
    }
});

test('webapp: the map nearest the time shown, within a week; arrows closer when zoomed out', () => {
    const day = (d) => ({f: String(d), t: Date.UTC(2026, 11, d)});
    const maps = [day(24), day(26), day(27)];
    const at = (d, h = 0) => (CUR.pick(maps, Date.UTC(2026, 11, d, h)) || {}).f;
    assert.equal(at(29), '27');
    assert.equal(at(26, 11), '26');
    assert.equal(at(26, 13), '27');
    assert.equal(at(1), undefined);
    assert.equal(CUR.pick([], 0), null);
    // Zoomed out, 24 to 48 px; from where the map's points are 44 px apart, 44 to 88.
    for (const [z, min] of [
        [4, 24],
        [6.7, 24],
        [7.4, 24],
        [9, 44],
        [12.99, 44]
    ]) {
        const s = 256 * 2 ** z;
        const px = CUR.stepFor(s, 0.2) * s;
        assert.ok(px >= min && px < 2 * min, `zoom ${z}: ${px}`);
    }
});

test('for an export: the maps shown in its time, waiting for a fetch only so long', async () => {
    const x = setup({days: ['20261224T000000', '20261225T000000', '20261226T000000', '20261227T000000']});
    const start = Date.UTC(2026, 11, 25, 2);
    const e = await x.cur.forExport(start, start - 3600e3, Date.UTC(2026, 11, 26, 6));
    assert.deepEqual(
        e.maps.map((m) => m.f),
        ['20261225T000000', '20261226T000000']
    );
    assert.deepEqual(Object.keys(e.data), ['20261225T000000', '20261226T000000']);
    // IMOS not answering at all: gone on without.
    const y = setup();
    y.cur.fetch = () => new Promise(() => {});
    const t0 = Date.now();
    assert.deepEqual(await y.cur.forExport(start, start, start + 3600e3, 100), {maps: [], data: {}});
    assert.ok(Date.now() - t0 < 2000);
    y.cur.stop();
});

test('stepping back from a held map: the one before it, up to a week before the start', async () => {
    const start = Date.UTC(2026, 11, 26, 2);
    // No map for the 24th.
    const days = [16, 17, 18, 19, 20, 21, 22, 23, 25, 26, 27].map((d) => `202612${d}T000000`);
    const x = setup({days});
    x.setNow(Date.UTC(2026, 11, 30));
    const want = async (back) => {
        x.cur.want(start, back);
        await x.cur.busy;
    };
    const held = () => x.cur.summary().maps.map((m) => m.f.slice(6, 8));
    const before = (d) => CUR.before(x.cur.summary(), `202612${d}T000000`);
    await want(null);
    assert.deepEqual(held(), ['26', '27'], 'not fetched until stepped to');
    assert.deepEqual(before(27), {held: x.cur.summary().maps[0], fetch: false});
    assert.deepEqual(before(26), {held: null, fetch: true});
    // At once, though no look is due; asked again on each poll until it is held.
    x.cur.want(start, '20261226T000000');
    assert.equal(x.cur.summary().state, 'fetching');
    x.cur.want(start, '20261226T000000');
    await x.cur.busy;
    assert.deepEqual(held(), ['25', '26', '27']);
    await want('20261225T000000');
    assert.deepEqual(held(), ['23', '25', '26', '27'], 'over the missing day');
    // The day between is asked for once, then known not to be had.
    assert.equal(before(25).fetch, true);
    await want('20261225T000000');
    assert.deepEqual([before(25).fetch, before(25).held.f], [false, '20261223T000000']);
    for (const d of [23, 22, 21, 20]) await want(`202612${d}T000000`);
    const all = ['19', '20', '21', '22', '23', '25', '26', '27'];
    assert.deepEqual(held(), all);
    // A week before the start is as far as it goes, asked or not.
    assert.deepEqual(before(19), {held: null, fetch: false});
    const n = x.sim.log.length;
    await want('20261219T000000');
    assert.deepEqual(held(), all);
    await want('20261219T000000');
    await want('nonsense');
    assert.ok(x.sim.log.length - n <= 1, 'a list at most');
    // Kept with the race's however many newer ones come.
    for (let d = 1; d <= 20; d++) {
        x.sim.days.push(new Date(Date.UTC(2027, 0, d)).toISOString().replace(/[-:]/g, '').slice(0, 15));
        x.setNow(Date.UTC(2027, 0, d + 3));
        await want(null);
    }
    assert.deepEqual(held().slice(0, all.length), all);
    // Offline: the error, and not hammered by the polls.
    const y = setup({days: ['20261225T000000', '20261226T000000']});
    y.cur.want(start);
    await y.cur.busy;
    y.sim.fail = 503;
    y.cur.want(start, '20261226T000000');
    await y.cur.busy;
    assert.equal(y.cur.summary().state, 'error');
    const m = y.sim.log.length;
    y.cur.want(start, '20261226T000000');
    assert.equal(y.cur.busy, null);
    assert.equal(y.sim.log.length, m);
    y.sim.fail = null;
    y.pass(61e3);
    y.cur.want(start, '20261226T000000');
    await y.cur.busy;
    assert.equal(y.cur.summary().maps.length, 2, 'tried again after a minute');
    // No race known: nothing before.
    const z = setup();
    await z.visit();
    assert.equal(CUR.before(z.cur.summary(), z.cur.summary().maps[0].f).fetch, false);
});
