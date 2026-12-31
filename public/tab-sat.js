'use strict';
/* global ND, SAT */
/*
 * Satellite for the Chart (View, Satellite; lib/satellite.js fetches, public/satellite.js
 * places): each held tile read once, resampled onto Mercator rows in a canvas, cloud
 * products given their brightness as opacity, kept as a blob URL. And the fetching state
 * on Setup, Weather (in the radar pane); the product is picked on the Chart (tab-geo.js).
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

    /** Whether tile id of frame f is being read from the server. */
    const reading = (f, id) => tiles.get(`${f.product}.${f.stamp}.${id}.jpg`)?.state === 'loading';

    ND.sat = {tile, reading, want: null};

    function hhmm(t) {
        return new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
    }

    /** Setup, Weather: the satellite part: the newest image of each product held, and the fetching. */
    function render(view) {
        const s = view && view.snap && view.snap.satellite;
        if (!data || (s && s.v !== data.v)) load();
        let st;
        if (failed) st = 'Not read: ' + failed;
        else if (!data) st = 'Reading...';
        else {
            const x = data.status || {};
            const held = data.products
                .filter((p) => data.newest[p.id])
                .map((p) => `${p.name} ${hhmm(data.newest[p.id].t)}`);
            const shown = data.products.filter((p) => data.wanted.includes(p.id)).map((p) => p.name);
            st =
                (held.length ? `Latest held: ${held.join(', ')}. ` : 'No image held. ') +
                (x.state === 'error'
                    ? 'Last try failed: ' + x.error
                    : shown.length
                      ? `Fetching ${shown.join(', ')} for the Charts showing it.`
                      : 'Fetched only while a Chart shows satellite.');
        }
        $('satStatus').textContent = st;
        // The ocean current maps, from the snapshot.
        const c = view && view.snap && view.snap.current;
        const last = c && c.maps[c.maps.length - 1];
        $('curStatus').textContent = !c
            ? ''
            : (last
                  ? `Latest held: ${ND.day(last.t)}. ` +
                    (c.maps.length > 1 ? `${c.maps.length} held, from ${ND.day(c.maps[0].t)}. ` : '')
                  : 'No map held. ') +
              (c.state === 'error'
                  ? 'Last try failed: ' + c.error
                  : c.state === 'fetching'
                    ? 'Fetching.'
                    : 'Looked for only while a Chart shows it.');
    }

    // The radar pane is Setup, Weather: radar, then satellite.
    const radar = ND.tabs.radar;
    ND.tabs.radar = {
        init() {
            radar.init();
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
