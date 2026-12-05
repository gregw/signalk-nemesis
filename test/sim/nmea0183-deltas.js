'use strict';
/*
 * Turns a signalk-server raw log of NMEA 0183 ("<ms>;N;<sentence>" per line) into the
 * deltas the server would make from it, for the own vessel paths the plugin subscribes to.
 *
 * Only RMC, GGA, GLL, VTG and HDG, and only the fields and timestamps that matter here.
 * Timestamps follow @signalk/nmea0183-signalk 3.22.2 (the parser in signalk-server 2.38.0,
 * checked in dist/hooks/*.js and dist/lib/timestampFromTimeOfDay.js):
 *   RMC: the sentence's time and date;
 *   GGA, GLL: the sentence's time of day, dated within 12 hours of the receive time;
 *   VTG, HDG: the receive time. HDG gives headingTrue when the sentence has a variation.
 * Here the receive time is the log line's time. Values are SI.
 */

const KN = 1852 / 3600;
const DAY_MS = 86400e3;
const rad = (deg) => (deg * Math.PI) / 180;
const num = (s) => (s === '' || s == null ? null : Number(s));

function latLon(lat, ns, lon, ew) {
    if (!lat || !lon) return null;
    const la = Number(lat.slice(0, 2)) + Number(lat.slice(2)) / 60;
    const lo = Number(lon.slice(0, 3)) + Number(lon.slice(3)) / 60;
    return {latitude: ns === 'S' ? -la : la, longitude: ew === 'W' ? -lo : lo};
}

function timeOfDayMs(hhmmss) {
    return ((Number(hhmmss.slice(0, 2)) * 60 + Number(hhmmss.slice(2, 4))) * 60 + Number(hhmmss.slice(4, 6))) * 1000;
}

/** Time of day dated within 12 hours of the reference (timestampFromTimeOfDay). */
function nearDay(hhmmss, refMs) {
    const tod = timeOfDayMs(hhmmss);
    return tod - Math.round((tod - refMs) / DAY_MS) * DAY_MS;
}

/** One log line -> a delta for `context`, or null. */
function lineToDelta(line, context = 'vessels.self') {
    const [ms, , sentence] = line.split(';');
    if (!sentence) return null;
    const rx = Number(ms);
    const p = sentence.split('*')[0].split(',');
    const type = p[0].slice(3);
    let t;
    let values;
    if (type === 'RMC') {
        const [d, mo, y] = [p[9].slice(0, 2), p[9].slice(2, 4), p[9].slice(4, 6)];
        t = Date.UTC(2000 + Number(y), Number(mo) - 1, Number(d)) + timeOfDayMs(p[1]);
        const ok = p[2] === 'A';
        values = [
            {path: 'navigation.position', value: ok ? latLon(p[3], p[4], p[5], p[6]) : null},
            {path: 'navigation.courseOverGroundTrue', value: ok && num(p[8]) != null ? rad(num(p[8])) : null},
            {path: 'navigation.speedOverGround', value: ok && num(p[7]) != null ? num(p[7]) * KN : null}
        ];
    } else if (type === 'GGA') {
        t = nearDay(p[1], rx);
        values = [{path: 'navigation.position', value: latLon(p[2], p[3], p[4], p[5])}];
    } else if (type === 'GLL') {
        t = nearDay(p[5], rx);
        values = [{path: 'navigation.position', value: latLon(p[1], p[2], p[3], p[4])}];
    } else if (type === 'VTG') {
        t = rx;
        values = [];
        if (num(p[1]) != null) values.push({path: 'navigation.courseOverGroundTrue', value: rad(num(p[1]))});
        if (num(p[7]) != null) values.push({path: 'navigation.speedOverGround', value: (num(p[7]) * 1000) / 3600});
    } else if (type === 'HDG') {
        t = rx;
        const hdg = num(p[1]);
        const dev = num(p[2]) == null ? 0 : num(p[2]) * (p[3] === 'W' ? -1 : 1);
        const vari = num(p[4]) == null ? null : num(p[4]) * (p[5] === 'W' ? -1 : 1);
        if (hdg == null || vari == null) return null;
        values = [{path: 'navigation.headingTrue', value: rad(hdg + dev + vari)}];
    } else return null;
    if (!values.length) return null;
    return {rx, delta: {context, updates: [{timestamp: new Date(t).toISOString(), values}]}};
}

/** Every line of a log -> [{rx, delta}], in log order. */
function logToDeltas(text, context) {
    return text
        .split('\n')
        .map((l) => lineToDelta(l, context))
        .filter(Boolean);
}

module.exports = {logToDeltas, lineToDelta};
