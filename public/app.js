'use strict';
/* global UNITS, GEO, DERIVE, DRAW, RADAR */
/*
 * Nemesis Delta webapp core: data, time window, selection and the common controls.
 * Plain JS, no framework. The tabs (tab-*.js) register a render(view) function in ND.tabs.
 *
 * Data: polls the plugin's REST snapshot (names, nemesis, TCFs, waypoint, start time,
 * TCF VMG period, our state now) and track history (reports per boat plus our own
 * track). One poll in flight at a time, each request with a timeout; failures back off
 * exponentially and the last good data stays on screen marked stale. Tracks are fetched
 * incrementally (after, the rev of the last answer: what the plugin got since, however old)
 * and in full every 10 minutes or when the window changes. Nothing is polled while the page
 * is hidden. A server restart is just another failure.
 *
 * Time: live by default; the Time popup can look back through the server's history
 * (toT), holding more than is shown so that the slider rarely waits. All derivations come from public/derive.js, in SI; units convert only here.
 * TODO: WebSocket stream for lower latency, with this poll as the resync path.
 */

// eslint-disable-next-line no-unused-vars
const ND = (() => {
    // Reads: the plugin's routes on the Signal K API mount, which ordinary (non-admin)
    // accounts can read when security is on. Writes: Signal K PUT handlers.
    const API = '/signalk/v1/api/nemesis';
    const DIV = 'div:'; // Show value prefix: a division from the CYCA results
    const PUT_BASE = '/signalk/v1/api/vessels/self/navigation/racing/nemesis/';
    const LOGIN_URL = '/admin/#/login';
    // ?poll=<ms> overrides the interval (used by browser tests; floor of 200 ms).
    const POLL_MS = Math.max(200, Number(new URLSearchParams(location.search).get('poll')) || 15000);
    // While polls fail, or radar or satellite images are being fetched for this page.
    const SOON_MS = Math.min(POLL_MS, 5000);
    const TIMEOUT_MS = 8000;
    const MAX_BACKOFF_MS = 30000;
    const RESYNC_MS = 10 * 60e3; // full tracks refetch: old history as the plugin has thinned it
    const US_GAP_MS = 60e3; // our state counts as "at" a time if sampled within this
    const TRACKER_GAP_MS = 11 * 60e3; // or dead-reckoned this far from one of our tracker fixes
    // Looking back, tracks are held this far either side of the time shown, so that the slider
    // moves without asking the server; fetched again around it within EDGE_MS of their end.
    const MARGIN_MS = 3 * 3600e3;
    const EDGE_MS = 3600e3;
    const LATE_MS = 30 * 60e3; // a tracker fix can come this late: the last part is refetched
    const STEP_MS = 10 * 60e3; // the Time popup's back and forward buttons
    const HOLD_AFTER_MS = 400; // held this long they repeat,
    const HOLD_EVERY_MS = 150; // this often: about an hour of the race a second
    // Show = Sailing: AIS ship types kept (36 Sailing; signalk-schema design.json; 37 Pleasure
    // is hidden: decided 2026-10-16)
    // and the speed below which a boat counts as moored.
    const SAILING_TYPES = new Set([36]);
    const MOORED_SOG_MS = (0.5 * 1852) / 3600;
    const PREFS_KEY = 'nd_prefs';
    const OWN_ID = 'self';

    const $ = (id) => document.getElementById(id);

    // An exported review page (static-source.js loaded with baked data): no live data, no
    // Setup, its settings from the export and changes kept in memory only.
    const REVIEW = !!window.ND_STATIC_SOURCE;

    const prefs = Object.assign(
        {
            tab: 'boats',
            boatsDelta: false, // Boats VMG column: theirs minus ours (see tab-boats.js)
            up: 'waypoint',
            periodMin: 60,
            staleMin: 30,
            show: 'nemeses',
            sortBoats: null, // {g, i}: see sortSpec
            sortTcf: null,
            boatsChart: 0, // Boats chart layout: 0 normal, then (see tab-boats.js) wide, wide and tall
            boatsWide: 'vmg', // the column shown wide
            tcfChart: 0, // TCF chart layout: 0 normal, 1 charts wide, 2 wide and tall (tab-tcf.js)
            base: 'white',
            ladder: true, // Chart wind ladder
            courseLine: true, // Chart course
            rangeRings: false, // Chart: range circles round us (View, Range circles)
            edges: true, // Chart: pale edges on the wind ladder, range circles and current arrows (View, Contrast)
            vecTcf: true, // Chart: COG indicator lines and relative performance halos TCF corrected (View, TCF)
            cogLines: false, // Chart: each boat's SOG/COG line ahead (View, COG indicator)
            names: false, // Chart: names beside the hulls, and other labels (View, Labels)
            initials: false, // Chart: their initials instead (View, Initials); never with names
            relPerf: true, // Chart: a halo per boat, green gaining on us on corrected time, red losing, now (View)
            relPerfAvg: true, // Chart: the same averaged over the period; with relPerf, now as a ring on it (View)
            radar: true, // Chart: the radars picked on Setup, Weather, and their images near now (View, Radar)
            chartLimits: true // Boats and Race: cap strip chart ranges (DRAW.LEAD_NM_PER_H, DRAW.SPEED_SPAN_KN)
        },
        REVIEW ? window.ND_STATIC_SOURCE.data.prefs || {} : loadPrefs()
    );
    if (REVIEW && ['course', 'cyca', 'radar', 'data', 'about'].includes(prefs.tab)) prefs.tab = 'boats';
    // The Mode menu went (2026-12-06): Relative carries over as the Boats VMG column's delta.
    if (prefs.mode !== undefined) {
        if (prefs.mode === 'rel') prefs.boatsDelta = true;
        delete prefs.mode;
    }
    // A stored Show value not offered (e.g. 'nemesi', the old misspelling) is ignored.
    if (
        !['nemeses', 'sailing', 'all', 'inrange', 'race', 'none'].includes(prefs.show) &&
        !String(prefs.show).startsWith(DIV)
    )
        prefs.show = 'nemeses';
    if (typeof prefs.ladder !== 'boolean') prefs.ladder = true;
    if (typeof prefs.courseLine !== 'boolean') prefs.courseLine = true;
    if (typeof prefs.rangeRings !== 'boolean') prefs.rangeRings = false;
    if (typeof prefs.edges !== 'boolean') prefs.edges = true;
    if (typeof prefs.cogLines !== 'boolean') prefs.cogLines = true;
    if (typeof prefs.names !== 'boolean') prefs.names = false;
    if (typeof prefs.initials !== 'boolean' || prefs.names) prefs.initials = false;
    if (typeof prefs.radar !== 'boolean') prefs.radar = true;
    if (typeof prefs.satellite !== 'boolean') prefs.satellite = false;
    if (typeof prefs.current !== 'boolean') prefs.current = false;
    // The radar range shown (km from each radar): each screen's own choice.
    if (![64, 128, 256, 512].includes(prefs.radarRange)) prefs.radarRange = 128;
    // The satellite product shown (lib/satellite.js PRODUCTS): each screen's own choice.
    if (typeof prefs.satProduct !== 'string' || !/^IDE\d{5}$/.test(prefs.satProduct)) prefs.satProduct = 'IDE00431';
    for (const k of ['vecTails', 'velTcf', 'velWind']) delete prefs[k]; // the Vectors tab went (2026-12-29)
    // Up 'course' used to mean our COG (now 'cog'); 'course' is now the course of marks.
    if (!prefs.upV) {
        if (prefs.up === 'course') prefs.up = 'cog';
        prefs.upV = 2;
    }
    /*
     * Up is kept per tab (decided 2026-12-06): Boats and Chart each remember their
     * own; prefs.up is the shown tab's (or the last one's, on a tab that does not use Up).
     * An older single Up carries over to both.
     */
    const UP_TABS = ['boats', 'geo'];
    if (!prefs.upBy || typeof prefs.upBy !== 'object') prefs.upBy = {};
    delete prefs.upBy.vectors;
    for (const t of UP_TABS) if (typeof prefs.upBy[t] !== 'string') prefs.upBy[t] = prefs.up;
    if (UP_TABS.includes(prefs.tab)) prefs.up = prefs.upBy[prefs.tab];

    const M = {
        snap: null, // last good snapshot
        fetchedAt: 0, // wall time it arrived
        boats: new Map(), // id -> reports [{t, lat, lon, cogRad, sogMs}] sorted by t
        us: [], // our own samples, sorted by t
        rev: null, // the plugin's mark of what the held tracks have (for incremental fetches)
        tracksKey: '', // which window the held tracks describe
        tracksAt: 0, // wall time of the last full tracks fetch
        from: 0, // looking back: the held tracks cover from to to, more than the window shown
        to: 0,
        liveAt: 0, // and live then was this
        filled: null, // the plugin's backfill count at the last snapshot
        marksKey: null, // the course and start the held tracks' marks (mk) are of
        viewT: null // null = live; else the time being looked at (epoch ms)
    };

    let lastOkAt = 0;
    let failures = 0;
    let pollTimer = null;
    let inFlight = false;
    let needSnap = true; // the next poll reads the snapshot, not only tracks for a slider
    let again = false; // a poll was asked for while one was in flight
    let authNeeded = false;
    let sel = null; // selected boat id (highlight + popup), shared by all tabs
    let selT = null; // the time of the report its popup shows, ringed on the Chart; null with none open
    // The boats selected since the selection was last cleared, sel among them: the Chart keeps
    // the track of each (Greg, 2026-12-28).
    const picked = new Set();
    // Optimistic edits not yet confirmed: re-applied over every snapshot so a poll that
    // started before the PUT can't flicker them back.
    const pendingNemesis = new Map();
    const pendingTcf = new Map();
    const pendingMark = new Map(); // id -> {mark, t, on} set by hand, or null (Auto), until the PUT completes
    const tabs = {};

    /* ---------- prefs (per-viewer convenience only; the server holds real state) ---------- */
    function loadPrefs() {
        try {
            return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
        } catch (e) {
            return {};
        }
    }
    function savePrefs() {
        if (REVIEW) return; // a review page shares the browser's storage with others: keep out
        try {
            localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
        } catch (e) {
            /* private mode etc. */
        }
    }

    /*
     * Sorting by column heading. A table's columns are groups of sort keys (groups[g] =
     * [{key, dir}], dir 1 ascending, -1 descending as the key's natural order). Clicking a
     * heading steps through its keys in their natural order, then each again reversed;
     * clicking another heading starts that one. A group may instead be {steps: [{key, dir}]},
     * stepped through exactly as listed. prefs[prefKey] = {g, i}.
     */
    const sortSteps = (grp) => (grp.steps ? grp.steps : [...grp, ...grp.map((k) => ({...k, dir: -k.dir}))]);
    function sortSpec(prefKey, groups, def) {
        const st = prefs[prefKey];
        const g = st && groups[st.g] ? st.g : def;
        const steps = sortSteps(groups[g]);
        const n = steps.length;
        const i = st && st.g === g && Number.isInteger(st.i) ? ((st.i % n) + n) % n : 0;
        return {g, key: steps[i].key, dir: steps[i].dir};
    }
    function clickSort(prefKey, groups, def, g) {
        const cur = sortSpec(prefKey, groups, def);
        const st = prefs[prefKey];
        const i = cur.g === g && st && st.g === g ? (st.i || 0) + 1 : 0;
        prefs[prefKey] = {g, i: i % sortSteps(groups[g]).length};
        if (sortHooks[prefKey]) sortHooks[prefKey](sortSpec(prefKey, groups, def));
        savePrefs();
        render(true);
    }
    // Called with the new spec after a heading is clicked (before saving): see tab-boats.js.
    const sortHooks = {};
    /*
     * Boats by name: those with a name before those known only by number (an AIS boat not
     * yet named shows its MMSI), whichever way; then A-Z (dir 1) or Z-A (dir -1).
     */
    const isNamed = (b) => !!b.name && b.name !== b.id && !/^\d+$/.test(b.name);
    function cmpNames(x, y, dir = 1) {
        const nx = isNamed(x);
        if (nx !== isNamed(y)) return nx ? -1 : 1;
        return dir * String(x.name || x.id).localeCompare(String(y.name || y.id));
    }
    /** The heading's sort marker: a triangle when it is the sort (up ascending, down descending). */
    function sortMark(spec, g) {
        return spec.g === g ? (spec.dir > 0 ? ' \u25B2' : ' \u25BC') : '';
    }

    /* ---------- time window ---------- */
    const staleMs = () => prefs.staleMin * 60e3;
    const tcfVmgMs = () => (M.snap && M.snap.tcfVmgMs > 0 ? M.snap.tcfVmgMs : 600e3);
    const periodMs = () => prefs.periodMin * 60e3;
    // Tracks held cover the period plus enough before it to know who is current.
    // Fetch a little before the window, for the TCF tab's smoothed VMG at its oldest points.
    // The average halo covers the period up to a boat's newest report, itself up to the stale
    // time old: with less, 30 min averages all vanished once tracker fixes were 20 min old.
    const spanMs = () => periodMs() + staleMs() + Math.max(10 * 60e3, tcfVmgMs());
    function liveNow() {
        if (source.static) return M.snap ? M.snap.now : Date.now(); // a review page: the export time
        return M.snap ? M.snap.now + (Date.now() - M.fetchedAt) : Date.now();
    }
    function nowT() {
        return M.viewT != null ? M.viewT : liveNow();
    }

    /* ---------- networking ---------- */
    async function fetchJson(url, opts = {}) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
        try {
            const r = await fetch(url, {...opts, signal: ac.signal, cache: 'no-store'});
            if (!r.ok) {
                const e = new Error('HTTP ' + r.status);
                e.status = r.status;
                throw e;
            }
            return await r.json();
        } finally {
            clearTimeout(timer);
        }
    }

    /*
     * Where data comes from: the plugin over HTTP, or the data baked into an exported review
     * page (static-source.js: no live data, "now" is the export time, nemesis marks kept in
     * memory). get(path) is a read below the plugin's API; put(command, value) a Signal K PUT.
     */
    const source = window.ND_STATIC_SOURCE || {
        static: false,
        get: (path) => fetchJson(API + path),
        put: (command, value) =>
            fetchJson(PUT_BASE + command, {
                method: 'PUT',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({value})
            })
    };

    /** slide: for a time or period slider, which needs tracks, not a snapshot seconds newer. */
    async function poll(slide) {
        if (slide !== true) needSnap = true;
        if (inFlight) {
            again = true;
            return;
        }
        inFlight = true;
        const tracksOnly = !needSnap && !!M.snap && Date.now() - M.fetchedAt < POLL_MS;
        needSnap = false;
        try {
            if (!tracksOnly) await fetchSnapshot();
            await fetchTracks();
            lastOkAt = Date.now();
            failures = 0;
            authNeeded = false;
        } catch (e) {
            failures++;
            M.asked = null;
            authNeeded = e.status === 401 || e.status === 403;
        } finally {
            inFlight = false;
        }
        render();
        if (again) {
            again = false;
            pollSoon(!needSnap);
        } else schedule();
    }

    async function fetchSnapshot() {
        const asks = [
            radarWanted() ? 'radar=' + prefs.radarRange : null,
            satWanted(),
            pastAsk(),
            currentWanted(),
            currentWanted() && ND.curBack ? 'curback=' + ND.curBack : null
        ].filter(Boolean);
        const snap = await source.get('/snapshot' + (asks.length ? '?' + asks.join('&') : ''));
        // A backfill filled in history (a new nemesis): fetch the tracks in full now,
        // not at the next resync, as the incremental fetch only asks for newer reports.
        const filled = snap.cyca ? snap.cyca.filled : null;
        if (filled != null && M.filled != null && filled !== M.filled) M.tracksKey = '';
        M.filled = filled;
        // The course, start or a mark set by hand changed: every report's mark (mk) is of the old one.
        const marksKey = JSON.stringify([
            snap.course,
            snap.start,
            Object.entries(snap.nextMarks || {}).map(([id, n]) => [id, n.mark, n.t])
        ]);
        if (M.marksKey != null && marksKey !== M.marksKey) M.tracksKey = '';
        M.marksKey = marksKey;
        M.snap = applyPending(snap);
        M.asked = asks;
        M.fetchedAt = Date.now();
        syncUpOptions();
        syncShowOptions();
    }

    /*
     * Whether this page is showing radar images now: the Chart in a visible tab, View, Radar
     * ticked, a radar picked, the time near now. The snapshot poll says so, and the server
     * fetches images only while some webapp does (lib/radar.js; decided 2026-12-19).
     */
    function radarWanted() {
        if (REVIEW || document.hidden || prefs.tab !== 'geo' || !prefs.radar) return false;
        const r = M.snap && M.snap.radar;
        return !!(r && r.sites.length) && liveNow() - nowT() <= RADAR.NEAR_NOW_MS;
    }

    /*
     * The time shown, when moved back and the Chart shows radar or satellite: the server then
     * gives the images it holds from then (never fetching any for a past time).
     */
    function pastAsk() {
        if (REVIEW || M.viewT == null || prefs.tab !== 'geo' || !(prefs.radar || prefs.satellite)) return null;
        return 'at=' + Math.round(M.viewT);
    }

    /*
     * The satellite part this page shows now, as 'sat=west,south,east,north,degrees a pixel'
     * (the Chart works it out: tab-geo.js renderSat), or null: as radarWanted.
     */
    function satWanted() {
        if (REVIEW || document.hidden || prefs.tab !== 'geo' || !prefs.satellite) return null;
        const w = ND.sat && ND.sat.want;
        return w ? 'sat=' + w : null;
    }

    /** Whether this page is showing ocean currents, whatever the time shown: 'cur=1' or null. */
    const currentWanted = () => (!REVIEW && !document.hidden && prefs.tab === 'geo' && prefs.current ? 'cur=1' : null);
    /** The first current map is on its way: ask again soon. */
    const currentComing = () => currentWanted() && M.snap && M.snap.current && M.snap.current.state === 'fetching';

    function schedule() {
        clearTimeout(pollTimer);
        if (document.hidden) return; // nobody looking: polled again when shown
        const delay = failures
            ? Math.min(MAX_BACKOFF_MS, SOON_MS * 2 ** (failures - 1))
            : radarWanted() || satWanted() || currentComing()
              ? SOON_MS
              : POLL_MS;
        pollTimer = setTimeout(poll, delay);
    }

    function wantedKey() {
        const s = Math.ceil(spanMs() / 1000);
        return M.viewT != null ? `at:${M.viewT}:${s}` : `live:${s}`;
    }

    /** Whether the tracks held, looking back, include the whole window at the time shown. */
    const pastHeld = () =>
        M.viewT != null && M.tracksKey.startsWith('at:') && M.from <= M.viewT - spanMs() && M.viewT <= M.to;

    /** Whether to fetch them (again): not held, near their end with more beyond, or late fixes due. */
    function pastWanted() {
        if (!pastHeld()) return true;
        const before = M.viewT - spanMs() - M.from < EDGE_MS && M.from > earliestT(liveNow());
        const after = M.to - M.viewT < EDGE_MS && M.to < M.liveAt - 60e3; // (clocks may differ a little)
        return before || after || (M.viewT > M.liveAt - LATE_MS && Date.now() - M.tracksAt > 60e3);
    }

    async function fetchTracks() {
        const key = wantedKey();
        let spanS = Math.ceil(spanMs() / 1000);
        const live = liveNow();
        let q;
        if (M.viewT != null) {
            if (!pastWanted()) {
                M.tracksKey = key;
                return;
            }
            const to = Math.round(Math.min(M.viewT + MARGIN_MS, live));
            spanS = Math.ceil((to - M.viewT + spanMs() + MARGIN_MS) / 1000);
            q = `periodS=${spanS}&toT=${to}`;
        } else {
            if (source.static && key === M.tracksKey) return; // nor does a review page's data
            const have = key === M.tracksKey && M.rev && Date.now() - M.tracksAt <= RESYNC_MS;
            q = `periodS=${spanS}` + (have ? `&after=${encodeURIComponent(M.rev)}` : '');
        }
        const r = await source.get(`/tracks?${q}`);
        M.rev = r.rev || null;
        // Everything, asked for or not (the plugin restarted); else only what is new to us.
        if (!r.inc) {
            M.boats = new Map();
            M.us = [];
            M.tracksKey = key;
            M.tracksAt = Date.now();
            M.from = r.toT - spanS * 1000;
            M.to = r.toT;
            M.liveAt = live;
        }
        const whole = new Set(r.whole || []);
        for (const [id, reps] of Object.entries(r.boats || {})) {
            M.boats.set(id, whole.has(id) ? reps : mergeSeries(M.boats.get(id) || [], reps));
        }
        M.us = mergeSeries(M.us, (r.own || []).concat(r.ownAtReports || []));
        // Keep memory bounded to the window.
        const from = r.toT - spanS * 1000;
        for (const [id, reps] of M.boats) {
            const k = reps.findIndex((x) => x.t >= from);
            if (k < 0) M.boats.delete(id);
            else if (k > 0) reps.splice(0, k);
        }
        const k = M.us.findIndex((x) => x.t >= from);
        if (k > 0) M.us.splice(0, k);
        else if (k < 0) M.us = [];
        // The window may have changed while this was in flight (slider moved): ask again, unless
        // this holds it too. This answer is used either way, as nearer than what was held: thrown
        // away, nothing was redrawn while a finger kept the slider moving (2026-12-28).
        if (key === wantedKey()) return;
        if (pastHeld()) M.tracksKey = wantedKey();
        else again = true;
    }

    /** Merge items into a sorted series, a duplicate time replacing the older copy. */
    function mergeSeries(series, items) {
        if (!items.length) return series;
        const byT = new Map(series.map((x) => [x.t, x]));
        for (const x of items) byT.set(x.t, x);
        return [...byT.values()].sort((a, b) => a.t - b.t);
    }

    function applyPending(snap) {
        for (const b of snap.boats) {
            if (pendingNemesis.has(b.id)) b.nemesis = pendingNemesis.get(b.id);
            if (pendingTcf.has(b.id)) b.tcf = pendingTcf.get(b.id);
        }
        if (pendingTcf.has(OWN_ID)) snap.tcfUs = pendingTcf.get(OWN_ID);
        for (const [id, n] of pendingMark) {
            snap.nextMarks = {...snap.nextMarks};
            if (n) snap.nextMarks[id] = n;
            else delete snap.nextMarks[id];
        }
        return snap;
    }

    /** Signal K PUT: body {value}; the reply's statusCode is the outcome. */
    function put(command, value) {
        return source.put(command, value);
    }

    function noteWriteError(e) {
        if (e.status === 401 || e.status === 403) authNeeded = true;
    }

    async function toggleNemesis(id) {
        const b = M.snap && M.snap.boats.find((x) => x.id === id);
        if (!b) return;
        const want = !b.nemesis;
        pendingNemesis.set(id, want);
        applyPending(M.snap);
        render();
        try {
            await put('setNemesis', {id, nemesis: want});
        } catch (e) {
            noteWriteError(e);
            // Revert locally; the next poll is authoritative.
            const cur = M.snap && M.snap.boats.find((x) => x.id === id);
            if (cur && pendingNemesis.get(id) === want) cur.nemesis = !want;
        } finally {
            if (pendingNemesis.get(id) === want) pendingNemesis.delete(id);
            render();
        }
    }

    async function setTcf(id, tcf) {
        pendingTcf.set(id, tcf);
        if (M.snap) applyPending(M.snap);
        render(true);
        try {
            await put('setTcf', {id, tcf});
        } catch (e) {
            noteWriteError(e);
        } finally {
            if (pendingTcf.get(id) === tcf) pendingTcf.delete(id);
            poll();
        }
    }

    /**
     * Set a boat's next mark by hand (mark: index into the snapshot's course), or back to
     * automatic (null). Resolves to an error message or null.
     */
    async function setNextMark(id, mark) {
        const s = M.snap;
        if (!s) return 'no data yet';
        const latest = id === OWN_ID ? s.own : (s.boats.find((b) => b.id === id) || {}).latest;
        const n = mark === null || !latest ? null : {mark, t: latest.t, on: true};
        const before = s.nextMarks;
        pendingMark.set(id, n);
        applyPending(s);
        render(true);
        try {
            const r = await put('setNextMark', mark === null ? {id, mark} : {id, mark, name: s.course[mark].name});
            if (r && r.statusCode && r.statusCode !== 200) throw new Error(r.message || 'refused');
            return null;
        } catch (e) {
            noteWriteError(e);
            if (M.snap === s && pendingMark.get(id) === n) s.nextMarks = before;
            return e.status === 401 || e.status === 403 ? 'login needed' : e.message;
        } finally {
            if (pendingMark.get(id) === n) pendingMark.delete(id);
            render(true);
            poll();
        }
    }

    /** A boat's next mark set by hand, as the course's walk takes it ({k, t}), or null. */
    function markSetOf(s, id) {
        const n = s && s.nextMarks && s.nextMarks[id];
        const k = n ? DERIVE.foundIndex(s.course, n.mark) : null;
        return k == null ? null : {k, t: n.t};
    }

    /** iso: RFC 3339 start time override, or null to clear it. Resolves to an error message or null. */
    async function setStart(iso) {
        try {
            const r = await put('setStartTime', {startTime: iso});
            if (r && r.statusCode && r.statusCode !== 200) return r.message || 'refused';
            return null;
        } catch (e) {
            noteWriteError(e);
            return e.status === 401 || e.status === 403 ? 'login needed' : e.message;
        } finally {
            poll();
        }
    }

    /* ---------- the view: everything a tab needs for one render ---------- */
    /** Whether a boat is a sailing one as far as is known, moving or not (its colour). */
    const sailingType = (b) => !!(b.nemesis || b.configured) || b.shipType == null || SAILING_TYPES.has(b.shipType);

    /*
     * Show = Sailing: nemesis and configured boats always; others when in range, not
     * known to be a non sailing type (no type yet counts as sailing: Class B static data
     * comes only every few minutes) and moving at least MOORED_SOG_MS at the view time.
     */
    function isSailing(b) {
        if (b.nemesis || b.configured) return true;
        if (!b.cur) return false;
        if (!sailingType(b)) return false;
        return Number.isFinite(b.cur.sogMs) && b.cur.sogMs >= MOORED_SOG_MS;
    }

    function buildView() {
        const s = M.snap;
        const now = nowT();
        const live = M.viewT == null;
        const st = staleMs();
        const {frame, wp} = upChoice(s);
        // Each series' marks of the course, with single report spikes filtered (derive.js).
        const crs = courseOf(s);
        if (crs) {
            crs.pickSeries(M.us, markSetOf(s, OWN_ID));
            for (const [id, series] of M.boats) crs.pickSeries(series, markSetOf(s, id));
            // The plugin's finish times hold however long ago they were (lib/finishes.js).
            if (s) {
                // Our live state from the snapshot follows on from our series.
                const k = s.own ? DERIVE.indexAtOrBefore(M.us, s.own.t) : -1;
                if (k >= 0) crs.pickAfter(s.own, M.us[k], markSetOf(s, OWN_ID));
                if (s.own) crs.setFinished([s.own], s.ownFinishT);
                crs.setFinished(M.us, s.ownFinishT);
                for (const b of s.boats)
                    if (b.finishT != null && M.boats.has(b.id)) crs.setFinished(M.boats.get(b.id), b.finishT);
            }
        }
        let {upName} = upChoice(s);
        const ctx = {frame, wp, us: M.us, staleMs: st, usGapMs: US_GAP_MS};
        // Live, our current state is the snapshot's latest sample, and it ends our series too:
        // the fetched track keeps one sample per 30 s (and our state at each report, which
        // can be newer than the snapshot), so its last can differ, and a newest hull drawn
        // from it would sit off Up = COG.
        let usSeries = shownOf(M.us, now);
        if (live && s && s.own) {
            let k = usSeries.length;
            while (k > 0 && usSeries[k - 1].t >= s.own.t) k--;
            usSeries = usSeries.slice(0, k).concat([s.own]);
        }
        const usNow = live && s && s.own ? s.own : stateOrHeld(M.us, now, st, s && s.ownFinishT, s && s.ownFinishFix);
        if (frame === 'course') {
            // Our next mark, and any configured mark the server did not find (a gap in the course).
            if (wp && usNow)
                upName += wp.finished(usNow) ? ' (finished)' : ' \u2192 ' + (wp.marks[wp.mark(usNow)].name || '?');
            const missing = ((s && s.course) || []).filter((m) => !m.found).map((m) => m.name);
            if (missing.length) upName += ` (not found: ${missing.join(', ')})`;
        }
        const up = DERIVE.upDir(frame, usNow, wp);
        const all = [];
        all.push({
            id: OWN_ID,
            name: (s && s.ownName) || 'Us',
            isUs: true,
            nemesis: false,
            tcf: s ? s.tcfUs || 1 : 1,
            design: (s && s.ownDesign) || null,
            color: DRAW.US_COLOR,
            series: usSeries,
            cur: usNow,
            sailed: sailedAt(M.us, now, s && s.ownFinishT, s && s.ownFinishFix)
        });
        for (const b of s ? s.boats : []) {
            const series = shownOf(M.boats.get(b.id) || [], now);
            all.push({
                id: b.id,
                name: b.name || b.id,
                aisName: b.aisName && b.aisName !== b.name ? b.aisName : null, // configured name differs
                isUs: false,
                nemesis: b.nemesis,
                tcf: b.tcf || 1,
                configured: !!b.configured,
                division: b.division == null ? null : b.division,
                design: b.design || null,
                inRace: !!b.inRace,
                shipType: b.shipType == null ? null : b.shipType,
                color: DRAW.colorOf(
                    {division: b.division, sailing: b.inRace || sailingType(b)},
                    (s.divisions && s.divisions.list) || []
                ),
                series,
                cur: stateOrHeld(series, now, st, b.finishT, b.finishFix),
                sailed: sailedAt(series, now, b.finishT, b.finishFix),
                // At its finish, when its last report before it came earlier (a tracker
                // stops short of the line): the end of its charts.
                atFinish: atFinishOf(series, b, now)
            });
        }
        const visible = all.filter((b) => {
            if (b.isUs) return true; // our boat is always shown
            // A division from the CYCA results (snapshot boats[].division).
            if (prefs.show.startsWith(DIV)) return b.division === prefs.show.slice(DIV.length);
            switch (prefs.show) {
                case 'all':
                    return true;
                case 'inrange':
                    // AIS in range: an AIS report within the stale time (a tracker fix does not count).
                    return b.series.some((p) => !DRAW.isTracker(p) && now - p.t <= st);
                case 'race':
                    // Every boat known to be in the picked CYCA race, whatever its division.
                    return b.inRace;
                case 'sailing':
                    return isSailing(b);
                case 'none':
                    return false;
                default:
                    return b.nemesis;
            }
        });
        // Show = Nemeses: our drawn track only at the times of a shown nemesis's reports (and
        // our latest), not at every other boat's; the full track still goes into the maths.
        const usAll = all[0].series;
        if (prefs.show === 'nemeses') {
            const ts = new Set();
            for (const b of visible) if (!b.isUs) for (const r of b.series) ts.add(r.t);
            all[0].series = usAll.filter((u, j) => ts.has(u.t) || j === usAll.length - 1);
            all[0].atReports = true;
        }
        return {
            snap: s,
            now,
            live,
            staleMs: st,
            tcfVmgMs: tcfVmgMs(),
            periodMs: periodMs(),
            frame,
            wp,
            upName,
            ctx,
            usNow,
            // Up direction now (rad true); null when unknown (no waypoint, no own COG): north up.
            up,
            upRad: up == null ? 0 : up,
            // Our smoothed TWD now (rad true, where the wind comes from); null without wind.
            twd: DERIVE.frameDir('upwind', usNow),
            // The course from the Course tab, whatever Up is; null with none.
            course: courseOf(s),
            all,
            visible,
            sel,
            selT,
            picked,
            usSeries: usAll, // our whole track to now, whatever Show draws of it
            usAt
        };
    }

    /*
     * Our state at another boat's report time: a sample of ours within US_GAP_MS; or, where
     * our track is only our tracker fixes (src 'cyca', every 10 min: a gap the instruments
     * left), dead-reckoned from the latest fix before it along its COG at its SOG.
     */
    /*
     * A finished boat's state at t, after its finish, when it has no sample since (its log
     * or tracker stopped at or short of the line: trackers stop up to a mile out, before the
     * official time): its last sample, held however old, as at t, stopped and finished (DTF
     * 0). held and lastT mark it. Else null.
     */
    const isT = (v) => typeof v === 'number' && Number.isFinite(v);
    function heldAfterFinish(series, t, finishT, fix) {
        if (!isT(finishT) || t < finishT) return null;
        const k = DERIVE.indexAtOrBefore(series, t);
        // The latest sample held, else where the plugin says it finished (snapshot finishFix:
        // the window may start long after the finish).
        const p = k >= 0 && (!fix || series[k].t >= fix.t) ? series[k] : fix;
        if (!p || !isT(p.lat) || !isT(p.lon)) return null;
        const h = {...p, t, sogMs: 0, held: true, lastT: p.t};
        if (course) course.setFinished([h], finishT);
        return h;
    }
    function atFinishOf(series, b, now) {
        if (!isT(b.finishT) || b.finishT > now) return null;
        const k = DERIVE.indexAtOrBefore(series, b.finishT);
        if (k >= 0 && series[k].t === b.finishT) return null; // a report at the finish itself
        return heldAfterFinish(series, b.finishT, b.finishT, b.finishFix);
    }
    /*
     * Distance sailed since the start at t (m), from the plugin's walk (sd on each report):
     * its latest report at or before t, or at or before its finish once finished (then
     * where the plugin says it finished, when that is later). Null when not known.
     */
    function sailedAt(series, t, finishT, fix) {
        const end = isT(finishT) && finishT <= t ? finishT : t;
        const k = DERIVE.indexAtOrBefore(series, end);
        let p = k >= 0 ? series[k] : null;
        if (end !== t && fix && (!p || p.t < fix.t)) p = fix;
        return p && isT(p.sd) ? p.sd : null;
    }
    /** A boat's state at t: its fresh sample, else held after its finish (above). */
    function stateOrHeld(series, t, maxAgeMs, finishT, fix) {
        const s = DERIVE.stateAt(series, t, maxAgeMs);
        if (s && (!isT(finishT) || s.t >= finishT || t < finishT)) return s;
        return heldAfterFinish(series, t, finishT, fix) || s;
    }

    function usAt(t) {
        const s = stateOrHeld(M.us, t, US_GAP_MS, M.snap && M.snap.ownFinishT, M.snap && M.snap.ownFinishFix);
        if (s) return s;
        const k = DERIVE.indexAtOrBefore(M.us, t);
        const p = k >= 0 ? M.us[k] : null;
        if (!p || p.src !== 'cyca' || t - p.t > TRACKER_GAP_MS) return null;
        if (!Number.isFinite(p.sogMs) || !Number.isFinite(p.cogRad)) return p;
        const q = GEO.destination(p, p.cogRad, (p.sogMs * (t - p.t)) / 1000);
        const dr = {...p, t, lat: q.lat, lon: q.lon};
        if (course) course.pickAfter(dr, p); // its next mark follows on from the fix's
        return dr;
    }

    /*
     * Up: a frame (waypoint = the plugin's automatic waypoint, course, north), or a named
     * waypoint picked by hand ('wpt:<name>', per screen), which is the Waypoint frame
     * toward that mark. A picked mark that has gone from the server gives no waypoint
     * (shown as such) rather than silently falling back to another mark.
     */
    const WPT = 'wpt:';
    function upChoice(s) {
        if (prefs.up.startsWith(WPT)) {
            const name = prefs.up.slice(WPT.length);
            const wp = pickable(s).find((w) => w.name === name) || null;
            return {frame: 'waypoint', wp, upName: name};
        }
        if (prefs.up === 'course') return {frame: 'course', wp: courseOf(s), upName: 'course'};
        return {frame: prefs.up, wp: s ? s.waypoint : null, upName: UP_NAME[prefs.up] || prefs.up};
    }
    const UP_NAME = {cog: 'COG', upwind: 'upwind', downwind: 'downwind'};
    let course = null; // rebuilt only when the marks change (it caches each report's mark)
    let courseKey = null;
    /** The course from the Course tab, its marks found (makeCourse skips the others); null if none. */
    function courseOf(s) {
        const marks = ((s && s.course) || []).filter((m) => m.found);
        const startT = s && s.start ? s.start.t : null;
        const key = JSON.stringify([marks, startT]);
        if (key !== courseKey) {
            courseKey = key;
            course = DERIVE.makeCourse(marks, {startT});
        }
        return course;
    }

    /** Waypoints Up can be set to by hand: the course's marks, then the fallback waypoints; each name once. */
    function pickable(s) {
        const out = [];
        const seen = new Set();
        for (const w of ((s && s.course) || []).filter((m) => m.found).concat((s && s.namedWaypoints) || [])) {
            if (seen.has(w.name)) continue;
            seen.add(w.name);
            out.push(w);
        }
        return out;
    }

    // Up options: the fixed ones, then each named waypoint the server found, then a
    // picked one no longer found (so the choice is visible, not silently changed).
    let upOptsKey = null;
    function syncUpOptions() {
        const el = $('upSel');
        const names = pickable(M.snap).map((w) => w.name);
        const picked = prefs.up.startsWith(WPT) ? prefs.up.slice(WPT.length) : null;
        const missing = picked != null && !names.includes(picked) ? picked : null;
        const key = JSON.stringify([names, missing]);
        if (key === upOptsKey) return;
        upOptsKey = key;
        for (const o of [...el.querySelectorAll('option[data-wpt]')]) o.remove();
        const add = (name, label) => {
            const o = document.createElement('option');
            o.value = WPT + name;
            o.textContent = label;
            o.dataset.wpt = '1';
            el.appendChild(o);
        };
        for (const n of names) add(n, '\u2191 WPT ' + n);
        if (missing != null) add(missing, `\u2191 WPT ${missing} (not found)`);
        el.value = shownUp();
    }
    /*
     * Show: a Div <n> choice per division of the CYCA race (snapshot divisions, from its
     * results), before None. A stored choice not listed (yet) is kept, marked.
     */
    let showOptsKey = null;
    function syncShowOptions() {
        const el = $('showSel');
        const list = (M.snap && M.snap.divisions && M.snap.divisions.list) || [];
        const picked = prefs.show.startsWith(DIV) ? prefs.show.slice(DIV.length) : null;
        const missing = picked != null && !list.includes(picked) ? picked : null;
        // All in race: with a race whose boats are known, or while picked.
        const race = !!(M.snap && M.snap.raceBoats);
        const raceOpt = race || prefs.show === 'race';
        const key = JSON.stringify([list, missing, race, raceOpt]);
        if (key === showOptsKey) return;
        showOptsKey = key;
        for (const o of [...el.querySelectorAll('option[data-div]')]) o.remove();
        const none = el.querySelector('option[value="none"]');
        const add = (value, label) => {
            const o = document.createElement('option');
            o.value = value;
            o.textContent = label;
            o.dataset.div = '1';
            el.insertBefore(o, none);
        };
        if (raceOpt) add('race', race ? 'All in race' : 'All in race (no race)');
        for (const d of list) add(DIV + d, 'Div ' + d);
        if (missing != null) add(DIV + missing, `Div ${missing} (not listed)`);
        el.value = prefs.show;
    }

    // What the Up box shows: TCF always works along the course, so there it says Course.
    const shownUp = () => (prefs.tab === 'tcf' ? 'course' : prefs.up);

    /** A series cut at now, and looking back at the window's start: more is held (MARGIN_MS). */
    function shownOf(series, now) {
        const s = upTo(series, now);
        if (M.viewT == null) return s;
        const k = DERIVE.indexAtOrBefore(s, now - spanMs() - 1) + 1;
        return k > 0 ? s.slice(k) : s;
    }

    // A series cut at time t (history views don't show what came after).
    function upTo(series, t) {
        const k = DERIVE.indexAtOrBefore(series, t);
        return k === series.length - 1 ? series : series.slice(0, k + 1);
    }

    /** Items of a series within the period window ending at now. */
    function inWindow(series, view) {
        const from = view.now - view.periodMs;
        let k = series.length;
        while (k > 0 && series[k - 1].t >= from) k--;
        return series.slice(k);
    }

    /* ---------- rendering ---------- */
    let rafPending = false;
    let lastView = null;
    function render(force) {
        if (force) return doRender(true);
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            doRender(false);
        });
    }

    function doRender(force) {
        renderConn();
        renderTime();
        const view = buildView();
        lastView = view;
        // The CYCA tab asks for the navigator (a CYCA boat with a candidate AIS match): a dot
        // on the gear and on CYCA.
        const attn = !!(M.snap && M.snap.cyca && M.snap.cyca.needsAction);
        for (const b of document.querySelectorAll('#tabbar button[data-tab="setup"], #subbar button[data-tab="cyca"]'))
            b.classList.toggle('attn', attn);
        const t = tabs[prefs.tab];
        if (t) t.render(view, force);
        // A boat no longer known: only it goes.
        for (const id of picked) if (!view.all.some((b) => b.id === id)) picked.delete(id);
        if (sel != null && !picked.has(sel)) {
            sel = null;
            hideTip();
            render(true);
        }
        tipNavState();
    }

    function renderConn() {
        const el = $('conn');
        if (REVIEW) {
            el.className = 'sub review';
            el.textContent = 'review · ' + new Date(window.ND_STATIC_SOURCE.data.toT).toLocaleString([], REVIEW_FMT);
            return;
        }
        const age = lastOkAt ? Date.now() - lastOkAt : null;
        el.className = 'sub ' + (authNeeded || !lastOkAt ? 'bad' : failures ? 'warn' : 'ok');
        if (authNeeded) {
            el.innerHTML = `<a href="${LOGIN_URL}" target="_top">login needed</a>`;
            return;
        }
        el.textContent = !lastOkAt ? 'no data' : failures ? 'stale ' + UNITS.fmtAge(age) : 'live';
    }

    const REVIEW_FMT = {weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'};

    function fmtClock(t) {
        const d = new Date(t);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    /** HH:MM local, with the weekday in front when t is not today. */
    function fmtDayClock(t) {
        const d = new Date(t);
        const today = new Date().toDateString() === d.toDateString();
        return (today ? '' : d.toLocaleDateString([], {weekday: 'short'}) + ' ') + fmtClock(t);
    }
    function fmtElapsed(ms) {
        if (ms == null || !Number.isFinite(ms)) return '?';
        const m = Math.floor(Math.abs(ms) / 60000);
        return (ms < 0 ? '-' : '') + Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0');
    }

    function renderTime() {
        const now = nowT();
        const start = M.snap && M.snap.start ? M.snap.start.t : null;
        // The button: local time only (with the day when it is not today), and the period.
        $('timeBtnVal').textContent = fmtDayClock(now) + ' · ' + prefs.periodMin + 'm';
        $('timeBtn').classList.toggle('past', M.viewT != null);
        // The popup: the day and time, and the race time since the start.
        $('timeVal').textContent =
            new Date(now).toLocaleString([], {weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false}) +
            (start != null ? ' · race +' + fmtElapsed(now - start) : '') +
            (M.viewT == null ? ' · live' : '');
        $('periodVal').textContent = prefs.periodMin + ' min';
        // Slider: the server's history, oldest report to now, in minutes.
        const sl = $('timeSlider');
        const live = liveNow();
        const oldest = earliestT(live);
        const mins = Math.max(1, Math.ceil((live - oldest) / 60e3));
        sl.max = String(mins);
        if (document.activeElement !== sl)
            sl.value = String(M.viewT == null ? mins : Math.round((M.viewT - oldest) / 60e3));
        $('liveBtn').classList.toggle('on', M.viewT == null);
        $('timeFwd').disabled = M.viewT == null; // live: nothing ahead
    }

    /* ---------- selection and the details popup ---------- */
    const tip = () => $('tip');
    /** Close the popup; the ring round its report goes at the next render. */
    function hideTip() {
        tip().style.display = 'none';
        selT = null;
        tipShow = null;
    }

    const OWN_STEP_MS = 120e3; // our own track is dense: a fix per 2 min is drawn
    /** A boat's reports in the period, as the Chart draws and the popup steps through them. */
    function fixes(b, view) {
        const win = inWindow(b.series, view);
        if (!b.isUs || b.atReports) return win;
        const out = [];
        let lastT = Infinity;
        for (let j = win.length - 1; j >= 0; j--) {
            if (j !== win.length - 1 && lastT - win[j].t < OWN_STEP_MS) continue;
            lastT = win[j].t;
            out.push(win[j]);
        }
        return out.reverse();
    }

    /** The report of a boat at t (a tapped trail point), else its current one. */
    const reportAt = (b, t) =>
        (t != null ? b.series.find((x) => x.t === t) : null) || b.cur || b.series[b.series.length - 1] || null;

    /**
     * Select a boat (highlight on every tab) and show its details near the given client point.
     * No id clears the selection and closes the details too (it left them showing before).
     */
    function select(id, clientX, clientY, t) {
        if (id == null) return clearSel();
        sel = id;
        picked.add(id);
        const b = (lastView || buildView()).all.find((x) => x.id === id);
        const s = b && reportAt(b, t);
        selT = s ? s.t : null;
        render(true);
        showTip(id, clientX, clientY, t);
    }
    function clearSel() {
        const had = sel != null || picked.size > 0;
        sel = null;
        picked.clear();
        hideTip();
        if (had) render(true);
    }

    function showTip(id, cx, cy, t) {
        const view = lastView || buildView();
        const b = view.all.find((x) => x.id === id);
        if (!b) return;
        // The report at t (a tapped trail point), else the boat's current report.
        const s = reportAt(b, t);
        if (!s) return;
        tipShow = {id, tcf: tipTcf()};
        const el = tip();
        el.innerHTML =
            `<span class="tipx" id="tipClose">&times;</span>` +
            `<div class="tiphead"><b>${DRAW.esc(b.name)}</b><span id="tipNemMark">${b.nemesis ? ' &#9876;' : ''}</span>` +
            (b.design ? ` <span class="tipt" id="tipDesign">${DRAW.esc(b.design)}</span>` : '') +
            (b.aisName ? ` <span class="tipt">AIS: ${DRAW.esc(b.aisName)}</span>` : '') +
            '</div>' +
            `<div id="tipBody"></div>` +
            // Mark or clear it as a nemesis here, as its icon on Boats (decided 2026-12-07).
            (b.isUs
                ? ''
                : `<label class="tipnem"><input type="checkbox" id="tipNem"${b.nemesis ? ' checked' : ''}>Nemesis</label>`);
        $('tipBody').before(tipNav());
        fillTip(view, b, s);
        tipNavState();
        el.style.display = 'block';
        // Clamp fully inside the viewport, measured after display.
        const m = 8;
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const px = cx != null ? cx : vw / 2;
        const py = cy != null ? cy : vh / 2;
        const right = px + 12;
        const left = px - 12 - w;
        const below = py + 12;
        const above = py - 12 - h;
        const clampX = (v) => Math.max(m, Math.min(v, vw - m - w));
        const clampY = (v) => Math.max(m, Math.min(v, vh - m - h));
        const x0 = clampX(right + w > vw - m ? left : right);
        const y0 = clampY(below + h > vh - m ? above : below);
        // On the Chart, of the places round the tap then the screen's corners, the first that
        // hides the fewest of the boat's fixes: ‹ and › step through them.
        const pts = t != null && prefs.tab === 'geo' ? tabs.geo.fixesOnScreen(id) : [];
        const hides = ([l, o]) =>
            pts.filter(([a, c]) => a > l - 8 && a < l + w + 8 && c > o - 8 && c < o + h + 8).length;
        let best = [x0, y0];
        if (pts.length)
            for (const p of [
                [right, below],
                [left, below],
                [right, above],
                [left, above],
                [m, m],
                [vw, m],
                [m, vh],
                [vw, vh]
            ].map(([l, o]) => [clampX(l), clampY(o)]))
                if (hides(p) < hides(best)) best = p;
        const [x, y] = best;
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        // TCF: the same report's numbers, corrected or as sailed. For this popup only.
        $('tipBody').addEventListener('change', (e) => {
            if (e.target.id !== 'tipTcf') return;
            tipShow.tcf = e.target.checked;
            const now = tipNow();
            if (now) fillTip(now.view, now.b, now.s);
            tipOnScreen();
        });
        // Closed by the click, not the press: hidden on the press, the click of the same tap
        // went to what was under the popup (a tab). Only for a press that began on the x: the
        // tap that opened the popup may end with the x under the finger.
        let pressed = false;
        $('tipClose').addEventListener('pointerdown', () => {
            pressed = true;
        });
        $('tipClose').addEventListener('click', () => {
            if (!pressed) return;
            hideTip(); // closes the popup, keeps the boat's highlight
            render(true);
        });
        const nem = $('tipNem');
        if (nem)
            nem.addEventListener('change', () => {
                const snapB = M.snap && M.snap.boats.find((x) => x.id === id);
                // Only when it differs: a poll may have changed it since the popup opened.
                if (snapB && !!snapB.nemesis !== nem.checked) toggleNemesis(id);
                $('tipNemMark').innerHTML = nem.checked ? ' &#9876;' : '';
            });
    }

    /*
     * ‹ and › in the popup step it from report to report (Greg, 2026-12-29): only its numbers
     * and the ring on the Chart move, not the time or the view, and the popup stays where it
     * is so the buttons stay under the finger. The TCF box keeps its choice.
     */
    let tipShow = null; // the open popup: {id, tcf}
    let tipNavEl = null; // made once: holdRepeat listens on the window
    function tipNav() {
        if (tipNavEl) return tipNavEl;
        tipNavEl = document.createElement('div');
        tipNavEl.className = 'tipnav';
        tipNavEl.innerHTML =
            '<button id="tipBack" aria-label="Previous fix" title="the fix before; hold to keep going">&lsaquo;</button>' +
            '<span id="tipTime"></span>' +
            '<button id="tipFwd" aria-label="Next fix" title="the next fix; hold to keep going">&rsaquo;</button>';
        holdRepeat(tipNavEl.querySelector('#tipBack'), () => stepTip(-1));
        holdRepeat(tipNavEl.querySelector('#tipFwd'), () => stepTip(1));
        return tipNavEl;
    }
    /** The open popup's boat and report as now held, or null. */
    function tipNow() {
        const view = lastView;
        const b = tipShow && view && view.all.find((x) => x.id === tipShow.id);
        const s = b && b.series.find((x) => x.t === selT);
        return s ? {view, b, s} : null;
    }
    /** The fix before (dir -1) or after (1) the one shown, or null. */
    function tipNext(dir) {
        const view = lastView;
        const b = tipShow && view && view.all.find((x) => x.id === tipShow.id);
        if (!b || selT == null) return null;
        const fs = fixes(b, view);
        return (dir < 0 ? fs.findLast((x) => x.t < selT) : fs.find((x) => x.t > selT)) || null;
    }
    function stepTip(dir) {
        const s = tipNext(dir);
        if (!s) return false;
        selT = s.t;
        render(true);
        const now = tipNow();
        if (now) fillTip(now.view, now.b, now.s);
        tipOnScreen();
        return !!tipNext(dir);
    }
    function tipNavState() {
        if (!tipShow || !tipNavEl) return;
        for (const [k, dir] of [
            [0, -1],
            [2, 1]
        ])
            tipNavEl.children[k].disabled = !tipNext(dir);
    }
    function fillTip(view, b, s) {
        const u = b.isUs ? null : view.usAt(s.t);
        $('tipBody').innerHTML = tipTable(view, b, b.series.indexOf(s), u, tipShow.tcf);
        $('tipTime').textContent = `${fmtClock(s.t)} (${UNITS.fmtAge(view.now - s.t)} ago)`;
    }
    /** Other text may be larger: keep the popup on the screen, else leave it where it is. */
    function tipOnScreen() {
        const el = tip();
        const right = window.innerWidth - 8 - el.offsetWidth;
        const low = window.innerHeight - 8 - el.offsetHeight;
        if (el.offsetLeft > right) el.style.left = Math.max(8, right) + 'px';
        if (el.offsetTop > low) el.style.top = Math.max(8, low) + 'px';
    }

    /**
     * Boat b against us on handicap at its report s, along the course (DERIVE.tcfRow): the Race
     * tab's Expected, Actual and Net. Net is its lead corrected for TCF, + = it beats us.
     */
    function raceRow(view, b, s) {
        const us = view.all.find((x) => x.isUs);
        return DERIVE.tcfRow({
            s,
            u: s ? view.usAt(s.t) : null,
            frame: 'course',
            series: b.series,
            usSeries: view.usSeries,
            wp: view.course,
            startT: view.snap.start ? view.snap.start.t : null,
            tcfUs: us.tcf,
            tcfBoat: b.tcf,
            vmgMs: view.tcfVmgMs,
            maxGapMs: view.staleMs
        });
    }

    /** TCF in a popup as it opens: the Chart's in View. */
    const tipTcf = () => !!prefs.vecTcf;

    /*
     * The popup's numbers, kept to a small table (Greg, 2026-12-28): the speeds of report i of
     * boat b, and less ours at its time (u); then COG, its bearing to its mark (BTW), range and bearing from us, lead, distance
     * to go (the report's time is above, between ‹ and ›). With tcf (the box in its heading) the differences are of
     * their speed times our TCF / theirs, and the lead is the corrected one (Net on Race); what
     * is measured, their speeds included, stays as it is (Greg, 2026-12-28). The second
     * speed is toward Up as Up measures: VMC toward a point, VMG along a direction; with North
     * up, the VMC along the course when there is one, else toward the Waypoint. Theirs is
     * averaged since their previous report, as on Boats, so it can pass their SOG and says
     * avg, under a row for their VMC at the report itself; ours is of this moment. No row when there is nothing to measure toward.
     */
    function tipTable(view, b, i, u, tcf) {
        const s = b.series[i] || b.cur;
        const north = view.frame === 'north';
        const wp = north && view.course ? view.course : view.wp;
        const ctx = north ? {...view.ctx, frame: 'waypoint', wp} : view.ctx;
        const toward = ctx.frame === 'waypoint' || ctx.frame === 'course';
        const v = b.isUs && toward ? DERIVE.vmcInstant(s, wp) : DERIVE.vmgAbs(b.series, i, ctx);
        const averaged = !b.isUs && toward && DERIVE.vmc(b.series[i - 1], s, wp, ctx.staleMs) != null;
        // Distance to go to Up's target, else along the course when there is one, else to the
        // Waypoint. Lead toward Up, + = they are ahead, as Boats' Lead; with North up, which has
        // none there, the difference in that distance to go (Greg, 2026-12-28).
        const to = view.frame === 'waypoint' || view.frame === 'course' || !view.course ? view.wp : view.course;
        const lead = !u ? null : north ? DERIVE.lead(s, u, 'waypoint', to) : DERIVE.lead(s, u, view.frame, view.wp);
        // Its change over the period up to this report (Greg, 2026-12-28). With Up a direction,
        // both leads are along that direction as at this report: our turning is not a gain.
        const dir = DERIVE.frameDir(view.frame, u);
        const leadAt = (r) => {
            const o = view.usAt(r.t);
            if (north) return DERIVE.lead(r, o, 'waypoint', to);
            return toward ? DERIVE.lead(r, o, view.frame, view.wp) : DERIVE.leadAlong(r, o, dir);
        };
        const gain = lead == null ? null : DERIVE.leadChange(b.series, i, leadAt, view.periodMs, view.staleMs);
        // The lead corrected for TCF: the Race tab's Net, whatever Up is (Greg, 2026-12-28).
        // None without a course or a start: the lead as sailed then, and named so.
        const netAt = (r) => raceRow(view, b, r).net;
        const net = tcf && u && view.course ? netAt(s) : null;
        const netGain = net == null ? null : DERIVE.leadChange(b.series, i, netAt, view.periodMs, view.staleMs);
        const dtg = DERIVE.dtg(s, to);
        const btw = DERIVE.btw(s, to); // to its next mark of the course, or the Waypoint
        const us = view.all.find((x) => x.isUs);
        const ratio = tcf && us && us.tcf > 0 && b.tcf > 0 ? us.tcf / b.tcf : 1;
        const kn = (x) => UNITS.fmt(UNITS.kn(x), 1);
        const speed = (key, label, theirs, ours) => {
            const d = theirs == null || ours == null ? null : UNITS.kn(theirs * ratio - ours);
            return (
                `<tr data-row="${key}"><th>${label}</th><td>${kn(theirs)}</td>` +
                (u ? `<td>${DRAW.signed(d, 1)}</td>` : '') +
                '</tr>'
            );
        };
        // Theirs less our COG then, the short way round: + = to the right of ours (Greg, 2026-12-28).
        const turn =
            u && Number.isFinite(s.cogRad) && Number.isFinite(u.cogRad)
                ? ` &Delta; ${DRAW.signed((GEO.normPi(s.cogRad - u.cogRad) * 180) / Math.PI, 0)}&deg;`
                : '';
        // A lead and its change over the period: +41.0nm Δ +2.3nm/60m.
        const leadText = (m, g) =>
            `${DRAW.signed(UNITS.nm(m), 1)}nm` +
            (g == null ? '' : ` &Delta; ${DRAW.signed(UNITS.nm(g.d), 1)}nm/${UNITS.fmtAge(g.ms)}`);
        const wide = (key, label, text) =>
            `<tr data-row="${key}"><th>${label}</th><td class="tipw" colspan="2">${text}</td></tr>`;
        return (
            '<table class="tiptab">' +
            '<tr class="tiph"><th>' +
            (u ? `<label class="tiptcf"><input type="checkbox" id="tipTcf"${tcf ? ' checked' : ''}>TCF</label>` : '') +
            `</th><td>kn</td>${u ? `<td>&Delta;${tcf ? ' TCF' : ''}</td>` : ''}</tr>` +
            speed('sog', 'SOG', s.sogMs, u && u.sogMs) +
            // Theirs of the moment of the report too, against ours then (Greg, 2026-12-28).
            (averaged ? speed('vmc', 'VMC', DERIVE.vmcInstant(s, wp), u && DERIVE.vmcInstant(u, wp)) : '') +
            (v == null
                ? ''
                : speed(
                      'vmg',
                      `${averaged ? 'avg ' : ''}${toward ? 'VMC' : 'VMG'}`,
                      v,
                      u && DERIVE.ourVmgFor(b.series, i, ctx)
                  )) +
            wide('cog', 'COG', `${pad3(UNITS.deg(s.cogRad))}&deg;${turn}`) +
            (btw == null ? '' : wide('btw', 'BTW', `${pad3(UNITS.deg(btw))}&deg;`)) +
            (u
                ? wide(
                      'range',
                      'Range',
                      `${UNITS.fmt(UNITS.nm(GEO.distance(u, s)), 1)}nm @ ${pad3(UNITS.deg(GEO.bearing(u, s)))}&deg;`
                  )
                : '') +
            (net != null
                ? wide('net', 'Lead TCF', leadText(net, netGain))
                : lead != null
                  ? wide('lead', 'Lead', leadText(lead, gain))
                  : '') +
            (dtg == null ? '' : wide('dtg', to.isCourse ? 'DTF' : 'DTG', `${UNITS.fmt(UNITS.nm(dtg), 1)}nm`)) +
            wide('tcf', 'TCF', b.tcf.toFixed(3)) +
            // Where this fix is from (Greg, 2026-12-30): the boats are drawn alike.
            wide('src', 'Source', DRAW.sourceOf(s, b.isUs)) +
            '</table>'
        );
    }

    const pad3 = (deg) => (deg == null ? '---' : String(Math.round(deg) % 360).padStart(3, '0'));

    // Any tap that is not on a boat (each surface marks its own hits) and not in the popup ends the selection.
    document.addEventListener('pointerdown', (ev) => {
        if (sel == null && !picked.size) return;
        const t = ev.target;
        // Tabs, the top bar, sorting, chart layout and the display controls above a plot
        // (the Chart's buttons and View boxes) keep it: the selection
        // is across tabs.
        if (
            t &&
            t.closest &&
            t.closest(
                '[data-hit], #tip, #markpop, #map, #tabbar, .topbar, #timepop, [data-sort], [data-chart], .hbtns, #viewpop, #curstep'
            )
        )
            return;
        clearSel();
    });

    /* ---------- controls ---------- */
    // The gear tab is Setup: its sub-tabs share one bar, moved into whichever is shown.
    const SETUP = ['course', 'cyca', 'radar', 'data', 'about'];
    const TABS = ['boats', 'tcf', 'geo', ...SETUP];
    function setTab(t) {
        if (t === 'setup') t = SETUP.includes(prefs.setupTab) ? prefs.setupTab : 'course';
        if (!TABS.includes(t)) t = 'boats';
        if (REVIEW && SETUP.includes(t)) t = 'about'; // a review page has only About of Setup
        prefs.tab = t;
        if (SETUP.includes(t)) prefs.setupTab = t;
        // This tab's own Up; TCF and Setup do not use Up, so it is disabled there.
        if (UP_TABS.includes(t)) {
            prefs.up = prefs.upBy[t];
            upOptsKey = null; // a picked waypoint not found shows for this tab's choice
            syncUpOptions();
            $('upSel').value = prefs.up;
            if ($('upSel').value !== prefs.up) prefs.up = prefs.upBy[t] = 'waypoint'; // not offered
        }
        $('upSel').disabled = !UP_TABS.includes(t);
        $('upSel').value = shownUp();
        savePrefs();
        for (const btn of document.querySelectorAll('#tabbar button'))
            btn.classList.toggle('on', btn.dataset.tab === t || (btn.dataset.tab === 'setup' && SETUP.includes(t)));
        for (const id of TABS) $('pane-' + id).classList.toggle('hidden', id !== t);
        if (SETUP.includes(t) && !REVIEW) {
            const bar = $('subbar');
            $('pane-' + t).prepend(bar);
            for (const btn of bar.querySelectorAll('button')) btn.classList.toggle('on', btn.dataset.tab === t);
        }
        hideTip();
        if (tabs[t] && tabs[t].shown) tabs[t].shown();
        render(true);
    }

    function bindSelect(id, key, after) {
        const el = $(id);
        el.value = prefs[key];
        if (el.value !== prefs[key]) prefs[key] = el.value; // stored value no longer offered
        el.addEventListener('change', () => {
            prefs[key] = el.value;
            savePrefs();
            if (after) after();
            render(true);
        });
    }

    /*
     * How far back Time goes: the oldest report held, or the race start if that is earlier
     * (a log or a late join can begin after the start; tracker data may fill it in later).
     */
    function earliestT(live) {
        const o = M.snap && M.snap.oldestT != null ? M.snap.oldestT : live;
        const st = M.snap && M.snap.start ? M.snap.start.t : null;
        return st != null && st < o && st < live ? st : o;
    }

    function setViewT(t) {
        const live = liveNow();
        M.viewT = t == null || t >= live - 30e3 ? null : Math.max(t, earliestT(live));
        M.timeMoves = (M.timeMoves || 0) + 1; // whichever tab is shown (tab-geo.js curPick)
        slid();
    }
    /** The time or period changed: drawn from what is held, and tracks fetched if need be. */
    function slid() {
        const held = M.viewT != null && !pastWanted();
        if (held) M.tracksKey = wantedKey();
        render(true);
        if (!held) pollSoon(M.viewT != null);
        // The radar and satellite images of that time come with the snapshot: once it pauses.
        clearTimeout(imagesTimer);
        if (pastAsk()) imagesTimer = setTimeout(poll, 300);
    }
    let imagesTimer = null;
    let soonTimer = null;
    /** Poll within 150 ms, for the time shown then: not put off by more calls (a slider moving). */
    function pollSoon(slide) {
        if (slide !== true) needSnap = true;
        if (soonTimer != null) return;
        soonTimer = setTimeout(() => {
            soonTimer = null;
            poll(true); // needSnap says whether to read the snapshot too
        }, 150);
    }

    /**
     * A button that does step once on a tap (or a key), and held down does it again and again
     * until it is let go, or step returns false (nothing further that way).
     */
    function holdRepeat(btn, step) {
        let timer = null;
        let repeated = false;
        let pressed = false;
        const stop = () => {
            clearTimeout(timer);
            timer = null;
        };
        const again = () => {
            const t0 = performance.now();
            repeated = true;
            if (step() === false) return stop();
            // Time left over for drawing and for the finger lifting, however slow the redraw.
            timer = setTimeout(again, Math.max(50, HOLD_EVERY_MS - (performance.now() - t0)));
        };
        btn.addEventListener('pointerdown', (e) => {
            stop();
            repeated = false;
            pressed = true;
            if (e.button === 0 && e.isPrimary) timer = setTimeout(again, HOLD_AFTER_MS);
        });
        // On the window: the pointer may be let go off the button.
        for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, stop);
        document.addEventListener('visibilitychange', stop);
        btn.addEventListener('contextmenu', (e) => e.preventDefault()); // a long press on a phone
        btn.addEventListener('click', (e) => {
            // The click that ends a hold is not one more step, nor that of a press begun
            // elsewhere (the tap that opened a popup). A key's click has detail 0.
            if ((pressed && !repeated) || e.detail === 0) step();
            repeated = pressed = false;
        });
    }

    function bindTime() {
        const btn = $('timeBtn');
        const pop = $('timepop');
        // At the very top of the page (over the top bar), under the button's right edge.
        function place() {
            const r = btn.getBoundingClientRect();
            const pw = Math.min(460, window.innerWidth - 12);
            const left = Math.max(6, Math.min(r.right - pw, window.innerWidth - 6 - pw));
            pop.style.left = left + 'px';
            pop.style.top = '6px';
        }
        const open = () => {
            pop.classList.remove('hidden');
            btn.classList.add('on');
            place();
        };
        const close = () => {
            pop.classList.add('hidden');
            btn.classList.remove('on');
        };
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            pop.classList.contains('hidden') ? open() : close();
        });
        pop.addEventListener('click', (e) => e.stopPropagation());
        $('timeClose').addEventListener('click', close);
        document.addEventListener('click', () => {
            if (!pop.classList.contains('hidden')) close();
        });
        window.addEventListener('resize', () => {
            if (!pop.classList.contains('hidden')) place();
        });

        const sl = $('timeSlider');
        sl.addEventListener('input', () => {
            const live = liveNow();
            const oldest = earliestT(live);
            setViewT(Number(sl.value) >= Number(sl.max) ? null : oldest + Number(sl.value) * 60e3);
        });
        $('liveBtn').addEventListener('click', () => setViewT(null));
        $('clearHist').addEventListener('click', async () => {
            if (!confirm("Clear all track history, ours and every boat's, on the server too?")) return;
            try {
                const r = await put('clearHistory', true);
                if (r && r.statusCode && r.statusCode !== 200) throw new Error(r.message || 'refused');
                M.tracksKey = ''; // fetch the (now empty) tracks in full
                setViewT(null);
            } catch (e) {
                noteWriteError(e);
                alert('Clear history failed: ' + (e.status === 401 || e.status === 403 ? 'login needed' : e.message));
            }
            pollSoon();
        });
        // Each returns false at its end: the earliest time, or live.
        const back = () => {
            const was = M.viewT;
            setViewT(nowT() - STEP_MS);
            return M.viewT !== was;
        };
        const fwd = () => {
            if (M.viewT != null) setViewT(M.viewT + STEP_MS);
            return M.viewT != null;
        };
        // In the popup, and the same beside the time button.
        for (const id of ['backBtn', 'timeBack']) holdRepeat($(id), back);
        for (const id of ['fwdBtn', 'timeFwd']) holdRepeat($(id), fwd);

        const ps = $('periodSlider');
        ps.value = String(prefs.periodMin);
        ps.addEventListener('input', () => {
            prefs.periodMin = Number(ps.value);
            savePrefs();
            slid();
        });
        const sm = $('staleMin');
        sm.value = String(prefs.staleMin);
        sm.addEventListener('change', () => {
            const v = Math.max(5, Math.min(240, Number(sm.value) || 30));
            sm.value = String(v);
            prefs.staleMin = v;
            savePrefs();
            render(true);
            pollSoon();
        });
        const lim = $('limitsChk');
        lim.checked = prefs.chartLimits !== false;
        lim.addEventListener('change', () => {
            prefs.chartLimits = lim.checked;
            savePrefs();
            render(true);
        });
    }

    // A review page: no Setup tab, "End" for the export time, read-only TCFs (tab-tcf.js).
    function reviewMode() {
        document.body.classList.add('review');
        // No Setup: its tab is About alone, without the Setup sub-tab bar.
        const gear = document.querySelector('#tabbar button[data-tab="setup"]');
        if (gear) {
            gear.dataset.tab = 'about';
            gear.innerHTML = '&#9432;';
            gear.setAttribute('aria-label', 'About');
            gear.title = 'About';
        }
        $('subbar').remove();
        $('liveBtn').textContent = 'End';
        $('liveBtn').title = 'the export time';
        const d = window.ND_STATIC_SOURCE.data;
        // It opens at the race start (decided 2026-12-06); End goes to the export time.
        const st = d.snapshot && d.snapshot.start ? d.snapshot.start.t : null;
        if (Number.isFinite(st) && st < d.toT) M.viewT = st;
        const race = d.snapshot && d.snapshot.cyca && d.snapshot.cyca.listing && d.snapshot.cyca.listing.name;
        $('aboutImos').classList.toggle('hidden', !(d.current && d.current.maps.length));
        document.title = 'Nemesis Delta review' + (race ? ': ' + race : '');
    }

    function start() {
        if (REVIEW) reviewMode();
        for (const bar of ['#tabbar', '#subbar'].map((q) => document.querySelector(q)).filter(Boolean))
            bar.addEventListener('click', (e) => {
                const t = e.target.closest('button[data-tab]');
                if (t && t.dataset.tab !== prefs.tab) setTab(t.dataset.tab);
            });
        syncUpOptions(); // a stored named-waypoint choice survives until the server answers
        bindSelect('upSel', 'up', () => {
            if (UP_TABS.includes(prefs.tab)) prefs.upBy[prefs.tab] = prefs.up;
            savePrefs();
        });
        syncShowOptions(); // a stored division choice survives until the server answers
        bindSelect('showSel', 'show', syncShowOptions); // a marked division not listed goes once left
        bindTime();
        for (const t of Object.values(tabs)) if (t.init) t.init();
        // Resync immediately when the tablet wakes or the tab becomes visible.
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) poll();
        });
        window.addEventListener('online', () => poll());
        window.addEventListener('resize', () => render());
        setTab(prefs.tab);
        poll();
        // Connection age ticks every second; while polls fail, keep re-rendering so
        // ages and staleness advance on the client.
        setInterval(renderConn, 1000);
        setInterval(() => {
            if (failures) render();
        }, 5000);
    }

    window.addEventListener('DOMContentLoaded', start);

    return {
        OWN_ID,
        API,
        prefs,
        savePrefs,
        tabs,
        render,
        inWindow,
        fixes,
        select,
        clearSel,
        raceRow,
        toggleNemesis,
        setTcf,
        setNextMark,
        setStart,
        sortSpec,
        sortHooks,
        clickSort,
        sortMark,
        cmpNames,
        fmtDayClock,
        refresh: () => poll(),
        liveNow,
        api: {
            get: (path) => source.get(path),
            put
        },
        setPrefs(kv) {
            Object.assign(prefs, kv);
            savePrefs();
        },
        get model() {
            return M;
        },
        get source() {
            return source;
        },
        nowT,
        fmtDayClock,
        /** A date as '26 Dec'. */
        day: (t) => new Date(t).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}),
        REVIEW,
        get view() {
            return lastView;
        }
    };
})();
