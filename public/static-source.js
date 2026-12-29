'use strict';
/*
 * The data source of an exported review page: answers the webapp's reads (/snapshot,
 * /tracks, /trails) from the data baked into the page (lib/export.js), with the same
 * meaning as the plugin's endpoints, so the tabs work unchanged. "Now" is the export time.
 * Nemesis marks can be changed, in memory only; every other write is refused.
 *
 * Data (version 1), rows without keys to keep the page small:
 *   {version, exportedAt, fromT, toT, prefs, snapshot,
 *    boats: {id: [[t, lat, lon, cogRad, sogMs, src], ...]},   in time order
 *    own: [[t, lat, lon, cogRad, sogMs, twdRad, src?], ...]}    in time order (src 'cyca':
 *                                                                 one of our tracker fixes)
 *    current: {maps: [{f, t}], data: {f: map}}}   the ocean current maps, when exported with
 *                                                 them (lib/current.js), else absent
 * Loaded in the page (window.ND_STATIC_SOURCE) and in node for tests (module.exports).
 */
(function (root) {
    const TRAIL_STEP_MS = 60e3; // as GET /trails: a boat's full track, at most a point a minute
    const OWN_TRAIL_STEP_MS = 120e3; // ours, one point per thinning interval (default 2 min)
    const OWN_AT_GAP_MS = 10e3; // as the plugin's OwnState.at: our sample at most this before a report

    const report = (r) => ({t: r[0], lat: r[1], lon: r[2], cogRad: r[3], sogMs: r[4], src: r[5]});
    const ownSample = (o) => {
        const s = {t: o[0], lat: o[1], lon: o[2], cogRad: o[3], sogMs: o[4], twdRad: o[5] ?? null};
        if (o[6]) s.src = o[6]; // 'cyca': one of our tracker fixes, filling a gap
        return s;
    };

    /** First index with rows[i][0] >= t, or > t when after (rows in time order). */
    function bound(rows, t, after = false) {
        let lo = 0;
        let hi = rows.length;
        while (lo < hi) {
            const m = (lo + hi) >> 1;
            if (rows[m][0] < t || (after && rows[m][0] === t)) lo = m + 1;
            else hi = m;
        }
        return lo;
    }
    /** Rows with from <= t <= to. */
    function between(rows, from, to) {
        return rows.slice(bound(rows, from), bound(rows, to, true));
    }
    function thinned(rows, stepMs) {
        const out = [];
        let last = -Infinity;
        for (const r of rows) {
            if (r[0] - last < stepMs) continue;
            last = r[0];
            out.push([r[0], r[1], r[2]]);
        }
        return out;
    }
    function query(path) {
        const i = path.indexOf('?');
        const q = new URLSearchParams(i < 0 ? '' : path.slice(i + 1));
        const num = (k) => (q.get(k) == null || q.get(k) === '' ? null : Number(q.get(k)));
        return {route: i < 0 ? path : path.slice(0, i), q, num};
    }
    function fail(status, message) {
        const e = new Error(message);
        e.status = status;
        return e;
    }

    function create(data) {
        if (!data || data.version !== 1) throw new Error('not a version 1 review page');
        const boats = data.boats || {};
        const own = data.own || [];
        const toT = data.toT;
        const nemesis = new Map(); // changed here, in memory
        // As the plugin's walk (lib/finishes.js): each row's held next mark, from its whole
        // track, so a report first in a /tracks window carries it (mk). Walked once, lazily.
        // Each row's distance sailed since the start (sd) too, from the same walk as the
        // plugin's (DERIVE.sailedStep), over the export's thinned rows.
        let held = null;
        const sailed = new WeakMap();
        function heldMarks() {
            if (held) return held;
            held = new WeakMap();
            const D = typeof module !== 'undefined' && module.exports ? require('./derive.js') : root.DERIVE;
            const snap = data.snapshot || {};
            const startT = snap.start ? snap.start.t : null;
            if (D && Number.isFinite(startT)) {
                const sail = (rows, conv) => {
                    const w = {};
                    for (const row of rows) sailed.set(row, D.sailedStep(w, conv(row), startT));
                };
                for (const rows of Object.values(boats)) sail(rows, report);
                sail(own, ownSample);
            }
            const marks = (snap.course || []).filter((m) => m.found);
            const course =
                D && marks.length > 1 ? D.makeCourse(marks, {startT: snap.start ? snap.start.t : null}) : null;
            if (!course) return held;
            const setOf = (id) => {
                const n = (snap.nextMarks || {})[id];
                const k = n ? D.foundIndex(snap.course, n.mark) : null;
                return k == null ? null : {k, t: n.t};
            };
            const walk = (rows, conv, set) => {
                const rs = rows.map(conv);
                course.pickSeries(rs, set);
                rows.forEach((row, i) => held.set(row, course.held(rs[i])));
            };
            for (const [id, rows] of Object.entries(boats)) walk(rows, report, setOf(id));
            walk(own, ownSample, setOf('self'));
            return held;
        }
        const withMk = (row, p) => {
            const m = heldMarks().get(row);
            if (m != null) p.mk = m;
            const sd = sailed.get(row);
            if (sd != null) p.sd = sd;
            return p;
        };

        function snapshot() {
            const s = JSON.parse(JSON.stringify(data.snapshot));
            s.now = toT;
            for (const b of s.boats) if (nemesis.has(b.id)) b.nemesis = nemesis.get(b.id);
            // A finish fix without its distance sailed: the walk's at that time.
            heldMarks();
            const sdAt = (rows, fix) => {
                if (!fix || Number.isFinite(fix.sd) || !rows) return;
                const row = rows[bound(rows, fix.t, true) - 1];
                const sd = row && sailed.get(row);
                if (sd != null) fix.sd = sd;
            };
            for (const b of s.boats) sdAt(boats[b.id], b.finishFix);
            sdAt(own, s.ownFinishFix);
            return s;
        }

        // As GET /tracks: the window [toT - periodS, toT] (toT at most the export time),
        // reports newer than sinceT; our samples in the window.
        function tracks(num, q) {
            const periodMs = Math.min(Math.max(0, num('periodS') ?? 3600) * 1000, 24 * 3600e3);
            const to = Math.min(num('toT') ?? toT, toT);
            const from = to - periodMs;
            const since = num('sinceT');
            const lo = since != null && since >= from ? since + 1 : from;
            const ids = q.get('ids') ? new Set(q.get('ids').split(',')) : null;
            const out = {};
            const ownAt = new Map(); // as the plugin: our state at each report's time
            for (const [id, rows] of Object.entries(boats)) {
                if (ids && !ids.has(id)) continue;
                const rs = between(rows, lo, to);
                if (!rs.length) continue;
                out[id] = rs.map((r) => withMk(r, report(r)));
                for (const r of rs) {
                    if (ownAt.has(r[0])) continue;
                    const o = own[bound(own, r[0], true) - 1];
                    if (o && r[0] - o[0] <= OWN_AT_GAP_MS) ownAt.set(r[0], withMk(o, {...ownSample(o), t: r[0]}));
                }
            }
            return {
                now: toT,
                fromT: lo,
                toT: to,
                periodMs,
                boats: out,
                ownAtReports: [...ownAt.values()].sort((a, b) => a.t - b.t),
                own: between(own, lo, to).map((o) => withMk(o, ownSample(o)))
            };
        }

        // As GET /trails: ours and one boat's full track from the start to toT.
        function trails(num, q) {
            const to = Math.min(num('toT') ?? toT, toT);
            const st = data.snapshot.start;
            if (!st || st.t >= to) return {fromT: null, toT: to, own: [], boat: null};
            const id = q.get('id');
            const rows = id && boats[id];
            return {
                fromT: st.t,
                toT: to,
                own: thinned(between(own, st.t, to), OWN_TRAIL_STEP_MS),
                boat: rows ? {id, track: thinned(between(rows, st.t, to), TRAIL_STEP_MS)} : null
            };
        }

        return {
            static: true,
            data,
            async get(path) {
                const {route, q, num} = query(path);
                if (route === '/snapshot') return snapshot();
                if (route === '/tracks') return tracks(num, q);
                if (route === '/trails') return trails(num, q);
                if (route === '/current/map') {
                    const m = data.current && data.current.data[q.get('f')];
                    if (m) return m;
                }
                throw fail(404, 'not in a review page');
            },
            async put(command, value) {
                if (command === 'setNemesis' && value && typeof value.id === 'string') {
                    nemesis.set(value.id, !!value.nemesis);
                    return {state: 'COMPLETED', statusCode: 200};
                }
                throw fail(405, 'a review page is read only');
            }
        };
    }

    const api = {create};
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else if (root.ND_STATIC) root.ND_STATIC_SOURCE = create(root.ND_STATIC);
})(typeof window !== 'undefined' ? window : globalThis);
