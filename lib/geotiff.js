'use strict';
/*
 * Just enough of a tiled GeoTIFF to fetch parts of it: from the bytes at the start of the
 * file, each page's size, tile size and tile offsets and byte counts, its JPEG tables, and
 * the latitude/longitude grid. The tiles themselves are fetched by range and never decoded
 * here: each, joined to its page's JPEG tables, is a plain JPEG a browser can show.
 *
 * Formats: TIFF 6.0 (a classic, not BigTIFF, file: byte order, 42, the first directory's
 * offset; each directory a count of 12-byte entries and the next one's offset), TIFF
 * Technical Note #2 (JPEG compression 7, JPEGTables 347: SOI, the tables, EOI; each tile
 * SOI to EOI without them) and GeoTIFF 1.0 (ModelTiepoint 33922, ModelPixelScale 33550,
 * GeoKeyDirectory 34735 with GTModelTypeGeoKey 1024: 2 is geographic).
 *
 * Checked 2026-12-19 on the Bureau of Meteorology's satellite GeoTIFFs (IDE00431,
 * IDE00436): little-endian, five pages (the image, then four each half the size), 256 px
 * tiles on the first page and 128 px on the rest, all the directories and their arrays
 * within the first 10.1 KB, tie point (0, 0) at 85 E 20 N, 0.018 degrees a pixel, model
 * type geographic (WGS 84). The full-disc IDE0042x files are model type projected
 * (geostationary): refused here.
 */

const TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 11: 4, 12: 8, 16: 8};

class NeedMore extends Error {
    constructor(bytes) {
        super(`need ${bytes} bytes`);
        this.bytes = bytes;
    }
}

/**
 * Parse the directories from the start of a TIFF. Returns {ok: true, pages, geo} or
 * {ok: false, need: bytes} when buf stops short of what they reference, or {ok: false,
 * error}.
 *   pages: [{w, h, tw, th, offsets, counts, tables: Buffer|null, spp, compression}]
 *   geo: {lon0, lat0, dlon, dlat} for page 0 (lon0, lat0: the top-left corner of pixel
 *        0,0; dlat positive going south), or null when not a geographic GeoTIFF.
 */
function parseTiff(buf) {
    try {
        return parse(buf);
    } catch (e) {
        if (e instanceof NeedMore) return {ok: false, need: e.bytes};
        return {ok: false, error: e.message};
    }
}

function parse(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 8) throw new NeedMore(8);
    const le = buf[0] === 0x49 && buf[1] === 0x49;
    if (!le && !(buf[0] === 0x4d && buf[1] === 0x4d)) throw new Error('not a TIFF');
    const u16 = (o) => {
        if (o + 2 > buf.length) throw new NeedMore(o + 2);
        return le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
    };
    const u32 = (o) => {
        if (o + 4 > buf.length) throw new NeedMore(o + 4);
        return le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
    };
    const f64 = (o) => {
        if (o + 8 > buf.length) throw new NeedMore(o + 8);
        return le ? buf.readDoubleLE(o) : buf.readDoubleBE(o);
    };
    if (u16(2) !== 42) throw new Error('not a classic TIFF');
    const pages = [];
    let geo = null;
    let ifd = u32(4);
    const seen = new Set();
    while (ifd && pages.length < 16) {
        if (seen.has(ifd)) throw new Error('directory loop');
        seen.add(ifd);
        const n = u16(ifd);
        const tags = new Map();
        for (let i = 0; i < n; i++) {
            const p = ifd + 2 + 12 * i;
            const tag = u16(p);
            const type = u16(p + 2);
            const count = u32(p + 4);
            const size = (TYPE_SIZE[type] || 1) * count;
            const at = size <= 4 ? p + 8 : u32(p + 8);
            tags.set(tag, {type, count, at, size});
        }
        const values = (tag) => {
            const t = tags.get(tag);
            if (!t) return null;
            if (t.at + t.size > buf.length) throw new NeedMore(t.at + t.size);
            const sz = TYPE_SIZE[t.type] || 1;
            const out = [];
            for (let k = 0; k < t.count; k++) {
                const o = t.at + k * sz;
                out.push(t.type === 3 ? u16(o) : t.type === 4 ? u32(o) : t.type === 12 ? f64(o) : buf[o]);
            }
            return out;
        };
        const one = (tag) => {
            const v = values(tag);
            return v && v.length ? v[0] : null;
        };
        const w = one(256);
        const h = one(257);
        const tw = one(322);
        const th = one(323);
        const offsets = values(324);
        const counts = values(325);
        if (!w || !h || !tw || !th || !offsets || !counts || offsets.length !== counts.length)
            throw new Error('not a tiled TIFF');
        if (offsets.length !== Math.ceil(w / tw) * Math.ceil(h / th)) throw new Error('tile count does not match');
        const jt = tags.get(347);
        let tables = null;
        if (jt) {
            if (jt.at + jt.count > buf.length) throw new NeedMore(jt.at + jt.count);
            tables = Buffer.from(buf.subarray(jt.at, jt.at + jt.count));
        }
        pages.push({w, h, tw, th, offsets, counts, tables, spp: one(277) || 1, compression: one(259)});
        if (pages.length === 1) {
            const tie = values(33922);
            const sc = values(33550);
            const keys = values(34735);
            let model = null;
            if (keys) for (let k = 4; k + 3 < keys.length; k += 4) if (keys[k] === 1024) model = keys[k + 3];
            if (tie && sc && tie.length >= 6 && sc.length >= 2 && model === 2)
                geo = {lon0: tie[3] - tie[0] * sc[0], lat0: tie[4] + tie[1] * sc[1], dlon: sc[0], dlat: sc[1]};
        }
        ifd = u32(ifd + 2 + 12 * n);
    }
    if (!pages.length) throw new Error('no pages');
    return {ok: true, pages, geo};
}

/** A tile as a plain JPEG: its page's tables put in after its start-of-image marker. */
function jpegTile(tables, data) {
    const soi = (b) => b && b.length >= 4 && b[0] === 0xff && b[1] === 0xd8;
    if (!soi(data) || !soi(tables)) return data;
    const end =
        tables[tables.length - 2] === 0xff && tables[tables.length - 1] === 0xd9 ? tables.length - 2 : tables.length;
    return Buffer.concat([tables.subarray(0, end), data.subarray(2)]);
}

module.exports = {parseTiff, jpegTile};
