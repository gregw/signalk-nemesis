'use strict';
/*
 * Ocean current maps from IMOS OceanCurrent, for the Chart (View, Current; decided
 * 2026-12-29): the newest day's map, and those of the race's days as they come out, so that
 * looking back shows the current of then. Looked for only while a webapp shows them (want()).
 *
 * Checked 2026-12-29 against thredds.aodn.org.au, IMOS/OceanCurrent/GSLA/NRT/<year>: one
 * NetCDF file a day, IMOS_OceanCurrent_HV_<YYYYMMDD>T<HHMMSS>Z_GSLA_FV02_NRT.nc, put there
 * about 22:40 UTC two days after its date. UCUR and VCUR are the surface geostrophic
 * velocity east and north (m/s, Int16 with scale_factor and _FillValue from the .das), from
 * satellite altimeters and tide gauges: no tide, no wind drift, and weak near the coast. The
 * grid is 0.2 degrees, 57 to 185 E and 60 S to 10 N, longitude and latitude ascending. Only
 * the part off eastern Australia (BOX) is read, by OPeNDAP as text: about 190 KB, where the
 * file is 2 MB; its answer has the latitudes and longitudes, so those are read, not assumed.
 *
 * Terms: Creative Commons Attribution 4.0 (the file's license attribute), the source to be
 * acknowledged as Setup, Weather does.
 *
 * Files in the plugin data dir: current/<stamp>.json, {t, lat0, lon0, d, w, h, u, v}: rows
 * from the south, u and v in m/s, null where there is none (land).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {writeFileAtomic} = require('./persist');
const CUR = require('../public/current.js');

const BASE = 'https://thredds.aodn.org.au/thredds';
const DIR = 'IMOS/OceanCurrent/GSLA/NRT';
// Indices into the file's grid: 20 to 48 S, 142 to 162 E.
const BOX = {j0: 60, j1: 200, i0: 425, i1: 525};
const LOOK_EVERY_MS = 3 * 3600e3; // for a newer map (one a day)
const MAX_BACKOFF_MS = 3600e3;
const TIMEOUT_MS = 30e3;
const MAX_BYTES = 4e6;
const MAX_MAPS = 14; // kept: the newest, and the race's
const DAY_MS = 86400e3;
const BACK_DAYS = 7; // before a race's start, fetched only when stepped back to (want())
const RACE_DAYS = 10; // from the start: the most of a race's maps fetched
const FILE_RE =
    /urlPath="(IMOS\/OceanCurrent\/GSLA\/NRT\/\d{4}\/IMOS_OceanCurrent_HV_(\d{8}T\d{6})Z_GSLA_FV\d\d_NRT\.nc)"/g;
const STAMP_RE = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)$/;
const HELD_RE = /^(\d{8}T\d{6})\.json$/;

function stampT(stamp) {
    const m = STAMP_RE.exec(stamp);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

/** The maps a THREDDS catalog lists, as [{stamp, path}], oldest first. */
function listOf(catalogXml) {
    return [...catalogXml.matchAll(FILE_RE)]
        .map((m) => ({stamp: m[2], path: m[1]}))
        .sort((a, b) => (a.stamp < b.stamp ? -1 : 1));
}

/** Whether a map is one of a race's: nearest to some time of its first RACE_DAYS. */
function ofRace(stamp, startT) {
    const t = stampT(stamp);
    return startT !== null && t > startT - DAY_MS && t < startT + (RACE_DAYS + 1) * DAY_MS;
}

/** The time of the earliest map fetched for a race: the one nearest BACK_DAYS before its start. */
const backTo = (startT) => startT - (BACK_DAYS + 0.5) * DAY_MS;

/** A variable's scale_factor and _FillValue from an OPeNDAP .das. */
function attrsOf(das, name) {
    const at = new RegExp(`^\\s*${name} \\{([^}]*)\\}`, 'm').exec(das);
    const num = (k) => {
        const m = at && new RegExp(`\\b${k} (\\S+);`).exec(at[1]);
        return m ? Number(m[1]) : NaN;
    };
    const scale = num('scale_factor');
    const fill = num('_FillValue');
    if (!(scale > 0) || !Number.isFinite(fill)) throw new Error(`no scale or fill value for ${name}`);
    return {scale, fill};
}

