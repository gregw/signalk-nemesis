'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../public/satellite');

const F = {
    geo: {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018},
    pages: [
        {w: 6111, h: 4167, tw: 256, th: 256},
        {w: 3056, h: 2084, tw: 128, th: 128}
    ]
};
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('tileBounds: a tile spans 256 pixels of 0.018 degrees from the corner of the grid', () => {
    const b = S.tileBounds(F, '0.14.11');
    near(b.west, 85 + 14 * 4.608, 1e-9, 'west');
    near(b.east, 85 + 15 * 4.608, 1e-9, 'east');
    near(b.north, 20 - 11 * 4.608, 1e-9, 'north');
    near(b.south, 20 - 12 * 4.608, 1e-9, 'south');
    assert.equal(b.sw, 256);
    // The last column is part filled: 6111 - 23 * 256 = 223 pixels.
    const e = S.tileBounds(F, '0.23.0');
    assert.equal(e.sw, 223);
    near(e.east, 85 + 6111 * 0.018, 1e-9, 'the grid edge');
    // Page 1: half the pixels, each twice the size, 128 a tile.
    const p = S.tileBounds(F, '1.14.11');
    near(p.west, 85 + 14 * 128 * ((0.018 * 6111) / 3056), 1e-9, 'page 1 west');
    assert.equal(S.tileBounds(F, '0.99.99'), null, 'off the grid');
    assert.equal(S.tileBounds(F, '5.0.0'), null, 'no such page');
});

test('rowsFor: Mercator spreads the rows; the ends and the middle land right', () => {
    const b = S.tileBounds(F, '0.14.11'); // about 30.7 S to 35.3 S
    const h = S.heightFor(b);
    assert.ok(h > 256 && h < 340, `taller on Mercator at 33 S: ${h}`);
    const rows = S.rowsFor(b, h);
    assert.equal(rows[0], 0);
    assert.equal(rows[h - 1], 255);
    // Half way down on Mercator is south of the tile's middle row (Mercator's y grows faster
    // toward the pole), by about a row (2 km) at this latitude.
    const mid = rows[Math.floor(h / 2)];
    assert.ok(mid >= 128 && mid <= 130, String(mid));
    for (let j = 1; j < h; j++) assert.ok(rows[j] >= rows[j - 1], 'in order');
});

test('cloudAlpha: dark clear, bright cloud', () => {
    const px = new Uint8ClampedArray([88, 88, 88, 255, 250, 250, 250, 255, 0, 200, 40, 255, 140, 140, 140, 255]);
    S.cloudAlpha(px);
    assert.equal(px[3], 0, 'clear sea, or cold Southern Ocean: clear');
    assert.equal(px[7], 230);
    assert.equal(px[15], 105, 'thin cloud part seen through');
    assert.equal(px[11], 230, 'a coloured cloud top by its brightest channel');
});

test('tilesOver and pageFor: the finest page wholly held, else the finest held; pages never mixed', () => {
    const box = {west: 150.5, south: -36, east: 152, north: -33.5};
    assert.deepEqual(S.tilesOver(F, 0, box.west, box.south, box.east, box.north), ['0.14.11', '0.14.12']);
    // Page 1: 128 pixels of twice the size, so the same span a tile.
    assert.deepEqual(S.tilesOver(F, 1, box.west, box.south, box.east, box.north), ['1.14.11', '1.14.12']);
    assert.deepEqual(S.tilesOver(F, 0, -10, 50, 0, 60), []);
    const f = {...F, tiles: ['0.14.11', '1.14.11', '1.14.12']};
    const all = () => true;
    assert.deepEqual(S.pageFor(f, box, all), {k: 1, ids: ['1.14.11', '1.14.12']}, 'page 0 lacks 0.14.12');
    f.tiles.push('0.14.12');
    assert.deepEqual(S.pageFor(f, box, all), {k: 0, ids: ['0.14.11', '0.14.12']});
    const asked = [];
    const notYet = (id) => (asked.push(id), id.startsWith('1.'));
    assert.deepEqual(S.pageFor(f, box, notYet), {k: 1, ids: ['1.14.11', '1.14.12']}, 'page 0 not read yet');
    assert.ok(asked.includes('0.14.12'), 'every tile asked, so all start reading');
    assert.deepEqual(
        S.pageFor(f, box, () => false),
        {k: 0, ids: ['0.14.11', '0.14.12']},
        'none read: the finest'
    );
    assert.equal(S.pageFor({...F, tiles: []}, box, all), null);
});

test('shownAt: near now up to 40 minutes old; further back up to 20, none ahead', () => {
    const M = 60e3;
    const now = 1000 * M;
    assert.equal(S.shownAt(now - 20 * M, now, now), true, 'live, 20 minutes old: the usual');
    assert.equal(S.shownAt(now - 41 * M, now, now), false, 'too old');
    assert.equal(S.shownAt(now - 7 * M, now - 10 * M, now), true, 'live: a little ahead');
    // Further back: held from then, at or before the time shown, up to 20 minutes older.
    assert.equal(S.shownAt(now - 60 * M, now - 50 * M, now), true, '50 minutes back: one 10 before');
    assert.equal(S.shownAt(now - 60 * M, now - 40 * M, now), true, '20 minutes after it');
    assert.equal(S.shownAt(now - 60 * M, now - 39 * M, now), false, '21 minutes after it');
    assert.equal(S.shownAt(now - 48 * M, now - 50 * M, now), false, 'from after the time shown');
});

test('wantOf', () => {
    assert.equal(
        S.wantOf('IDE00431', 150.51234, -36, 152, -33.5, 0.0021234),
        'IDE00431,150.512,-36.000,152.000,-33.500,0.00212'
    );
});
