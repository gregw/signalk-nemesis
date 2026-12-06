'use strict';
/*
 * Finished boats long after their finish, on a review page built from made-up data: our
 * log stops a minute after our finish, and a tracker boat (CAL) ahead of us stops two
 * minutes short of its official finish time, as trackers do. Hours later both read
 * 'finished' (not 'no fix'), their last fix time in place of SOG/COG, and CAL's lead and
 * Net charts end with its standing at its finish.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const exporter = require('../../lib/export');
const geo = require('../../public/geo');
const {tmpdir} = require('../sim/tmpdir');

const KN = 1852 / 3600;
const T0 = Date.parse('2026-12-04T06:05:00Z');
const TOP = {name: 'Top', lat: -33.0, lon: 151.5};
const LINE = {name: 'Line', lat: -33.84, lon: 151.27};
const LEG = geo.distance(TOP, LINE);
const BRG = geo.bearing(TOP, LINE);
const V = 7 * KN;
const along = (m) => geo.destination(TOP, BRG, Math.min(m, LEG + 2000));
const AHEAD = 0.8 * 1852;
const usFin = T0 + (LEG / V) * 1000;
const calFin = T0 + ((LEG - AHEAD) / V) * 1000;

function data(periodMin, afterH) {
    const own = [];
    for (let t = T0; t <= usFin + 60e3; t += 30e3) {
        const p = along(((t - T0) / 1000) * V);
        own.push([t, p.lat, p.lon, BRG, V, null]);
    }
    const cal = [];
    let lastT = null;
    for (let t = T0; t <= calFin - 120e3; t += 600e3) lastT = t;
    for (let t = T0; t <= lastT; t += 600e3) {
        const p = along(AHEAD + ((t - T0) / 1000) * V);
        cal.push([t, p.lat, p.lon, BRG, V, 'cyca']);
    }
    // The tracker stops; the official finish comes after its last fix.
    const calOfficial = lastT + 120e3;
    const toT = usFin + afterH * 3600e3;
    const course = [TOP, LINE].map((m) => ({...m, found: true}));
    return {
        calOfficial,
        data: {
            version: exporter.VERSION,
            exportedAt: toT,
            fromT: T0,
            toT,
            prefs: {tab: 'boats', up: 'course', upV: 2, upBy: {boats: 'course'}, periodMin, show: 'all'},
            snapshot: {
                now: toT,
                staleMs: 30 * 60e3,
                oldestT: T0,
                waypoint: null,
                namedWaypoints: [],
                waypointNames: ['Top', 'Line'],
                start: {t: T0, src: 'override'},
                tcfVmgMs: 600e3,
                tcfUs: 1,
                own: null,
                ownName: 'Kanreki',
                ownFinishT: Math.round(usFin),
                // As the plugin: our last sample at or before the finish.
                ownFinishFix: (() => {
                    const o = own.filter((x) => x[0] <= usFin).at(-1);
                    return {t: o[0], lat: o[1], lon: o[2], cogRad: o[3], sogMs: o[4]};
                })(),
                course,
                boats: [
                    {
                        id: 'cyca:1',
                        name: 'CAL',
                        aisName: 'CAL',
                        cycaId: 'cyca:1',
                        shipType: null,
                        configured: false,
                        nemesis: true,
                        tcf: 1,
                        current: false,
                        ageMs: toT - lastT,
                        rangeM: null,
                        latest: {t: lastT, lat: cal.at(-1)[1], lon: cal.at(-1)[2], cogRad: BRG, sogMs: V, src: 'cyca'},
                        finishT: calOfficial,
                        finishFix: {
                            t: lastT,
                            lat: cal.at(-1)[1],
                            lon: cal.at(-1)[2],
                            cogRad: BRG,
                            sogMs: V,
                            src: 'cyca'
                        }
                    }
                ]
            },
            boats: {'cyca:1': cal},
            own
        }
    };
}

async function openPage(browser, periodMin, afterH) {
    const {data: d, calOfficial} = data(periodMin, afterH);
    const file = path.join(tmpdir(), `finished-${periodMin}.html`);
    const chunks = [];
    await exporter.writeHtml(d, (c) => chunks.push(c));
    fs.writeFileSync(file, chunks.join(''));
    const page = await browser.newPage({viewport: {width: 1024, height: 768}});
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route(/^https?:/, (r) => r.abort());
    await page.goto('file://' + file);
    // It opens at the race start: to the export time.
    await page.click('#timeBtn');
    await page.click('#liveBtn');
    await page.click('#timeClose');
    return {page, errors, calOfficial};
}

async function finishedRows(page) {
    const us = page.locator('#blist .brow.us');
    const cal = page.locator('#blist .brow[data-id="cyca:1"]');
    await us.locator('.nx.fin', {hasText: 'finished'}).waitFor();
    await cal.locator('.nx.fin', {hasText: 'finished'}).waitFor();
    for (const row of [us, cal]) {
        const rd = await row.locator('.idcol .rd').first().textContent();
        assert.match(rd, /^last fix (\w{3} )?\d\d:\d\d$/, rd);
    }
    return {us, cal};
}

test('4 h after, a 60 min window with no report in it: still finished, from where they finished', async () => {
    const browser = await chromium.launch();
    try {
        const {page, errors} = await openPage(browser, 60, 4);
        await finishedRows(page);
        await page.click('#tabbar button[data-tab="tcf"]');
        const row = page.locator('#tcflist .brow[data-id="cyca:1"]');
        await row.locator('.nx.fin').waitFor();
        assert.equal((await row.locator('.dtg').textContent()).trim(), '0.0');
        assert.equal((await page.locator('#tcflist .brow.us .dtg').textContent()).trim(), '0.0');
        // Sailed: held at what each had sailed at its finish, hours later. Ours: the leg to
        // our last sample before the finish; CAL's: from 0.8 nm down the leg to its last fix.
        const sailed = async (r) => Number((await r.locator('.sl').textContent()).trim());
        const usSd = (Math.floor((usFin - T0) / 30e3) * 30 * V) / 1852;
        const calSd = (Math.floor((calFin - 120e3 - T0) / 600e3) * 600 * V) / 1852;
        assert.ok(Math.abs((await sailed(page.locator('#tcflist .brow.us'))) - usSd) < 0.06, `ours ${usSd}`);
        assert.ok(Math.abs((await sailed(row)) - calSd) < 0.06, `CAL ${calSd}`);
        // Sort: DTF, then furthest sailed first (ours, the longer way).
        await page.click('#tcfhead [data-sort="dtf"]');
        await page.click('#tcfhead [data-sort="dtf"]');
        assert.equal((await page.locator('#tcfhead [data-sort="dtf"] b').first().textContent()).trim(), 'Sailed ▼');
        assert.deepEqual(await page.$$eval('#tcflist .brow[data-id]', (rs) => rs.map((r) => r.dataset.id)), [
            'self',
            'cyca:1'
        ]);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});

test('long after the finish: finished, not no fix; the lead chart ends at the finish', async () => {
    const browser = await chromium.launch();
    try {
        const {page, errors, calOfficial} = await openPage(browser, 240, 3);
        const {cal} = await finishedRows(page);
        // CAL's lead at its official finish: what we still had to sail then.
        const chip = await cal.locator('.chart[data-chart="lead"] .cv').textContent();
        const v = Number(chip.replace('+', '').replace('\u2212', '-'));
        const ours = (LEG - (V * (calOfficial - T0)) / 1000) / 1852;
        assert.ok(Math.abs(v - ours) < 0.1, `lead at its finish ${chip}, our distance to go then ${ours.toFixed(2)}`);
        // Both done: DTF nothing on TCF, CAL's Net chart ends at its finish.
        await page.click('#tabbar button[data-tab="tcf"]');
        const row = page.locator('#tcflist .brow[data-id="cyca:1"]');
        await row.locator('.nx.fin').waitFor();
        assert.equal((await row.locator('.dtg').textContent()).trim(), '0.0');
        assert.equal((await page.locator('#tcflist .brow.us .dtg').textContent()).trim(), '0.0');
        const pts = await page.evaluate(() => {
            const b = ND.view.all.find((x) => x.id === 'cyca:1');
            return b.atFinish && b.atFinish.t;
        });
        assert.equal(pts, calOfficial);
        assert.ok(await row.locator('.cv').count(), 'a Net value');
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
