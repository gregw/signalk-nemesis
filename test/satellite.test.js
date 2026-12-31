'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {Satellite, parseWant, tilesFor} = require('../lib/satellite');
const {ftpSim} = require('./sim/ftp-sim');
const {addSatFrame, GMS} = require('./sim/bom-sim');
const {tmpdir} = require('./sim/tmpdir');
const SAT = require('../public/satellite');

const T0 = Date.UTC(2026, 11, 19, 10, 0);
const MIN = 60e3;
// Off Sydney, 1.5 by 2.5 degrees at 0.002 degrees a screen pixel.
const VIEW = {product: 'IDE00431', west: 150.5, south: -36, east: 152, north: -33.5, degPerPx: 0.002};

async function setup(t, {keepMs} = {}) {
    const files = new Map();
    const retrs = [];
    const srv = await ftpSim({files, onRetr: (name, from) => retrs.push([name, from])});
    const dataDir = tmpdir();
    let now = T0 + 14 * MIN;
    const mk = () =>
        new Satellite({
            dataDir,
            host: '127.0.0.1',
            port: srv.port,
            clock: () => now,
            keepMs,
            onError: (e) => assert.fail(e)
        });
    const sat = mk();
    t.after(async () => {
        sat.stop();
        await srv.close();
    });
    return {files, srv, retrs, dataDir, sat, mk, setNow: (v) => (now = v)};
}

test('parseWant: product, west, south, east, north, degrees a pixel', () => {
    assert.deepEqual(parseWant('IDE00431,150.5,-36,152,-33.5,0.002'), VIEW);
    assert.equal(parseWant('IDE00999,150.5,-36,152,-33.5,0.002'), null, 'not a product');
    assert.equal(parseWant('150.5,-36,152,-33.5,0.002'), null, 'no product');
    for (const bad of [
        '',
        'IDE00431,1,2,3,4',
        'IDE00431,152,-35,150.5,-33.5,0.002',
        'IDE00431,150.5,-33,152,-35,0.002',
        'IDE00431,150.5,-35,152,-33.5,0',
        'IDE00431,a,b,c,d,e'
    ])
        assert.equal(parseWant(bad), null, bad);
});

test('tilesFor: the finest page no finer than the screen, at most 12 tiles, none off the grid', () => {
    const meta = {
        geo: {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018},
        pages: [
            {w: 6111, h: 4167, tw: 256, th: 256},
            {w: 3056, h: 2084, tw: 128, th: 128},
            {w: 1528, h: 1042, tw: 128, th: 128}
        ]
    };
    // Off Sydney at 0.002 degrees a screen pixel: page 0 (0.018), column 14 (150.5 E and
    // 152 E: (150.5 - 85) / 0.018 / 256 = 14.2, 14.5), rows 11 and 12 (33.5 S and 36 S:
    // 53.5 / 0.018 / 256 = 11.6, 56 / 4.608 = 12.2).
    assert.deepEqual(tilesFor(meta, VIEW), ['0.14.11', '0.14.12']);
    // Zoomed out to 0.05 degrees a pixel: page 2 (0.072); 20 degrees across.
    const wide = tilesFor(meta, {west: 140, south: -45, east: 160, north: -25, degPerPx: 0.05});
    assert.ok(
        wide.every((id) => id.startsWith('2.')),
        wide.join(' ')
    );
    assert.ok(wide.length <= 12);
    assert.deepEqual(tilesFor(meta, {west: -10, south: 50, east: 0, north: 60, degPerPx: 0.002}), [], 'off the grid');
});

