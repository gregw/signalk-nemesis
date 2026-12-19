'use strict';
/* global ND, DRAW, GEO, RADAR, UNITS */
/*
 * Setup, Weather: the Bureau of Meteorology's radars, to tick those whose images the server
 * fetches (lib/radar.js), and the range. Also the radar data the Chart draws (ND.radar):
 * the site list and the picks' coverage from GET /radar, read again whenever the
 * snapshot's radar.v changes, and each frame resampled once onto the Chart's Mercator grid
 * (public/radar.js), kept as an object URL.
 *
 * A review page has no radar: nothing here fetches there.
 */
(() => {
    const $ = (id) => document.getElementById(id);
    let data = null; // the last GET /radar answer
    let loading = null;
    let failed = null; // the last read's error
    let pending = null; // picks sent and not yet confirmed: {sites, rangeKm}

    function load(query = '') {
        if (ND.REVIEW) return Promise.resolve();
        if (loading && !query) return loading;
        const p = ND.api
            .get('/radar' + query)
            .then((r) => {
                data = r;
                failed = null;
            })
            .catch((e) => {
                failed = e.status === 401 || e.status === 403 ? 'login needed' : e.message;
            })
            .finally(() => {
                if (loading === p) loading = null;
                ND.render();
            });
        loading = p;
        return p;
    }

    /** Read /radar again when the snapshot says the picks or the list changed. */
    function sync(view) {
        const r = view && view.snap && view.snap.radar;
        if (!r || ND.REVIEW) return;
        if ((!data || data.v !== r.v) && !loading) load();
        // While the list is being read from the Bureau, look again shortly.
        else if (data && data.sitesBusy && !loading) setTimeout(() => !loading && load(), 2000);
    }

    /* ---------- frames, resampled for the Chart ---------- */
    const MAX_IMAGES = 24;
    const images = new Map(); // file -> {state: 'loading'|'ready'|'failed', url, b}

    function dropOld() {
        while (images.size > MAX_IMAGES) {
            const [k, e] = images.entries().next().value;
            if (e.url) URL.revokeObjectURL(e.url);
            images.delete(k);
        }
    }

    /**
     * The frame as {url, b: bounds} ready to place, or null while it is being read and
     * resampled (ND.render() is called when it is ready).
     */
    function image(file, site, rangeKm) {
        const have = images.get(file);
        if (have) return have.state === 'ready' ? have : null;
        const e = {state: 'loading', url: null, b: null};
        images.set(file, e);
        dropOld();
        const im = new Image();
        im.onload = () => {
            try {
                const c = document.createElement('canvas');
                c.width = RADAR.SIZE;
                c.height = RADAR.SIZE;
                const g = c.getContext('2d');
                g.drawImage(im, 0, 0, RADAR.SIZE, RADAR.SIZE);
                const src = g.getImageData(0, 0, RADAR.SIZE, RADAR.SIZE).data;
                const b = RADAR.bounds(site, rangeKm);
                // About as many pixels as the frame: as wide, as tall as Mercator makes it.
                const w = RADAR.SIZE;
                const mY = (lat) => {
                    const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
                    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
                };
                const h = Math.max(1, Math.round((w * (mY(b.south) - mY(b.north))) / ((b.east - b.west) / 360)));
                const out = RADAR.reproject(src, site, rangeKm, b, w, h);
                const oc = document.createElement('canvas');
                oc.width = w;
                oc.height = h;
                oc.getContext('2d').putImageData(new ImageData(out, w, h), 0, 0);
                oc.toBlob((blob) => {
                    if (!blob || images.get(file) !== e) return;
                    e.url = URL.createObjectURL(blob);
                    e.b = b;
                    e.state = 'ready';
                    ND.render();
                }, 'image/png');
            } catch (err) {
                e.state = 'failed';
            }
        };
        im.onerror = () => {
            e.state = 'failed';
            // Try again a minute later (the server may have been restarting).
            setTimeout(() => images.get(file) === e && images.delete(file), 60e3);
        };
        im.src = ND.API + '/radar/img?f=' + encodeURIComponent(file);
        return null;
    }

    ND.radar = {
        get data() {
            return data;
        },
        sync,
        image,
        site: (id) => (data ? data.list.find((s) => s.id === id) || null : null)
    };

    /* ---------- Setup, Weather ---------- */
    async function send(sites, rangeKm) {
        pending = {sites, rangeKm};
        render(ND.view, true);
        try {
            const r = await ND.api.put('setRadar', {sites, rangeKm});
            if (r && r.statusCode && r.statusCode !== 200) throw new Error(r.message || 'refused');
        } catch (e) {
            alert('Radar: ' + (e.status === 401 || e.status === 403 ? 'login needed' : e.message));
        }
        await load();
        pending = null;
        ND.refresh();
    }

    function picks() {
        if (pending) return pending;
        return data ? {sites: data.sites, rangeKm: data.rangeKm} : {sites: [], rangeKm: 128};
    }

    const hm = (t) => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});

    function statusLine(view) {
        if (failed) return `<span class="err">Could not read the radar state: ${DRAW.esc(failed)}</span>`;
        if (!data) return 'reading';
        const parts = [];
        if (data.sitesBusy) parts.push('reading the list of radars from the Bureau');
        else if (data.sitesError)
            parts.push(`<span class="err">The list of radars could not be read: ${DRAW.esc(data.sitesError)}</span>`);
        if (!data.sites.length) {
            if (data.list.length) parts.push('No radar ticked: nothing is fetched.');
            return parts.join(' &middot; ');
        }
        const st = data.status || {};
        // Fetched only while a Chart shows the images (lib/radar.js).
        if (st.state === 'idle' && !data.wanted) parts.push('fetched only while a Chart shows radar');
        const frames = (view && view.snap && view.snap.radar && view.snap.radar.frames) || data.frames || {};
        const newest = Math.max(-Infinity, ...Object.values(frames).map((l) => l[l.length - 1].t));
        if (Number.isFinite(newest)) parts.push(`latest image ${hm(newest)}`);
        if (st.state === 'error')
            parts.push(`<span class="err">the Bureau did not answer: ${DRAW.esc(st.error || '')}</span>`);
        else if (st.state === 'fetching') parts.push('fetching');
        if (st.nextT && st.state !== 'fetching') parts.push(`next check ${hm(st.nextT)}`);
        return parts.join(' &middot; ');
    }

    let listKey = '';
    function render(view, force) {
        if (!data && !loading && !failed) load();
        else sync(view); // the list or the picks changed on the server
        const p = picks();
        const sel = $('radarRange');
        const ranges = (data && data.ranges) || [64, 128, 256, 512];
        const opts = ranges.map((km) => `<option value="${km}">${km} km</option>`).join('');
        if (sel.dataset.k !== opts) {
            sel.innerHTML = opts;
            sel.dataset.k = opts;
        }
        if (document.activeElement !== sel) sel.value = String(p.rangeKm);
        $('radarRefresh').disabled = !!(data && data.sitesBusy);
        $('radarStatus').innerHTML = statusLine(view);
        // The list, nearest first when our position is known.
        const us = view && view.usNow;
        const list = data ? data.list.slice() : [];
        const dist = new Map(list.map((s) => [s.id, us ? GEO.distance(us, s) : null]));
        list.sort((a, b) => (us ? dist.get(a.id) - dist.get(b.id) : a.name.localeCompare(b.name)));
        const picked = new Set(p.sites);
        const max = (data && data.maxSites) || 8;
        const missing = new Set((data && data.missing) || []);
        const rows = list.map((s) => {
            const d = dist.get(s.id);
            const on = picked.has(s.id);
            const off = !on && picked.size >= max;
            return (
                `<label class="rrow${on ? ' on' : ''}${off ? ' off' : ''}" title="radar ${s.id}${off ? `: at most ${max} radars` : ''}">` +
                `<input type="checkbox" data-id="${s.id}"${on ? ' checked' : ''}${off ? ' disabled' : ''}/>` +
                `<b>${DRAW.esc(s.name)}</b> <span class="note">${DRAW.esc(s.state)}</span>` +
                (d != null ? ` <span class="note">${UNITS.fmt(UNITS.nm(d), 0)} nm</span>` : '') +
                (on && missing.has(s.id) ? ' <span class="err">no images at this range</span>' : '') +
                `</label>`
            );
        });
        const html = rows.length
            ? rows.join('')
            : data && !data.sitesBusy
              ? '<p class="about-note">No list of radars yet: Refresh list needs internet.</p>'
              : '';
        const key = html;
        if (force || key !== listKey) {
            const box = $('radarList');
            const top = box.scrollTop;
            box.innerHTML = html;
            box.scrollTop = top;
            listKey = key;
        }
    }

    function init() {
        $('radarList').addEventListener('change', (e) => {
            const c = e.target.closest('input[data-id]');
            if (!c) return;
            const id = Number(c.dataset.id);
            const p = picks();
            const sites = c.checked ? [...p.sites.filter((x) => x !== id), id] : p.sites.filter((x) => x !== id);
            send(sites, p.rangeKm);
        });
        $('radarRange').addEventListener('change', (e) => send(picks().sites, Number(e.target.value)));
        $('radarRefresh').addEventListener('click', () => load('?refresh=1&wait=1'));
    }

    ND.tabs.radar = {
        init,
        render,
        shown() {
            load();
        }
    };
})();
