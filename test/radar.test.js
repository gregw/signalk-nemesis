'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Radar, productOf, parseFrame, parseRange, validSettings} = require('../lib/radar');
const {ftpSim} = require('./sim/ftp-sim');
const {siteFiles, addFrame, RADAR} = require('./sim/bom-sim');
const {tmpdir} = require('./sim/tmpdir');

const T0 = Date.UTC(2026, 11, 19, 9, 21);
const MIN = 60e3;
const SITES = [
    {id: 71, name: 'Sydney', lat: -33.7008, lon: 151.2097},
    {id: 3, name: 'Wollongong', lat: -34.2625, lon: 150.8752}
];

async function setup(t, opts = {}) {
    const keepMs = opts.keepMs;
    const files = siteFiles(SITES);
    const srv = await ftpSim({files});
    const dataDir = opts.dataDir || tmpdir();
    let now = opts.now || T0 + 3 * MIN;
    const errors = [];
    const mk = () =>
        new Radar({
            dataDir,
            host: '127.0.0.1',
            port: srv.port,
            clock: () => now,
            keepMs,
            onError: (e) => errors.push(e)
        });
    const radar = mk();
    t.after(async () => {
        radar.stop();
        await srv.close();
    });
    return {srv, files, dataDir, radar, mk, errors, setNow: (v) => (now = v)};
}

test('product codes and frame names', () => {
    assert.equal(productOf(71, 128), 'IDR713');
    assert.equal(productOf(2, 512), 'IDR021');
    assert.equal(productOf(106, 64), 'IDR1064');
    assert.deepEqual(parseFrame('IDR713.T.202612190921.png'), {product: 'IDR713', t: T0});
    assert.deepEqual(parseFrame('IDR1063.T.202612190921.png'), {product: 'IDR1063', t: T0});
    for (const bad of ['IDR713.gif', 'IDR713.T.2026121909.png', '../IDR713.T.202612190921.png', 'x'])
        assert.equal(parseFrame(bad), null, bad);
});

test('settings: up to 8 radar ids; a range saved before ranges moved to the Chart is ignored', () => {
    assert.deepEqual(validSettings({sites: [71, 3, 71]}), {sites: [71, 3]});
    assert.deepEqual(validSettings({sites: [], rangeKm: 256}), {sites: []});
    assert.equal(parseRange('256'), 256);
    for (const bad of ['100', '', 'x', null]) assert.equal(parseRange(bad), null, String(bad));
    for (const bad of [null, {}, {sites: [1.5]}, {sites: ['71']}, {sites: [0]}])
        assert.equal(validSettings(bad), null, JSON.stringify(bad));
    assert.equal(validSettings({sites: [1, 2, 3, 4, 5, 6, 7, 8, 9]}), null, 'nine');
});

test('nothing is fetched until a radar is picked', async (t) => {
    const {radar, srv} = await setup(t);
    radar.start();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(srv.log, []);
    assert.equal(radar.status.state, 'idle');
    assert.equal(radar.timer, null);
});

test('a picked radar: its newest frame is fetched once, kept on disk, and summarised', async (t) => {
    const {radar, files, dataDir, setNow} = await setup(t);
    addFrame(files, 71, 128, T0 - 5 * MIN);
    const newest = addFrame(files, 71, 128, T0);
    addFrame(files, 71, 256, T0 + MIN); // another range: not wanted
    radar.start();
    assert.deepEqual(await radar.set({sites: [71]}), {ok: true});
    radar.want();
    await radar.poll();
    assert.equal(radar.status.state, 'ok');
    assert.ok(fs.existsSync(path.join(dataDir, 'radar', newest)));
    assert.deepEqual(radar.summary().frames, {71: {128: [{t: T0, file: newest}]}}, 'only the range shown');
    assert.equal(radar.framePath(newest), path.join(dataDir, 'radar', newest));
    assert.equal(radar.framePath('IDR713.T.202001010000.png'), null, 'not held');
    assert.equal(radar.framePath('../radar.json'), null);
    // Next frame due about 5 minutes after the newest, plus a minute's slack.
    assert.equal(radar.nextDelay(), T0 + 6 * MIN - (T0 + 3 * MIN));
    // Polled again with nothing new: listed, not fetched again.
    const before = radar.summary().frames[71][128].length;
    radar.want();
    await radar.poll();
    assert.equal(radar.summary().frames[71][128].length, before);
    // A new frame arrives.
    setNow(T0 + 8 * MIN);
    const next = addFrame(files, 71, 128, T0 + 5 * MIN);
    radar.want();
    await radar.poll();
    assert.deepEqual(
        radar.summary().frames[71][128].map((f) => f.file),
        [newest, next]
    );
});

