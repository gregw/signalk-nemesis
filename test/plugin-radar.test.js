'use strict';
/*
 * Radar end to end through the plugin, against a fake of the Bureau's FTP service
 * (test/sim/ftp-sim.js, bom-sim.js): GET /radar reads the site list the first time; the
 * setRadar PUT picks radars; their frames are fetched, listed in the snapshot and served by
 * /radar/img; none goes into an exported review page; the picks survive a restart.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {replayTo} = require('./sim/replay');
const {tmpdir} = require('./sim/tmpdir');
const {ftpSim} = require('./sim/ftp-sim');
const {siteFiles, addFrame} = require('./sim/bom-sim');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

async function until(f, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() > end) assert.fail('timed out waiting for ' + what);
        await new Promise((r) => setTimeout(r, 20));
    }
}

test('radar: site list, picks, frames in the snapshot and served, not exported, kept over a restart', async (t) => {
    const files = siteFiles([
        {id: 71, name: 'Sydney', lat: -33.7008, lon: 151.2097},
        {id: 28, name: 'Grafton', lat: -29.622, lon: 152.951}
    ]);
    const now = Date.now();
    const frame = addFrame(files, 28, 256, now - 2 * 60e3, [{x: 200, y: 200, size: 20, rgba: [0, 120, 255, 255]}]);
    addFrame(files, 71, 256, now - 2 * 60e3);
    const ftp = await ftpSim({files});
    t.after(() => ftp.close());
    const dataDir = tmpdir();
    const radar = {host: '127.0.0.1', port: ftp.port};
    const {app, plugin} = await replayTo(1, {dataDir, radar});
    t.after(() => plugin.stop());

    // radar=256: as a webapp showing the radar images at 256 km on its Chart.
    const snap = async () => (await app.call('GET', API + '/snapshot', {query: {radar: '256'}})).body;
    const plain = (await app.call('GET', API + '/snapshot')).body;
    assert.deepEqual(
        plain.radar,
        {v: 1, sites: [], ranges: [64, 128, 256, 512], frames: {}, waiting: {}, error: null},
        'nothing picked'
    );

    const r = (await app.call('GET', API + '/radar', {query: {wait: '1'}})).body;
    assert.deepEqual(
        r.list.map((s) => s.name),
        ['Grafton', 'Sydney']
    );
    assert.equal(r.sitesError, null);
    assert.deepEqual(r.ranges, [64, 128, 256, 512]);

    for (const bad of [{sites: ['28']}, null])
        assert.equal((await app.put(PUT_PATHS.setRadar, bad)).status, 400, JSON.stringify(bad));
    assert.equal((await app.put(PUT_PATHS.setRadar, {sites: [28]})).status, 200);
    // Without a webapp showing them, nothing is fetched.
    await app.call('GET', API + '/snapshot');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!ftp.log.some((l) => l.startsWith('NLST')), 'no frames listed');
    const s = await until(async () => {
        const x = await snap();
        return x.radar.frames[28] && x;
    }, 'a frame');
    assert.deepEqual(s.radar.frames, {28: {256: [{t: Math.floor((now - 2 * 60e3) / 60e3) * 60e3, file: frame}]}});
    assert.deepEqual(s.radar.sites, [28]);
    const r2 = (await app.call('GET', API + '/radar')).body;
    assert.deepEqual(Object.keys(r2.coverage), ['28'], "the pick's coverage only");

    const img = await app.call('GET', API + '/radar/img', {query: {f: frame}});
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    assert.match(img.headers['cache-control'], /immutable/);
    assert.ok(Buffer.isBuffer(img.body) && img.body.subarray(0, 4).equals(PNG_SIG));
    for (const f of ['IDR713.T.202612190921.png', '../radar.json', undefined])
        assert.equal((await app.call('GET', API + '/radar/img', {query: {f}})).status, 404, String(f));

    const page = (await app.call('GET', API + '/export')).body;
    assert.ok(!page.includes(frame), 'no radar frame in an exported review page');
    const a = page.indexOf('window.ND_STATIC = ');
    const data = JSON.parse(page.slice(a + 'window.ND_STATIC = '.length, page.indexOf(';\n</script>', a)));
    assert.ok(data.snapshot.boats.length, 'the data read');
    assert.equal(data.snapshot.radar, undefined, 'nor the picks');

    // Restart: picks and frames from disk, before any fetch.
    plugin.stop();
    await ftp.close();
    const again = await replayTo(1, {dataDir, radar});
    t.after(() => again.plugin.stop());
    const s2 = (await again.app.call('GET', API + '/snapshot')).body;
    assert.deepEqual(s2.radar.sites, [28]);
    assert.equal(s2.radar.frames[28][256][0].file, frame);
    assert.equal((await again.app.call('GET', API + '/radar')).body.list.length, 2, 'site list kept');
});
