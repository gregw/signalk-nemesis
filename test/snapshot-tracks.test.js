'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {buildTracks} = require('../lib/snapshot');

test('tracks: each report carries the held mark the plugin walked (mk), when it has one', () => {
    const rs = [0, 1, 2].map((i) => ({t: i * 60e3, lat: -33, lon: 151 + i / 100, cogRad: 1, sogMs: 3, src: 'ais'}));
    const own = [0, 1].map((i) => ({t: i * 60e3 + 1, lat: -33.1, lon: 151, cogRad: 1, sogMs: 3}));
    const store = {all: () => [{id: 'b', track: {between: () => rs}}]};
    const ownTrack = {at: () => null, between: () => own};
    const held = new Map([
        [rs[0], 2],
        [rs[2], 3],
        [own[0], 0]
    ]);
    const out = buildTracks({store, own: ownTrack, now: 3e5, periodMs: 3e5, markOf: (r) => held.get(r) ?? null});
    assert.deepEqual(
        out.boats.b.map((r) => r.mk),
        [2, undefined, 3]
    );
    assert.deepEqual(
        out.own.map((r) => r.mk),
        [0, undefined]
    );
    // The distance sailed (sd) from the same walk, where it has one.
    const sd = new Map([
        [rs[1], 1234],
        [own[1], 99]
    ]);
    const withSd = buildTracks({store, own: ownTrack, now: 3e5, periodMs: 3e5, sailedOf: (r) => sd.get(r) ?? null});
    assert.deepEqual(
        withSd.boats.b.map((r) => r.sd),
        [undefined, 1234, undefined]
    );
    assert.deepEqual(
        withSd.own.map((r) => r.sd),
        [undefined, 99]
    );
    // Without markOf: no mk at all.
    const plain = buildTracks({store, own: ownTrack, now: 3e5, periodMs: 3e5});
    assert.ok(plain.boats.b.every((r) => !('mk' in r)));
});
