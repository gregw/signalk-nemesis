'use strict';
/* global DERIVE */
/*
 * Drawing helpers shared by the tabs (ported from the prototype): hull icons, strip
 * charts, colours, escaping. Pure string builders, no DOM access.
 */
// eslint-disable-next-line no-unused-vars
const DRAW = (() => {
    const US_COLOR = '#1a2a3a';

    /*
     * A colour per division of the race, in the order the race lists them (Greg, 2026-12-28).
     * Chosen by search for the largest differences, and checked: any two of the first six are
     * at least 19 apart (OKLab x 100), 10 with red-green colour blindness, all eight 14 and 6;
     * all at least 11 from the halos' orange and purple, the selection's pink, our colour and
     * the greys (test/colors.test.js). No purple or orange hull: those are the halos' (2026-12-30).
     * Eight at most: a race has had no more (0 to 6, Cr. Racer).
     */
    const DIV_COLORS = [
        'hsl(204 95% 50%)',
        'hsl(144 45% 42%)',
        'hsl(228 95% 28%)',
        'hsl(300 45% 58%)',
        'hsl(0 65% 22%)',
        'hsl(336 95% 35%)',
        'hsl(300 85% 22%)',
        'hsl(300 98% 58%)'
    ];
    // Boats of no known division: sailing, or any other vessel.
    const SAILING_COLOR = '#66717d';
    const OTHER_COLOR = '#a7afb8';

    /** The colour of a boat {division, sailing}, given the race's divisions in order. */
    function colorOf({division, sailing}, divisions) {
        const c = division == null ? undefined : DIV_COLORS[divisions.indexOf(division)];
        return c || (sailing ? SAILING_COLOR : OTHER_COLOR);
    }

    /**
     * The key to the colours of the boats shown, as SVG down from (x, y): a line per division,
     * then the sailing and other vessels of none. '' with no division shown.
     */
    function colorKey(boats, x, y, font, ink, halo) {
        const names = new Map(); // colour -> label
        for (const b of boats) {
            if (b.isUs) continue;
            const known = DIV_COLORS.includes(b.color);
            names.set(b.color, known ? `Div ${b.division}` : b.color === SAILING_COLOR ? 'sailing' : 'other');
        }
        const order = [...DIV_COLORS, SAILING_COLOR, OTHER_COLOR].filter((c) => names.has(c));
        if (!DIV_COLORS.includes(order[0])) return '';
        return (
            '<g class="colorkey">' +
            order
                .map(
                    (c, k) =>
                        `<circle cx="${x + 4}" cy="${y + 14 * k}" r="4" fill="${c}"/>` +
                        `<text x="${x + 12}" y="${y + 14 * k + 3.5}" font-family="${font}" font-size="10" fill="${ink}" stroke="${halo}" stroke-width="3" paint-order="stroke">${esc(names.get(c))}</text>`
                )
                .join('') +
            '</g>'
        );
    }

    /** A boat's colour at full saturation, for the selected boat's track; ours and the greys have none. */
    const vivid = (color) => color.replace(/^(hsl\([\d.]+) [\d.]+%/, '$1 100%');

    /**
     * A report from a race tracker (YB units through the CYCA feed, src 'cyca'), not heard
     * on AIS: drawn hollow, as an outline hull or a ring, so the two can be told apart.
     */
    const isTracker = (r) => !!r && r.src != null && r.src !== 'ais';
    /** Fill and stroke for a current hull: solid for AIS and us, hollow for a tracker fix. */
    function hullStyle(r, color, strokeW) {
        return isTracker(r)
            ? `fill="#fff" fill-opacity="0.85" stroke="${color}" stroke-width="${(strokeW + 1).toFixed(1)}"`
            : `fill="${color}" stroke="#fff" stroke-width="${strokeW}"`;
    }
    /** The key for hollow tracker fixes, for a tab's info line. */
    const TRACKER_KEY = '<span class="trkkey">&#9675; tracker (YB)</span>';

    /* Top-view hull outline, forward = +x, length about size (prototype boatIcon). */
    const HULL = [
        [0.58, 0],
        [0.34, 0.2],
        [0.08, 0.34],
        [-0.18, 0.34],
        [-0.4, 0.27],
        [-0.55, 0.21],
        [-0.55, -0.21],
        [-0.4, -0.27],
        [-0.18, -0.34],
        [0.08, -0.34],
        [0.34, -0.2]
    ];
    function boatIcon(px, py, ang, size) {
        const c = Math.cos(ang);
        const s = Math.sin(ang);
        const BEAM = 0.7;
        return HULL.map(([lx, ly0]) => {
            const ly = ly0 * BEAM;
            return `${(px + (lx * c - ly * s) * size).toFixed(1)},${(py + (lx * s + ly * c) * size).toFixed(1)}`;
        }).join(' ');
    }

    /** Bow-up hull for the boat list. */
    function listIcon(color) {
        return `<svg width="26" height="26" viewBox="0 0 26 26"><polygon points="${boatIcon(13, 13, -Math.PI / 2, 21)}" fill="${color}" stroke="#fff" stroke-width="1"/></svg>`;
    }

    /*
     * Relative performance halo round a boat at (cx, cy), hull length len (tab-geo.js
     * perfHalo explains it; tools/halo-examples.js draws the wiki's examples with it).
     * avg and now are m/s gained on us (null for none): avg a disc with no border, now a ring
     * with no fill on the same scale, left out when the two are the same (same colour, radii
     * within PERF_SAME_PX). Orange gaining, purple losing, grey level (within PERF_LEVEL_MS
     * either way, 2026-12-21); only the size shows how much, full at PERF_FULL_MS.
     * opts: base (the basemap, for its colours: PERF_COLORS), id (data-id), dashed (the ring dashed: a boat with no TCF when TCF is ticked).
     */
    const PERF_KN = 1852 / 3600;
    const PERF_FULL_MS = 2 * PERF_KN; // grows up to 2 kn (Greg, 2026-12-21; was 1 kn)
    /*
     * Orange a boat faster than us, purple a slower one (Greg, 2026-12-30; was green and red,
     * which look the same with red-green colour blindness), in shades that show on each
     * basemap. edge: a pale line under the ring, on map tiles.
     */
    const PERF_COLORS = {
        white: {faster: '#e66100', slower: '#6a3fc0'},
        dark: {faster: '#ff9a4d', slower: '#c4adff'},
        osm: {faster: '#c94a00', slower: '#5a2fb0', edge: '#ffffff'},
        sea: {faster: '#c94a00', slower: '#5a2fb0', edge: '#ffffff'}
    };
    const perfColors = (base) => PERF_COLORS[base] || PERF_COLORS.white;
    /** The selected boat: its hull's outline (style.css .hi has the same) and the fix ringed. */
    const SEL_COLOR = '#ff2d9b';
    const PERF_LEVEL = '#8a9099';
    const PERF_LEVEL_MS = (0.1 * 1852) / 3600; // 0.1 kn, either way: level (Greg)
    const PERF_SAME_PX = 1;
    // The disc's fill: one strength whatever the value (2026-12-21, Greg); strong enough to
    // see without a border.
    const PERF_FILL = 0.5;
    // 0.23 len a knot, as since 2026-12-16; the largest 1.06 len at 2 kn.
    const perfRadius = (dv, len) => len * (0.6 + (0.23 * Math.min(PERF_FULL_MS, Math.abs(dv))) / PERF_KN);
    const perfColour = (dv, c) => (Math.abs(dv) <= PERF_LEVEL_MS ? PERF_LEVEL : dv > 0 ? c.faster : c.slower);
    function perfHalo(cx, cy, len, avg, now, opts = {}) {
        const c = perfColors(opts.base);
        const dash = opts.dashed ? ' stroke-dasharray="3 2"' : '';
        const at = `data-id="${esc(opts.id ?? '')}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}"`;
        let s = '';
        if (avg != null)
            s += `<circle class="perf" ${at} data-dv="${avg.toFixed(4)}" r="${perfRadius(avg, len).toFixed(1)}" fill="${perfColour(avg, c)}" fill-opacity="${PERF_FILL}" stroke="none"/>`;
        const same =
            avg != null &&
            now != null &&
            perfColour(now, c) === perfColour(avg, c) &&
            Math.abs(perfRadius(now, len) - perfRadius(avg, len)) < PERF_SAME_PX;
        if (now != null && !same) {
            const r = perfRadius(now, len).toFixed(1);
            if (c.edge)
                s += `<circle class="perfedge" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="none" stroke="${c.edge}" stroke-width="4.5" stroke-opacity="0.8"${dash}/>`;
            s += `<circle class="perfnow" ${at} data-dv="${now.toFixed(4)}" r="${r}" fill="none" stroke="${perfColour(now, c)}" stroke-width="2" stroke-opacity="0.9"${dash}/>`;
        }
        return s;
    }
    /** The key to the halos' colours, two lines down from (x, y), as colorKey's. */
    function perfKey(base, x, y, font, ink, halo) {
        const c = perfColors(base);
        return (
            '<g class="perfkey">' +
            [
                [c.faster, 'faster than us'],
                [c.slower, 'slower than us']
            ]
                .map(
                    ([col, label], k) =>
                        `<circle cx="${x + 4}" cy="${y + 14 * k}" r="4" fill="${col}" fill-opacity="${PERF_FILL}" stroke="${col}" stroke-width="1.5"/>` +
                        `<text x="${x + 12}" y="${y + 14 * k + 3.5}" font-family="${font}" font-size="10" fill="${ink}" stroke="${halo}" stroke-width="3" paint-order="stroke">${label}</text>`
                )
                .join('') +
            '</g>'
        );
    }

    const W = 100;
    const H = 30;
    const TAPER_STEPS = 8;

    /**
     * Age-tapered line segments [[x1, y1, x2, y2, f]] (f: 1 newest .. 0 oldest), drawn as
     * one path per taper step rather than one element per segment: thousands of
     * elements cost far more to parse than the few paths do (render budget).
     */
    function taper(segs, color, wMin, wMax, opMin, opMax, extra = '') {
        const d = new Array(TAPER_STEPS).fill('');
        for (const [x1, y1, x2, y2, f] of segs) {
            const k = Math.min(TAPER_STEPS - 1, Math.max(0, Math.floor(f * TAPER_STEPS)));
            d[k] += `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
        }
        let out = '';
        for (let k = 0; k < TAPER_STEPS; k++) {
            if (!d[k]) continue;
            const f = (k + 0.5) / TAPER_STEPS;
            out +=
                `<path d="${d[k]}" fill="none" stroke="${color}" stroke-width="${(wMin + (wMax - wMin) * f).toFixed(2)}" ` +
                `opacity="${(opMin + (opMax - opMin) * f).toFixed(2)}" stroke-linecap="round"${extra}/>`;
        }
        return out;
    }

    // Shared mapping of a strip chart: x by time (read left to right, now at the right
    // edge), y by value.
    function mapper(lo, hi, nowT, periodMs) {
        const pad = (hi - lo) * 0.06;
        const L = lo - pad;
        const U = hi + pad;
        return {
            X: (t) => W - 1 - Math.max(0, Math.min(1, (nowT - t) / Math.max(1, periodMs))) * (W - 2),
            Y: (v) => H - 1 - ((v - L) / (U - L)) * (H - 2)
        };
    }

    /**
     * Strip chart, read left to right with the newest on the RIGHT, comet taper (thick and solid recent, thin and faint
     * old). pts = [{t, v, src?}] oldest first (v may be null). Lines bridge gaps up to
     * staleMs. With fixDots, a small dot marks every report: solid for AIS, a ring for a
     * tracker fix (as on Chart).
     */
    function spark(pts, color, lo, hi, nowT, periodMs, staleMs, fixDots = false) {
        const valid = pts.filter((p) => p.v != null && Number.isFinite(p.v));
        if (!valid.length || !(hi > lo))
            return `<svg class="spk" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"></svg>`;
        const {X, Y} = mapper(lo, hi, nowT, periodMs);
        const zero =
            lo < 0 && hi > 0
                ? `<line x1="1" y1="${Y(0).toFixed(1)}" x2="${W - 1}" y2="${Y(0).toFixed(1)}" stroke="#d0d9e4" vector-effect="non-scaling-stroke"/>`
                : '';
        const segs = [];
        for (let k = 0; k < valid.length - 1; k++) {
            const a = valid[k];
            const b = valid[k + 1];
            if (b.t - a.t > staleMs) continue;
            const f = (DERIVE.ageFrac(a.t, nowT, periodMs) + DERIVE.ageFrac(b.t, nowT, periodMs)) / 2;
            segs.push([X(a.t), Y(a.v), X(b.t), Y(b.v), f]);
        }
        const lines = taper(segs, color, 0.6, 3.6, 0.18, 1, ' vector-effect="non-scaling-stroke"');
        const last = valid[valid.length - 1];
        // Zero-length round-capped lines stay circular when the chart is stretched; a ring
        // is a white one on a coloured one.
        const cap = (x, y, w, c, op) =>
            `<line x1="${x}" y1="${y}" x2="${x}" y2="${y}" stroke="${c}" stroke-width="${w}" stroke-linecap="round" opacity="${op}" vector-effect="non-scaling-stroke"/>`;
        let dots = '';
        if (fixDots)
            for (const p of valid) {
                if (p === last) continue;
                const [px, py] = [X(p.t).toFixed(2), Y(p.v).toFixed(2)];
                const op = (0.35 + 0.65 * DERIVE.ageFrac(p.t, nowT, periodMs)).toFixed(2);
                dots += isTracker(p)
                    ? `<g class="fx trk">${cap(px, py, 5.5, color, op)}${cap(px, py, 2.5, '#fff', op)}</g>`
                    : `<g class="fx ais">${cap(px, py, 4.5, color, op)}</g>`;
            }
        const x = X(last.t).toFixed(2);
        const y = Y(last.v).toFixed(2);
        // A zero-length round-capped line stays circular when the chart is stretched.
        const dot = isTracker(last)
            ? `<g class="dot">${cap(x, y, 7, color, 1)}${cap(x, y, 3.5, '#fff', 1)}</g>`
            : `<line class="dot" x1="${x}" y1="${y}" x2="${x}" y2="${y}" stroke="${color}" stroke-width="6" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
        return `<svg class="spk" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${zero}${lines}${dots}${dot}</svg>`;
    }

    /** The latest value and its position as fractions of the chart box (same mapping as spark). */
    function latestPos(pts, lo, hi, nowT, periodMs) {
        if (!(hi > lo)) return null;
        for (let i = pts.length - 1; i >= 0; i--) {
            const v = pts[i].v;
            if (v != null && Number.isFinite(v)) {
                const {X, Y} = mapper(lo, hi, nowT, periodMs);
                return {v, xf: X(pts[i].t) / W, yf: Y(v) / H};
            }
        }
        return null;
    }

    /** [min, max] of the finite values in a chart series. */
    function extent(pts) {
        let a = Infinity;
        let z = -Infinity;
        for (const p of pts) {
            if (p.v == null || !Number.isFinite(p.v)) continue;
            if (p.v < a) a = p.v;
            if (p.v > z) z = p.v;
        }
        return [a, z];
    }

    // Chart range limits (Setup, Data: Limit strip chart ranges): a lead or TCF Net chart at most
    // this many nm high per hour of period; a VMG or SOG chart at most this many kn.
    const LEAD_NM_PER_H = 5;
    const SPEED_SPAN_KN = 10;

    /**
     * A chart window of height span for series pts with extent mm: centred on the extent
     * when it fits, else (a capped column) centred on the latest value, so now stays in view.
     */
    function windowOf(pts, mm, span) {
        if (!(mm[1] >= mm[0]) || mm[1] - mm[0] <= span) return centred(mm, span);
        for (let i = pts.length - 1; i >= 0; i--) {
            const v = pts[i].v;
            if (v != null && Number.isFinite(v)) return [v - span / 2, v + span / 2];
        }
        return centred(mm, span);
    }

    /** A window of the given height centred on a series' extent. */
    function centred(mm, span) {
        if (!(mm[1] >= mm[0])) return [-span / 2, span / 2];
        const mid = (mm[0] + mm[1]) / 2;
        return [mid - span / 2, mid + span / 2];
    }

    /**
     * The latest value's label (p from latestPos), at the right edge of the chart, level
     * with the latest dot: above it, or below it when the dot is near the top, so it stays
     * inside the row.
     */
    function chip(p, fmt, cls = '') {
        if (!p) return '';
        p = {...p, yf: Math.max(0, Math.min(1, p.yf))};
        const ty = p.yf < 0.45 ? '4px' : 'calc(-100% - 3px)';
        return `<span class="cv ${cls}" style="right:2px;top:${(p.yf * 100).toFixed(1)}%;transform:translateY(${ty})">${fmt(p.v)}</span>`;
    }

    /** Column header text for a shared chart height. */
    function fmtSpan(v, u) {
        return `&#8597; ${v < 1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : Math.round(v)} ${u}`;
    }

    function esc(s) {
        return String(s).replace(
            /[&<>"']/g,
            (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]
        );
    }

    /*
     * Arrows on a wind ladder's central rung, (x1, y1) to (x2, y2) on screen, pointing the
     * way the wind blows (downwind) along unit (ux, uy), as wind arrows conventionally do
     * (decided 2026-12-07): three, at a fifth, half and four fifths along, so upwind and
     * downwind read at a glance whichever way the ladder lies. Paths, not lines, so they
     * are not taken for rungs. halo: the colour of an edge round them, or none.
     */
    function windArrows(x1, y1, x2, y2, ux, uy, color, halo) {
        const L = 16;
        const hw = 4;
        let out = '';
        for (const f of [0.2, 0.5, 0.8]) {
            const bx = x1 + (x2 - x1) * f;
            const by = y1 + (y2 - y1) * f;
            const tx = bx + ux * L;
            const ty = by + uy * L;
            const hx = tx - ux * 6;
            const hy = ty - uy * 6;
            const p = (x, y) => `${x.toFixed(1)} ${y.toFixed(1)}`;
            const d = `M${p(bx, by)}L${p(hx, hy)}M${p(tx, ty)}L${p(hx - uy * hw, hy + ux * hw)}L${p(hx + uy * hw, hy - ux * hw)}Z`;
            if (halo)
                out += `<path d="${d}" stroke="${halo}" stroke-width="4.5" stroke-opacity="0.7" stroke-linejoin="round"/>`;
            out +=
                `<path class="windarrow" d="${d}" ` +
                `fill="${color}" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>`;
        }
        return out;
    }

    /** Signed number with a real minus sign, or an en dash when missing. */
    /*
     * The first letter or digit of each word of a boat's name, as capitals (Min River (DH):
     * MR). A part in brackets is not counted, nor a word with neither (&). '' for a boat
     * known only by its number.
     */
    function initials(name) {
        const whole = String(name || '');
        if (/^\d+$/.test(whole.trim())) return '';
        const of = (s) =>
            s
                .split(/\s+/)
                .map((w) => (/[\p{L}\p{N}]/u.exec(w) || [''])[0])
                .join('')
                .toUpperCase();
        return of(whole.replace(/\([^)]*\)/g, ' ')) || of(whole);
    }

    function signed(v, digits) {
        if (v == null || !Number.isFinite(v)) return '&ndash;';
        const r = Number(v.toFixed(digits));
        return (r > 0 ? '+' : r < 0 ? '&minus;' : '') + Math.abs(r).toFixed(digits);
    }

    return {
        windArrows,
        US_COLOR,
        DIV_COLORS,
        SAILING_COLOR,
        OTHER_COLOR,
        colorOf,
        colorKey,
        vivid,
        boatIcon,
        isTracker,
        hullStyle,
        perfHalo,
        perfKey,
        PERF_COLORS,
        SEL_COLOR,
        perfRadius,
        PERF_FULL_MS,
        PERF_SAME_PX,
        PERF_LEVEL_MS,
        TRACKER_KEY,
        listIcon,
        taper,
        spark,
        latestPos,
        extent,
        centred,
        windowOf,
        LEAD_NM_PER_H,
        SPEED_SPAN_KN,
        chip,
        fmtSpan,
        esc,
        initials,
        signed
    };
})();
