'use strict';
/*
 * Satellite end to end through the plugin, against a fake of the Bureau's FTP service
 * (test/sim/ftp-sim.js, bom-sim.js): no tiles until a snapshot poll names a view (sat=...);
 * then that view's tiles of the product it names, by range, listed in the snapshot and
 * served; no product setting on the server; none in an exported review page.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {replayTo} = require('./sim/replay');
const {tmpdir} = require('./sim/tmpdir');
const {ftpSim} = require('./sim/ftp-sim');
const {addSatFrame} = require('./sim/bom-sim');
const {PUT_PATHS} = require('../index');

const API = '/signalk/v1/api/nemesis';
const JPEG_SOI = Buffer.from([0xff, 0xd8]);

async function until(f, what, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
        const v = await f();
        if (v) return v;
        if (Date.now() > end) assert.fail('timed out waiting for ' + what);
        await new Promise((r) => setTimeout(r, 20));
    }
}

test('satellite: tiles only for a view shown, in the snapshot and served, not exported', async (t) => {
    const files = new Map();
    addSatFrame(files, Date.now() - 15 * 60e3);
    const ftp = await ftpSim({files});
    t.after(() => ftp.close());
    const {app, plugin} = await replayTo(1, {dataDir: tmpdir(), bom: {host: '127.0.0.1', port: ftp.port}});
    t.after(() => plugin.stop());

    const plain = (await app.call('GET', API + '/snapshot')).body;
    assert.deepEqual(plain.satellite.frames, {});
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(ftp.log, [], 'nothing fetched with no view shown');

    const sat = 'IDE00431,150.5,-36,152,-33.5,0.002';
    const s = await until(async () => {
        const x = (await app.call('GET', API + '/snapshot', {query: {sat}})).body;
        const f = x.satellite.frames.IDE00431;
        return f && f.tiles.length === 2 && x;
    }, 'the tiles');
    const fr = s.satellite.frames.IDE00431;
    assert.deepEqual(fr.tiles, ['0.14.11', '0.14.12']);
    assert.deepEqual(fr.geo, {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018});

    const f = `IDE00431.${fr.stamp}.0.14.11.jpg`;
    const img = await app.call('GET', API + '/satellite/img', {query: {f}});
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/jpeg');
    assert.ok(Buffer.isBuffer(img.body) && img.body.subarray(0, 2).equals(JPEG_SOI));
    assert.equal((await app.call('GET', API + '/satellite/img', {query: {f: '../x.json'}})).status, 404);
    assert.equal(
        (await app.call('GET', API + '/snapshot', {query: {sat: 'nonsense'}})).status,
        200,
        'a bad view is ignored'
    );

    const page = (await app.call('GET', API + '/export')).body;
    const a = page.indexOf('window.ND_STATIC = ');
    const data = JSON.parse(page.slice(a + 'window.ND_STATIC = '.length, page.indexOf(';\n</script>', a)));
    assert.equal(data.snapshot.satellite, undefined, 'not exported');

    assert.equal(PUT_PATHS.setSatellite, undefined, "the product is each webapp's own");
    const j = (await app.call('GET', API + '/satellite')).body;
    assert.deepEqual(j.wanted, ['IDE00431']);
    assert.ok(j.newest.IDE00431);
    assert.deepEqual(
        j.products.map((p) => p.name),
        ['Infrared', 'Enhanced infrared', 'Visible', 'True colour']
    );
});
