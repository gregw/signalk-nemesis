'use strict';
/*
 * Tracker and AIS fixes drawn alike, the popup saying which, in headless Chromium against the plugin
 * replaying the Tollgate Islands Race 2026 two hours in: AIS simulated from the YB fixes,
 * and the same fixes as a recorded race (already picked). A new nemesis's history shows
 * within seconds, not at the next full resync.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {tmpdir} = require('../sim/tmpdir');
const {PUT_PATHS} = require('../../index');
const {recordedId} = require('../../lib/recorded-race');
const {handicapFeed} = require('../sim/cyca-sim');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

let browser;
let srv;

test.before(async () => {
    browser = await chromium.launch();
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate'), links: {}})
    );
    srv = await startDevServer({
        hoursIn: 2,
        replayOpts: {
            race: 'tollgate2026',
            recorded: 'tollgate',
            dataDir,
            selfName: 'Kanreki',
            wind: true,
            fetch: handicapFeed() // the recorded race's real one (198): its IRC TCFs
        }
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

test('tracker and AIS boats drawn alike, solid; the popup says where a fix is from', async () => {
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.selectOption('#showSel', 'all');

    await page.click('#tabbar button[data-tab="geo"]');
    await page.locator('#mapcontent polygon').first().waitFor({state: 'attached'});
    // A tracker boat only has its live fix until it is a nemesis; then the plugin fills in
    // its history (Ragtime's entry is 19066), and the page shows it within a few polls.
    const fixes = () => page.evaluate(() => ND.view.all.find((b) => b.id === 'cyca:19066').series.length);
    assert.equal(await fixes(), 1, 'no tracker history yet');
    assert.equal((await srv.app.put(PUT_PATHS.setNemesis, {id: 'cyca:19066', nemesis: true})).status, 200);
    const t0 = Date.now();
    await page.waitForFunction(() => ND.view.all.find((b) => b.id === 'cyca:19066').series.length > 3, null, {
        timeout: 5000
    });
    const quick = Date.now() - t0;
    assert.ok(quick < 3000, `history shown after ${quick} ms`);
    // Every hull and dot in its boat's own colour, whatever the source.
    const r = await page.evaluate(() => {
        const colors = new Set(ND.view.visible.map((b) => b.color));
        const fills = [...document.querySelectorAll('#mapcontent polygon, #mapcontent circle[r="2.2"]')].map((e) =>
            e.getAttribute('fill')
        );
        const now = (f) => ND.view.visible.filter((b) => !b.isUs && b.cur && f(b.cur)).map((b) => b.id);
        return {
            n: fills.length,
            odd: fills.filter((c) => !colors.has(c)).length,
            trk: now((c) => c.src === 'cyca'),
            ais: now((c) => c.src !== 'cyca')
        };
    });
    assert.ok(r.n > 100 && r.trk.length >= 15 && r.ais.length >= 15, JSON.stringify(r));
    assert.equal(r.odd, 0, 'none hollow');
    assert.doesNotMatch(await page.textContent('#mapLine'), /tracker/);
    for (const [id, want] of [
        [r.trk[0], 'tracker (YB)'],
        [r.ais[0], 'AIS'],
        ['self', 'instruments']
    ]) {
        await page.evaluate((id) => ND.select(id === 'self' ? ND.OWN_ID : id, 200, 200), id);
        await page.locator('#tip tr[data-row="src"] td', {hasText: want}).waitFor();
        assert.equal(await page.locator('#tip tr[data-row="src"]').textContent(), 'Source' + want);
        if (SHOT_DIR && want !== 'AIS')
            await page.screenshot({path: path.join(SHOT_DIR, `source-${id.slice(0, 4)}.png`)});
    }
    await page.click('#tipClose');
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, 'tracker-geo.png')});

    // Boats strip charts: a small dot per report, all alike.
    await page.click('#tabbar button[data-tab="boats"]');
    await page.selectOption('#upSel', 'upwind'); // the replay has our wind, and no waypoint
    await page.locator('#blist .spk .fx').first().waitFor({state: 'attached'});
    assert.ok((await page.locator('#blist .spk .fx').count()) > 50);
    assert.equal(await page.locator('#blist .spk [stroke="#fff"]').count(), 0, 'no rings');
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, 'tracker-boats.png')});

    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Show AIS in range: boats with a recent AIS report, not tracker only boats', async () => {
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    const ids = () => page.$$eval('#blist .brow[data-id]', (els) => els.map((e) => e.dataset.id));
    await page.selectOption('#showSel', 'all');
    await page.locator('#blist .brow[data-id^="cyca:"]').first().waitFor();
    const all = await ids();
    await page.selectOption('#showSel', 'inrange');
    assert.equal(await page.locator('#showSel option:checked').textContent(), 'AIS in range');
    const shown = await ids();
    assert.deepEqual(
        shown.filter((id) => id.startsWith('cyca:')),
        [],
        'no tracker only boat'
    );
    assert.ok(shown.length > 5 && shown.length < all.length, `${shown.length} of ${all.length}`);
    await ctx.close();
});

test('Show Nemeses: our track drawn only at the nemeses report times, the maths on the whole track', async () => {
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal((await srv.app.put(PUT_PATHS.setNemesis, {id: '503098600', nemesis: true})).status, 200);
    await page.selectOption('#showSel', 'nemeses');
    await page.click('#tabbar button[data-tab="geo"]');
    await page.waitForFunction(() => {
        const v = ND.view;
        const b = v && v.visible.find((x) => x.id === '503098600');
        return b && b.series.length > 10;
    });
    const r = await page.evaluate(() => {
        const v = ND.view;
        const nem = new Set(v.visible.filter((b) => !b.isUs).flatMap((b) => b.series.map((x) => x.t)));
        const us = v.all[0].series;
        return {
            drawn: us.length,
            whole: v.usSeries.length,
            extra: us.slice(0, -1).filter((u) => !nem.has(u.t)).length,
            latest: us.at(-1).t === v.usSeries.at(-1).t,
            // Our newest fix a hull, the older ones dots.
            hulls: document.querySelectorAll(
                '#mapcontent polygon[fill="#1a2a3a"], #mapcontent circle[r="2.2"][fill="#1a2a3a"]'
            ).length,
            inWin: ND.inWindow(us, v).length
        };
    });
    assert.equal(r.extra, 0, 'no sample of ours away from a nemesis report');
    assert.ok(r.drawn > 10 && r.drawn < r.whole / 2, `${r.drawn} of ${r.whole} drawn`);
    assert.ok(r.latest, 'our latest kept');
    // Every one drawn on the Chart, not thinned to one per 2 minutes.
    assert.equal(r.hulls, r.inWin);
    // Show All: our whole track again.
    await page.selectOption('#showSel', 'all');
    await page.waitForFunction(() => ND.view.all[0].series.length === ND.view.usSeries.length);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('IRC TCFs from CYCA: set automatically on boats at 1.000; Reset sets them all, after a confirm', async () => {
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.selectOption('#showSel', 'all');
    await page.click('#tabbar button[data-tab="tcf"]');
    assert.equal(await page.locator('#tcfCyca').count(), 1, 'one Reset button');
    assert.equal(await page.locator('#pane-tcf #tcfCyca').count(), 0, 'not on TCF');
    const tcf = (id) => page.locator(`#tcflist .tcfin[data-id="${id}"]`).inputValue();
    // Set by the plugin once the race is picked (the replay starts with it picked).
    await page.waitForFunction(() => document.querySelector('#tcflist .tcfin[data-id="self"]')?.value === '1.107');
    assert.equal(await tcf('cyca:19079'), '1.369', 'Smuggler, on its CYCA boat');
    assert.equal(await tcf('500019102'), '1.264', 'BACK 2 BLACK, on its AIS boat of the same name');
    assert.equal(await tcf('503098600'), '1.095', 'Ragtime, on its AIS boat (named Ragtime)');
    // One changed by hand, then Reset on Setup > CYCA puts it back.
    assert.equal((await srv.app.put(PUT_PATHS.setTcf, {id: 'self', tcf: 1.2})).status, 200);
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="cyca"]');
    await page.locator('#cycaTcfs', {hasText: /IRC TCFs set from the results/}).waitFor();
    await page.waitForFunction(() => ND.model.snap && ND.model.snap.tcfUs === 1.2);
    const btn = page.locator('#tcfCyca');
    const asked = [];
    page.once('dialog', (d) => {
        asked.push(d.message());
        d.accept();
    });
    await btn.click();
    await page.waitForFunction(() => ND.model.snap && ND.model.snap.tcfUs === 1.107);
    assert.match(asked[0], /^Reset all 23 IRC TCFs from the CYCA results, those set by hand too\? 1 change\./);
    assert.match(asked[0], /Ours \(Kanreki\): 1\.200 → 1\.107\./);
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, 'cyca-tcfs.png')});
    // Off when no CYCA race is picked.
    assert.equal((await srv.app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    await page.locator('#cycaTcfBar').waitFor({state: 'hidden'});
    assert.deepEqual(errors, []);
    await ctx.close();
});
