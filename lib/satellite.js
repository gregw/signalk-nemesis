'use strict';
/*
 * Satellite cloud images from the Bureau of Meteorology's anonymous FTP service, for the
 * Chart (View, Satellite; decided 2026-12-19). Only the parts a webapp is showing are
 * fetched, and only while one is (want()): no browser looking, no downloads.
 *
 * Checked 2026-12-19 against ftp.bom.gov.au/anon/gen/gms: each product is a GeoTIFF every
 * 10 minutes, IDE004xx.<YYYYMMDDHHMM>.tif (the time UTC, the file there about 13 minutes
 * later; about 3.5 days kept). IDE0043x cover 85 E to 195 E and 20 N to 55 S on a
 * latitude/longitude grid, 0.018 degrees (about 2 km) a pixel, in JPEG tiles, with four
 * smaller copies (lib/geotiff.js). The whole file is 2 to 12 MB; a tile about 7 KB. The
 * server accepts REST, so a tile is fetched alone: the first 16 KB for the tile tables, then
 * each tile wanted by its offset (lib/ftp.js range()).
 *
 * The Bureau's ID code table (linked from its FTP README) is gone, so the products were
 * named here by looking at them: IDE00431 infrared, IDE00432 visible, IDE00433 enhanced
 * infrared (cold cloud tops coloured), IDE00436 true colour.
 *
 * Terms as for radar (lib/radar.js): the Bureau's copyright, for use on board; served only
 * to this server's own webapp, never exported.
 *
 * Files in the plugin data dir: satellite.json (the product), satellite/ (for each frame a
 * <product>.<stamp>.json with its grid, and its tiles as <product>.<stamp>.<page>.<col>.<row>.jpg).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const ftp = require('./ftp');
const {JsonStore, writeFileAtomic} = require('./persist');
const {parseTiff, jpegTile} = require('./geotiff');

const PRODUCTS = {
    IDE00431: {name: 'Infrared', style: 'cloud'},
    IDE00433: {name: 'Enhanced infrared', style: 'cloud'},
    IDE00432: {name: 'Visible', style: 'cloud'},
    IDE00436: {name: 'True colour', style: 'photo'}
};
const DEFAULT_PRODUCT = 'IDE00431'; // infrared: cloud by night too
const GMS_DIR = '/anon/gen/gms';
const HEAD_BYTES = 16384;
const MAX_HEAD_BYTES = 256 * 1024;
const MAX_TILE_BYTES = 512 * 1024;
const WANT_HOLD_MS = 2 * 60e3; // as radar: a webapp says so on every snapshot poll
const MAX_TILES_PER_VIEW = 12;
const MAX_TILES_PER_POLL = 40;
const LOOK_EVERY_MS = 3 * 60e3; // for a newer frame (one every 10 minutes)
const SOON_MS = 1000; // tiles wanted that are not held: fetched after this
const MAX_BACKOFF_MS = 15 * 60e3;
const KEEP_FRAMES = 2;
const STAMP_RE = /^(IDE\d{5})\.(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)\.tif$/;
const TILE_RE = /^(IDE\d{5})\.(\d{12})\.(\d)\.(\d{1,3})\.(\d{1,3})\.jpg$/;
const META_RE = /^(IDE\d{5})\.(\d{12})\.json$/;

const stampT = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12));
const hourPrefix = (t) => new Date(t).toISOString().replace(/[-:T]/g, '').slice(0, 10);

/** A view's want from the webapp: [west, south, east, north, degrees a screen pixel], or null. */
function parseWant(v) {
    const a = String(v || '')
        .split(',')
        .map(Number);
    if (a.length !== 5 || !a.every(Number.isFinite)) return null;
    const [west, south, east, north, degPerPx] = a;
    if (!(south < north && west < east && north - south <= 180 && east - west <= 360 && degPerPx > 0)) return null;
    return {west, south, east, north, degPerPx};
}

/** A page's grid: its corner and degrees a pixel. */
function pageGrid(meta, k) {
    const p = meta.pages[k];
    const g = meta.geo;
    return {
        lon0: g.lon0,
        lat0: g.lat0,
        dlon: (g.dlon * meta.pages[0].w) / p.w,
        dlat: (g.dlat * meta.pages[0].h) / p.h,
        ...p
    };
}