test('nothing fetched until a webapp shows a view; then its tiles alone, by range', async (t) => {
    const {files, srv, retrs, sat, dataDir} = await setup(t);
    const name = addSatFrame(files, T0);
    sat.start();
    await sat.poll();
    assert.deepEqual(srv.log, [], 'nobody looking');
    assert.equal(sat.timer, null);
    sat.want(VIEW);
    assert.ok(sat.timer);
    await sat.poll();
    const s = sat.summary();
    assert.deepEqual(
        s.products.map((p) => [p.id, p.style]),
        [
            ['IDE00431', 'cloud'],
            ['IDE00433', 'cloud'],
            ['IDE00432', 'cloud'],
            ['IDE00436', 'photo']
        ]
    );
    assert.deepEqual(Object.keys(s.frames), ['IDE00431'], 'only the product shown');
    assert.equal(s.frames.IDE00431.t, T0);
    assert.deepEqual(s.frames.IDE00431.tiles, ['0.14.11', '0.14.12']);
    assert.deepEqual(s.frames.IDE00431.geo, {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018});
    // The header, then just the two tiles: never the whole file.
    assert.deepEqual(
        retrs.map(([n]) => n),
        [name, name, name]
    );
    assert.equal(retrs[0][1], 0);
    const total = files.get(`${GMS}/${name}`).length;
    assert.ok(retrs.every(([, from]) => from < total));
    const tile = path.join(dataDir, 'satellite', 'IDE00431.202612191000.0.14.11.jpg');
    assert.ok(fs.readFileSync(tile).equals(fs.readFileSync(path.join(__dirname, 'data', 'sat-tile-256.jpg'))));
    assert.equal(sat.tilePath('IDE00431.202612191000.0.14.11.jpg'), tile);
    assert.equal(sat.tilePath('IDE00431.202612191000.0.1.1.jpg'), null, 'not held');
    assert.equal(sat.tilePath('../satellite.json'), null);
});

test('a newer frame is looked for every 3 minutes, its tiles fetched; frames kept for the history', async (t) => {
    const {files, sat, setNow, dataDir, mk} = await setup(t, {keepMs: 25 * MIN});
    addSatFrame(files, T0);
    sat.start();
    sat.want(VIEW);
    await sat.poll();
    addSatFrame(files, T0 + 10 * MIN);
    setNow(T0 + 16 * MIN);
    sat.want(VIEW);
    await sat.poll();
    assert.equal(sat.summary().frames.IDE00431.t, T0, 'not looked again yet');
    setNow(T0 + 24 * MIN);
    sat.want(VIEW);
    await sat.poll();
    assert.equal(sat.summary().frames.IDE00431.t, T0 + 10 * MIN);
    addSatFrame(files, T0 + 20 * MIN);
    setNow(T0 + 34 * MIN);
    sat.want(VIEW);
    await sat.poll();
    assert.equal(sat.summary().frames.IDE00431.t, T0 + 20 * MIN);
    // The time shown moved back: the frame held from then; never fetched for it.
    assert.equal(sat.summary(T0 + 12 * MIN).frames.IDE00431.t, T0 + 10 * MIN);
    assert.deepEqual(sat.summary(T0 - 60 * MIN).frames, {}, 'before any');
    // Kept 25 minutes here: the one from T0 has gone (now T0 + 34 min).
    await new Promise((r) => setTimeout(r, 50));
    const left = fs.readdirSync(path.join(dataDir, 'satellite')).filter((f) => f.endsWith('.json'));
    assert.deepEqual(left.sort(), ['IDE00431.202612191010.json', 'IDE00431.202612191020.json']);
    assert.deepEqual(sat.summary(T0 + 2 * MIN).frames, {}, 'dropped');
    // Kept over a restart.
    sat.stop();
    const again = mk();
    t.after(() => again.stop());
    again.start();
    assert.equal(again.summary(T0 + 12 * MIN).frames.IDE00431.t, T0 + 10 * MIN);
});

test('the view moves: only the new tiles are fetched; frames and tiles survive a restart', async (t) => {
    const {files, sat, retrs, mk} = await setup(t);
    addSatFrame(files, T0);
    sat.start();
    sat.want(VIEW);
    await sat.poll();
    const n = retrs.length;
    sat.want({...VIEW, west: 152, east: 155}); // columns 14 and 15 (70 / 4.608 = 15.2)
    await sat.poll();
    assert.deepEqual(sat.summary().frames.IDE00431.tiles, ['0.14.11', '0.14.12', '0.15.11', '0.15.12']);
    assert.equal(retrs.length - n, 2, 'two more tiles, no header again');
    sat.stop();
    const again = mk();
    t.after(() => again.stop());
    again.start();
    assert.deepEqual(again.summary().frames.IDE00431.tiles, ['0.14.11', '0.14.12', '0.15.11', '0.15.12']);
});

