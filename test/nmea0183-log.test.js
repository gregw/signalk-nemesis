'use strict';
/*
 * live-feed.js --log0183: raw NMEA 0183 logs replayed as the boat's TCP feed, with times
 * shifted (test/sim/nmea0183-log.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {checksum, parseLine, retime, readLog, tagged} = require('./sim/nmea0183-log');
const {parseArgs, shiftLog, playLog} = require('./sim/live-feed');
const {lineToDelta} = require('./sim/nmea0183-deltas');
const {tmpdir} = require('./sim/tmpdir');

const FIXTURE = path.join(__dirname, 'data', 'kanreki-zeus-0183.log');
const valid = (s) => {
    const m = /^[$!]([^*]*)\*([0-9A-F]{2})$/.exec(s);
    return !!m && checksum(m[1]) === m[2];
};

test('checksums match the recorded sentences', () => {
    for (const {s} of readLog(FIXTURE)) assert.ok(valid(s), s);
});

test('parseLine takes only NMEA 0183 lines', () => {
    assert.deepEqual(parseLine('1796412600016;N;$IIHDG,182.1,,,12.6,E*1D'), {
        t: 1796412600016,
        s: '$IIHDG,182.1,,,12.6,E*1D'
    });
    assert.equal(parseLine('1796412600016;A;2026-12-04T19:30:00.016Z,2,127250,...'), null);
    assert.equal(parseLine(''), null);
    assert.equal(parseLine('junk'), null);
});

test('retime moves RMC time and date across midnight, keeps fractions, fixes the checksum', () => {
    const rmc = '$GPRMC,235959.50,A,3250.9504,S,15212.2767,E,6.1,191.6,041226,12.7,E,A';
    const s = retime(rmc + '*' + checksum(rmc.slice(1)), Date.parse('2026-12-04T23:59:59.900Z'), 2000);
    assert.ok(valid(s), s);
    assert.equal(s.split(',')[1], '000001.50');
    assert.equal(s.split(',')[9], '051226');
});

test('retime dates a time of day within 12 hours of the receive time', () => {
    // A GGA at 23:59:59 received just after midnight belongs to the day before.
    const gga = '$GPGGA,235959,3250.9495,S,15212.2769,E,1,11,0.54,-21,M,22.9,M,,';
    const s = retime(gga + '*' + checksum(gga.slice(1)), Date.parse('2026-12-05T00:00:00.400Z'), 86400e3);
    assert.equal(s.split(',')[1], '235959', 'a whole day later, same time of day');
    const ais = '!AIVDM,1,1,,,H7OiEQTT0000000F>Jjolq0`5220,0*65';
    assert.equal(retime(ais, 0, 5000), ais);
    const hdg = '$IIHDG,182.1,,,12.6,E*1D';
    assert.equal(retime(hdg, 0, 5000), hdg);
});

test('shifted sentences parse to the shifted times', () => {
    const lines = readLog(FIXTURE);
    const now = Date.parse('2026-12-07T01:23:45.678Z');
    const {shiftMs, out} = shiftLog(lines, {at: lines[0].t + 30e3}, now);
    assert.equal(shiftMs % 1000, 0, 'whole seconds');
    assert.ok(Math.abs(lines[0].t + 30e3 + shiftMs - now) < 1000, 'recorded at is now');
    for (let i = 0; i < lines.length; i++) {
        const a = lineToDelta(`${lines[i].t};N;${lines[i].s}`);
        const b = lineToDelta(`${out[i].t};N;${out[i].s}`);
        if (!a) continue;
        const ta = Date.parse(a.delta.updates[0].timestamp);
        const tb = Date.parse(b.delta.updates[0].timestamp);
        assert.equal(tb - ta, shiftMs, lines[i].s);
        assert.deepEqual(b.delta.updates[0].values, a.delta.updates[0].values);
    }
});

test('--log0183 options; --hours is counted from the log start only when given', () => {
    const a = parseArgs(['--log0183', 'x', '--at', '2026-12-05T05:00+11:00', '--tcp-port', '4000', '--live']);
    assert.equal(a.log0183, 'x');
    assert.equal(a.at, Date.parse('2026-12-04T18:00:00Z'));
    assert.equal(a.tcpPort, 4000);
    assert.equal(a.hoursSet, undefined);
    assert.equal(a.tags, true);
    assert.equal(parseArgs(['--no-tags']).tags, false);
    assert.equal(parseArgs(['--start', '2026-12-04T17:05+11:00']).start, Date.parse('2026-12-04T06:05:00Z'));
    assert.equal(parseArgs(['--hours', '2']).hoursSet, true);
    assert.throws(() => parseArgs(['--at', 'soon']), /not a time/);
    const lines = [{t: 1000, s: 'a'}];
    assert.equal(shiftLog(lines, {hours: 1}, 3601000 + 1000).shiftMs, 1000);
});

test('tagged puts the time in a tag block the server reads (c: epoch ms, checksummed)', () => {
    const s = tagged('$IIHDG,182.1,,,12.6,E*1D', 1796412600016);
    assert.equal(s, '\\c:1796412600016*' + checksum('c:1796412600016') + '\\$IIHDG,182.1,,,12.6,E*1D');
});

/** Plays a small log (all history) with playLog and returns the lines a client got. */
async function play(opts) {
    const dir = tmpdir();
    const file = path.join(dir, 'skserver-raw_test.log');
    const rec = Date.now() - 3 * 86400e3;
    const rmc = '$GPRMC,000000,A,3250.9504,S,15212.2767,E,6.1,191.6,041226,12.7,E,A';
    fs.writeFileSync(
        file,
        [
            `${rec};N;$IIHDG,182.1,,,12.6,E*1D`,
            `${rec + 1000};N;${rmc}*${checksum(rmc.slice(1))}`,
            `${rec + 2000};A;not 0183`,
            `${rec + 3000};N;!AIVDM,1,1,,,H7OiEQTT0000000F>Jjolq0\`5220,0*65`
        ].join('\n')
    );
    const at = rec + 3000 + 600e3;
    const port = 30000 + (process.pid % 20000) + (opts.tags === false ? 1 : 0) + (opts.port || 0);
    const done = playLog({log0183: dir, at, tcpPort: port, live: false, ...opts});
    let got = '';
    await new Promise((resolve, reject) => {
        const tryConnect = (n) => {
            const c = net.connect(port, '127.0.0.1');
            c.on('data', (d) => (got += d));
            c.on('end', resolve);
            c.on('error', (e) => (n > 0 ? setTimeout(() => tryConnect(n - 1), 50) : reject(e)));
        };
        tryConnect(40);
    });
    await done;
    return {rec, sent: got.trim().split('\r\n')};
}

