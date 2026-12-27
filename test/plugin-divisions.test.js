'use strict';
/*
 * Divisions from the CYCA results, end to end on the Tollgate 2026 replay: the recorded race
 * names its feed race (198), whose IRC results (fixture) give each entry's division. The
 * snapshot lists them and marks each boat: a CYCA boat by its entry, a linked AIS boat by
 * its link, an unlinked AIS boat by its name; ours as ownDivision. Kept over a restart.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {toDelta} = require('./sim/ais-sim');
const {replayTo} = require('./sim/replay');
const {tmpdir} = require('./sim/tmpdir');
const {handicapFeed, handicapRoute} = require('./sim/cyca-sim');
const {recordedId} = require('../lib/recorded-race');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';

async function until(f, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() > end) assert.fail('timed out waiting for ' + what);
        await new Promise((r) => setTimeout(r, 20));
    }
}

function dataOf(html) {
    const a = html.indexOf('window.ND_STATIC = ');
    assert.ok(a > 0, 'data in the page');
    const b = html.indexOf(';\n</script>', a);
    return JSON.parse(html.slice(a + 'window.ND_STATIC = '.length, b));
}

test('divisions: listed in the snapshot and on each boat, kept over a restart', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: null, links: {ragtime: '503098600'}})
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
    const snap = async () => (await app.call('GET', API + '/snapshot')).body;
    const none = await snap();
    assert.equal(none.divisions, undefined, 'no race picked');
    assert.ok(none.raceBoats === undefined && none.boats.every((b) => !b.inRace));
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: recordedId('tollgate')})).status, 200);
    const s = await until(async () => {
        const x = await snap();
        // And the race's first poll, a separate fetch: the linked boat's CYCA name comes with it.
        const linked = x.boats.find((b) => b.id === '503098600');
        return x.divisions && linked && linked.cycaId && x.boats.some((b) => b.id === 'cyca:19079') && x;
    }, 'divisions and the fleet');
    assert.deepEqual(s.divisions, {category: 'IRC', list: ['1', '2']});
    const results = handicapRoute('/races/198/categories/1148/results/at/live');
    const divOf = (name) => results.find((r) => r.nameRace === name).divisionName;
    assert.equal(s.ownDivision, divOf('Kanreki'));
    const by = (id) => s.boats.find((b) => b.id === id);
    assert.equal(by('503098600').division, divOf('Ragtime'), 'linked AIS boat');
    assert.equal(by('cyca:19079').division, divOf('Smuggler'), 'CYCA boat');
    assert.equal(by('500019079').division, divOf('Smuggler'), 'AIS boat of the same name');
    const marked = s.boats.filter((b) => b.division !== undefined);
    assert.ok(marked.length >= 20, `marked ${marked.length}`);
    assert.ok(marked.every((b) => s.divisions.list.includes(b.division)));

    // In the race: every boat with a division and every entry, linked, by name or CYCA's own.
    assert.ok(s.raceBoats >= 20, `entries ${s.raceBoats}`);
    assert.ok(marked.every((b) => b.inRace));
    assert.ok(s.boats.filter((b) => b.cycaId).every((b) => b.inRace));
    // A passing ship is not.
    app.deliver(
        toDelta('vessels.urn:mrn:imo:mmsi:538000001', {t: Date.now(), lat: -34, lon: 151.3, cogRad: 3, sogMs: 7})
    );
    const ship = await until(async () => (await snap()).boats.find((b) => b.id === '538000001'), 'the ship heard');
    assert.equal(ship.inRace, undefined);

    // Left out with the CYCA source in an export.
    const without = dataOf((await app.call('GET', API + '/export', {query: {exclude: 'cyca'}})).body);
    assert.equal(without.snapshot.divisions, undefined);
    assert.ok(without.snapshot.boats.every((b) => b.division === undefined && !b.inRace));
    const withCyca = dataOf((await app.call('GET', API + '/export')).body);
    assert.deepEqual(withCyca.snapshot.divisions, s.divisions);

    // No race: none.
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    assert.equal((await snap()).divisions, undefined);
    assert.equal((await app.put(PUT_PATHS.setCycaRace, {raceId: recordedId('tollgate')})).status, 200);
    await until(async () => (await snap()).divisions, 'divisions again');
    plugin.stop();

    // Restarted offshore, the feed down: still there.
    fetch.down = true;
    const again = await replayTo(1, {race: 'tollgate2026', recorded: 'tollgate', dataDir, selfName: 'Kanreki', fetch});
    t.after(() => again.plugin.stop());
    await again.plugin.ready;
    const s2 = await until(async () => {
        const x = (await again.app.call('GET', API + '/snapshot')).body;
        return x.divisions && x;
    }, 'divisions after a restart');
    assert.deepEqual(s2.divisions, s.divisions);
    assert.equal(s2.boats.find((b) => b.id === '500019079').division, divOf('Smuggler'));
    assert.equal(s2.boats.find((b) => b.id === '500019079').inRace, true, 'known offline too');
});
