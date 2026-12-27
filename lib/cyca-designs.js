'use strict';
/*
 * Each boat's design ('Cookson 12'), for the popup, from the CYCA race sites' public Yachts page.
 *
 * Checked 2026-12-28: the feed's entries (feeds.cycaracing.com/v2/races/<id>/entries) carry no
 * design, only a cmsUrl. The sites list the fleet in one HTML table, headed Yacht Name, Sail
 * Number, State / Country, Type, Category, each name a link ending in the cmsUrl's last part:
 *  - cmsUrl /the-yachts/<race>/<year>/<boat>/ (races 196, 198): bwps.cycaracing.com
 *    /race/<year>/yachts/<race>;
 *  - cmsUrl /the-yachts/<year>/<boat>/ is the Sydney Hobart (race 199) or the Gold Coast race
 *    (194): rolexsydneyhobart.com or goldcoast.cycaracing.com /race/<year>/yachts/. Neither the
 *    entries nor the race detail say which, so the first page with most of the boats is used.
 * Race 199: 91 of 92 entries found (the other is a stale 2017 entry), 260 kB.
 *
 * It is a web page, not an API, so it can change: then there are no designs, nothing else.
 */
const feed = require('./cyca-feed');
const {RaceOnce} = require('./race-once');

const FILE = 'cyca-designs.json';
const VERSION = 1;
const MAX_HTML = 4e6; // characters
const MAX_DESIGN = 40;
const ENOUGH = 0.5; // of the entries on a page: it is the race's
const DAY_MS = 24 * 3600e3;

const CMS = /^\/the-yachts\/(?:([a-z0-9-]+)\/)?(\d{4})\/([a-z0-9-]+)\/?$/;

/** An entry's cmsUrl to {race (or null), year, boat}, or null. */
function parseCmsUrl(url) {
    const m = CMS.exec(typeof url === 'string' ? url : '');
    return m ? {race: m[1] || null, year: m[2], boat: m[3]} : null;
}

/** The pages that may list a race's fleet, from its entries: the commonest race and year. */
function pagesOf(entries) {
    const n = new Map();
    for (const e of entries) {
        const c = parseCmsUrl(e.cmsUrl);
        if (c) n.set(`${c.race || ''}/${c.year}`, (n.get(`${c.race || ''}/${c.year}`) || 0) + 1);
    }
    if (!n.size) return [];
    const [race, year] = [...n].sort((a, b) => b[1] - a[1])[0][0].split('/');
    return race
        ? [`https://bwps.cycaracing.com/race/${year}/yachts/${race}`]
        : [
              `https://rolexsydneyhobart.com/race/${year}/yachts/`,
              `https://goldcoast.cycaracing.com/race/${year}/yachts/`
          ];
}

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};
/** A cell's text: tags dropped, entities decoded, spaces collapsed. */
function text(html) {
    return html
        .replace(/<[^>]*>/g, ' ')
        .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, dec, hex, name) => {
            if (name) return ENTITIES[name.toLowerCase()] ?? all;
            const c = dec ? Number(dec) : parseInt(hex, 16);
            return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '';
        })
        .replace(/\s+/g, ' ')
        .trim();
}

/** The Yachts page's table to [{boat (its link's last part), name, design}]; [] when it is not one. */
function parseYachts(html) {
    const out = [];
    if (typeof html !== 'string') return out;
    let col = -1;
    for (const row of html.slice(0, MAX_HTML).split(/<tr\b/i).slice(1)) {
        const cells = (tag) =>
            row
                .split(new RegExp(`<${tag}\\b[^>]*>`, 'i'))
                .slice(1)
                .map((c) => c.split(new RegExp(`</${tag}>`, 'i'))[0]);
        const heads = cells('th');
        if (heads.length) {
            col = heads.findIndex((h) => text(h).toLowerCase() === 'type');
            continue;
        }
        if (col < 1) continue;
        const tds = cells('td');
        const a = /<a\b[^>]*href="[^"]*\/yachts\/(?:[a-z0-9-]+\/)?([a-z0-9-]+)\/?"[^>]*>([\s\S]*?)<\/a>/i.exec(
            tds[0] || ''
        );
        const design = text(tds[col] || '').slice(0, MAX_DESIGN);
        if (a && design) out.push({boat: a[1], name: text(a[2]), design});
    }
    return out;
}

