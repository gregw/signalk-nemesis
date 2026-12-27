'use strict';
/* global ND, UNITS, GEO, DERIVE, DRAW */
/*
 * Boats tab (wiki section 5): one row per shown boat with a nemesis toggle, name over
 * SOG/COG, and two strip charts over the period, newest on the right: VMG toward Up and
 * lead toward Up. Sign: + = they are doing better than us (wiki section 8).
 * Every chart is centred on its own data (on its latest value when a capped column is
 * shorter than its data: Setup, Data, Limit strip chart ranges); a column shares one window height. Tapping a
 * chart widens its column, then doubles the row height, then goes back (layout()).
 */
(() => {
    const $ = (id) => document.getElementById(id);
    const pad3 = (deg) => (deg == null ? '---' : String(Math.round(deg) % 360).padStart(3, '0'));

    const NO_TARGET = {waypoint: 'no waypoint', course: 'no course'};
    const WIND_FRAMES = new Set(['upwind', 'downwind']);

    /** What the frame lacks (no waypoint, course or wind), as an error span; or null. */
    function missing(view) {
        const why =
            NO_TARGET[view.frame] && !view.wp
                ? NO_TARGET[view.frame]
                : WIND_FRAMES.has(view.frame) && view.up == null
                  ? 'no wind'
                  : null;
        return why ? `<span class="err">${why}</span>` : null;
    }

    /*
     * Up = North gives no useful VMG or lead toward north: the first column is SOG (delta:
     * theirs minus ours at their report time), and the second is range from us.
     */
    function leadOf(r, u, view) {
        if (view.frame !== 'north') return DERIVE.lead(r, u, view.frame, view.wp);
        return r && u ? GEO.distance(u, r) : null;
    }
    function sogOf(r, view, delta) {
        if (!r || !Number.isFinite(r.sogMs)) return null;
        if (!delta) return r.sogMs;
        const u = view.usAt(r.t);
        return u && Number.isFinite(u.sogMs) ? r.sogMs - u.sogMs : null;
    }

    /** Chart series in display units (kn, nm) plus the values used for sorting. */
    function rowData(b, view, delta) {
        const win = ND.inWindow(b.series, view);
        const off = b.series.length - win.length;
        const vmg = [];
        const lead = [];
        const north = view.frame === 'north';
        for (let j = 0; j < win.length; j++) {
            const i = off + j;
            const r = win[j];
            let v;
            if (north) v = b.isUs ? (delta ? null : r.sogMs) : sogOf(r, view, delta);
            else if (b.isUs) {
                // From our whole track, whatever samples of it Show draws.
                const k = b.atReports ? DERIVE.indexAtOrBefore(view.usSeries, r.t) : i;
                v = delta ? null : DERIVE.ownVmgAbs(b.atReports ? view.usSeries : b.series, k, view.ctx);
            } else v = DERIVE.vmgToward(b.series, i, view.ctx, delta ? 'rel' : 'abs');
            vmg.push({t: r.t, v: UNITS.kn(v), src: r.src});
            if (!b.isUs) lead.push({t: r.t, v: UNITS.nm(leadOf(r, view.usAt(r.t), view)), src: r.src});
        }
        // Finished after its last report (a tracker stops short of the line): its lead at the
        // finish ends the chart.
        const f = b.atFinish;
        if (f && f.t >= view.now - view.periodMs) {
            vmg.push({t: f.t, v: null, src: f.src});
            lead.push({t: f.t, v: UNITS.nm(leadOf(f, view.usAt(f.t), view)), src: f.src});
        }
        const s = b.cur;
        const ci = s ? b.series.indexOf(s) : -1;
        const u = s && !b.isUs ? view.usAt(s.t) : null;
        const num = (v) => (v != null && Number.isFinite(v) ? v : null);
        const vmgNow = !s
            ? null
            : north
              ? s.sogMs
              : b.isUs
                ? // From our whole track, whatever samples of it Show draws (as the chart above).
                  DERIVE.ownVmgAbs(view.usSeries, view.usSeries.indexOf(s), view.ctx)
                : DERIVE.vmgAbs(b.series, ci, view.ctx);
        return {
            b,
            s,
            u,
            vmg,
            lead,
            // Sort values (null: unknown, sorted last either way). VMG is absolute: the
            // ranking by VMG and by delta VMG is the same.
            range: b.isUs ? 0 : s && u ? GEO.distance(u, s) : null,
            sog: s ? num(s.sogMs) : null,
            cog: s ? num(s.cogRad) : null,
            vmgNow: num(vmgNow),
            // The column sorts largest first: most ahead, or with Up = North the nearest.
            leadNow: b.isUs ? 0 : num(s && u ? (north ? -1 : 1) * leadOf(s, u, view) : null)
        };
    }

    // Sort by heading (ND.sortSpec): Boat cycles name, SOG, COG and range; VMG steps through
    // VMG and delta VMG (theirs minus ours), each best first then reversed; Lead is one key.
    // Natural orders: A-Z, fastest, 000 first, nearest, best VMG, most ahead.
    const GROUPS = {
        boat: [
            {key: 'name', dir: 1},
            {key: 'sog', dir: -1},
            {key: 'cog', dir: 1},
            {key: 'range', dir: 1}
        ],
        vmg: {
            steps: [
                {key: 'vmg', dir: -1},
                {key: 'vmg', dir: 1},
                {key: 'dvmg', dir: -1},
                {key: 'dvmg', dir: 1}
            ]
        },
        lead: [{key: 'lead', dir: -1}]
    };
    const KEY_LABEL = {name: 'Boat', sog: 'SOG', cog: 'COG', range: 'Range'};
    // The old Sort menu's choice, carried over once.
    const OLD_SORT = {
        near: {g: 'boat', i: 3},
        alpha: {g: 'boat', i: 0},
        vmg: {g: 'vmg', i: 0},
        waypoint: {g: 'lead', i: 0}
    };
    if (!ND.prefs.sortBoats) {
        ND.prefs.sortBoats = OLD_SORT[ND.prefs.sort] || OLD_SORT.near;
        ND.savePrefs();
    }
    const spec = () => ND.sortSpec('sortBoats', GROUPS, 'boat');
    // Delta VMG sticks: sorting by another column keeps it, and only the VMG heading (sorting
    // by it again, which starts at VMG) changes it.
    ND.sortHooks.sortBoats = (sp) => {
        if (sp.g === 'vmg') ND.prefs.boatsDelta = sp.key === 'dvmg';
    };

    function sortRows(rows, sp) {
        const val = {
            name: (r) => r.b.name,
            sog: (r) => r.sog,
            cog: (r) => r.cog,
            range: (r) => r.range,
            vmg: (r) => r.vmgNow,
            dvmg: (r) => r.vmgNow,
            lead: (r) => r.leadNow
        }[sp.key];
        // By name or range our own row stays on top; by speed, VMG or lead it takes its place.
        const pinUs = sp.key === 'name' || sp.key === 'range';
        rows.sort((x, y) => {
            if (pinUs && (x.b.isUs || y.b.isUs)) return x.b.isUs ? -1 : 1;
            const a = val(x);
            const c = val(y);
            if (sp.key === 'name') return ND.cmpNames(x.b, y.b, sp.dir);
            if (a == null || c == null) return a == null ? (c == null ? 0 : 1) : -1;
            return sp.dir * (typeof a === 'string' ? a.localeCompare(c) : a - c);
        });
    }

    const {extent, chip, fmtSpan} = DRAW;

    function render(view) {
        const list = $('blist');
        if (!view.snap) {
            const noWp = missing(view);
            $('bhead').innerHTML = '';
            list.innerHTML = '<div class="empty">Waiting for data from the plugin.</div>';
            return;
        }
        const delta = !!ND.prefs.boatsDelta;
        const rows = view.visible.map((b) => rowData(b, view, delta));
        const sp = spec();
        sortRows(rows, sp);

        // Window height per column: the largest range in any shown row, with a floor so
        // a flat line doesn't magnify noise.
        let vSpan = 0;
        let dSpan = 0;
        for (const r of rows) {
            r.vExt = extent(r.vmg);
            r.dExt = extent(r.lead);
            if (r.vExt[1] >= r.vExt[0]) vSpan = Math.max(vSpan, r.vExt[1] - r.vExt[0]);
            if (r.dExt[1] >= r.dExt[0]) dSpan = Math.max(dSpan, r.dExt[1] - r.dExt[0]);
        }
        vSpan = Math.max(vSpan, 0.2);
        dSpan = Math.max(dSpan, 0.05);
        // Limit strip chart ranges (Setup, Data): one bad report must not flatten the column.
        // Rows twice as tall allow twice the range (decided 2026-12-06).
        if (ND.prefs.chartLimits !== false) {
            const k = ND.prefs.boatsChart === 2 ? 2 : 1;
            vSpan = Math.min(vSpan, k * DRAW.SPEED_SPAN_KN);
            dSpan = Math.min(dSpan, (k * DRAW.LEAD_NM_PER_H * view.periodMs) / 3600e3);
        }

        const fmtV = (v) => (delta ? DRAW.signed(v, 1) : v.toFixed(1));
        const fmtD =
            view.frame === 'north'
                ? (v) => UNITS.fmt(v, Math.abs(v) < 10 ? 1 : 0)
                : (v) => DRAW.signed(v, Math.abs(v) < 10 ? 1 : 0);
        const html = rows.map((r) => {
            const b = r.b;
            const s = r.s;
            const sel = view.sel === b.id ? ' hi' : '';
            let hdr;
            if (!s) hdr = '<span class="muted">no fix</span>';
            else if (s.held) hdr = `<span class="muted">last fix ${ND.fmtDayClock(s.lastT)}</span>`;
            else hdr = `${UNITS.fmt(UNITS.kn(s.sogMs), 1)}kn ${pad3(UNITS.deg(s.cogRad))}&deg;`;
            // Up = Course: the mark this boat's latest report is sailing to (its own pick).
            // The range from us, always, on the line of the next mark.
            const rng =
                !b.isUs && r.range != null
                    ? `<span class="rg" title="range">${UNITS.fmt(UNITS.nm(r.range), 1)}nm</span> `
                    : '';
            const mk =
                s && view.wp && view.wp.isCourse
                    ? view.wp.finished(s)
                        ? '<span class="nx fin" title="finished">finished</span>'
                        : `<span class="nx" title="next mark">&#8594; ${DRAW.esc(view.wp.marks[view.wp.mark(s)].name || '?')}</span>`
                    : '';
            const next = rng || mk ? `<span class="rd nm">${rng}${mk}</span>` : '';
            const [vLo, vHi] = DRAW.windowOf(r.vmg, r.vExt, vSpan);
            const [dLo, dHi] = DRAW.windowOf(r.lead, r.dExt, dSpan);
            // A dot per report for other boats (ours is a dense 1 s track, not reports).
            const fx = !b.isUs;
            const vChart = DRAW.spark(r.vmg, b.color, vLo, vHi, view.now, view.periodMs, view.staleMs, fx);
            const dChart = b.isUs
                ? ''
                : DRAW.spark(r.lead, b.color, dLo, dHi, view.now, view.periodMs, view.staleMs, fx);
            const vCv = chip(DRAW.latestPos(r.vmg, vLo, vHi, view.now, view.periodMs), fmtV);
            const dCv = b.isUs ? '' : chip(DRAW.latestPos(r.lead, dLo, dHi, view.now, view.periodMs), fmtD);
            const icon = b.isUs
                ? `<span class="bico me">${DRAW.listIcon(b.color)}</span>`
                : `<button class="bico ${b.nemesis ? 'nem' : ''}" data-nem="${DRAW.esc(b.id)}" data-hit="1" title="${b.nemesis ? 'nemesis: tap to remove' : 'tap to mark as nemesis'}">${DRAW.listIcon(b.color)}</button>`;
            return `<div class="brow ${s ? '' : 'gone'} ${b.isUs ? 'us' : ''}${sel}" data-id="${DRAW.esc(b.id)}">
        ${icon}
        <div class="idcol" data-sel="${DRAW.esc(b.id)}" data-hit="1">
          <span class="bn ${b.isUs ? 'ref' : ''}">${DRAW.esc(b.name)}</span>
          <span class="rd">${hdr}</span>${next}
        </div>
        <div class="chart" data-chart="vmg">${vCv}<span class="spkwrap">${vChart}</span></div>
        <div class="chart" data-chart="lead">${dCv}<span class="spkwrap">${dChart}</span></div>
      </div>`;
        });
        if (rows.length <= 1) html.push('<div class="empty">No other boats to show. Try Show: All.</div>');

        const noWp = missing(view);
        const north = view.frame === 'north';
        // Toward a point (Waypoint, Course, a mark) it is VMC; toward a direction, VMG.
        const vName = north ? 'SOG' : view.frame === 'waypoint' || view.frame === 'course' ? 'VMC' : 'VMG';
        const mark = (g) => ND.sortMark(sp, g);
        const sub = 'SOG/COG';
        const rng = (v) => `<span class="bh-rng" title="height of every chart in this column">${v}</span>`;
        $('bhead').innerHTML =
            `<span class="sp" style="width:30px"></span>` +
            `<button class="bh-id sorth" data-sort="boat" title="sort: name, SOG, COG, range, then each reversed"><b>${sp.g === 'boat' ? KEY_LABEL[sp.key] : 'Boat'}${mark('boat')}</b><span class="bh-sub">${sub}</span></button>` +
            `<button class="bh-col sorth" data-col="vmg" data-sort="vmg" title="sort: ${vName}, then delta ${vName} (theirs minus ours), each reversed; delta stays until ${vName} is sorted again"><b>${delta ? '&Delta;' : ''}${vName}${mark('vmg')}</b>${rng(noWp || fmtSpan(vSpan, 'kn'))}</button>` +
            `<button class="bh-col sorth" data-col="lead" data-sort="lead" title="${north ? 'range from us; sort nearest first' : 'sort by lead'}"><b>${north ? 'Range' + ND.sortMark({...sp, dir: -sp.dir}, 'lead') : 'Lead' + mark('lead')}</b>${rng(noWp || fmtSpan(dSpan, 'nm'))}</button>`;
        layout();
        const scroll = list.scrollTop; // preserve scroll across re-renders
        list.innerHTML = html.join('');
        list.scrollTop = scroll;
    }

    /*
     * Tapping a chart steps the layout: its column full width (the other column hidden),
     * then also every row twice as tall, then back to normal. Kept in prefs.
     */
    function layout() {
        const st = ND.prefs.boatsChart;
        const pane = $('pane-boats');
        pane.classList.toggle('wide', st >= 1);
        pane.classList.toggle('tall', st === 2);
        pane.dataset.wide = st >= 1 ? ND.prefs.boatsWide : '';
    }
    function stepChart(col) {
        const st = ND.prefs.boatsChart;
        ND.prefs.boatsChart = st >= 2 ? 0 : st + 1;
        if (st === 0) ND.prefs.boatsWide = col;
        ND.savePrefs();
        layout();
        ND.render(true); // the range limit follows the row height
    }

    function init() {
        $('bhead').addEventListener('click', (e) => {
            const h = e.target.closest('[data-sort]');
            if (h) ND.clickSort('sortBoats', GROUPS, 'boat', h.dataset.sort);
        });
        $('blist').addEventListener('click', (e) => {
            const n = e.target.closest('[data-nem]');
            if (n) return ND.toggleNemesis(n.dataset.nem);
            const s = e.target.closest('[data-sel]');
            if (s) return ND.select(s.dataset.sel, e.clientX, e.clientY);
            const c = e.target.closest('[data-chart]');
            if (c) stepChart(c.dataset.chart);
        });
        if (ND.prefs.boatsChart !== 1 && ND.prefs.boatsChart !== 2) ND.prefs.boatsChart = 0;
        if (ND.prefs.boatsWide !== 'lead') ND.prefs.boatsWide = 'vmg';
        layout();
    }

    ND.tabs.boats = {init, render};
})();
