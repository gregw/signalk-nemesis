'use strict';
/*
 * Designs from the race site's Yachts page, end to end on the GC2026 replay: on a CYCA boat, an
 * AIS boat of the same name, a linked one, and ours; kept over a restart with the feed down;
 * left out of an export without the CYCA source.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {replayTo} = require('./sim/replay');
const {cycaFeed, designOf} = require('./sim/cyca-sim');
const {tmpdir} = require('./sim/tmpdir');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';

test('designs: on every boat of the race, kept over a restart', async (t) => {
    const dataDir = tmpdir();
    let feed;
    const opts = {
        dataDir,
        selfName: 'Kanreki',
        fetchFor: (shiftMs) => (feed = cycaFeed({shiftMs, clock: Date.now}))
    };
    const {app, plugin} = await replayTo(6, opts);
    t.after(() => plugin.stop());
    await plugin.ready;
    const snapOf = async (a) => (await a.call('GET', API + '/snapshot')).body;
    const until = async (a, ok) => {
        for (let i = 0; i < 250; i++) {
            const s = await snapOf(a);
            if (ok(s)) return s;
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.fail('timed out');
    };
    assert.ok(
        (await snapOf(app)).boats.every((b) => b.design === undefined),
        'no race picked'
    );
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: 194})).status, 200);
    const s = await until(app, (x) => x.ownDesign && x.boats.some((b) => b.id === 'cyca:18921'));
    assert.equal(s.ownDesign, 'Cookson 12');
    const want = designOf({id: 18921, name: 'Ambition'});
    const by = (x, id) => x.boats.find((b) => b.id === id);
    assert.equal(by(s, 'cyca:18921').design, want, 'CYCA boat');
    assert.equal(by(s, '500018921').design, want, 'AIS boat of the same name');
    assert.equal((await app.put(PUT_PATHS.setCycaLink, {name: 'Ambition', mmsi: '503999001'})).status, 200);
    assert.equal(by(await snapOf(app), '503999001').design, want, 'linked');
    const out = (await app.call('GET', API + '/export', {query: {exclude: 'cyca'}})).body;
    assert.ok(!out.includes('"design":') && !out.includes('"ownDesign"'), 'not in an export without CYCA');
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    assert.equal((await snapOf(app)).ownDesign, undefined);
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: 194})).status, 200);
    plugin.stop();

    const again = await replayTo(6, {
        ...opts,
        fetchFor: () => async () => {
            throw new TypeError('fetch failed');
        }
    });
    t.after(() => again.plugin.stop());
    await again.plugin.ready;
    const s2 = await until(again.app, (x) => x.ownDesign);
    assert.ok(
        s2.boats.some((b) => b.design === want),
        'known offline too'
    );
});