/** The map in an OPeNDAP ASCII answer for UCUR and VCUR over BOX, as kept (see above). */
function parseMap(text, das) {
    const list = (name) => {
        const m = new RegExp(`^${name}\\[\\d+\\]\\n(.*)$`, 'm').exec(text);
        return m ? m[1].split(',').map(Number) : [];
    };
    const lat = list('UCUR\\.LATITUDE');
    const lon = list('UCUR\\.LONGITUDE');
    const w = lon.length;
    const h = lat.length;
    if (w < 2 || h < 2) throw new Error('no grid in the current map');
    const d = (lon[w - 1] - lon[0]) / (w - 1);
    const even = (a) => a.every((x, k) => Math.abs(x - (a[0] + k * d)) < 0.01);
    if (!(d > 0) || !even(lat) || !even(lon)) throw new Error('the current map is not on an even grid');
    const grid = (name) => {
        const {scale, fill} = attrsOf(das, name);
        const out = [];
        // Rows '[0][j], v, v, ...' after the variable's own heading.
        const from = text.indexOf(`\n${name}.${name}[`);
        const re = /^\[0\]\[(\d+)\], (.*)$/gm;
        re.lastIndex = from < 0 ? text.length : from;
        for (let j = 0; j < h; j++) {
            const m = re.exec(text);
            const row = m && Number(m[1]) === j ? m[2].split(',') : [];
            if (row.length !== w) throw new Error(`the current map's ${name} is cut short`);
            for (const x of row) {
                const n = Number(x);
                out.push(!Number.isFinite(n) || n === fill ? null : Math.round(n * scale * 1000) / 1000);
            }
        }
        return out;
    };
    return {lat0: lat[0], lon0: lon[0], d: Math.round(d * 1e6) / 1e6, w, h, u: grid('UCUR'), v: grid('VCUR')};
}

class Current {
    /** opts: dataDir, fetch, clock (wall time), onError. */
    constructor(opts) {
        this.dir = path.join(opts.dataDir, 'current');
        this.fetch = opts.fetch;
        this.clock = opts.clock || Date.now;
        this.onError = opts.onError || (() => {});
        this.stamps = []; // held, oldest first
        this.state = 'idle';
        this.error = null;
        this.nextT = 0; // no look before this
        this.startT = null; // the race's start, or null
        this.none = new Set(); // held stamps with no map to fetch before them
        this.failures = 0;
        this.busy = null; // the visit under way
        this.stopped = false;
        this.abort = null;
    }

    start() {
        try {
            fs.mkdirSync(this.dir, {recursive: true});
            for (const f of fs.readdirSync(this.dir)) {
                const m = HELD_RE.exec(f);
                if (m) this.stamps.push(m[1]);
                else if (f.endsWith('.tmp')) fs.rmSync(path.join(this.dir, f), {force: true});
            }
            this.stamps.sort();
        } catch (e) {
            this.onError(e);
        }
    }

    stop() {
        this.stopped = true;
        if (this.abort) this.abort.abort();
    }

    /**
     * A webapp shows the current now: look for a newer map, and for those of the race that
     * started at startT not held yet, if a look is due. back: the stamp of a held map the
     * webapp steps back from (the legend's ‹): the one before it, up to BACK_DAYS before the
     * start, now. Never throws or waits.
     */
    want(startT = null, back = null) {
        const now = this.clock();
        if (this.busy || this.stopped) return;
        if (startT !== this.startT) {
            this.none.clear();
            this.startT = startT; // another race: its maps now, unless IMOS is not answering
            if (!this.failures) this.nextT = 0;
        }
        // (A clock set back must not put the next look off.)
        const step = startT !== null && this.stamps.includes(back) && !this.none.has(back) ? back : null;
        const early = now < this.nextT && this.nextT - now <= LOOK_EVERY_MS;
        if (early && !(step && !this.failures)) return;
        this.state = 'fetching';
        this.busy = this.visit(step)
            .then(() => {
                this.failures = 0;
                this.error = null;
                this.state = 'ok';
                this.nextT = this.clock() + LOOK_EVERY_MS;
            })
            .catch((e) => {
                this.failures++;
                this.error = (e && e.message) || String(e);
                this.state = 'error';
                this.nextT = this.clock() + Math.min(MAX_BACKOFF_MS, 60e3 * 2 ** (this.failures - 1));
            })
            .finally(() => {
                this.busy = null;
            });
    }

    async visit(back = null) {
        const startT = this.startT;
        const now = this.clock();
        const yearOf = (t) => new Date(t).getUTCFullYear();
        const catalog = async (y) => listOf((await this.text(`/catalog/${DIR}/${y}/catalog.xml`, true)) || '');
        const year = yearOf(now);
        const lists = new Map([[year, await catalog(year)]]);
        // Early in January the newest is still last year's.
        if (!lists.get(year).length) lists.set(year - 1, await catalog(year - 1));
        const newest = [...lists.values()]
            .flat()
            .sort((a, b) => (a.stamp < b.stamp ? -1 : 1))
            .pop();
        if (!newest) throw new Error('no current map listed');
        if (startT !== null)
            for (const y of new Set([yearOf(startT - DAY_MS), yearOf(Math.min(now, startT + RACE_DAYS * DAY_MS))]))
                if (!lists.has(y)) lists.set(y, await catalog(y));
        if (back) await this.before(back, lists, catalog);
        // The newest first, then the race's in order: each shows as soon as it is held.
        const race = [...lists.values()].flat().filter((f) => f.stamp !== newest.stamp && ofRace(f.stamp, startT));
        for (const file of [newest, ...race.sort((a, b) => (a.stamp < b.stamp ? -1 : 1))]) {
            if (this.stopped) return;
            if (!this.stamps.includes(file.stamp)) await this.get(file);
        }
        // Kept: the race's, and the newest.
        const old = this.stamps
            .slice(0, -MAX_MAPS)
            .filter(
                (s) => !(startT !== null && stampT(s) >= backTo(startT) && stampT(s) < startT) && !ofRace(s, startT)
            );
        this.stamps = this.stamps.filter((s) => !old.includes(s));
        for (const s of old) await fsp.rm(path.join(this.dir, `${s}.json`), {force: true});
    }

