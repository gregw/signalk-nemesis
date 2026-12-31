'use strict';
/* global ND, DERIVE, DRAW, GEO, RADAR, SAT, CUR, UNITS */
/*
 * Chart tab (id geo, named Geo until 2026-12-06): Web Mercator map rotated so Up is at the top, with the waypoint marker,
 * age-tapered tails over the period, and thin full tracks back to the race start (ours and
 * the selected boat's). Pan and zoom freely; it follows us until the first pan or
 * zoom, and Fit re-frames (and follows again). Moving the time pans so our boat keeps its
 * place on screen.
 *
 * Gestures (prototype lessons): all map content has pointer-events: none so every event
 * targets the persistent <svg> root; boats are hit-tested in code. Mouse uses pointer
 * events; touch uses native touch events (pointer capture mishandles a second finger),
 * and a pinch is computed from the state when the second finger landed, keeping the
 * point under the fingers fixed. Tiles live in their own group, rebuilt only when the
 * view changes, so data polls don't refetch them.
 */
(() => {
    const $ = (id) => document.getElementById(id);
    const FONT = 'ui-monospace, Menlo, Consolas, monospace';
    const d2r = (d) => (d * Math.PI) / 180;
    const r2d = (r) => (r * 180) / Math.PI;
    const TAP = 6; // px of movement below which a press counts as a tap
    const MIN_Z = 3;
    const MAX_Z = 16;

    let W = 700;
    let H = 500;
    let center = {wx: 0.5, wy: 0.5};
    let zoom = 8;
    let fitted = false;
    let follow = true; // keep us in view until the user pans or zooms
    let anchor = null; // {live, sx, sy}: our screen offset from the centre at the last render
    let moved = false; // panned or zoomed by hand
    let rotDeg = 0;
    let hits = [];
    let tileKey = '';
    let radarKey = '';
    let radarShown = false; // a radar image is on the chart (for the attribution)
    let satKey = '';
    let satShown = false;
    let curKey = '';
    let curAge = ''; // how old its map is at the time shown
    let curCount = 0; // places on the chart with a current
    let curPick = null; // the stamp of a map stepped to by hand, or null: the one for the time shown
    let curPickAt = 0; // ND.model.timeMoves then: moving the time goes back to that time's map
    let curPickMs = 0; // the clock then: live, it goes back by itself (Greg, 2026-12-31)
    const CUR_PICK_HOLD_MS = 5 * 60e3;
    let curDrawn = null; // {f, t} of the map drawn
    let curSteps = false; // whether there is more than one map to step through
    let curSpeeds = null; // kn, of the arrows shown: {min, avg, max}, and cap, the longest they may be in px
    let lastView = null;

    const mercX = (lon) => lon / 360 + 0.5;
    const mercY = (lat) => {
        const s = Math.sin(d2r(Math.max(-85, Math.min(85, lat))));
        return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    };
    const invMercLat = (wy) => r2d(2 * Math.atan(Math.exp((0.5 - wy) * 2 * Math.PI)) - Math.PI / 2);
    const scale = () => 256 * Math.pow(2, zoom); // px per world unit
    const projPx = (wx, wy) => [(wx - center.wx) * scale() + W / 2, (wy - center.wy) * scale() + H / 2];
    // Rotation of a screen offset (x right, y down), as SVG rotate(deg).
    function rotXY(x, y, deg) {
        const a = d2r(deg);
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [x * c - y * s, x * s + y * c];
    }
    function pxPerNm() {
        const lat = invMercLat(center.wy);
        return Math.abs(mercY(lat + 1 / 60) - mercY(lat)) * scale();
    }

    const BASES = {
        osm: [{max: 16, url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`}],
        // Esri Ocean base (tiles are z/y/x) plus the OpenSeaMap seamark overlay.
        sea: [
            {
                max: 13,
                url: (z, x, y) =>
                    `https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/${z}/${y}/${x}`
            },
            {max: 16, url: (z, x, y) => `https://tiles.openseamap.org/seamark/${z}/${x}/${y}.png`}
        ]
    };
    const ATTR = {osm: '&#169; OpenStreetMap contributors', sea: 'Esri, GEBCO, NOAA &middot; OpenSeaMap'};

    function tileImages(Z, url) {
        const sc = scale();
        const n = Math.pow(2, Z);
        const R = Math.hypot(W, H) / 2; // circumscribing radius: rotation-proof
        const tx0 = Math.floor((center.wx - R / sc) * n);
        const tx1 = Math.floor((center.wx + R / sc) * n);
        const ty0 = Math.floor((center.wy - R / sc) * n);
        const ty1 = Math.floor((center.wy + R / sc) * n);
        const tilePx = sc / n;
        let out = '';
        let cnt = 0;
        for (let tx = tx0; tx <= tx1; tx++) {
            for (let ty = ty0; ty <= ty1; ty++) {
                if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
                if (++cnt > 200) return out;
                const [px, py] = projPx(tx / n, ty / n);
                out += `<image href="${url(Z, tx, ty)}" x="${px.toFixed(1)}" y="${py.toFixed(1)}" width="${(tilePx + 0.5).toFixed(2)}" height="${(tilePx + 0.5).toFixed(2)}"/>`;
            }
        }
        return out;
    }

    function renderTiles() {
        const base = ND.prefs.base;
        const key = `${base}|${center.wx}|${center.wy}|${zoom}|${W}x${H}`;
        if (key === tileKey) return;
        tileKey = key;
        const layers = BASES[base];
        if (!layers) {
            $('maptiles').innerHTML = '';
            return;
        }
        const Z = Math.max(2, Math.min(16, Math.round(zoom)));
        $('maptiles').innerHTML = layers.map((l) => tileImages(Math.min(Z, l.max), l.url)).join('');
    }

    /*
     * An overlay ticked whose images are still to come (Greg, 2026-12-31): a row each at the
     * top of the Chart, with a turning mark, or saying that they are not to be had for now.
     * Its own elements, not redrawn with the Chart, so the marks turn on. Each of render*
     * below sets its own: 'wait', 'error' or null.
     */
    const waits = {radar: null, satellite: null, current: null};
    function showWaits() {
        for (const [k, name] of [
            ['radar', 'Radar'],
            ['satellite', 'Satellite'],
            ['current', 'Current']
        ]) {
            const el = $('wait-' + k);
            if (el.dataset.state === (waits[k] || '')) continue;
            el.dataset.state = waits[k] || '';
            el.lastElementChild.textContent = !waits[k]
                ? ''
                : waits[k] === 'wait'
                  ? `${name}…`
                  : `${name} not available`;
        }
    }
    /** Whether the last snapshot asked for this ('radar=128'); true too when the server is not answering. */
    const askedFor = (test) => !ND.model.asked || ND.model.asked.some(test);

    /*
     * Radar (View, Radar; Setup, Weather picks them): each picked radar's coverage edge and a
     * mark at the radar, and its frame for the time shown: the latest near now, or one held
     * from then further back (public/radar.js frameAt). Under the tracks, over the basemap. Rebuilt like the tiles, only when the
     * view, the picks or a frame change.
     */
    function renderRadar(view) {
        const g = $('mapradar');
        const r = view.snap && view.snap.radar;
        if (ND.radar) ND.radar.sync(view);
        const d = ND.radar && ND.radar.data;
        waits.radar = null;
        if (!ND.prefs.radar || !r || !r.sites.length || !d) {
            rangeSelect(null);
            if (radarKey) g.innerHTML = '';
            radarKey = '';
            radarShown = false;
            if (ND.prefs.radar && r && r.sites.length && ND.radar && ND.radar.reading()) waits.radar = 'wait';
            return null;
        }
        const liveT = ND.liveNow();
        const km = ND.prefs.radarRange;
        const near = liveT - view.now <= RADAR.NEAR_NOW_MS; // fetched only then
        const asked = askedFor((a) => a === 'radar=' + km);
        rangeSelect(r, view.now, liveT);
        const parts = [];
        let newest = null;
        for (const id of r.sites) {
            const site = d.list.find((x) => x.id === id);
            if (!site) continue;
            const f = RADAR.frameAt(r.frames[id] && r.frames[id][km], view.now, liveT);
            const img = f ? ND.radar.image(f.file, site, km) : null;
            if (img && (newest == null || f.t > newest)) newest = f.t;
            if (f ? ND.radar.reading(f.file) : near && !asked) waits.radar = 'wait';
            else if (!f && near && r.waiting && (r.waiting[km] || []).includes(id))
                waits.radar = r.error ? 'error' : 'wait';
            parts.push({site, cov: d.coverage[id] || [], img});
        }
        const key =
            `${center.wx}|${center.wy}|${zoom}|${W}x${H}|${rotDeg.toFixed(3)}|${d.v}|${!!ND.prefs.names}|${km}|` +
            parts.map((p) => `${p.site.id}:${p.img ? p.img.url : '-'}`).join(',');
        radarShown = newest != null;
        if (key === radarKey) return newest;
        radarKey = key;
        let s = '';
        for (const p of parts) {
            if (!p.img) continue;
            const [x0, y0] = projPx(mercX(p.img.b.west), mercY(p.img.b.north));
            const [x1, y1] = projPx(mercX(p.img.b.east), mercY(p.img.b.south));
            s += `<image class="radarimg" href="${p.img.url}" x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${(x1 - x0).toFixed(1)}" height="${(y1 - y0).toFixed(1)}" preserveAspectRatio="none" opacity="0.75"/>`;
        }
        for (const p of parts)
            for (const ring of p.cov) {
                const pts = ring.map(([lat, lon]) => projPx(mercX(lon), mercY(lat)));
                if (pts.length < 3) continue;
                s += `<path class="radarcov" d="M${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')}Z" fill="#2a6fdb" fill-opacity="0.04" stroke="#2a6fdb" stroke-opacity="0.55" stroke-width="1" stroke-dasharray="5 4"/>`;
            }
        // The picked range: a dotted ring round each radar, as on the Bureau's own images,
        // labelled at its north point with Labels.
        for (const p of parts) {
            const pts = RADAR.ring(p.site, km).map(([lat, lon]) => projPx(mercX(lon), mercY(lat)));
            s += `<path class="radarring" d="M${pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L')}Z" fill="none" stroke="#2a6fdb" stroke-opacity="0.6" stroke-width="1" stroke-dasharray="1.5 3"/>`;
            if (ND.prefs.names) {
                const [x, y] = pts[0];
                s += `<text class="radarringlbl" transform="rotate(${rotDeg.toFixed(3)}, ${x.toFixed(1)}, ${y.toFixed(1)})" x="${(x + 4).toFixed(1)}" y="${(y - 3).toFixed(1)}" font-family="${FONT}" font-size="9" fill="#2a6fdb" stroke="#fff" stroke-width="3" paint-order="stroke">${km} km</text>`;
            }
        }
        for (const p of parts) {
            const [x, y] = projPx(mercX(p.site.lon), mercY(p.site.lat));
            s +=
                `<g class="radarsite"><rect x="${(x - 3.5).toFixed(1)}" y="${(y - 3.5).toFixed(1)}" width="7" height="7" fill="#fff" stroke="#2a6fdb" stroke-width="1.5" transform="rotate(45, ${x.toFixed(1)}, ${y.toFixed(1)})"/>` +
                // Its name with View, Labels, as the boats'.
                (ND.prefs.names
                    ? `<text transform="rotate(${rotDeg.toFixed(3)}, ${x.toFixed(1)}, ${y.toFixed(1)})" x="${(x + 8).toFixed(1)}" y="${(y + 4).toFixed(1)}" font-family="${FONT}" font-size="10" fill="#2a6fdb" stroke="#fff" stroke-width="3" paint-order="stroke">${DRAW.esc(p.site.name)} radar</text>`
                    : '') +
                `</g>`;
        }
        g.innerHTML = s;
        return newest;
    }

    /*
     * Satellite (View, Satellite; the selector beside the basemap picks the product, each
     * screen its own, ND.prefs.satProduct): the product's frame's tiles over the view, from
     * one page (SAT.pageFor), when it is from near the time shown (public/satellite.js
     * shownAt). Sets ND.sat.want, near now only, the product and view the snapshot poll asks
     * the server to fetch for (lib/satellite.js): the circle round the screen, so a rotated
     * chart is covered. Returns the frame time shown, or null.
     */
    function renderSat(view) {
        const g = $('mapsat');
        const s = view.snap && view.snap.satellite;
        const on = !!(ND.sat && ND.prefs.satellite && !ND.REVIEW && s);
        const liveT = ND.liveNow();
        const near = liveT - view.now <= SAT.NEAR_NOW_MS;
        const product = ND.prefs.satProduct;
        const R = Math.hypot(W, H) / 2 / scale();
        const box = {
            west: (center.wx - R - 0.5) * 360,
            east: (center.wx + R - 0.5) * 360,
            north: invMercLat(center.wy - R),
            south: invMercLat(center.wy + R)
        };
        if (ND.sat)
            ND.sat.want =
                on && near ? SAT.wantOf(product, box.west, box.south, box.east, box.north, 360 / scale()) : null;
        satSelect(on ? s : null, near, box, view.now, liveT);
        const asked = !on || !near || askedFor((a) => a.startsWith('sat=') && SAT.sameWant(a.slice(4), ND.sat.want));
        waits.satellite = on && near && asked && s.waiting ? (s.error ? 'error' : 'wait') : null;
        const f = on ? s.frames[product] : null;
        const meta = on ? s.products.find((p) => p.id === product) : null;
        if (!f || !meta || !SAT.shownAt(f.t, view.now, liveT)) {
            if (satKey) g.innerHTML = '';
            satKey = '';
            satShown = false;
            if (!asked) waits.satellite = 'wait';
            return null;
        }
        const fr = {...f, product};
        // Reading a tile starts its read: the finest complete page's tiles are asked first.
        const pick = SAT.pageFor(f, box, (id) => !!ND.sat.tile(fr, id, meta.style));
        const shown = pick
            ? pick.ids.map((id) => ({id, b: SAT.tileBounds(f, id), img: ND.sat.tile(fr, id, meta.style)}))
            : [];
        if (pick ? pick.ids.some((id) => ND.sat.reading(fr, id)) : !asked) waits.satellite = 'wait';
        const key =
            `${center.wx}|${center.wy}|${zoom}|${W}x${H}|${product}|${f.stamp}|` +
            shown.map((x) => (x.img ? x.id : '-')).join(',');
        satShown = shown.some((x) => x.img);
        if (key === satKey) return satShown ? f.t : null;
        satKey = key;
        let out = '';
        const op = meta.style === 'cloud' ? 0.85 : 0.8;
        for (const x of shown) {
            if (!x.img) continue;
            const [x0, y0] = projPx(mercX(x.b.west), mercY(x.b.north));
            const [x1, y1] = projPx(mercX(x.b.east), mercY(x.b.south));
            out += `<image class="satimg" href="${x.img.url}" x="${x0.toFixed(2)}" y="${y0.toFixed(2)}" width="${(x1 - x0).toFixed(2)}" height="${(y1 - y0).toFixed(2)}" preserveAspectRatio="none"/>`;
        }
        if (out) out = `<g opacity="${op}">${out}</g>`;
        g.innerHTML = out;
        return satShown ? f.t : null;
    }

    /*
     * Ocean current (View, Current): the held map nearest the time shown (public/current.js),
     * as arrows the way the water goes, longer, darker (brighter on Dark) and thicker the faster; a dot where it is under 0.1 kn.
     * Their speeds are in a legend (currentLegend), not at each arrow (Greg, 2026-12-30). Over radar and satellite, under the tracks. Rebuilt only when
     * the view or the map changes. Returns what the line above the chart says of it, or null.
     */
    const curMaps = new Map(); // stamp -> map, or 'reading'; at most those the server holds
    function curMap(f) {
        const have = curMaps.get(f);
        if (have) return have === 'reading' ? null : have;
        curMaps.set(f, 'reading');
        ND.api
            .get('/current/map?f=' + f)
            .then((m) => {
                curMaps.set(f, m);
                ND.render();
            })
            // Asked for again a little later.
            .catch(() => setTimeout(() => curMaps.delete(f), 5000));
        return null;
    }
    function renderCurrent(view) {
        const g = $('mapcurrent');
        const c = view.snap && view.snap.current;
        const on = !!(ND.prefs.current && c);
        if (on) for (const f of curMaps.keys()) if (!c.maps.some((x) => x.f === f)) curMaps.delete(f);
        const auto = on ? CUR.pick(c.maps, view.now) : null;
        if (ND.model.viewT == null && Date.now() - curPickMs >= CUR_PICK_HOLD_MS) curPick = null;
        const byHand =
            on && curPick && curPickAt === ND.model.timeMoves ? c.maps.find((x) => x.f === curPick) || null : null;
        if (!byHand) curPick = null;
        let pick = byHand || auto;
        if (on) pick = steppedBack(c, pick);
        else ND.curBack = null;
        let m = pick && curMap(pick.f);
        waits.current = null;
        syncCurStep(on ? c : null, pick);
        // A step back waits for the server to fetch the map before.
        if (ND.curBack)
            waits.current = c.state === 'error' && askedFor((a) => a === 'curback=' + ND.curBack) ? 'error' : 'wait';
        if (!m && curPick && curDrawn && typeof curMaps.get(curDrawn.f) === 'object') {
            // The one stepped from stays, with its legend and buttons, until the next is read.
            waits.current = 'wait';
            pick = curDrawn;
            m = curMaps.get(pick.f);
        }
        curDrawn = m ? pick : null;
        if (!m) {
            if (curKey) g.innerHTML = '';
            curKey = '';
            curCount = 0;
            if (!on) return null;
            if (pick || c.state === 'fetching' || c.state === 'idle' || !askedFor((a) => a === 'cur=1')) {
                waits.current = 'wait';
                return 'current: fetching';
            }
            if (c.error) waits.current = 'error';
            return 'current: no map' + (c.error ? ` (${DRAW.esc(c.error)})` : '');
        }
        const key = `${center.wx}|${center.wy}|${zoom}|${W}x${H}|${rotDeg.toFixed(3)}|${pick.f}|${dark()}|${ND.prefs.edges}`;
        if (key !== curKey) {
            curKey = key;
            const a = currentArrows(m);
            g.innerHTML = a.svg;
            curCount = a.n;
            curSpeeds = a.speeds;
        }
        curAge = CUR.ageText(pick.t, view.now);
        return curCount ? `current ${ND.day(pick.t)}` : 'current: none here';
    }
    /*
     * The legend's ‹ and › (Greg, 2026-12-31): the maps held, one a day, whatever the time
     * shown. The date between them is of the one picked. Not part of the drawing, which is
     * made again on every render: a button must outlive the press.
     */
    function syncCurStep(c, pick) {
        const maps = c ? c.maps : [];
        const back = pick && CUR.before(c, pick.f);
        curSteps = !!pick && (maps.length > 1 || back.fetch);
        if (!curSteps) return;
        const k = maps.findIndex((x) => x.f === pick.f);
        $('curDay').textContent = ND.day(pick.t);
        $('curPrev').disabled = !back.held && !back.fetch;
        $('curNext').disabled = k < 0 || k >= maps.length - 1;
    }
    /** A step back asked of the server (ND.curBack, the stamp stepped from), once answered: the map to show. */
    function steppedBack(c, pick) {
        const f = ND.curBack;
        if (!f) return pick;
        if (!pick || pick.f !== f || curPickAt !== ND.model.timeMoves) {
            ND.curBack = null; // moved on since
            return pick;
        }
        const {held, fetch} = CUR.before(c, f);
        if (fetch) {
            const late = ND.model.viewT == null && Date.now() - curPickMs >= CUR_PICK_HOLD_MS;
            if (late) ND.curBack = null;
            return pick;
        }
        ND.curBack = null;
        if (!held) return pick;
        curPick = held.f;
        curPickMs = Date.now();
        return held;
    }
    function stepCurrent(d) {
        const c = lastView && lastView.snap && lastView.snap.current;
        const auto = c && CUR.pick(c.maps, lastView.now);
        if (!auto) return;
        const at = curPick || auto.f;
        const back = d < 0 && CUR.before(c, at);
        ND.curBack = null;
        if (back && back.fetch) {
            curPickAt = ND.model.timeMoves;
            curPickMs = Date.now();
            ND.curBack = at;
            redraw();
            ND.refresh();
            return;
        }
        const next = c.maps[c.maps.findIndex((x) => x.f === at) + d];
        if (!next) return redraw();
        curPick = next.f === auto.f ? null : next.f;
        curPickAt = ND.model.timeMoves;
        curPickMs = Date.now();
        redraw();
    }
    /** An arrow's shape: centred at x, y, along dir (rad, clockwise from up), for kn knots, at most cap px long. */
    function currentArrow(x, y, dir, kn, cap) {
        const len = Math.min(46, cap, 12 + 14 * kn);
        const dx = Math.sin(dir);
        const dy = -Math.cos(dir);
        const p = (a, b) => `${(x + a * dx - b * dy).toFixed(1)} ${(y + a * dy + b * dx).toFixed(1)}`;
        const k = CUR.band(kn);
        const hw = 3.3 + CUR.WIDTHS[k] / 2;
        return {
            k,
            line: `M${p(-len / 2, 0)}L${p(len / 2 - 5, 0)}`,
            head: `M${p(len / 2, 0)}L${p(len / 2 - 8, hw)}L${p(len / 2 - 8, -hw)}Z`
        };
    }
    /*
     * The slowest, average and fastest of the arrows on the chart, each as an arrow drawn as
     * they are, with its speed (Greg, 2026-12-30): lower right, over the current's age.
     */
    function currentLegend() {
        const {min, avg, max, cap} = curSpeeds;
        const col = dark() ? '#7fe3d4' : '#00796b';
        const halo = dark() ? BG.dark : '#ffffff';
        const colors = dark() ? CUR.COLORS_DARK : CUR.COLORS;
        const rows = [
            ['min', min],
            ['avg', avg],
            ['max', max]
        ].map(([name, kn], i) => {
            const y = H - 35 - 16 * (2 - i);
            const x = W - 100;
            const a = currentArrow(x, y, Math.PI / 2, kn, cap);
            const mark =
                kn < CUR_DOT_KN
                    ? `<circle cx="${x}" cy="${y}" r="1.5" fill="${col}"/>`
                    : currentEdge(a.line) +
                      `<path class="curline" d="${a.line}" fill="none" stroke="${colors[a.k]}" stroke-width="${CUR.WIDTHS[a.k]}"/>` +
                      `<path class="curhead" d="${a.head}" fill="${colors[a.k]}"/>`;
            return (
                mark +
                `<text x="${W - 4}" y="${y + 3.5}" text-anchor="end" font-family="${FONT}" font-size="11" fill="${col}" stroke="${halo}" stroke-width="3" paint-order="stroke">${name} ${UNITS.fmt(kn, 1)} kn</text>`
            );
        });
        // On a backing, with the age, or it is lost among the arrows.
        const top = curSteps ? 124 : 78; // room for the buttons (#curstep, in style.css)
        const back = `<rect class="curback" x="${W - 160}" y="${H - top}" width="158" height="${top - 12}" rx="4" fill="${halo}" fill-opacity="0.88"/>`;
        return `${back}<g id="curlegend">${rows.join('')}</g>`;
    }
    /** The background's colour under the arrows' lines, unless View, Contrast is unticked. */
    const currentEdge = (d) =>
        ND.prefs.edges
            ? `<path class="curedge" d="${d}" fill="none" stroke="${dark() ? BG.dark : '#ffffff'}" stroke-width="5" stroke-opacity="0.7"/>`
            : '';
    const CUR_DOT_KN = 0.1; // slower: a dot
    function currentArrows(m) {
        const sc = scale();
        const step = CUR.stepFor(sc, m.d);
        const cap = 0.85 * step * sc; // px: no longer than their spacing
        const R = Math.hypot(W, H) / 2 / sc;
        const col = dark() ? '#7fe3d4' : '#00796b';
        const colors = dark() ? CUR.COLORS_DARK : CUR.COLORS;
        const lines = colors.map(() => ''); // by strength
        const heads = colors.map(() => '');
        let dots = '';
        let n = 0;
        let sum = 0;
        let min = Infinity;
        let max = 0;
        for (let i = Math.ceil((center.wx - R) / step); i * step <= center.wx + R; i++)
            for (let j = Math.ceil((center.wy - R) / step); j * step <= center.wy + R; j++) {
                const [x, y] = projPx(i * step, j * step);
                const [sx, sy] = rotXY(x - W / 2, y - H / 2, -rotDeg); // on the screen, from its centre
                if (Math.abs(sx) > W / 2 + 20 || Math.abs(sy) > H / 2 + 20) continue;
                const c = CUR.at(m, invMercLat(j * step), (i * step - 0.5) * 360);
                if (!c) continue;
                n++;
                const kn = UNITS.kn(Math.hypot(c.u, c.v));
                sum += kn;
                min = Math.min(min, kn);
                max = Math.max(max, kn);
                if (kn < CUR_DOT_KN) {
                    dots += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.5" fill="${col}"/>`;
                    continue;
                }
                const a = currentArrow(x, y, Math.atan2(c.u, c.v), kn, cap); // toward, rad true
                lines[a.k] += a.line;
                heads[a.k] += a.head;
            }
        const svg =
            currentEdge(lines.join('')) +
            colors
                .map((c, k) =>
                    lines[k]
                        ? `<path class="curline" d="${lines[k]}" fill="none" stroke="${c}" stroke-width="${CUR.WIDTHS[k]}"/>` +
                          `<path class="curhead" d="${heads[k]}" fill="${c}"/>`
                        : ''
                )
                .join('') +
            dots;
        return {svg: n ? svg : '', n, speeds: n ? {min, avg: sum / n, max, cap} : null};
    }

    /*
     * The radar range selector beside the basemap (decided 2026-12-20): shown with View,
     * Radar ticked and a radar picked. Near now every range (the one picked is fetched).
     * Looking back, only when more than one is to be had: those with a frame held from then,
     * the one picked selected, disabled when it has none.
     */
    let rangeSelKey = '';
    function rangeSelect(r, t, liveT) {
        const sel = $('radarRangeSel');
        const km = ND.prefs.radarRange;
        let opts = null;
        if (r && !ND.REVIEW) {
            const near = liveT - t <= RADAR.NEAR_NOW_MS;
            const have = (k) => r.sites.some((id) => RADAR.frameAt(r.frames[id] && r.frames[id][k], t, liveT));
            opts = r.ranges.map((k) => ({k, ok: near || have(k)}));
            const offered = new Set(opts.filter((o) => o.ok).map((o) => o.k));
            offered.add(km);
            if (!near && offered.size < 2) opts = null;
        }
        const key = opts ? km + '|' + opts.map((o) => o.k + (o.ok ? '+' : '-')).join(',') : '';
        if (key === rangeSelKey) return;
        rangeSelKey = key;
        sel.classList.toggle('hidden', !opts);
        sel.innerHTML = opts
            ? opts.map((o) => `<option value="${o.k}"${o.ok ? '' : ' disabled'}>${o.k} km</option>`).join('')
            : '';
        if (opts) sel.value = String(km);
    }

    /*
     * The satellite product selector beside the basemap (decided 2026-12-20): shown with View,
     * Satellite ticked. Near now every product (one picked is fetched). Looking back, only
     * when more than one is to be had: those with a frame held from then over the view; the
     * one picked stays selected, disabled when it has none.
     */
    let satSelKey = '';
    function satSelect(s, near, box, t, liveT) {
        const sel = $('satSel');
        const product = ND.prefs.satProduct;
        let opts = null;
        if (s) {
            const have = (p) => {
                const f = s.frames[p.id];
                return !!(f && SAT.shownAt(f.t, t, liveT) && SAT.pageFor(f, box, () => true));
            };
            opts = s.products.map((p) => ({id: p.id, name: p.name, ok: near || have(p)}));
            const offered = new Set(opts.filter((o) => o.ok).map((o) => o.id));
            offered.add(product);
            if (!near && offered.size < 2) opts = null;
        }
        const key = opts ? product + '|' + opts.map((o) => o.id + (o.ok ? '+' : '-')).join(',') : '';
        if (key === satSelKey) return;
        satSelKey = key;
        sel.classList.toggle('hidden', !opts);
        sel.innerHTML = opts
            ? opts.map((o) => `<option value="${o.id}"${o.ok ? '' : ' disabled'}>${DRAW.esc(o.name)}</option>`).join('')
            : '';
        if (opts) sel.value = product;
    }

    /*
     * True north, top right: a disc, light or dark as the background, so it stands out over
     * tracks, tiles and rungs (2026-12-28), with a red arrow turning about its centre and an
     * upright N at the tip. Taps go through it to the boats below.
     */
    function northIndicator(rot) {
        const R = 25;
        const a = d2r(-rot);
        const deg = (-rot).toFixed(1);
        const red = dark() ? '#ff6b7a' : '#cc2033';
        const nx = 16 * Math.sin(a);
        const ny = -16 * Math.cos(a);
        return (
            `<g class="northarrow" pointer-events="none" transform="translate(${W - R - 5} ${R + 5})">` +
            `<circle r="${R}" fill="${dark() ? BG.dark : '#ffffff'}" fill-opacity="0.9" stroke="${ink()}" stroke-width="1.5"/>` +
            `<path transform="rotate(${deg})" d="M0 -9L9 18L0 12L-9 18Z" fill="${red}"/>` +
            `<text x="${nx.toFixed(1)}" y="${(ny + 5).toFixed(1)}" text-anchor="middle" font-family="${FONT}" font-size="14" font-weight="700" fill="${red}">N</text></g>`
        );
    }
    /*
     * Wind ladder, when our smoothed TWD is known and the Wind box is ticked: rungs across
     * the wind, one through us and then every step, about 12 across the view along the wind
     * axis, the step rounded to 1, 2 or 5 x 10^n nm. Labels are nm from us toward the wind
     * (+ = upwind), or downwind with Up = Downwind. With Up = Upwind or Downwind the map is
     * turned so rungs are level; otherwise they lie at the wind's angle on screen. Screen
     * space, outside the rotated group.
     */
    const LADDER_RUNGS = 12;
    /*
     * Its colours on each basemap (Greg, 2026-12-30: the one pale blue was lost on the Sea
     * chart). On map tiles, of many colours, dark with a pale edge under it (its lines' only
     * with View, Contrast ticked; the labels keep theirs, being small).
     */
    const LADDER = {
        white: {line: '#4a7fb8', text: '#3d6a9c', w: 0.9},
        dark: {line: '#9cc4ee', text: '#b9d4f0', w: 0.9},
        osm: {line: '#1f3f8f', text: '#1f3f8f', w: 1.2, halo: '#ffffff'},
        sea: {line: '#0b2a66', text: '#0b2a66', w: 1.2, halo: '#ffffff'}
    };
    function ladder(view) {
        if (!ND.prefs.ladder || view.twd == null) return '';
        const ppn = pxPerNm();
        if (!Number.isFinite(ppn) || ppn <= 0) return '';
        const axis = view.frame === 'downwind' ? view.twd + Math.PI : view.twd; // + direction, rad true
        const up = view.frame === 'downwind' ? -1 : 1; // + is upwind, else downwind
        const b = axis - d2r(rotDeg); // on screen, clockwise from up (the map is turned by -Up)
        const ax = Math.sin(b); // unit vector along the axis (screen y down)
        const ay = -Math.cos(b);
        const px = -ay; // along a rung
        const py = ax;
        let x0 = W / 2;
        let y0 = H / 2;
        const us = view.usNow;
        if (us) {
            const [ox, oy] = rotXY(
                (mercX(us.lon) - center.wx) * scale(),
                (mercY(us.lat) - center.wy) * scale(),
                -rotDeg
            );
            x0 = W / 2 + ox;
            y0 = H / 2 + oy;
        }
        const extentPx = W * Math.abs(ax) + H * Math.abs(ay);
        const stepNm = DERIVE.niceStep(extentPx / ppn, LADDER_RUNGS);
        const stepPx = stepNm * ppn;
        // Range of rungs crossing the view: the corners projected on the axis.
        const proj = [
            [0, 0],
            [W, 0],
            [0, H],
            [W, H]
        ].map(([x, y]) => (x - x0) * ax + (y - y0) * ay);
        const dp = Math.max(0, -Math.floor(Math.log10(stepNm) + 1e-9));
        const c = LADDER[ND.prefs.base] || LADDER.white;
        let out = '';
        let under = ''; // the pale edges, below every rung and label
        for (let k = Math.ceil(Math.min(...proj) / stepPx); k <= Math.floor(Math.max(...proj) / stepPx); k++) {
            const cx = x0 + k * stepPx * ax;
            const cy = y0 + k * stepPx * ay;
            const seg = clipLine(cx, cy, px, py);
            if (!seg) continue;
            const [[x1, y1], [x2, y2]] = seg;
            const nm = k * stepNm;
            const w = k === 0 ? c.w + 0.8 : c.w;
            if (c.halo && ND.prefs.edges)
                under += `<path class="rungedge" d="M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}" stroke="${c.halo}" stroke-width="${w + 2}" stroke-opacity="0.45"/>`;
            out += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${c.line}" stroke-width="${w}"${k === 0 ? '' : ' stroke-dasharray="5 4"'}/>`;
            // Label at the rung's left end (top end if the rung is near vertical), just inside.
            const [lx, ly] = Math.abs(x1 - x2) > 1 ? (x1 < x2 ? [x1, y1] : [x2, y2]) : y1 < y2 ? [x1, y1] : [x2, y2];
            const tx = Math.min(W - 30, Math.max(4, lx + 4));
            const ty = Math.min(H - 4, Math.max(11, ly - 3));
            out += `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" font-family="${FONT}" font-size="10" fill="${c.text}"${c.halo ? ` stroke="${c.halo}" stroke-width="2.5" paint-order="stroke"` : ''}>${k === 0 ? 'us' : (nm > 0 ? '+' : '') + nm.toFixed(dp)}</text>`;
            // Arrows the way the wind blows on the rung through us.
            if (k === 0) out += DRAW.windArrows(x1, y1, x2, y2, -up * ax, -up * ay, c.line, ND.prefs.edges && c.halo);
        }
        return under + out;
    }
    /*
     * Range circles round us (Greg, 2026-12-30), with the Range circles box ticked: every
     * step, 1, 2 or 5 x 10^n nm, about five from the middle of the view to its corners, those
     * that cross the view (we may be off it). Solid and grey, unlike the wind ladder. Each is
     * labelled where it is nearest to straight up from us and in view. Screen space.
     */
    const RANGE_RINGS = 5;
    const RING = {
        white: {line: '#76808c', text: '#4a5562'},
        dark: {line: '#b4bec8', text: '#d5dde5'},
        osm: {line: '#33383f', text: '#23272c', halo: '#ffffff'},
        sea: {line: '#33383f', text: '#23272c', halo: '#ffffff'}
    };
    function rangeCircles(view) {
        const us = view.usNow;
        const none = {circles: '', labels: ''};
        if (!ND.prefs.rangeRings || !us) return none;
        // At our latitude, not the view's: the map's scale changes with it.
        const ppn = Math.abs(mercY(us.lat + 1 / 60) - mercY(us.lat)) * scale();
        if (!Number.isFinite(ppn) || ppn <= 0) return none;
        const [ox, oy] = rotXY((mercX(us.lon) - center.wx) * scale(), (mercY(us.lat) - center.wy) * scale(), -rotDeg);
        const x0 = W / 2 + ox;
        const y0 = H / 2 + oy;
        const step = DERIVE.niceStep(Math.hypot(W, H) / 2 / ppn, RANGE_RINGS);
        const near = Math.hypot(Math.max(0, -x0, x0 - W), Math.max(0, -y0, y0 - H));
        const far = Math.hypot(Math.max(x0, W - x0), Math.max(y0, H - y0));
        const dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
        const c = RING[ND.prefs.base] || RING.white;
        let out = '';
        let labels = '';
        for (let k = Math.max(1, Math.ceil(near / ppn / step)); k * step * ppn <= far; k++) {
            const r = k * step * ppn;
            const at = `cx="${x0.toFixed(1)}" cy="${y0.toFixed(1)}" r="${r.toFixed(1)}" fill="none"`;
            if (c.halo && ND.prefs.edges)
                out += `<circle class="ringedge" ${at} stroke="${c.halo}" stroke-width="3" stroke-opacity="0.45"/>`;
            out += `<circle class="range" data-nm="${+(k * step).toFixed(dp)}" ${at} stroke="${c.line}" stroke-width="1" stroke-opacity="0.8"/>`;
            for (let j = 0; j < 72; j++) {
                const a = d2r(5 * (j % 2 ? -(j + 1) / 2 : j / 2)); // from straight up, either way
                const x = x0 + r * Math.sin(a);
                const y = y0 - r * Math.cos(a);
                if (x < 24 || x > W - 24 || y < 14 || y > H - 8) continue;
                if (x > W - 80 && y < 70) continue; // under the North arrow
                labels +=
                    `<text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle" font-family="${FONT}" font-size="10" fill="${c.text}" ` +
                    `stroke="${c.halo || BG[ND.prefs.base] || '#ffffff'}" stroke-width="3" paint-order="stroke">${(k * step).toFixed(dp)} nm</text>`;
                break;
            }
        }
        return {circles: out, labels};
    }
    /** The part of the line through (cx, cy) along unit (px, py) inside the view, or null. */
    function clipLine(cx, cy, px, py) {
        let lo = -Infinity;
        let hi = Infinity;
        for (const [c, d, max] of [
            [cx, px, W],
            [cy, py, H]
        ]) {
            if (Math.abs(d) < 1e-9) {
                if (c < 0 || c > max) return null;
                continue;
            }
            const a = (0 - c) / d;
            const z = (max - c) / d;
            lo = Math.max(lo, Math.min(a, z));
            hi = Math.min(hi, Math.max(a, z));
        }
        if (!(hi > lo)) return null;
        return [
            [cx + lo * px, cy + lo * py],
            [cx + hi * px, cy + hi * py]
        ];
    }

    function scaleBar() {
        const ppn = pxPerNm();
        if (!Number.isFinite(ppn) || ppn <= 0) return '';
        const nm = DERIVE.niceStep((W * 0.25) / ppn);
        const w = nm * ppn;
        const x = 14;
        const y = H - 16;
        return (
            `<line x1="${x}" y1="${y}" x2="${(x + w).toFixed(1)}" y2="${y}" stroke="${ink()}" stroke-width="2"/>` +
            `<line x1="${x}" y1="${y - 3}" x2="${x}" y2="${y + 3}" stroke="${ink()}" stroke-width="2"/>` +
            `<line x1="${(x + w).toFixed(1)}" y1="${y - 3}" x2="${(x + w).toFixed(1)}" y2="${y + 3}" stroke="${ink()}" stroke-width="2"/>` +
            `<text x="${(x + w / 2).toFixed(1)}" y="${y - 5}" text-anchor="middle" font-family="${FONT}" font-size="9" fill="${ink()}">${+nm.toFixed(nm < 1 ? 1 : 0)} nm</text>`
        );
    }

    /** World points of a boat's trail over the period (our dense track thinned). */
    function trail(b, view) {
        const pts = ND.fixes(b, view).map((s) => ({
            wx: mercX(s.lon),
            wy: mercY(s.lat),
            t: s.t,
            lat: s.lat,
            lon: s.lon,
            cogRad: s.cogRad,
            sogMs: s.sogMs,
            src: s.src
        }));
        if (pts.length && view.now - pts[pts.length - 1].t <= view.staleMs) pts[pts.length - 1].newest = true;
        return pts;
    }

    /*
     * The report the open popup shows, ringed over everything (Greg, 2026-12-29), in the
     * selection's orange with a white edge. Not when it is the hull, highlighted already.
     */
    function selFix(view) {
        const b = view.selT != null && view.visible.find((x) => x.id === view.sel);
        const q = b && b.series.find((x) => x.t === view.selT);
        if (!q || (q === b.series[b.series.length - 1] && view.now - q.t <= view.staleMs)) return '';
        const [x, y] = projPx(mercX(q.lon), mercY(q.lat)).map((v) => v.toFixed(1));
        return (
            `<g id="selfix"><circle cx="${x}" cy="${y}" r="8" fill="none" stroke="#fff" stroke-width="6"/>` +
            `<circle cx="${x}" cy="${y}" r="8" fill="none" stroke="#ff9500" stroke-width="3"/>` +
            `<circle cx="${x}" cy="${y}" r="3.5" fill="${DRAW.vivid(b.color)}" stroke="#fff" stroke-width="1"/></g>`
        );
    }
    /** Where a boat's fixes are drawn, in client px, for placing its popup. */
    function fixesOnScreen(id) {
        const r = $('map').getBoundingClientRect();
        return hits.filter((h) => h.id === id).map((h) => [r.left + (h.x * r.width) / W, r.top + (h.y * r.height) / H]);
    }

    /*
     * SOG/COG vector of a boat's current report: from it along COG for as far as it sails in
     * the period at SOG. With the TCF box, SOG x our TCF / its TCF, so lengths compare on
     * corrected time (a boat that must sail faster to beat us on handicap gets a shorter
     * line). The far end in screen px, or null without SOG and COG.
     */
    function vectorEnd(q, b, view) {
        if (!Number.isFinite(q.sogMs) || !Number.isFinite(q.cogRad) || !Number.isFinite(q.lat)) return null;
        const ratio = ND.prefs.vecTcf ? vecRatio(b, view) : 1;
        const end = GEO.destination(q, q.cogRad, q.sogMs * ratio * (view.periodMs / 1000));
        return projPx(mercX(end.lon), mercY(end.lat));
    }
    /*
     * Relative performance halos under each other boat's hull, green when it gains on us,
     * red when it loses, grey when level (within 0.1 kn), larger up to DRAW.PERF_FULL_MS (only the size varies, decided 2026-12-21). On corrected time when
     * View, TCF is ticked, else as sailed. Every boat with a value gets one, however
     * small. Corrected, dashed when the boat has no TCF set (the server gives 1.000,
     * which also is what setting 1.000 stores).
     * (decided 2026-12-21, View, Relative performance:)
     *  - Average: a disc with no border for DERIVE.relPerfAvg over the period (the tails'
     *    length).
     *  - Instant: a ring with no fill for DERIVE.relPerfNow, the newest report against our
     *    latest state, even when that is much newer (decided 2026-12-28), on the same scale: outside the disc when doing better now than on average, inside when worse,
     *    and left out when the two are the same (same colour, radii within DRAW.PERF_SAME_PX).
     * The circles are drawn by DRAW.perfHalo, which also draws the wiki's examples.
     * The ring carries the dashes for a boat with no TCF; a disc alone has no edge to dash.
     */
    function perfHalo(q, b, view, len) {
        const k = b.series.length - 1;
        if (b.isUs || k < 0 || b.series[k].t !== q.t) return '';
        const ratio = ND.prefs.vecTcf ? vecRatio(b, view) : 1;
        const us = view.all.find((x) => x.isUs);
        const j = us && us.cur ? view.usSeries.lastIndexOf(us.cur) : -1;
        const now = ND.prefs.relPerf ? DERIVE.relPerfNow(b.series, k, view.usSeries, j, view.ctx, ratio) : null;
        const avg = ND.prefs.relPerfAvg ? DERIVE.relPerfAvg(b.series, k, view.ctx, ratio, view.periodMs) : null;
        const dashed = ND.prefs.vecTcf && b.tcf === 1;
        return DRAW.perfHalo(q.px, q.py, len, avg, now, {id: b.id, dashed});
    }

    /** Our TCF over the boat's (1 for us, or with either unknown). */
    function vecRatio(b, view) {
        const us = view.all.find((x) => x.isUs);
        const tu = us && us.tcf > 0 ? us.tcf : 1;
        return b.tcf > 0 ? tu / b.tcf : 1;
    }

    /*
     * Full tracks back to the race start (GET /trails): ours, and that of each boat selected
     * since the selection was cleared (view.picked), as thin lines under the period's tails.
     * One request at a time, a boat each (ours comes with every one), the latest selected
     * first. Fetched up to now and cut at the view time when drawn, so moving the time slider
     * fetches nothing. Fetched again once a minute and when the start changes; a failed fetch
     * is retried after 10 s.
     */
    const COURSE_OFFSET_PX = 3; // course legs drawn this far right of their direction
    const TRAILS_REFRESH_MS = 60e3;
    const TRAILS_RETRY_MS = 10e3;
    let ownTrail = null; // {base, at, failed, track: [[t, lat, lon]]}; base: the start
    const boatTrails = new Map(); // boat id -> the same
    let trailsBusy = false;

    function wantTrails(view) {
        const base = String(view.snap.start ? view.snap.start.t : null);
        const ids = [...view.picked].filter((id) => id !== ND.OWN_ID).reverse();
        for (const id of boatTrails.keys()) if (!ids.includes(id)) boatTrails.delete(id);
        if (trailsBusy) return;
        const due = (e) => {
            if (!e || e.base !== base) return true;
            const age = Date.now() - e.at;
            return (e.failed && age > TRAILS_RETRY_MS) || age > TRAILS_REFRESH_MS;
        };
        const id = ids.find((x) => due(boatTrails.get(x))) ?? null;
        if (id === null && !due(ownTrail)) return;
        trailsBusy = true;
        const q = id ? `id=${encodeURIComponent(id)}` : '';
        const got = (track) => ({base, at: Date.now(), failed: false, track: track || []});
        // Failed: what is held for this start is kept.
        const lost = (e) => ({...got(e && e.base === base ? e.track : []), failed: true});
        ND.api
            .get('/trails' + (q ? '?' + q : ''))
            .then(
                (r) => {
                    ownTrail = got(r.own);
                    if (id) boatTrails.set(id, got(r.boat && r.boat.track));
                },
                () => {
                    ownTrail = lost(ownTrail);
                    if (id) boatTrails.set(id, lost(boatTrails.get(id)));
                }
            )
            .finally(() => {
                trailsBusy = false;
                redraw(); // and the next one due
            });
    }

    /** A full track's points up to the time shown. */
    const trailTo = (e, view) => (view.live ? e.track : e.track.filter((p) => p[0] <= view.now));

    /** A full track as thin polylines, broken across gaps of more than 30 min. */
    function fullTrack(pts, color, width, opacity = 0.6) {
        let out = '';
        let line = [];
        const flush = () => {
            if (line.length > 1)
                out += `<polyline class="full" points="${line.join(' ')}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" opacity="${opacity}"/>`;
            line = [];
        };
        let lastT = null;
        for (const [t, lat, lon] of pts) {
            if (lastT != null && t - lastT > 30 * 60e3) flush();
            lastT = t;
            const [x, y] = projPx(mercX(lon), mercY(lat));
            line.push(x.toFixed(1) + ',' + y.toFixed(1));
        }
        flush();
        return out;
    }

    /*
     * Frame the visible boats; with whole, also every course mark and our full track back
     * to the start (a review page opens on the whole race).
     */
    function fitTo(view, whole = false) {
        const pts = [];
        for (const b of view.visible) {
            const s = b.cur || b.series[b.series.length - 1];
            if (s) pts.push([mercX(s.lon), mercY(s.lat)]);
        }
        if (whole) {
            for (const m of (view.snap && view.snap.course) || [])
                if (Number.isFinite(m.lat) && Number.isFinite(m.lon)) pts.push([mercX(m.lon), mercY(m.lat)]);
            for (const [, lat, lon] of ownTrail ? trailTo(ownTrail, view) : []) pts.push([mercX(lon), mercY(lat)]);
        }
        if (!pts.length) return false;
        const xs = pts.map((p) => p[0]);
        const ys = pts.map((p) => p[1]);
        const wx0 = Math.min(...xs);
        const wx1 = Math.max(...xs);
        const wy0 = Math.min(...ys);
        const wy1 = Math.max(...ys);
        center = {wx: (wx0 + wx1) / 2, wy: (wy0 + wy1) / 2};
        anchor = null;
        // Rotation-proof: fit the diagonal of the box into the smaller screen side.
        const span = Math.max(1e-7, Math.hypot(wx1 - wx0, wy1 - wy0));
        zoom = Math.max(MIN_Z, Math.min(pts.length < 2 ? 12 : 15, Math.log2((Math.min(W, H) * 0.82) / (256 * span))));
        return true;
    }

    function measure() {
        const el = $('map');
        const cw = el.clientWidth;
        const ch = el.clientHeight;
        if (cw > 20 && ch > 20 && (cw !== W || ch !== H)) {
            W = cw;
            H = ch;
            el.setAttribute('viewBox', `0 0 ${W} ${H}`);
            for (const id of ['mapcliprect', 'mapbg']) {
                $(id).setAttribute('width', W);
                $(id).setAttribute('height', H);
            }
        }
    }

    function render(view) {
        lastView = view;
        measure();
        if (!view.snap) return;
        wantTrails(view);
        rotDeg = r2d(view.upRad);
        const boats = [];
        const allW = [];
        for (const b of view.visible) {
            const pts = trail(b, view);
            if (!pts.length) continue;
            for (const p of pts) allW.push([p.wx, p.wy]);
            boats.push({b, pts});
        }
        const us = view.usNow;
        if (ND.REVIEW && !moved) {
            // A review page opens on the whole course and our whole track, not following us;
            // framed again until our track has arrived or the reader pans or zooms (it opens
            // at the race start, with no track yet: framed again once the time moves on).
            if (!fitted && fitTo(view, true)) {
                follow = false;
                if (ownTrail && !ownTrail.failed && trailTo(ownTrail, view).length > 1) fitted = true;
            }
        } else if (!fitted && fitTo(view)) fitted = true;
        if (us && anchor && !(anchor.live && view.live)) {
            // Looking back (or just back to live): keep us where we were on screen, at the new
            // Up, as the time moves and its data arrives. A pan, zoom or fit drops the anchor.
            const [nux, nuy] = rotXY(anchor.sx, anchor.sy, rotDeg);
            center = {wx: mercX(us.lon) - nux / scale(), wy: mercY(us.lat) - nuy / scale()};
        }
        if (follow && us) {
            // Nudge just enough to keep us inside the inner 80%, in rotated screen space.
            const [sx, sy] = rotXY(
                (mercX(us.lon) - center.wx) * scale(),
                (mercY(us.lat) - center.wy) * scale(),
                -rotDeg
            );
            const px = W / 2 + sx;
            const py = H / 2 + sy;
            const mx = W * 0.1;
            const my = H * 0.1;
            let ddx = 0;
            let ddy = 0;
            if (px < mx) ddx = mx - px;
            else if (px > W - mx) ddx = W - mx - px;
            if (py < my) ddy = my - py;
            else if (py > H - my) ddy = H - my - py;
            if (ddx || ddy) {
                const [nux, nuy] = rotXY(ddx, ddy, rotDeg);
                center = {wx: center.wx - nux / scale(), wy: center.wy - nuy / scale()};
            }
        }
        if (us) {
            const [sx, sy] = rotXY(
                (mercX(us.lon) - center.wx) * scale(),
                (mercY(us.lat) - center.wy) * scale(),
                -rotDeg
            );
            anchor = {live: view.live, sx, sy};
        }
        draw(view, boats);
    }

    function draw(view, boats) {
        if (dark()) boats = boats.map((b) => (b.color === DRAW.US_COLOR ? {...b, color: DARK_US} : b));
        const cx = W / 2;
        const cy = H / 2;
        $('maprot').setAttribute('transform', `rotate(${(-rotDeg).toFixed(3)}, ${cx.toFixed(1)}, ${cy.toFixed(1)})`);
        renderTiles();
        const satT = renderSat(view);
        const radarT = renderRadar(view);
        const curLine = renderCurrent(view);
        showWaits();
        let s = '';
        const upright = (x, y) => `transform="rotate(${rotDeg.toFixed(3)}, ${x.toFixed(1)}, ${y.toFixed(1)})"`;
        const markAt = (m, strong) => {
            const [wx, wy] = projPx(mercX(m.lon), mercY(m.lat));
            const col = strong ? '#cc2033' : '#c77a85';
            return (
                `<circle cx="${wx.toFixed(1)}" cy="${wy.toFixed(1)}" r="9" fill="none" stroke="${col}" stroke-width="2"/>` +
                `<circle cx="${wx.toFixed(1)}" cy="${wy.toFixed(1)}" r="3.5" fill="${col}"/>` +
                `<text ${upright(wx, wy)} x="${(wx + 13).toFixed(1)}" y="${(wy + 4).toFixed(1)}" font-family="${FONT}" font-size="11" font-weight="700" fill="${col}" stroke="#fff" stroke-width="3" paint-order="stroke">${DRAW.esc(m.name || 'WPT')}</text>`
            );
        };
        const course = ND.prefs.courseLine ? view.course : null;
        if (course) {
            // The course, whatever Up is: a dashed line through the marks; our next mark is
            // the strong one with Up = Course, else the waypoint Up points to.
            // Each leg its own dashed line, COURSE_OFFSET_PX to the right of its direction:
            // an out-and-back course's return leg lies beside the outbound, not on it, where
            // the two sets of dashes out of step would read as one solid line.
            const ms = course.marks;
            const pts = ms.map((m) => projPx(mercX(m.lon), mercY(m.lat)));
            for (let k = 1; k < pts.length; k++) {
                const [x1, y1] = pts[k - 1];
                const [x2, y2] = pts[k];
                const len = Math.hypot(x2 - x1, y2 - y1);
                if (len < 1) continue; // a mark listed twice in a row
                // Right of travel on screen (y down): (-dy, dx) normalised.
                const ox = (-(y2 - y1) / len) * COURSE_OFFSET_PX;
                const oy = ((x2 - x1) / len) * COURSE_OFFSET_PX;
                s += `<line class="course" x1="${(x1 + ox).toFixed(1)}" y1="${(y1 + oy).toFixed(1)}" x2="${(x2 + ox).toFixed(1)}" y2="${(y2 + oy).toFixed(1)}" stroke="#c77a85" stroke-width="1.5" stroke-dasharray="6 5"/>`;
            }
            const ours = view.frame === 'course' && view.usNow ? course.mark(view.usNow) : -1;
            ms.forEach((m, k) => (s += markAt(m, k === ours)));
        }
        if (view.wp && view.wp.isCourse) {
            // Up = Course with the course hidden: just our next mark.
            if (!course && view.usNow) s += markAt(view.wp.marks[view.wp.mark(view.usNow)], true);
        } else if (view.wp) s += markAt(view.wp, true);
        const usB = ownTrail && view.all.find((b) => b.isUs);
        if (usB) s += fullTrack(trailTo(ownTrail, view), dark() ? DARK_US : usB.color, 1.2);
        for (const id of view.picked) {
            const b = boatTrails.has(id) && view.all.find((x) => x.id === id);
            if (b) s += fullTrack(trailTo(boatTrails.get(id), view), DRAW.vivid(b.color), 1.2, 1);
        }
        hits = [];
        // The boats selected before, us, then the selection, on top.
        const z = (x) => (x.b.id === view.sel ? 3 : x.b.isUs ? 2 : view.picked.has(x.b.id) ? 1 : 0);
        boats.sort((a, b) => z(a) - z(b));
        const projected = boats.map(({b, pts}) => ({
            b,
            proj: pts.map((p) => {
                const [px, py] = projPx(p.wx, p.wy);
                return {...p, px, py};
            })
        }));
        const baseLen = (b) => (b.isUs ? 13 : 11) * 2;
        const hullLen = (b) => baseLen(b) * (b.id === view.sel ? 1.5 : 1);
        if (ND.prefs.relPerf || ND.prefs.relPerfAvg)
            // Under every track and hull, so a ring never hides another boat. Sized from the
            // unselected hull: selecting a boat must not change its ring, or the sizes no
            // longer compare.
            for (const {b, proj} of projected) {
                const q = proj[proj.length - 1];
                if (q.newest) s += perfHalo(q, b, view, baseLen(b));
            }
        for (const {b, proj} of projected) {
            for (const q of proj) {
                const [ox, oy] = rotXY(q.px - cx, q.py - cy, -rotDeg); // screen position after rotation
                hits.push({id: b.id, t: q.t, x: cx + ox, y: cy + oy, newest: !!q.newest});
            }
            const wMin = b.isUs ? 0.5 : 0.4;
            const wMax = b.isUs ? 7.2 : 5.2;
            const spanMs = Math.max(1, view.now - proj[0].t);
            const segs = [];
            for (let i = 0; i < proj.length - 1; i++) {
                if (proj[i + 1].t - proj[i].t > view.staleMs) continue; // break only on long gaps
                const f =
                    (DERIVE.ageFrac(proj[i].t, view.now, spanMs) + DERIVE.ageFrac(proj[i + 1].t, view.now, spanMs)) / 2;
                segs.push([proj[i].px, proj[i].py, proj[i + 1].px, proj[i + 1].py, f]);
            }
            // The track of each boat selected (view.picked) in full colour, not faded with age
            // (Greg, 2026-12-28): its width still tapers.
            const full = view.picked.has(b.id);
            const trackColor = full ? DRAW.vivid(b.color) : b.color;
            s += full
                ? DRAW.taper(segs, trackColor, wMin, wMax, 1, 1, ' class="seltrack"')
                : DRAW.taper(segs, trackColor, wMin, wMax, 0.08, 0.9);
            const hi = b.id === view.sel ? ' class="hi"' : '';
            for (const q of proj) {
                if (q.newest) {
                    const e = ND.prefs.cogLines ? vectorEnd(q, b, view) : null;
                    if (e)
                        s += `<line class="vec" data-id="${DRAW.esc(b.id)}" x1="${q.px.toFixed(1)}" y1="${q.py.toFixed(1)}" x2="${e[0].toFixed(1)}" y2="${e[1].toFixed(1)}" stroke="${b.color}" stroke-width="${b.id === view.sel ? 2.4 : 1.2}" stroke-linecap="round" opacity="${b.id === view.sel ? 1 : 0.7}"/>`;
                    const th = Number.isFinite(q.cogRad) ? q.cogRad : 0;
                    const ang = Math.atan2(-Math.cos(th), Math.sin(th)); // north-up screen direction
                    const len = hullLen(b);
                    s += `<polygon${hi} points="${DRAW.boatIcon(q.px, q.py, ang, len)}" fill="${b.color}"/>`;
                    const label = ND.prefs.names ? b.name : ND.prefs.initials ? DRAW.initials(b.name) : '';
                    if (label)
                        // Beside the hull, upright whatever the rotation, haloed to read over tracks.
                        s += `<text class="bname" ${upright(q.px, q.py)} x="${(q.px + 14).toFixed(1)}" y="${(q.py + 4).toFixed(1)}" font-family="${FONT}" font-size="${ND.prefs.names ? 10 : 13}" fill="${b.color}" stroke="#fff" stroke-width="3" paint-order="stroke">${DRAW.esc(label)}</text>`;
                } else {
                    const fr = DERIVE.ageFrac(q.t, view.now, spanMs);
                    const op = full ? 1 : (0.1 + 0.55 * fr).toFixed(2);
                    s += `<circle cx="${q.px.toFixed(1)}" cy="${q.py.toFixed(1)}" r="2.2" fill="${trackColor}" opacity="${op}"/>`;
                }
            }
        }
        s += selFix(view);
        $('mapcontent').innerHTML = s;
        const range = rangeCircles(view);
        $('mapcircles').innerHTML = range.circles;
        $('maprings').innerHTML = ladder(view);
        $('mapcirclelabels').innerHTML = range.labels; // over the rungs, which would strike them out
        $('rangeChk').checked = !!ND.prefs.rangeRings;
        $('rangeChk').disabled = !view.usNow;
        $('rangeLbl').classList.toggle('off', !view.usNow);
        $('windChk').checked = !!ND.prefs.ladder;
        $('windChk').disabled = view.twd == null;
        $('windLbl').classList.toggle('off', view.twd == null);
        // Contrast: the pale edges of whichever of these is shown and has them.
        const edged =
            !!curDrawn ||
            (!!LADDER[ND.prefs.base]?.halo &&
                ((ND.prefs.ladder && view.twd != null) || (ND.prefs.rangeRings && !!view.usNow)));
        $('edgeChk').checked = !!ND.prefs.edges;
        $('edgeChk').disabled = !edged;
        $('edgeLbl').classList.toggle('off', !edged);
        $('vecTcfChk').checked = !!ND.prefs.vecTcf;
        // TCF corrects the COG indicator lines and the relative performance halos.
        const tcfUsed = ND.prefs.cogLines || ND.prefs.relPerf || ND.prefs.relPerfAvg;
        $('vecTcfChk').disabled = !tcfUsed;
        $('vecTcfLbl').classList.toggle('off', !tcfUsed);
        $('cogChk').checked = !!ND.prefs.cogLines;
        $('namesChk').checked = !!ND.prefs.names;
        $('initialsChk').checked = !!ND.prefs.initials;
        $('relPerfChk').checked = !!ND.prefs.relPerf;
        $('relPerfAvgChk').checked = !!ND.prefs.relPerfAvg;
        $('courseChk').checked = !!ND.prefs.courseLine;
        $('courseChk').disabled = !view.course;
        $('courseLbl').classList.toggle('off', !view.course);
        const radarPicked = !!(view.snap.radar && view.snap.radar.sites.length);
        $('radarChk').checked = !!ND.prefs.radar;
        $('radarChk').disabled = !radarPicked;
        $('radarLbl').classList.toggle('off', !radarPicked);
        const keyArgs = [FONT, ink(), dark() ? BG.dark : '#fff'];
        const divKey = DRAW.colorKey(view.visible, 6, 12, ...keyArgs);
        let o = scaleBar() + northIndicator(rotDeg) + divKey;
        // Under the divisions' key, a line of 14 px each, while a halo is drawn.
        if (s.includes('class="perf')) o += DRAW.perfKey(6, 12 + 14 * (divKey.split('<circle').length - 1), ...keyArgs);
        $('satChk').checked = !!ND.prefs.satellite;
        $('curChk').checked = !!ND.prefs.current;
        const bom = [radarShown ? 'Radar' : null, satShown ? 'Satellite' : null].filter(Boolean);
        const attr = [
            ATTR[ND.prefs.base],
            bom.length ? bom.join(', ') + ' &#169; Bureau of Meteorology' : null,
            curCount ? 'Current: IMOS' : null
        ].filter(Boolean);
        if (attr.length)
            o += `<text x="${W - 4}" y="${H - 5}" text-anchor="end" font-family="${FONT}" font-size="8" fill="${dark() ? '#a8b6c4' : '#8090a0'}">${attr.join(' &middot; ')}</text>`;
        $('curstep').classList.toggle('hidden', !(curCount && curSteps));
        $('curstep').classList.toggle('dark', dark());
        // The current's age at the time shown (Greg, 2026-12-29), over the attribution.
        if (curCount)
            o +=
                currentLegend() +
                `<text id="curage" x="${W - 4}" y="${H - 17}" text-anchor="end" font-family="${FONT}" font-size="11" fill="${dark() ? '#7fe3d4' : '#00796b'}" stroke="${dark() ? BG.dark : '#ffffff'}" stroke-width="3" paint-order="stroke">current ${curAge}</text>`;
        $('mapoverlay').innerHTML = o;
        $('mapLine').innerHTML =
            `<b>Chart</b> &middot; ${DRAW.esc(view.upName)} up` +
            (view.up == null && view.frame !== 'north' ? ' (unknown: north up)' : '') +
            ` &middot; z${zoom.toFixed(1)}` +
            (radarT != null
                ? ` &middot; radar ${new Date(radarT).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}`
                : '') +
            (satT != null
                ? ` &middot; satellite ${new Date(satT).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}`
                : '') +
            (curLine ? ` &middot; ${curLine}` : '');
    }

    /** Nearest drawn boat point to an svg position; current positions win over trail dots. */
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

    function redraw() {
        if (lastView) render(lastView);
    }

    // A pan or zoom: stop following us (Fit follows again).
    function goAbs() {
        follow = false;
        anchor = null;
        moved = true;
    }

    function zoomAbout(x, y, dz) {
        const sc = scale();
        const [ox, oy] = rotXY(x - W / 2, y - H / 2, rotDeg);
        const wxAt = center.wx + ox / sc;
        const wyAt = center.wy + oy / sc;
        zoom = Math.max(MIN_Z, Math.min(MAX_Z, zoom + dz));
        const s2 = scale();
        center = {wx: wxAt - ox / s2, wy: wyAt - oy / s2};
    }

    function init() {
        const svg = $('map');
        const px = (cx, cy) => {
            const r = svg.getBoundingClientRect();
            if (!r.width) return [0, 0];
            return [((cx - r.left) * W) / r.width, ((cy - r.top) * H) / r.height];
        };
        const moved = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) > TAP;
        function panTo(cur, start) {
            goAbs();
            const sc = scale();
            const [nux, nuy] = rotXY(cur[0] - start.p[0], cur[1] - start.p[1], rotDeg);
            center = {wx: start.c.wx - nux / sc, wy: start.c.wy - nuy / sc};
            redraw();
        }
        function tapAt(pt, client) {
            const h = hitTest(pt[0], pt[1]);
            if (h) ND.select(h.id, client[0], client[1], h.t);
            else ND.clearSel();
        }

        // Mouse and pen: pointer events, captured on the svg root.
        let mDrag = null;
        svg.addEventListener('pointerdown', (ev) => {
            if (ev.pointerType === 'touch') return;
            ev.preventDefault();
            try {
                svg.setPointerCapture(ev.pointerId);
            } catch (e) {
                /* not capturable */
            }
            mDrag = {p: px(ev.clientX, ev.clientY), c: {...center}, panning: false};
        });
        svg.addEventListener('pointermove', (ev) => {
            if (ev.pointerType === 'touch' || !mDrag) return;
            const cur = px(ev.clientX, ev.clientY);
            if (!mDrag.panning && moved(cur, mDrag.p)) mDrag.panning = true;
            if (mDrag.panning) panTo(cur, mDrag);
        });
        const mEnd = (ev) => {
            if (ev.pointerType === 'touch' || !mDrag) return;
            if (!mDrag.panning && ev.type === 'pointerup') tapAt(px(ev.clientX, ev.clientY), [ev.clientX, ev.clientY]);
            mDrag = null;
        };
        svg.addEventListener('pointerup', mEnd);
        svg.addEventListener('pointercancel', mEnd);
        svg.addEventListener(
            'wheel',
            (ev) => {
                ev.preventDefault();
                const [x, y] = px(ev.clientX, ev.clientY);
                goAbs();
                zoomAbout(x, y, ev.deltaY < 0 ? 0.35 : -0.35);
                redraw();
            },
            {passive: false}
        );

        // Touch: a tap selects, one finger pans, two fingers pinch.
        let tDrag = null;
        let pin = null;
        const tlist = (tl) => [...tl].map((t) => px(t.clientX, t.clientY));
        svg.addEventListener(
            'touchstart',
            (ev) => {
                ev.preventDefault();
                if (ev.touches.length >= 2) {
                    const [a, b] = tlist(ev.touches);
                    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
                    const sc = scale();
                    const [ox, oy] = rotXY(mid[0] - W / 2, mid[1] - H / 2, rotDeg);
                    // The world point under the fingers at pinch start stays under their midpoint.
                    pin = {
                        d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1,
                        z: zoom,
                        w: [center.wx + ox / sc, center.wy + oy / sc]
                    };
                    tDrag = null;
                } else {
                    const t = ev.touches[0];
                    tDrag = {
                        p: px(t.clientX, t.clientY),
                        c: {...center},
                        client: [t.clientX, t.clientY],
                        panning: false
                    };
                    pin = null;
                }
            },
            {passive: false}
        );
        svg.addEventListener(
            'touchmove',
            (ev) => {
                ev.preventDefault();
                if (ev.touches.length >= 2 && pin) {
                    const [a, b] = tlist(ev.touches);
                    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
                    goAbs();
                    // Absolute (not incremental) from the pinch-start state: no drift.
                    zoom = Math.max(MIN_Z, Math.min(MAX_Z, pin.z + Math.log2(Math.max(1e-3, d / pin.d))));
                    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
                    const sc = scale();
                    const [ox, oy] = rotXY(mid[0] - W / 2, mid[1] - H / 2, rotDeg);
                    center = {wx: pin.w[0] - ox / sc, wy: pin.w[1] - oy / sc};
                    redraw();
                } else if (ev.touches.length === 1 && tDrag) {
                    const cur = px(ev.touches[0].clientX, ev.touches[0].clientY);
                    if (!tDrag.panning && moved(cur, tDrag.p)) tDrag.panning = true;
                    if (tDrag.panning) panTo(cur, tDrag);
                }
            },
            {passive: false}
        );
        const tEnd = (ev) => {
            if (ev.touches.length === 0) {
                if (ev.type === 'touchend' && tDrag && !tDrag.panning && !pin) tapAt(tDrag.p, tDrag.client);
                tDrag = null;
                pin = null;
            } else if (ev.touches.length === 1) {
                // Pinch down to one finger: continue as a pan.
                pin = null;
                const t = ev.touches[0];
                tDrag = {p: px(t.clientX, t.clientY), c: {...center}, client: [t.clientX, t.clientY], panning: true};
            }
        };
        svg.addEventListener('touchend', tEnd);
        svg.addEventListener('touchcancel', tEnd);

        $('radarRangeSel').addEventListener('change', (e) => {
            ND.setPrefs({radarRange: Number(e.target.value)});
            radarKey = '';
            redraw();
            ND.refresh(); // a poll now: the server starts on the range picked
        });
        $('satSel').addEventListener('change', (e) => {
            ND.setPrefs({satProduct: e.target.value});
            satKey = '';
            redraw();
            ND.refresh(); // a poll now: the server starts on the product picked
        });
        $('baseSel').addEventListener('change', (e) => {
            ND.setPrefs({base: e.target.value});
            syncBase();
            tileKey = '';
            redraw();
        });
        $('curPrev').addEventListener('click', () => stepCurrent(-1));
        $('curNext').addEventListener('click', () => stepCurrent(1));
        // View: a popup of tick boxes; closed by the button again or a tap outside it.
        const pop = $('viewpop');
        const showPop = (on) => {
            pop.classList.toggle('hidden', !on);
            $('viewBtn').setAttribute('aria-expanded', String(on));
        };
        $('viewBtn').addEventListener('click', () => showPop(pop.classList.contains('hidden')));
        document.addEventListener('pointerdown', (e) => {
            if (!pop.classList.contains('hidden') && !e.target.closest('.viewwrap')) showPop(false);
        });
        for (const [id, key] of [
            ['courseChk', 'courseLine'],
            ['windChk', 'ladder'],
            ['rangeChk', 'rangeRings'],
            ['edgeChk', 'edges'],
            ['vecTcfChk', 'vecTcf'],
            ['cogChk', 'cogLines'],
            ['namesChk', 'names'],
            ['initialsChk', 'initials'],
            ['relPerfChk', 'relPerf'],
            ['relPerfAvgChk', 'relPerfAvg'],
            ['radarChk', 'radar'],
            ['satChk', 'satellite'],
            ['curChk', 'current']
        ])
            $(id).addEventListener('change', (e) => {
                const set = {[key]: e.target.checked};
                // Labels or Initials: ticking one unticks the other.
                if (e.target.checked && key === 'names') set.initials = false;
                if (e.target.checked && key === 'initials') set.names = false;
                ND.setPrefs(set);
                redraw();
                // The server fetches these only when asked: at once, not at the next poll.
                if (['radar', 'satellite', 'current'].includes(key) && e.target.checked) ND.refresh();
            });
        // A review page has no radar (never exported: lib/radar.js).
        if (ND.REVIEW) {
            $('radarLbl').classList.add('hidden');
            $('satLbl').classList.add('hidden');
            // Ocean current only when exported with it.
            const cur = ND.source.data.current;
            if (!cur || !cur.maps.length) $('curLbl').classList.add('hidden');
        }
        $('fitBtn').addEventListener('click', () => {
            if (lastView && fitTo(lastView)) {
                follow = true;
                redraw();
            }
        });
        syncBase();
    }

    // The background under the tiles: Dark (decided 2026-12-20) is CSS darkslategray, so
    // satellite cloud stands out; the others white.
    const BG = {dark: '#2f4f4f'};
    const dark = () => ND.prefs.base === 'dark';
    // Grey marks (scale bar, ladder labels, attribution) and our own boat's colour, which is
    // near black: lighter on Dark.
    const ink = () => (dark() ? '#c8d4de' : '#556070');
    const DARK_US = '#f2f5f8';
    function syncBase() {
        $('baseSel').value = ND.prefs.base;
        $('mapbg').setAttribute('fill', BG[ND.prefs.base] || '#ffffff');
    }

    // Exposed for browser tests: the current view state.
    const state = () => ({center: {...center}, zoom, rotDeg, follow, W, H, ppn: pxPerNm()});

    ND.tabs.geo = {
        init,
        render,
        shown() {
            measure();
        },
        state,
        fixesOnScreen,
        hitTest: (x, y) => hitTest(x, y)
    };
})();
