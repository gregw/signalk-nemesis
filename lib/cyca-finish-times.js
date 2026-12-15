'use strict';
/*
 * Official finish times from the CYCA feed (decided 2026-12-06): the race's default category
 * results (Line Honours for the 2026 Cabbage Tree race, feed race 196), where a finished
 * entry has isFinished true, distanceToGo 0 and elapsedTime, which despite its name is the
 * finish as a local clock time (checked 2026-12-06: Tribeca LOYAL, start 2026-12-04T17:00,
 * elapsedTime 2026-12-05T11:11:59, elapsedSpeed 9.44 kn over the course, about 18 h 12 m;
 * finishDateTime was 0001-01-01). Local race time to UTC by the race's own start, given both
 * ways (startDateTime, startDateUtc).
 * TODO(verify): a race spanning a daylight saving change would be an hour out after it.
 */
const feed = require('./cyca-feed');

/**
 * Never throws: resolves {ok: true, finishes: [{entryId, name, t}]} (t epoch ms) or
 * {ok: false, error}.
 */
async function fetchFinishTimes({fetch, raceId, base}) {
    const urls = feed.urls(base);
    const d = await feed.fetchJson(fetch, urls.race(raceId));
    if (!d.ok) return {ok: false, error: `race detail: ${d.error}`};
    const offset = localOffsetMs(d.json);
    if (offset === null) return {ok: false, error: 'race detail: no start time'};
    const cats = feed.parseCategories(d.json);
    const category = cats.find((c) => c.isDefault) || cats.find((c) => c.type === 'Line Honours') || cats[0];
    if (!category) return {ok: false, error: 'no results category in this race'};
    let r = await feed.fetchJson(fetch, urls.results(raceId, category.id, 'live'));
    if (!r.ok) r = await feed.fetchJson(fetch, urls.results(raceId, category.id, 'final'));
    if (!r.ok) return {ok: false, error: `${category.name} results: ${r.error}`};
    const startT = Date.parse(d.json.startDateUtc + 'Z');
    return {ok: true, startT, finishes: parseFinishes(r.json, offset, startT)};
}

/** Local race time minus UTC (ms), from the race's start given both ways; or null. */
function localOffsetMs(race) {
    if (!race || typeof race.startDateTime !== 'string' || typeof race.startDateUtc !== 'string') return null;
    const local = Date.parse(race.startDateTime + 'Z');
    const utc = Date.parse(race.startDateUtc + 'Z');
    return Number.isFinite(local) && Number.isFinite(utc) ? local - utc : null;
}

/** Finished entries of a results list: [{entryId, name, t}], t after the start. */
function parseFinishes(json, offsetMs, startT) {
    const out = [];
    for (const r of Array.isArray(json) ? json : []) {
        if (!r || !Number.isInteger(r.raceEntryId) || r.isFinished !== true) continue;
        if (typeof r.elapsedTime !== 'string') continue;
        const t = Date.parse(r.elapsedTime + 'Z') - offsetMs;
        if (!Number.isFinite(t) || (Number.isFinite(startT) && t <= startT)) continue;
        out.push({entryId: r.raceEntryId, name: typeof r.nameRace === 'string' ? r.nameRace.trim() : '', t});
    }
    return out;
}

module.exports = {fetchFinishTimes, parseFinishes, localOffsetMs};
