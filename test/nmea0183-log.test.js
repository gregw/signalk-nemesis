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
const {checksum, parseLine, retime, readLog} = require('./sim/nmea0183-log');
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
    assert.equal(parseArgs(['--hours', '2']).hoursSet, true);
    assert.throws(() => parseArgs(['--at', 'soon']), /not a time/);
    const lines = [{t: 1000, s: 'a'}];
    assert.equal(shiftLog(lines, {hours: 1}, 3601000 + 1000).shiftMs, 1000);
});

test('playLog serves the history to the server that connects, shifted to now', async () => {
    const dir = tmpdir();
    const file = path.join(dir, 'skserver-raw_test.log');
    const now = Date.now();
    // Three recorded sentences, the last 10 minutes ago: all history.
    const rec = now - 3 * 86400e3;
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
    const port = 30000 + (process.pid % 20000);
    const done = playLog({log0183: dir, at: rec + 3000 + 600e3, tcpPort: port, live: false});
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
    const sent = got.trim().split('\r\n');
    assert.equal(sent.length, 3);
    assert.equal(sent[0], '$IIHDG,182.1,,,12.6,E*1D');
    assert.ok(valid(sent[1]), sent[1]);
    assert.notEqual(sent[1].split(',')[9], '041226', 'RMC date moved');
    assert.ok(sent[2].startsWith('!AIVDM'));
});