    /** Fetch the listed map before the held one back, if it is not too early; else note there is none. */
    async before(back, lists, catalog) {
        const from = backTo(this.startT);
        const y = new Date(from).getUTCFullYear();
        if (!lists.has(y)) lists.set(y, await catalog(y));
        const file = [...lists.values()]
            .flat()
            .filter((f) => f.stamp < back && stampT(f.stamp) >= from)
            .sort((a, b) => (a.stamp < b.stamp ? -1 : 1))
            .pop();
        if (file && !this.stamps.includes(file.stamp)) await this.get(file);
        else this.none.add(back);
    }

    /** Fetch and keep one map. */
    async get(file) {
        const at = `/dodsC/${file.path}`;
        const part = `[0][${BOX.j0}:${BOX.j1}][${BOX.i0}:${BOX.i1}]`;
        const das = await this.text(`${at}.das`);
        const map = parseMap(await this.text(`${at}.ascii?UCUR${part},VCUR${part}`), das);
        if (this.stopped) return;
        const body = JSON.stringify({t: stampT(file.stamp), ...map});
        await writeFileAtomic(path.join(this.dir, `${file.stamp}.json`), body);
        this.stamps = [...this.stamps, file.stamp].sort();
    }

    /** A document as text; null for a 404 when maybe. Throws otherwise. */
    async text(url, maybe) {
        const ac = new AbortController();
        this.abort = ac;
        let late = false;
        // A plain timer, not AbortSignal.timeout: see lib/cyca-feed.js.
        const timer = setTimeout(() => {
            late = true;
            ac.abort();
        }, TIMEOUT_MS);
        try {
            const res = await this.fetch(BASE + url, {signal: ac.signal});
            if (maybe && res.status === 404) return null;
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const s = await res.text();
            if (s.length > MAX_BYTES) throw new Error('answer too long');
            return s;
        } catch (e) {
            throw late ? new Error('timeout') : e;
        } finally {
            clearTimeout(timer);
            this.abort = null;
        }
    }

    /**
     * For a review page of the race from fromT to toT (lib/export.js): {maps: [{f, t}], data:
     * {f: map}}, those the Chart shows at some time of it. The ones not held yet are fetched
     * first, for at most waitMs; offline, those held are used. Speeds to 0.01 m/s, for size.
     */
    async forExport(startT, fromT, toT, waitMs = 60e3) {
        let timer = null;
        const late = new Promise((resolve) => (timer = setTimeout(resolve, waitMs)));
        await Promise.race([this.busy, late]); // one under way may be for another start
        this.want(startT);
        await Promise.race([this.busy, late]);
        clearTimeout(timer);
        const held = this.summary().maps;
        const used = new Set();
        for (let t = fromT; t < toT; t += 3600e3) used.add(CUR.pick(held, t));
        used.add(CUR.pick(held, toT));
        const out = {maps: [], data: {}};
        for (const m of held.filter((x) => used.has(x))) {
            try {
                const map = JSON.parse(await fsp.readFile(path.join(this.dir, `${m.f}.json`), 'utf8'));
                const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);
                out.data[m.f] = {...map, u: map.u.map(r2), v: map.v.map(r2)};
                out.maps.push(m);
            } catch (e) {
                this.onError(e);
            }
        }
        return out;
    }

    /**
     * For the snapshot: the maps held, oldest first, and how the fetching goes. With a race,
     * from: the earliest that can be fetched (want()'s back), and none: the held ones with
     * nothing to fetch before them.
     */
    summary() {
        const s = {maps: this.stamps.map((f) => ({f, t: stampT(f)})), state: this.state, error: this.error};
        if (this.startT !== null) Object.assign(s, {from: backTo(this.startT), none: [...this.none]});
        return s;
    }

    /** The path of a held map by its stamp, or null. */
    mapPath(stamp) {
        return this.stamps.includes(stamp) ? path.join(this.dir, `${stamp}.json`) : null;
    }
}

module.exports = {Current, listOf, parseMap, LOOK_EVERY_MS, MAX_MAPS};
