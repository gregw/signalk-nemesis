'use strict';
/*
 * Test stand-ins for the Bureau of Meteorology's radar files (lib/radar.js), in the layout
 * of its anonymous FTP service, for ftp-sim.js: the site list as IDR00006 (.dbf and .shp,
 * written here in the formats lib/radar-shapes.js reads) and radar frames as PNGs.
 * Nothing here is the Bureau's data: the sites are whatever a test passes.
 */
const zlib = require('node:zlib');
const {productOf} = require('../../lib/radar');

const SPATIAL = '/anon/home/adfd/spatial';
const RADAR = '/anon/gen/radar';

/** dBase III with character fields: rows [{field: value}], fields [{name, len}]. */
function writeDbf(fields, rows) {
    const headLen = 32 + 32 * fields.length + 1;
    const recLen = 1 + fields.reduce((a, f) => a + f.len, 0);
    const b = Buffer.alloc(headLen + recLen * rows.length + 1, 0x20);
    b.fill(0, 0, headLen);
    b[0] = 0x03;
    b.writeUInt32LE(rows.length, 4);
    b.writeUInt16LE(headLen, 8);
    b.writeUInt16LE(recLen, 10);
    fields.forEach((f, i) => {
        const o = 32 + 32 * i;
        b.write(f.name, o, 11, 'latin1');
        b.write(f.type || 'C', o + 11, 1, 'latin1');
        b[o + 16] = f.len;
    });
    b[headLen - 1] = 0x0d;
    rows.forEach((r, i) => {
        let p = headLen + i * recLen + 1;
        for (const f of fields) {
            b.write(String(r[f.name] ?? '').slice(0, f.len), p, f.len, 'latin1');
            p += f.len;
        }
    });
    b[b.length - 1] = 0x1a;
    return b;
}

/** A polygon shapefile: one ring of [lon, lat] per record. */
function writeShp(rings) {
    const recs = rings.map((ring, i) => {
        const len = 44 + 4 + 16 * ring.length;
        const r = Buffer.alloc(8 + len);
        r.writeInt32BE(i + 1, 0);
        r.writeInt32BE(len / 2, 4);
        r.writeInt32LE(5, 8);
        const xs = ring.map((p) => p[0]);
        const ys = ring.map((p) => p[1]);
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].forEach((v, k) =>
            r.writeDoubleLE(v, 12 + 8 * k)
        );
        r.writeInt32LE(1, 44);
        r.writeInt32LE(ring.length, 48);
        r.writeInt32LE(0, 52);
        ring.forEach((p, k) => {
            r.writeDoubleLE(p[0], 56 + 16 * k);
            r.writeDoubleLE(p[1], 64 + 16 * k);
        });
        return r;
    });
    const h = Buffer.alloc(100);
    const total = 100 + recs.reduce((a, r) => a + r.length, 0);
    h.writeInt32BE(9994, 0);
    h.writeInt32BE(total / 2, 24);
    h.writeInt32LE(1000, 28);
    h.writeInt32LE(5, 32);
    return Buffer.concat([h, ...recs]);
}

/** A ring of n + 1 points (closed) radiusKm round lat, lon. */
function circle(lat, lon, radiusKm, n = 720) {
    const out = [];
    for (let k = 0; k <= n; k++) {
        const a = (2 * Math.PI * k) / n;
        const dLat = (radiusKm / 111.2) * Math.cos(a);
        const dLon = ((radiusKm / 111.2) * Math.sin(a)) / Math.cos((lat * Math.PI) / 180);
        out.push([lon + dLon, lat + dLat]);
    }
    return out;
}

const DBF_FIELDS = [
    {name: 'Name', len: 40},
    {name: 'RADAR_ID', len: 10, type: 'N'},
    {name: 'LONGITUDE', len: 19, type: 'F'},
    {name: 'LATITUDE', len: 19, type: 'F'},
    {name: 'STATE', len: 4},
    {name: 'STATUS', len: 20}
];

