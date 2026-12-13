'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {RingBuffer} = require('../lib/track-store');
const {OwnTrail} = require('../lib/own-trail');
const xs = require('../lib/export-sources');

const track = (items) => {
    const rb = new RingBuffer(items.length || 1);
    rb.items = items;
    return rb;
};
const viewOf = (boats) => ({all: () => boats, get: (id) => boats.find((b) => b.id === id) || null});
const ownOf = (samples) => ({
    at: (t) => samples.find((s) => s.t === t) || null,
    between: (a, b) => samples.filter((s) => s.t >= a && s.t <= b),
    latest: () => samples.at(-1) || null
});

const usCyca = {t: 5, lat: 1, lon: 1, src: 'cyca'};
const usInst = {t: 6, lat: 1, lon: 1};
const boats = [
    {
        id: '503000001',
        name: 'A',
        track: track([
            {t: 1, src: 'ais', us: usInst},
            {t: 2, src: 'ais', us: usCyca}
        ])
    },
    {id: 'cyca:7', name: 'B', track: track([{t: 3, src: 'cyca'}])},
    {
        id: '503000002',
        name: 'C',
        cycaId: 'cyca:8',
        track: track([
            {t: 1, src: 'ais'},
            {t: 4, src: 'cyca'}
        ])
    }
];
const own = ownOf([usCyca, usInst]);

test('parseExclude: known ids only', () => {
    assert.deepEqual([...xs.parseExclude(undefined)], []);
    assert.deepEqual([...xs.parseExclude('')], []);
    assert.deepEqual([...xs.parseExclude('cyca')], ['cyca']);
    assert.deepEqual([...xs.parseExclude('ais,cyca')], ['ais', 'cyca']);
    assert.equal(xs.parseExclude('ais,yb'), null);
    assert.equal(xs.parseExclude('__proto__'), null);
});

test('sourcesOf: boats per source, ours counted once, a picked race listed with none yet', () => {
    assert.deepEqual(xs.sourcesOf({view: viewOf(boats), own}), [
        {id: 'ais', label: 'AIS', boats: 2},
        {id: 'cyca', label: 'CYCA race tracker (YB)', boats: 3}
    ]);
    assert.deepEqual(xs.sourcesOf({view: viewOf([]), own: ownOf([usInst]), also: ['cyca']}), [
        {id: 'cyca', label: 'CYCA race tracker (YB)', boats: 0}
    ]);
});

test('filterView: excluded reports and empty boats gone, shared reports unchanged', () => {
    const v = xs.filterView(viewOf(boats), new Set(['cyca']));
    assert.deepEqual(
        v.all().map((b) => [b.id, b.track.items.map((r) => r.t), b.cycaId]),
        [
            ['503000001', [1, 2], undefined],
            ['503000002', [1], undefined]
        ]
    );
    const a = v.get('503000001');
    assert.equal(a.track.items[0], boats[0].track.items[0], 'kept as is');
    assert.equal(a.track.items[1].us, null, 'our tracker state dropped from the copy');
    assert.equal(boats[0].track.items[1].us, usCyca, 'the live report untouched');
    assert.equal(a.track.latest().t, 2);
    assert.equal(boats[2].cycaId, 'cyca:8', 'the live boat untouched');
    const noAis = xs.filterView(viewOf(boats), new Set(['ais']));
    assert.deepEqual(
        noAis.all().map((b) => [b.id, b.track.items.length, b.cycaId]),
        [
            ['cyca:7', 1, undefined],
            ['503000002', 1, 'cyca:8']
        ]
    );
    assert.equal(xs.filterView(viewOf(boats), new Set()).all(), boats);
});

test('filterOwn and filterTrail: our tracker fixes gone', () => {
    const o = xs.filterOwn(own, new Set(['cyca']));
    assert.deepEqual(o.between(-Infinity, Infinity), [usInst]);
    assert.equal(o.at(5), null);
    assert.equal(o.at(6), usInst);
    assert.equal(o.latest(), usInst);
    const trail = new OwnTrail({intervalMs: 1});
    trail.add({t: 1, lat: 1, lon: 1});
    trail.add({t: 10, lat: 2, lon: 2, src: 'cyca'});
    assert.deepEqual(trail.between(0, 20), [
        {t: 1, lat: 1, lon: 1},
        {t: 10, lat: 2, lon: 2, src: 'cyca'}
    ]);
    assert.deepEqual(xs.filterTrail(trail, new Set(['cyca'])).between(0, 20), [{t: 1, lat: 1, lon: 1}]);
});
