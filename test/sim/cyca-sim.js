'use strict';
/*
 * A fake CYCA feed (v2) serving the recorded GC2026 race, shifted like the AIS
 * simulator so that `now` is the same moment of the race. Entry ids are the
 * recorded tracker ids. Serves the race detail, entries, the live fleet status
 * (each boat's latest sample at or before now) and each boat's live track.
 */

const data = require('../data/gc2026-tracks.json');
// Real IRC categories and results of races 194 (GC2026) and 198 (Tollgate 2026).
const handicaps = require('../data/cyca/handicaps.json').races;

const KN_STR = (v) => (v == null ? '' : String(v));
const RACE_START = Date.parse(data.race.start);
const SLOT_MS = 600e3;

/** UTC ms to Sydney wall-clock 'yyyy-MM-ddTHH:mm:ss' (the feed's race-local times). */
function sydney(t) {
    const p = {};
    const f = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Australia/Sydney',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
    });
    for (const {type, value} of f.formatToParts(new Date(t))) p[type] = value;
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

function position(b, s) {
    const [, lat, lon, sog, cog, dtg, dtl] = s;
    return {
        raceEntryId: b.id,
        dataTypeCode: 'GPS       ',
        latitude: lat,
        longitude: lon,
        speedOverGround: KN_STR(sog),
        courseOverGround: KN_STR(cog),
        distanceToGo: dtg,
        distanceToLeader: dtl,
        raceStatus: 'Racing',
        isRetired: false,
        isFinished: false,
        isRacing: true
    };
}

/**
 * @param {object} o
 * @param {number} o.shiftMs as given to the AIS simulator
 * @param {() => number} o.clock
 * @param {number} [o.raceId]
 * @returns {typeof fetch & {calls: string[], down: boolean}}
 */
/**
 * The fixture's answers for another race (a recorded race's real one): its detail with
 * categories, and a category's results at live or final. Else null.
 */
function handicapRoute(p) {
    let m = /^\/races\/(\d+)$/.exec(p);
    if (m && handicaps[m[1]])
        return {
            raceId: Number(m[1]),
            status: 'Race completed',
            timeZone: 'Australia/Sydney',
            categories: handicaps[m[1]].categories
        };
    m = /^\/races\/(\d+)\/categories\/(\d+)\/results\/at\/(live|final)$/.exec(p);
    return (m && handicaps[m[1]] && handicaps[m[1]].results[m[2]]) || null;
}

/** A feed of the handicap fixture only (no tracks); `.down = true` makes it fail as offline. */
function handicapFeed() {
    const f = async (url) => {
        if (f.down) throw new TypeError('fetch failed');
        const json = handicapRoute(String(url).replace('https://feeds.cycaracing.com/v2', ''));
        return json ? {ok: true, json: async () => json} : {ok: false, status: 404};
    };
    f.down = false;
    return f;
}

const boatSlug = (name) =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const designOf = (b) => (b.name === 'Kanreki' ? 'Cookson 12' : `S&S ${b.id % 100}`); // made up

/** A race site's Yachts page (its markup of 2026-12-28, classes dropped) of [{name, owner, design}]. */
function yachtsPage(boats, path = '/race/2026/yachts') {
    return (
        '<!DOCTYPE html><html><body><h1>Yachts</h1><table><thead><tr class="x">' +
        ['Yacht Name', 'Sail Number', 'State / Country', 'Type', 'Category'].map((h) => `<th>${h}</th>`).join('') +
        '</tr></thead><tbody>' +
        boats
            .map(
                (b) => `<tr class="group">
                    <td class="border-r"><div><a href="${path}/${boatSlug(b.name)}/" class="underline">
                        ${escHtml(b.name)}
                    </a><div class="text-xs">${escHtml(b.owner || '')}</div></div></td>
                    <td>1</td><td>NSW</td><td class="b">${escHtml(b.design)}</td><td>IRC</td></tr>`
            )
            .join('') +
        '</tbody></table></body></html>'
    );
}

function cycaFeed({shiftMs, clock, raceId = 194}) {
    const startT = RACE_START + shiftMs;
    const samplesTo = (b, now) => b.samples.filter((s) => Date.parse(s[0]) + shiftMs <= now);
    const routes = {
        [`/races/${raceId}`]: () => ({
            raceId,
            seriesId: 3,
            year: 2026,
            status: 'Racing',
            startDateUtc: new Date(startT).toISOString().slice(0, 19),
            endDateUtc: null,
            isCurrent: true,
            isRunning: true,
            timeZone: 'Australia/Sydney',
            categories: handicaps[raceId] ? handicaps[raceId].categories : []
        }),
        [`/races/${raceId}/entries`]: () =>
            data.boats.map((b) => ({
                raceEntryId: b.id,
                raceId,
                name: b.name,
                owner: b.owner,
                club: b.club,
                cmsUrl: `/the-yachts/2026/${boatSlug(b.name)}/`
            })),
        [`/races/${raceId}/at/live/status`]: () => {
            const now = clock();
            return data.boats.map((b) => {
                const s = samplesTo(b, now).at(-1);
                return {
                    raceEntryId: b.id,
                    raceId,
                    raceTime: s ? sydney(Date.parse(s[0]) + shiftMs) : '0001-01-01T00:00:00',
                    raceStartTime: sydney(startT),
                    position: s ? position(b, s) : null,
                    showOnMap: true
                };
            });
        }
    };
    const f = async (url) => {
        f.calls.push(url);
        if (f.down) throw new TypeError('fetch failed');
        // The Hobart's page lists other boats; the Gold Coast's has this race's.
        if (url === 'https://rolexsydneyhobart.com/race/2026/yachts/')
            return {ok: true, text: async () => yachtsPage([{name: 'Elsewhere', design: 'Other 1'}])};
        if (url === 'https://goldcoast.cycaracing.com/race/2026/yachts/')
            return {ok: true, text: async () => yachtsPage(data.boats.map((b) => ({...b, design: designOf(b)})))};
        const p = url.replace('https://feeds.cycaracing.com/v2', '');
        // The race list: every year has series 3, whose one race is this one.
        if (/^\/years\/\d{4}\/series$/.test(p)) return {ok: true, json: async () => [3]};
        if (p === '/series/3/races') return {ok: true, json: async () => [routes[`/races/${raceId}`]()]};
        const m = new RegExp(`^/races/${raceId}/entries/(\\d+)/track/at/live$`).exec(p);
        let json;
        let h;
        if (m) {
            const b = data.boats.find((x) => x.id === Number(m[1]));
            if (!b) return {ok: false, status: 404};
            // One point per slot from the start (the recorded data is on that grid).
            json = samplesTo(b, clock()).map((s) => position(b, s));
        } else if (routes[p]) {
            json = routes[p]();
        } else if ((h = handicapRoute(p))) {
            json = h;
        } else {
            return {ok: false, status: 404};
        }
        return {ok: true, json: async () => json};
    };
    f.calls = [];
    f.down = false;
    return f;
}

module.exports = {yachtsPage, designOf, cycaFeed, handicapFeed, handicapRoute, SLOT_MS};
