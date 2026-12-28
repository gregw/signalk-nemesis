'use strict';
/*
 * The course in the plugin: seeded from the old waypointNames config, then set over
 * PUT (marks, or a route imported), resolved against the waypoint resources, in the
 * snapshot, and kept across a restart.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {replayTo} = require('./sim/replay');
const {PUT_PATHS} = require('../index');
const createPlugin = require('../index');
const {fakeApp} = require('./sim/fake-app');
const {tmpdir} = require('./sim/tmpdir');

const API = '/signalk/v1/api/nemesis';
const point = (name, lat, lon) => ({
    name,
    feature: {type: 'Feature', geometry: {type: 'Point', coordinates: [lon, lat]}}
});
const RESOURCES = {
    waypoints: {
        'u-j': point('Jervis', -35.074, 150.8508),
        'u-t': point('Tollgate', -35.7451, 150.2626),
        'u-n': point('NorthHead', -33.8288, 151.304)
    },
    routes: {
        'r-1': {
            name: 'Tollgate Islands',
            feature: {
                type: 'Feature',
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [150.8508, -35.074],
                        [150.2626, -35.7451],
                        [150.8508, -35.074],
                        [151.31, -33.83]
                    ]
                },
                properties: {
                    coordinatesMeta: [
                        {href: '/resources/waypoints/u-j'},
                        {href: '/resources/waypoints/u-t'},
                        {href: '/resources/waypoints/u-j'},
                        {name: 'Finish'}
                    ]
                }
            }
        }
    }
};

test('next mark set by hand: checked, in the snapshot and tracks, kept over a restart, cleared with the course', async (t) => {
    const dataDir = tmpdir();
    const {app, plugin} = await replayTo(1, {
        dataDir,
        resources: JSON.parse(JSON.stringify(RESOURCES)),
        config: {waypointNames: ['Tollgate', 'Missing', 'NorthHead', 'Jervis']}
    });
    t.after(() => plugin.stop());
    await sleep(50);
    const snapshot = async (a = app) => (await a.call('GET', API + '/snapshot')).body;
    const put = async (v) => (await app.put(PUT_PATHS.setNextMark, v)).status;
    let s = await snapshot();
    assert.deepEqual(s.nextMarks, {});
    const b = s.boats.find((x) => x.latest);
    assert.equal(await put({id: b.id}), 400);
    assert.equal(await put({id: b.id, mark: 9}), 400);
    assert.equal(await put({id: b.id, mark: 1}), 400, 'a mark not found');
    assert.equal(await put({id: 'nobody', mark: 0}), 404);
    assert.equal(await put({id: b.id, mark: 2, name: 'Jervis'}), 409, 'the course changed meanwhile');

    // Index 2 of the course is index 1 of the marks found.
    const markOf = async () => {
        const r = (await app.call('GET', API + '/tracks', {query: {periodS: '7200'}})).body;
        return r.boats[b.id].at(-1).mk;
    };
    for (const [mark, name, k] of [
        [3, 'Jervis', 2],
        [2, 'NorthHead', 1],
        [0, 'Tollgate', 0]
    ]) {
        assert.equal(await put({id: b.id, mark, name}), 200);
        s = await snapshot();
        assert.deepEqual(s.nextMarks[b.id], {mark, t: b.latest.t, on: true});
        assert.equal(await markOf(), k, name);
    }
    assert.equal(await put({id: 'self', mark: 0}), 200, 'ours too');
    plugin.stop();

    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'course.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved.next).sort(), [b.id, 'self'].sort());
    const {CourseStore} = require('../lib/course');
    const c = new CourseStore(dataDir, []);
    assert.equal(c.next.get(b.id).mark, 0, 'kept over a restart');
    await c.set(c.marks);
    assert.equal(c.next.size, 2, 'the same course keeps them');
    await c.setNext('self', null);
    assert.equal(c.next.size, 1);
    await c.set(c.marks.slice(0, 2));
    assert.equal(c.next.size, 0, 'another course clears them');
    assert.throws(() => c.setNext('x', 7, 1), RangeError);
});

test('course: seeded from config, set by PUT, a route imported, in the snapshot, kept across a restart', async (t) => {
    const dataDir = tmpdir();
    const {app, plugin} = await replayTo(1, {
        dataDir,
        resources: JSON.parse(JSON.stringify(RESOURCES)),
        config: {waypointNames: ['Tollgate', 'Missing', 'NorthHead']}
    });
    t.after(() => plugin.stop());
    await sleep(50); // the first waypoint resources read

    let c = (await app.call('GET', API + '/course')).body;
    assert.equal(c.seeded, true);
    assert.deepEqual(
        c.marks.map((m) => [m.name, m.found]),
        [
            ['Tollgate', true],
            ['Missing', false],
            ['NorthHead', true]
        ]
    );
    const wps = (await app.call('GET', API + '/course/waypoints')).body;
    assert.deepEqual(
        wps.map((w) => w.name),
        ['Jervis', 'NorthHead', 'Tollgate']
    );
    assert.deepEqual((await app.call('GET', API + '/course/routes')).body, [
        {id: 'r-1', name: 'Tollgate Islands', points: 4}
    ]);

    // Set: Jervis twice, by waypoint id.
    const j = wps.find((w) => w.name === 'Jervis');
    const marks = [j, wps.find((w) => w.name === 'Tollgate'), j].map((w) => ({
        name: w.name,
        waypointId: w.id,
        lat: w.lat,
        lon: w.lon
    }));
    assert.equal((await app.put(PUT_PATHS.setCourse, {marks: 'no'})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setCourse, {marks: [{}]})).status, 400);
    assert.equal((await app.put(PUT_PATHS.setCourse, {marks})).status, 200);
    c = (await app.call('GET', API + '/course')).body;
    assert.equal(c.seeded, false);
    assert.deepEqual(
        c.marks.map((m) => m.name),
        ['Jervis', 'Tollgate', 'Jervis']
    );

    // A waypoint moved in the chart app: the mark follows it.
    app.resources.waypoints['u-t'] = point('Tollgate', -35.75, 150.27);
    await sleep(20);
    assert.equal((await app.put(PUT_PATHS.setCourse, {marks})).status, 200); // re-reads the resources
    await sleep(20);
    assert.equal((await app.call('GET', API + '/course')).body.marks[1].lat, -35.75);

    // Import the route: replaces the course; its waypoint points linked, the rest fixed.
    assert.equal((await app.put(PUT_PATHS.setCourse, {routeId: 'nope'})).status, 404);
    assert.equal((await app.put(PUT_PATHS.setCourse, {routeId: 'r-1'})).status, 200);
    c = (await app.call('GET', API + '/course')).body;
    assert.deepEqual(
        c.marks.map((m) => [m.name, m.src, m.waypointId]),
        [
            ['Jervis', 'waypoint', 'u-j'],
            ['Tollgate', 'waypoint', 'u-t'],
            ['Jervis', 'waypoint', 'u-j'],
            ['Finish', 'fixed', null]
        ]
    );
    const snap = (await app.call('GET', API + '/snapshot')).body;
    assert.deepEqual(
        snap.course.map((m) => m.name),
        ['Jervis', 'Tollgate', 'Jervis', 'Finish']
    );
    assert.ok(fs.existsSync(path.join(dataDir, 'course.json')));
    plugin.stop();

    // A restart keeps the imported course, not the config seed.
    const app2 = fakeApp({dataDir});
    Object.assign(app2.resources, JSON.parse(JSON.stringify(RESOURCES)));
    const p2 = createPlugin(app2, {fetch: async () => ({ok: false, status: 404})});
    p2.registerWithRouter(app2.pluginRouter);
    p2.signalKApiRoutes(app2.apiRouter);
    p2.start({waypointNames: ['Tollgate']});
    t.after(() => p2.stop());
    await sleep(50);
    const again = (await app2.call('GET', API + '/course')).body;
    assert.equal(again.seeded, false);
    assert.deepEqual(
        again.marks.map((m) => m.name),
        ['Jervis', 'Tollgate', 'Jervis', 'Finish']
    );
});

test('a waypoint added since is offered on the Course tab at once', async (t) => {
    const {app, plugin} = await replayTo(1, {resources: JSON.parse(JSON.stringify(RESOURCES))});
    t.after(() => plugin.stop());
    app.resources.waypoints['u-new'] = point('New mark', -34, 151);
    const list = (await app.call('GET', API + '/course/waypoints')).body;
    assert.ok(list.some((w) => w.name === 'New mark'));
});
