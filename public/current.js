(function (root) {
    'use strict';
    /*
     * Ocean current maps on the Chart (View, Current; lib/current.js fetches them): which map
     * is for the time shown, the current at a place, and where the arrows go.
     */
    const MAX_APART_MS = 7 * 86400e3; // a map further from the time shown says little
    // Arrows are at least this far apart, up to twice it: closer when zoomed out, where that
    // shows more of the map (Greg, 2026-12-29), than when closer than the map's own points.
    const MIN_STEP_PX = 24;
    const NEAR_STEP_PX = 44;

    /** The map of maps ([{f, t}]) nearest in time to t, or null. Eddies move slowly: either side. */
    function pick(maps, t) {
        let best = null;
        for (const m of maps || []) if (!best || Math.abs(m.t - t) <= Math.abs(best.t - t)) best = m;
        return best && Math.abs(best.t - t) <= MAX_APART_MS ? best : null;
    }

    /**
     * What is before the map f of c (the snapshot's current): held, the one held before it or
     * null, and fetch, whether the server may get one from between them (lib/current.js want()).
     */
    function before(c, f) {
        const k = c.maps.findIndex((x) => x.f === f);
        if (k < 0) return {held: null, fetch: false};
        const held = c.maps[k - 1] || null;
        const t = c.maps[k].t;
        const fetch =
            c.from != null &&
            t - 86400e3 >= c.from &&
            !(c.none || []).includes(f) &&
            !(held && t - held.t < 1.5 * 86400e3);
        return {held, fetch};
    }

    /**
     * How old a map of time mt is at t, the time the Chart shows: '75 hours old'. Looking back,
     * the nearest map can be of a later time: '5 hours later'.
     */
    function ageText(mt, t) {
        const h = Math.round((t - mt) / 3600e3);
        const n = Math.abs(h);
        if (!n) return 'under 1 hour old';
        return `${n} hour${n === 1 ? '' : 's'} ${h > 0 ? 'old' : 'later'}`;
    }

    /**
     * The current {u, v} (m/s, east and north) of map m at a place, between the four grid
     * points round it; those with none (land) left out. Null off the map, or when the nearest
     * has none.
     */
    function at(m, lat, lon) {
        const x = (lon - m.lon0) / m.d;
        const y = (lat - m.lat0) / m.d;
        if (!(x >= 0 && y >= 0 && x <= m.w - 1 && y <= m.h - 1)) return null;
        const val = (i, j) => (m.u[j * m.w + i] == null || m.v[j * m.w + i] == null ? null : j * m.w + i);
        if (val(Math.round(x), Math.round(y)) == null) return null;
        const i0 = Math.min(m.w - 2, Math.floor(x));
        const j0 = Math.min(m.h - 2, Math.floor(y));
        let u = 0;
        let v = 0;
        let sum = 0;
        for (const [di, dj] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1]
        ]) {
            const k = val(i0 + di, j0 + dj);
            const wt = Math.abs(1 - di - (x - i0)) * Math.abs(1 - dj - (y - j0));
            if (k == null) continue;
            u += m.u[k] * wt;
            v += m.v[k] * wt;
            sum += wt;
        }
        return sum > 0 ? {u: u / sum, v: v / sum} : null;
    }

    /**
     * The spacing of the arrows in Mercator world units, at scale px a unit, for a map with
     * points d degrees apart: a power of 2, so they stay at the same places while the Chart is
     * moved, and only double or halve when zoomed.
     */
    function stepFor(scale, d) {
        const px = Math.max(MIN_STEP_PX, Math.min(NEAR_STEP_PX, (d / 360) * scale));
        return Math.pow(2, Math.ceil(Math.log2(px / scale)));
    }

    /*
     * Colours by strength (Greg, 2026-12-29), a step each half knot, the last from 2 kn: one
     * hue, further from the background the stronger. Not green to red, which are the halos'.
     */
    const COLORS = ['#5fb8ab', '#2b968a', '#00756a', '#00524a', '#002e29'];
    const COLORS_DARK = ['#5fa89f', '#70bcb1', '#87d2c6', '#a9ebe0', '#ffffff'];
    const WIDTHS = [1.4, 1.7, 2.1, 2.6, 3.1];
    /** Which of them a current of kn knots has. */
    const band = (kn) => Math.max(0, Math.min(COLORS.length - 1, Math.floor(kn * 2)));

    const CUR = {
        MAX_APART_MS,
        MIN_STEP_PX,
        NEAR_STEP_PX,
        COLORS,
        COLORS_DARK,
        WIDTHS,
        pick,
        before,
        ageText,
        at,
        stepFor,
        band
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = CUR;
    else root.CUR = CUR;
})(this);
