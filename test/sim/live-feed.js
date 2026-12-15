'use strict';
/*
 * Feeds a recorded race (GC2026, or --race tollgate2026; see races.js) into a running
 * Signal K server over its WebSocket stream, as Signal K deltas: our own state and wind,
 * and the fleet as simulated AIS. The server accepts
 * client deltas when security is off, or from a user with readwrite or admin
 * permission (signalk-server 2.18 src/interfaces/ws.js processUpdates,
 * src/tokensecurity.js shouldAllowWrite). With --user the password is prompted
 * for (or read from piped stdin), a token is fetched from POST
 * /signalk/v1/auth/login and passed as ?token= on the stream (tokensecurity.js
 * authorizeWS). For a local test server only: it sends our own position and an
 * RMB, which would mix with real instruments on a boat.
 *
 * Recorded times are shifted so that `hoursIn` after the start is now. History
 * up to now is sent as fast as the socket allows; with --live it then keeps
 * sending in real time.
 *
 *   node test/sim/live-feed.js [--race gc2026|tollgate2026] [--url ws://127.0.0.1:3000]
 *       [--hours 6] [--live] [--user name] [--tracker-file path]
 *
 * GC2026's finish is sent as an RMB-style next point, as the nav PC would (Tollgate's
 * course is out and back: none is sent). Tollgate's own heading is Kanreki's logged HDG
 * plus 12.9 deg, sent as navigation.headingTrue, and its TWD the same: the log's HDG
 * reads as magnetic (test/sim/races.js), and its TWD is HDG + TWA, so carries the same
 * offset. (An earlier note here took HDG as true because TWD = HDG + TWA; that only
 * shows TWD was worked out from HDG.)
 *
 * --tracker-file writes the race's tracker data, shifted to the same clock, as a recorded
 * race file (lib/recorded-race.js) for the plugin to offer on the CYCA tab. Name it
 * recorded-race-<key>.json in the plugin's data dir, e.g.
 * /var/lib/signalk/plugin-config-data/signalk-nemesis/recorded-race-tollgate.json.
 * Written to a temp file and renamed, so the plugin never reads half of it.
 * Names are sent the way N2K PGN 129809 maps them: path '' with value {name}
 * (n2k-signalk pgns/129809.js).
 * Our boat is Kanreki (MMSI 503029690); its data goes to vessels.self, or --self.
 *
 * --log0183 <file or folder> plays a signalk-server raw log of NMEA 0183 instead (the
 * skserver-raw_*.log files, e.g. Kanreki's from the 2026 Cabbage Tree race, where the
 * Zeus was the only source), as the boat's TCP feed: this listens on --tcp-port (default
 * 10111) and the server, given a data connection "NMEA 0183, TCP client, 127.0.0.1:<port>",
 * connects and parses the sentences as it did on the boat. Nothing goes over the
 * WebSocket, so --url and --user are not used. The recorded time that becomes now is --at
 * (ISO time or epoch ms), or --hours after the log's first sentence (default: its start).
 * History is sent once the server connects, then --live as before. Times are shifted by
 * whole seconds (test/sim/nmea0183-log.js). Each sentence goes behind a tag block with its
 * shifted time, as the server stamps sentences without a time (AIS, VTG, HDG, wind) on
 * arrival and the history would otherwise all land at about now. --no-tags sends the
 * sentences as recorded: then only the live part has the boat's timing.
 *
 * --start <time> is the race's recorded start: the start to set on Setup, Course (moved with
 * the log; as recorded with --real) is printed (Cabbage Tree 2026: 2026-12-04T17:00+11:00,
 * the CYCA race list's start and the start the boat had set; it had divisional starts,
 * Division 1 at 17:00 and Division 2 at 17:05, and the plugin keeps one start per race).
 *
 * --journal <plugin data dir> --tracker-file <path>: the CYCA fixes the plugin journalled on
 * board, shifted to the log's clock, written as a recorded race file (test/sim/journal-race.js,
 * lib/recorded-race.js) for the CYCA tab, as --tracker-file does for --race. The race and
 * its start come from the journal's cyca-races.json, so --start is then optional.
 *
 *   node test/sim/live-feed.js --log0183 <file or folder> [--at <time> | --hours 6]
 *       [--start <time>] [--journal <dir> --tracker-file <path>] [--live] [--tcp-port 10111] [--no-tags]
 */

