'use strict';
/*
 * Our long, thinned track for the Geo tab's full track back to the race start: one
 * position per intervalMs over maxSpanMs (the history kept), so it outlives OwnState's
 * full-rate recent window. Fed from own samples and from the own state each report carries
 * (report.us), so it can be rebuilt from a journal whose old segments hold no own samples.
 * Positions only: {t, lat, lon}, with src 'cyca' on our tracker fixes. Memory is bounded by span / interval.
 */

const {RingBuffer} = require('./track-store');

class OwnTrail {
    constructor({intervalMs = 120e3, maxSpanMs = 120 * 3600e3} = {}) {
        this.intervalMs = intervalMs;
        this.maxSpanMs = maxSpanMs;
        this.buf = new RingBuffer(Math.ceil(maxSpanMs / intervalMs) + 2);
    }

    /** Keep the position unless one is kept within intervalMs of it. Returns whether kept. */
    add(s) {
        if (!s || !Number.isFinite(s.t) || !Number.isFinite(s.lat) || !Number.isFinite(s.lon)) return false;
        const before = this.buf.atOrBefore(s.t);
        if (before && s.t - before.t < this.intervalMs) return false;
        const last = this.buf.latest();
        if (last && last.t > s.t && this.buf.between(s.t, s.t + this.intervalMs - 1).length) return false;
        if (last && s.t < last.t - this.maxSpanMs) return false;
        // A tracker fix keeps its src, so an export can leave it out (lib/export-sources.js).
        this.buf.insert(
            s.src === 'cyca' ? {t: s.t, lat: s.lat, lon: s.lon, src: 'cyca'} : {t: s.t, lat: s.lat, lon: s.lon}
        );
        this.buf.trimBefore(this.buf.latest().t - this.maxSpanMs);
        return true;
    }

    between(fromT, toT) {
        return this.buf.between(fromT, toT);
    }

    /** Drop the positions from source `src` (our tracker fixes, 'cyca'). Returns how many. */
    dropSource(src) {
        return this.buf.removeWhere((x) => x.src === src);
    }

    clear() {
        this.buf = new RingBuffer(this.buf.capacity);
    }
}

module.exports = {OwnTrail};
