'use strict';
/* global ND, UNITS, DERIVE, DRAW */
/*
 * TCF tab (wiki section 3.6): time-on-time handicap against us. A TCF box per boat
 * (saved on the server, PUT setTcf), then Should and Actual in nm at the boat's latest
 * report, and Net (the TCF corrected lead) as a strip chart over the period like the
 * Boats tab, so a boat whose latest report is a little old still shows its trend.
 * Sorted by tapping a heading, by default the latest Net.
 * Also the race start time (signalk-racer or a manual override, PUT setStartTime) and
 * how Should is worked out (time owed, at a smoothed VMG to the waypoint).
 * Inputs are never re-rendered while focused (prototype lesson).
 */
(() => {
    const $ = (id) => document.getElementById(id);
    let startMsg = null; // last start-time error, shown until the next change

    const nm = (m) => UNITS.nm(m);
    const fmt = (m) => DRAW.signed(nm(m), 1);

    function focusedInput() {
        const a = document.activeElement;
        return a && (a.classList.contains('tcfin') || a.id === 'startIn');
    }

    function toLocalInput(t) {
        const d = new Date(t);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function renderStart(view) {
        const st = view.snap && view.snap.start;
        const el = $('startVal');
        if (startMsg) {
            el.innerHTML = `<span class="err">${DRAW.esc(startMsg)}</span>`;
        } else if (st) {
            el.textContent =
                new Date(st.t).toLocaleString([], {
                    weekday: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit'
                }) + (st.src === 'override' ? ' (set here)' : ' (signalk-racer)');
        } else el.textContent = 'not known';
        $('startClear').disabled = !(st && st.src === 'override');
        if (document.activeElement !== $('startIn') && st) $('startIn').value = toLocalInput(st.t);

        const min = Math.round(view.tcfVmgMs / 60e3);
        const em = st ? Math.floor((view.now - st.t) / 60e3) : -1;
        const elapsed = em >= 0 ? ` &middot; elapsed ${Math.floor(em / 60)}h${String(em % 60).padStart(2, '0')}` : '';
        $('tcfMethod').innerHTML =
            `Should: time owed at the trailing boat's VMG to the waypoint over ${min} min${elapsed}`;
    }

    // Sort by heading (ND.sortSpec): A-Z, highest TCF, nearest the finish, most Should then
    // most Actual (one heading), most Net (the handicap standing). Our row takes its place
    // (at 0) except by name.
    const GROUPS = {
        boat: [{key: 'name', dir: 1}],
        tcf: [{key: 'tcf', dir: -1}],
        dtf: [{key: 'dtf', dir: 1}],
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
            should: (r) => num(r.should),
            actual: (r) => num(r.actual),
            net: (r) => num(r.net)
        }[sp.key];
        rows.sort((x, y) => {
            if (sp.key === 'name' && (x.b.isUs || y.b.isUs)) return x.b.isUs ? -1 : 1;
            const a = val(x);
            const c = val(y);
            if (a == null || c == null) return a == null ? (c == null ? 0 : 1) : -1;
            return sp.dir * (typeof a === 'string' ? a.localeCompare(c) : a - c);
        });
    }

    function render(view, force) {
        if (!force && focusedInput()) return;
        renderStart(view);
        // Clear all, shown while any TCF (ours included) is not 1.
        const anyTcf = !!view.snap && (view.snap.tcfUs !== 1 || view.snap.boats.some((b) => b.tcf !== 1));
        $('tcfClearAll').classList.toggle('hidden', !anyTcf);
        // IRC TCFs from CYCA, offered while a CYCA race (or a recording of one) is selected.
        const cyca = view.snap && view.snap.cyca;
        $('tcfCyca').classList.toggle('hidden', !(cyca && cyca.raceId != null));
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
                frame: view.frame,
                series: b.series,
                usSeries: view.usSeries,
                wp: view.wp,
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
        const fmtNet = (v) => DRAW.signed(v, Math.abs(v) < 10 ? 1 : 0);
        const chipCls = (v) => (v > 0.05 ? 'pos' : v < -0.05 ? 'neg' : '');

        const caveat =
            view.frame === 'waypoint' || view.frame === 'course'
                ? ''
                : ' (Should is toward the waypoint: compare with Up = Waypoint or Course)';
        $('tcfNote').innerHTML =
            ` &middot; vs us, toward ${DRAW.esc(view.upName)}${caveat}${reason ? ` &middot; <span class="err">Should: ${reason}</span>` : ''}`;
        const h = (g, cls, label, sub, title) =>
            `<button class="${cls} sorth" data-sort="${g}" title="${title}"><b>${label}${ND.sortMark(sp, g)}</b>${sub}</button>`;
        const nmSub = '<span class="bh-sub">nm</span>';
        $('tcfhead').innerHTML =
            `<span class="sp" style="width:10px"></span>` +
            h('boat', 'th-name', 'Boat', '', 'sort by name') +
            h('tcf', 'th-tcf', 'TCF', '', 'sort by TCF') +
            h('dtf', 'th-n', 'DTF', nmSub, 'sort by distance to finish') +
            `<button class="th-n th-sa sorth" data-sort="sa" title="sort by Should, then Actual, then each reversed">` +
            `<b>Should${sp.g === 'sa' && sp.key === 'should' ? ND.sortMark(sp, 'sa') : ''}</b>` +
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
        const next = (b) =>
            b.cur && view.course
                ? `<span class="nx" title="next mark">&#8594; ${DRAW.esc(view.course.marks[view.course.mark(b.cur)].name || '?')}</span>`
                : '';
        const scroll = list.scrollTop;
        list.innerHTML = rows
            .map((r) => {
                const [lo, hi] = DRAW.centred(r.ext, span);
                const p = DRAW.latestPos(r.series, lo, hi, view.now, view.periodMs);
                const chart = r.b.isUs
                    ? ''
                    : DRAW.chip(p, fmtNet, p ? chipCls(p.v) : '') +
                      `<span class="spkwrap">${DRAW.spark(r.series, r.b.color, lo, hi, view.now, view.periodMs, view.staleMs, true)}</span>`;
                const d = r.dtf;
                const dtg = d == null ? '&ndash;' : nm(d).toFixed(nm(d) < 100 ? 1 : 0);
                return `<div class="brow trow2 ${r.b.isUs ? 'us' : ''} ${r.b.isUs || r.b.cur ? '' : 'gone'}${view.sel === r.b.id ? ' hi' : ''}" data-id="${DRAW.esc(r.b.id)}">
      <span class="sw" style="background:${r.b.color}"></span>
      <span class="tid" data-sel="${DRAW.esc(r.b.id)}" data-hit="1"><span class="bn ${r.b.isUs ? 'ref' : ''}">${DRAW.esc(r.b.name)}</span>${next(r.b)}</span>
      <input class="tcfin" type="number" inputmode="decimal" step="0.001" min="0.3" max="3" value="${r.b.tcf.toFixed(3)}" data-id="${DRAW.esc(r.b.id)}" aria-label="TCF ${DRAW.esc(r.b.name)}">
      <span class="tn dtg">${dtg}</span>
      <span class="tn sa"><span class="sh" title="Should">${r.b.isUs ? '&ndash;' : fmt(r.should)}</span><span class="ac" title="Actual">${r.b.isUs ? '&ndash;' : fmt(r.actual)}</span></span>
      <div class="chart net">${chart}</div>
    </div>`;
            })
            .join('');
        list.scrollTop = scroll;
    }

    async function setStart(iso) {
        startMsg = await ND.setStart(iso);
        ND.render(true);
    }

    /** The confirm text for TCFs from CYCA: how many, how many change, ours, and the unlinked. */
    function cycaPrompt(r) {
        const f = (v) => v.toFixed(3);
        const changes = r.rows.filter((x) => x.tcf !== x.current);
        const us = r.rows.find((x) => x.ids[0] === ND.OWN_ID);
        const unlinked = r.rows.filter((x) => x.ids.length === 1 && x.ids[0].startsWith('cyca:')).length;
        return (
            `Set ${r.rows.length} ${r.category.name} TCFs from the CYCA results? ${changes.length} change.` +
            (us ? `\nOurs (${us.name}): ${f(us.current)} \u2192 ${f(us.tcf)}.` : '\nOurs is not in it.') +
            (unlinked
                ? `\n${unlinked} with no AIS boat linked or of the same name get it on their CYCA boat only (link them on the CYCA tab to have it on the AIS boat).`
                : '')
        );
    }

    async function loadCyca() {
        const btn = $('tcfCyca');
        btn.disabled = true;
        try {
            let r;
            try {
                r = await ND.api.get('/cyca/tcfs');
            } catch (e) {
                return alert('IRC TCFs from CYCA: ' + (e.status === 502 ? 'the CYCA feed did not answer' : e.message));
            }
            if (!r.rows.length) return alert(`No ${r.category.name} TCFs in the CYCA results yet.`);
            if (!confirm(cycaPrompt(r))) return;
            const res = await ND.api.put('setTcfs', {
                tcfs: Object.fromEntries(r.rows.flatMap((x) => x.ids.map((id) => [id, x.tcf])))
            });
            if (res && res.statusCode && res.statusCode !== 200) throw new Error(res.message || 'refused');
        } catch (e) {
            alert('Set TCFs failed: ' + (e.status === 401 || e.status === 403 ? 'login needed' : e.message));
        } finally {
            btn.disabled = false;
            ND.refresh();
        }
    }

    function init() {
        $('tcfhead').addEventListener('click', (e) => {
            const h = e.target.closest('[data-sort]');
            if (h) ND.clickSort('sortTcf', GROUPS, 'net', h.dataset.sort);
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
        list.addEventListener('click', (e) => {
            const s = e.target.closest('[data-sel]');
            if (s) ND.select(s.dataset.sel, e.clientX, e.clientY);
        });
        $('startSet').addEventListener('click', () => {
            const v = $('startIn').value;
            const t = v ? new Date(v).getTime() : NaN;
            if (!Number.isFinite(t)) {
                startMsg = 'enter a date and time';
                return ND.render(true);
            }
            setStart(new Date(t).toISOString());
        });
        $('tcfClearAll').addEventListener('click', async () => {
            if (!confirm('Set every TCF back to 1.000, ours too?')) return;
            try {
                const r = await ND.api.put('clearTcfs', true);
                if (r && r.statusCode && r.statusCode !== 200) throw new Error(r.message || 'refused');
            } catch (e) {
                alert('Clear TCFs failed: ' + (e.status === 401 || e.status === 403 ? 'login needed' : e.message));
            }
            ND.refresh();
        });
        $('tcfCyca').addEventListener('click', loadCyca);
        $('startNow').addEventListener('click', () => setStart(new Date().toISOString()));
        $('startClear').addEventListener('click', () => setStart(null));
        $('startIn').addEventListener('input', () => {
            startMsg = null;
        });
    }

    ND.tabs.tcf = {init, render};
})();