const {toDelta, rmbDelta, windDelta} = require('./ais-sim');
const fs = require('node:fs');
const net = require('node:net');
const {readLog, retime, tagged} = require('./nmea0183-log');
const {race, shiftTracker} = require('./races');
const {journalRace} = require('./journal-race');

function parseArgs(argv) {
    const a = {race: 'gc2026', url: 'ws://127.0.0.1:3000', hours: 6, live: false, selfContext: null, user: null};
    a.tcpPort = 10111;
    a.tags = true;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--race') a.race = argv[++i];
        else if (argv[i] === '--url') a.url = argv[++i];
        else if (argv[i] === '--hours') {
            a.hours = Number(argv[++i]);
            a.hoursSet = true;
        } else if (argv[i] === '--log0183') a.log0183 = argv[++i];
        else if (argv[i] === '--at') a.at = parseTime(argv[++i]);
        else if (argv[i] === '--tcp-port') a.tcpPort = Number(argv[++i]);
        else if (argv[i] === '--no-tags') a.tags = false;
        else if (argv[i] === '--real') a.real = true;
        else if (argv[i] === '--start') a.start = parseTime(argv[++i]);
        else if (argv[i] === '--live') a.live = true;
        else if (argv[i] === '--self') a.selfContext = argv[++i];
        else if (argv[i] === '--user') a.user = argv[++i];
        else if (argv[i] === '--tracker-file') a.trackerFile = argv[++i];
        else if (argv[i] === '--journal') a.journal = argv[++i];
        else throw new Error(`unknown argument ${argv[i]}`); // a mistyped option is not ignored
    }
    if (a.journal && !a.log0183) throw new Error('--journal goes with --log0183');
    if (a.log0183 && a.trackerFile && !a.journal)
        throw new Error('--tracker-file with --log0183 needs --journal <plugin data dir>');
    if (a.real && a.live) throw new Error('--real sends the log at its own times, once: not with --live');
    if (a.real && !a.tags) throw new Error('--real needs the tag blocks (the server would stamp it all now)');
    return a;
}

/** ISO time ("2026-12-05T05:00+11:00") or epoch ms. */
function parseTime(v) {
    const n = /^\d+$/.test(v || '') ? Number(v) : Date.parse(v);
    if (!Number.isFinite(n)) throw new Error(`not a time: ${v}`);
    return n;
}

/** Reads a password: hidden typing on a terminal, else the first line of stdin. */
function readPassword(prompt) {
    if (!process.stdin.isTTY) {
        return new Promise((resolve, reject) => {
            let text = '';
            process.stdin.setEncoding('utf8');
            process.stdin.on('data', (c) => (text += c));
            process.stdin.on('end', () => {
                const line = text.split(/\r?\n/)[0];
                if (line) resolve(line);
                else reject(new Error('no password on stdin'));
            });
        });
    }
    process.stderr.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    return new Promise((resolve, reject) => {
        let pw = '';
        const done = (fn) => {
            stdin.setRawMode(false);
            stdin.pause();
            stdin.removeListener('data', onData);
            process.stderr.write('\n');
            fn();
        };
        const onData = (chunk) => {
            for (const c of chunk) {
                if (c === '\r' || c === '\n') return done(() => resolve(pw));
                if (c === '\u0003') return done(() => reject(new Error('cancelled')));
                if (c === '\u007f' || c === '\b') pw = pw.slice(0, -1);
                else pw += c;
            }
        };
        stdin.on('data', onData);
    });
}

