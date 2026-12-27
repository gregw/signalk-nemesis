'use strict';
/*
 * Each boat's division in a race, from the CYCA results (for Show, Div <n>).
 *
 * Checked 2026-12-17 against feeds.cycaracing.com/v2: a race detail's categories each list
 * their divisions (race 199, Sydney Hobart 2026: IRC '0'..'6' and 'Cr. Racer', PHS '1', '2';
 * a category without divisions has ['']), and the handicap category that decides the
 * winner says so (decidesWinner: true, IRC). The entries carry no division: a category's
 * results do, per row as divisionName (race 196, Cabbage Tree 2026, IRC final: '1' for 28
 * boats, '2' for 32). Before the start the results are an empty list. Every row's
 * raceStartDate was 17:00 although Division 2 started at 17:05: no start per division.
 *
 * Divisions do not change during a race, so they are read once per race and kept in
 * cyca-divisions.json, to survive a restart offshore without a connection. Until the
 * results list them, the read is tried again every retryMs.
 */
const feed = require('./cyca-feed');
const {RaceOnce} = require('./race-once');

const FILE = 'cyca-divisions.json';
const VERSION = 1;

/** A category's division names, the feed's '' placeholder dropped. */
function divisionsOf(c) {
    return Array.isArray(c && c.divisions) ? c.divisions.filter((d) => typeof d === 'string' && d.trim()) : [];
}

/**
 * The category whose divisions are used: the one deciding the winner, else IRC, else the
 * first handicap category with divisions. Null when no category has any.
 */
function pickCategory(race) {
    const cats = (race && Array.isArray(race.categories) ? race.categories : []).filter(
        (c) => c && Number.isInteger(c.id) && typeof c.name === 'string' && divisionsOf(c).length
    );
    return (
        cats.find((c) => c.decidesWinner === true) ||
        cats.find((c) => c.name.trim().toLowerCase() === 'irc') ||
        cats.find((c) => c.type === 'Handicap') ||
        null
    );
}

/** Results rows to [{entryId, name, division}], rows without a division dropped. */
function parseDivisions(json) {
    const out = [];
    for (const r of Array.isArray(json) ? json : []) {
        if (!r || !Number.isInteger(r.raceEntryId)) continue;
        const division = typeof r.divisionName === 'string' ? r.divisionName.trim() : '';
        if (!division) continue;
        out.push({entryId: r.raceEntryId, name: typeof r.nameRace === 'string' ? r.nameRace.trim() : '', division});
    }
    return out;
}

/**
 * Never throws. Resolves {ok: true, category: {id, name} | null, list, entries} (list: the
 * division names in the category's order, then any other a row names; a race with no
 * divisions gives category null and empty lists), or {ok: false, error} (also while the
 * results have no rows yet).
 */
async function fetchDivisions({fetch, raceId, base}) {
    const urls = feed.urls(base);
    const d = await feed.fetchJson(fetch, urls.race(raceId));
    if (!d.ok) return {ok: false, error: `race detail: ${d.error}`};
    const c = pickCategory(d.json);
    if (!c) return {ok: true, category: null, list: [], entries: []};
    let r = await feed.fetchJson(fetch, urls.results(raceId, c.id, 'live'));
    if (!r.ok) r = await feed.fetchJson(fetch, urls.results(raceId, c.id, 'final'));
    if (!r.ok) return {ok: false, error: `${c.name} results: ${r.error}`};
    const entries = parseDivisions(r.json);
    if (!entries.length) return {ok: false, error: `no divisions in the ${c.name} results yet`};
    const list = divisionsOf(c).map((x) => x.trim());
    for (const e of entries) if (!list.includes(e.division)) list.push(e.division);
    return {ok: true, category: {id: c.id, name: c.name.trim()}, list, entries};
}

/**
 * The selected race's divisions, read once and kept. get() is null until they are known,
 * else {raceId, category, list, byEntry: Map entryId -> division, byName: Map nameKey -> division}.
 */
class CycaDivisions extends RaceOnce {
    /**
     * @param {object} o as RaceOnce, less file, read, pack and parse
     * @param {(raceId: number) => Promise<object>} o.getDivisions resolves as fetchDivisions
     */
    constructor({getDivisions, ...o}) {
        super({
            ...o,
            file: FILE,
            read: (raceId) => this.getDivisions(raceId),
            pack: (raceId, r) => ({
                version: VERSION,
                raceId,
                category: r.category,
                list: r.list,
                entries: r.entries
            }),
            parse: fromJSON
        });
        this.getDivisions = getDivisions;
    }
}

/** A stored or fetched record to the get() shape; null when unusable. */
function fromJSON(d) {
    if (!d || d.version !== VERSION || !Number.isInteger(d.raceId)) return null;
    const list = Array.isArray(d.list) ? d.list.filter((x) => typeof x === 'string' && x) : [];
    const entries = (Array.isArray(d.entries) ? d.entries : []).filter(
        (e) => e && Number.isInteger(e.entryId) && typeof e.division === 'string' && e.division
    );
    const category =
        d.category && Number.isInteger(d.category.id) && typeof d.category.name === 'string'
            ? {id: d.category.id, name: d.category.name}
            : null;
    return {
        raceId: d.raceId,
        category,
        list,
        entries,
        byEntry: new Map(entries.map((e) => [e.entryId, e.division])),
        byName: new Map(entries.filter((e) => e.name).map((e) => [feed.nameKey(e.name), e.division]))
    };
}

module.exports = {fetchDivisions, pickCategory, parseDivisions, CycaDivisions};
