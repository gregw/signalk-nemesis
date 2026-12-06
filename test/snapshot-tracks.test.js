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
    // Without markOf: no mk at all.
    const plain = buildTracks({store, own: ownTrack, now: 3e5, periodMs: 3e5});
    assert.ok(plain.boats.b.every((r) => !('mk' in r)));
});
