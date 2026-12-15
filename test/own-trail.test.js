'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {OwnTrail} = require('../lib/own-trail');
const {OwnState} = require('../lib/own-state');

const p = (t) => ({t, lat: -33 + t / 1e9, lon: 151, cogRad: 1});

test('keeps one position per interval, positions only', () => {
    const tr = new OwnTrail({intervalMs: 120e3, maxSpanMs: 3600e3});
    let kept = 0;
    for (let t = 0; t <= 600e3; t += 1000) if (tr.add(p(t))) kept++;
    assert.equal(kept, 6);
    assert.deepEqual(
        tr.between(0, 1e12).map((s) => s.t),
        [0, 120e3, 240e3, 360e3, 480e3, 600e3]
    );
    assert.deepEqual(Object.keys(tr.between(0, 1e12)[0]), ['t', 'lat', 'lon']);
});

test('older positions fill gaps (journal order, report.us) but not near a kept one', () => {
    const tr = new OwnTrail({intervalMs: 120e3, maxSpanMs: 3600e3});
    tr.add(p(1000e3));
    assert.equal(tr.add(p(500e3)), true, 'a gap');
    assert.equal(tr.add(p(560e3)), false, 'within the interval after a kept one');
    assert.equal(tr.add(p(450e3)), false, 'within the interval before a kept one');
    assert.equal(tr.add(p(300e3)), true);
    assert.deepEqual(
        tr.between(0, 1e12).map((s) => s.t),
        [300e3, 500e3, 1000e3]
    );
});

test('bounded by span and count; bad input ignored; clear', () => {
    const tr = new OwnTrail({intervalMs: 60e3, maxSpanMs: 600e3});
    for (let t = 0; t <= 3600e3; t += 60e3) tr.add(p(t));
    const all = tr.between(0, 1e12);
    assert.equal(all[0].t, 3000e3);
    assert.ok(all.length <= 12);
    assert.equal(tr.add(p(100e3)), false, 'older than the span');
    assert.equal(tr.add({t: 4000e3, lat: null, lon: 151}), false);
    assert.equal(tr.add(null), false);
    tr.clear();
    assert.equal(tr.between(0, 1e12).length, 0);
});

test('dropSource: our tracker fixes go, instrument positions stay', () => {
    const tr = new OwnTrail({intervalMs: 1000});
    tr.add({t: 0, lat: 1, lon: 1});
    tr.add({t: 5000, lat: 2, lon: 2, src: 'cyca'});
    assert.equal(tr.dropSource('cyca'), 1);
    assert.deepEqual(tr.between(-Infinity, Infinity), [{t: 0, lat: 1, lon: 1}]);
    const own = new OwnState({minIntervalMs: 1000});
    own.add({t: 0, lat: 1, lon: 1});
    own.add({t: 5000, lat: 2, lon: 2, src: 'cyca'});
    assert.equal(own.dropSource('cyca'), 1);
    assert.deepEqual(own.between(-Infinity, Infinity).map((x) => x.t), [0]);
});
