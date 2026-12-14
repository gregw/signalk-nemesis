'use strict';
/*
 * An experiment ahead of 2.0 (Plan-v2.md): replays a raced log with the race tracker's boats
 * published the way the planned importer plugin would, to see how other plugins and apps
 * show them. Only feed a test server.
 *
 *  - AIS and our own instruments: the boat's raw NMEA 0183 log, served over TCP exactly as
 *    live-feed.js --log0183 does, so the server parses the AIS as it did on board.
 *  - Tracker boats: the CYCA (YB) fixes the plugin journalled on board during the race,
 *    sent over the WebSocket as deltas under their own contexts (Plan-v2.md 6.3):
 *      - a boat linked to an MMSI (the race's cyca-state.json links): the AIS context
 *        vessels.urn:mrn:imo:mmsi:<mmsi>;
 *      - a boat marked No AIS (or, with --unlinked uuid, any unlinked boat): its own
 *        context vessels.urn:mrn:signalk:uuid:<uuid>, the uuid fixed by the boat's name;
 *      - other unlinked boats and our own entry: not published.
 *    $source is signalk-race-tracker.cyca (the plan's working name and feed). The server
 *    keeps an update's $source when the update has no `source` object (signalk-server
 *    2.38.0 dist/index.js handleMessage). The timestamp is the fix's 10 minute slot; each
 *    fix is sent --lag seconds after its slot, as a poller would see it. Paths:
 *    navigation.position, navigation.courseOverGroundTrue (rad),
 *    navigation.speedOverGround (m/s), and the boat's name.
 *    As the importer would, only each boat's latest fix up to now goes in at the start
 *    (--history sends them all), then fixes follow live.
 *
 *   node test/sim/tracker-feed.js --log0183 <log folder> \
 *     --journal <boat data>/plugin-config-data/signalk-nemesis \
 *     --at 2026-12-05T06:00+11:00 --start 2026-12-04T17:00+11:00 --live --user admin
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {login, readPassword, playLog, parseTime} = require('./live-feed');

const SOURCE = 'signalk-race-tracker.cyca';
const SEGMENT_RE = /^seg-\d+(\.thin)?\.jsonl$/;

function parseArgs(argv) {
    const a = {url: 'ws://127.0.0.1:3000', tcpPort: 10111, tags: true, live: false, lagS: 60, unlinked: 'skip'};
    a.ownMmsi = '503029690'; // Kanreki, as live-feed.js and tools/build-tollgate2026.js
    a.history = false;
    for (let i = 0; i < argv.length; i++) {
        const v = () => argv[++i];
        if (argv[i] === '--log0183') a.log0183 = v();
        else if (argv[i] === '--journal') a.journal = v();
        else if (argv[i] === '--at') a.at = parseTime(v());
        else if (argv[i] === '--start') a.start = parseTime(v());
        else if (argv[i] === '--url') a.url = v();
        else if (argv[i] === '--user') a.user = v();
        else if (argv[i] === '--tcp-port') a.tcpPort = Number(v());
        else if (argv[i] === '--live') a.live = true;
        else if (argv[i] === '--lag') a.lagS = Number(v());
        else if (argv[i] === '--unlinked') a.unlinked = v();
        else if (argv[i] === '--own-mmsi') a.ownMmsi = v();
        else if (argv[i] === '--history') a.history = true;
        else if (argv[i] === '--no-ais') a.noAis = v().split(',');
        else throw new Error(`unknown argument ${argv[i]}`);
    }
    if (!a.journal) throw new Error('--journal <plugin data dir> is needed (it holds journal/ and cyca-state.json)');
    if (!['skip', 'uuid'].includes(a.unlinked)) throw new Error('--unlinked is skip or uuid');
    if (!Number.isFinite(a.lagS) || a.lagS < 0) throw new Error('--lag is seconds, 0 or more');
    return a;
}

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

/** A fixed uuid for a tracker boat, from its name (RFC 4122 layout, version 5 style). */
function boatUuid(name) {
    const h = crypto
        .createHash('sha1')
        .update('cyca:' + name.trim().toLowerCase())
        .digest();
    h[6] = (h[6] & 0x0f) | 0x50;
    h[8] = (h[8] & 0x3f) | 0x80;
    const x = h.subarray(0, 16).toString('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * Where each tracker boat goes: Map<boatId, {context, name, how}> with how 'mmsi' or
 * 'no-ais' (or 'unlinked' with unlinked 'uuid'). Boats left out are not in the map.
 */
function contextsOf({names, state}, {ownMmsi, unlinked = 'skip', noAis = []}) {
    const links = state.links || {};
    const marked = new Set([...(state.noAis || []), ...noAis].map((n) => String(n).trim().toLowerCase()));
    const out = new Map();
    for (const [id, name] of names) {
        const key = name.trim().toLowerCase();
        const mmsi = links[key];
        if (mmsi && String(mmsi) === String(ownMmsi)) continue; // our own entry: never published
        if (mmsi) out.set(id, {context: 'vessels.urn:mrn:imo:mmsi:' + mmsi, name, how: 'mmsi'});
        else if (marked.has(key) || unlinked === 'uuid')
            out.set(id, {
                context: 'vessels.urn:mrn:signalk:uuid:' + boatUuid(name),
                name,
                how: marked.has(key) ? 'no-ais' : 'unlinked'
            });
    }
    return out;
}

/**
 * The tracker deltas, by send time: [{t (send), d}]. Fixes are deduplicated per boat and
 * slot; the pre-start placeholder (no SOG, the feed's default point) is dropped.
 */
function trackerEvents(fixes, contexts, {shiftMs, lagMs}) {
    const seen = new Set();
    const out = [];
    for (const r of fixes) {
        const c = contexts.get(r.boatId);
        if (!c || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
        if (r.sogMs == null && r.lat === -33.86 && r.lon === 151.25) continue;
        const k = r.boatId + '@' + r.t;
        if (seen.has(k)) continue;
        seen.add(k);
        const t = r.t + shiftMs;
        const values = [{path: 'navigation.position', value: {latitude: r.lat, longitude: r.lon}}];
        if (Number.isFinite(r.cogRad)) values.push({path: 'navigation.courseOverGroundTrue', value: r.cogRad});
        if (Number.isFinite(r.sogMs)) values.push({path: 'navigation.speedOverGround', value: r.sogMs});
        out.push({
            t: t + lagMs,
            boatId: r.boatId,
            d: {context: c.context, updates: [{$source: SOURCE, timestamp: new Date(t).toISOString(), values}]}
        });
    }
    return out.sort((a, b) => a.t - b.t);
}

/** What goes in at the start: every event up to now, or (latestOnly) each boat's last. */
function startBatch(events, now, latestOnly) {
    const due = events.filter((e) => e.t <= now);
    if (!latestOnly) return due;
    const last = new Map();
    for (const e of due) last.set(e.boatId, e);
    return [...last.values()].sort((a, b) => a.t - b.t);
}

function nameDelta(c, now) {
    return {
        context: c.context,
        updates: [
            {$source: SOURCE, timestamp: new Date(now).toISOString(), values: [{path: '', value: {name: c.name}}]}
        ]
    };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const now = Date.now();
    if (args.at == null) throw new Error('--at <recorded time> is needed: it becomes now for the log and the tracker');
    const shiftMs = Math.floor((now - args.at) / 1000) * 1000;
    const data = readTrackerData(args.journal);
    const contexts = contextsOf(data, args);
    const events = trackerEvents(data.fixes, contexts, {shiftMs, lagMs: args.lagS * 1000});
    const count = (how) => [...contexts.values()].filter((c) => c.how === how).length;
    console.log(
        `tracker: ${data.names.size} boats in race ${data.state.raceId}; publishing ${count('mmsi')} under MMSI, ` +
            `${count('no-ais')} No AIS and ${count('unlinked')} unlinked under uuid contexts; ${events.length} fixes`
    );

    let query = 'subscribe=none';
    if (args.user) {
        const token = await login(args.url, args.user, await readPassword(`password for ${args.user}: `));
        query += '&token=' + encodeURIComponent(token);
        console.log(`logged in as ${args.user}`);
    }
    const ws = new WebSocket(args.url.replace(/\/$/, '') + '/signalk/v1/stream?' + query);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = (e) => reject(new Error('WebSocket error ' + (e.message || '')));
    });
    const send = (d) => ws.send(JSON.stringify(d));
    for (const c of contexts.values()) send(nameDelta(c, now));
    const first = startBatch(events, now, !args.history);
    for (const e of first) send(e.d);
    let i = events.findIndex((e) => e.t > now);
    if (i < 0) i = events.length;
    console.log(`tracker: sent ${first.length} fixes up to now`);
    if (!args.user) console.log('nothing showing? with security on the server drops these: use --user');

    const trackerLive = (async () => {
        if (!args.live) return;
        for (; i < events.length; i++) {
            const wait = events[i].t - Date.now();
            if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
            send(events[i].d);
        }
        console.log('tracker: end of the fixes');
    })();
    if (args.log0183) await playLog({...args, real: false, hoursSet: false, hours: 0}, now);
    else console.log('no --log0183: tracker boats only');
    await trackerLive;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    ws.close();
}

if (require.main === module) {
    main().catch((e) => {
        console.error(e.message);
        process.exit(1);
    });
}

module.exports = {parseArgs, readTrackerData, boatUuid, contextsOf, trackerEvents, startBatch, SOURCE};
