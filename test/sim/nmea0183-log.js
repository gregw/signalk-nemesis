'use strict';
/*
 * Raw NMEA 0183 from signalk-server raw logs ("<ms>;N;<sentence>" per line, the
 * skserver-raw_*.log files a server writes with logging on), for replaying as the boat's
 * TCP feed (live-feed.js --log0183).
 *
 * Replayed times are shifted: the line times, and the time (and date) fields of RMC, GGA,
 * GLL and ZDA, whose checksums are recomputed, so the server's parser (which stamps those
 * sentences with their own time) sees them at the shifted time. Other sentences, AIS
 * included, are unchanged. The shift should be whole seconds, as the time fields are.
 * Sentences without a time (AIS, VTG, HDG, wind) are stamped by the server on arrival, so
 * a replayed history would all land at about now: tagged() gives each its time.
 */
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 86400e3;
const TIME_FIELD = {RMC: 1, GGA: 1, GLL: 5, ZDA: 1};
const pad = (n) => String(n).padStart(2, '0');

/** NMEA checksum of the text between the '$' or '!' and the '*', as two hex digits. */
function checksum(body) {
    let c = 0;
    for (let i = 0; i < body.length; i++) c ^= body.charCodeAt(i);
    return c.toString(16).toUpperCase().padStart(2, '0');
}

/** "<ms>;N;<sentence>" -> {t, s}; null for other kinds of line, blank lines and junk. */
function parseLine(line) {
    const a = line.indexOf(';');
    const b = line.indexOf(';', a + 1);
    if (a < 0 || b < 0 || line.slice(a + 1, b) !== 'N') return null;
    const t = Number(line.slice(0, a));
    const s = line.slice(b + 1).trim();
    return Number.isFinite(t) && /^[$!]/.test(s) ? {t, s} : null;
}

/**
 * The sentence with its time (and date) fields moved by shiftMs. The sentence's own time
 * of day is dated within 12 hours of lineMs, its receive time. Sentences without a time
 * field, or with it empty, come back unchanged.
 */
function retime(sentence, lineMs, shiftMs) {
    const m = /^\$([^*]*)\*/.exec(sentence);
    if (!m) return sentence;
    const p = m[1].split(',');
    const type = p[0].slice(2);
    const k = TIME_FIELD[type];
    if (k === undefined || !/^\d{6}/.test(p[k] || '')) return sentence;
    const tf = p[k];
    const tod = ((+tf.slice(0, 2) * 60 + +tf.slice(2, 4)) * 60 + +tf.slice(4, 6)) * 1000;
    const d = new Date(tod - Math.round((tod - lineMs) / DAY_MS) * DAY_MS + shiftMs);
    p[k] = pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + tf.slice(6);
    if (type === 'RMC' && p[9]) p[9] = pad(d.getUTCDate()) + pad(d.getUTCMonth() + 1) + pad(d.getUTCFullYear() % 100);
    if (type === 'ZDA') {
        p[2] = pad(d.getUTCDate());
        p[3] = pad(d.getUTCMonth() + 1);
        p[4] = String(d.getUTCFullYear());
    }
    const body = p.join(',');
    return '$' + body + '*' + checksum(body);
}

/**
 * The sentence behind an NMEA 0183 tag block giving its time, \c:<epoch ms>*hh\, which the
 * server's parser takes as the sentence's timestamp in place of its arrival
 * (nmea0183-signalk 3.22.2 lib/getTagBlock.js: 13 digits are ms). No s: tag, so the
 * $source stays as it was.
 */
function tagged(sentence, t) {
    const c = 'c:' + Math.round(t);
    return '\\' + c + '*' + checksum(c) + '\\' + sentence;
}

/** The sentences of the given files (a folder: its skserver-raw_*.log files), in time order. */
function readLog(inputs) {
    const files = [];
    for (const f of [].concat(inputs)) {
        if (fs.statSync(f).isDirectory()) {
            for (const n of fs.readdirSync(f).sort()) {
                if (/^skserver-raw_.*\.log$/.test(n)) files.push(path.join(f, n));
            }
        } else files.push(f);
    }
    const out = [];
    for (const f of files) {
        for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
            const r = parseLine(line);
            if (r) out.push(r);
        }
    }
    return out.sort((a, b) => a.t - b.t);
}

module.exports = {checksum, parseLine, retime, readLog, tagged};
