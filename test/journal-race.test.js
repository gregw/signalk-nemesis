'use strict';
/*
 * journal-race.js: a boat's journalled CYCA fixes as a recorded race file, and
 * live-feed.js --log0183 --journal --tracker-file writing it on the log's clock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {journalRace} = require('./sim/journal-race');
const {shiftTracker} = require('./sim/races');
const {parseArgs, playLog} = require('./sim/live-feed');
const {parseRecorded} = require('../lib/recorded-race');
const {tmpdir} = require('./sim/tmpdir');

const START = Date.parse('2026-12-04T06:00:00Z');
const T0 = START + 3600e3;
const fix = (id, t, lat, lon, extra = {}) => ({
    k: 'r',
    boatId: id,
    src: 'cyca',
    t,
    lat,
    lon,
    cogRad: Math.PI / 2,
    sogMs: (1852 / 3600) * 6.5,
    us: null,
    ...extra
});

function dataDir({list = true} = {}) {
    const dir = tmpdir();
    fs.mkdirSync(path.join(dir, 'journal'));
    const lines = [
        {k: 'n', id: 'cyca:19154', name: 'Min River'},
        {k: 'n', id: 'cyca:19374', name: 'Kanreki'},
        fix('cyca:19154', START, -33.86, 151.25, {sogMs: null, cogRad: 0}), // pre-start placeholder
        fix('cyca:19154', T0, -33.5, 151.5),
        fix('cyca:19154', T0, -33.5, 151.5), // again after a restart
        fix('cyca:19154', T0 + 600e3, -33.45, 151.55),
        fix('cyca:19374', T0, -33.4, 151.6, {sogMs: null}),
        {k: 'r', boatId: '503000001', src: 'ais', t: T0, lat: -33, lon: 151}
    ];
    fs.writeFileSync(path.join(dir, 'journal', 'seg-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    fs.writeFileSync(path.join(dir, 'cyca-state.json'), JSON.stringify({version: 1, raceId: 196, links: {}}));
    if (list)
        fs.writeFileSync(
            path.join(dir, 'cyca-races.json'),
            JSON.stringify([
                {raceId: 195, name: 'Other', startT: 1, timeZone: 'UTC'},
                {raceId: 196, name: 'Cabbage Tree Island Race', startT: START, timeZone: 'Australia/Sydney'}
            ])
        );
    return dir;
}

test('journalRace: the race from the race list, one sample per boat and slot, kn and deg', () => {
    const r = journalRace(dataDir());
    assert.deepEqual(r.race, {
        id: 196,
        name: 'Cabbage Tree Island Race',
        start: '2026-12-04T06:00:00.000Z',
        timeZone: 'Australia/Sydney'
    });
    assert.deepEqual(
        r.boats.map((b) => [b.id, b.name, b.samples.length]),
        [
            [19154, 'Min River', 2],
            [19374, 'Kanreki', 1]
        ]
    );
    assert.deepEqual(r.boats[0].samples[0], [new Date(T0).toISOString(), -33.5, 151.5, 6.5, 90]);
    assert.equal(r.boats[1].samples[0][3], null, 'no SOG stays unknown');
    // As the plugin reads it.
    const p = parseRecorded(r);
    assert.equal(p.feedRaceId, 196);
    assert.equal(p.startT, START);
    assert.equal(p.boats[0].samples[1].t, T0 + 600e3);
});

test('journalRace: without a race list, the start given, else an error', () => {
    const r = journalRace(dataDir({list: false}), {start: START + 300e3, name: 'X'});
    assert.equal(r.race.start, new Date(START + 300e3).toISOString());
    assert.equal(r.race.id, 196, 'the journal race id');
    assert.equal(r.race.name, 'X');
    assert.throws(() => journalRace(dataDir({list: false})), /race start unknown/);
});

test('live-feed --journal goes with --log0183, and --tracker-file there needs it', () => {
    assert.equal(parseArgs(['--log0183', 'l', '--journal', 'j', '--tracker-file', 'f']).journal, 'j');
    assert.throws(() => parseArgs(['--journal', 'j']), /--journal goes with --log0183/);
    assert.throws(() => parseArgs(['--log0183', 'l', '--tracker-file', 'f']), /needs --journal/);
});

test('playLog writes the recorded race on the log clock and prints its start', async (t) => {
    const dir = tmpdir();
    const rec = T0 + 3600e3; // the log: two sentences, two hours into the race
    fs.writeFileSync(
        path.join(dir, 'skserver-raw_test.log'),
        [`${rec};N;$IIHDG,182.1,,,12.6,E*1D`, `${rec + 1000};N;$IIHDG,182.1,,,12.6,E*1D`].join('\n')
    );
    const file = path.join(dir, 'recorded-race-cabbage.json');
    const port = 30000 + (process.pid % 20000) + 7;
    const logs = [];
    t.mock.method(console, 'log', (m) => logs.push(String(m)));
    const now = Date.now();
    const done = playLog(
        {log0183: dir, at: rec + 1000, tcpPort: port, live: false, journal: dataDir(), trackerFile: file, tags: true},
        now
    );
    await new Promise((resolve, reject) => {
        const go = (n) => {
            const c = net.connect(port, '127.0.0.1');
            c.on('data', () => {});
            c.on('end', resolve);
            c.on('error', (e) => (n > 0 ? setTimeout(() => go(n - 1), 50) : reject(e)));
        };
        go(40);
    });
    await done;
    t.mock.restoreAll();
    const shifted = JSON.parse(fs.readFileSync(file, 'utf8'));
    const shiftMs = Date.parse(shifted.race.start) - START;
    // --at (the log's last sentence) became now, to the whole second.
    assert.ok(Math.abs(rec + 1000 + shiftMs - now) < 1000, `shift ${shiftMs}`);
    assert.deepEqual(shifted, shiftTracker(journalRace(dataDir()), shiftMs));
    const line = logs.find((m) => m.startsWith('race start'));
    assert.match(line, /^race start to set on Setup, Course \(2 h ago\): .*\(/);
    assert.ok(line.endsWith(`(${shifted.race.start})`), line);
    assert.ok(
        logs.some((m) => m.startsWith(`wrote ${file}: Cabbage Tree Island Race, 2 boats`)),
        logs.join('\n')
    );
});