test('nobody asking for 2 minutes: stops; asked again: resumes', async (t) => {
    const {files, sat, setNow, srv} = await setup(t);
    addSatFrame(files, T0);
    sat.start();
    sat.want(VIEW);
    await sat.poll();
    setNow(T0 + 17 * MIN);
    const n = srv.log.length;
    await sat.poll();
    assert.equal(srv.log.length, n, 'no visit');
    assert.equal(sat.timer, null);
    assert.deepEqual(sat.toJSON().wanted, []);
    sat.want(VIEW);
    assert.ok(sat.timer);
});

test('two webapps showing two products: each fetched, for its own view; a projected one refused', async (t) => {
    const {files, sat} = await setup(t);
    addSatFrame(files, T0);
    addSatFrame(files, T0, {product: 'IDE00436'});
    sat.start();
    sat.want(VIEW);
    sat.want({...VIEW, product: 'IDE00436', west: 152, east: 155});
    assert.deepEqual(sat.wantedProducts(), ['IDE00431', 'IDE00436']);
    await sat.poll();
    const f = sat.summary().frames;
    assert.deepEqual(f.IDE00431.tiles, ['0.14.11', '0.14.12']);
    assert.deepEqual(f.IDE00436.tiles, ['0.14.11', '0.14.12', '0.15.11', '0.15.12']);
    assert.deepEqual(sat.toJSON().wanted, ['IDE00431', 'IDE00436']);
    // A product on a projected grid (as the full-disc ones): refused, the others kept.
    addSatFrame(files, T0, {product: 'IDE00433', projected: true});
    sat.want({...VIEW, product: 'IDE00433'});
    await sat.poll();
    assert.equal(sat.status.state, 'error');
    assert.match(sat.status.error, /not on a latitude\/longitude grid/);
    assert.deepEqual(Object.keys(sat.summary().frames).sort(), ['IDE00431', 'IDE00436']);
});

test("waiting: for the asking webapp's view, until its tiles are held or none are to be had", async (t) => {
    const {files, sat, srv, setNow} = await setup(t);
    sat.start();
    const waiting = (v = VIEW) => sat.summary(undefined, v).waiting;
    assert.equal(sat.summary().waiting, false, 'no view');
    sat.want(VIEW);
    assert.equal(waiting(), true);
    // The service has no frame of it: looked for, nothing on its way until the next look.
    addSatFrame(files, T0, {product: 'IDE00436'});
    await sat.poll();
    assert.equal(waiting(), false);
    addSatFrame(files, T0);
    setNow(T0 + 18 * MIN);
    sat.want(VIEW);
    assert.equal(waiting(), true, 'a look is due');
    await sat.poll();
    assert.equal(waiting(), false);
    // Moved: its tiles are not held yet; off the grid there are none.
    const moved = {...VIEW, west: 155, east: 156.5};
    assert.equal(waiting(moved), true);
    assert.equal(waiting({...VIEW, south: 50, north: 60, west: 1, east: 2}), false);
    sat.want(moved);
    await sat.poll();
    assert.equal(waiting(moved), false);
    // A tile the file does not have: skipped, not waited for, nor asked for every second.
    const f = sat.newest('IDE00431');
    const head = sat.heads.get(`IDE00431.${f.stamp}`);
    const gone = {...VIEW, west: 145, east: 146};
    const [id] = tilesFor(f, gone);
    const [k, c, r] = id.split('.').map(Number);
    head.pages[k].counts[r * Math.ceil(head.pages[k].w / head.pages[k].tw) + c] = 0;
    sat.want(gone);
    await sat.poll();
    assert.equal(waiting(gone), false);
    assert.equal(sat.missing(), false);
    // The service down: waiting, with why.
    await srv.close();
    const next = {...VIEW, west: 160, east: 161.5};
    sat.want(next);
    await sat.poll();
    assert.equal(waiting(next), true);
    assert.ok(sat.summary().error);
});

test('webapp: the same view asked for, or another', () => {
    const w = (p, ...x) => SAT.wantOf(p, ...x, 0.002);
    const a = w('IDE00431', 150, -36, 152, -33);
    assert.ok(SAT.sameWant(a, w('IDE00431', 150.05, -36.05, 152.05, -33.05)), 'following our boat');
    assert.ok(!SAT.sameWant(a, w('IDE00431', 151, -36, 153, -33)), 'moved');
    assert.ok(!SAT.sameWant(a, w('IDE00431', 149, -37, 153, -32)), 'zoomed out');
    assert.ok(!SAT.sameWant(a, w('IDE00436', 150, -36, 152, -33)), 'another product');
});