test('playLog tags each sentence with its shifted time (the history keeps its times)', async () => {
    const before = Date.now();
    const {rec, sent} = await play({});
    assert.equal(sent.length, 3);
    const tag = sent.map((l) => /^\\c:(\d{13})\*[0-9A-F]{2}\\(.*)$/.exec(l));
    assert.ok(tag.every(Boolean), sent.join('\n'));
    const ts = tag.map((m) => Number(m[1]));
    assert.deepEqual([ts[1] - ts[0], ts[2] - ts[0]], [1000, 3000], 'recorded spacing kept');
    // The last recorded sentence was 10 minutes before --at, which became now.
    assert.ok(Math.abs(ts[2] - (before - 600e3)) < 2000, `last at ${new Date(ts[2]).toISOString()}`);
    assert.ok(rec < ts[0]);
    assert.equal(tag[0][2], '$IIHDG,182.1,,,12.6,E*1D');
    assert.ok(valid(tag[1][2]));
});

test('playLog prints the start to set on Setup, Course, or how to be told it', async (t) => {
    const logs = [];
    t.mock.method(console, 'log', (m) => logs.push(String(m)));
    const {rec} = await play({start: Date.now() - 3 * 86400e3 - 3600e3, port: 2});
    t.mock.restoreAll();
    const line = logs.find((m) => m.startsWith('race start'));
    assert.ok(line, logs.join('\n'));
    // Recorded: start an hour before the log, --at 10 min after its end: 1.2 h ago.
    assert.match(line, /^race start to set on Setup, Course \(1\.2 h ago\): /);
    assert.ok(rec);
    // --real: as recorded, three days and more ago.
    logs.length = 0;
    t.mock.method(console, 'log', (m) => logs.push(String(m)));
    const start = Date.now() - 3 * 86400e3 - 3600e3;
    await play({start, real: true, at: undefined, port: 4});
    // Without --start: says how to be told.
    await play({port: 5});
    t.mock.restoreAll();
    const starts = logs.filter((m) => m.startsWith('race start'));
    assert.equal(starts.length, 2, logs.join('\n'));
    assert.match(
        starts[0],
        new RegExp(
            `^race start to set on Setup, Course \\(7\\d(\\.\\d)? h ago\\): .*\\(${new Date(start).toISOString().replace(/\./g, '\\.')}\\)$`
        )
    );
    assert.match(starts[1], /^race start: not known from a log; give its recorded start with --start/);
});

test('playLog --no-tags serves the history as recorded, shifted to now', async () => {
    const {sent} = await play({tags: false});
    assert.equal(sent.length, 3);
    assert.equal(sent[0], '$IIHDG,182.1,,,12.6,E*1D');
    assert.ok(valid(sent[1]), sent[1]);
    assert.notEqual(sent[1].split(',')[9], '041226', 'RMC date moved');
    assert.ok(sent[2].startsWith('!AIVDM'));
});

test('--real: the recorded times and fields, up to --at, all at once; not with --live or --no-tags', async () => {
    assert.equal(parseArgs(['--real']).real, true);
    assert.throws(() => parseArgs(['--real', '--live']), /not with --live/);
    assert.throws(() => parseArgs(['--real', '--no-tags']), /tag blocks/);
    const lines = [
        {t: 1000, s: 'a'},
        {t: 2000, s: 'b'},
        {t: 3000, s: 'c'}
    ];
    assert.deepEqual(shiftLog(lines, {real: true}, 9e12), {shiftMs: 0, out: lines});
    assert.deepEqual(shiftLog(lines, {real: true, at: 2000}, 9e12).out, lines.slice(0, 2));

    const {rec, sent} = await play({real: true, at: undefined, port: 3});
    assert.equal(sent.length, 3);
    const tag = sent.map((l) => /^\\c:(\d{13})\*[0-9A-F]{2}\\(.*)$/.exec(l));
    assert.deepEqual(
        tag.map((m) => Number(m[1])),
        [rec, rec + 1000, rec + 3000],
        'the recorded times'
    );
    const rmc = '$GPRMC,000000,A,3250.9504,S,15212.2767,E,6.1,191.6,041226,12.7,E,A';
    assert.equal(tag[1][2], `${rmc}*${checksum(rmc.slice(1))}`, 'RMC unchanged');
    // The parser dates GGA and GLL from the tag time (nmea0183-signalk 3.22.2
    // dist/lib/timestampFromTimeOfDay.js, hooks/GGA.js: tags.timestamp), so recorded
    // dates are kept.
});
