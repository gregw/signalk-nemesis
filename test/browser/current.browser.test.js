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
const {tmpdir} = require('../sim/tmpdir');
const CUR = require('../../public/current');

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
        const els = [...document.querySelectorAll('#mapcurrent .curline')];
        if (!els.length) return [];
        const k = els[0].getScreenCTM();
        return els
            .map((el) => el.getAttribute('d'))
            .join('')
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

test('View, Current: arrows and their legend, the right way whatever Up is; asked for only when shown', async () => {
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
    // No speeds at the arrows, Labels or not: a legend of the slowest, average and fastest.
    const legend = () => page.locator('#curlegend text').allTextContents();
    assert.deepEqual(await legend(), ['min 1.0 kn', 'avg 1.0 kn', 'max 1.0 kn']);
    await page.click('#viewBtn');
    await page.check('#namesChk');
    assert.equal(await page.locator('#mapcurrent text').count(), 0);
    await page.click('#viewBtn');
    // On the chart, clear of the age below it.
    const lb = await page.evaluate(() => {
        const [l, a, m, k] = ['#curlegend', '#curage', '#map', '.curback'].map((q) =>
            document.querySelector(q).getBoundingClientRect()
        );
        const backed = [l, a].every((x) => x.left >= k.left && x.right <= k.right && x.top >= k.top);
        return l.bottom <= a.top + 2 && k.right <= m.right && k.left > m.left && backed;
    });
    assert.ok(lb, 'the legend over the age');
    assert.match(await page.textContent('#mapoverlay'), /Current: IMOS/);
    await shot('phone-current');

    // Turned: the arrows turn with the chart.
    await page.selectOption('#upSel', 'cog');
    await page.waitForFunction(() => Math.abs(ND.tabs.geo.state().rotDeg) > 1);
    const up = await page.evaluate(() => ND.tabs.geo.state().rotDeg);
    for (const a of await arrows(page)) {
        const off = ((a.deg - (45 - up) + 540) % 360) - 180;
        assert.ok(Math.abs(off) < 1, `${a.deg} with ${up} up`);
    }
    await page.selectOption('#baseSel', 'dark');
    await shot('phone-current-dark');
    await page.selectOption('#baseSel', 'white');

    // Its age at the time shown, on the chart. Looking back 2 hours: the same map, 2 hours less old.
    const age = async () => Number(/^current (\d+) hours old$/.exec(await page.textContent('#curage'))[1]);
    const was = await age();
    assert.ok(Math.abs(was - (Date.now() - mapT) / 3600e3) <= 1, `${was} hours`);
    for (let i = 0; i < 12; i++) await page.click('#timeBack');
    await page.locator('#mapLine', {hasText: `current ${day}`}).waitFor();
    assert.equal(await age(), was - 2);
    while (!(await page.isDisabled('#timeFwd'))) await page.click('#timeFwd');
    const inside = await page.evaluate(() => {
        const [a, m] = ['curage', 'map'].map((id) => document.getElementById(id).getBoundingClientRect());
        return a.left >= m.left && a.right <= m.right && a.bottom <= m.bottom;
    });
    assert.ok(inside, 'on the chart');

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
    assert.equal(await page.locator('#mapcurrent *, #curage, #curlegend, .curback').count(), 0);
    assert.doesNotMatch(await page.textContent('#mapLine'), /current/);
    assert.doesNotMatch(await page.textContent('#mapoverlay'), /IMOS/);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('View, Current: arrows coloured by strength, on a light and the Dark basemap', async () => {
    const ctx = await browser.newContext(PHONE);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    // Stronger to the south: every strength on one chart.
    await page.route('**/current/map*', async (route) => {
        const r = await route.fetch();
        const m = await r.json();
        for (let j = 0; j < m.h; j++)
            for (let i = 0; i < m.w; i++) {
                const kn = Math.max(0, Math.min(2.6, 1.25 + (-31.3 - (m.lat0 + j * m.d)) * 0.5));
                m.u[j * m.w + i] = 0;
                m.v[j * m.w + i] = m.lon0 + i * m.d < 151 ? null : -kn * KN;
            }
        await route.fulfill({response: r, json: m});
    });
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.click('#tabbar button[data-tab="geo"]');
    await page.selectOption('#upSel', 'north');
    await page.click('#viewBtn');
    await page.check('#curChk');
    await page.click('#viewBtn');
    await page.locator('#mapcurrent .curline').first().waitFor({state: 'attached'});
    const box = await page.locator('#map').boundingBox();
    await page.evaluate(
        ([x, y]) => {
            for (let i = 0; i < 60 && ND.tabs.geo.state().zoom > 7; i++)
                document
                    .getElementById('map')
                    .dispatchEvent(
                        new WheelEvent('wheel', {deltaY: 200, clientX: x, clientY: y, bubbles: true, cancelable: true})
                    );
        },
        [box.x + box.width / 2, box.y + box.height / 2]
    );
    await page.waitForFunction(() => document.querySelectorAll('#mapcurrent .curline').length === 5);
    const many = (await arrows(page)).length;
    assert.ok(many >= 80, `${many} arrows`);
    // The legend: the range on the chart, each arrow as those on it of that strength.
    const texts = await page.locator('#curlegend text').allTextContents();
    const [lo, mid, hi] = texts.map((t) => Number(/^(?:min|avg|max) (\d\.\d) kn$/.exec(t)[1]));
    assert.ok(lo < 0.5 && mid > lo + 0.3 && hi > mid + 0.3 && hi > 2 && hi <= 2.6, texts.join());
    const drawn = await page.$$eval('#curlegend .curline', (ps) => ps.map((p) => p.getAttribute('stroke')));
    assert.deepEqual(
        drawn,
        [lo, mid, hi].filter((kn) => kn >= 0.1).map((kn) => CUR.COLORS[CUR.band(kn)])
    );
    for (const [base, name] of [
        ['white', 'COLORS'],
        ['dark', 'COLORS_DARK']
    ]) {
        await page.selectOption('#baseSel', base);
        const got = await page.$$eval('#mapcurrent .curline', (ps) =>
            ps.map((p) => [p.getAttribute('stroke'), Number(p.getAttribute('stroke-width'))])
        );
        assert.deepEqual(
            got,
            CUR[name].map((c, k) => [c, CUR.WIDTHS[k]]),
            base
        );
        if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, `phone-current-strength-${base}.png`)});
    }
    await ctx.close();
});

