'use strict';
/*
 * The review page export (GET /export): one HTML file with the webapp inlined and the data
 * from the race start to toT baked in, for public/static-source.js. No live data, no
 * Setup; Show, Up, Mode, the sorts and nemesis marks can be changed in the page (in memory).
 *
 * Bounded: each boat at most one report per stepMs, our track one sample per ownStepMs,
 * and maxRows rows in all. Written out in chunks that yield to the event loop.
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const {RingBuffer} = require('./track-store');

const VERSION = 1;
const STEP_MS = 30e3;
const OWN_STEP_MS = 5e3;
const MAX_ROWS = 1.5e6;
// The page's own files, in index.html order (checked against it: an unknown script fails).
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const r5 = (v) => (Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** A store view (all() of boats with a track) cut at toT: what the plugin knew then. */
function cutView(view, toT) {
    const boats = [];
    for (const b of view.all()) {
        const items = b.track.items.filter((r) => r.t <= toT);
        if (!items.length) continue;
        const rb = new RingBuffer(items.length);
        rb.items = items;
        boats.push({...b, track: rb});
    }
    return {all: () => boats, get: (id) => boats.find((b) => b.id === id) || null};
}

/** Items (oldest first) at most one per stepMs, always keeping the last. */
function thin(items, stepMs) {
    const out = [];
    let last = -Infinity;
    for (let i = 0; i < items.length; i++) {
        const x = items[i];
        if (x.t - last < stepMs && i !== items.length - 1) continue;
        last = x.t;
        out.push(x);
    }
    return out;
}

/**
 * The rows of the review data.
 * @param {object} o
 * @param {object} o.view merged store view (all(): boats with track.items)
 * @param {object} o.own OwnState (between)
 * @param {object} o.trail OwnTrail (between): fills our track where nothing else has it
 * @param {number} o.fromT
 * @param {number} o.toT
 * @returns {{boats: object, own: Array, rows: number}}
 */
function exportRows({view, own, trail, fromT, toT, stepMs = STEP_MS, ownStepMs = OWN_STEP_MS}) {
    const boats = {};
    const ownSamples = new Map(); // t -> sample, full ones first
    let rows = 0;
    for (const s of own.between(fromT, toT)) ownSamples.set(s.t, s);
    for (const b of view.all()) {
        const items = b.track.items.filter((r) => r.t >= fromT && r.t <= toT);
        if (!items.length) continue;
        for (const r of items) if (r.us && !ownSamples.has(r.us.t)) ownSamples.set(r.us.t, r.us);
        const kept = thin(items, stepMs);
        boats[b.id] = kept.map((r) => [r.t, r5(r.lat), r5(r.lon), r4(r.cogRad), r2(r.sogMs), r.src || 'ais']);
        rows += kept.length;
    }
    let ownList = [...ownSamples.values()]
        .filter((s) => s.t >= fromT && s.t <= toT && Number.isFinite(s.lat))
        .sort((a, b) => a.t - b.t);
    // Our trail (positions only) where the rest leave a gap of more than 5 minutes.
    if (trail) {
        const extra = [];
        let k = 0;
        for (const p of trail.between(fromT, toT)) {
            while (k < ownList.length && ownList[k].t < p.t) k++;
            const prev = k > 0 ? ownList[k - 1].t : -Infinity;
            const next = k < ownList.length ? ownList[k].t : Infinity;
            if (p.t - prev > 300e3 && next - p.t > 300e3) extra.push({t: p.t, lat: p.lat, lon: p.lon});
        }
        if (extra.length) ownList = ownList.concat(extra).sort((a, b) => a.t - b.t);
    }
    const ownRows = thin(ownList, ownStepMs).map((s) => [
        s.t,
        r5(s.lat),
        r5(s.lon),
        r4(s.cogRad),
        r2(s.sogMs),
        r4(s.twdRad ?? null),
        ...(s.src === 'cyca' ? ['cyca'] : []) // one of our tracker fixes, filling a gap
    ]);
    return {boats, own: ownRows, rows: rows + ownRows.length};
}

/** JSON safe inside a <script> element. */
const scriptJson = (v) =>
    JSON.stringify(v)
        .replace(/</g, '\\u003c')
        .replace(/[\u2028\u2029]/g, '');

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The page, as chunks for res.write: index.html with its stylesheet and scripts inlined,
 * the icon as a data URI, and the data before static-source.js. Each boat's rows are
 * serialised separately, yielding between them.
 * @param {object} data {version, exportedAt, fromT, toT, prefs, snapshot, boats, own}
 * @param {(chunk: string) => void} write
 */
async function writeHtml(data, write, publicDir = PUBLIC_DIR) {
    const read = (f) => fs.readFile(path.join(publicDir, f), 'utf8');
    let html = await read('index.html');
    const css = await read('style.css');
    html = html.replace(/<link rel="stylesheet" href="style.css" \/>/, () => `<style>\n${css}\n</style>`);
    const svg = await read('assets/signalk-nemesis.svg').catch(() => null);
    html = html.replace(/<link rel="icon"[^>]*\/>/, () =>
        svg
            ? `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" />`
            : ''
    );
    html = html.replace(/<link rel="apple-touch-icon"[^>]*\/>\s*/, '');
    const parts = html.split(/(<script src="[^"]+"><\/script>)/);
    for (const part of parts) {
        const m = /^<script src="([^"]+)"><\/script>$/.exec(part);
        if (!m) {
            write(part);
            continue;
        }
        if (!/^[\w-]+\.js$/.test(m[1])) throw new Error(`unexpected script ${m[1]}`);
        if (m[1] === 'static-source.js') await writeData(data, write);
        const js = (await read(m[1])).replace(/<\/script/gi, '<\\/script');
        write(`<script>\n${js}\n</script>`);
    }
}

async function writeData(data, write) {
    const {boats, ...rest} = data;
    // The rest, then "boats" last, one boat at a time.
    const head = scriptJson(rest);
    write('<script>\nwindow.ND_STATIC = ' + head.slice(0, -1) + (head === '{}' ? '' : ',') + '"boats":{');
    let first = true;
    for (const [id, rows] of Object.entries(boats)) {
        write((first ? '' : ',') + scriptJson(id) + ':' + scriptJson(rows));
        first = false;
        await yieldLoop();
    }
    write('}};\n</script>\n');
}

module.exports = {cutView, exportRows, writeHtml, thin, VERSION, STEP_MS, OWN_STEP_MS, MAX_ROWS};