/**
 * The tiles a view needs, as 'page.col.row': on the finest page no finer than the screen
 * (a tile pixel at least 3/4 of a screen pixel) that covers the view in at most
 * MAX_TILES_PER_VIEW tiles. None outside the grid.
 */
function tilesFor(meta, want) {
    for (let k = 0; k < meta.pages.length; k++) {
        const g = pageGrid(meta, k);
        if (g.dlon < want.degPerPx * 0.75 && k < meta.pages.length - 1) continue;
        const c0 = Math.max(0, Math.floor((want.west - g.lon0) / g.dlon / g.tw));
        const c1 = Math.min(Math.ceil(g.w / g.tw) - 1, Math.floor((want.east - g.lon0) / g.dlon / g.tw));
        const r0 = Math.max(0, Math.floor((g.lat0 - want.north) / g.dlat / g.th));
        const r1 = Math.min(Math.ceil(g.h / g.th) - 1, Math.floor((g.lat0 - want.south) / g.dlat / g.th));
        if (c1 < c0 || r1 < r0) return [];
        if ((c1 - c0 + 1) * (r1 - r0 + 1) > MAX_TILES_PER_VIEW && k < meta.pages.length - 1) continue;
        const out = [];
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(`${k}.${c}.${r}`);
        return out.slice(0, MAX_TILES_PER_VIEW);
    }
    return [];
}

class Satellite {
    /** opts: dataDir, host, port, connect (a test seam), clock (wall time), onError. */
    constructor(opts) {
        this.dir = path.join(opts.dataDir, 'satellite');
        this.server = {host: opts.host || 'ftp.bom.gov.au', port: opts.port || 21, timeoutMs: opts.timeoutMs};
        this.withSession = opts.connect || ftp.withSession;
        this.clock = opts.clock || Date.now;
        this.onError = opts.onError || (() => {});
        this.store = new JsonStore(opts.dataDir, 'satellite.json', this.onError);
        const s = this.store.load(null);
        this.product = s && PRODUCTS[s.product] ? s.product : DEFAULT_PRODUCT;
        this.frames = new Map(); // stamp -> {product, stamp, t, geo, pages: [{w, h, tw, th}], tiles: Set}
        this.heads = new Map(); // stamp -> parsed pages with offsets (memory only)
        this.wants = new Map(); // key -> {want, t}
        this.status = {state: 'idle', error: null, okT: null, nextT: null};
        this.timer = null;
        this.timerAt = null;
        this.polling = false;
        this.failures = 0;
        this.lookedT = -Infinity; // the last look for a newer frame
        this.v = 1;
        this.stopped = false;
    }

    start() {
        try {
            fs.mkdirSync(this.dir, {recursive: true});
            const files = fs.readdirSync(this.dir);
            for (const f of files) {
                const m = META_RE.exec(f);
                if (!m || m[1] !== this.product) continue;
                try {
                    const meta = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
                    this.frames.set(m[2], {...meta, tiles: new Set()});
                } catch (e) {
                    this.onError(e);
                }
            }
            for (const f of files) {
                const m = TILE_RE.exec(f);
                if (m && m[1] === this.product && this.frames.has(m[2]))
                    this.frames.get(m[2]).tiles.add(`${m[3]}.${m[4]}.${m[5]}`);
                else if (f.endsWith('.tmp')) fs.rmSync(path.join(this.dir, f), {force: true});
            }
        } catch (e) {
            this.onError(e);
        }
        this.prune();
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
    }

    async setProduct(product) {
        if (!PRODUCTS[product]) return {ok: false, error: `product must be one of ${Object.keys(PRODUCTS).join(', ')}`};
        if (product !== this.product) {
            this.product = product;
            this.frames.clear();
            this.heads.clear();
            this.lookedT = -Infinity;
            this.failures = 0;
            this.v++;
            this.prune();
            if (this.wanted()) this.schedule(0);
        }
        await this.store.save({product});
        return {ok: true};
    }

