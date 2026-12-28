'use strict';
/*
 * When each boat, and we, finished (decided 2026-12-06), so the pages make sense long after
 * a finish has left the webapp's window, and after our own short history or a restart.
 * The durable next mark (public/derive.js makeCourse, the same code as the webapp) is run
 * over each whole track held; a boat has finished once it reached the last mark after
 * holding the one before it (derive.js step). A finish time once found is recorded and
 * kept (finishes.json, written atomically) until the course changes or history is cleared.
 *
 * The same walk gives each report its distance sailed since the start (DERIVE.sailedStep,
 * decided 2026-12-07), with or without a course, kept in memory only (a WeakMap on the
 * reports) and walked again after a restart.
 *
 * Incremental, within a budget of reports per call (allow): per track, how far it was walked
 * is remembered and only newer reports are walked. The oldest trimmed or old history thinned
 * leaves the walk as it is (our own full-rate samples lose their oldest every second once
 * the recent window is full); a report not walked among those that were (a backfill) walks
 * the whole track again. Memory: one small entry per track held.
 */

const DERIVE = require('../public/derive.js');
const {JsonStore} = require('./persist');
const {nextArrival} = require('./track-store');

const FILE = 'finishes.json';
const VERSION = 1;

class Finishes {
    /** dataDir null: in memory only (an export's own walk), nothing read or written. */
    constructor(dataDir, onError) {
        this.store = dataDir == null ? null : new JsonStore(dataDir, FILE, onError);
        const d = this.store ? this.store.load(null) : null;
        this.key = d && d.version === VERSION && typeof d.key === 'string' ? d.key : null;
        this.times = new Map(); // id -> finish time (epoch ms), recorded
        if (this.key && d.times && typeof d.times === 'object')
            for (const [id, t] of Object.entries(d.times)) if (Number.isFinite(t)) this.times.set(id, t);
        this.course = null;
        this.next = new Map(); // id -> {k, t}: next marks set by hand (derive.js setHere)
        this.walked = new Map(); // id -> {n, first, lastT, last, prev, sail}
        this.sailed = new WeakMap(); // walked report -> distance sailed since the start (m)
        this.rewalked = new Map(); // id -> arrival number (track-store.js) when last walked again
        this.ready = false;
        this.startT = null;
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
        if (this.ready && key === this.key) return;
        this.ready = true;
        if (key !== this.key) {
            this.key = key;
            this.times.clear();
            this.save();
        }
        this.course = ms.length > 1 ? DERIVE.makeCourse(ms, {startT}) : null;
        this.startT = Number.isFinite(startT) ? startT : null;
        this.walked.clear();
        this.sailed = new WeakMap();
    }

    /** Next marks set by hand, id -> {k: index into the course, t}: a boat whose changed is walked again. */
    setNext(next) {
        for (const id of new Set([...this.next.keys(), ...next.keys()])) {
            const a = this.next.get(id);
            const b = next.get(id);
            if (!a || !b || a.k !== b.k || a.t !== b.t) this.walked.delete(id);
        }
        this.next = next;
    }

    /** Whether a boat's mark set by hand still holds at report r (true until r is walked). */
    manualOf(r) {
        return !this.course || this.course.held(r) === null || this.course.manual(r);
    }

    /** A walked report's held mark (index into the course), else null. */
    markOf(r) {
        return this.course ? this.course.held(r) : null;
    }

    /** A walked report's distance sailed since the start (m, DERIVE.sailedStep), else null. */
    sailedOf(r) {
        const v = this.sailed.get(r);
        return v == null ? null : v;
    }

    /** When a track was last walked again (an arrival number, track-store.js), 0 if never. */
    rewalkedAt(id) {
        return this.rewalked.get(id) || 0;
    }

    /** Forget every finish (history cleared). */
    clear() {
        this.times.clear();
        this.walked.clear();
        this.sailed = new WeakMap();
        if (this.course) this.course = DERIVE.makeCourse(this.course.marks, {startT: this.startT});
        this.save();
    }

    /**
     * Walk a track (reports sorted by t) as far as it goes: next marks and finish with a
     * course, distance sailed with a start. Returns its finish time or null.
     */
    update(id, items) {
        const c = this.course;
        const st = this.startT;
        if ((c || st != null) && items && items.length) {
            let w = this.walked.get(id);
            // A mark set by hand after a finish found from the track: it had not finished.
            const set = this.next.get(id) || null;
            const undone = (t) => set !== null && t <= set.t;
            if (this.times.has(id) && undone(this.times.get(id))) {
                this.times.delete(id);
                this.save();
            }
            let from = w ? upperBound(items, w.lastT) : 0;
            // The latest walked can be replaced by another at its time (a loaded fix, then the
            // live one): the count is the same, but the new report has no mark or distance.
            if (!w || (from > 0 && items[from - 1] !== w.last) || this._unwalked(items, from, w)) {
                w = {n: 0, first: null, lastT: -Infinity, last: null, prev: null, sail: {}};
                from = 0;
            }
            // Reports a webapp may already have get a mark and distance now, or new ones.
            const again = from === 0 || w.behind;
            let i = from;
            for (; i < items.length && this.budget > 0; i++, this.budget--) {
                const r = items[i];
                if (st != null) this.sailed.set(r, DERIVE.sailedStep(w.sail, r, st));
                if (!c) continue;
                if (w.prev) c.pickAfter(r, w.prev, set);
                else c.pickSeries([r], set);
                w.prev = r;
                if (!this.times.has(id) && c.finished(r) && !undone(c.finishT(r))) {
                    this.times.set(id, c.finishT(r));
                    this.save();
                }
            }
            if (again && i > from) this.rewalked.set(id, nextArrival());
            w.behind = i < items.length;
            w.n = i;
            w.first = items[0];
            w.last = i > 0 ? items[i - 1] : null;
            w.lastT = w.last ? w.last.t : -Infinity;
            this.walked.set(id, w);
        }
        return this.times.has(id) ? this.times.get(id) : null;
    }

    /**
     * Whether any of the first n reports, up to the last one walked, was not walked. Only a
     * track that lost reports needs looking through; one that did not is told by its count.
     */
    _unwalked(items, n, w) {
        if (n > w.n) return true;
        if (n === w.n && items[0] === w.first) return false;
        const known = this.startT != null ? (r) => this.sailed.has(r) : (r) => this.course.held(r) !== null;
        for (let i = 0; i < n; i++) if (!known(items[i])) return true;
        return false;
    }

    /** Forget walks of tracks no longer held (bounded memory); recorded finishes stay. */
    keep(ids) {
        for (const m of [this.walked, this.rewalked]) for (const id of m.keys()) if (!ids.has(id)) m.delete(id);
    }

    save() {
        if (!this.store) return Promise.resolve();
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
