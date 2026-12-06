'use strict';
/*
 * When each boat, and we, finished (decided 2026-12-06), so the pages make sense long after
 * a finish has left the webapp's window, and after our own short history or a restart.
 * The durable next mark (public/derive.js makeCourse, the same code as the webapp) is run
 * over each whole track held; a boat has finished once it reached the last mark after
 * holding the one before it (derive.js step). A finish time once found is recorded and
 * kept (finishes.json, written atomically) until the course changes or history is cleared.
 *
 * Incremental, within a budget of reports per call (allow): per track, the reports already walked are remembered by count and latest
 * time, and only newer ones are walked; anything else (a backfill among them, the oldest
 * trimmed) walks the whole track again. Memory: one small entry per track held.
 */

const DERIVE = require('../public/derive.js');
const {JsonStore} = require('./persist');

const FILE = 'finishes.json';
const VERSION = 1;

class Finishes {
    constructor(dataDir, onError) {
        this.store = new JsonStore(dataDir, FILE, onError);
        const d = this.store.load(null);
        this.key = d && d.version === VERSION && typeof d.key === 'string' ? d.key : null;
        this.times = new Map(); // id -> finish time (epoch ms), recorded
        if (this.key && d.times && typeof d.times === 'object')
            for (const [id, t] of Object.entries(d.times)) if (Number.isFinite(t)) this.times.set(id, t);
        this.course = null;
        this.walked = new Map(); // id -> {n, lastT, prev}
        this.budget = Infinity;
    }

    /**
     * Allow at most n reports walked until the next call: the first walk of a long history
     * is spread over several snapshots rather than blocking the event loop.
     */
    allow(n) {
        this.budget = n;
    }

    /**
     * Use these course marks [{lat, lon}] (found only) and race start (epoch ms or null); a
     * different course forgets every finish.
     */
    setCourse(marks, startT = null) {
        const ms = (marks || []).filter((m) => m && Number.isFinite(m.lat) && Number.isFinite(m.lon));
        const key = JSON.stringify([ms.map((m) => [m.lat, m.lon]), Number.isFinite(startT) ? startT : null]);
        if (this.course && key === this.key) return;
        if (key !== this.key) {
            this.key = key;
            this.times.clear();
            this.save();
        }
        this.course = ms.length > 1 ? DERIVE.makeCourse(ms, {startT}) : null;
        this.startT = startT;
        this.walked.clear();
    }

    /** A walked report's held mark (index into the course), else null. */
    markOf(r) {
        return this.course ? this.course.held(r) : null;
    }

    /** Forget every finish (history cleared). */
    clear() {
        this.times.clear();
        this.walked.clear();
        if (this.course) this.course = DERIVE.makeCourse(this.course.marks, {startT: this.startT});
        this.save();
    }

    /** Walk a track (reports sorted by t) as far as it goes. Returns its finish time or null. */
    update(id, items) {
        const c = this.course;
        if (c && items && items.length) {
            let w = this.walked.get(id);
            let from = w ? upperBound(items, w.lastT) : 0;
            if (!w || from !== w.n) {
                w = {n: 0, lastT: -Infinity, prev: null};
                from = 0;
            }
            let i = from;
            for (; i < items.length && this.budget > 0; i++, this.budget--) {
                const r = items[i];
                if (w.prev) c.pickAfter(r, w.prev);
                else c.pickSeries([r]);
                w.prev = r;
                if (!this.times.has(id) && c.finished(r)) {
                    this.times.set(id, c.finishT(r));
                    this.save();
                }
            }
            w.n = i;
            w.lastT = i > 0 ? items[i - 1].t : -Infinity;
            this.walked.set(id, w);
        }
        return this.times.has(id) ? this.times.get(id) : null;
    }

    /** Forget walks of tracks no longer held (bounded memory); recorded finishes stay. */
    keep(ids) {
        for (const id of this.walked.keys()) if (!ids.has(id)) this.walked.delete(id);
    }

    save() {
        return this.store.save({version: VERSION, key: this.key, times: Object.fromEntries(this.times)});
    }
}

/** Index of the first item with t > t0. */
function upperBound(items, t0) {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (items[m].t <= t0) lo = m + 1;
        else hi = m;
    }
    return lo;
}

module.exports = {Finishes};
