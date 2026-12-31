'use strict';
/*
 * Weather radar images from the Bureau of Meteorology's anonymous FTP service, for the
 * Chart (decided 2026-12-19: the radars are picked on Setup, Weather; none by default, so
 * nothing is fetched until then).
 *
 * Checked 2026-12-19 against ftp.bom.gov.au:
 *  - /anon/gen/radar holds each radar's recent frames as transparent PNGs, 512 x 512, named
 *    IDR<id><r>.T.<YYYYMMDDHHMM>.png: <id> the radar id, at least two digits (IDR023,
 *    IDR713, IDR1063), <r> the range, 1 to 4 for 512, 256, 128 and 64 km, the time UTC (as
 *    printed on the image). A new frame about every 5 minutes; about 20 are kept there.
 *  - /anon/gen/radar_transparencies/<product>.range.png: rings centred on pixel 256 at 100
 *    and 200 px for 200 and 400 km (r 1), 100 and 200 km (r 2), 50 and 100 km (r 3), and
 *    every 80 px for 20 km (r 4). So an image spans twice its range, the radar at pixel
 *    256, range / 256 km a pixel (public/radar.js places it).
 *  - the sites and their coverage: lib/radar-shapes.js.
 *
 * Terms: the Bureau's copyright notice (bom.gov.au/copyright, read 2026-12-19) allows its
 * content for personal use, or use within your organisation, and not to be supplied to
 * others; radar images "may be subject to a data licence agreement". So the images are
 * fetched only for radars the user picks, kept only an hour, served only to this server's
 * own webapp, and never put in an exported review page.
 *
 * Images are fetched only while a webapp is showing them (want(), from the snapshot poll of a
 * visible Chart with View, Radar ticked, near now): with no browser looking, no downloads.
 *
 * Files in the plugin data dir: radar.json (the picks), radar-sites.json (the site list),
 * radar/ (the frames). Every write is atomic; a frame that fails to arrive is skipped.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const ftp = require('./ftp');
const {JsonStore, writeFileAtomic} = require('./persist');
const {parseSites} = require('./radar-shapes');

const RANGES_KM = {512: 1, 256: 2, 128: 3, 64: 4};
const DEFAULT_RANGE_KM = 128; // the Bureau's own default view
const MAX_SITES = 8;
// Frames held are kept as long as the track history (opts.keepMs, the historyHours setting),
// to show when the Chart's time is moved back (decided 2026-12-20); never fetched for a past
// time. A radar whose newest frame is older than LIVE_MS is not sending: none fetched.
const KEEP_MS = 3600e3; // the default for opts.keepMs
const LIVE_MS = 3600e3;
// The snapshot lists a radar's frames this near the time shown (public/radar.js frameAt
// picks one): small, as it goes out on every poll.
const LIST_BEFORE_MS = 15 * 60e3;
const LIST_AFTER_MS = 5 * 60e3;
const FRAME_EVERY_MS = 5 * 60e3;
const DUE_SLACK_MS = 60e3; // a frame is listed a little after its time
const MIN_POLL_MS = 60e3;
const MAX_POLL_MS = 6 * 60e3;
const MAX_BACKOFF_MS = 15 * 60e3;
// Images are fetched only while a webapp shows them (decided 2026-12-19: no browser looking,
// no downloads): it says so on each snapshot poll (every 5 s, backing off to 30 s while the
// server is unreachable), and that holds this long.
const WANT_HOLD_MS = 2 * 60e3;
const RADAR_DIR = '/anon/gen/radar';
const SPATIAL_DIR = '/anon/home/adfd/spatial';
const FRAME_RE = /^(IDR\d{3,4})\.T\.(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)\.png$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The product code for a radar at a range: IDR713 for Sydney (71) at 128 km. */
function productOf(id, rangeKm) {
    return `IDR${String(id).padStart(2, '0')}${RANGES_KM[rangeKm]}`;
}

/** {product, t} from a frame file name, or null. */
function parseFrame(name) {
    const m = FRAME_RE.exec(name);
    if (!m) return null;
    const t = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]);
    return Number.isFinite(t) ? {product: m[1], t} : null;
}

/**
 * {sites: [radar id]}, or null. The range is each webapp's own choice, above its Chart
 * (decided 2026-12-20, in place of a setting here): a rangeKm saved before then is ignored.
 */
