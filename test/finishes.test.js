'use strict';
/* lib/finishes.js: each track's finish time, walked incrementally, recorded and kept. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Finishes} = require('../lib/finishes');
const {tmpdir} = require('./sim/tmpdir');
const geo = require('../lib/geo');

const KN = 1852 / 3600;
const DEG = Math.PI / 180;
const S = {lat: -33.864, lon: 151.245, name: 'Start'};
const A = {lat: -33.0, lon: 151.5, name: 'A'};
const F = {lat: -33.84, lon: 151.27, name: 'Finish'};
const COURSE = [S, A, F];
const at = (min, lat, lon, cogDeg) => ({t: min * 60e3, lat, lon, cogRad: cogDeg * DEG, sogMs: 6 * KN});
// Round A, south to the finish, over it, into the harbour.
const track = () => [
    at(0, -33.1, 151.45, 30),
    at(10, -33.0, 151.5, 200),
    at(200, -33.82, 151.28, 200),
    at(205, -33.85, 151.26, 220),
    at(215, -33.87, 151.23, 230)
];

test('a finish is found, kept after the track is trimmed, and saved across a restart', async () => {
    const dir = tmpdir();
    const f = new Finishes(dir);
    f.setCourse(COURSE);
    const rs = track();
    assert.equal(f.update('b', rs.slice(0, 3)), null, 'not yet');
    const t = f.update('b', rs);
    assert.ok(t > rs[2].t && t < rs[3].t, `crossed between 200 and 205 min: ${t / 60e3}`);
    // The oldest reports trimmed: the walk starts again, but the finish stays.
    assert.equal(f.update('b', rs.slice(3)), t);
    await f.save();
    const g = new Finishes(dir);
    g.setCourse(COURSE);
    assert.equal(g.update('b', rs.slice(4)), t, 'kept across a restart');
    assert.ok(fs.existsSync(path.join(dir, 'finishes.json')));
    // A different course forgets it; so does clear.
    g.setCourse([A, F]);
    assert.equal(g.update('b', rs.slice(4)), null);
    const h = new Finishes(dir);
    h.setCourse(COURSE);
    assert.equal(h.update('b', rs), t);
    h.clear();
    assert.equal(h.update('b', rs.slice(4)), null, 'cleared');
});

test('in memory only (an export): the same finish, nothing read or written', async () => {
    const dir = tmpdir();
    const live = new Finishes(dir);
    live.setCourse(COURSE);
    const t = live.update('b', track());
    await live.save();
    const before = fs.readFileSync(path.join(dir, 'finishes.json'), 'utf8');
    const f = new Finishes(null);
    f.setCourse([A, F]); // a different course: a live one would forget its finishes and save
    f.setCourse(COURSE);
    assert.equal(f.update('b', track()), t);
    f.clear();
    await f.save();
    assert.equal(fs.readFileSync(path.join(dir, 'finishes.json'), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(dir), ['finishes.json']);
});

test('walked incrementally within a budget; a report inserted among them walks again', () => {
    const f = new Finishes(tmpdir());
    f.setCourse(COURSE);
    const rs = track();
    f.allow(2);
    assert.equal(f.update('b', rs), null, 'two reports walked so far');
    f.allow(1);
    assert.equal(f.update('b', rs), null, 'three');
    f.allow(2);
    const t = f.update('b', rs);
    assert.ok(t != null, 'finished once the walk is past the line');
    // A backfilled report among the walked ones: walked again, same finish.
    const more = [...rs.slice(0, 2), at(100, -33.4, 151.4, 200), ...rs.slice(2)];
    f.allow(Infinity);
    assert.equal(f.update('b', more), t);
    // Tracks no longer held lose their walk, not their finish.
    f.keep(new Set());
    assert.equal(f.update('b', []), t);
});

test('the latest report replaced by another at its time is walked', () => {
    const f = new Finishes(null);
    const start = {lat: 0, lon: 0};
    const mark = {lat: 1, lon: 0};
    f.setCourse([start, mark], 0);
    const rep = (i) => ({t: i * 600e3, lat: i * 0.02, lon: 0.01, cogRad: 0, sogMs: 4});
    const items = [1, 2, 3].map(rep);
    f.update('a', items);
    const sd = f.sailedOf(items[2]);
    assert.ok(sd > 0);
    items[2] = rep(3); // the same fix again: a new object, the same count and time
    f.update('a', items);
    assert.equal(f.markOf(items[2]), 1);
    assert.equal(f.sailedOf(items[2]), sd);
});

test('a next mark set by hand: walked again, undoes a finish found before it, and Auto finds it again', () => {
    const f = new Finishes(tmpdir());
    f.setCourse(COURSE);
    const rs = track();
    const t = f.update('b', rs);
    assert.ok(t != null);
    f.setNext(new Map([['b', {k: 1, t: rs[4].t}]]));
    assert.equal(f.manualOf(rs[4]), false, 'walked, not yet with it');
    assert.equal(f.update('b', rs), null, 'not finished after all');
    assert.equal(f.markOf(rs[4]), 1);
    assert.equal(f.manualOf(rs[4]), true);
    f.setNext(new Map());
    assert.equal(f.update('b', rs), t);
    // One set before the finish leaves the finish alone.
    f.setNext(new Map([['b', {k: 2, t: rs[2].t}]]));
    assert.equal(f.update('b', rs), t);
});

test('the held mark of each walked report, for /tracks; the race start', () => {
    const f = new Finishes(tmpdir());
    const rs = track();
    assert.equal(f.markOf(rs[0]), null, 'no course');
    f.setCourse(COURSE, -10 * 3600e3);
    f.update('b', rs);
    assert.deepEqual(
        rs.map((r) => f.markOf(r)),
        [1, 2, 2, 2, 2]
    );
    assert.equal(f.markOf({...rs[0]}), null, 'not walked');
    // Before the start every boat sails for the first mark.
    const g = new Finishes(tmpdir());
    g.setCourse(COURSE, 5 * 60e3);
    g.update('b', rs);
    assert.equal(g.markOf(rs[0]), 0);
});

test('the distance sailed of each walked report, with or without a course; none before a start is known', () => {
    const rs = track();
    const f = new Finishes(tmpdir());
    f.setCourse([], null);
    f.update('b', rs);
    assert.equal(f.sailedOf(rs[1]), null, 'no start');
    f.setCourse([], 0); // a start, no course: walked all the same
    f.update('b', rs);
    // Legs between reports at least 9 minutes apart (0, 10, 200, 215 min); the one at 205
    // is 200's distance plus the straight line on to it.
    const d = (a, b) => geo.distance(rs[a], rs[b]);
    const at200 = d(0, 1) + d(1, 2);
    const wants = [0, d(0, 1), at200, at200 + d(2, 3), at200 + d(2, 4)];
    rs.forEach((r, i) =>
        assert.ok(Math.abs(f.sailedOf(r) - wants[i]) < 1e-6, `report ${i}: ${f.sailedOf(r)} vs ${wants[i]}`)
    );
    const want = wants[4];
    // Walked once: a second snapshot with the same start does not walk again.
    f.allow(0);
    f.update('b', rs);
    assert.ok(Math.abs(f.sailedOf(rs.at(-1)) - want) < 1e-6);
    // A new start walks again; clear forgets.
    f.allow(Infinity);
    f.setCourse(COURSE, 5 * 60e3);
    f.update('b', rs);
    assert.equal(f.sailedOf(rs[0]), 0);
    f.clear();
    assert.equal(f.sailedOf(rs[1]), null);
});

test('trimming or thinning old reports does not walk the track again; a late report does', () => {
    for (const startT of [0, null]) {
        const f = new Finishes(null);
        f.setCourse(COURSE, startT);
        // A sample a second, sailing north.
        const own = Array.from({length: 1000}, (_, i) => ({...at(0, -33.5 + i * 3e-5, 151.4, 0), t: 1000 + i * 1000}));
        const walked = (items) => {
            f.allow(1e6);
            f.update('self', items);
            return 1e6 - f.budget;
        };
        assert.equal(walked(own.slice(0, 900)), 900);
        const sd = f.sailedOf(own[899]);
        assert.equal(walked(own.slice(1, 901)), 1, 'the oldest dropped, one new');
        assert.equal(walked(own.slice(50, 901)), 0, 'only trimmed');
        const thinned = own.slice(50, 910).filter((r, i) => i > 400 || i % 10 === 0);
        assert.equal(walked(thinned), 9, 'thinned, nine new');
        if (startT !== null) assert.ok(f.sailedOf(own[905]) > sd, 'the distance sailed carries on');
        // Two dropped and a late one inserted: fewer reports, but one of them not walked.
        const late = {...own[600], t: own[600].t + 500};
        const items = thinned
            .slice(2)
            .concat(late)
            .sort((a, b) => a.t - b.t);
        assert.equal(walked(items), items.length, 'walked again for the late one');
        assert.ok(f.markOf(late) !== null);
    }
});
