'use strict';
/* global ND, SAT, DRAW */
/*
 * Satellite for the Chart (View, Satellite; lib/satellite.js fetches, public/satellite.js
 * places): each held tile read once, resampled onto Mercator rows in a canvas, cloud
 * products given their brightness as opacity, kept as a blob URL. And the product picker
 * on Setup, Weather (in the radar pane).
 */
(() => {
    const $ = (id) => document.getElementById(id);
    let data = null; // the last GET /satellite answer
    let loading = null;
    let failed = null;

    function load() {
        if (ND.REVIEW) return Promise.resolve();
        if (loading) return loading;
        const p = ND.api
            .get('/satellite')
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

    const MAX_TILES = 64;
    const tiles = new Map(); // file -> {state, url, b}

    function dropOld() {
        while (tiles.size > MAX_TILES) {
            const [k, e] = tiles.entries().next().value;
            if (e.url) URL.revokeObjectURL(e.url);
            tiles.delete(k);
        }
    }

    /**
     * Tile id of frame f (in snapshot.satellite) as {url, b: bounds} ready to place, or null
     * while it is read (ND.render() is called when it is ready).
     */
    function tile(f, id, style) {
        const file = `${f.product}.${f.stamp}.${id}.jpg`;
        const have = tiles.get(file);
        if (have) return have.state === 'ready' ? have : null;
        const b = SAT.tileBounds(f, id);
        if (!b) return null;
        const e = {state: 'loading', url: null, b};
        tiles.set(file, e);
        dropOld();
        const im = new Image();
        im.onload = () => {
            try {
                const c = document.createElement('canvas');
                c.width = b.sw;
                c.height = b.sh;
                const g = c.getContext('2d');
                g.drawImage(im, 0, 0, b.sw, b.sh, 0, 0, b.sw, b.sh);
                const src = g.getImageData(0, 0, b.sw, b.sh).data;
                const h = SAT.heightFor(b);
                const rows = SAT.rowsFor(b, h);
                const out = new Uint8ClampedArray(b.sw * h * 4);
                const line = b.sw * 4;
                for (let j = 0; j < h; j++) out.set(src.subarray(rows[j] * line, (rows[j] + 1) * line), j * line);
                if (style === 'cloud') SAT.cloudAlpha(out);
                const oc = document.createElement('canvas');
                oc.width = b.sw;
                oc.height = h;
                oc.getContext('2d').putImageData(new ImageData(out, b.sw, h), 0, 0);
                oc.toBlob(
                    (blob) => {
                        if (!blob || tiles.get(file) !== e) return;
                        e.url = URL.createObjectURL(blob);
                        e.state = 'ready';
                        ND.render();
                    },
                    style === 'cloud' ? 'image/png' : 'image/jpeg',
                    0.9
                );
            } catch (err) {
                e.state = 'failed';
            }
        };
        im.onerror = () => {
            e.state = 'failed';
            setTimeout(() => tiles.get(file) === e && tiles.delete(file), 60e3);
        };
        im.src = ND.API + '/satellite/img?f=' + encodeURIComponent(file);
        return null;
    }

    ND.sat = {tile, want: null};

    async function send(product) {
        try {
            const r = await ND.api.put('setSatellite', {product});
            if (r && r.statusCode && r.statusCode !== 200) throw new Error(r.message || 'refused');
        } catch (e) {
            alert('Satellite: ' + (e.status === 401 || e.status === 403 ? 'login needed' : e.message));
        }
        await load();
        ND.refresh();
    }

    function hhmm(t) {
        return new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    }

    /** Setup, Weather: the satellite part. */
    function render(view) {
        const s = view && view.snap && view.snap.satellite;
        if (!data || (s && s.v !== data.v)) load();
        const sel = $('satProduct');
        if (data && sel.options.length !== data.products.length)
            sel.innerHTML = data.products
                .map((p) => `<option value="${p.id}">${DRAW.esc(p.name)} (${p.id})</option>`)
                .join('');
        if (data && document.activeElement !== sel) sel.value = data.product;
        let st;
        if (failed) st = 'Not read: ' + failed;
        else if (!data) st = 'Reading...';
        else {
            const x = data.status || {};
            const f = data.frame;
            st =
                (f ? `Latest image ${hhmm(f.t)}, ${f.tiles.length} tiles held. ` : 'No image held. ') +
                (x.state === 'error'
                    ? 'Last try failed: ' + x.error
                    : data.wanted
                      ? 'Fetching for the Charts showing it.'
                      : 'Fetched only while a Chart shows satellite.');
        }
        $('satStatus').textContent = st;
    }

    // The radar pane is Setup, Weather: radar, then satellite.
    const radar = ND.tabs.radar;
    ND.tabs.radar = {
        init() {
            radar.init();
            $('satProduct').addEventListener('change', (e) => send(e.target.value));
        },
        render(view, force) {
            radar.render(view, force);
            render(view);
        },
        shown() {
            radar.shown();
            load();
        }
    };
})();
