'use strict';
/*
 * Setup, CYCA, Load the whole race (PUT loadCycaRace): every CYCA boat's track from the
 * start, on request only. The live poll reports only boats still racing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {replayTo} = require('./sim/replay');
const {tmpdir} = require('./sim/tmpdir');
const {handicapFeed} = require('./sim/cyca-sim');
const {recordedId} = require('../lib/recorded-race');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';

async function until(cond, what, ms = 20000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await cond();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out: ' + what);
}

const trackerFixes = async (app) => {
    const t = (await app.call('GET', API + '/tracks', {query: {periodS: String(24 * 3600)}})).body;
    return Object.values(t.boats)
        .flat()
        .filter((r) => r.src === 'cyca').length;
};

test('Load the whole race: only on request, every boat from the start, progress in the summary', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate'), tcfsDone: [recordedId('tollgate')]})
    );
    const {app, plugin} = await replayTo(4, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch: handicapFeed()
    });
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const summary = async () => (await app.call('GET', API + '/cyca')).body;
    await until(async () => (await summary()).lastOkT, 'first poll');
    assert.equal((await summary()).tracks, null, 'nothing loaded without the button');
    const before = await trackerFixes(app);

    assert.equal((await app.put(PUT_PATHS.loadCycaRace, false)).status, 400);
    assert.equal((await app.put(PUT_PATHS.loadCycaRace, true)).status, 200);
    assert.equal((await summary()).tracks.state, 'reading');
    assert.equal((await app.put(PUT_PATHS.loadCycaRace, true)).status, 409, 'one load at a time');
    const done = await until(async () => {
        const s = (await summary()).tracks;
        return s.state !== 'reading' && s;
    }, 'load done');
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.ok(done.added > 0);
    const after = await trackerFixes(app);
    assert.ok(after >= before + done.added * 0.9 && after > before * 2, `tracker fixes ${before} -> ${after}`);

    // Again: nothing new.
    assert.equal((await app.put(PUT_PATHS.loadCycaRace, true)).status, 200);
    const again = await until(async () => {
        const s = (await summary()).tracks;
        return s.state !== 'reading' && s;
    }, 'second load');
    assert.deepEqual([again.state, again.added], ['done', 0]);

    // No race picked: refused, and no status.
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    assert.equal((await app.put(PUT_PATHS.loadCycaRace, true)).status, 409);
    assert.equal((await summary()).tracks, null);
});

test('our own CYCA fixes fill gaps in our track, never beside instrument samples', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate'), tcfsDone: [recordedId('tollgate')]})
    );
    const {app, plugin} = await replayTo(4, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch: handicapFeed()
    });
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const summary = async () => (await app.call('GET', API + '/cyca')).body;
    await until(async () => (await summary()).lastOkT, 'first poll');
    const own = async () => (await app.call('GET', API + '/tracks', {query: {periodS: String(24 * 3600)}})).body.own;
    const load = async () => {
        assert.equal((await app.put(PUT_PATHS.loadCycaRace, true)).status, 200);
        return until(async () => {
            const s = (await summary()).tracks;
            return s.state !== 'reading' && s;
        }, 'load done');
    };
    // With our instrument track: none of our fixes are used.
    const before = await own();
    assert.ok(before.length > 100);
    await load();
    const withInstruments = await own();
    assert.equal(withInstruments.filter((o) => o.src === 'cyca').length, 0, 'instruments win');
    // Without it (history cleared): our track is our tracker fixes, 10 minutes apart.
    assert.equal((await app.put(PUT_PATHS.clearHistory, true)).status, 200);
    await load();
    const filled = (await own()).filter((o) => o.src === 'cyca');
    assert.ok(filled.length > 15, `our fixes ${filled.length}`);
    for (let i = 1; i < filled.length; i++) assert.ok(filled[i].t - filled[i - 1].t >= 9 * 60e3);
    assert.ok(filled.every((o) => Number.isFinite(o.sogMs) && Number.isFinite(o.cogRad)));
    // Our entry is still not a competitor.
    const snap = (await app.call('GET', API + '/snapshot')).body;
    assert.equal(snap.boats.filter((b) => /kanreki/i.test(b.name || '')).length, 0);
});
