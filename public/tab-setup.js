'use strict';
/* global ND, DRAW */
/*
 * Setup (the gear tab): the Course, CYCA and Data sub-tabs, kept apart from the tabs used
 * while racing. Here: the race start (on Course, with the course: signalk-racer or a manual
 * override, PUT setStartTime) and the Data sub-tab (Clear all TCFs; Stale after and Clear
 * history are bound in app.js). Inputs are never re-rendered while focused.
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
        const any = !!view.snap && (view.snap.tcfUs !== 1 || view.snap.boats.some((b) => b.tcf !== 1));
        $('tcfClearAll').disabled = !any;
    }

    function initData() {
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

    ND.tabs.data = {init: initData, render: renderData};
})();
