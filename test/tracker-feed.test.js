'use strict';
/*
 * tracker-feed.js: journalled CYCA fixes replayed as the planned importer would publish
 * them (Plan-v2.md 6.3), under MMSI or uuid contexts with their own $source.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tf = require('./sim/tracker-feed');
const {tmpdir} = require('./sim/tmpdir');

const T0 = Date.parse('2026-12-04T07:00:00Z');
const fix = (id, t, lat, lon, extra = {}) => ({
    k: 'r',
    boatId: id,
    src: 'cyca',
    t,
    lat,
    lon,
    cogRad: 1,
    sogMs: 4,
    us: null,
    ...extra
});

function dataDir() {
    const dir = tmpdir();
    fs.mkdirSync(path.join(dir, 'journal'));
    const lines = [
        {k: 'n', id: 'cyca:1', name: 'Linked'},
        {k: 'n', id: 'cyca:2', name: 'Unlinked'},
        {k: 'n', id: 'cyca:3', name: 'Marked'},
        {k: 'n', id: 'cyca:4', name: 'Us'},
        {k: 'n', id: '503000001', name: 'An AIS boat'},
        fix('cyca:1', T0 - 3600e3, -33.86, 151.25, {sogMs: null, cogRad: 0}), // pre-start placeholder
        fix('cyca:1', T0, -33.5, 151.5),
        fix('cyca:2', T0, -33.4, 151.6),
        fix('cyca:3', T0, -33.3, 151.7),
        fix('cyca:4', T0, -33.2, 151.8),
        {k: 'r', boatId: '503000001', src: 'ais', t: T0, lat: -33, lon: 151}
    ];
    fs.writeFileSync(path.join(dir, 'journal', 'seg-1.thin.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    // A later raw segment repeats a fix (restart) and adds one; the torn last line is skipped.
    const more = [fix('cyca:1', T0, -33.5, 151.5), fix('cyca:1', T0 + 600e3, -33.45, 151.55)];
    fs.writeFileSync(
        path.join(dir, 'journal', 'seg-2.jsonl'),
        more.map((l) => JSON.stringify(l)).join('\n') + '\n{"k":"r","boa'
    );
    fs.writeFileSync(
        path.join(dir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: 196, links: {linked: '503111111', us: '503029690'}, noAis: ['marked']})
    );
    return dir;
}

test('reads the tracker fixes and names, not AIS', () => {
    const d = tf.readTrackerData(dataDir());
    assert.equal(d.fixes.length, 7);
    assert.ok(d.fixes.every((r) => r.src === 'cyca'));
    assert.deepEqual([...d.names.keys()], ['cyca:1', 'cyca:2', 'cyca:3', 'cyca:4']);
    assert.equal(d.state.raceId, 196);
});

test('linked boats go to their MMSI, No AIS to a uuid, our own entry and unlinked boats nowhere', () => {
    const d = tf.readTrackerData(dataDir());
    const c = tf.contextsOf(d, {ownMmsi: '503029690'});
    assert.deepEqual([...c.keys()], ['cyca:1', 'cyca:3']);
    assert.equal(c.get('cyca:1').context, 'vessels.urn:mrn:imo:mmsi:503111111');
    assert.match(
        c.get('cyca:3').context,
        /^vessels\.urn:mrn:signalk:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    assert.equal(c.get('cyca:3').how, 'no-ais');

    const all = tf.contextsOf(d, {ownMmsi: '503029690', unlinked: 'uuid', noAis: ['Linked']});
    assert.deepEqual([...all.keys()].sort(), ['cyca:1', 'cyca:2', 'cyca:3']);
    assert.equal(all.get('cyca:2').how, 'unlinked');
    assert.equal(all.get('cyca:1').how, 'mmsi', 'a link wins over a No AIS mark');
});

test('the uuid is fixed by the name, whatever its case', () => {
    assert.equal(tf.boatUuid('Love & War'), tf.boatUuid(' love & war '));
    assert.notEqual(tf.boatUuid('Love & War'), tf.boatUuid('Alive'));
});

test('events: deduplicated, no placeholder, slot timestamp, sent after the lag, own $source', () => {
    const d = tf.readTrackerData(dataDir());
    const c = tf.contextsOf(d, {ownMmsi: '503029690'});
    const shiftMs = 86400e3;
    const ev = tf.trackerEvents(d.fixes, c, {shiftMs, lagMs: 60e3});
    assert.deepEqual(
        ev.map((e) => [e.boatId, e.t - shiftMs - 60e3]),
        [
            ['cyca:1', T0],
            ['cyca:3', T0],
            ['cyca:1', T0 + 600e3]
        ]
    );
    const u = ev[0].d.updates[0];
    assert.equal(ev[0].d.context, 'vessels.urn:mrn:imo:mmsi:503111111');
    assert.equal(u.$source, 'signalk-race-tracker.cyca');
    assert.equal(u.source, undefined, 'a source object would make the server relabel it');
    assert.equal(u.timestamp, new Date(T0 + shiftMs).toISOString());
    assert.deepEqual(u.values, [
        {path: 'navigation.position', value: {latitude: -33.5, longitude: 151.5}},
        {path: 'navigation.courseOverGroundTrue', value: 1},
        {path: 'navigation.speedOverGround', value: 4}
    ]);
});

test('the start batch is each boat latest fix, or with --history all of them', () => {
    const d = tf.readTrackerData(dataDir());
    const ev = tf.trackerEvents(d.fixes, tf.contextsOf(d, {ownMmsi: 'x'}), {shiftMs: 0, lagMs: 0});
    const now = T0 + 3600e3;
    assert.deepEqual(
        tf.startBatch(ev, now, true).map((e) => [e.boatId, e.t]),
        [
            ['cyca:3', T0],
            ['cyca:4', T0],
            ['cyca:1', T0 + 600e3]
        ]
    );
    assert.equal(tf.startBatch(ev, now, false).length, 4);
    assert.equal(tf.startBatch(ev, T0 - 1, true).length, 0);
});

test('arguments', () => {
    assert.throws(() => tf.parseArgs([]), /--journal/);
    assert.throws(() => tf.parseArgs(['--journal', 'x', '--unlinked', 'all']), /skip or uuid/);
    assert.throws(() => tf.parseArgs(['--journal', 'x', '--bogus']), /unknown argument/);
    assert.throws(() => tf.parseArgs(['--journal', 'x', '--gap', '-1']), /--gap/);
    assert.equal(tf.parseArgs(['--journal', 'x']).gapS, 180);
    const a = tf.parseArgs(['--journal', 'x', '--at', '2026-12-05T06:00+11:00', '--no-ais', 'A,B', '--lag', '0']);
    assert.equal(a.at, Date.parse('2026-12-04T19:00:00Z'));
    assert.deepEqual(a.noAis, ['A', 'B']);
    assert.equal(a.lagS, 0);
});

test('the latest AIS position time ignores our own source', () => {
    const iso = (t) => new Date(t).toISOString();
    assert.equal(tf.latestAisMs(null), null);
    assert.equal(tf.latestAisMs({name: 'X'}), null);
    assert.equal(tf.latestAisMs({navigation: {position: {$source: 'c.AI', timestamp: iso(T0)}}}), T0);
    assert.equal(tf.latestAisMs({navigation: {position: {$source: tf.SOURCE, timestamp: iso(T0)}}}), null);
    const both = {
        $source: tf.SOURCE,
        timestamp: iso(T0 + 600e3),
        values: {
            [tf.SOURCE]: {timestamp: iso(T0 + 600e3)},
            'c.AI': {timestamp: iso(T0)},
            'n2k.43': {timestamp: iso(T0 + 5e3)}
        }
    };
    assert.equal(tf.latestAisMs({navigation: {position: both}}), T0 + 5e3);
});

test('a linked fix goes only when over the gap after AIS; uuid boats always', () => {
    const iso = (t) => new Date(t).toISOString();
    const linked = {context: 'vessels.urn:mrn:imo:mmsi:503093780', name: 'Calibre 12', how: 'mmsi'};
    const vessel = {name: 'CALIBRE  12', navigation: {position: {$source: 'c.AI', timestamp: iso(T0)}}};
    const opts = {gapMs: 180e3, named: new Set()};
    assert.deepEqual(tf.decide(linked, T0 + 10e3, vessel, opts), {fix: false, name: false}, '10 s after AIS');
    assert.equal(tf.decide(linked, T0 + 180e3, vessel, opts).fix, false, 'exactly the gap');
    assert.equal(tf.decide(linked, T0 + 181e3, vessel, opts).fix, true);
    assert.equal(tf.decide(linked, T0 - 600e3, vessel, opts).fix, false, 'never behind AIS');
    assert.deepEqual(tf.decide(linked, T0, null, opts), {fix: true, name: true}, 'unknown to the server');
    const uuid = {context: 'vessels.urn:mrn:signalk:uuid:x', name: 'Min River (DH)', how: 'unlinked'};
    assert.equal(tf.decide(uuid, T0, vessel, opts).fix, true, 'a uuid context has no AIS to wait for');
});

test('a name goes when there is none, or a different one once', () => {
    const c = {context: 'vessels.urn:mrn:imo:mmsi:1', name: 'Western Morning', how: 'mmsi'};
    const named = new Set();
    const d = (name) => tf.decide(c, T0, name === undefined ? {} : {name}, {gapMs: 0, named}).name;
    assert.equal(d(undefined), true);
    assert.equal(d('  '), true);
    assert.equal(d(' western   MORNING '), false, 'case and spacing only');
    assert.equal(d('WSTRN MORNING'), true, 'differs');
    named.add(c.context);
    assert.equal(d('WSTRN MORNING'), false, 'not again: AIS would flip it back each static report');
    assert.equal(d(undefined), true, 'gone: put it back');
});
