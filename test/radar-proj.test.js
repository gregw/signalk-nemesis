'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../public/radar');
const geo = require('../lib/geo');

const SITE = {lat: -33.7008, lon: 151.2097};
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const KM = 1000;

test('the radar is at pixel 256; the range rings fall where the Bureau draws them', () => {
    // Measured on IDR713.range.png (128 km): the centre lines on pixel 256, the 50 and 100 km
    // rings crossing them at 156 and 56 (north), 356 and 456 (east).
    const [cx, cy] = R.framePixel(SITE, 128, SITE.lat, SITE.lon);
    assert.deepEqual([Math.floor(cx), Math.floor(cy)], [256, 256]);
    const n50 = geo.destination(SITE, 0, 50 * KM);
    assert.equal(Math.floor(R.framePixel(SITE, 128, n50.lat, n50.lon)[1]), 156);
    const n100 = geo.destination(SITE, 0, 100 * KM);
    assert.equal(Math.floor(R.framePixel(SITE, 128, n100.lat, n100.lon)[1]), 56);
    const e100 = geo.destination(SITE, Math.PI / 2, 100 * KM);
    assert.equal(Math.floor(R.framePixel(SITE, 128, e100.lat, e100.lon)[0]), 456);
    // 512 km: 200 km a ring, 100 px apart (IDR711.range.png).
    const s200 = geo.destination(SITE, Math.PI, 200 * KM);
    assert.equal(Math.floor(R.framePixel(SITE, 512, s200.lat, s200.lon)[1]), 356);
    // 64 km: 20 km every 80 px (IDR714.range.png).
    const w20 = geo.destination(SITE, 1.5 * Math.PI, 20 * KM);
    assert.equal(Math.floor(R.framePixel(SITE, 64, w20.lat, w20.lon)[0]), 176);
});

test('pixelPoint inverts framePixel', () => {
    for (const [px, py] of [
        [0, 0],
        [512, 512],
        [100.25, 400.75],
        [256.5, 256.5]
    ]) {
        const p = R.pixelPoint(SITE, 256, px, py);
        const [x, y] = R.framePixel(SITE, 256, p.lat, p.lon);
        near(x, px, 1e-6, 'x');
        near(y, py, 1e-6, 'y');
    }
});

test('bounds: the frame spans its range each way from the radar', () => {
    const b = R.bounds(SITE, 128);
    const kmLat = (geo.EARTH_RADIUS_M * Math.PI) / 180 / KM;
    near(b.north - SITE.lat, 128.25 / kmLat, 0.01, 'north'); // 256 px less the half pixel, 0.5 km each
    near(SITE.lat - b.south, 127.75 / kmLat, 0.03, 'south'); // and the corners, farther south
    assert.ok(b.west < SITE.lon && b.east > SITE.lon);
    // The corners are 181 km away: east-west at the southern corners is wider (higher latitude).
    assert.ok(b.east - b.west > (2 * 128) / (kmLat * Math.cos((SITE.lat * Math.PI) / 180)));
});

test('reproject: a frame pixel lands at its ground position on the Mercator grid', () => {
    const src = new Uint8ClampedArray(512 * 512 * 4);
    // Mark the pixel 50 km due east of the radar at 128 km (pixel 356, 256).
    const s = (256 * 512 + 356) * 4;
    src.set([10, 20, 30, 255], s);
    const b = R.bounds(SITE, 128);
    const w = 512;
    const h = 512;
    const out = R.reproject(src, SITE, 128, b, w, h);
    const hits = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (out[(j * w + i) * 4 + 3]) hits.push([i, j]);
    assert.ok(hits.length >= 1 && hits.length <= 4, `one pixel's worth: ${hits.length}`);
    const e50 = geo.destination(SITE, Math.PI / 2, 50.25 * KM);
    const i = ((e50.lon - b.west) / (b.east - b.west)) * w;
    for (const [x] of hits) near(x, i, 1.5, 'column');
    assert.deepEqual(
        [...out.subarray((hits[0][1] * w + hits[0][0]) * 4, (hits[0][1] * w + hits[0][0]) * 4 + 4)],
        [10, 20, 30, 255]
    );
});

test('frameAt: near now the newest frame near the time shown; further back one held from then', () => {
    const M = 60e3;
    const now = 1000 * M;
    const frames = [{t: now - 30 * M}, {t: now - 9 * M}, {t: now - 4 * M}];
    assert.equal(R.frameAt(frames, now, now), frames[2], 'live: the newest');
    assert.equal(R.frameAt(frames, now - 6 * M, now), frames[1], 'six minutes back: the one before it');
    assert.equal(R.frameAt([frames[2]], now - 8 * M, now), frames[2], 'none before: one up to 5 minutes ahead');
    assert.equal(R.frameAt([frames[2]], now - 10 * M, now), null, 'but not 6 minutes ahead');
    // Further back: the one at or before, up to 10 minutes older; never one ahead.
    assert.equal(R.frameAt(frames, now - 25 * M, now), frames[0], '25 minutes back: the one 5 before');
    assert.equal(R.frameAt(frames, now - 20 * M, now), frames[0], '10 minutes after it: still');
    assert.equal(R.frameAt(frames, now - 19 * M, now), null, '11 minutes after it: none (nobody watched)');
    assert.equal(R.frameAt(frames, now - 31 * M, now), null, 'before any: none, not one ahead');
    assert.equal(R.frameAt([{t: now - 20 * M}], now, now), null, 'the newest too old: none');
    assert.equal(R.frameAt([], now, now), null);
    assert.equal(R.frameAt(undefined, now, now), null);
});

test('reproject leaves out the banner across the top and the caption across the bottom', () => {
    const src = new Uint8ClampedArray(512 * 512 * 4).fill(255); // every pixel opaque white
    const b = R.bounds(SITE, 128);
    const out = R.reproject(src, SITE, 128, b, 512, 512);
    const opaqueAt = (lat, lon) => {
        const mY = (l) =>
            0.5 - Math.log((1 + Math.sin((l * Math.PI) / 180)) / (1 - Math.sin((l * Math.PI) / 180))) / (4 * Math.PI);
        const j = Math.floor(((mY(lat) - mY(b.north)) / (mY(b.south) - mY(b.north))) * 512);
        const i = Math.floor(((lon - b.west) / (b.east - b.west)) * 512);
        return {a: out[(j * 512 + i) * 4 + 3]};
    };
    const top = R.pixelPoint(SITE, 128, 256.5, 8);
    const under = R.pixelPoint(SITE, 128, 256.5, 30);
    const bottom = R.pixelPoint(SITE, 128, 256.5, 503);
    assert.equal(opaqueAt(top.lat, top.lon).a, 0, 'banner row');
    assert.equal(opaqueAt(under.lat, under.lon).a, 255, 'below it');
    assert.equal(opaqueAt(bottom.lat, bottom.lon).a, 0, 'caption row');
});

test('ring: every point the range from the radar, the first due north', () => {
    const geo = require('../lib/geo');
    const pts = R.ring(SITE, 128, 60);
    assert.equal(pts.length, 60);
    for (const [lat, lon] of pts) {
        const d = geo.distance(SITE, {lat, lon});
        assert.ok(Math.abs(d - 128e3) < 50, `${d} m`);
    }
    assert.ok(Math.abs(pts[0][1] - SITE.lon) < 1e-9 && pts[0][0] > SITE.lat, 'north');
});