function validSettings(v) {
    if (!v || typeof v !== 'object') return null;
    if (!Array.isArray(v.sites) || v.sites.length > MAX_SITES) return null;
    if (!v.sites.every((id) => Number.isInteger(id) && id > 0 && id <= 999)) return null;
    return {sites: [...new Set(v.sites)]};
}

/** A range a webapp shows ('radar=<km>' on its snapshot poll), or null. */
function parseRange(v) {
    const km = Number(v);
    return km in RANGES_KM ? km : null;
}

class Radar {
    /**
     * opts: dataDir, host and port of the FTP service, connect (ftp.withSession, a test seam),
     * clock (wall time: the frames carry real times), keepMs (how long frames are kept),
     * onError.
     */
    constructor(opts) {
        this.keepMs = opts.keepMs > 0 ? opts.keepMs : KEEP_MS;
        this.dataDir = opts.dataDir;
        this.dir = path.join(opts.dataDir, 'radar');
        this.server = {host: opts.host || 'ftp.bom.gov.au', port: opts.port || 21, timeoutMs: opts.timeoutMs};
        this.withSession = opts.connect || ftp.withSession;
        this.clock = opts.clock || Date.now;
        this.onError = opts.onError || (() => {});
        this.store = new JsonStore(opts.dataDir, 'radar.json', this.onError);
        this.sitesStore = new JsonStore(opts.dataDir, 'radar-sites.json', this.onError);
        this.settings = validSettings(this.store.load(null)) || {sites: []};
        const cached = this.sitesStore.load(null);
        this.sites = cached && Array.isArray(cached.sites) ? cached.sites : [];
        this.sitesAt = cached && Number.isFinite(cached.at) ? cached.at : null;
        this.sitesError = null;
        this.sitesTried = false;
        this.sitesBusy = null;
        this.frames = new Map(); // product -> [{t, file}] sorted by t
        this.missing = new Set(); // products the service listed no frames for
        this.visited = new Set(); // products looked for since they were first shown (waiting())
        this.status = {state: 'idle', error: null, okT: null, nextT: null};
        this.v = 1; // bumped when the picks or the site list change
        this.gen = 0; // bumped on every change of picks, so a poll in flight stops
        this.timer = null;
        this.polling = false;
        this.failures = 0;
        this.wantT = new Map(); // range km -> when a webapp last said it shows its images
        this.stopped = false;
    }

    start() {
        try {
            fs.mkdirSync(this.dir, {recursive: true});
            for (const f of fs.readdirSync(this.dir)) {
                const p = parseFrame(f);
                if (p) this.addFrame(p.product, {t: p.t, file: f});
                else if (f.endsWith('.tmp')) fs.rmSync(path.join(this.dir, f), {force: true});
            }
        } catch (e) {
            this.onError(e);
        }
        this.prune();
        this.schedule(0);
    }

    stop() {
        this.stopped = true;
        this.gen++;
        clearTimeout(this.timer);
    }

    /** The products to fetch: each picked radar at each range some webapp shows. */
    products() {
        const out = [];
        for (const km of this.wantedRanges()) for (const id of this.settings.sites) out.push(productOf(id, km));
        return out;
    }

    addFrame(product, f) {
        const list = this.frames.get(product) || [];
        if (list.some((x) => x.file === f.file)) return;
        list.push(f);
        list.sort((a, b) => a.t - b.t);
        this.frames.set(product, list);
    }

    /** Pick radars; resolves {ok} or {ok: false, error}. */
    async set(value) {
        const s = validSettings(value);
        if (!s) return {ok: false, error: `value must be {sites: [radar id], at most ${MAX_SITES}}`};
        this.settings = s;
        this.v++;
        this.gen++;
        this.failures = 0;
        this.missing.clear();
        this.visited.clear();
        await this.store.save(s);
        this.prune();
        this.schedule(0);
        return {ok: true};
    }

