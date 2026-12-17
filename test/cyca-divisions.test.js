'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {fetchDivisions, pickCategory, parseDivisions, CycaDivisions} = require('../lib/cyca-divisions');
const {handicapRoute} = require('./sim/cyca-sim');
const {tmpdir} = require('./sim/tmpdir');

const BASE = 'https://feeds.cycaracing.com/v2';

/** The fixture as a feed, with overrides by path; `down` paths answer 503. */
function fake({down = [], routes = {}} = {}) {
    const f = async (url) => {
        f.calls.push(url);
        const p = url.replace(BASE, '');
        if (down.some((d) => p.endsWith(d))) return {ok: false, status: 503};
        const json = p in routes ? routes[p] : handicapRoute(p);
        return json ? {ok: true, json: async () => json} : {ok: false, status: 404};
    };
    f.calls = [];
    return f;
}

test('category: the one deciding the winner, else IRC, else a handicap one; never one without divisions', () => {
    const cat = (id, name, divisions, extra = {}) => ({id, name, type: 'Handicap', divisions, ...extra});
    // Sydney Hobart 2026 (race 199, checked 2026-12-17): IRC decides, PHS also has divisions.
    const hobart = {
        categories: [
            {id: 1154, name: 'Line Honours', type: 'Line Honours', divisions: ['']},
            cat(1156, 'PHS', ['1', '2']),
            cat(1155, 'IRC', ['0', '1', '2', '3', '4', '5', '6', 'Cr. Racer'], {decidesWinner: true}),
            cat(1158, 'IRC Corinthian', [''])
        ]
    };
    assert.equal(pickCategory(hobart).id, 1155);
    // The fixture has no decidesWinner: IRC by name.
    assert.equal(pickCategory(handicapRoute('/races/194')).id, 1120);
    assert.equal(pickCategory({categories: [cat(1, 'PHS', ['1', '2'])]}).id, 1);
    assert.equal(pickCategory({categories: [cat(1, 'IRC', ['']), cat(2, 'PHS', [])]}), null);
    assert.equal(pickCategory(null), null);
});

test('results rows: division by entry, rows without one dropped', () => {
    assert.deepEqual(
        parseDivisions([
            {raceEntryId: 1, nameRace: ' Love & War ', divisionName: '2'},
            {raceEntryId: 2, nameRace: 'none', divisionName: ''},
            {raceEntryId: 3, nameRace: 'null', divisionName: null},
            {raceEntryId: 'x', divisionName: '1'},
            null
        ]),
        [{entryId: 1, name: 'Love & War', division: '2'}]
    );
    assert.deepEqual(parseDivisions({}), []);
});

test('fetchDivisions: GC2026 IRC divisions 0 to 3 from the real results, in the category order', async () => {
    const r = await fetchDivisions({fetch: fake(), raceId: 194});
    assert.equal(r.ok, true);
    assert.deepEqual(r.category, {id: 1120, name: 'IRC'});
    assert.deepEqual(r.list, ['0', '1', '2', '3']);
    assert.equal(r.entries.length, 39);
    assert.deepEqual(
        r.entries.find((e) => e.entryId === 18871),
        {entryId: 18871, name: 'BACK 2 BLACK', division: '1'}
    );
    const t = await fetchDivisions({fetch: fake(), raceId: 198});
    assert.deepEqual(t.list, ['1', '2']);
    assert.equal(t.entries.find((e) => e.name === 'Kanreki').division, '2');
});

