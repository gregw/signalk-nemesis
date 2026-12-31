'use strict';
/* global ND, DRAW */
/*
 * Setup (the gear tab): the Course, CYCA and Data sub-tabs, kept apart from the tabs used
 * while racing. Here: the race start (on Course, with the course: a manual override, PUT
 * setStartTime, else signalk-racer's, else the CYCA race's), the IRC TCFs on CYCA (set
 * automatically by the plugin; Reset sets them all, after a confirm), and the Data sub-tab
 * (Clear all TCFs; Stale after and Clear history are bound in app.js). Inputs are never re-rendered while focused.
 */
(() => {
    const $ = (id) => document.getElementById(id);
    let startMsg = null; // last start-time error, shown until the next change

    function toLocalInput(t) {
        const d = new Date(t);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    const SRC = {override: 'set here', racer: 'signalk-racer', cyca: 'CYCA'};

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
                }) + ` (${SRC[st.src] || st.src})`;
        } else el.textContent = 'not known';
        $('startClear').disabled = !(st && st.src === 'override');
        if (document.activeElement !== $('startIn') && st) $('startIn').value = toLocalInput(st.t);
    }

    async function setStart(iso) {
        startMsg = await ND.setStart(iso);
        ND.render(true);
    }

    function initStart() {
        $('startSet').addEventListener('click', () => {
            const v = $('startIn').value;
            const t = v ? new Date(v).getTime() : NaN;
            if (!Number.isFinite(t)) {
                startMsg = 'enter a date and time';
                return ND.render(true);
            }
            setStart(new Date(t).toISOString());
        });
        $('startNow').addEventListener('click', () => setStart(new Date().toISOString()));
        $('startClear').addEventListener('click', () => setStart(null));
        $('startIn').addEventListener('input', () => {
            startMsg = null;
        });
    }

    // The start shows with the course: the Course tab renders it too.
    const course = ND.tabs.course;
    ND.tabs.course = {
        ...course,
        init() {
            course.init();
            initStart();
        },
        render(view, force) {
            if (view) renderStart(view);
            return course.render(view, force);
        }
    };

    function renderData(view) {
        if (!exporting) $('exportBtn').textContent = exportLabel();
        const any = !!view.snap && (view.snap.tcfUs !== 1 || view.snap.boats.some((b) => b.tcf !== 1));
        $('tcfClearAll').disabled = !any;
    }

    // The settings a review page opens with (not the Setup tab's place, not the selection).
    const EXPORT_PREFS = [
        'tab',
        'boatsDelta',
        'up',
        'upV', // the version of up's meanings: without it 'course' reads as an old COG
        'upBy', // each tab's own Up
        'periodMin',
        'staleMin',
        'chartLimits',
        'show',
        'sortBoats',
        'sortTcf',
        'boatsChart',
        'boatsWide',
        'tcfChart',
        'base',
        'ladder',
        'courseLine',
        'rangeRings',
        'edges',
        'vecTcf',
        'cogLines',
        'names',
        'initials',
        'relPerf',
        'relPerfAvg'
    ];
    let exporting = false;

    function exportLabel() {
        return `Export review page to ${ND.model.viewT == null ? 'now' : ND.fmtDayClock(ND.model.viewT)}`;
    }

    /*
     * The export dialog (decided 2026-12-14): permission to distribute the data is in doubt,
     * so the export first warns, and lists the sources of tracked boats (GET /export/sources)
     * to tick; an unticked one is left out of the file. Every source starts ticked.
     */
    let dialogSeq = 0;
    function openExportDialog() {
        if (exporting) return;
        const pop = $('exportPop');
        const list = $('exportSrcs');
        const go = $('exportGo');
        const seq = ++dialogSeq;
        list.innerHTML = '<span class="note">reading the sources</span>';
        go.disabled = true;
        $('exportCur').checked = !!ND.prefs.current; // at first as View, Current
        pop.classList.remove('hidden');
        go.focus();
        fetch(ND.API + '/export/sources', {cache: 'no-store'})
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
            .then((d) => {
                if (seq !== dialogSeq) return;
                const srcs = Array.isArray(d.sources) ? d.sources : [];
                list.innerHTML = srcs.length
                    ? '<span class="note">Include boats from:</span>' +
                      srcs
                          .map(
                              (x) =>
                                  `<label><input type="checkbox" data-src="${DRAW.esc(x.id)}" checked />` +
                                  `${DRAW.esc(x.label)} <span class="note">(${x.boats} boat${x.boats === 1 ? '' : 's'})</span></label>`
                          )
                          .join('')
                    : '<span class="note">No other boats: only our own track.</span>';
                go.disabled = false;
            })
            .catch((e) => {
                if (seq !== dialogSeq) return;
                list.innerHTML = `<span class="err">Could not read the sources: ${DRAW.esc(e.message)}</span>`;
            });
    }

    function closeExportDialog() {
        dialogSeq++;
        $('exportPop').classList.add('hidden');
    }

    function exportFromDialog() {
        const exclude = [...$('exportSrcs').querySelectorAll('input[data-src]')]
            .filter((c) => !c.checked)
            .map((c) => c.dataset.src);
        closeExportDialog();
        exportPage(exclude, $('exportCur').checked);
    }

    /*
     * GET /export as a file download. Fetched (not followed as a link) so the button can say
     * it is working (reading the whole race from CYCA takes a while) and show refusals.
     * exclude: source ids to leave out. current: with the ocean current maps, shown at first.
     */
    async function exportPage(exclude = [], current = false) {
        if (exporting) return;
        exporting = true;
        const btn = $('exportBtn');
        const msg = $('exportMsg');
        btn.disabled = true;
        msg.textContent = 'reading the race, this can take a minute';
        try {
            const prefs = Object.fromEntries(EXPORT_PREFS.map((k) => [k, ND.prefs[k]]));
            prefs.tab = 'geo'; // a review page opens on the Chart: the whole course and our track
            prefs.current = current;
            const q = new URLSearchParams({prefs: JSON.stringify(prefs)});
            if (current) q.set('current', '1');
            if (ND.model.viewT != null) q.set('toT', String(Math.round(ND.model.viewT)));
            if (exclude.length) q.set('exclude', exclude.join(','));
            const r = await fetch(ND.API + '/export?' + q, {cache: 'no-store'});
            if (!r.ok) {
                let why = 'HTTP ' + r.status;
                try {
                    why = (await r.json()).error || why;
                } catch (e) {
                    /* not JSON */
                }
                throw new Error(r.status === 401 || r.status === 403 ? 'login needed' : why);
            }
            const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '');
            const blob = await r.blob();
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = name ? name[1] : 'nemesis-review.html';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
            msg.textContent =
                `saved ${a.download} (${(blob.size / 1e6).toFixed(1)} MB)` +
                (current && r.headers.get('X-Current-Maps') === '0' ? ', without ocean current: no map to be had' : '');
        } catch (e) {
            msg.innerHTML = `<span class="err">Export failed: ${DRAW.esc(e.message)}</span>`;
        } finally {
            exporting = false;
            btn.disabled = false;
        }
    }

    function initData() {
        $('exportBtn').addEventListener('click', openExportDialog);
        $('exportGo').addEventListener('click', exportFromDialog);
        $('exportCancel').addEventListener('click', closeExportDialog);
        $('exportClose').addEventListener('click', closeExportDialog);
        // A tap on the shade outside the box cancels; Escape too.
        $('exportPop').addEventListener('click', (e) => {
            if (e.target === $('exportPop')) closeExportDialog();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !$('exportPop').classList.contains('hidden')) closeExportDialog();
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
    }

    /** The confirm text for TCFs from CYCA: how many, how many change, ours, and the unlinked. */
    function cycaPrompt(r) {
        const f = (v) => v.toFixed(3);
        const changes = r.rows.filter((x) => x.tcf !== x.current);
        const us = r.rows.find((x) => x.ids[0] === ND.OWN_ID);
        const unlinked = r.rows.filter((x) => x.ids.length === 1 && x.ids[0].startsWith('cyca:')).length;
        return (
            `Reset all ${r.rows.length} ${r.category.name} TCFs from the CYCA results, those set by hand too? ${changes.length} change.` +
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
                return alert(
                    'Reset TCFs from CYCA: ' + (e.status === 502 ? 'the CYCA feed did not answer' : e.message)
                );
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

    /** The automatic IRC TCFs' state (lib/cyca-auto-tcf.js), for the CYCA sub-tab. */
    function tcfsLine(cyca) {
        const st = cyca.tcfs;
        const hm = (t) => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
        if (!st) return 'IRC TCFs: reading the results';
        if (st.state === 'done')
            return st.set != null
                ? `IRC TCFs set from the results on ${st.set} boats at 1.000`
                : 'IRC TCFs set from the results';
        return `IRC TCFs: ${DRAW.esc(st.error || 'none yet')}, trying again at ${hm(st.nextT)}`;
    }

    const cycaTab = ND.tabs.cyca;
    ND.tabs.cyca = {
        ...cycaTab,
        init() {
            cycaTab.init();
            $('tcfCyca').addEventListener('click', loadCyca);
        },
        render(view, force) {
            const cyca = view && view.snap && view.snap.cyca;
            const on = !!(cyca && cyca.raceId != null);
            $('cycaTcfBar').classList.toggle('hidden', !on);
            if (on) $('cycaTcfs').innerHTML = tcfsLine(cyca);
            return cycaTab.render(view, force);
        }
    };

    ND.tabs.data = {init: initData, render: renderData};
    // About: the links are static; the plugin's version from the snapshot.
    ND.tabs.about = {
        init() {},
        render(view) {
            const v = view.snap && view.snap.version;
            $('aboutVer').textContent = v ? `signalk-nemesis ${v}` : '';
        }
    };
})();