    /** Read the site list from the service (one read at a time); resolves {ok} or {ok: false, error}. */
    refreshSites() {
        if (this.sitesBusy) return this.sitesBusy;
        this.sitesTried = true;
        this.sitesBusy = this.withSession({...this.server, maxBytes: 8 * 1024 * 1024}, async (s) => {
            await s.cwd(SPATIAL_DIR);
            const dbf = await s.get('IDR00006.dbf');
            const shp = await s.get('IDR00006.shp');
            return parseSites(dbf, shp);
        })
            .then(async (sites) => {
                if (!sites.length) throw new Error('no radar sites in the list');
                this.sites = sites;
                this.sitesAt = this.clock();
                this.sitesError = null;
                this.v++;
                await this.sitesStore.save({at: this.sitesAt, sites});
                return {ok: true};
            })
            .catch((e) => {
                this.sitesError = (e && e.message) || String(e);
                this.v++;
                return {ok: false, error: this.sitesError};
            })
            .finally(() => {
                this.sitesBusy = null;
            });
        return this.sitesBusy;
    }

    /** A webapp shows the images at range km now: fetch while this keeps coming. */
    want(km = DEFAULT_RANGE_KM) {
        if (!(km in RANGES_KM)) return;
        const fresh = !this.wantedRanges().includes(km);
        const idle = !this.timer && !this.polling;
        this.wantT.set(km, this.clock());
        if (fresh || idle) for (const id of this.settings.sites) this.visited.delete(productOf(id, km));
        if (this.stopped || this.polling || !(idle || fresh)) return;
        // Back after a pause, or a range newly shown: the frames due by now at once, a past
        // failure forgotten.
        this.failures = 0;
        this.schedule(Math.max(0, Math.min(MAX_POLL_MS, this.dueT() - this.clock())));
    }

    /** The ranges some webapp shows now. */
    wantedRanges() {
        const now = this.clock();
        return [...this.wantT]
            .filter(([, t]) => now - t <= WANT_HOLD_MS)
            .map(([km]) => km)
            .sort((a, b) => a - b);
    }

    wanted() {
        return this.wantedRanges().length > 0;
    }

    schedule(delay) {
        clearTimeout(this.timer);
        this.timer = null;
        if (this.stopped || !this.settings.sites.length || !this.wanted()) {
            this.status = {...this.status, state: 'idle', nextT: null};
            return;
        }
        this.status.nextT = this.clock() + delay;
        this.timer = setTimeout(() => this.poll(), delay);
        this.timer.unref?.();
    }