/** Logs in and returns a token (signalk-server tokensecurity.js POST /signalk/v1/auth/login). */
async function login(wsUrl, username, password) {
    const http = wsUrl.replace(/^ws/, 'http').replace(/\/$/, '');
    const res = await fetch(http + '/signalk/v1/auth/login', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({username, password})
    });
    const body = await res.json().catch(() => ({}));
    if (res.status !== 200 || !body.token) throw new Error(`login failed: ${res.status} ${body.message || ''}`.trim());
    return body.token;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.log0183) return playLog(args);
    const now = Date.now();
    const rec = race(args.race);
    // Whole seconds, rounded down: the feed's times (a recorded race's start) carry no
    // milliseconds, and no recorded time may land after now.
    const shiftMs = Math.floor((now - (rec.start + args.hours * 3600e3)) / 1000) * 1000;
    const sim = rec.play(shiftMs);
    console.log(startLine(rec.start + shiftMs, args.hours));
    if (args.trackerFile) {
        writeAtomic(args.trackerFile, JSON.stringify(shiftTracker(rec.tracker, shiftMs)));
        console.log(`wrote ${args.trackerFile}: pick it on the CYCA tab (refresh the race list)`);
    }

    // Own deltas go to the server's self context; 'vessels.self' is accepted by handleMessage.
    const selfContext = args.selfContext || 'vessels.self';
    const events = [
        ...sim.own.map((s) => ({t: s.t, d: ownDelta(selfContext, s)})),
        // Our true wind with each own sample (made up for GC2026: its recording has none).
        ...sim.own.filter((s) => s.twdRad != null).map((s) => ({t: s.t, d: windDelta(selfContext, s.t, s.twdRad)})),
        ...sim.reports.map((r) => ({t: r.t, d: toDelta('vessels.urn:mrn:imo:mmsi:' + r.boatId, r)}))
    ].sort((a, b) => a.t - b.t);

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

    for (const [id, name] of sim.names) {
        send({
            context: 'vessels.urn:mrn:imo:mmsi:' + id,
            updates: [{timestamp: new Date(now).toISOString(), values: [{path: '', value: {name}}]}]
        });
    }
    // The nav PC's next point (the finish) as RMB, the way Expedition would send it.
    const finish = sim.finish;
    if (finish) send(rmbDelta(selfContext, finish, now));
    let i = 0;
    for (; i < events.length && events[i].t <= now; i++) send(events[i].d);
    console.log(`sent ${i} history deltas up to now`);
    if (!args.user) console.log('nothing showing? with security on the server drops these: use --user');

    if (!args.live) {
        // Let the socket drain before closing.
        await new Promise((resolve) => setTimeout(resolve, 1000));
        ws.close();
        return;
    }
    console.log('live: sending in real time, Ctrl-C to stop');
    if (finish) setInterval(() => send(rmbDelta(selfContext, finish, Date.now())), 2000);
    for (; i < events.length; i++) {
        const wait = events[i].t - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        send(events[i].d);
    }
    ws.close();
}

/**
 * The log's sentences shifted so that the recorded time `at` (default: --hours after the
 * first sentence) is `now`: [{t, s}] with new times and sentences.
 */
function shiftLog(lines, {at, hours = 0, real = false}, now) {
    if (!lines.length) return {shiftMs: 0, out: []};
    // --real: the recorded times, up to at (default the end).
    if (real) return {shiftMs: 0, out: lines.filter((l) => at == null || l.t <= at)};
    const from = at ?? lines[0].t + hours * 3600e3;
    const shiftMs = Math.floor((now - from) / 1000) * 1000;
    return {shiftMs, out: lines.map((l) => ({t: l.t + shiftMs, s: retime(l.s, l.t, shiftMs)}))};
}

/**
 * --log0183: serve the log over TCP, the history once the server connects, then live.
 * `now` is the moment the log's `--at` maps to, and `onHistory` runs once the history is
 * sent (both for tracker-feed.js).
 */
