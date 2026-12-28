'use strict';
/*
 * Work the snapshot and tracks requests share, on the GC2026 replay: the CYCA to AIS matching
 * (held up to a minute, until a link or mark changes) and the merged view of the tracks
 * (until a report, name or link changes).
 */
const calls = {mapping: 0, view: 0};
const mapping = require('../lib/cyca-mapping');
const merge = require('../lib/cyca-merge');
const {mappingRows} = mapping;
const {mergedView} = merge;
mapping.mappingRows = (...a) => (calls.mapping++, mappingRows(...a));
merge.mergedView = (...a) => (calls.view++, mergedView(...a));

const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const {replayTo} = require('./sim/replay');
const {toDelta} = require('./sim/ais-sim');
const {PUT_PATHS} = require('../index');
const {recordedId} = require('../lib/recorded-race');

const API = '/signalk/v1/api/nemesis';

test('matching and the merged view are shared between requests, and never out of date', async (t) => {
    const {app, plugin} = await replayTo(2, {race: 'tollgate2026', recorded: 'tollgate', selfName: 'Kanreki'});
    t.after(() => plugin.stop());
    const get = async (p, query = {}) => (await app.call('GET', API + p, {query})).body;
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: recordedId('tollgate')})).status, 200);
    for (let i = 0; i < 150 && !(await get('/snapshot')).boats.some((b) => b.cycaId); i++) await sleep(20);
    await sleep(300); // the poll's reports are all in

    await get('/snapshot');
    const c = {...calls};
    for (let i = 0; i < 3; i++) {
        await get('/snapshot');
        await get('/tracks', {periodS: '3600'});
    }
    assert.deepEqual(calls, c, 'nothing changed: nothing worked out again');

    // The CYCA tab's own request is always fresh.
    const rows = (await get('/cyca/mapping')).rows;
    assert.equal(calls.mapping, c.mapping + 1);

    // A new report: a new view, with it, but not a new matching.
    const now = Date.now();
    app.deliver(toDelta('vessels.urn:mrn:imo:mmsi:503000999', {t: now, lat: -34, lon: 151.3, cogRad: 3, sogMs: 4}));
    await sleep(300);
    assert.ok((await get('/snapshot')).boats.some((b) => b.id === '503000999'));
    assert.equal(calls.view, c.view + 1);
    assert.equal(calls.mapping, c.mapping + 1);

    // A link: both at once.
    const row = rows.find((r) => !r.link);
    assert.equal((await app.put(PUT_PATHS.setCycaLink, {name: row.name, mmsi: '503000999'})).status, 200);
    const snap = await get('/snapshot');
    assert.equal(snap.boats.find((b) => b.id === '503000999').cycaId, row.id);
    assert.equal(calls.mapping, c.mapping + 2);
});
