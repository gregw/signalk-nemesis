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

test('tracks after an earlier answer: a webapp that merges them holds what a full answer gives', () => {
    const {TrackStore, lastArrival, nextArrival} = require('../lib/track-store');
    const {OwnState} = require('../lib/own-state');
    const M = 60e3;
    const store = new TrackStore();
    const own = new OwnState();
    const rep = (boatId, t) => ({boatId, t, lat: -33 - t / 1e9, lon: 151, cogRad: 1, sogMs: 3, src: 'ais', us: null});
    const walked = new Map();
    let have = null; // the webapp: {rev, boats, own}
    const periodMs = 60 * M;
    const ask = (now, after) =>
        buildTracks({store, own, now, periodMs, after, rewalkedAt: (id) => walked.get(id) || 0});
    const byT = (a, b) => a.t - b.t;
    const merged = (a, b) => [...new Map([...(a || []), ...b].map((x) => [x.t, x])).values()].sort(byT);
    const poll = (now) => {
        const r = ask(now, have && have.rev);
        if (!r.inc) have = {boats: {}, own: []};
        for (const [id, rs] of Object.entries(r.boats))
            have.boats[id] = r.inc && r.whole.includes(id) ? rs : merged(have.boats[id], rs);
        have.own = merged(have.own, r.own);
        have.rev = {arrival: lastArrival(), toT: now};
        for (const id of Object.keys(have.boats)) {
            have.boats[id] = have.boats[id].filter((x) => x.t >= now - periodMs);
            if (!have.boats[id].length) delete have.boats[id];
        }
        have.own = have.own.filter((x) => x.t >= now - periodMs);
        return r;
    };
    const same = (now, what) => {
        const full = ask(now, null);
        assert.equal(full.inc, undefined);
        assert.deepEqual(have.boats, full.boats, what);
        // Our track is one sample per 30 s: the window's oldest may be of a cut bucket.
        const inner = (a) => a.filter((x) => x.t >= now - periodMs + 30e3);
        assert.deepEqual(inner(have.own), inner(full.own), what);
    };
    let t = 1000 * M;
    const sail = (min) => {
        for (const end = t + min * M; t < end; t += 1000) {
            own.add({t, lat: -33, lon: 151, cogRad: 1, sogMs: 3});
            if (t % 30e3 === 0) for (const id of ['a', 'b']) store.add(rep(id, t));
        }
    };
    sail(70);
    poll(t);
    same(t, 'the first, in full');
    sail(1);
    const inc = poll(t);
    assert.ok(inc.inc && inc.boats.a.length <= 4, `${inc.boats.a.length} reports for a minute`);
    same(t, 'a minute on');
    // A tracker fix 25 minutes old, a report from ahead of our clock, a new boat.
    store.add(rep('b', t - 25 * M + 7));
    store.add(rep('a', t + 5000));
    store.add(rep('c', t - 10 * M));
    const late = poll(t);
    assert.deepEqual(Object.keys(late.boats).sort(), ['b', 'c'], 'not the early one yet');
    same(t, 'late reports');
    t += 90e3;
    assert.ok(
        poll(t).boats.a.some((x) => x.t === t - 85e3),
        'the early one, once its time has come'
    );
    same(t, 'an early report');
    // Nothing new: nothing sent. Walked again: that boat whole, and only it.
    t += 60e3;
    assert.deepEqual([poll(t).boats, poll(t).own], [{}, []]);
    walked.set('b', nextArrival());
    const again = poll(t);
    assert.deepEqual([Object.keys(again.boats), again.whole], [['b'], ['b']]);
    same(t, 'walked again');
});