async function playLog(args, now = Date.now(), {onHistory} = {}) {
    const lines = readLog(args.log0183);
    const line = (x) => (args.tags === false ? x.s : tagged(x.s, x.t)) + '\r\n';
    if (!lines.length) throw new Error(`no NMEA 0183 sentences in ${args.log0183}`);
    const {shiftMs, out} = shiftLog(
        lines,
        {at: args.at, hours: args.hoursSet ? args.hours : 0, real: !!args.real},
        now
    );
    const local = (t) => new Date(t).toLocaleString('en-AU', {hour12: false, timeZoneName: 'short'});
    console.log(`log: ${local(lines[0].t)} to ${local(lines.at(-1).t)}, ${lines.length} sentences`);
    if (args.real) {
        console.log(`at the recorded times, up to ${local(out.length ? out.at(-1).t : lines[0].t)}`);
    } else console.log(`recorded ${local(Date.now() - shiftMs)} is now`);
    // The race's tracker fixes from the boat's journal, on the log's clock, as a recorded
    // race file: its start (from the journal's race list) is the start to set.
    if (args.trackerFile) {
        const tracker = journalRace(args.journal, {start: args.start});
        if (args.start == null) args = {...args, start: Date.parse(tracker.race.start)};
        writeAtomic(args.trackerFile, JSON.stringify(shiftTracker(tracker, shiftMs)));
        console.log(
            `wrote ${args.trackerFile}: ${tracker.race.name}, ${tracker.boats.length} boats; pick it on the CYCA tab (refresh the race list)`
        );
    }
    // The start to set: the log cannot tell, so from --start or the journal (moved with the log).
    if (args.start != null) {
        const startT = args.start + shiftMs;
        console.log(startLine(startT, Math.round((Date.now() - startT) / 360e3) / 10));
    } else
        console.log(
            'race start: not known from a log; give its recorded start with --start (e.g. --start 2026-12-04T17:00+11:00) to be told the time to set on Setup, Course'
        );

    const clients = new Set();
    const server = net.createServer();
    const first = new Promise((resolve) => {
        server.on('connection', (c) => {
            c.on('error', () => {});
            c.on('close', () => clients.delete(c));
            clients.add(c);
            console.log(`server connected (${clients.size})`);
            resolve(c);
        });
    });
    await new Promise((resolve, reject) => server.listen(args.tcpPort, resolve).on('error', reject));
    console.log(
        `waiting on tcp port ${args.tcpPort}: data connection NMEA 0183, TCP client, 127.0.0.1:${args.tcpPort}`
    );
    const c = await first;

    // History to the first connection, as fast as it drains.
    let i = 0;
    const until = args.real ? Infinity : Date.now();
    for (; i < out.length && out[i].t <= until; i++) {
        if (!c.write(line(out[i]))) await new Promise((resolve) => c.once('drain', resolve));
    }
    console.log(`sent ${i} history sentences${args.real ? '' : ' up to now'}`);
    if (onHistory) await onHistory();
    if (!args.live) {
        c.end();
        server.close();
        return;
    }
    console.log('live: sending in real time, Ctrl-C to stop');
    let shown = Date.now();
    for (; i < out.length; i++) {
        const wait = out[i].t - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        for (const k of clients) k.write(line(out[i]));
        if (Date.now() - shown >= 60e3) {
            shown = Date.now();
            console.log(`at recorded ${local(out[i].t - shiftMs)}`);
        }
    }
    console.log('end of the log');
    for (const k of clients) k.end();
    server.close();
}

function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

/** The replayed start, for Setup, Course: in local time to the second, and as UTC. */
function startLine(startT, hours) {
    const local = new Date(startT).toLocaleString('en-AU', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZoneName: 'short'
    });
    return `race start to set on Setup, Course (${hours} h ago): ${local} (${new Date(startT).toISOString()})`;
}

/** Our own state: position, COG and SOG, and the heading where the recording has one. */
function ownDelta(context, s) {
    const d = toDelta(context, s);
    if (s.hdgRad != null) d.updates[0].values.push({path: 'navigation.headingTrue', value: s.hdgRad});
    return d;
}

if (require.main === module) {
    main().catch((e) => {
        console.error(e.message);
        process.exit(1);
    });
}

module.exports = {parseArgs, login, readPassword, ownDelta, startLine, shiftLog, playLog, parseTime};
