'use strict';
/*
 * Our own state from NMEA 0183, as Kanreki's Zeus sent it in the 2026 Cabbage Tree race
 * (test/data/kanreki-zeus-0183.log, 60 s from 06:30 AEDT 5 Dec, position, COG, SOG and
 * heading sentences only). Each sentence is its own update with its own timestamp, and
 * heading comes at about 10 Hz; grouping by timestamp stored position-only samples.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {OwnAdapter} = require('../lib/ais-adapter');
const {OwnState} = require('../lib/own-state');
const {fakeApp} = require('./sim/fake-app');
const {logToDeltas} = require('./sim/nmea0183-deltas');

const LOG = fs.readFileSync(path.join(__dirname, 'data', 'kanreki-zeus-0183.log'), 'utf8');

/** Replays deltas at their receive times with mocked timers; returns the samples. */
function replay(t, deltas, opts) {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: deltas[0].rx});
    const app = fakeApp({dataDir: null});
    const samples = [];
    const adapter = new OwnAdapter(app, (s) => samples.push(s), opts);
    adapter.start();
    let now = deltas[0].rx;
    for (const {rx, delta} of deltas) {
        if (rx > now) t.mock.timers.tick(rx - now);
        now = Math.max(now, rx);
        app.deliver({...delta, context: app.selfContext});
    }
    t.mock.timers.tick(1000);
    adapter.stop();
    return samples;
}

test('Zeus 0183: every own sample has COG and SOG', (t) => {
    const all = replay(t, logToDeltas(LOG));
    // Before the first RMC or VTG, COG and SOG are genuinely unknown.
    const samples = all.slice(all.findIndex((s) => s.cogRad != null));
    assert.ok(samples.length >= 59, `samples ${samples.length}`);
    assert.ok(all.length - samples.length <= 2, 'only the first fix or two before any COG');
    const bare = samples.filter((s) => s.cogRad == null || s.sogMs == null);
    assert.equal(bare.length, 0, `${bare.length} of ${samples.length} samples without COG/SOG`);
    assert.ok(
        samples.every((s) => Number.isFinite(s.headingRad)),
        'heading (10 Hz) on every sample'
    );
});

test('Zeus 0183: at most two samples per position time (GGA, then RMC)', (t) => {
    const samples = replay(t, logToDeltas(LOG));
    const per = new Map();
    for (const s of samples) per.set(s.t, (per.get(s.t) || 0) + 1);
    assert.ok(per.size >= 59 && per.size <= 61, `times ${per.size}`);
    assert.ok(Math.max(...per.values()) <= 2, `max per time ${Math.max(...per.values())}`);
});

test('Zeus 0183: stored own state is one complete sample per second', (t) => {
    const own = new OwnState({minIntervalMs: 1000});
    for (const s of replay(t, logToDeltas(LOG))) own.add(s);
    const all = own.between(-Infinity, Infinity);
    assert.ok(all.length >= 59 && all.length <= 61, `stored ${all.length}`);
    for (let i = 1; i < all.length; i++) assert.ok(all[i].t > all[i - 1].t, 'strictly increasing');
    assert.ok(all.every((s) => Number.isFinite(s.cogRad) && Number.isFinite(s.sogMs)));
});

test('Zeus 0183: at no moment is our latest state missing COG', (t) => {
    // What the snapshot shows: own.at(now), polled at any time.
    const deltas = logToDeltas(LOG);
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: deltas[0].rx});
    const app = fakeApp({dataDir: null});
    const own = new OwnState({minIntervalMs: 1000});
    const adapter = new OwnAdapter(app, (s) => own.add(s));
    adapter.start();
    let now = deltas[0].rx;
    let checks = 0;
    let missing = 0;
    let seenCog = false;
    for (const {rx, delta} of deltas) {
        if (rx > now) t.mock.timers.tick(rx - now);
        now = Math.max(now, rx);
        app.deliver({...delta, context: app.selfContext});
        const s = own.latest();
        seenCog = seenCog || (s && s.cogRad != null);
        if (s && seenCog) {
            checks++;
            if (s.cogRad == null) missing++;
        }
    }
    adapter.stop();
    assert.ok(checks > 800, `checks ${checks}`);
    assert.equal(missing, 0, `latest without COG at ${missing} of ${checks} moments`);
});

/** Adapter on a fake app with mocked timers; push(path, value, ts) delivers one update. */
function rig(t, opts) {
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-04T19:30:00Z')});
    const app = fakeApp({dataDir: null});
    const samples = [];
    const adapter = new OwnAdapter(app, (s) => samples.push(s), opts);
    adapter.start();
    const push = (values, ts = new Date().toISOString()) =>
        app.deliver({context: app.selfContext, updates: [{timestamp: ts, values}]});
    return {samples, adapter, push, tick: (ms) => t.mock.timers.tick(ms)};
}
const POS = {path: 'navigation.position', value: {latitude: -32.85, longitude: 152.2}};
const COG = (v) => ({path: 'navigation.courseOverGroundTrue', value: v});
const SOG = (v) => ({path: 'navigation.speedOverGround', value: v});

test('a sample is stamped with its position time and includes its own update', (t) => {
    const {samples, push, tick} = rig(t);
    push([POS, COG(3.3), SOG(3.1)], '2026-12-04T19:29:59.000Z'); // GPS time, behind the clock
    tick(100);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].t, Date.parse('2026-12-04T19:29:59.000Z'));
    assert.equal(samples[0].cogRad, 3.3);
    assert.equal(samples[0].sogMs, 3.1);
    assert.equal(samples[0].headingRad, null);
});

test('COG and SOG older than freshMs are not used', (t) => {
    const {samples, push, tick} = rig(t, {freshMs: 5000});
    push([COG(1), SOG(2)]);
    tick(4000);
    push([POS]);
    tick(2000);
    push([POS]);
    tick(100);
    assert.equal(samples.length, 2);
    assert.equal(samples[0].cogRad, 1, 'fresh at 4 s');
    assert.equal(samples[1].cogRad, null, 'stale at 6 s');
    assert.equal(samples[1].sogMs, null);
});

test('an invalid fix (null values) makes COG and SOG unknown, and no position no sample', (t) => {
    const {samples, push, tick} = rig(t);
    push([POS, COG(1), SOG(2)]);
    tick(100);
    push([COG(null), SOG(null)]);
    push([POS]);
    tick(100);
    push([{path: 'navigation.position', value: null}]);
    tick(100);
    assert.equal(samples.length, 2);
    assert.equal(samples[1].cogRad, null);
    assert.equal(samples[1].sogMs, null);
});

test('stop flushes a pending sample and unsubscribes', (t) => {
    const {samples, push, adapter} = rig(t);
    push([POS, COG(1)]);
    adapter.stop();
    assert.equal(samples.length, 1);
    assert.equal(adapter.app.subscriptionCount(), 0);
});

test('a burst (replay) gives one sample per position time, each with its own COG', (t) => {
    const {samples, push, tick} = rig(t);
    for (let i = 0; i < 5; i++) push([POS, COG(i), SOG(2)], new Date(Date.UTC(2026, 11, 4, 19, 0, i)).toISOString());
    tick(100);
    assert.deepEqual(
        samples.map((s) => s.cogRad),
        [0, 1, 2, 3, 4]
    );
});
