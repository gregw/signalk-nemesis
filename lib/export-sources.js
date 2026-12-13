'use strict';
/*
 * The sources of tracked boats in a review page export, and leaving some out (decided
 * 2026-12-14: permission to distribute tracker data is in doubt, so the navigator can drop a
 * source from the file). A report's source is its src: 'ais', or 'cyca' for a CYCA (YB)
 * tracker fix, ours among them. Our own instrument samples have no src and are always kept.
 *
 * Pure: views over the store, OwnState and OwnTrail that hide the excluded reports. Report
 * objects are shared with the live store and never changed; a report whose copy of our state
 * (us) came from an excluded source is copied without it.
 */

const {RingBuffer} = require('./track-store');

const LABELS = {
    ais: 'AIS',
    cyca: 'CYCA race tracker (YB)'
};
const KNOWN = Object.keys(LABELS);

/**
 * The exclude query parameter: comma separated source ids. Returns a Set, or null when an
 * id is not a known source.
 */
function parseExclude(q) {
    const ids = typeof q === 'string' && q ? q.split(',').filter(Boolean) : [];
    return ids.every((id) => KNOWN.includes(id)) ? new Set(ids) : null;
}

const excluded = (x, exclude) => !!(x && x.src && exclude.has(x.src));

/**
 * The sources of the boats held and of our own tracker fixes, for the export dialog:
 * [{id, label, boats}] with boats the number of boats with a report from it (ours counted
 * once if any of our samples came from it). `also` adds sources that the export will read
 * even if none is held yet (a CYCA race picked).
 */
function sourcesOf({view, own, also = []}) {
    const boats = new Map(also.map((id) => [id, 0]));
    for (const b of view.all()) {
        const seen = new Set();
        for (const r of b.track.items) if (r.src && !seen.has(r.src)) seen.add(r.src);
        for (const src of seen) boats.set(src, (boats.get(src) || 0) + 1);
    }
    const ownSrc = new Set();
    for (const s of own.between(-Infinity, Infinity)) if (s.src) ownSrc.add(s.src);
    for (const src of ownSrc) boats.set(src, (boats.get(src) || 0) + 1);
    return [...boats.entries()]
        .map(([id, n]) => ({id, label: LABELS[id] || id, boats: n}))
        .sort((a, b) => KNOWN.indexOf(a.id) - KNOWN.indexOf(b.id) || a.id.localeCompare(b.id));
}

/** A report without an excluded copy of our state. */
const cleanReport = (r, exclude) => (excluded(r.us, exclude) ? {...r, us: null} : r);

/**
 * A store view without the excluded reports: boats left with none are dropped. With 'cyca'
 * excluded a merged boat loses its CYCA entry (cycaId), so no official finish is looked up.
 */
function filterView(view, exclude) {
    if (!exclude.size) return view;
    const boats = [];
    for (const b of view.all()) {
        const items = [];
        for (const r of b.track.items) if (!excluded(r, exclude)) items.push(cleanReport(r, exclude));
        if (!items.length) continue;
        const rb = new RingBuffer(items.length);
        rb.items = items;
        const nb = {...b, track: rb};
        if (exclude.has('cyca')) delete nb.cycaId;
        boats.push(nb);
    }
    return {all: () => boats, get: (id) => boats.find((b) => b.id === id) || null};
}

/** OwnState's reading side (at, between, latest) without excluded samples. */
function filterOwn(own, exclude) {
    if (!exclude.size) return own;
    const ok = (x) => (x && !excluded(x, exclude) ? x : null);
    return {
        at: (t, maxGapMs) => ok(own.at(t, maxGapMs)),
        between: (a, b) => own.between(a, b).filter((x) => !excluded(x, exclude)),
        latest: () => ok(own.latest())
    };
}

/** OwnTrail's between without excluded positions. */
function filterTrail(trail, exclude) {
    if (!trail || !exclude.size) return trail;
    return {between: (a, b) => trail.between(a, b).filter((x) => !excluded(x, exclude))};
}

module.exports = {LABELS, KNOWN, parseExclude, sourcesOf, filterView, filterOwn, filterTrail};