/** GET a page's text. Never throws: {ok: true, text} or {ok: false, error}. */
async function fetchText(fetchImpl, url, timeoutMs = 30e3) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, {signal: ac.signal, headers: {accept: 'text/html'}});
        if (!res.ok) return {ok: false, error: `HTTP ${res.status}`};
        return {ok: true, text: await res.text()};
    } catch (e) {
        return {ok: false, error: ac.signal.aborted ? 'timeout' : String((e && e.message) || e)};
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Never throws. Resolves {ok: true, entries: [{entryId, name, design}]}, the entries found on
 * the page by link, else by name; or {ok: false, error}.
 */
async function fetchDesigns({fetch, raceId, base}) {
    const e = await feed.fetchJson(fetch, feed.urls(base).entries(raceId));
    if (!e.ok) return {ok: false, error: `entries: ${e.error}`};
    const entries = (Array.isArray(e.json) ? e.json : []).filter(
        (x) => x && Number.isInteger(x.raceEntryId) && typeof x.name === 'string'
    );
    const pages = pagesOf(entries);
    if (!pages.length) return {ok: false, error: 'the entries name no yachts page'};
    let best = [];
    let error = null;
    for (const url of pages) {
        const p = await fetchText(fetch, url);
        if (!p.ok) {
            error = `yachts page: ${p.error}`;
            continue;
        }
        const rows = parseYachts(p.text);
        const byBoat = new Map(rows.map((r) => [r.boat, r.design]));
        const byName = new Map(rows.map((r) => [feed.nameKey(r.name), r.design]));
        const found = [];
        for (const x of entries) {
            const c = parseCmsUrl(x.cmsUrl);
            const design = (c && byBoat.get(c.boat)) || byName.get(feed.nameKey(x.name));
            if (design) found.push({entryId: x.raceEntryId, name: x.name.trim(), design});
        }
        if (found.length > best.length) best = found;
        if (best.length >= ENOUGH * entries.length) break;
    }
    if (!best.length) return {ok: false, error: error || 'no designs on the yachts page'};
    return {ok: true, entries: best};
}

/** A stored record to {raceId, t, byEntry: Map entryId -> design, byName: Map nameKey -> design}, or null. */
function parse(d) {
    if (!d || d.version !== VERSION || !Number.isInteger(d.raceId)) return null;
    const entries = (Array.isArray(d.entries) ? d.entries : []).filter(
        (e) => e && Number.isInteger(e.entryId) && typeof e.design === 'string' && e.design
    );
    return {
        raceId: d.raceId,
        t: Number.isFinite(d.t) ? d.t : 0,
        byEntry: new Map(entries.map((e) => [e.entryId, e.design])),
        byName: new Map(entries.filter((e) => typeof e.name === 'string').map((e) => [feed.nameKey(e.name), e.design]))
    };
}

/**
 * The selected race's designs, kept on disk; read again at a restart or pick when a day old,
 * as boats enter until the start.
 */
class CycaDesigns extends RaceOnce {
    /** getDesigns(raceId) resolves as fetchDesigns. */
    constructor({getDesigns, clock = Date.now, ...o}) {
        super({
            maxAgeMs: DAY_MS,
            retryMs: 1800e3,
            ...o,
            clock,
            file: FILE,
            read: getDesigns,
            pack: (raceId, r) => ({version: VERSION, raceId, t: clock(), entries: r.entries}),
            parse
        });
    }
}

module.exports = {parseCmsUrl, pagesOf, parseYachts, fetchDesigns, CycaDesigns};
