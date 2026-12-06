'use strict';
/*
 * IRC TCFs from CYCA, end to end on the Tollgate 2026 replay: the recorded race names
 * its feed race (198), whose IRC results come from the fixture. Each TCF lands on the
 * boats it applies to here: ours on us, a linked entry on its AIS boat, others on their
 * CYCA boat and an AIS boat of the same name.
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

test('IRC TCFs from CYCA: previewed on the right boats, then set in one go', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        // tcfsDone: set by hand here, not automatically on picking the race (next test).
        JSON.stringify({
            version: 1,
            raceId: recordedId('tollgate'),
            links: {ragtime: '503098600'},
            tcfsDone: [recordedId('tollgate')]
        })
    );
    const fetch = handicapFeed();
    const {app, plugin} = await replayTo(1, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch
    });
    t.after(() => plugin.stop());
    await plugin.ready;

    const r = await app.call('GET', API + '/cyca/tcfs');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.category, {id: 1148, name: 'IRC'});
    assert.equal(r.body.rows.length, 23);
    const by = (name) => r.body.rows.find((x) => x.name === name);
    assert.deepEqual(by('Kanreki'), {entryId: 19073, name: 'Kanreki', ids: ['self'], tcf: 1.107, current: 1});
    assert.deepEqual(by('Ragtime').ids, ['503098600'], 'linked: on its AIS boat only');
    // Not linked: on its CYCA boat, and on the AIS boat of the same name (the replay's
    // made up MMSI for an entry with no real one).
    assert.deepEqual(by('Smuggler').ids, ['cyca:19079', '500019079']);
    assert.equal(by('Smuggler').tcf, 1.369);

    // Set: all of them, then the snapshot shows them.
    const tcfs = Object.fromEntries(r.body.rows.flatMap((x) => x.ids.map((id) => [id, x.tcf])));
    assert.equal((await app.put(PUT_PATHS.setTcfs, {tcfs})).status, 200);
    const snap = (await app.call('GET', API + '/snapshot')).body;
    assert.equal(snap.tcfUs, 1.107);
    assert.equal(snap.boats.find((b) => b.id === '500019079').tcf, 1.369);
    const after = (await app.call('GET', API + '/cyca/tcfs')).body;
    assert.ok(
        after.rows.every((x) => x.current === x.tcf),
        'nothing left to change'
    );
    // A bad value: nothing set.
    assert.equal((await app.put(PUT_PATHS.setTcfs, {tcfs: {self: 1.2, x: 0}})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setTcfs, {tcfs: [1]})).status, 400);
    assert.equal((await app.call('GET', API + '/snapshot')).body.tcfUs, 1.107);

    // The feed down: an error, not a throw.
    fetch.down = true;
    const down = await app.call('GET', API + '/cyca/tcfs');
    assert.deepEqual([down.status, down.body], [502, {error: 'race detail: fetch failed'}]);
    // No race picked.
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    assert.equal((await app.call('GET', API + '/cyca/tcfs')).status, 409);
});

async function until(f, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() > end) assert.fail('timed out waiting for ' + what);
        await new Promise((r) => setTimeout(r, 20));
    }
}

test('IRC TCFs from CYCA set automatically on picking the race: only boats at 1.000, once per race', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: null, links: {ragtime: '503098600'}})
    );
    fs.writeFileSync(path.join(dataDir, 'nemesis-state.json'), JSON.stringify({version: 1, tcf: {500019079: 1.5}}));
    const fetch = handicapFeed();
    const {app, plugin} = await replayTo(1, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch
    });
    t.after(() => plugin.stop());
    await plugin.ready;
    const snap = async () => (await app.call('GET', API + '/snapshot')).body;
    assert.equal((await snap()).tcfUs, 1);
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: recordedId('tollgate')})).status, 200);
    const s = await until(async () => {
        const x = await snap();
        return x.cyca.tcfs && x.cyca.tcfs.state === 'done' && x;
    }, 'automatic TCFs');
    assert.equal(s.tcfUs, 1.107, 'ours');
    assert.notEqual(s.boats.find((b) => b.id === '503098600').tcf, 1, 'a linked AIS boat');
    assert.equal(s.boats.find((b) => b.id === '500019079').tcf, 1.5, 'set by hand: kept');
    assert.ok(s.cyca.tcfs.set > 10, `set ${s.cyca.tcfs.set}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'cyca-state.json'), 'utf8')).tcfsDone, [
        recordedId('tollgate')
    ]);

    // Done for this race: a TCF put back to 1.000 by hand stays, after picking it again too.
    assert.equal((await app.put(PUT_PATHS.setTcf, {id: 'self', tcf: 1})).status, 200);
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: recordedId('tollgate')})).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await snap()).tcfUs, 1);
    assert.equal((await snap()).cyca.tcfs.state, 'done');
});

test('no results yet: waiting, retried later; the feed down never throws', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate')})
    );
    const fetch = handicapFeed();
    fetch.down = true;
    const {app, plugin} = await replayTo(1, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch
    });
    t.after(() => plugin.stop());
    await plugin.ready;
    const st = await until(async () => (await app.call('GET', API + '/snapshot')).body.cyca.tcfs, 'a status');
    assert.equal(st.state, 'waiting');
    assert.match(st.error, /fetch failed/);
    assert.ok(st.nextT > Date.now() + 9 * 60e3, 'next try in 10 min');
    assert.equal((await app.call('GET', API + '/snapshot')).body.tcfUs, 1);
});

test("start time: the selected CYCA race's, after a manual one and signalk-racer's", async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate')})
    );
    const {app, plugin, now} = await replayTo(1, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch: handicapFeed(),
        racerStart: false
    });
    t.after(() => plugin.stop());
    await plugin.ready;
    const start = await until(async () => (await app.call('GET', API + '/snapshot')).body.start, 'a start');
    assert.equal(start.src, 'cyca');
    assert.ok(Math.abs(start.t - (now - 3600e3)) < 15 * 60e3, `about 1 h ago: ${(now - start.t) / 60e3} min`);
    const iso = new Date(now - 1800e3).toISOString();
    assert.equal((await app.put(PUT_PATHS.setStartTime, {startTime: iso})).status, 200);
    assert.equal((await app.call('GET', API + '/snapshot')).body.start.src, 'override');
});
