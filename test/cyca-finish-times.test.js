'use strict';
/* lib/cyca-finish-times.js: official finish times from the CYCA results (race 196, trimmed). */
const test = require('node:test');
const assert = require('node:assert/strict');
const {fetchFinishTimes, parseFinishes, localOffsetMs} = require('../lib/cyca-finish-times');
const data = require('./data/cyca/finishes-196.json');

test('elapsedTime is the finish as local race time; to UTC by the race start', () => {
    assert.equal(localOffsetMs(data.race), 11 * 3600e3, 'AEDT');
    const fs = parseFinishes(data.results, 11 * 3600e3, Date.parse(data.race.startDateUtc + 'Z'));
    const byName = Object.fromEntries(fs.map((f) => [f.name, f.t]));
    assert.equal(byName.Kanreki, Date.parse('2026-12-05T17:20:08+11:00'));
    assert.equal(byName['Tribeca LOYAL'], Date.parse('2026-12-05T11:11:59+11:00'));
    assert.ok(
        !fs.some((f) => /retired/i.test(String(data.results.find((r) => r.raceEntryId === f.entryId).status))),
        'only finished entries'
    );
    assert.equal(fs.length, data.results.filter((r) => r.isFinished).length);
});

test('fetched from the race detail and its default category, never throwing', async () => {
    const fetch = async (url) => {
        const body = url.endsWith('/races/196')
            ? data.race
            : url.includes('/categories/1134/results/at/live')
              ? data.results
              : null;
        return body
            ? {ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body)}
            : {ok: false, status: 404, json: async () => ({}), text: async () => ''};
    };
    const r = await fetchFinishTimes({fetch, raceId: 196});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.finishes.some((f) => f.name === 'Kanreki'));
    const bad = await fetchFinishTimes({fetch, raceId: 999});
    assert.equal(bad.ok, false);
});
