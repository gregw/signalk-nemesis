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
    // The dialog: a warning, then every source of tracked boats, ticked.
    await btn.click();
    await page.locator('#exportPop:not(.hidden)').waitFor();
    assert.match(
        await page.locator('#exportWarn').textContent(),
        /Do not distribute it[\s\S]*without appropriate permission/
    );
    await page.locator('#exportSrcs input[data-src="cyca"]').waitFor();
    assert.deepEqual(
        await page.$$eval('#exportSrcs input[data-src]', (cs) => cs.map((c) => [c.dataset.src, c.checked])),
        [
            ['ais', true],
            ['cyca', true]
        ]
    );
    assert.match(
        await page.locator('#exportSrcs').textContent(),
        /AIS \(\d+ boats\)[\s\S]*CYCA race tracker \(YB\) \(\d+ boats\)/
    );
    await shot(page, 'export-dialog');
    const dl = page.waitForEvent('download');
    await page.click('#exportGo');
    await page.locator('#exportPop.hidden').waitFor({state: 'attached'});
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

test('Export dialog: cancel, Escape and the shade export nothing; an unticked source is left out; fits a phone', async () => {
    const ctx = await browser.newContext({...PHONE, acceptDownloads: true});
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const exports = [];
    page.on('request', (r) => {
        if (/\/export(\?|$)/.test(r.url())) exports.push(r.url());
    });
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="data"]');
    const open = async () => {
        await page.click('#exportBtn');
        await page.locator('#exportSrcs input[data-src="cyca"]').waitFor();
    };
    const closed = () => page.locator('#exportPop.hidden').waitFor({state: 'attached'});
    await open();
    // On a phone the box is inside the screen, its buttons a finger's size.
    const fit = await page.evaluate(() => {
        const r = document.querySelector('.exportbox').getBoundingClientRect();
        const go = document.getElementById('exportGo').getBoundingClientRect();
        return {in: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, goH: go.height};
    });
    assert.ok(fit.in, 'inside the viewport');
    assert.ok(fit.goH >= 36, `button ${fit.goH}px`);
    await shot(page, 'export-dialog-phone');
    await page.click('#exportCancel');
    await closed();
    await open();
    await page.keyboard.press('Escape');
    await closed();
    await open();
    await page.mouse.click(5, 5); // the shade
    await closed();
    await page.waitForTimeout(200);
    assert.deepEqual(exports, [], 'nothing exported');

    await open();
    await page.uncheck('#exportSrcs input[data-src="cyca"]');
    const dl = page.waitForEvent('download');
    await page.click('#exportGo');
    const d = await dl;
    assert.equal(exports.length, 1);
    assert.equal(new URL(exports[0]).searchParams.get('exclude'), 'cyca');
    const f = path.join(tmpdir(), d.suggestedFilename());
    await d.saveAs(f);
    const html = fs.readFileSync(f, 'utf8');
    const a = html.indexOf('window.ND_STATIC = ');
    const data = JSON.parse(html.slice(a + 'window.ND_STATIC = '.length, html.indexOf(';\n</script>', a)));
    const rows = Object.values(data.boats).flat();
    assert.ok(rows.length > 100);
    assert.equal(rows.filter((r) => r[5] === 'cyca').length, 0, 'no tracker fixes');
    assert.deepEqual(data.snapshot.excludedSources, ['cyca']);
    // Opened again: every source ticked again.
    await open();
    assert.ok(await page.isChecked('#exportSrcs input[data-src="cyca"]'));
    await page.click('#exportClose');
    await closed();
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
    assert.equal(await page.locator('#bhead [data-sort="vmg"] b').textContent(), 'VMC ▼');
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
    await page.waitForFunction(() => (ND.model.tracksKey || '').startsWith(`at:${ND.model.viewT}:`));
    // (No dots on the charts: this replay has no course, so VMG and Lead have no values.)
    const back = await page.evaluate(() => {
        const v = ND.model.viewT;
        const rs = [...ND.model.boats.values()].filter((r) => r.length);
        // More is held than shown (3 h either side): nothing after the time shown is drawn.
        const shown = ND.view.all.filter((b) => b.series.length);
        return {n: rs.length, after: shown.filter((b) => b.series.at(-1).t > v).length, us: ND.model.us.length};
    });
    assert.ok(back.n > 15 && back.after === 0 && back.us > 100, JSON.stringify(back));
    await page.click('#liveBtn');
    await page.locator('#timeBtn:not(.past)').waitFor();
    await page.click('#timeClose');

    // Views can change; a nemesis mark changes here only; TCFs are read only.
    await page.click('#tabbar button[data-tab="boats"]');
    await page.click('#bhead [data-sort="vmg"]'); // VMG ▲
    await page.click('#bhead [data-sort="vmg"]'); // delta VMG
    await page.locator('#bhead [data-sort="vmg"] b', {hasText: 'ΔVMC ▼'}).waitFor();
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
    await page.locator('#bhead [data-sort="vmg"] b', {hasText: 'VMC ▼'}).waitFor();
    assert.deepEqual(
        requests.filter((u) => !/tile|openstreetmap|openseamap/.test(u)),
        [],
        'no requests but map tiles'
    );
    assert.deepEqual(errors, []);
    await ctx.close();
});
