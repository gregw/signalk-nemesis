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

module.exports = {writeDbf, writeShp, siteFiles, png, frameName, addFrame, circle, SPATIAL, RADAR};
