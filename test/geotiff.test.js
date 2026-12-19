'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseTiff, jpegTile} = require('../lib/geotiff');
const {writeGeoTiff} = require('./sim/bom-sim');

const jpg = (n) => Buffer.from([0xff, 0xd8, n, n, 0xff, 0xd9]);

test('pages, tiles and the latitude/longitude grid from the start of the file', () => {
    const b = writeGeoTiff({
        pages: [
            {w: 600, h: 300, tw: 256, th: 256, tile: (k) => jpg(k)},
            {w: 300, h: 150, tw: 128, th: 128, tile: (k) => jpg(100 + k)}
        ],
        geo: {lon0: 85, lat0: 20, d: 0.018}
    });
    const r = parseTiff(b);
    assert.equal(r.ok, true);
    assert.deepEqual(r.geo, {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018});
    assert.deepEqual(
        r.pages.map((p) => [p.w, p.h, p.tw, p.th, p.offsets.length, p.spp, p.compression]),
        [
            [600, 300, 256, 256, 6, 3, 7],
            [300, 150, 128, 128, 6, 3, 7]
        ]
    );
    // Tile 4 of page 0 (row 1, column 1): its bytes at its offset.
    const p = r.pages[0];
    assert.ok(b.subarray(p.offsets[4], p.offsets[4] + p.counts[4]).equals(jpg(4)));
    assert.ok(jpegTile(p.tables, jpg(4)).equals(jpg(4)), 'SOI/EOI-only tables: the tile itself');
});

test('too few bytes: says how many more; not a TIFF or not tiled: an error', () => {
    const b = writeGeoTiff({
        pages: [{w: 600, h: 300, tw: 256, th: 256, tile: () => jpg(1)}],
        geo: {lon0: 0, lat0: 0, d: 1}
    });
    const short = parseTiff(b.subarray(0, 40));
    assert.equal(short.ok, false);
    assert.ok(short.need > 40);
    assert.equal(parseTiff(b.subarray(0, short.need + 400)).ok, true);
    assert.match(parseTiff(Buffer.from('GIF89a......')).error, /not a TIFF/);
    assert.equal(parseTiff(null).ok, false);
});

test('a projected GeoTIFF (as the full-disc ones) has no geographic grid', () => {
    const b = writeGeoTiff({
        pages: [{w: 300, h: 300, tw: 256, th: 256, tile: () => jpg(1)}],
        geo: {lon0: -5500000, lat0: 5500000, d: 2000},
        projected: true
    });
    assert.equal(parseTiff(b).geo, null);
});

test('jpegTile: the page tables go in after the tile start-of-image marker', () => {
    const tables = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 1, 2, 0xff, 0xd9]);
    const tile = Buffer.from([0xff, 0xd8, 0xff, 0xda, 9, 9, 0xff, 0xd9]);
    assert.deepEqual([...jpegTile(tables, tile)], [0xff, 0xd8, 0xff, 0xdb, 1, 2, 0xff, 0xda, 9, 9, 0xff, 0xd9]);
    assert.ok(jpegTile(null, tile).equals(tile));
});