test('a frame older than the history kept (an hour by default) is dropped, from disk too', async (t) => {
    const {radar, files, dataDir, setNow} = await setup(t);
    radar.start();
    await radar.set({sites: [71]});
    const old = addFrame(files, 71, 128, T0);
    radar.want();
    await radar.poll();
    setNow(T0 + 66 * MIN);
    files.delete(`${RADAR}/${old}`);
    const fresh = addFrame(files, 71, 128, T0 + 65 * MIN);
    radar.want();
    await radar.poll();
    assert.deepEqual(
        radar.summary().frames[71][128].map((f) => f.file),
        [fresh]
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!fs.existsSync(path.join(dataDir, 'radar', old)));
});

test('frames are kept for the history; the snapshot lists those near the time shown', async (t) => {
    const {radar, files, dataDir, setNow, mk} = await setup(t, {keepMs: 120 * 3600e3});
    radar.start();
    await radar.set({sites: [71]});
    const held = [];
    for (let k = 0; k < 4; k++) {
        setNow(T0 + k * 30 * MIN + 2 * MIN);
        held.push(addFrame(files, 71, 128, T0 + k * 30 * MIN));
        radar.want();
        await radar.poll();
    }
    // Now T0 + 92 min: the live list has only the newest; an hour back, the one from then.
    assert.deepEqual(
        radar.summary().frames[71][128].map((f) => f.file),
        [held[3]]
    );
    assert.deepEqual(
        radar.summary(T0 + 32 * MIN).frames[71][128].map((f) => f.file),
        [held[1]]
    );
    assert.deepEqual(radar.summary(T0 - 60 * MIN).frames, {}, 'before any: none');
    // Never fetched for a past time: only the newest was ever got.
    assert.equal(held.filter((f) => fs.existsSync(path.join(dataDir, 'radar', f))).length, 4);
    // And kept over a restart.
    radar.stop();
    const again = mk();
    t.after(() => again.stop());
    again.start();
    await again.set({sites: [71]});
    assert.deepEqual(
        again.summary(T0 + 2 * MIN).frames[71][128].map((f) => f.file),
        [held[0]]
    );
});

test('a radar whose newest frame is over an hour old is not fetched, and is reported missing when it has none', async (t) => {
    const {radar, files, setNow} = await setup(t);
    radar.start();
    addFrame(files, 71, 128, T0);
    setNow(T0 + 2 * 3600e3);
    await radar.set({sites: [71, 3]});
    radar.want();
    await radar.poll();
    assert.deepEqual(radar.summary().frames, {});
    assert.deepEqual(radar.toJSON().missing, {3: [128]});
});

test('unpicking a radar hides its frames, kept for the history; picks and frames survive a restart', async (t) => {
    const {radar, files, dataDir, mk} = await setup(t);
    radar.start();
    await radar.set({sites: [71, 3]});
    const a = addFrame(files, 71, 128, T0);
    const b = addFrame(files, 3, 128, T0);
    radar.want();
    await radar.poll();
    assert.deepEqual(Object.keys(radar.summary().frames).sort(), ['3', '71']);
    radar.stop();
    // Restart: the picks from radar.json, the frames from the radar folder.
    const again = mk();
    t.after(() => again.stop());
    again.start();
    assert.deepEqual(again.settings, {sites: [71, 3]});
    assert.deepEqual(again.summary().frames, {71: {128: [{t: T0, file: a}]}, 3: {128: [{t: T0, file: b}]}});
    await again.set({sites: [3]});
    assert.deepEqual(Object.keys(again.summary().frames), ['3']);
    await again.set({sites: []});
    assert.deepEqual(again.summary().frames, {});
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'radar')).sort(), [b, a].sort(), 'kept');
    await again.set({sites: [71, 3]});
    assert.deepEqual(Object.keys(again.summary().frames).sort(), ['3', '71'], 'picked again: shown again');
});

test('the site list is read from the service, kept, and listed without coverage but for the picks', async (t) => {
    const {radar, mk} = await setup(t);
    radar.start();
    assert.equal(radar.toJSON().list.length, 0);
    assert.deepEqual(await radar.refreshSites(), {ok: true});
    await radar.set({sites: [71]});
    const j = radar.toJSON();
    assert.deepEqual(
        j.list.map((s) => [s.id, s.name]),
        [
            [3, 'Wollongong'],
            [71, 'Sydney']
        ]
    );
    assert.equal(j.list[0].coverage, undefined);
    assert.deepEqual(Object.keys(j.coverage), ['71']);
    assert.ok(j.coverage[71][0].length > 100);
    const again = mk();
    t.after(() => again.stop());
    assert.equal(again.toJSON().list.length, 2, 'kept on disk');
});