    /** When the next frame is due: a little after the newest held plus 5 minutes, within limits. */
    nextDelay() {
        if (this.failures) return Math.min(MAX_BACKOFF_MS, MIN_POLL_MS * 2 ** (this.failures - 1));
        return Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, this.dueT() - this.clock()));
    }

    /** When the first picked radar's next frame is due (-Infinity with none held). */
    dueT() {
        let due = Infinity;
        for (const p of this.products()) {
            const list = this.frames.get(p);
            const newest = list && list.length ? list[list.length - 1].t : -Infinity;
            due = Math.min(due, newest + FRAME_EVERY_MS + DUE_SLACK_MS);
        }
        return due;
    }

    /** One visit to the service: each picked radar's newest frame, when not held. */
    async poll() {
        if (this.polling || this.stopped) return;
        const gen = this.gen;
        const want = this.products();
        if (!want.length || !this.wanted()) return this.schedule(0); // idle: nobody looking
        this.polling = true;
        this.status.state = 'fetching';
        try {
            await this.withSession(this.server, async (s) => {
                await s.cwd(RADAR_DIR);
                for (const product of want) {
                    if (gen !== this.gen || this.stopped) return;
                    const names = (await s.list(`${product}.T.*`))
                        .map((n) => ({n, p: parseFrame(n)}))
                        .filter((x) => x.p && x.p.product === product)
                        .sort((a, b) => a.p.t - b.p.t);
                    if (!names.length) {
                        this.missing.add(product);
                        this.visited.add(product);
                        continue;
                    }
                    this.missing.delete(product);
                    const newest = names[names.length - 1];
                    const held = this.frames.get(product) || [];
                    // Held already, or that radar is not sending.
                    if (held.some((f) => f.file === newest.n) || newest.p.t < this.clock() - LIVE_MS) {
                        this.visited.add(product);
                        continue;
                    }
                    const buf = await s.get(newest.n);
                    this.visited.add(product);
                    if (buf.length < PNG_SIG.length || !buf.subarray(0, PNG_SIG.length).equals(PNG_SIG)) {
                        this.onError(new Error(`${newest.n} is not a PNG`));
                        continue;
                    }
                    await writeFileAtomic(path.join(this.dir, newest.n), buf);
                    if (gen === this.gen) this.addFrame(product, {t: newest.p.t, file: newest.n});
                }
            });
            this.failures = 0;
            this.status = {state: 'ok', error: null, okT: this.clock(), nextT: null};
        } catch (e) {
            this.failures++;
            this.status = {...this.status, state: 'error', error: (e && e.message) || String(e)};
        } finally {
            this.polling = false;
        }
        this.prune();
        // Picks changed, or another range shown, while in flight: go again for them now.
        const more = !this.failures && this.products().some((p) => !want.includes(p) && !this.visited.has(p));
        this.schedule(gen !== this.gen || more ? 0 : this.nextDelay());
    }

    /**
     * The images on their way, for the Chart to say so: {range km: [radar id]}, the ranges
     * shown whose radars have no current frame and have not been looked for yet. One the
     * service has none for is not waited for.
     */
    waiting() {
        const out = {};
        const oldest = this.clock() - LIST_BEFORE_MS;
        for (const km of this.wantedRanges()) {
            const ids = this.settings.sites.filter((id) => {
                const p = productOf(id, km);
                const list = this.frames.get(p);
                return !this.visited.has(p) && !(list && list[list.length - 1].t >= oldest);
            });
            if (ids.length) out[km] = ids;
        }
        return out;
    }

    /** Drop frames of radars no longer picked, and those over an hour older than their newest. */
    /** Frames older than keepMs go, from disk too; of every product, picked or not. */
    prune() {
        const oldest = this.clock() - this.keepMs;
        for (const [product, list] of this.frames) {
            const gone = list.filter((f) => f.t < oldest);
            if (!gone.length) continue;
            const left = list.filter((f) => !gone.includes(f));
            if (left.length) this.frames.set(product, left);
            else this.frames.delete(product);
            for (const f of gone) fsp.rm(path.join(this.dir, f.file), {force: true}).catch((e) => this.onError(e));
        }
    }

    /**
     * The picks and their frames near time at (default now), for the snapshot: small, as it
     * goes out every poll. frames: {radar id: {range km: [{t, file}]}}, every range held.
     */
    summary(at = this.clock()) {
        const frames = {};
        for (const id of this.settings.sites)
            for (const km of Object.keys(RANGES_KM).map(Number)) {
                const list = (this.frames.get(productOf(id, km)) || []).filter(
                    (f) => f.t >= at - LIST_BEFORE_MS && f.t <= at + LIST_AFTER_MS
                );
                if (list.length) (frames[id] = frames[id] || {})[km] = list.map((f) => ({t: f.t, file: f.file}));
            }
        return {
            v: this.v,
            sites: this.settings.sites,
            ranges: Object.keys(RANGES_KM).map(Number),
            frames,
            waiting: this.waiting(),
            error: this.failures ? this.status.error : null
        };
    }

    /** Everything for Setup, Weather and the Chart: the list (no coverage) and the picks' coverage. */
    toJSON() {
        const picked = new Set(this.settings.sites);
        const coverage = {};
        for (const s of this.sites) if (picked.has(s.id)) coverage[s.id] = s.coverage;
        return {
            ...this.summary(),
            maxSites: MAX_SITES,
            list: this.sites.map(({coverage: c, ...s}) => s),
            coverage,
            sitesAt: this.sitesAt,
            sitesError: this.sitesError,
            sitesBusy: !!this.sitesBusy,
            // For each picked radar, the ranges shown that the service has no images at.
            missing: Object.fromEntries(
                this.settings.sites
                    .map((id) => [id, this.wantedRanges().filter((km) => this.missing.has(productOf(id, km)))])
                    .filter(([, l]) => l.length)
            ),
            wanted: this.wantedRanges(),
            status: this.status
        };
    }

    /** The path of a held frame by its file name, or null. */
    framePath(file) {
        const p = typeof file === 'string' ? parseFrame(file) : null;
        const list = p && this.frames.get(p.product);
        return list && list.some((f) => f.file === file) ? path.join(this.dir, file) : null;
    }
}

module.exports = {
    Radar,
    productOf,
    parseFrame,
    parseRange,
    validSettings,
    RANGES_KM,
    DEFAULT_RANGE_KM,
    MAX_SITES,
    KEEP_MS,
    WANT_HOLD_MS
};
