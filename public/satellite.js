(function (root) {
    'use strict';
    /*
     * Placing the Bureau of Meteorology's satellite tiles on the Chart (lib/satellite.js
     * fetches them). A frame is a latitude/longitude grid: page k's pixel (i, j) spans
     * lon0 + i dlon to lon0 + (i + 1) dlon and lat0 - j dlat to lat0 - (j + 1) dlat, dlon and
     * dlat page 0's scaled by its size over page k's (GeoTIFF PixelIsArea, the tie point at
     * the corner of pixel 0, 0). On the Chart's Mercator a tile is as wide, but its rows are
     * spread unevenly: each is resampled once (rowsFor) into a Mercator-even grid.
     */
    // Live (the time shown this near now; fetched only then), as radar (public/radar.js), but
    // a frame arrives about 13 minutes after its time and they come every 10: up to 40
    // minutes old is current. Further back, the frames held from then (kept as long as the
    // track history, decided 2026-12-20): one stands until the next would have been due.
    const NEAR_NOW_MS = 15 * 60e3;
    const MAX_AGE_MS = 40 * 60e3;
    const MAX_AHEAD_MS = 5 * 60e3;
    const PAST_AGE_MS = 20 * 60e3;

    const toRad = (d) => (d * Math.PI) / 180;
    const mercY = (lat) => {
        const s = Math.sin(toRad(Math.max(-85, Math.min(85, lat))));
        return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    };
    const invMercLat = (wy) => (2 * Math.atan(Math.exp((0.5 - wy) * 2 * Math.PI)) - Math.PI / 2) * (180 / Math.PI);

    /** A tile 'page.col.row' of frame f: its bounds (degrees) and its pixels in the tile. */
    function tileBounds(f, id) {
        const [k, c, r] = id.split('.').map(Number);
        const p = f.pages[k];
        if (!p) return null;
        const dlon = (f.geo.dlon * f.pages[0].w) / p.w;
        const dlat = (f.geo.dlat * f.pages[0].h) / p.h;
        const sw = Math.min(p.tw, p.w - c * p.tw);
        const sh = Math.min(p.th, p.h - r * p.th);
        if (!(sw > 0 && sh > 0)) return null;
        const west = f.geo.lon0 + c * p.tw * dlon;
        const north = f.geo.lat0 - r * p.th * dlat;
        return {k, west, east: west + sw * dlon, north, south: north - sh * dlat, sw, sh, dlat};
    }

    /**
     * For a tile of b (tileBounds) drawn h rows high on the Mercator grid: the tile row
     * each output row shows (nearest).
     */
    function rowsFor(b, h) {
        const y0 = mercY(b.north);
        const y1 = mercY(b.south);
        const out = new Array(h);
        for (let j = 0; j < h; j++) {
            const lat = invMercLat(y0 + ((j + 0.5) / h) * (y1 - y0));
            out[j] = Math.max(0, Math.min(b.sh - 1, Math.floor((b.north - lat) / b.dlat)));
        }
        return out;
    }

    /** How many rows a tile is drawn in: about its own, as Mercator stretches it. */
    function heightFor(b) {
        return Math.max(1, Math.round((b.sw * (mercY(b.south) - mercY(b.north))) / ((b.east - b.west) / 360)));
    }

    /**
     * Cloud (infrared, visible): its brightness as its opacity, so clear sky shows the chart
     * through. In IDE00431 at night (checked 2026-12-19) clear subtropical sea and land are
     * 55 to 75 of 255, thick cloud 150 to 220; but infrared is temperature, so the cold
     * Southern Ocean and low warm cloud are both 80 to 100. Below 90 is left clear: high and
     * thick cloud shows, low stratus does not. Bytes RGBA, in place.
     */
    function cloudAlpha(px) {
        for (let o = 0; o < px.length; o += 4) {
            const v = Math.max(px[o], px[o + 1], px[o + 2]);
            px[o + 3] = Math.max(0, Math.min(230, Math.round((v - 90) * 2.1)));
        }
        return px;
    }

    /** The tiles of page k of frame f over a box (degrees), as 'k.col.row'; none off the grid. */
    function tilesOver(f, k, west, south, east, north) {
        const p = f.pages[k];
        if (!p) return [];
        const dlon = (f.geo.dlon * f.pages[0].w) / p.w;
        const dlat = (f.geo.dlat * f.pages[0].h) / p.h;
        const c0 = Math.max(0, Math.floor((west - f.geo.lon0) / dlon / p.tw));
        const c1 = Math.min(Math.ceil(p.w / p.tw) - 1, Math.floor((east - f.geo.lon0) / dlon / p.tw));
        const r0 = Math.max(0, Math.floor((f.geo.lat0 - north) / dlat / p.th));
        const r1 = Math.min(Math.ceil(p.h / p.th) - 1, Math.floor((f.geo.lat0 - south) / dlat / p.th));
        const out = [];
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(`${k}.${c}.${r}`);
        return out;
    }

    /**
     * Which page of frame f to draw over the box: the finest whose tiles over it are all held
     * (ready(id) says whether one is also read), so pages never overlap: a partly transparent
     * tile over another would show darker. Until one is read, the finest held. Returns
     * {k, ids} or null.
     */
    function pageFor(f, box, ready) {
        const held = new Set(f.tiles);
        let fallback = null;
        for (let k = 0; k < f.pages.length; k++) {
            const ids = tilesOver(f, k, box.west, box.south, box.east, box.north);
            if (!ids.length || !ids.every((id) => held.has(id))) continue;
            // Every one asked, not just up to the first not read: asking starts its read.
            if (ids.map(ready).every(Boolean)) return {k, ids};
            if (!fallback) fallback = {k, ids};
        }
        return fallback;
    }

    /** Whether frame time ft shows at the Chart's time t, now being now. */
    function shownAt(ft, t, now) {
        if (now - t <= NEAR_NOW_MS) return ft <= t + MAX_AHEAD_MS && t - ft <= MAX_AGE_MS;
        return ft <= t && t - ft <= PAST_AGE_MS;
    }

    /** The want the snapshot poll carries: 'product,west,south,east,north,degrees a pixel'. */
    function wantOf(product, west, south, east, north, degPerPx) {
        return (
            product +
            ',' +
            [west, south, east, north].map((x) => x.toFixed(3)).join(',') +
            ',' +
            degPerPx.toPrecision(3)
        );
    }

    /** Whether two wants (wantOf) are of about the same view, as when it only follows our boat. */
    function sameWant(a, b) {
        const [p, ...x] = a.split(',');
        const [q, ...y] = b.split(',');
        const near = 0.1 * (y[2] - y[0]); // degrees: a tenth of the view's width
        return p === q && [0, 1, 2, 3].every((k) => Math.abs(x[k] - y[k]) <= near);
    }

    const SAT = {
        NEAR_NOW_MS,
        MAX_AGE_MS,
        MAX_AHEAD_MS,
        PAST_AGE_MS,
        tileBounds,
        rowsFor,
        heightFor,
        cloudAlpha,
        tilesOver,
        pageFor,
        shownAt,
        wantOf,
        sameWant
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = SAT;
    else root.SAT = SAT;
})(this);