/** IDR00006.dbf and .shp for sites [{id, name, state, lat, lon, coverKm}]. */
function siteFiles(sites) {
    const rows = sites.map((s) => ({
        Name: s.name,
        RADAR_ID: s.id,
        LONGITUDE: s.lon.toExponential(11),
        LATITUDE: s.lat.toExponential(11),
        STATE: s.state || 'NSW',
        STATUS: 'Public'
    }));
    return new Map([
        [`${SPATIAL}/IDR00006.dbf`, writeDbf(DBF_FIELDS, rows)],
        [`${SPATIAL}/IDR00006.shp`, writeShp(sites.map((s) => circle(s.lat, s.lon, s.coverKm || 150)))]
    ]);
}

/**
 * A 512 x 512 RGBA PNG, transparent but for square blocks of colour: blocks [{x, y, size,
 * rgba: [r, g, b, a]}] in pixels.
 */
function png(blocks = []) {
    const W = 512;
    const raw = Buffer.alloc((W * 4 + 1) * W);
    for (const bl of blocks)
        for (let y = Math.max(0, bl.y); y < Math.min(W, bl.y + bl.size); y++)
            for (let x = Math.max(0, bl.x); x < Math.min(W, bl.x + bl.size); x++) {
                const o = y * (W * 4 + 1) + 1 + x * 4;
                raw[o] = bl.rgba[0];
                raw[o + 1] = bl.rgba[1];
                raw[o + 2] = bl.rgba[2];
                raw[o + 3] = bl.rgba[3];
            }
    const chunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(td));
        return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(W, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

/** A frame's path and name for a radar at a range and time (UTC minute). */
function frameName(id, rangeKm, t) {
    const d = new Date(Math.floor(t / 60e3) * 60e3);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
    return `${productOf(id, rangeKm)}.T.${stamp}.png`;
}

/** Put a frame into an ftp-sim file map; returns its name. */
function addFrame(files, id, rangeKm, t, blocks) {
    const name = frameName(id, rangeKm, t);
    files.set(`${RADAR}/${name}`, png(blocks));
    return name;
}

/*
 * A tiled GeoTIFF as the Bureau's satellite files are laid out (lib/geotiff.js): classic
 * little-endian, all directories and their arrays first, then the tiles; JPEG compressed
 * (7) with JPEGTables. pages: [{w, h, tw, th, tile(k) -> Buffer}]; geo {lon0, lat0, d} (a
 * geographic grid, d degrees a pixel on page 0), or projected: true for a projected one.
 * The tables are just SOI and EOI and each tile a whole JPEG, so a tile with them joined is
 * that JPEG.
 */
function writeGeoTiff({pages, geo, projected = false}) {
    const TABLES = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const dirs = [];
    // First pass: lay out the directories and their out-of-line arrays.
    let at = 8;
    const tilesOf = pages.map((p) => {
        const n = Math.ceil(p.w / p.tw) * Math.ceil(p.h / p.th);
        return Array.from({length: n}, (_, k) => p.tile(k));
    });
    const plan = pages.map((p, i) => {
        const n = tilesOf[i].length;
        const entries = [
            [256, 4, 1, [p.w]],
            [257, 4, 1, [p.h]],
            [258, 3, 3, [8, 8, 8]],
            [259, 3, 1, [7]],
            [262, 3, 1, [6]],
            [277, 3, 1, [3]],
            [322, 3, 1, [p.tw]],
            [323, 3, 1, [p.th]],
            [324, 4, n, null], // offsets: filled below
            [325, 4, n, tilesOf[i].map((t) => t.length)],
            [347, 7, TABLES.length, [...TABLES]]
        ];
        if (i === 0 && geo) {
            entries.push([33550, 12, 3, [geo.d, geo.d, 0]]);
            entries.push([33922, 12, 6, [0, 0, 0, geo.lon0, geo.lat0, 0]]);
            entries.push([34735, 3, 8, [1, 1, 0, 1, 1024, 0, 1, projected ? 1 : 2]]);
        }
        entries.sort((a, b) => a[0] - b[0]);
        return entries;
    });
    const size = {3: 2, 4: 4, 7: 1, 12: 8};
    for (const entries of plan) {
        const d = {at, entries, arrays: []};
        at += 2 + 12 * entries.length + 4;
        for (const e of entries) {
            const bytes = size[e[1]] * e[2];
            if (bytes > 4) {
                d.arrays.push({e, at});
                e.pos = at;
                at += bytes;
            }
        }
        dirs.push(d);
    }
    // Tiles after all the directories.
    const offs = tilesOf.map((ts) =>
        ts.map((t) => {
            const o = at;
            at += t.length;
            return o;
        })
    );
    plan.forEach((entries, i) => (entries.find((e) => e[0] === 324)[3] = offs[i]));
    const b = Buffer.alloc(at);
    b.write('II', 0, 'latin1');
    b.writeUInt16LE(42, 2);
    b.writeUInt32LE(dirs[0].at, 4);
    const put = (type, o, v) =>
        type === 3
            ? b.writeUInt16LE(v, o)
            : type === 4
              ? b.writeUInt32LE(v, o)
              : type === 12
                ? b.writeDoubleLE(v, o)
                : (b[o] = v);
    dirs.forEach((d, i) => {
        b.writeUInt16LE(d.entries.length, d.at);
        d.entries.forEach((e, j) => {
            const p = d.at + 2 + 12 * j;
            b.writeUInt16LE(e[0], p);
            b.writeUInt16LE(e[1], p + 2);
            b.writeUInt32LE(e[2], p + 4);
            const base = e.pos !== undefined ? e.pos : p + 8;
            if (e.pos !== undefined) b.writeUInt32LE(e.pos, p + 8);
            e[3].forEach((v, k) => put(e[1], base + size[e[1]] * k, v));
        });
        b.writeUInt32LE(i + 1 < dirs.length ? dirs[i + 1].at : 0, d.at + 2 + 12 * d.entries.length);
    });
    tilesOf.forEach((ts, i) => ts.forEach((t, k) => t.copy(b, offs[i][k])));
    return b;
}

const GMS = '/anon/gen/gms';

/**
 * A satellite frame file in the Bureau's layout for an ftp-sim file map: product IDE00431
 * by default, time t (UTC, 10 minutes), 2 km pixels from 85 E 20 N, three pages, every tile
 * the same test JPEG (test/data/sat-tile-*.jpg). Returns its name.
 */
function addSatFrame(files, t, {product = 'IDE00431', w = 6111, h = 4167, projected = false} = {}) {
    const fsx = require('node:fs');
    const pathx = require('node:path');
    const big = fsx.readFileSync(pathx.join(__dirname, '..', 'data', 'sat-tile-256.jpg'));
    const small = fsx.readFileSync(pathx.join(__dirname, '..', 'data', 'sat-tile-128.jpg'));
    const d = new Date(Math.floor(t / 600e3) * 600e3);
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}`;
    const name = `${product}.${stamp}.tif`;
    const pages = [
        {w, h, tw: 256, th: 256, tile: () => big},
        {w: Math.ceil(w / 2), h: Math.ceil(h / 2), tw: 128, th: 128, tile: () => small},
        {w: Math.ceil(w / 4), h: Math.ceil(h / 4), tw: 128, th: 128, tile: () => small}
    ];
    files.set(`${GMS}/${name}`, writeGeoTiff({pages, geo: {lon0: 85, lat0: 20, d: 0.018}, projected}));
    return name;
}

module.exports = {
    writeDbf,
    writeShp,
    siteFiles,
    png,
    frameName,
    addFrame,
    circle,
    writeGeoTiff,
    addSatFrame,
    SPATIAL,
    RADAR,
    GMS
};
