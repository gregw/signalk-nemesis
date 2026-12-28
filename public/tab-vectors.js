'use strict';
/* global ND, UNITS, DERIVE, DRAW */
/*
 * Vectors tab (wiki section 3.7): each boat's velocity with Up at the top, the origin
 * zero velocity (Relative, with us at the origin, went with the Mode menu, 2026-12-06). Each
 * report is a hull, fading with age (the tails joining them went, 2026-12-07). The TCF box
 * scales each boat's velocity by our TCF / its TCF, so speeds compare on corrected time; the
 * Wind box draws a wind ladder. The selected boat's true velocity vectors are drawn as
 * dashed shafts, and with another boat selected only it and we are drawn, ours at its
 * report times. Auto-fit: origin plus all shown boats, 10% margin.
 *
 * Rendered content has pointer-events: none; taps hit-test in code against the
 * positions drawn (prototype lesson: never make re-rendered children gesture targets).
 */
(() => {
    const $ = (id) => document.getElementById(id);
    const FONT = 'ui-monospace, Menlo, Consolas, monospace';
    const OWN_STEP_MS = 120e3; // our own track is dense; one hull per 2 min is plenty
    let hits = []; // [{id, t, x, y, newest}] in svg coordinates
    let size = {w: 400, h: 400};
    let drawn = []; // [{id, ts}] the boats drawn and their point times, for browser tests

    const kn = (p, k = 1) => p && {x: UNITS.kn(p.x) * k, y: UNITS.kn(p.y) * k};

    /*
     * With the TCF box (decided 2026-12-07): our TCF over the boat's, as the Chart's TCF box
     * scales its SOG/COG lines, so a boat that owes us time is drawn slower and two boats at
     * the same distance from the origin are going equally fast on corrected time. Ours is 1;
     * so is any boat with either TCF unknown.
     */
    function tcfRatio(b, view) {
        if (!ND.prefs.velTcf || b.isUs) return 1;
        const us = view.all.find((x) => x.isUs);
        const tu = us && us.tcf > 0 ? us.tcf : 1;
        return b.tcf > 0 ? tu / b.tcf : 1;
    }

    function pointsFor(b, view) {
        const out = [];
        const k = tcfRatio(b, view);
        const win = ND.inWindow(b.series, view);
        if (b.isUs) {
            let lastT = -Infinity;
            for (let j = win.length - 1; j >= 0; j--) {
                // newest first, so the latest sample is always kept
                if (!b.atReports && lastT - win[j].t < OWN_STEP_MS && j !== win.length - 1) continue;
                lastT = win[j].t;
                const p = kn(DERIVE.vectorPoint(win[j], null, 'abs', view.upRad), k);
                if (p) out.unshift({t: win[j].t, p});
            }
        } else {
            for (const r of win) {
                const p = kn(DERIVE.vectorPoint(r, null, 'abs', view.upRad), k);
                if (p) out.push({t: r.t, p, src: r.src});
            }
        }
        // The newest point is the boat's current state unless it is older than stale.
        if (out.length && view.now - out[out.length - 1].t <= view.staleMs) out[out.length - 1].newest = true;
        return out;
    }

    /*
     * Our points at the selected boat's report times (decided 2026-12-06): our state at each
     * (view.usAt, as its lead uses), so the two sets of hulls compare like for like. Ours is
     * newest where its is.
     */
    function usAtPoints(sel, view) {
        const out = [];
        for (const q of sel) {
            const u = view.usAt(q.t);
            const p = u && kn(DERIVE.vectorPoint(u, null, 'abs', view.upRad));
            if (p) out.push({t: q.t, p, newest: !!q.newest});
        }
        return out;
    }

    function render(view) {
        const el = $('polar');
        let BW = el.clientWidth;
        let BH = el.clientHeight;
        if (!(BW > 20 && BH > 20)) {
            BW = 400;
            BH = 400;
        }
        size = {w: BW, h: BH};
        el.setAttribute('viewBox', `0 0 ${BW} ${BH}`);
        hits = [];
        const ref =
            DRAW.esc(view.upName) + ' up' + (view.up == null && view.frame !== 'north' ? ' (unknown: north up)' : '');
        $('modeLine').innerHTML = `<b>Vectors</b> &middot; ${ref}`;
        if (!view.snap) {
            el.innerHTML = '';
            $('scaleLine').textContent = '';
            return;
        }

        const draw = [];
        let anyTracker = false;
        const XY = [[0, 0]]; // the origin is always in view
        drawn = [];
        // Another boat selected: just it and us, ours only at its report times.
        const selB = view.sel && view.sel !== ND.OWN_ID ? view.visible.find((b) => b.id === view.sel) : null;
        const selProj = selB ? pointsFor(selB, view) : null;
        for (const b of view.visible) {
            if (selB && b !== selB && !b.isUs) continue;
            const proj = selB && b.isUs ? usAtPoints(selProj, view) : b === selB ? selProj : pointsFor(b, view);
            if (!proj.length) continue;
            for (const q of proj) XY.push([q.p.x, q.p.y]);
            draw.push({b, proj});
            drawn.push({id: b.id, ts: proj.map((q) => q.t), ps: proj.map((q) => q.p)});
        }

        const CX = BW / 2;
        const CY = BH / 2;
        const xs = XY.map((p) => p[0]);
        const ys = XY.map((p) => p[1]);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const cx0 = (minX + maxX) / 2;
        const cy0 = (minY + maxY) / 2;
        const scale = Math.min((BW * 0.8) / Math.max(maxX - minX, 0.1), (BH * 0.8) / Math.max(maxY - minY, 0.1));
        const sx = (x) => CX + (x - cx0) * scale;
        const sy = (y) => CY - (y - cy0) * scale;
        const maxMag = Math.max(0.05, ...XY.map((p) => Math.hypot(p[0], p[1])));
        const step = DERIVE.niceStep(maxMag);
        const oX = sx(0);
        const oY = sy(0);

        let s = `<defs><clipPath id="polclip"><rect x="0" y="0" width="${BW}" height="${BH}"/></clipPath></defs><g clip-path="url(#polclip)">`;
        s += `<line x1="${oX.toFixed(1)}" y1="0" x2="${oX.toFixed(1)}" y2="${BH}" stroke="#8ea3bc" stroke-width="1.2"/>`;
        s += `<line x1="0" y1="${oY.toFixed(1)}" x2="${BW}" y2="${oY.toFixed(1)}" stroke="#c6d3e2"/>`;
        // Ring labels sit along the line from the origin toward the centre of the box.
        let dx = CX - oX;
        let dy = CY - oY;
        const dl = Math.hypot(dx, dy) || 1;
        dx /= dl;
        dy /= dl;
        const ring = (rv, stroke, w, label, fill) => {
            const rr = rv * scale;
            const tx = oX + dx * rr;
            return (
                `<circle cx="${oX.toFixed(1)}" cy="${oY.toFixed(1)}" r="${rr.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${w}"/>` +
                `<text x="${tx.toFixed(1)}" y="${(oY + dy * rr).toFixed(1)}" text-anchor="${tx > BW - 60 ? 'end' : 'start'}" font-family="${FONT}" font-size="11" fill="${fill}">${label}</text>`
            );
        };
        for (let rv = step; rv <= maxMag - step * 0.5; rv += step)
            s += ring(rv, '#aebfd4', 1.1, +rv.toFixed(2), '#5a7290');
        s += ring(maxMag, '#7f95b0', 1.4, +maxMag.toFixed(2) + 'kn', '#42566f');
        s += ladder(view, oX, oY, step * scale, step, BW, BH);

        // Our heading relative to Up, for our hull when it sits at the origin (stopped).
        let usAng = -Math.PI / 2;
        if (view.usNow && Number.isFinite(view.usNow.cogRad)) {
            const brg = view.usNow.cogRad - view.upRad;
            usAng = Math.atan2(-Math.cos(brg), Math.sin(brg));
        }

        const z = (x) => (x.b.id === view.sel ? 2 : x.b.isUs ? 1 : 0); // us, then the selection, on top
        draw.sort((a, b) => z(a) - z(b));
        for (const {b, proj} of draw) {
            const isUs = b.isUs;
            const color = b.color;
            const spanMs = Math.max(1, view.now - proj[0].t);
            const selMul = b.id === view.sel ? 1.5 : 1;
            if (b.id === view.sel) {
                for (const q of proj) {
                    const f = q.newest ? 1 : DERIVE.ageFrac(q.t, view.now, spanMs);
                    s +=
                        `<line x1="${oX.toFixed(1)}" y1="${oY.toFixed(1)}" x2="${sx(q.p.x).toFixed(1)}" y2="${sy(q.p.y).toFixed(1)}" ` +
                        `stroke="${color}" stroke-width="${(0.5 + 3 * f).toFixed(2)}" opacity="${(0.14 + 0.66 * f).toFixed(2)}" stroke-linecap="round" stroke-dasharray="5 4"/>`;
                }
            }
            // Older hulls are grouped into one path per age step (render budget).
            const STEPS = 6;
            const old = new Array(STEPS).fill('');
            const oldTrk = new Array(STEPS).fill('');
            const hiCls = b.id === view.sel ? ' class="hi"' : '';
            // Current hulls see-through too, ours and the selected boat's less so.
            const frontOp = b.id === view.sel ? 1 : isUs ? 0.85 : 0.65;
            let front = '';
            for (const q of proj) {
                const px = sx(q.p.x);
                const py = sy(q.p.y);
                let ang = Math.atan2(py - oY, px - oX); // along the velocity (the shaft)
                if (isUs && q.newest && Math.hypot(px - oX, py - oY) < 2) ang = usAng;
                if (q.newest) {
                    let sz = ((isUs ? 11 : 9) + 4) * 2 * selMul;
                    if (isUs) {
                        sz *= 1.4;
                        front += `<polygon${hiCls} points="${DRAW.boatIcon(px, py, ang, sz)}" fill="${color}" stroke="#fff" stroke-width="1.8" opacity="${frontOp}"/>`;
                        front += `<text x="${px.toFixed(1)}" y="${(py - sz * 0.55 - 6).toFixed(1)}" text-anchor="middle" font-family="${FONT}" font-size="9" fill="${color}">US</text>`;
                    } else {
                        front += `<polygon${hiCls} points="${DRAW.boatIcon(px, py, ang, sz)}" ${DRAW.hullStyle(q, color, 1)} opacity="${frontOp}"/>`;
                        anyTracker = anyTracker || DRAW.isTracker(q);
                    }
                } else {
                    const k = Math.min(STEPS - 1, Math.floor(DERIVE.ageFrac(q.t, view.now, spanMs) * STEPS));
                    const fr = (k + 0.5) / STEPS;
                    const sz = (isUs ? 11 : 9) * (0.45 + 0.55 * fr) * 2 * selMul;
                    const d = 'M' + DRAW.boatIcon(px, py, ang, sz).replace(/ /g, 'L') + 'Z';
                    // Tracker fixes as outlines, in their own path per age step.
                    if (DRAW.isTracker(q)) {
                        anyTracker = true;
                        oldTrk[k] += d;
                    } else old[k] += d;
                }
                hits.push({id: b.id, t: q.t, x: px, y: py, newest: !!q.newest});
            }
            for (let k = 0; k < STEPS; k++) {
                const op = (0.12 + (0.4 * (k + 0.5)) / STEPS).toFixed(2);
                if (old[k]) s += `<path${hiCls} d="${old[k]}" fill="${color}" opacity="${op}"/>`;
                if (oldTrk[k])
                    s += `<path${hiCls} d="${oldTrk[k]}" fill="#fff" fill-opacity="0.6" stroke="${color}" stroke-width="1.2" opacity="${op}"/>`;
            }
            s += front;
        }
        s += DRAW.colorKey(view.visible, 6, 12, FONT, '#42566f', '#fff');
        s += '</g>';
        el.innerHTML = s;
        $('velTcfChk').checked = !!ND.prefs.velTcf;
        $('velWindChk').checked = !!ND.prefs.velWind;
        $('velWindChk').disabled = view.twd == null;
        $('velWindLbl').classList.toggle('off', view.twd == null);
        $('scaleLine').innerHTML =
            `ring ${+step.toFixed(2)}kn  max ~${+maxMag.toFixed(2)}kn` +
            (ND.prefs.velTcf ? ' &middot; TCF corrected' : '') +
            (anyTracker ? ' &middot; ' + DRAW.TRACKER_KEY : '');
    }

    /*
     * Wind ladder (decided 2026-12-07), with the Wind box and our smoothed TWD known: rungs
     * across the wind at the ring step, the one through the origin solid. A hull on a rung
     * is making that many kn toward the wind (+ = upwind; with Up = Downwind, + = downwind),
     * so boats on one rung are making equal VMG to windward. With Up = Upwind or Downwind
     * the rungs are level. oX, oY: the origin in px; stepPx: the step in px.
     */
    function ladder(view, oX, oY, stepPx, step, BW, BH) {
        if (!ND.prefs.velWind || view.twd == null || !(stepPx > 4)) return '';
        const axis = view.frame === 'downwind' ? view.twd + Math.PI : view.twd;
        const up = view.frame === 'downwind' ? -1 : 1; // + is upwind, else downwind
        const b = axis - view.upRad; // on screen, clockwise from up
        const ax = Math.sin(b);
        const ay = -Math.cos(b);
        const corners = [
            [0, 0],
            [BW, 0],
            [0, BH],
            [BW, BH]
        ].map(([x, y]) => (x - oX) * ax + (y - oY) * ay);
        const dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
        let out = '<g class="ladder">';
        for (let k = Math.ceil(Math.min(...corners) / stepPx); k <= Math.floor(Math.max(...corners) / stepPx); k++) {
            const seg = clip(oX + k * stepPx * ax, oY + k * stepPx * ay, -ay, ax, BW, BH);
            if (!seg) continue;
            const [[x1, y1], [x2, y2]] = seg;
            out += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#8fb3d9" stroke-width="${k === 0 ? 1.4 : 0.8}"${k === 0 ? '' : ' stroke-dasharray="5 4"'}/>`;
            // Label at the rung's left end (top end if near vertical), just inside.
            const [lx, ly] = Math.abs(x1 - x2) > 1 ? (x1 < x2 ? [x1, y1] : [x2, y2]) : y1 < y2 ? [x1, y1] : [x2, y2];
            const v = k * step;
            const label = (v > 0 ? '+' : '') + v.toFixed(dp);
            out += `<text x="${Math.min(BW - 30, Math.max(4, lx + 4)).toFixed(1)}" y="${Math.min(BH - 4, Math.max(11, ly - 3)).toFixed(1)}" font-family="${FONT}" font-size="10" fill="#4f7fb3">${label}</text>`;
            // Arrows the way the wind blows on the rung through the origin.
            if (k === 0) out += DRAW.windArrows(x1, y1, x2, y2, -up * ax, -up * ay);
        }
        return out + '</g>';
    }

    /** The part of the line through (x, y) along (dx, dy) inside the box, or null. */
    function clip(x, y, dx, dy, W, H) {
        let lo = -Infinity;
        let hi = Infinity;
        for (const [p, d, max] of [
            [x, dx, W],
            [y, dy, H]
        ]) {
            if (Math.abs(d) < 1e-9) {
                if (p < 0 || p > max) return null;
                continue;
            }
            const a = (0 - p) / d;
            const c = (max - p) / d;
            lo = Math.max(lo, Math.min(a, c));
            hi = Math.min(hi, Math.max(a, c));
        }
        if (!(hi - lo > 1)) return null;
        return [
            [x + lo * dx, y + lo * dy],
            [x + hi * dx, y + hi * dy]
        ];
    }

    /** Nearest drawn point to an svg position; current positions win over trail points. */
    function hitTest(x, y) {
        let best = null;
        let bd = Infinity;
        for (const h of hits) {
            const r = h.newest ? 22 : 9;
            const d = Math.hypot(h.x - x, h.y - y);
            if (d <= r) {
                const score = d - (h.newest ? 100 : 0);
                if (score < bd) {
                    bd = score;
                    best = h;
                }
            }
        }
        return best;
    }

    function init() {
        for (const [id, key] of [
            ['velTcfChk', 'velTcf'],
            ['velWindChk', 'velWind']
        ])
            $(id).addEventListener('change', (e) => {
                ND.setPrefs({[key]: e.target.checked});
                ND.render(true);
            });
        const el = $('polar');
        el.addEventListener('pointerdown', (ev) => {
            const r = el.getBoundingClientRect();
            if (!r.width) return;
            const h = hitTest(((ev.clientX - r.left) * size.w) / r.width, ((ev.clientY - r.top) * size.h) / r.height);
            if (h) ND.select(h.id, ev.clientX, ev.clientY, h.t);
            else ND.clearSel();
        });
    }

    ND.tabs.vectors = {init, render, hitTest: (x, y) => hitTest(x, y), drawn: () => drawn};
})();
