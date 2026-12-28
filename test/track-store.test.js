'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {RingBuffer, TrackStore, currentReport} = require('../lib/track-store');

const r = (boatId, t, extra = {}) => ({boatId, t, lat: 0, lon: 0, cogRad: 0, sogMs: 0, src: 'ais', ...extra});

test('ring buffer keeps time order, replaces duplicates and evicts oldest', () => {
    const b = new RingBuffer(3);
    b.insert({t: 10});
    b.insert({t: 30});
    b.insert({t: 20});
    assert.deepEqual(
        b.items.map((x) => x.t),
        [10, 20, 30]
    );
    b.insert({t: 20, v: 'new'});
    assert.equal(b.items[1].v, 'new');
    assert.equal(b.length, 3);
    const evicted = b.insert({t: 40});
    assert.equal(evicted.t, 10);
    assert.deepEqual(
        b.items.map((x) => x.t),
        [20, 30, 40]
    );
});

test('atOrBefore binary search', () => {
    const b = new RingBuffer(10);
    for (const t of [10, 20, 30]) b.insert({t});
    assert.equal(b.atOrBefore(5), null);
    assert.equal(b.atOrBefore(10).t, 10);
    assert.equal(b.atOrBefore(25).t, 20);
    assert.equal(b.atOrBefore(99).t, 30);
});

test('store trims each boat to its time span', () => {
    const s = new TrackStore({maxSpanMs: 100, maxReportsPerBoat: 100});
    for (const t of [0, 50, 100, 150, 200]) s.add(r('a', t));
    assert.deepEqual(
        s.get('a').track.items.map((x) => x.t),
        [100, 150, 200]
    );
});

test('store caps boat count, evicting the least recently heard, never the new one', () => {
    const s = new TrackStore({maxBoats: 2});
    s.add(r('a', 100));
    s.add(r('b', 200));
    s.add(r('c', 300));
    assert.deepEqual(
        s
            .all()
            .map((b) => b.id)
            .sort(),
        ['b', 'c']
    );
});

test('currentReport bridges gaps up to the stale threshold', () => {
    const b = new RingBuffer(10);
    b.insert({t: 0});
    const stale = 30 * 60e3;
    assert.equal(currentReport(b, stale, stale).t, 0);
    assert.equal(currentReport(b, stale + 1, stale), null);
});

test('dropSource: reports from a source go; a boat left with none is forgotten', () => {
    const s = new TrackStore();
    s.add(r('503000001', 1000));
    s.add(r('503000001', 2000, {src: 'cyca'}));
    s.add(r('cyca:7', 1500, {src: 'cyca'}));
    s.setName('cyca:7', 'Seven');
    assert.equal(s.dropSource('cyca'), 2);
    assert.deepEqual(
        s.get('503000001').track.items.map((x) => x.t),
        [1000]
    );
    assert.equal(s.get('503000001').lastHeard, 1000);
    assert.equal(s.get('cyca:7'), null);
    const b = new RingBuffer(5);
    [1, 2, 3].forEach((t) => b.insert({t, src: t === 2 ? 'x' : 'y'}));
    assert.equal(
        b.removeWhere((x) => x.src === 'x'),
        1
    );
    assert.deepEqual(
        b.items.map((x) => x.t),
        [1, 3]
    );
});

test('between: both ends included, empty outside, as a filter gives', () => {
    const b = new RingBuffer(50);
    for (let t = 10; t <= 100; t += 10) b.insert({t});
    for (const [from, to] of [
        [-Infinity, Infinity],
        [10, 10],
        [11, 19],
        [20, 45],
        [100, 200],
        [101, 200],
        [0, 9],
        [60, 30]
    ])
        assert.deepEqual(
            b.between(from, to),
            b.items.filter((x) => x.t >= from && x.t <= to),
            `${from} to ${to}`
        );
});

test('rev goes up with every change of the store', () => {
    const s = new TrackStore();
    let rev = s.rev;
    const changed = (what) => {
        assert.ok(s.rev > rev, what);
        rev = s.rev;
    };
    s.add(r('503000001', 1000));
    changed('add');
    s.setName('503000001', 'One');
    changed('name');
    s.setShipType('503000001', 36);
    changed('ship type');
    s.thin(5000, 1000, 1000);
    changed('thin');
    s.dropSource('cyca');
    changed('drop');
    s.clear();
    changed('clear');
});
