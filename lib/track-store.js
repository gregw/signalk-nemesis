'use strict';
/*
 * Per-boat bounded track history.
 *
 * Each boat has a ring buffer capped by count and by time span. Reports are kept
 * in timestamp order; an out-of-order report (late delivery) is inserted in place,
 * and an exact duplicate timestamp replaces the earlier report.
 */

/*
 * Arrival order: each item inserted in a ring buffer gets the next number, not enumerable, so
 * it is never copied, journaled or sent. /tracks sends a webapp only what arrived since it
 * last asked, however late (a tracker fix is minutes old when it comes).
 */
const ARRIVAL = Symbol('arrival');
let arrivals = 0;
const nextArrival = () => ++arrivals;
const lastArrival = () => arrivals;
const arrivalOf = (item) => item[ARRIVAL] ?? 0;

class RingBuffer {
    constructor(capacity) {
        if (!(capacity > 0)) throw new Error('RingBuffer capacity must be > 0');
        this.capacity = capacity;
        this.items = [];
        this.arrival = 0; // the latest item's
    }

    get length() {
        return this.items.length;
    }

    /** Insert keeping ascending t. Returns the evicted oldest item, if any. */
    insert(item) {
        this.arrival = nextArrival();
        Object.defineProperty(item, ARRIVAL, {value: this.arrival, configurable: true});
        const a = this.items;
        let i = a.length;
        while (i > 0 && a[i - 1].t > item.t) i--;
        if (i > 0 && a[i - 1].t === item.t) {
            a[i - 1] = item;
            return null;
        }
        a.splice(i, 0, item);
        return a.length > this.capacity ? a.shift() : null;
    }

    /** Drop the items `pred` picks. Returns how many. */
    removeWhere(pred) {
        const n = this.items.length;
        this.items = this.items.filter((x) => !pred(x));
        return n - this.items.length;
    }

    /** Drop items with t < minT. */
    trimBefore(minT) {
        let k = 0;
        while (k < this.items.length && this.items[k].t < minT) k++;
        if (k) this.items.splice(0, k);
    }

    /** Latest item with item.t <= t, or null. Binary search. */
    atOrBefore(t) {
        const a = this.items;
        let lo = 0;
        let hi = a.length - 1;
        let k = -1;
        while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (a[m].t <= t) {
                k = m;
                lo = m + 1;
            } else hi = m - 1;
        }
        return k < 0 ? null : a[k];
    }

    /** Item immediately before `item` in time, or null. */
    previous(item) {
        const a = this.items;
        const i = a.indexOf(item);
        return i > 0 ? a[i - 1] : null;
    }

    /** Items with fromT <= t <= toT, oldest first. Binary search. */
    between(fromT, toT) {
        const a = this.items;
        const bound = (past) => {
            let lo = 0;
            let hi = a.length;
            while (lo < hi) {
                const m = (lo + hi) >> 1;
                if (past(a[m].t)) hi = m;
                else lo = m + 1;
            }
            return lo;
        };
        const from = bound((t) => t >= fromT);
        return a.slice(
            from,
            Math.max(
                from,
                bound((t) => t > toT)
            )
        );
    }

    latest() {
        return this.items.length ? this.items[this.items.length - 1] : null;
    }

    oldest() {
        return this.items.length ? this.items[0] : null;
    }
}

class TrackStore {
    /**
     * @param {object} opts
     * @param {number} opts.maxReportsPerBoat
     * @param {number} opts.maxSpanMs history kept per boat, relative to that boat's latest report
     * @param {number} opts.maxBoats hard cap on tracked boats; least recently heard is evicted
     */
    constructor({maxReportsPerBoat = 2000, maxSpanMs = 6 * 3600e3, maxBoats = 500} = {}) {
        this.maxReportsPerBoat = maxReportsPerBoat;
        this.maxSpanMs = maxSpanMs;
        this.maxBoats = maxBoats;
        this.rev = 0; // goes up with every change of the boats, their reports or names
        this.boats = new Map(); // boatId -> {id, name, shipType, track: RingBuffer, lastHeard}
    }

    /** Add a normalised Report {boatId, t, lat, lon, cogRad, sogMs, src}. */
    add(report) {
        this.rev++;
        let b = this.boats.get(report.boatId);
        if (!b) {
            b = {
                id: report.boatId,
                name: null,
                shipType: null,
                track: new RingBuffer(this.maxReportsPerBoat),
                lastHeard: -Infinity
            };
            this.boats.set(report.boatId, b);
        }
        b.track.insert(report);
        b.lastHeard = Math.max(b.lastHeard, report.t);
        b.track.trimBefore(b.lastHeard - this.maxSpanMs);
        // Evict only after lastHeard is set, otherwise a new boat would evict itself.
        this._evictIfFull();
    }

    /**
     * Thin history older than now - recentMs to one report per thinMs per boat.
     * Incremental: each boat remembers how far it has been thinned.
     */
    thin(now, recentMs, thinMs) {
        this.rev++;
        const cutoff = now - recentMs;
        for (const b of this.boats.values()) {
            const a = b.track.items;
            let i = 0;
            let lastKept = -Infinity;
            // Skip what is already thinned, remembering the last report kept there.
            while (i < a.length && a[i].t <= (b.thinnedTo ?? -Infinity)) lastKept = a[i++].t;
            const out = a.slice(0, i);
            let scannedTo = b.thinnedTo ?? -Infinity;
            for (; i < a.length && a[i].t < cutoff; i++) {
                scannedTo = a[i].t;
                if (a[i].t - lastKept >= thinMs) {
                    out.push(a[i]);
                    lastKept = a[i].t;
                }
            }
            if (out.length + (a.length - i) !== a.length) b.track.items = out.concat(a.slice(i));
            // Everything up to here is thinned. A late report older than this stays as is.
            b.thinnedTo = scannedTo;
        }
    }

    setName(boatId, name) {
        this.rev++;
        const b = this.boats.get(boatId);
        if (b && typeof name === 'string') b.name = name;
    }

    setShipType(boatId, shipType) {
        this.rev++;
        const b = this.boats.get(boatId);
        if (b && Number.isInteger(shipType)) b.shipType = shipType;
    }

    get(boatId) {
        return this.boats.get(boatId) || null;
    }

    all() {
        return [...this.boats.values()];
    }

    /**
     * Drop every report from source `src`; a boat left with none is forgotten, unless it
     * has reports from elsewhere. Returns how many reports went.
     */
    dropSource(src) {
        this.rev++;
        let n = 0;
        for (const [id, b] of this.boats) {
            n += b.track.removeWhere((r) => r.src === src);
            if (!b.track.length) this.boats.delete(id);
            else b.lastHeard = b.track.latest().t;
        }
        return n;
    }

    /** Forget every boat and its track. */
    clear() {
        this.rev++;
        this.boats.clear();
    }

    _evictIfFull() {
        if (this.boats.size <= this.maxBoats) return;
        let oldest = null;
        for (const b of this.boats.values()) if (!oldest || b.lastHeard < oldest.lastHeard) oldest = b;
        if (oldest) this.boats.delete(oldest.id);
    }
}

/**
 * Latest report of a boat at or before t, if no older than staleMs, else null.
 * This is the "current" report used everywhere (brief section 3.4).
 */
function currentReport(track, t, staleMs) {
    const r = track.atOrBefore(t);
    return r && t - r.t <= staleMs ? r : null;
}

module.exports = {RingBuffer, TrackStore, currentReport, arrivalOf, nextArrival, lastArrival};
