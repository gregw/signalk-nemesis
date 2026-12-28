'use strict';
/*
 * Ocean current in headless Chromium against the plugin replaying GC2026 at 24 h, with a fake
 * of the IMOS server (test/sim/ocean-sim.js): 1 kn setting north east everywhere, land west of
 * 151 E. Nothing asked until View, Current is ticked; then arrows the right way whatever Up
 * is, with their speeds; the map's date above the Chart; kept offline and over a reload; gone
 * when unticked.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {oceanSim} = require('../sim/ocean-sim');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const KN = 1852 / 3600;
const PHONE = {viewport: {width: 390, height: 844}, deviceScaleFactor: 2, hasTouch: true, isMobile: true};

let browser;
let srv;
let sim;
const mapT = Math.floor(Date.now() / 86400e3) * 86400e3 - 2 * 86400e3;
const stamp = new Date(mapT).toISOString().replace(/[-:]/g, '').slice(0, 15);
const day = new Date(mapT).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'});

test.before(async () => {
    browser = await chromium.launch();
    sim = oceanSim({days: [stamp], field: (lat, lon) => (lon < 151 ? null : [KN * Math.SQRT1_2, KN * Math.SQRT1_2])});
    srv = await startDevServer({hoursIn: 24, replayOpts: {fetch: sim.fetch}});
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

/** Each arrow on the screen: its direction (degrees clockwise from up), from its drawn line. */
const arrows = (page) =>
    page.evaluate(() => {
        const el = document.querySelector('#mapcurrent .curline');
        if (!el) return [];
        const k = el.getScreenCTM();
        return el
            .getAttribute('d')
            .split('M')
            .slice(1)
            .map((s) => {
                const [a, b] = s.split('L').map((q) => {
                    const [x, y] = q.split(' ').map(Number);
                    return new DOMPoint(x, y).matrixTransform(k);
                });
                return {
                    deg: ((Math.atan2(b.x - a.x, a.y - b.y) * 180) / Math.PI + 360) % 360,
                    len: Math.hypot(b.x - a.x, b.y - a.y)
                };
            });
    });

test('View, Current: arrows and speeds, the right way whatever Up is; asked for only when shown', async () => {
    const ctx = await browser.newContext(PHONE);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const shot = (name) => SHOT_DIR && page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
    const load = async () => {
        await page.goto(srv.url + '?poll=' + POLL);
        await page.locator('#conn', {hasText: 'live'}).waitFor();
        await page.click('#tabbar button[data-tab="geo"]');
    };
    await load();
    await page.selectOption('#upSel', 'north');
    await page.waitForTimeout(3 * POLL);
    assert.deepEqual(sim.log, [], 'nothing asked until shown');
    await page.click('#viewBtn');
    assert.equal(await page.isChecked('#curChk'), false, 'off at first');

    // No answer from IMOS at first: said so, and shown once there is a map.
    await page.route('**/nemesis/snapshot*', async (route) => {
        const r = await route.fetch();
        const current = {maps: [], state: 'error', error: 'HTTP 503'};
        await route.fulfill({response: r, json: {...(await r.json()), current}});
    });
    await page.check('#curChk');
    await page.locator('#mapLine', {hasText: 'current: no map (HTTP 503)'}).waitFor();
    await page.unroute('**/nemesis/snapshot*');
    await page.locator('#mapLine', {hasText: `current ${day}`}).waitFor();
    await page.click('#viewBtn');

    const n = await arrows(page);
    assert.ok(n.length >= 6 && n.length <= 170, `${n.length} arrows`);
    for (const a of n) assert.ok(Math.abs(a.deg - 45) < 1 && a.len > 15, JSON.stringify(a));
    const kn = await page.locator('#mapcurrent .curkn').allTextContents();
    assert.equal(kn.length, n.length);
    assert.deepEqual([...new Set(kn)], ['1.0']);
    assert.match(await page.textContent('#mapoverlay'), /Current: IMOS/);
    await shot('phone-current');

    // Turned: the arrows turn with the chart, the speeds stay upright.
    await page.selectOption('#upSel', 'cog');
    await page.waitForFunction(() => Math.abs(ND.tabs.geo.state().rotDeg) > 1);
    const up = await page.evaluate(() => ND.tabs.geo.state().rotDeg);
    for (const a of await arrows(page)) {
        const off = ((a.deg - (45 - up) + 540) % 360) - 180;
        assert.ok(Math.abs(off) < 1, `${a.deg} with ${up} up`);
    }
    const lean = await page.$eval('#mapcurrent .curkn', (t) => Math.abs(t.getScreenCTM().b));
    assert.ok(lean < 0.01, `upright: ${lean}`);
    await page.selectOption('#baseSel', 'dark');
    await shot('phone-current-dark');
    await page.selectOption('#baseSel', 'white');

    // Looking back an hour: the same map.
    await page.click('#timeBack');
    await page.locator('#mapLine', {hasText: `current ${day}`}).waitFor();
    await page.click('#timeFwd');

    // Offline, and the page loaded again: still ticked, from the map held.
    sim.fail = 503;
    await load();
    await page.locator('#mapLine', {hasText: `current ${day}`}).waitFor();
    assert.ok((await arrows(page)).length >= 6);

    // Setup, Weather: the date held, and the source acknowledged.
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="radar"]');
    await page.locator('#curStatus', {hasText: `Latest held: ${day}.`}).waitFor();
    assert.match(await page.textContent('#pane-radar'), /Integrated Marine Observing System/);

    await page.click('#tabbar button[data-tab="geo"]');
    await page.click('#viewBtn');
    await page.uncheck('#curChk');
    assert.equal(await page.locator('#mapcurrent *').count(), 0);
    assert.doesNotMatch(await page.textContent('#mapLine'), /current/);
    assert.doesNotMatch(await page.textContent('#mapoverlay'), /IMOS/);
    assert.deepEqual(errors, []);
    await ctx.close();
});
