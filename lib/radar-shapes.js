'use strict';
/*
 * The Bureau of Meteorology's radar sites and their coverage, from its spatial files on the
 * anonymous FTP service (ftp.bom.gov.au/anon/home/adfd/spatial): IDR00006, a polygon
 * shapefile (.shp) with its attribute table (.dbf), one record per radar.
 *
 * Checked 2026-12-19: 68 records; the .dbf fields Name, RADAR_ID (N), LONGITUDE and
 * LATITUDE (F, the radar), STATE, STATUS among others; the .shp shape type 5 (polygon), one
 * ring of 361 or 721 points per radar (every 1 or 0.5 degrees of bearing), the coverage
 * edge; coordinates GDA94 degrees (the .prj), within 2 m of WGS84, ignored here. Records in
 * the .shp are in the .dbf's order. STATUS 'Reg_users' does not mean the anonymous service
 * lacks its images (Hobart Ap, 37, had them).
 *
 * File formats: dBase III (header: record count at 4, header length at 8, record length at
 * 10, 32-byte field descriptors from 32 to a 0x0D) and the ESRI Shapefile Technical
 * Description (July 1998): a 100-byte header, then records of a big-endian 8-byte header
 * and a little-endian body; polygon: type, bbox, part and point counts, part starts, points.
 *
 * Parsers never throw on bad input: they return what they can read.
 */

/** dBase III records as [{field: string}] (values trimmed). */
function parseDbf(buf) {
    const out = [];
    if (!Buffer.isBuffer(buf) || buf.length < 33) return out;
    const n = buf.readUInt32LE(4);
    const headLen = buf.readUInt16LE(8);
    const recLen = buf.readUInt16LE(10);
    const fields = [];
    for (let o = 32; o + 32 <= headLen && buf[o] !== 0x0d; o += 32) {
        const name = buf.toString('latin1', o, o + 11).replace(/\0.*$/, '');
        fields.push({name, len: buf[o + 16]});
    }
    for (let i = 0; i < n; i++) {
        const start = headLen + i * recLen;
        if (start + recLen > buf.length) break;
        if (buf[start] === 0x2a) continue; // deleted
        const row = {};
        let p = start + 1;
        for (const f of fields) {
            row[f.name] = buf.toString('latin1', p, p + f.len).trim();
            p += f.len;
        }
        out.push(row);
    }
    return out;
}

/** Shapefile polygons: one entry per record, [rings of [lon, lat]] (null for other shapes). */
function parseShpPolygons(buf) {
    const out = [];
    if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.readInt32BE(0) !== 9994) return out;
    let o = 100;
    while (o + 12 <= buf.length) {
        const words = buf.readInt32BE(o + 4);
        const end = o + 8 + words * 2;
        if (words < 2 || end > buf.length) break;
        const type = buf.readInt32LE(o + 8);
        let rings = null;
        if (type === 5 && o + 52 <= end) {
            const nParts = buf.readInt32LE(o + 44);
            const nPts = buf.readInt32LE(o + 48);
            const p0 = o + 52 + 4 * nParts;
            if (nParts > 0 && nPts > 0 && p0 + 16 * nPts <= end) {
                const starts = [];
                for (let k = 0; k < nParts; k++) starts.push(buf.readInt32LE(o + 52 + 4 * k));
                starts.push(nPts);
                rings = [];
                for (let k = 0; k < nParts; k++) {
                    const ring = [];
                    for (let i = Math.max(0, starts[k]); i < Math.min(nPts, starts[k + 1]); i++)
                        ring.push([buf.readDoubleLE(p0 + 16 * i), buf.readDoubleLE(p0 + 16 * i + 8)]);
                    if (ring.length >= 3) rings.push(ring);
                }
            }
        }
        out.push(rings);
        o = end;
    }
    return out;
}

const MAX_RING_POINTS = 360;
const r4 = (v) => Math.round(v * 1e4) / 1e4; // ~11 m: plenty for a coverage edge

/** A ring thinned to at most MAX_RING_POINTS, as [[lat, lon]] rounded to 4 places. */
function thinRing(ring) {
    const step = Math.max(1, Math.ceil(ring.length / MAX_RING_POINTS));
    const out = [];
    for (let i = 0; i < ring.length; i += step) out.push([r4(ring[i][1]), r4(ring[i][0])]);
    return out;
}

/**
 * The sites: [{id, name, state, lat, lon, coverage: [[[lat, lon]]]}] sorted by id, from
 * IDR00006's .dbf and .shp. A record without a usable id or position is dropped; one
 * without a polygon keeps coverage [].
 */
function parseSites(dbf, shp) {
    const rows = parseDbf(dbf);
    const polys = parseShpPolygons(shp);
    const byId = new Map();
    rows.forEach((r, i) => {
        const id = Number(r.RADAR_ID);
        const lat = Number(r.LATITUDE);
        const lon = Number(r.LONGITUDE);
        if (!Number.isInteger(id) || id <= 0 || id > 999) return;
        if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return;
        byId.set(id, {
            id,
            name: r.Name || r.FULL_NAME || `Radar ${id}`,
            state: r.STATE || '',
            lat,
            lon,
            coverage: (polys[i] || []).map(thinRing)
        });
    });
    return [...byId.values()].sort((a, b) => a.id - b.id);
}

module.exports = {parseDbf, parseShpPolygons, parseSites, thinRing};
