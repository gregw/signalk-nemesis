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
const {JsonStore} = require('./persist');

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
class CycaDivisions {
    /**
     * @param {object} o
     * @param {string} o.dataDir
     * @param {(raceId: number) => Promise<object>} o.getDivisions resolves as fetchDivisions
     * @param {number} [o.retryMs]
     * @param {(e: Error) => void} [o.onError]
     */
    constructor({dataDir, getDivisions, retryMs = 600e3, clock = Date.now, onError = () => {}}) {
        Object.assign(this, {getDivisions, retryMs, clock, onError});
        this.store = new JsonStore(dataDir, FILE, onError);
        this.saved = fromJSON(this.store.load(null));
        this.data = null;
        this.raceId = null;
        this.status = null; // {state: 'waiting', error, nextT, t} | {state: 'done', t}
        this.gen = 0;
        this.timer = null;
        this.running = null; // promise of the attempt in flight (tests)
    }

    get() {
        return this.data;
    }

    setRace(raceId) {
        this._cancel();
        this.raceId = Number.isInteger(raceId) ? raceId : null;
        this.data = null;
        this.status = null;
        if (this.raceId === null) return;
        if (this.saved && this.saved.raceId === this.raceId) {
            this.data = this.saved;
            this.status = {state: 'done', t: null};
            return;
        }
        this.running = this._run(this.gen);
    }

    stop() {
        this._cancel();
    }

    toJSON() {
        return this.status;
    }

    _cancel() {
        this.gen++;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    async _run(gen) {
        const raceId = this.raceId;
        try {
            let r;
            try {
                r = await this.getDivisions(raceId);
            } catch (e) {
                r = {ok: false, error: String((e && e.message) || e)};
            }
            if (gen !== this.gen) return;
            if (!r || !r.ok) {
                const nextT = this.clock() + this.retryMs;
                this.status = {state: 'waiting', error: (r && r.error) || 'no divisions', nextT, t: this.clock()};
                this.timer = setTimeout(() => {
                    this.timer = null;
                    if (gen === this.gen) this.running = this._run(gen);
                }, this.retryMs);
                this.timer.unref?.();
                return;
            }
            const data = fromJSON({version: VERSION, raceId, category: r.category, list: r.list, entries: r.entries});
            this.data = this.saved = data;
            this.status = {state: 'done', t: this.clock()};
            await this.store.save(toJSON(data));
        } catch (e) {
            this.onError(e);
        }
    }
}

function toJSON(d) {
    return {
        version: VERSION,
        raceId: d.raceId,
        category: d.category,
        list: d.list,
        entries: d.entries
    };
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
