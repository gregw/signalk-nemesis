(function (root) {
    'use strict';
    /*
     * Placing a Bureau of Meteorology radar frame on the Chart (lib/radar.js fetches them).
     *
     * A frame is 512 x 512 px, the radar at pixel (256, 256), north up, range / 256 km a
     * pixel (measured 2026-12-19 from the Bureau's range-ring overlays: lib/radar.js). The
     * Bureau does not say how the image is projected; it is taken here as azimuthal
     * equidistant about the radar (a pixel's distance from the centre is its ground
     * distance, its direction the true bearing). Checked 2026-12-19 in headless Chromium by
     * drawing the coastline of the Bureau's own background overlays as a frame over the OSM
     * coast near Port Macquarie: from Grafton at 512 km (about 190 km away) on it, from
     * Brisbane at 512 km (about 400 km away, near the frame's edge) within a pixel (2 km).
     *
     * The Chart is Web Mercator, so each frame is resampled once into a Mercator grid over
     * the frame's latitude and longitude bounds; that grid then scales with the map like a
     * tile.
     */
    const GEO = typeof module !== 'undefined' && module.exports ? require('./geo.js') : root.GEO;

    const SIZE = 512;
    const CENTRE_PX = 256;
    // Each frame carries a copyright banner across its top (grey, rows 0 to 15) and a
    // caption across its bottom (black text, rows 496 to 511; measured 2026-12-19 on
    // IDR282, IDR713, IDR041 and IDR714 frames). Left out on the Chart, where they would lie
    // across the map; the Chart credits the Bureau in its corner instead.
    const TOP_PX = 16;
    const BOTTOM_PX = 494;
    // Live (the time shown this near now): a frame up to MAX_AGE_MS older than the time shown
    // (the Bureau's come every 5 minutes, a few minutes after their time) or a little newer.
    // Images are fetched only then (decided 2026-12-19: current radar only).
    const NEAR_NOW_MS = 15 * 60e3;
    const MAX_AGE_MS = 15 * 60e3;
    const MAX_AHEAD_MS = 5 * 60e3;
    // Further back, the frames held from then (kept as long as the track history, decided
    // 2026-12-20): the newest at or before the time shown, standing until the next would have
    // been due, so a time nobody watched shows none rather than an old one.
    const PAST_AGE_MS = 10 * 60e3;

    const kmPerPx = (rangeKm) => rangeKm / 256;
    const toRad = (d) => (d * Math.PI) / 180;
    const mercY = (lat) => {
        const s = Math.sin(toRad(Math.max(-85, Math.min(85, lat))));
        return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    };
    const invMercLat = (wy) => (2 * Math.atan(Math.exp((0.5 - wy) * 2 * Math.PI)) - Math.PI / 2) * (180 / Math.PI);

    /** The frame pixel (continuous: pixel i spans i to i + 1) showing lat, lon. */
    function framePixel(site, rangeKm, lat, lon) {
        const d = GEO.distance(site, {lat, lon}) / 1000 / kmPerPx(rangeKm);
        const b = GEO.bearing(site, {lat, lon});
        return [CENTRE_PX + 0.5 + d * Math.sin(b), CENTRE_PX + 0.5 - d * Math.cos(b)];
    }

    /** The ground point at a frame pixel (continuous). */
    function pixelPoint(site, rangeKm, px, py) {
        const x = px - CENTRE_PX - 0.5;
        const y = CENTRE_PX + 0.5 - py;
        const dKm = Math.hypot(x, y) * kmPerPx(rangeKm);
        return GEO.destination(site, Math.atan2(x, y), dKm * 1000);
    }

    /**
     * The ring at rangeKm round the radar, as BoM draws range rings on its own images
     * (decided 2026-12-20: the picked range on the Chart, beside the coverage outline): n
     * points, [lat, lon], each rangeKm from the site, as the frames are projected.
     */
    function ring(site, rangeKm, n = 120) {
        const out = [];
        for (let k = 0; k < n; k++) {
            const p = GEO.destination(site, (2 * Math.PI * k) / n, rangeKm * 1000);
            out.push([p.lat, p.lon]);
        }
        return out;
    }

    /** The frame's {north, south, west, east} bounds, degrees, from points round its edge. */
    function bounds(site, rangeKm) {
        let north = -90;
        let south = 90;
        let west = 180;
        let east = -180;
        const N = 32;
        for (let k = 0; k <= N; k++) {
            const v = (k / N) * SIZE;
            for (const [px, py] of [
                [v, 0],
                [v, SIZE],
                [0, v],
                [SIZE, v]
            ]) {
                const p = pixelPoint(site, rangeKm, px, py);
                north = Math.max(north, p.lat);
                south = Math.min(south, p.lat);
                west = Math.min(west, p.lon);
                east = Math.max(east, p.lon);
            }
        }
        return {north, south, west, east};
    }

    /**
     * Resample frame pixels (RGBA, SIZE x SIZE) into a w x h Mercator grid over b (from
     * bounds()), nearest pixel; outside the frame transparent. Returns RGBA bytes.
     */
    function reproject(src, site, rangeKm, b, w, h) {
        const out = new Uint8ClampedArray(w * h * 4);
        const y0 = mercY(b.north);
        const y1 = mercY(b.south);
        for (let j = 0; j < h; j++) {
            const lat = invMercLat(y0 + ((j + 0.5) / h) * (y1 - y0));
            for (let i = 0; i < w; i++) {
                const lon = b.west + ((i + 0.5) / w) * (b.east - b.west);
                const [px, py] = framePixel(site, rangeKm, lat, lon);
                const sx = Math.floor(px);
                const sy = Math.floor(py);
                if (sx < 0 || sy < TOP_PX || sx >= SIZE || sy >= BOTTOM_PX) continue;
                const s = (sy * SIZE + sx) * 4;
                const o = (j * w + i) * 4;
                out[o] = src[s];
                out[o + 1] = src[s + 1];
                out[o + 2] = src[s + 2];
                out[o + 3] = src[s + 3];
            }
        }
        return out;
    }

    /**
     * The frame to show at time t (the Chart's time), or null. Live (t within NEAR_NOW_MS of
     * now): the newest at or before t, not more than MAX_AGE_MS before it; with none, the
     * first up to MAX_AHEAD_MS after it. Further back: the newest at or before t, not more
     * than PAST_AGE_MS before it. frames sorted by t.
     */
    function frameAt(frames, t, now) {
        if (!Array.isArray(frames)) return null;
        if (!(now - t <= NEAR_NOW_MS)) {
            for (let k = frames.length - 1; k >= 0; k--)
                if (frames[k].t <= t) return t - frames[k].t <= PAST_AGE_MS ? frames[k] : null;
            return null;
        }
        let ahead = null;
        for (let k = frames.length - 1; k >= 0; k--) {
            const f = frames[k];
            if (f.t > t) {
                if (f.t <= t + MAX_AHEAD_MS) ahead = f;
                continue;
            }
            return t - f.t <= MAX_AGE_MS ? f : ahead;
        }
        return ahead;
    }

    const RADAR = {
        SIZE,
        CENTRE_PX,
        TOP_PX,
        BOTTOM_PX,
        MAX_AGE_MS,
        MAX_AHEAD_MS,
        NEAR_NOW_MS,
        PAST_AGE_MS,
        kmPerPx,
        ring,
        framePixel,
        pixelPoint,
        bounds,
        reproject,
        frameAt
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = RADAR;
    else root.RADAR = RADAR;
})(this);
