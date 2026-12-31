'use strict';
/*
 * What the Chart says while an overlay's images are on their way, in headless Chromium against
 * the plugin replaying GC2026 at 24 h, with fakes of the Bureau's FTP service and the IMOS
 * server (test/sim) held back until the test lets them answer: Radar, Satellite and Current
 * ticked each show a turning mark at once, until drawn; one not to be had says so.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {ftpSim} = require('../sim/ftp-sim');
const {siteFiles, addFrame, addSatFrame} = require('../sim/bom-sim');
const {oceanSim} = require('../sim/ocean-sim');
const {tmpdir} = require('../sim/tmpdir');
const {PUT_PATHS} = require('../../index');
const geo = require('../../lib/geo');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 360, height: 740}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

/** A gate that holds whoever waits at it until opened. */
function gate() {
    const g = {};
    g.close = () => (g.p = new Promise((resolve) => (g.open = resolve)));
    g.close();
    return g;
}

let browser;
test.before(async () => (browser = await chromium.launch()));
test.after(() => browser?.close());

async function setup(t, device) {
    const probe = await startDevServer({hoursIn: 24, replayOpts: {dataDir: tmpdir()}});
    const own = (await probe.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body.own;
    await probe.close();
    const files = siteFiles([{id: 28, name: 'Nearby', ...geo.destination(own, Math.PI / 4, 40e3), coverKm: 120}]);
    addFrame(files, 28, 128, Date.now() - 2 * 60e3, [{x: 252, y: 252, size: 8, rgba: [0, 60, 255, 255]}]);
    addSatFrame(files, Math.floor((Date.now() - 15 * 60e3) / 600e3) * 600e3);
    const bom = gate();
    const imos = gate();
    const down = {bom: false, imos: false};
    const ftp = await ftpSim({files, gate: () => bom.p});
    const day = new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 10).replace(/-/g, '') + 'T000000';
    const ocean = oceanSim({days: [day], field: () => [0.4, 0.4]});
    const fetch = async (...a) => {
        await imos.p;
        if (down.imos) throw new TypeError('fetch failed');
        return ocean.fetch(...a);
    };
    const at = {host: '127.0.0.1', port: ftp.port};
    const srv = await startDevServer({hoursIn: 24, replayOpts: {dataDir: tmpdir(), fetch, radar: at, bom: at}});
    const ctx = await browser.newContext(device);
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    t.after(async () => {
        bom.open();
        imos.open();
        await ctx.close();
        await srv.close();
        await ftp.close();
    });
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.click('#tabbar button[data-tab="geo"]');
    return {srv, ftp, page, errors, bom, imos, down};
}

const shown = (page) =>
    page.$$eval('.mapwait > div', (els) => els.filter((e) => e.offsetWidth).map((e) => e.textContent.trim()));
const says = (page, want) =>
    page.waitForFunction(
        (want) =>
            JSON.stringify(
                [...document.querySelectorAll('.mapwait > div')]
                    .filter((e) => e.offsetWidth)
                    .map((e) => e.textContent.trim())
            ) === want,
        JSON.stringify(want)
    );
const shot = async (page, name) => {
    if (!SHOT_DIR) return;
    await page.waitForTimeout(600); // faded in
    await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
};

for (const [name, device] of [
    ['phone', PHONE],
    ['tablet', TABLET]
])
    test(`${name}: each overlay ticked says it is loading until drawn, turning on through redraws`, async (t) => {
        const {srv, page, errors, bom, imos} = await setup(t, device);
        await page.evaluate(() => ND.setPrefs({radar: false}));
        assert.equal((await srv.app.put(PUT_PATHS.setRadar, {sites: [28]})).status, 200);
        // The list of radars read, as when they were picked; then nothing answers.
        bom.open();
        await page.click('#tabbar button[data-tab="setup"]');
        await page.click('#subbar button[data-tab="radar"]');
        await page.locator('#radarList .rrow.on').waitFor();
        await page.click('#tabbar button[data-tab="geo"]');
        bom.close();
        await says(page, []);
        await page.click('#viewBtn');
        // At once, before any answer.
        for (const [id, want] of [
            ['radarChk', ['Radar…']],
            ['satChk', ['Radar…', 'Satellite…']],
            ['curChk', ['Radar…', 'Satellite…', 'Current…']]
        ]) {
            await page.check('#' + id);
            assert.deepEqual(await shown(page), want);
        }
        await page.click('#viewBtn');
        // Still so polls later, the mark turning on, not begun again at each redraw.
        const turn = () =>
            page.evaluate(() => document.querySelector('#wait-satellite i').getAnimations()[0].currentTime);
        const t0 = await turn();
        await page.waitForTimeout(5 * POLL);
        assert.ok((await turn()) - t0 >= 4 * POLL, 'turning on');
        assert.deepEqual(await shown(page), ['Radar…', 'Satellite…', 'Current…']);
        await shot(page, `waiting-${name}`);
        // Clear of the keys and the north arrow, on the Chart; a drag goes through it.
        const r = await page.evaluate(() => {
            const box = (e) => e.getBoundingClientRect();
            const m = box(document.getElementById('map'));
            const rows = [...document.querySelectorAll('.mapwait > div')].map(box);
            const others = [...document.querySelectorAll('#mapoverlay .north, #mapoverlay text')].map(box);
            const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
            const c = rows[1];
            return {
                oneLine: rows.every((x) => x.height < 30),
                inside: rows.every((x) => x.left >= m.left && x.right <= m.right && x.top >= m.top),
                over: others.filter((o) => o.width && rows.some((x) => hit(x, o))).length,
                through: !!document.elementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2).closest('#map')
            };
        });
        assert.deepEqual(r, {oneLine: true, inside: true, over: 0, through: true});
        // Each goes once it is drawn.
        imos.open();
        await page.locator('#mapcurrent .curline').first().waitFor({state: 'attached'});
        await says(page, ['Radar…', 'Satellite…']);
        bom.open();
        await page.locator('#mapradar image.radarimg').waitFor({state: 'attached'});
        await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});
        await says(page, []);
        await page.waitForTimeout(4 * POLL);
        assert.deepEqual(await shown(page), [], 'and stays gone');
        // Another range, one the service has no images at: looked for, then nothing to wait for.
        bom.close();
        await page.selectOption('#radarRangeSel', '256');
        assert.deepEqual(await shown(page), ['Radar…']);
        bom.open();
        await says(page, []);
        // Another picture, and unticked while it loads.
        bom.close();
        await page.selectOption('#satSel', 'IDE00436');
        assert.deepEqual(await shown(page), ['Satellite…']);
        await page.click('#viewBtn');
        await page.uncheck('#satChk');
        assert.deepEqual(await shown(page), []);
        assert.deepEqual(errors, []);
    });

test('no internet: said, not a mark turning for ever; looking back, nothing is on its way', async (t) => {
    const {page, errors, ftp, bom, imos, down} = await setup(t, PHONE);
    await ftp.close();
    bom.open();
    down.imos = true;
    imos.open();
    await page.evaluate(() => ND.setPrefs({satellite: true, current: true}));
    await says(page, ['Satellite not available', 'Current not available']);
    assert.equal(await page.locator('#wait-satellite i').isVisible(), false, 'no turning mark');
    await shot(page, 'waiting-error');
    await page.evaluate(() => ND.setPrefs({current: false}));
    await page.click('#timeBtn');
    for (let i = 0; i < 6; i++) await page.click('#backBtn');
    await says(page, []);
    assert.deepEqual(errors, []);
});
