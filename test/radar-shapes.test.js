'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {parseDbf, parseShpPolygons, parseSites, thinRing} = require('../lib/radar-shapes');
const {writeDbf, writeShp, siteFiles, circle, SPATIAL} = require('./sim/bom-sim');

test('a dBase table reads back by field name, trimmed; a deleted record is skipped', () => {
    const fields = [
        {name: 'Name', len: 12},
        {name: 'RADAR_ID', len: 4, type: 'N'}
    ];
    const b = writeDbf(fields, [
        {Name: 'Sydney', RADAR_ID: 71},
        {Name: 'Gone', RADAR_ID: 99},
        {Name: 'Hobart', RADAR_ID: 76}
    ]);
    const headLen = b.readUInt16LE(8);
    const recLen = b.readUInt16LE(10);
    b[headLen + recLen] = 0x2a; // mark the second deleted
    assert.deepEqual(parseDbf(b), [
        {Name: 'Sydney', RADAR_ID: '71'},
        {Name: 'Hobart', RADAR_ID: '76'}
    ]);
    assert.deepEqual(parseDbf(b.subarray(0, headLen + recLen + 3)), [{Name: 'Sydney', RADAR_ID: '71'}], 'truncated');
    assert.deepEqual(parseDbf(Buffer.alloc(5)), []);
    assert.deepEqual(parseDbf(null), []);
});

test('polygon shapefile records read back as rings of [lon, lat]', () => {
    const a = [
        [151, -33],
        [152, -33],
        [152, -34],
        [151, -33]
    ];
    const b = [
        [147, -42],
        [148, -42],
        [148, -43],
        [147, -42]
    ];
    const shp = writeShp([a, b]);
    assert.deepEqual(parseShpPolygons(shp), [[a], [b]]);
    assert.deepEqual(parseShpPolygons(shp.subarray(0, shp.length - 10)), [[a]], 'a truncated record is dropped');
    assert.deepEqual(parseShpPolygons(Buffer.alloc(100)), [], 'not a shapefile');
});

test('sites: id, name, state, position and a thinned coverage ring as [lat, lon]', () => {
    const files = siteFiles([
        {id: 71, name: 'Sydney', lat: -33.7008, lon: 151.2097, coverKm: 200},
        {id: 2, name: 'Melbourne', state: 'VIC', lat: -37.8553, lon: 144.7554}
    ]);
    const sites = parseSites(files.get(`${SPATIAL}/IDR00006.dbf`), files.get(`${SPATIAL}/IDR00006.shp`));
    assert.deepEqual(
        sites.map((s) => [s.id, s.name, s.state, s.lat, s.lon]),
        [
            [2, 'Melbourne', 'VIC', -37.8553, 144.7554],
            [71, 'Sydney', 'NSW', -33.7008, 151.2097]
        ],
        'sorted by id'
    );
    const ring = sites[1].coverage[0];
    assert.equal(ring.length, 241, '721 points (every 0.5 degrees) thinned to every third');
    // Due north of the radar, 200 km: 200 / 111.2 degrees of latitude, rounded to 4 places.
    assert.deepEqual(ring[0], [Math.round((-33.7008 + 200 / 111.2) * 1e4) / 1e4, 151.2097]);
});

test('a record without a usable id or position is dropped; no polygon leaves no coverage', () => {
    const fields = [
        {name: 'Name', len: 12},
        {name: 'RADAR_ID', len: 4},
        {name: 'LONGITUDE', len: 19},
        {name: 'LATITUDE', len: 19}
    ];
    const dbf = writeDbf(fields, [
        {Name: 'Good', RADAR_ID: 3, LONGITUDE: '150.8752', LATITUDE: '-34.2625'},
        {Name: 'No id', RADAR_ID: '', LONGITUDE: '150', LATITUDE: '-34'},
        {Name: 'Bad pos', RADAR_ID: 5, LONGITUDE: '999', LATITUDE: '-34'}
    ]);
    const sites = parseSites(dbf, Buffer.alloc(0));
    assert.deepEqual(sites, [{id: 3, name: 'Good', state: '', lat: -34.2625, lon: 150.8752, coverage: []}]);
});

test('thinRing keeps at most 360 points', () => {
    assert.equal(thinRing(circle(-33, 151, 100, 1000)).length, 334);
    assert.equal(thinRing(circle(-33, 151, 100, 359)).length, 360);
});
