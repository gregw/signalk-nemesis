(function (root) {
    'use strict';
    /*
     * Ocean current maps on the Chart (View, Current; lib/current.js fetches them): which map
     * is for the time shown, the current at a place, and where the arrows go.
     */
    const MAX_APART_MS = 7 * 86400e3; // a map further from the time shown says little
    const MIN_STEP_PX = 44; // arrows are this to twice this apart

    /** The map of maps ([{f, t}]) nearest in time to t, or null. Eddies move slowly: either side. */
    function pick(maps, t) {
        let best = null;
        for (const m of maps || []) if (!best || Math.abs(m.t - t) <= Math.abs(best.t - t)) best = m;
        return best && Math.abs(best.t - t) <= MAX_APART_MS ? best : null;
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
     * The spacing of the arrows in Mercator world units, at scale px a unit: a power of 2, so
     * they stay at the same places while the Chart is moved, and only double when zoomed.
     */
    const stepFor = (scale) => Math.pow(2, -Math.floor(Math.log2(scale / MIN_STEP_PX)));

    const CUR = {MAX_APART_MS, MIN_STEP_PX, pick, at, stepFor};
    if (typeof module !== 'undefined' && module.exports) module.exports = CUR;
    else root.CUR = CUR;
})(this);
