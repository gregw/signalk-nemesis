'use strict';
/*
 * GET /export, end to end on the recorded races: one HTML file with the webapp inlined and
 * the data from the race start baked in, answering as the plugin does (static-source.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {replayTo} = require('./sim/replay');
const {tmpdir} = require('./sim/tmpdir');
const {handicapFeed} = require('./sim/cyca-sim');
const {recordedId} = require('../lib/recorded-race');
const {create} = require('../public/static-source');
const {oceanSim} = require('./sim/ocean-sim');

const API = '/signalk/v1/api/nemesis';

/** The data baked into an exported page. */
function dataOf(html) {
    const a = html.indexOf('window.ND_STATIC = ');
    assert.ok(a > 0, 'data in the page');
    const b = html.indexOf(';\n</script>', a);
    return JSON.parse(html.slice(a + 'window.ND_STATIC = '.length, b));
}

test('export: one self-contained page, data from the start, answering /tracks as the plugin', async (t) => {
    const {app, plugin, now} = await replayTo(6);
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const prefs = {up: 'course', mode: 'abs', show: 'all', periodMin: 60};
    const r = await app.call('GET', API + '/export', {query: {prefs: JSON.stringify(prefs)}});
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(r.headers['content-disposition'], /^attachment; filename="nemesis-[a-z0-9-]+-\d{8}-\d{4}Z\.html"$/);
    const html = r.body;
    assert.ok(html.startsWith('<!DOCTYPE html>') || html.startsWith('<!doctype html>'));
    assert.doesNotMatch(html, /<script src=|<link rel="stylesheet"/, 'everything inlined');
    assert.match(html, /<style>/);
    for (const f of ['app.js', 'tab-geo.js', 'static-source.js'])
        assert.ok(html.includes(fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8').slice(0, 200)), f);
    // The data comes before static-source.js, which reads it.
    assert.ok(html.indexOf('window.ND_STATIC = ') < html.indexOf('ND_STATIC_SOURCE = create'));

    const d = dataOf(html);
    assert.equal(d.version, 1);
    assert.deepEqual(d.prefs, prefs);
    assert.ok(Math.abs(d.toT - now) < 5000);
    const snap = (await app.call('GET', API + '/snapshot')).body;
    assert.equal(d.fromT, Math.max(snap.start.t - 3600e3, snap.oldestT), 'an hour before the start');
    assert.equal(d.snapshot.oldestT, d.fromT);
    assert.equal(d.snapshot.boats.length, snap.boats.length);
    const ids = Object.keys(d.boats);
    assert.ok(ids.length > 20, `boats ${ids.length}`);
    for (const id of ids) {
        const rows = d.boats[id];
        for (let i = 1; i < rows.length - 1; i++) assert.ok(rows[i][0] - rows[i - 1][0] >= 30e3, `${id} thinned`);
        assert.equal(rows[0].length, 6);
    }
    assert.ok(d.own.length > 300, `own ${d.own.length} (the simulator: one a minute for 6 h)`);
    assert.ok(d.own[0][0] <= snap.start.t + 600e3, 'our track from the start');

    // The static source answers like the plugin, at the thinning step.
    const src = create(d);
    for (const q of ['periodS=3600', `periodS=1800&toT=${now - 3 * 3600e3}`]) {
        const live = (await app.call('GET', API + '/tracks', {query: Object.fromEntries(new URLSearchParams(q))})).body;
        const st = await src.get('/tracks?' + q);
        assert.ok(Math.abs(st.toT - live.toT) < 5000, q);
        assert.deepEqual(Object.keys(st.boats).sort(), Object.keys(live.boats).sort(), `same boats ${q}`);
        for (const [id, rs] of Object.entries(st.boats)) {
            const lv = live.boats[id];
            assert.ok(rs.length <= lv.length && rs.length >= Math.min(lv.length, 2), `${id} ${q}`);
            assert.ok(Math.abs(rs.at(-1).t - lv.at(-1).t) <= 30e3, `${id} latest ${q}`);
        }
    }
    assert.ok((await src.get('/trails')).own.length > 100);
});

test('export at a past time: nothing after it; bad input refused', async (t) => {
    const {app, plugin, now} = await replayTo(6);
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const toT = now - 2 * 3600e3;
    const d = dataOf((await app.call('GET', API + '/export', {query: {toT: String(toT)}})).body);
    assert.equal(d.toT, toT);
    for (const rows of Object.values(d.boats)) assert.ok(rows.at(-1)[0] <= toT);
    assert.ok(d.own.at(-1)[0] <= toT);
    for (const b of d.snapshot.boats) assert.ok(b.latest.t <= toT, `${b.name} latest`);
    assert.equal(d.snapshot.now, toT);
    assert.equal((await app.call('GET', API + '/export', {query: {toT: 'x'}})).status, 400);
    assert.equal((await app.call('GET', API + '/export', {query: {prefs: '[1]'}})).status, 400);
    assert.equal((await app.call('GET', API + '/export', {query: {prefs: '{'}})).status, 400);
});

test('export reads the whole race from CYCA first, beside what the plugin has', async (t) => {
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
    const cycaRows = (d) =>
        Object.values(d.boats)
            .flat()
            .filter((r) => r[5] === 'cyca');
    const without = dataOf((await app.call('GET', API + '/export', {query: {cyca: '0'}})).body);
    const withCyca = dataOf((await app.call('GET', API + '/export')).body);
    const a = cycaRows(without);
    const b = cycaRows(withCyca);
    assert.ok(b.length > a.length * 2, `tracker fixes ${a.length} -> ${b.length}`);
    const start = withCyca.snapshot.start.t;
    assert.ok(Math.min(...b.map((r) => r[0])) - start < 20 * 60e3, 'from the start');
    // Kept by the plugin too: the next export has them without reading CYCA.
    const again = dataOf((await app.call('GET', API + '/export', {query: {cyca: '0'}})).body);
    assert.equal(cycaRows(again).length, b.length);
});

test('export leaves out the sources asked (exclude), listed by /export/sources; live finishes untouched', async (t) => {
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
    const srcs = (await app.call('GET', API + '/export/sources')).body.sources;
    assert.deepEqual(
        srcs.map((x) => x.id),
        ['ais', 'cyca']
    );
    assert.deepEqual(
        srcs.map((x) => x.label),
        ['AIS', 'CYCA race tracker (YB)']
    );
    for (const x of srcs) assert.ok(x.boats > 5, `${x.id} ${x.boats} boats`);

    const all = dataOf((await app.call('GET', API + '/export')).body);
    const liveBefore = (await app.call('GET', API + '/snapshot')).body;
    const finishesFile = path.join(dataDir, 'finishes.json');
    await new Promise((r) => setTimeout(r, 50)); // the live snapshot's own save, written in the background
    const fileBefore = fs.existsSync(finishesFile) ? fs.readFileSync(finishesFile, 'utf8') : null;
    const rowsOf = (d) => Object.values(d.boats).flat();

    // No CYCA: no tracker fix anywhere, ours included; no CYCA boat, entry or race summary.
    const noCyca = dataOf((await app.call('GET', API + '/export', {query: {exclude: 'cyca'}})).body);
    assert.ok(
        rowsOf(all).some((r) => r[5] === 'cyca'),
        'the full export has tracker fixes'
    );
    assert.equal(rowsOf(noCyca).filter((r) => r[5] === 'cyca').length, 0);
    assert.ok(rowsOf(noCyca).length > 100);
    assert.equal(noCyca.own.filter((r) => r[6] === 'cyca').length, 0, 'none of our tracker fixes');
    assert.ok(noCyca.own.length > 100, 'our instruments kept');
    assert.equal(Object.keys(noCyca.boats).filter((id) => id.startsWith('cyca:')).length, 0);
    assert.equal(noCyca.snapshot.cyca, null);
    for (const b of noCyca.snapshot.boats) {
        assert.ok(!b.id.startsWith('cyca:') && !b.cycaId, b.id);
        assert.ok(b.latest.src !== 'cyca', `${b.id} latest from AIS`);
    }
    assert.deepEqual(noCyca.snapshot.excludedSources, ['cyca']);
    assert.deepEqual(all.snapshot.excludedSources, []);

    // No AIS: tracker fixes only.
    const noAis = dataOf((await app.call('GET', API + '/export', {query: {exclude: 'ais'}})).body);
    assert.ok(rowsOf(noAis).length > 100);
    assert.equal(rowsOf(noAis).filter((r) => r[5] === 'ais').length, 0);
    assert.ok(noAis.snapshot.cyca, 'the CYCA race kept');

    // Neither: only us.
    const none = dataOf((await app.call('GET', API + '/export', {query: {exclude: 'ais,cyca'}})).body);
    assert.deepEqual(none.boats, {});
    assert.equal(none.snapshot.boats.length, 0);
    assert.ok(none.own.length > 100);

    assert.equal((await app.call('GET', API + '/export', {query: {exclude: 'yb'}})).status, 400);

    // The live snapshot's finishes and the finishes file are as before.
    const liveAfter = (await app.call('GET', API + '/snapshot')).body;
    const fins = (s) => s.boats.map((b) => [b.id, b.finishT ?? null]);
    assert.deepEqual(fins(liveAfter), fins(liveBefore));
    assert.equal(liveAfter.ownFinishT ?? null, liveBefore.ownFinishT ?? null);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fs.existsSync(finishesFile) ? fs.readFileSync(finishesFile, 'utf8') : null, fileBefore);
});

test('export with the ocean current of its days when asked (current=1), fetched first; none otherwise', async (t) => {
    const stampOf = (x) => new Date(x).toISOString().replace(/[-:]/g, '').slice(0, 15);
    const DAY = 86400e3;
    const today = Math.floor(Date.now() / DAY) * DAY;
    // The replay is 24 h into the race: maps from 5 days ago to today.
    const days = [5, 4, 3, 2, 1, 0].map((d) => stampOf(today - d * DAY));
    const sim = oceanSim({days, field: () => [0.5, -0.25]});
    const {app, plugin} = await replayTo(24, {fetch: sim.fetch});
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const plain = dataOf((await app.call('GET', API + '/export')).body);
    assert.equal(plain.current, undefined);
    assert.equal(plain.snapshot.current, undefined);
    assert.ok(!sim.log.some((u) => /thredds/.test(u)), 'nothing asked of IMOS');

    const r = await app.call('GET', API + '/export', {query: {current: '1'}});
    const d = dataOf(r.body);
    const held = d.current.maps.map((m) => m.f);
    assert.equal(r.headers['x-current-maps'], String(held.length));
    assert.ok(held.length >= 1 && held.length <= 3, `only its own days: ${held}`);
    assert.ok(held.includes(stampOf(today)) || held.includes(stampOf(today - DAY)), held.join());
    assert.deepEqual(d.snapshot.current, {maps: d.current.maps, state: 'ok', error: null});
    const m = await create(d).get('/current/map?f=' + held[0]);
    assert.equal(m.u.length, m.w * m.h);
    assert.equal(m.u[0], 0.5);
    assert.equal(m.v[0], -0.25);

    // Offline later: those held.
    sim.fail = 503;
    const again = dataOf((await app.call('GET', API + '/export', {query: {current: '1'}})).body);
    assert.deepEqual(again.current.maps, d.current.maps);
});

test('export with ocean current asked and none to be had: still exported, saying none', async (t) => {
    const {app, plugin} = await replayTo(2);
    t.after(() => plugin.stop());
    await plugin.whenReady();
    const r = await app.call('GET', API + '/export', {query: {current: '1'}});
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-current-maps'], '0');
    assert.deepEqual(dataOf(r.body).current, {maps: [], data: {}});
});