    wanted() {
        const now = this.clock();
        for (const [k, w] of this.wants) if (now - w.t > WANT_HOLD_MS) this.wants.delete(k);
        return this.wants.size > 0;
    }

    /** A webapp shows this view's satellite image now (parseWant()). */
    want(view) {
        const key = [view.west, view.south, view.east, view.north, view.degPerPx].map((x) => x.toFixed(3)).join(',');
        this.wants.set(key, {want: view, t: this.clock()});
        if (this.wants.size > 8) this.wants.delete(this.wants.keys().next().value); // the oldest
        if (this.polling || this.stopped) return;
        const f = this.newest();
        const missing = !f || this.wantedTiles(f).some((id) => !f.tiles.has(id));
        // A frame is due, or tiles for this view are not held: soon. Else keep the timer.
        const lookDue = this.lookedT + LOOK_EVERY_MS - this.clock();
        const delay = this.failures ? null : missing ? SOON_MS : Math.max(0, lookDue);
        if (delay !== null && (!this.timer || this.timerAt > this.clock() + delay)) this.schedule(delay);
        else if (!this.timer) this.schedule(this.backoff());
    }

    backoff() {
        return this.failures ? Math.min(MAX_BACKOFF_MS, 60e3 * 2 ** (this.failures - 1)) : LOOK_EVERY_MS;
    }

    schedule(delay) {
        clearTimeout(this.timer);
        this.timer = null;
        this.timerAt = null;
        if (this.stopped || !this.wanted()) {
            this.status = {...this.status, state: 'idle', nextT: null};
            return;
        }
        this.timerAt = this.clock() + delay;
        this.status.nextT = this.timerAt;
        this.timer = setTimeout(() => this.poll(), delay);
        this.timer.unref?.();
    }

    newest() {
        let best = null;
        for (const f of this.frames.values()) if (f.product === this.product && (!best || f.t > best.t)) best = f;
        return best;
    }

    /** Every tile the webapps showing a view want, of frame f. */
    wantedTiles(f) {
        const out = new Set();
        for (const {want} of this.wants.values()) for (const id of tilesFor(f, want)) out.add(id);
        return [...out];
    }

    /** One visit: look for a newer frame when due, then fetch the tiles wanted not held. */
    async poll() {
        if (this.polling || this.stopped) return;
        if (!this.wanted()) return this.schedule(0); // idle: nobody looking
        this.polling = true;
        this.status.state = 'fetching';
        const product = this.product;
        let fetched = 0;
        try {
            await this.withSession({...this.server, maxBytes: MAX_HEAD_BYTES}, async (s) => {
                await s.cwd(GMS_DIR);
                if (this.clock() - this.lookedT >= LOOK_EVERY_MS || !this.newest()) {
                    const now = this.clock();
                    const names = [];
                    for (const t of [now - 3600e3, now])
                        for (const n of await s.list(`${product}.${hourPrefix(t)}*.tif`))
                            if (STAMP_RE.test(n)) names.push(n);
                    this.lookedT = this.clock();
                    names.sort();
                    const name = names[names.length - 1];
                    const stamp = name && STAMP_RE.exec(name).slice(2).join('');
                    if (stamp && !this.frames.has(stamp) && product === this.product) {
                        const head = await this.readHead(s, name);
                        if (!head.geo) throw new Error(`${name} is not on a latitude/longitude grid`);
                        const meta = {
                            product,
                            stamp,
                            t: stampT(stamp),
                            geo: head.geo,
                            pages: head.pages.map(({w, h, tw, th}) => ({w, h, tw, th}))
                        };
                        await writeFileAtomic(path.join(this.dir, `${product}.${stamp}.json`), JSON.stringify(meta));
                        this.frames.set(stamp, {...meta, tiles: new Set()});
                        this.heads.set(stamp, head);
                        this.v++;
                    }
                }
                const f = this.newest();
                if (!f || product !== this.product) return;
                const need = this.wantedTiles(f).filter((id) => !f.tiles.has(id));
                if (!need.length) return;
                let head = this.heads.get(f.stamp);
                const name = `${product}.${f.stamp}.tif`;
                if (!head) {
                    head = await this.readHead(s, name);
                    this.heads.set(f.stamp, head);
                }
                for (const id of need.slice(0, MAX_TILES_PER_POLL)) {
                    if (this.stopped || product !== this.product) return;
                    const [k, c, r] = id.split('.').map(Number);
                    const p = head.pages[k];
                    if (!p) continue;
                    const i = r * Math.ceil(p.w / p.tw) + c;
                    if (!(p.counts[i] > 0) || p.counts[i] > MAX_TILE_BYTES) continue;
                    const data = await s.range(name, p.offsets[i], p.counts[i]);
                    if (data.length !== p.counts[i]) throw new Error(`${name}: tile ${id} cut short`);
                    await writeFileAtomic(
                        path.join(this.dir, `${product}.${f.stamp}.${id}.jpg`),
                        jpegTile(p.tables, data)
                    );
                    f.tiles.add(id);
                    fetched++;
                }
            });
            this.failures = 0;
            this.status = {state: 'ok', error: null, okT: this.clock(), nextT: null, fetched};
        } catch (e) {
            this.failures++;
            this.status = {...this.status, state: 'error', error: (e && e.message) || String(e)};
        } finally {
            this.polling = false;
        }
        this.prune();
        const f = this.newest();
        const more = !this.failures && f && this.wantedTiles(f).some((id) => !f.tiles.has(id));
        this.schedule(
            more
                ? SOON_MS
                : this.failures
                  ? this.backoff()
                  : Math.max(1000, this.lookedT + LOOK_EVERY_MS - this.clock())
        );
    }

