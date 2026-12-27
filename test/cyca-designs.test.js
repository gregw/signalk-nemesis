'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseCmsUrl, pagesOf, parseYachts, fetchDesigns, CycaDesigns} = require('../lib/cyca-designs');
const {yachtsPage, cycaFeed, designOf} = require('./sim/cyca-sim');
const {tmpdir} = require('./sim/tmpdir');

const HOBART = 'https://rolexsydneyhobart.com/race/2026/yachts/';
const GOLD_COAST = 'https://goldcoast.cycaracing.com/race/2026/yachts/';

/** Entries of race 199 served with pages by url. */
function site(entries, pages) {
    const f = async (url) => {
        f.calls.push(url);
        if (url.endsWith('/races/199/entries')) return {ok: true, json: async () => entries};
        return url in pages ? {ok: true, text: async () => pages[url]} : {ok: false, status: 404};
    };
    f.calls = [];
    return f;
}
const entry = (raceEntryId, name, cmsUrl) => ({raceEntryId, name, cmsUrl});

test('cmsUrl and the page it means', () => {
    assert.deepEqual(parseCmsUrl('/the-yachts/2026/ambition/'), {race: null, year: '2026', boat: 'ambition'});
    assert.deepEqual(parseCmsUrl('/the-yachts/cabbage-tree-island-race/2026/akonga/'), {
        race: 'cabbage-tree-island-race',
        year: '2026',
        boat: 'akonga'
    });
    for (const bad of [null, '', '/the-yachts/2026/', '//evil.example/2026/x/', '/the-yachts/a.b/2026/x/'])
        assert.equal(parseCmsUrl(bad), null, String(bad));
    // The commonest: race 199 has an entry with a 2017 url.
    const main = [entry(1, 'A', '/the-yachts/2017/a/'), entry(2, 'B', '/the-yachts/2026/b/')];
    assert.deepEqual(pagesOf(main.concat(entry(3, 'C', '/the-yachts/2026/c/'))), [HOBART, GOLD_COAST]);
    assert.deepEqual(pagesOf([entry(1, 'A', '/the-yachts/tollgate-islands-race/2026/a/')]), [
        'https://bwps.cycaracing.com/race/2026/yachts/tollgate-islands-race'
    ]);
    assert.deepEqual(pagesOf([entry(1, 'A', null)]), []);
});

test('the Yachts table: design by the Type heading, entities decoded, anything else gives none', () => {
    const page = yachtsPage([
        {name: 'Love & War', owner: 'x', design: 'S&S 47'},
        {name: 'No Type', design: ''},
        {name: 'Long', design: 'x'.repeat(500)}
    ]);
    const rows = parseYachts(page);
    assert.deepEqual(rows[0], {boat: 'love-war', name: 'Love & War', design: 'S&S 47'});
    assert.equal(rows.length, 2);
    assert.equal(rows[1].design.length, 40);
    assert.equal(parseYachts(page.replace('S&amp;S 47', 'Mc&#39;A &#x26; B'))[0].design, "Mc'A & B");
    assert.deepEqual(parseYachts(page.replace('>Type<', '>Rig<')), [], 'no Type column');
    for (const bad of [null, '', '<html>Not found</html>', '<table><tr><th>Type'])
        assert.deepEqual(parseYachts(bad), []);
});

test('fetchDesigns: entries by link, else by name; the page with the race on it', async () => {
    const entries = [
        entry(1, 'Kanreki', '/the-yachts/2026/kanreki/'),
        entry(2, 'Min River (DH)', '/the-yachts/2026/renamed/'),
        entry(3, 'LDV Comanche (2017)', '/the-yachts/2017/ldv-comanche/')
    ];
    const page = yachtsPage([
        {name: 'KANREKI 2', design: 'other'},
        {name: 'Kanreki', design: 'Cookson 12'},
        {name: 'MIN RIVER (DH)', design: 'Jpk 10.50'}
    ]);
    const want = [
        {entryId: 1, name: 'Kanreki', design: 'Cookson 12'},
        {entryId: 2, name: 'Min River (DH)', design: 'Jpk 10.50'}
    ];
    const f = site(entries, {[HOBART]: page});
    assert.deepEqual(await fetchDesigns({fetch: f, raceId: 199}), {ok: true, entries: want});
    assert.equal(f.calls.length, 2, 'the other site is not asked');
    const g = site(entries, {[HOBART]: yachtsPage([{name: 'Elsewhere', design: 'z'}]), [GOLD_COAST]: page});
    assert.deepEqual((await fetchDesigns({fetch: g, raceId: 199})).entries, want);

    assert.deepEqual(await fetchDesigns({fetch: site(entries, {}), raceId: 199}), {
        ok: false,
        error: 'yachts page: HTTP 404'
    });
    assert.deepEqual(await fetchDesigns({fetch: site(entries, {[HOBART]: 'changed', [GOLD_COAST]: ''}), raceId: 199}), {
        ok: false,
        error: 'no designs on the yachts page'
    });
    assert.deepEqual(await fetchDesigns({fetch: site([], {}), raceId: 199}), {
        ok: false,
        error: 'the entries name no yachts page'
    });
    const off = async () => {
        throw new TypeError('fetch failed');
    };
    assert.deepEqual(await fetchDesigns({fetch: off, raceId: 199}), {ok: false, error: 'entries: fetch failed'});
});

test('CycaDesigns: kept on disk; read again when a day old, the old ones used until then', async () => {
    const dataDir = tmpdir();
    let now = 1e12;
    const clock = () => now;
    let design = 'First 40';
    const getDesigns = async () => ({ok: true, entries: [{entryId: 7, name: 'Navy One', design}]});
    const a = new CycaDesigns({dataDir, getDesigns, clock});
    a.setRace(199);
    await a.running;
    assert.equal(a.get().byEntry.get(7), 'First 40');
    assert.equal(a.get().byName.get('navy one'), 'First 40');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'cyca-designs.json'), 'utf8')).raceId, 199);

    now += 3600e3;
    const b = new CycaDesigns({dataDir, getDesigns: () => assert.fail('read again'), clock});
    b.setRace(199);
    assert.equal(b.running, null);
    assert.equal(b.get().byEntry.get(7), 'First 40');

    now += 24 * 3600e3;
    const off = new CycaDesigns({dataDir, getDesigns: async () => ({ok: false, error: 'offline'}), clock});
    off.setRace(199);
    await off.running;
    assert.equal(off.get().byEntry.get(7), 'First 40', 'offshore');
    assert.equal(off.toJSON().state, 'waiting');
    off.stop();
    design = 'First 40.7';
    const c = new CycaDesigns({dataDir, getDesigns, clock});
    c.setRace(199);
    assert.equal(c.get().byEntry.get(7), 'First 40');
    await c.running;
    assert.equal(c.get().byEntry.get(7), 'First 40.7');
    c.setRace(200);
    assert.equal(c.get(), null, 'another race');
    c.stop();
});

test('against the simulated feed: every boat of the race', async () => {
    const feed = cycaFeed({shiftMs: 0, clock: Date.now});
    const r = await fetchDesigns({fetch: feed, raceId: 194});
    assert.equal(r.ok, true);
    assert.ok(r.entries.length > 30);
    for (const e of r.entries) assert.equal(e.design, designOf({id: e.entryId, name: e.name}));
});
