'use strict';
/*
 * The review page in headless Chromium: exported from Setup, Data on the Tollgate 2026
 * replay (a CYCA race picked, so the whole race is read from the tracker), then opened from
 * a file with every network request refused. Time can be chosen and the views changed;
 * nothing is written anywhere.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {tmpdir} = require('../sim/tmpdir');
const {recordedId} = require('../../lib/recorded-race');
const {PUT_PATHS} = require('../../index');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true, acceptDownloads: true};
let browser;
let srv;
let file;

test.before(async () => {
    browser = await chromium.launch();
    const dataDir = tmpdir();
    fs.writeFileSync(
        path.join(dataDir, 'cyca-state.json'),
        JSON.stringify({version: 1, raceId: recordedId('tollgate'), tcfsDone: [recordedId('tollgate')]})
    );
    srv = await startDevServer({
        hoursIn: 3,
        replayOpts: {race: 'tollgate2026', recorded: 'tollgate', dataDir, selfName: 'Kanreki'}
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

const shot = (page, name) => (SHOT_DIR ? page.screenshot({path: path.join(SHOT_DIR, name + '.png')}) : null);

test('Setup, Data: Export saves one HTML file with these settings', async () => {
    // A course well beyond the fleet (Tollgate's replay has none): the review page frames it.
    const snap = (await srv.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body;
    const A = {name: 'Start', lat: snap.own.lat, lon: snap.own.lon};
    const B = {name: 'Far', lat: snap.own.lat - 0.4, lon: snap.own.lon - 0.3};
    assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: [A, B]})).status, 200);
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.selectOption('#showSel', 'all');
    await page.click('#tabbar button[data-tab="boats"]');
    await page.selectOption('#upSel', 'course');
    await page.click('#tabbar button[data-tab="geo"]');
    await page.selectOption('#upSel', 'north');
    await page.click('#tabbar button[data-tab="boats"]');
    await page.click('#bhead [data-sort="vmg"]');
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="data"]');
    const btn = page.locator('#exportBtn');
    assert.equal((await btn.textContent()).trim(), 'Export review page to now');
    const dl = page.waitForEvent('download');
    await btn.click();
    const d = await dl;
    assert.match(d.suggestedFilename(), /^nemesis-[a-z0-9-]+-\d{8}-\d{4}Z\.html$/);
    file = path.join(tmpdir(), d.suggestedFilename());
    await d.saveAs(file);
    if (SHOT_DIR) fs.copyFileSync(file, path.join(SHOT_DIR, 'review.html')); // to look at by hand
    await page.locator('#exportMsg', {hasText: /^saved nemesis-.* MB\)$/}).waitFor();
    assert.ok(fs.statSync(file).size > 300e3, `size ${fs.statSync(file).size}`);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('the review page works from a file with no network: time, views, nemeses; nothing written', async () => {
    assert.ok(file, 'exported by the previous test');
    const ctx = await browser.newContext(PHONE);
    const requests = [];
    await ctx.route('**/*', (route) => {
        const u = route.request().url();
        if (u.startsWith('file:')) return route.continue();
        requests.push(u);
        return route.abort();
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('file://' + file);
    await page.locator('#conn', {hasText: /^review · /}).waitFor();
    // The exported settings, no Setup.
    assert.equal(await page.inputValue('#showSel'), 'all');
    assert.equal(await page.inputValue('#upSel'), 'north', "the Chart's Up");
    assert.equal(await page.locator('#tabbar button[data-tab="setup"]').count(), 0, 'no Setup');
    // Its tab is About alone.
    await page.click('#tabbar button[data-tab="about"]');
    await page.locator('#pane-about').waitFor();
    assert.equal(await page.locator('#subbar').count(), 0, 'no Setup sub-tabs');
    assert.match(await page.locator('#aboutVer').textContent(), /^signalk-nemesis \d/);
    assert.equal(await page.locator('#pane-about a', {hasText: 'Wiki'}).count(), 1);
    await shot(page, 'review-about');
    await page.click('#tabbar button[data-tab="geo"]');
    assert.equal(await page.locator('#liveBtn').textContent(), 'End');
    // It opens at the race start, on the Chart.
    await page.waitForFunction(() => ND.model.snap);
    const opened = await page.evaluate(() => [ND.model.viewT, ND.model.snap.start && ND.model.snap.start.t]);
    assert.ok(opened[1] != null && opened[0] === opened[1], `opens at the start: ${opened}`);
    assert.match(await page.locator('#timeBtn').getAttribute('class'), /past/);
    assert.equal(await page.locator('#tabbar button[data-tab="geo"].on').count(), 1, 'Chart tab');
    // At End, framing the whole course and our whole track.
    await page.click('#timeBtn');
    await page.click('#liveBtn');
    await page.click('#timeClose');
    await page.locator('#timeBtn:not(.past)').waitFor();
    await page.locator('#mapcontent polyline.full').first().waitFor({state: 'attached'});
    await page.waitForTimeout(POLL * 2);
    const framed = await page.evaluate(() => {
        const m = document.getElementById('map').getBoundingClientRect();
        const inside = (r) =>
            r.left >= m.left - 1 && r.right <= m.right + 1 && r.top >= m.top - 1 && r.bottom <= m.bottom + 1;
        const marks = [...document.querySelectorAll('#mapcontent text')].filter((t) =>
            /^(Start|Far)$/.test(t.textContent)
        );
        const track = [...document.querySelectorAll('#mapcontent polyline.full')];
        return {
            marks: marks.length,
            marksIn: marks.every((t) => inside(t.getBoundingClientRect())),
            trackIn: track.length > 0 && track.every((l) => inside(l.getBoundingClientRect())),
            follow: ND.tabs.geo.state().follow
        };
    });
    assert.deepEqual(framed, {marks: 2, marksIn: true, trackIn: true, follow: false});
    await shot(page, 'review-opens-on-chart');
    await page.click('#tabbar button[data-tab="boats"]');
    await page.locator('#blist .brow[data-id]').nth(5).waitFor();
    assert.equal(await page.locator('#bhead [data-sort="vmg"] b').textContent(), 'VMG ▼');
    assert.equal(await page.inputValue('#upSel'), 'course', "the Boats tab's Up");
    const rows = await page.locator('#blist .brow[data-id]').count();
    assert.ok(rows > 15, `boats ${rows}`);
    await shot(page, 'review-boats');

    // Time: back two hours from the export time, then to the end.
    await page.click('#timeBtn');
    for (let i = 0; i < 12; i++) await page.click('#backBtn');
    await page.locator('#timeBtn.past').waitFor();
    assert.match(await page.locator('#timeVal').textContent(), / · race \+(0h5\d|1h0\d)$/);
    assert.match(await page.locator('#timeBtnVal').textContent(), /^(\w+ )?\d\d:\d\d · 60m$/);
    await page.waitForFunction(() => (ND.model.tracksKey || '').startsWith('at:'));
    // (No dots on the charts: this replay has no course, so VMG and Lead have no values.)
    const back = await page.evaluate(() => {
        const v = ND.model.viewT;
        const rs = [...ND.model.boats.values()].filter((r) => r.length);
        return {n: rs.length, after: rs.filter((r) => r.at(-1).t > v).length, us: ND.model.us.length};
    });
    assert.ok(back.n > 15 && back.after === 0 && back.us > 100, JSON.stringify(back));
    await page.click('#liveBtn');
    await page.locator('#timeBtn:not(.past)').waitFor();
    await page.click('#timeClose');

    // Views can change; a nemesis mark changes here only; TCFs are read only.
    await page.click('#tabbar button[data-tab="boats"]');
    await page.click('#bhead [data-sort="vmg"]'); // VMG ▲
    await page.click('#bhead [data-sort="vmg"]'); // delta VMG
    await page.locator('#bhead [data-sort="vmg"] b', {hasText: 'ΔVMG ▼'}).waitFor();
    const nem = page.locator('#blist .brow[data-id]:not(.us) button.bico').first();
    await nem.click();
    await page.locator('#blist .brow[data-id]:not(.us) button.bico.nem').first().waitFor();
    await page.click('#tabbar button[data-tab="tcf"]');
    assert.ok(await page.locator('#tcflist .tcfin').first().isDisabled(), 'TCF read only');
    await page.click('#tabbar button[data-tab="geo"]');
    await page.locator('#mapcontent polygon').first().waitFor({state: 'attached'});
    await page.locator('#mapcontent polyline.full').first().waitFor({state: 'attached'});
    await shot(page, 'review-geo');
    // Reloaded: back to the exported settings (nothing was stored).
    await page.reload();
    await page.locator('#conn', {hasText: /^review · /}).waitFor();
    await page.click('#tabbar button[data-tab="boats"]');
    await page.locator('#bhead [data-sort="vmg"] b', {hasText: 'VMG ▼'}).waitFor();
    assert.deepEqual(
        requests.filter((u) => !/tile|openstreetmap|openseamap/.test(u)),
        [],
        'no requests but map tiles'
    );
    assert.deepEqual(errors, []);
    await ctx.close();
});