test('fetchDivisions: no rows yet, a feed error or no divisions at all', async () => {
    const pre = await fetchDivisions({
        fetch: fake({routes: {'/races/198/categories/1148/results/at/live': []}}),
        raceId: 198
    });
    assert.deepEqual(pre, {ok: false, error: 'no divisions in the IRC results yet'});
    // live missing: final is read.
    const fin = await fetchDivisions({fetch: fake({down: ['/1148/results/at/live']}), raceId: 198});
    assert.equal(fin.ok, true);
    const down = await fetchDivisions({fetch: fake({down: ['/races/198']}), raceId: 198});
    assert.equal(down.ok, false);
    assert.match(down.error, /^race detail: /);
    const none = await fetchDivisions({
        fetch: fake({routes: {'/races/5': {categories: [{id: 9, name: 'IRC', type: 'Handicap', divisions: ['']}]}}}),
        raceId: 5
    });
    assert.deepEqual(none, {ok: true, category: null, list: [], entries: []});
    // A division a row names but the category does not list goes last.
    const extra = await fetchDivisions({
        fetch: fake({
            routes: {
                '/races/6': {categories: [{id: 9, name: 'IRC', type: 'Handicap', divisions: ['1']}]},
                '/races/6/categories/9/results/at/live': [
                    {raceEntryId: 1, nameRace: 'A', divisionName: '2'},
                    {raceEntryId: 2, nameRace: 'B', divisionName: '1'}
                ]
            }
        }),
        raceId: 6
    });
    assert.deepEqual(extra.list, ['1', '2']);
});

test('CycaDivisions: read once, kept on disk, used after a restart without the feed', async () => {
    const dataDir = tmpdir();
    let calls = 0;
    const getDivisions = (raceId) => {
        calls++;
        return fetchDivisions({fetch: fake(), raceId});
    };
    const a = new CycaDivisions({dataDir, getDivisions});
    assert.equal(a.get(), null);
    a.setRace(198);
    await a.running;
    const d = a.get();
    assert.equal(d.raceId, 198);
    assert.deepEqual(d.list, ['1', '2']);
    assert.equal(d.byEntry.get(19073), '2');
    assert.equal(d.byName.get('kanreki'), '2');
    assert.equal(a.toJSON().state, 'done');
    a.stop();
    const file = JSON.parse(fs.readFileSync(path.join(dataDir, 'cyca-divisions.json'), 'utf8'));
    assert.equal(file.raceId, 198);

    // Restarted: the same race is not read again.
    const b = new CycaDivisions({dataDir, getDivisions: () => assert.fail('read again')});
    b.setRace(198);
    assert.equal(b.get().byEntry.get(19073), '2');
    // Another race: none until read; no race: none.
    b.getDivisions = getDivisions;
    b.setRace(194);
    assert.equal(b.get(), null);
    await b.running;
    assert.equal(b.get().raceId, 194);
    b.setRace(null);
    assert.equal(b.get(), null);
    b.stop();
    assert.equal(calls, 2);
});

test('CycaDivisions: tried again until the results list them; a throw or a stale answer does no harm', async () => {
    const answers = [Promise.reject(new Error('offline')), Promise.resolve({ok: false, error: 'no divisions yet'})];
    const now = 1000;
    const c = new CycaDivisions({
        dataDir: tmpdir(),
        retryMs: 5,
        clock: () => now,
        getDivisions: (raceId) => answers.shift() || fetchDivisions({fetch: fake(), raceId})
    });
    c.setRace(198);
    await c.running;
    assert.deepEqual(c.toJSON(), {state: 'waiting', error: 'offline', nextT: 1005, t: 1000});
    while (!c.get()) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(c.get().list, ['1', '2']);
    c.stop();

    // A race changed while a read is in flight: its answer is dropped.
    let release;
    const slow = new CycaDivisions({
        dataDir: tmpdir(),
        getDivisions: (raceId) =>
            raceId === 198 ? new Promise((r) => (release = r)) : fetchDivisions({fetch: fake(), raceId})
    });
    slow.setRace(198);
    const first = slow.running;
    slow.setRace(194);
    await slow.running;
    release(await fetchDivisions({fetch: fake(), raceId: 198}));
    await first;
    assert.equal(slow.get().raceId, 194);
    slow.stop();
});

test('CycaDivisions: an unusable file is ignored', () => {
    const dataDir = tmpdir();
    fs.writeFileSync(path.join(dataDir, 'cyca-divisions.json'), JSON.stringify({version: 9, raceId: 198}));
    const c = new CycaDivisions({dataDir, getDivisions: () => new Promise(() => {})});
    c.setRace(198);
    assert.equal(c.get(), null);
    c.stop();
});