test('the service down: an error, retried later and later; the site list error is kept', async (t) => {
    const {radar, srv} = await setup(t);
    await srv.close();
    radar.start();
    await radar.set({sites: [71]});
    radar.want();
    await radar.poll();
    assert.equal(radar.status.state, 'error');
    assert.ok(radar.status.error);
    assert.equal(radar.nextDelay(), 60e3);
    radar.want();
    await radar.poll();
    assert.equal(radar.nextDelay(), 120e3, 'backs off');
    const r = await radar.refreshSites();
    assert.equal(r.ok, false);
    assert.equal(radar.toJSON().sitesError, r.error);
});

test('no webapp showing the images: nothing fetched; fetching stops when they stop asking, and resumes', async (t) => {
    const {radar, files, srv, setNow} = await setup(t);
    addFrame(files, 71, 128, T0);
    radar.start();
    await radar.set({sites: [71]});
    assert.equal(radar.timer, null, 'picked, but nobody looking');
    assert.equal(radar.status.state, 'idle');
    await radar.poll();
    assert.deepEqual(srv.log, [], 'a poll with nobody looking does nothing');
    assert.deepEqual(radar.toJSON().wanted, []);

    radar.want();
    assert.ok(radar.timer, 'asked: a fetch is due at once');
    assert.equal(radar.status.nextT, T0 + 3 * MIN, 'no frame held: now');
    await radar.poll();
    assert.deepEqual(Object.keys(radar.summary().frames), ['71']);
    assert.ok(radar.timer, 'next one scheduled while asked');

    // Nobody asks for over 2 minutes: the next poll finds nobody looking and stops.
    setNow(T0 + 6 * MIN);
    const n = srv.log.length;
    await radar.poll();
    assert.equal(srv.log.length, n, 'no visit');
    assert.equal(radar.timer, null);
    assert.equal(radar.status.state, 'idle');

    // Asked again 20 minutes later: the frame due long ago is fetched at once.
    setNow(T0 + 26 * MIN);
    radar.want();
    assert.equal(radar.status.nextT, T0 + 26 * MIN);
    // Asked again while fetching is under way: no second timer, no reschedule.
    const timer = radar.timer;
    radar.want();
    assert.equal(radar.timer, timer);
    assert.deepEqual(radar.toJSON().wanted, [128]);
});

test('two webapps showing two ranges: each range fetched for each radar; one stops, its range stops', async (t) => {
    const {radar, files, setNow, srv} = await setup(t);
    const a = addFrame(files, 71, 128, T0);
    const b = addFrame(files, 71, 512, T0);
    radar.start();
    await radar.set({sites: [71]});
    radar.want(128);
    radar.want(512);
    assert.deepEqual(radar.wantedRanges(), [128, 512]);
    await radar.poll();
    assert.deepEqual(radar.summary().frames, {71: {128: [{t: T0, file: a}], 512: [{t: T0, file: b}]}});
    // Only 128 asked for since: 512 is no longer listed.
    setNow(T0 + 4 * MIN);
    radar.want(128);
    setNow(T0 + 6 * MIN);
    radar.want(128);
    assert.deepEqual(radar.wantedRanges(), [128]);
    const n = srv.log.length;
    await radar.poll();
    assert.ok(!srv.log.slice(n).some((l) => l.includes('IDR711')), 'not the 512 km product');
    radar.want(100);
    assert.deepEqual(radar.wantedRanges(), [128], 'not a range');
});

test('waiting: a range shown with no current frame until it was looked for; the error while failing', async (t) => {
    const {radar, files, srv, setNow} = await setup(t);
    addFrame(files, 71, 128, T0);
    radar.start();
    await radar.set({sites: [71, 3]});
    assert.deepEqual(radar.summary().waiting, {}, 'nobody looking');
    radar.want(128);
    assert.deepEqual(radar.summary().waiting, {128: [71, 3]});
    await radar.poll();
    // The service has none for 3: not waited for.
    assert.deepEqual(radar.summary().waiting, {});
    assert.equal(radar.summary().error, null);
    // Looked for again after its next frame is due: still shown, so nothing said.
    for (const m of [4, 5, 6, 7]) {
        setNow(T0 + m * MIN);
        radar.want(128);
    }
    assert.deepEqual(radar.summary().waiting, {});
    // Another range, picked while a visit is under way: waited for, and visited next, at once.
    addFrame(files, 71, 256, T0 + 5 * MIN);
    const p = radar.poll();
    radar.want(256);
    assert.deepEqual(radar.summary().waiting, {256: [71, 3]});
    await p;
    assert.equal(radar.status.nextT, T0 + 7 * MIN, 'now');
    await radar.poll();
    assert.deepEqual(radar.summary().waiting, {});
    // Back after an hour, the service down: waiting, with why.
    await srv.close();
    setNow(T0 + 70 * MIN);
    radar.wantT.clear();
    radar.want(128);
    assert.deepEqual(radar.summary().waiting, {128: [71, 3]});
    await radar.poll();
    assert.deepEqual(radar.summary().waiting, {128: [71, 3]});
    assert.ok(radar.summary().error);
});