    /** The start of a GeoTIFF, as much as its directories reference. */
    async readHead(s, name) {
        let n = HEAD_BYTES;
        for (;;) {
            const buf = await s.range(name, 0, n);
            const r = parseTiff(buf);
            if (r.ok) return r;
            if (r.error) throw new Error(`${name}: ${r.error}`);
            if (buf.length < n || r.need > MAX_HEAD_BYTES) throw new Error(`${name}: directories not found`);
            n = Math.min(MAX_HEAD_BYTES, Math.max(r.need, 2 * n));
        }
    }

    /** Keep the newest frames of the product; the rest go, from disk too. */
    prune() {
        const keep = [...this.frames.values()]
            .filter((f) => f.product === this.product)
            .sort((a, b) => b.t - a.t)
            .slice(0, KEEP_FRAMES)
            .map((f) => f.stamp);
        for (const stamp of [...this.frames.keys()])
            if (!keep.includes(stamp)) {
                this.frames.delete(stamp);
                this.heads.delete(stamp);
            }
        fsp.readdir(this.dir)
            .then((files) =>
                Promise.all(
                    files
                        .filter((f) => {
                            const m = TILE_RE.exec(f) || META_RE.exec(f);
                            return m && !(m[1] === this.product && keep.includes(m[2]));
                        })
                        .map((f) => fsp.rm(path.join(this.dir, f), {force: true}))
                )
            )
            .catch((e) => this.onError(e));
    }

    /** For the snapshot: the product and the newest frame with tiles held (small). */
    summary() {
        const frames = [...this.frames.values()].filter((f) => f.product === this.product && f.tiles.size);
        frames.sort((a, b) => b.t - a.t);
        const f = frames[0];
        return {
            v: this.v,
            product: this.product,
            style: PRODUCTS[this.product].style,
            frame: f ? {stamp: f.stamp, t: f.t, geo: f.geo, pages: f.pages, tiles: [...f.tiles].sort()} : null
        };
    }

    /** For Setup: the products and the fetching state. */
    toJSON() {
        return {
            ...this.summary(),
            products: Object.entries(PRODUCTS).map(([id, p]) => ({id, name: p.name})),
            wanted: this.wanted(),
            status: this.status
        };
    }

    /** The path of a held tile by its file name, or null. */
    tilePath(file) {
        const m = typeof file === 'string' ? TILE_RE.exec(file) : null;
        const f = m && m[1] === this.product && this.frames.get(m[2]);
        return f && f.tiles.has(`${m[3]}.${m[4]}.${m[5]}`) ? path.join(this.dir, file) : null;
    }
}

module.exports = {Satellite, PRODUCTS, parseWant, tilesFor, pageGrid, WANT_HOLD_MS};