test('Export: Ocean current ticked as View, Current; in the review page, offline, for the time shown; left out unticked', async () => {
    const ctx = await browser.newContext({...PHONE, acceptDownloads: true});
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    sim.fail = null;
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="data"]');
    const save = async (tick) => {
        await page.click('#exportBtn');
        await page.locator('#exportGo:not([disabled])').waitFor();
        const at = await page.isChecked('#exportCur');
        await page.setChecked('#exportCur', tick);
        const box = await page.locator('.exportbox').boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= PHONE.viewport.height, 'dialog inside the screen');
        if (SHOT_DIR && tick) await page.screenshot({path: path.join(SHOT_DIR, 'export-dialog-current.png')});
        const dl = page.waitForEvent('download');
        await page.click('#exportGo');
        const d = await dl;
        const file = path.join(tmpdir(), `review-${tick}.html`);
        await d.saveAs(file);
        return {file, at};
    };
    const without = await save(false);
    const withIt = await save(true);
    assert.equal(withIt.at, false, 'as View, Current: not ticked');
    await page.evaluate(() => ND.setPrefs({current: true}));
    assert.equal((await save(true)).at, true);
    await ctx.close();

    const rctx = await browser.newContext(PHONE);
    await rctx.route('**/*', (r) => (r.request().url().startsWith('file:') ? r.continue() : r.abort()));
    const p = await rctx.newPage();
    p.setDefaultTimeout(8000);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto('file://' + withIt.file);
    await p.locator('#conn', {hasText: /^review/}).waitFor();
    await p.locator('#mapLine', {hasText: `current ${day}`}).waitFor();
    assert.ok((await arrows(p)).length > 3);
    if (SHOT_DIR) await p.screenshot({path: path.join(SHOT_DIR, 'review-current.png')});
    await p.click('#viewBtn');
    assert.ok(await p.isVisible('#curLbl'));
    await p.uncheck('#curChk');
    assert.equal(await p.locator('#mapcurrent *').count(), 0);
    await p.click('#tabbar button[data-tab="about"]');
    assert.ok(await p.isVisible('#aboutImos'), 'the source acknowledged');

    await p.goto('file://' + without.file);
    await p.locator('#conn', {hasText: /^review/}).waitFor();
    await p.click('#viewBtn');
    assert.equal(await p.isVisible('#curLbl'), false);
    assert.doesNotMatch(await p.textContent('#mapLine'), /current/);
    await p.click('#tabbar button[data-tab="about"]');
    assert.equal(await p.isVisible('#aboutImos'), false);
    assert.deepEqual(errors, []);
    await rctx.close();
});
