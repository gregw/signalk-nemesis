'use strict';
/*
 * A raced boat's journal (the plugin data dir it kept on board) as tracker data:
 *  - readTrackerData: the CYCA fixes, names and cyca-state.json (tracker-feed.js);
 *  - journalRace: those fixes as a recorded race file's JSON (lib/recorded-race.js), for
 *    live-feed.js --log0183 --journal --tracker-file to offer the race on the CYCA tab.
 */
const fs = require('node:fs');
const path = require('node:path');

const SEGMENT_RE = /^seg-\d+(\.thin)?\.jsonl$/;
const KN = 1852 / 3600;
const DEG = Math.PI / 180;

/** The plugin data dir's tracker records: {fixes: [Report], names: Map<boatId, name>, state}. */
function readTrackerData(dir) {
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'cyca-state.json'), 'utf8'));
    const jdir = path.join(dir, 'journal');
    const fixes = [];
    const names = new Map();
    for (const f of fs
        .readdirSync(jdir)
        .filter((x) => SEGMENT_RE.test(x))
        .sort()) {
        for (const line of fs.readFileSync(path.join(jdir, f), 'utf8').split('\n')) {
            let r;
            try {
                r = JSON.parse(line);
            } catch {
                continue; // blank or torn line
            }
            if (r.k === 'r' && r.src === 'cyca') fixes.push(r);
            else if (r.k === 'n' && typeof r.id === 'string' && r.id.startsWith('cyca:') && r.name)
                names.set(r.id, r.name);
        }
    }
    return {fixes, names, state};
}

/** The feed's pre-start placeholder fix: no SOG, at its default point off Sydney. */
const placeholder = (r) => r.sogMs == null && r.lat === -33.86 && r.lon === 151.25;

/**
 * The journal's CYCA fixes as a recorded race file's JSON, times unshifted (shift them
 * with races.js shiftTracker). The race (id, name, start, time zone) is the journal's
 * race in cyca-races.json, else from `race` ({id, name, start ms}). One sample per boat
 * and slot (the last journalled), the placeholder left out; SOG in kn, COG in deg.
 */
function journalRace(dir, race = {}) {
    const {fixes, names, state} = readTrackerData(dir);
    let listed = null;
    try {
        const r = JSON.parse(fs.readFileSync(path.join(dir, 'cyca-races.json'), 'utf8'));
        const list = Array.isArray(r) ? r : r.races || [];
        listed = list.find((x) => x && x.raceId === state.raceId) || null;
    } catch {
        // no race list kept: from `race`
    }
    const startT = listed ? listed.startT : race.start;
    if (!Number.isFinite(startT)) throw new Error('race start unknown: not in cyca-races.json, give --start');
    const bySlot = new Map(); // boatId -> Map<t, fix>
    for (const r of fixes) {
        if (!Number.isFinite(r.lat) || !Number.isFinite(r.lon) || placeholder(r)) continue;
        if (!bySlot.has(r.boatId)) bySlot.set(r.boatId, new Map());
        bySlot.get(r.boatId).set(r.t, r);
    }
    const r1 = (x, k) => (Number.isFinite(x) ? Math.round(x * k) / k : null);
    const boats = [];
    for (const [boatId, slots] of bySlot) {
        const id = Number(boatId.slice('cyca:'.length));
        if (!Number.isInteger(id)) continue;
        const samples = [...slots.values()]
            .sort((a, b) => a.t - b.t)
            .map((f) => [
                new Date(f.t).toISOString(),
                f.lat,
                f.lon,
                Number.isFinite(f.sogMs) ? r1(f.sogMs / KN, 100) : null,
                Number.isFinite(f.cogRad) ? r1(f.cogRad / DEG, 10) : null
            ]);
        boats.push({id, name: names.get(boatId) || boatId, samples});
    }
    boats.sort((a, b) => a.id - b.id);
    return {
        race: {
            id: listed ? listed.raceId : race.id || state.raceId || undefined,
            name: (listed && listed.name) || race.name || 'race',
            start: new Date(startT).toISOString(),
            timeZone: (listed && listed.timeZone) || 'Australia/Sydney'
        },
        boats
    };
}

module.exports = {readTrackerData, journalRace};
