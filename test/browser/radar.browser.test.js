'use strict';
/*
 * Radar in headless Chromium against the plugin replaying GC2026 at 24 h, with a fake of
 * the Bureau's FTP service (test/sim/ftp-sim.js, bom-sim.js; made-up sites near our boat):
 * Setup, Weather lists the radars nearest first and ticks one; the Chart draws its coverage,
 * a mark at the radar and its frame, the frame's centre on the mark; View, Radar hides it
 * all; looking 30 minutes back shows a frame held from then, never fetching; 50 back, none
 * but the coverage; the phone layout fits.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {ftpSim} = require('../sim/ftp-sim');
const fs = require('node:fs');
const {siteFiles, addFrame, png, frameName} = require('../sim/bom-sim');
const {tmpdir} = require('../sim/tmpdir');
const geo = require('../../lib/geo');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 360, height: 740}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

let browser;
let srv;
let ftp;
let near; // the radar nearest our boat

test.before(async () => {
    browser = await chromium.launch();
    // Our boat's position at 24 h, for radars round it.
    const probe = await startDevServer({hoursIn: 24, replayOpts: {dataDir: tmpdir()}});
    const own = (await probe.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body.own;
    await probe.close();
    near = {id: 28, name: 'Nearby', ...geo.destination(own, Math.PI / 4, 40e3), coverKm: 120};
    const far = {id: 71, name: 'Faraway', ...geo.destination(own, Math.PI, 300e3)};
    const mid = {id: 4, name: 'Midway', ...geo.destination(own, 1.5 * Math.PI, 150e3)};
    const files = siteFiles([far, near, mid]);
    // A blue block on the radar's own pixel, 8 x 8 round (256, 256).
    addFrame(files, near.id, 128, Date.now() - 2 * 60e3, [{x: 252, y: 252, size: 8, rgba: [0, 60, 255, 255]}]);
    ftp = await ftpSim({files});
    // A frame held from 33 minutes ago (fetched then, kept for the history), red: the FTP
    // service no longer has it.
    const dataDir = tmpdir();
    fs.mkdirSync(path.join(dataDir, 'radar'), {recursive: true});
    // Held at 128 and 256 km; not at 64 or 512.
    for (const km of [128, 256])
        fs.writeFileSync(
            path.join(dataDir, 'radar', frameName(near.id, km, Date.now() - 33 * 60e3)),
            png([{x: 252, y: 252, size: 8, rgba: [255, 0, 0, 255]}])
        );
    srv = await startDevServer({
        hoursIn: 24,
        replayOpts: {dataDir, radar: {host: '127.0.0.1', port: ftp.port}}
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
    await ftp?.close();
});

async function open(device, prefs) {
    const ctx = await browser.newContext(device);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    if (prefs) await page.addInitScript((p) => localStorage.setItem('nd_prefs', JSON.stringify(p)), prefs);
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    return {ctx, page, errors};
}

async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
}

test('Setup, Weather: the list nearest first; tick a radar; the Chart shows it near now only', async () => {
    const {ctx, page, errors} = await open(TABLET);
    // Snapshot polls saying this page shows radar images (radar=1).
    let asks = 0;
    page.on('request', (r) => {
        if (/\/snapshot\?radar=\d+/.test(r.url())) asks++;
    });
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="radar"]');
    await page.locator('#radarList .rrow').nth(2).waitFor();
    assert.deepEqual(await page.locator('#radarList .rrow b').allTextContents(), ['Nearby', 'Midway', 'Faraway']);
    assert.match(await page.textContent('#radarStatus'), /No radar ticked/);
    assert.equal(await page.locator('#radarRange').count(), 0, 'the range is picked on the Chart');
    await page.check('#radarList input[data-id="28"]');
    await page.locator('#radarList .rrow.on', {hasText: 'Nearby'}).waitFor();
    // Ticked, but no Chart showing it: nothing fetched.
    await page.locator('#radarStatus', {hasText: 'fetched only while a Chart shows radar'}).waitFor();
    await page.waitForTimeout(4 * POLL);
    assert.ok(!ftp.log.some((l) => l.startsWith('NLST')), 'no frames listed while on Setup');
    assert.equal(asks, 0, 'Setup does not ask for images');
    await shot(page, 'tablet-setup-radar');

    // The Chart: north up, the frame under the tracks, its blue block on the radar's mark.
    await page.click('#tabbar button[data-tab="geo"]');
    await page.selectOption('#upSel', 'north');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'attached'});
    // The range selector beside the basemap: every range near now, 128 km at first.
    await page.locator('#radarRangeSel').waitFor({state: 'visible'});
    assert.equal(await page.inputValue('#radarRangeSel'), '128');
    assert.deepEqual(await page.$$eval('#radarRangeSel option', (os) => os.map((o) => [o.textContent, o.disabled])), [
        ['64 km', false],
        ['128 km', false],
        ['256 km', false],
        ['512 km', false]
    ]);
    assert.equal(await page.locator('#mapradar path.radarcov').count(), 1, 'its coverage');
    // The range ring: round the radar at 128 km, so it about touches the image's edges (the
    // image spans the range each way; on Mercator its square's corners bulge a little past
    // the ring's, so within a few frame pixels), and centred on the radar's mark.
    const fit = await page.evaluate(() => {
        const r = document.querySelector('#mapradar path.radarring').getBoundingClientRect();
        const i = document.querySelector('#mapradar image.radarimg').getBoundingClientRect();
        const m = document.querySelector('#mapradar .radarsite rect').getBoundingClientRect();
        return {
            r: [r.left, r.top, r.right, r.bottom],
            i: [i.left, i.top, i.right, i.bottom],
            c: [(r.left + r.right) / 2, (r.top + r.bottom) / 2],
            m: [m.x + m.width / 2, m.y + m.height / 2],
            px: i.width / 512
        };
    });
    fit.r.forEach((v, k) =>
        assert.ok(Math.abs(v - fit.i[k]) <= Math.max(3, 5 * fit.px), `ring by the image edge: ${JSON.stringify(fit)}`)
    );
    // The ring's box is centred east-west on the mark; north-south Mercator stretches the
    // south half (southern hemisphere), so its centre sits a little south.
    assert.ok(Math.abs(fit.c[0] - fit.m[0]) <= 3, `ring centred: ${JSON.stringify(fit)}`);
    assert.ok(
        fit.c[1] >= fit.m[1] && fit.c[1] - fit.m[1] < 0.05 * (fit.r[3] - fit.r[1]),
        `ring centred: ${JSON.stringify(fit)}`
    );
    assert.equal(await page.locator('#mapradar .radarsite').count(), 1, 'its mark');
    // Its name only with View, Labels (off at first), as the boats'.
    assert.equal(await page.locator('#mapradar .radarsite text').count(), 0, 'no name with Labels off');
    await page.click('#viewBtn');
    await page.check('#namesChk');
    await page.locator('#mapradar .radarsite text', {hasText: 'Nearby radar'}).waitFor({state: 'attached'});
    await page.locator('#mapradar text.radarringlbl', {hasText: '128 km'}).waitFor({state: 'attached'});
    await page.uncheck('#namesChk');
    await page.locator('#mapradar .radarsite text').waitFor({state: 'detached'});
    await page.click('#viewBtn');
    assert.match(await page.textContent('#mapLine'), /radar \d\d:\d\d/);
    assert.match(await page.textContent('#mapoverlay'), /Bureau of Meteorology/);
    // Where the blue block is drawn: the resampled image's blue pixels, mapped to the screen.
    const at = await page.evaluate(async () => {
        const im = document.querySelector('#mapradar image.radarimg');
        const r = im.getBoundingClientRect();
        const bmp = await createImageBitmap(await (await fetch(im.getAttribute('href'))).blob());
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
        let n = 0;
        let sx = 0;
        let sy = 0;
        for (let y = 0; y < bmp.height; y++)
            for (let x = 0; x < bmp.width; x++) {
                const o = (y * bmp.width + x) * 4;
                if (d[o + 3] > 128 && d[o + 2] > 200 && d[o] < 50) {
                    n++;
                    sx += x + 0.5;
                    sy += y + 0.5;
                }
            }
        const m = document.querySelector('#mapradar .radarsite rect').getBoundingClientRect();
        return {
            n,
            px: r.width / bmp.width, // screen px per resampled pixel
            block: [r.x + (sx / n / bmp.width) * r.width, r.y + (sy / n / bmp.height) * r.height],
            mark: [m.x + m.width / 2, m.y + m.height / 2]
        };
    });
    assert.ok(at.n > 20, `the block is in the image (${at.n} px)`);
    const off = Math.hypot(at.block[0] - at.mark[0], at.block[1] - at.mark[1]);
    // Within a resampled pixel (the frame is resampled to 512 px wide; zoomed in, one is many
    // screen px).
    assert.ok(off <= Math.max(3, at.px), `block on the mark: ${JSON.stringify(at)}`);
    await shot(page, 'tablet-chart-radar');

    // 30 minutes back: the frame held from then (red), from the server's store; none fetched.
    assert.ok(asks > 0, 'the Chart asks for images');
    const liveHref = await page.getAttribute('#mapradar image.radarimg', 'href');
    let ats = 0;
    page.on('request', (r) => {
        if (/\/snapshot\?(.*&)?at=\d+/.test(r.url())) ats++;
    });
    const retrs = ftp.log.filter((l) => l.startsWith('RETR')).length;
    for (let i = 0; i < 3; i++) await page.click('#timeBack');
    await page.waitForFunction((h) => {
        const im = document.querySelector('#mapradar image.radarimg');
        return im && im.getAttribute('href') !== h;
    }, liveHref);
    const red = await page.evaluate(async () => {
        const im = document.querySelector('#mapradar image.radarimg');
        const bmp = await createImageBitmap(await (await fetch(im.getAttribute('href'))).blob());
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
        let n = 0;
        for (let o = 0; o < d.length; o += 4) if (d[o + 3] > 128 && d[o] > 200 && d[o + 2] < 50) n++;
        return n;
    });
    assert.ok(red > 20, `the frame from then (${red} red px)`);
    assert.match(await page.textContent('#mapLine'), /radar \d\d:\d\d/);
    assert.ok(ats > 0, 'the poll says the time shown');
    await page.waitForTimeout(2 * POLL);
    const before = asks;
    await page.waitForTimeout(4 * POLL);
    assert.equal(asks, before, 'looking 30 minutes back: no images wanted');
    assert.equal(ftp.log.filter((l) => l.startsWith('RETR')).length, retrs, 'none fetched for the past');
    // The selector offers the ranges held from then.
    await page.waitForFunction(() => document.querySelector('#radarRangeSel option[value="64"]')?.disabled);
    assert.deepEqual(await page.$$eval('#radarRangeSel option', (os) => os.map((o) => [o.value, o.disabled])), [
        ['64', true],
        ['128', false],
        ['256', false],
        ['512', true]
    ]);
    // 50 minutes back: nothing held from then, none shown; the coverage stays.
    for (let i = 0; i < 2; i++) await page.click('#timeBack');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'detached'});
    assert.equal(await page.locator('#mapradar path.radarcov').count(), 1);
    assert.doesNotMatch(await page.textContent('#mapLine'), /radar/);
    await page.locator('#radarRangeSel').waitFor({state: 'hidden'});
    for (let i = 0; i < 2; i++) await page.click('#timeFwd');
    for (let i = 0; i < 4; i++) if (!(await page.isDisabled('#timeFwd'))) await page.click('#timeFwd');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'attached'});

    // 256 km picked on this screen: asked for at 256 km, fetched (none at 256 on the service
    // now: no image); kept over a reload; back to 128.
    const n256 = ftp.log.length;
    const ringW = async () =>
        page.evaluate(() => document.querySelector('#mapradar path.radarring').getBoundingClientRect().width);
    const w128 = await ringW();
    await page.selectOption('#radarRangeSel', '256');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'detached'});
    const w256 = await ringW();
    assert.ok(Math.abs(w256 / w128 - 2) < 0.02, `the ring doubles: ${w128} to ${w256}`);
    for (let i = 0; i < 100 && !ftp.log.slice(n256).some((l) => l.includes('IDR282')); i++)
        await page.waitForTimeout(50);
    assert.ok(
        ftp.log.slice(n256).some((l) => l.includes('IDR282')),
        'the 256 km product listed'
    );
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#radarRangeSel').waitFor({state: 'visible'});
    assert.equal(await page.inputValue('#radarRangeSel'), '256');
    await page.selectOption('#radarRangeSel', '128');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'attached'});

    // View, Radar unticked: nothing drawn, kept over a reload.
    await page.click('#viewBtn');
    assert.equal(await page.isChecked('#radarChk'), true, 'on by default');
    await page.uncheck('#radarChk');
    assert.equal(await page.locator('#mapradar > *').count(), 0);
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.waitForTimeout(3 * POLL);
    assert.equal(await page.locator('#mapradar > *').count(), 0);
    await page.click('#viewBtn');
    await page.check('#radarChk');
    await page.locator('#mapradar image.radarimg').waitFor({state: 'attached'});

    // Untick the radar on Setup: the Chart's box greys out and nothing is drawn.
    await page.click('#tabbar button[data-tab="setup"]');
    await page.uncheck('#radarList input[data-id="28"]');
    await page.locator('#radarStatus', {hasText: 'No radar ticked'}).waitFor();
    await page.click('#tabbar button[data-tab="geo"]');
    await page.locator('#radarLbl.off').waitFor({state: 'attached'});
    assert.equal(await page.locator('#mapradar > *').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('phone: the Radar sub-tab fits, no page scroll sideways', async () => {
    const {ctx, page, errors} = await open(PHONE, {tab: 'radar', setupTab: 'radar'});
    await page.locator('#radarList .rrow').nth(2).waitFor();
    const m = await page.evaluate(() => ({
        vw: innerWidth,
        sw: document.scrollingElement.scrollWidth,
        sub: [...document.querySelectorAll('#subbar button')].map((b) => [b.textContent, b.scrollWidth, b.clientWidth]),
        rows: [...document.querySelectorAll('#radarList .rrow')].map((r) => r.getBoundingClientRect().right)
    }));
    assert.ok(m.sw <= m.vw, `no horizontal page scroll (${m.sw} > ${m.vw})`);
    for (const [name, sw, cw] of m.sub) assert.ok(sw <= cw, `sub-tab ${name} fits (${sw} > ${cw})`);
    for (const right of m.rows) assert.ok(right <= m.vw + 0.5, `row inside the viewport (${right})`);
    await shot(page, 'phone-setup-radar');
    assert.deepEqual(errors, []);
    await ctx.close();
});
