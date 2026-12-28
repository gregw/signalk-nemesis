'use strict';
/* global ND, UNITS, DERIVE, DRAW */
/*
 * Race tab, the TCF tab until 2026-12-07 (wiki section 3.6; its id stays tcf): time-on-time handicap against us. A TCF box per boat
 * (saved on the server, PUT setTcf), then Should (labelled Expected) and Actual in nm at the boat's latest
 * report, and Net (the TCF corrected lead) as a strip chart over the period like the
 * Boats tab, so a boat whose latest report is a little old still shows its trend.
 * Sorted by tapping a heading, by default the latest Net.
 * Always toward the course from Setup > Course (each boat's own next mark, then along the
 * later marks), whatever Up is (decided 2026-12-06): Should is time owed at a smoothed VMC
 * along it, Actual the lead along it. The race start is set on Setup > Course too.
 * Inputs are never re-rendered while focused (prototype lesson).
 */
(() => {
    const $ = (id) => document.getElementById(id);

    const nm = (m) => UNITS.nm(m);
    const fmt = (m) => DRAW.signed(nm(m), 1);

    function focusedInput() {
        const a = document.activeElement;
        return a && a.classList.contains('tcfin');
    }

    // How Should is worked out, with the elapsed time.
    // Only a problem is shown: why Should is missing (no start time, or a reason from derive).
    function renderErr(view, reason) {
        const st = view.snap && view.snap.start;
        const why = !st
            ? 'no start time: set it on Setup, Course'
            : !view.course
              ? 'no course: set it on Setup, Course'
              : reason
                ? `Expected: ${reason}`
                : '';
        $('tcfErr').textContent = why;
        $('tcfErr').classList.toggle('hidden', !why);
    }

    // Sort by heading (ND.sortSpec): A-Z, highest TCF, nearest the finish then furthest
    // sailed (one heading, with each reversed), most Should then most Actual (one heading),
    // most Net (the handicap standing). Our row takes its place (at 0) except by name.
    const GROUPS = {
        boat: [{key: 'name', dir: 1}],
        tcf: [{key: 'tcf', dir: -1}],
        dtf: [
            {key: 'dtf', dir: 1},
            {key: 'sailed', dir: -1}
        ],
        sa: [
            {key: 'should', dir: -1},
            {key: 'actual', dir: -1}
        ],
        net: [{key: 'net', dir: -1}]
    };

    function sortRows(rows, sp) {
        const num = (v) => (v != null && Number.isFinite(v) ? v : null);
        const val = {
            name: (r) => r.b.name,
            tcf: (r) => num(r.b.tcf),
            dtf: (r) => num(r.dtf),
            sailed: (r) => num(r.b.sailed),
            should: (r) => num(r.should),
            actual: (r) => num(r.actual),
            net: (r) => num(r.net)
        }[sp.key];
        rows.sort((x, y) => {
            if (sp.key === 'name' && (x.b.isUs || y.b.isUs)) return x.b.isUs ? -1 : 1;
            const a = val(x);
            const c = val(y);
            if (sp.key === 'name') return ND.cmpNames(x.b, y.b, sp.dir);
            if (a == null || c == null) return a == null ? (c == null ? 0 : 1) : -1;
            return sp.dir * (typeof a === 'string' ? a.localeCompare(c) : a - c);
        });
    }

    function render(view, force) {
        if (!force && focusedInput()) return;
        const list = $('tcflist');
        if (!view.snap) {
            $('tcfhead').innerHTML = '';
            list.innerHTML = '<div class="empty">Waiting for data from the plugin.</div>';
            return;
        }
        const us = view.all.find((b) => b.isUs);
        const startT = view.snap.start ? view.snap.start.t : null;
        let reason = null;
        const tcfAt = (b, s) =>
            DERIVE.tcfRow({
                s,
                u: s ? view.usAt(s.t) : null,
                frame: 'course',
                series: b.series,
                usSeries: view.usSeries,
                wp: view.course,
                startT,
                tcfUs: us.tcf,
                tcfBoat: b.tcf,
                vmgMs: view.tcfVmgMs,
                maxGapMs: view.staleMs
            });
        // Distance to finish: along the course from the Course tab to its last mark,
        // whatever Up is; none without a course.
        const dtfOf = (b) => (b.cur ? (DERIVE.dtg(b.cur, view.course) ?? null) : null);
        const rows = view.visible.map((b) => {
            if (b.isUs) return {b, net: 0, should: 0, actual: 0, dtf: dtfOf(b), series: []};
            const r = tcfAt(b, b.cur);
            if (r.reason && r.reason !== 'no data' && !reason) reason = r.reason;
            const series = ND.inWindow(b.series, view).map((s) => ({t: s.t, v: nm(tcfAt(b, s).net), src: s.src}));
            // Finished after its last report: its standing at the finish ends the chart.
            const f = b.atFinish;
            if (f && f.t >= view.now - view.periodMs) series.push({t: f.t, v: nm(tcfAt(b, f).net), src: f.src});
            return {b, ...r, dtf: dtfOf(b), series};
        });
        const sp = ND.sortSpec('sortTcf', GROUPS, 'net');
        sortRows(rows, sp);

        // One chart height for the column (largest range in any row), each chart centred on its own data.
        let span = 0;
        for (const r of rows) {
            r.ext = DRAW.extent(r.series);
            if (r.ext[1] >= r.ext[0]) span = Math.max(span, r.ext[1] - r.ext[0]);
        }
        span = Math.max(span, 0.05);
        // Rows twice as tall allow twice the range (decided 2026-12-06).
        const k = ND.prefs.tcfChart === 2 ? 2 : 1;
        if (ND.prefs.chartLimits !== false) span = Math.min(span, (k * DRAW.LEAD_NM_PER_H * view.periodMs) / 3600e3);
        const fmtNet = (v) => DRAW.signed(v, Math.abs(v) < 10 ? 1 : 0);
        const chipCls = (v) => (v > 0.05 ? 'pos' : v < -0.05 ? 'neg' : '');

        renderErr(view, reason);
        const h = (g, cls, label, sub, title) =>
            `<button class="${cls} sorth" data-sort="${g}" title="${title}"><b>${label}${ND.sortMark(sp, g)}</b>${sub}</button>`;
        const nmSub = '<span class="bh-sub">nm</span>';
        $('tcfhead').innerHTML =
            `<span class="sp" style="width:10px"></span>` +
            h('boat', 'th-name', 'Boat', '', 'sort by name') +
            h('tcf', 'th-tcf', 'TCF', '', 'sort by TCF') +
            `<button class="th-n th-sa sorth" data-sort="dtf" title="sort by distance to finish, then sailed, then each reversed">` +
            `<b>Sailed${sp.g === 'dtf' && sp.key === 'sailed' ? ND.sortMark(sp, 'dtf') : ''}</b>` +
            `<b>DTF${sp.g === 'dtf' && sp.key === 'dtf' ? ND.sortMark(sp, 'dtf') : ''}</b>` +
            `${nmSub}</button>` +
            `<button class="th-n th-sa sorth" data-sort="sa" title="sort by Expected, then Actual, then each reversed">` +
            `<b>Expected${sp.g === 'sa' && sp.key === 'should' ? ND.sortMark(sp, 'sa') : ''}</b>` +
            `<b>Actual${sp.g === 'sa' && sp.key === 'actual' ? ND.sortMark(sp, 'sa') : ''}</b>` +
            `${nmSub}</button>` +
            h(
                'net',
                'th-chart',
                'Net',
                `<span class="bh-sub">+ beats us</span><span class="bh-sub">${DRAW.fmtSpan(span, 'nm')}</span>`,
                'sort by Net'
            );
        // The mark of the Course tab's course each boat's latest report is sailing to.
        // Tap it to set the mark by hand (not on a review page, which is read only).
        const next = (b) => {
            if (!b.cur || !view.course) return '';
            const fin = view.course.finished(b.cur);
            const man = isSet(view, b.id);
            const cls = `nx${fin ? ' fin' : ''}${man ? ' man' : ''}`;
            const txt = fin
                ? 'finished'
                : `${man ? 'set ' : ''}&#8594; ${DRAW.esc(view.course.marks[view.course.mark(b.cur)].name || '?')}`;
            const title = fin ? 'finished' : man ? 'next mark, set by hand' : 'next mark';
            return ND.REVIEW
                ? `<span class="${cls}" title="${title}">${txt}</span>`
                : `<button class="${cls}" data-mark="${DRAW.esc(b.id)}" title="${title}: tap to change">${txt}</button>`;
        };
        const scroll = list.scrollTop;
        list.innerHTML = rows
            .map((r) => {
                const [lo, hi] = DRAW.windowOf(r.series, r.ext, span);
                const p = DRAW.latestPos(r.series, lo, hi, view.now, view.periodMs);
                const chart = r.b.isUs
                    ? ''
                    : DRAW.chip(p, fmtNet, p ? chipCls(p.v) : '') +
                      `<span class="spkwrap">${DRAW.spark(r.series, r.b.color, lo, hi, view.now, view.periodMs, view.staleMs, true)}</span>`;
                const dist = (m) => (m == null ? '&ndash;' : nm(m).toFixed(nm(m) < 100 ? 1 : 0));
                return `<div class="brow trow2 ${r.b.isUs ? 'us' : ''} ${r.b.isUs || r.b.cur ? '' : 'gone'}${view.sel === r.b.id ? ' hi' : ''}" data-id="${DRAW.esc(r.b.id)}">
      <span class="sw" style="background:${r.b.color}"></span>
      <span class="tid" data-sel="${DRAW.esc(r.b.id)}" data-hit="1"><span class="bn ${r.b.isUs ? 'ref' : ''}">${DRAW.esc(r.b.name)}</span>${next(r.b)}</span>
      <input class="tcfin" type="number" inputmode="decimal" step="0.001" min="0.3" max="3" value="${r.b.tcf.toFixed(3)}" data-id="${DRAW.esc(r.b.id)}" aria-label="TCF ${DRAW.esc(r.b.name)}"${ND.REVIEW ? ' disabled' : ''}>
      <span class="tn sd"><span class="sl" title="Sailed since the start">${dist(r.b.sailed)}</span><span class="dtg" title="DTF">${dist(r.dtf)}</span></span>
      <span class="tn sa"><span class="sh" title="Expected">${r.b.isUs ? '&ndash;' : fmt(r.should)}</span><span class="ac" title="Actual">${r.b.isUs ? '&ndash;' : fmt(r.actual)}</span></span>
      <div class="chart net" data-chart="net">${chart}</div>
    </div>`;
            })
            .join('');
        list.scrollTop = scroll;
    }

    /** Whether a boat's next mark is set by hand and not rounded yet. */
    const isSet = (view, id) => !!(view.snap.nextMarks && view.snap.nextMarks[id] && view.snap.nextMarks[id].on);

    /*
     * The next mark popup (decided 2026-12-28): Auto, or any mark of the course for this boat
     * from its latest report, until it rounds it. Not a select: the list is not re-rendered
     * while an input in it has the focus, and a select keeps it after a choice.
     */
    let markFor = null; // the boat id it is open for
    function closeMarks() {
        markFor = null;
        $('markpop').classList.add('hidden');
    }
    function openMarks(id, cx, cy) {
        const view = ND.view;
        const b = view && view.all.find((x) => x.id === id);
        if (!b || !b.cur || !view.course) return;
        markFor = id;
        const man = isSet(view, id);
        const now = view.course.finished(b.cur) ? null : view.course.mark(b.cur);
        const btn = (mark, label, on) =>
            `<button data-set="${mark}" aria-pressed="${on}"${on ? ' class="on"' : ''}>${label}</button>`;
        const el = $('markpop');
        el.innerHTML =
            `<div class="mphead"><b>${DRAW.esc(b.name)}</b> next mark<button class="mpx" data-close="1" aria-label="close">&times;</button></div>` +
            btn('auto', man || now == null ? 'Auto' : `Auto (${DRAW.esc(view.course.marks[now].name || '?')})`, !man) +
            view.snap.course
                .map((m, i) =>
                    m.found
                        ? btn(
                              i,
                              `${i + 1}. ${DRAW.esc(m.name || '?')}`,
                              man && DERIVE.foundIndex(view.snap.course, i) === now
                          )
                        : ''
                )
                .join('');
        el.classList.remove('hidden');
        // Inside the viewport, measured once shown.
        const m = 8;
        const at = (v, size, max) => Math.max(m, Math.min(v, max - m - size)) + 'px';
        el.style.left = at(cx, el.offsetWidth, window.innerWidth);
        el.style.top = at(cy, el.offsetHeight, window.innerHeight);
    }

    /*
     * Tapping a Net chart steps the layout: TCF, DTF and Expected/Actual hidden so the
     * charts take their room, then also every row twice as tall, then back. Kept in prefs.
     */
    function layout() {
        const st = ND.prefs.tcfChart;
        const pane = $('pane-tcf');
        pane.classList.toggle('wide', st >= 1);
        pane.classList.toggle('tall', st === 2);
    }
    function stepChart() {
        const st = ND.prefs.tcfChart;
        ND.prefs.tcfChart = st >= 2 ? 0 : st + 1;
        ND.savePrefs();
        layout();
        ND.render(true);
    }

    function init() {
        if (ND.prefs.tcfChart !== 1 && ND.prefs.tcfChart !== 2) ND.prefs.tcfChart = 0;
        layout();
        $('tcfhead').addEventListener('click', (e) => {
            const h = e.target.closest('[data-sort]');
            if (h) ND.clickSort('sortTcf', GROUPS, 'net', h.dataset.sort);
        });
        $('markpop').addEventListener('click', async (e) => {
            if (e.target.closest('[data-close]')) return closeMarks();
            const s = e.target.closest('[data-set]');
            if (!s || markFor == null) return;
            const id = markFor;
            closeMarks();
            const err = await ND.setNextMark(id, s.dataset.set === 'auto' ? null : Number(s.dataset.set));
            if (err) alert('Set next mark failed: ' + err);
        });
        document.addEventListener('pointerdown', (e) => {
            if (markFor != null && !e.target.closest('#markpop, [data-mark]')) closeMarks();
        });
        const list = $('tcflist');
        list.addEventListener('change', (e) => {
            const inp = e.target.closest('.tcfin');
            if (!inp) return;
            const v = Number(inp.value);
            if (v > 0.3 && v <= 3) ND.setTcf(inp.dataset.id, Number(v.toFixed(4)));
            else ND.render(true); // put the stored value back
        });
        list.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.target.classList.contains('tcfin')) e.target.blur();
        });
        let downY = null;
        list.addEventListener('pointerdown', (e) => (downY = e.clientY));
        list.addEventListener('click', (e) => {
            const n = e.target.closest('[data-mark]');
            // Chrome snaps a touch on the name to the next mark button under it, moving the click's
            // point too; pointerdown has the point touched: above the button it is the name
            // (Greg, 2026-12-28). detail 0: a key, not a touch.
            const onName = n && e.detail > 0 && downY != null && downY < n.getBoundingClientRect().top;
            if (n && !onName) return openMarks(n.dataset.mark, e.clientX, e.clientY);
            if (onName) closeMarks();
            const s = e.target.closest('[data-sel]');
            if (s) return ND.select(s.dataset.sel, e.clientX, e.clientY);
            if (e.target.closest('.chart.net')) stepChart();
        });
    }

    ND.tabs.tcf = {init, render};
})();
