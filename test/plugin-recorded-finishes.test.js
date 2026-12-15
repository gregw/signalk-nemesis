'use strict';
/*
 * A recorded race replayed on today's clock takes its feed race's official finish times
 * moved by the same shift, so a boat finishes when it did in the race, not days ago.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {replayTo} = require('./sim/replay');
const {recordedId} = require('../lib/recorded-race');
const {tmpdir} = require('./sim/tmpdir');

const API = '/signalk/v1/api/nemesis';
const RACE_ID = recordedId('tollgate');
const H = 3600e3;

/** Race 198 as the feed gives it: start 17:00 AEDT, Kanreki in 1 h, 19066 in 4 h (local times). */
function feed() {
    const detail = {
        raceId: 198,
        timeZone: 'Australia/Sydney',
        startDateTime: '2026-10-16T17:00:00',
        startDateUtc: '2026-10-16T06:00:00',
        categories: [{id: 1, name: 'Line Honours', type: 'Line Honours', isDefault: true, divisions: ['']}]
    };
    const row = (raceEntryId, nameRace, elapsedTime) => ({
        raceEntryId,
        nameRace,
        status: 'Finished',
        isFinished: true,
        elapsedTime
    });
    const results = [row(19073, 'Kanreki', '2026-10-16T18:00:00'), row(19066, 'Later', '2026-10-16T21:00:00')];
    const calls = [];
    const fetch = async (url) => {
        calls.push(url);
        const body = url.endsWith('/races/198')
            ? detail
            : url.endsWith('/races/198/categories/1/results/at/live')
              ? results
              : null;
        return body
            ? {ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body)}
            : {ok: false, status: 404, json: async () => ({}), text: async () => ''};
    };
    fetch.calls = calls;
    return fetch;
}

test('a recorded race: official finishes move with the replay, so only those before now count', async (t) => {
    const dataDir = tmpdir();
    fs.writeFileSync(path.join(dataDir, 'cyca-state.json'), JSON.stringify({version: 1, raceId: RACE_ID, links: {}}));
    const fetch = feed();
    // 2 h after the start is now.
    const {app, plugin, shiftMs} = await replayTo(2, {
        race: 'tollgate2026',
        recorded: 'tollgate',
        dataDir,
        selfName: 'Kanreki',
        fetch
    });
    t.after(() => plugin.stop());
    let snap;
    for (let i = 0; i < 150; i++) {
        snap = (await app.call('GET', API + '/snapshot')).body;
        if (snap.ownFinishT != null && snap.boats.some((b) => b.id === 'cyca:19066')) break;
        await sleep(20);
    }
    assert.ok(
        fetch.calls.some((u) => u.endsWith('/races/198')),
        fetch.calls.join('\n')
    );
    const start = Date.parse('2026-10-16T06:00:00Z') + shiftMs;
    assert.equal(snap.ownFinishT, start + H, 'ours: 1 h after the replayed start');
    const later = snap.boats.find((b) => b.id === 'cyca:19066');
    assert.ok(later, 'the boat is in the snapshot');
    assert.equal(later.finishT, undefined, 'finishes 4 h in: not yet, 2 h in');
});
