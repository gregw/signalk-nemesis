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

test('View, Current: the legend steps through the maps held; moving the time goes back to its own', async () => {
    const DAY = 86400e3;
    const days = [3, 2, 1, 0].map((k) => new Date(mapT - k * DAY));
    const stamps = days.map((d) => d.toISOString().replace(/[-:]/g, '').slice(0, 15));
    const names = days.map((d) => d.toLocaleDateString('en-AU', {day: 'numeric', month: 'short'}));
    // Each day's map its own strength, 0.5 to 2 kn, to know which is drawn.
    const map = (k) => {
        const n = 101 * 141;
        const v = Array(n).fill(0.5 * (k + 1) * KN);
        return {t: +days[k], lat0: -48, lon0: 142, d: 0.2, w: 101, h: 141, u: Array(n).fill(0), v};
    };
    for (const [name, device] of [
        ['phone', PHONE],
        ['tablet', {viewport: {width: 1024, height: 768}, hasTouch: true}]
    ]) {
        const ctx = await browser.newContext(device);
        const page = await ctx.newPage();
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        let held = stamps.length;
        await page.route('**/nemesis/snapshot*', async (route) => {
            const r = await route.fetch();
            const maps = stamps.map((f, k) => ({f, t: +days[k]})).slice(-held);
            await route.fulfill({response: r, json: {...(await r.json()), current: {maps, state: 'ok', error: null}}});
        });
        let slow = null; // a map's answer held back
        await page.route('**/nemesis/current/map*', async (route) => {
            const k = stamps.indexOf(new URL(route.request().url()).searchParams.get('f'));
            if (slow) await slow;
            await route.fulfill({json: map(k)});
        });
        await page.addInitScript(() =>
            localStorage.setItem('nd_prefs', JSON.stringify({tab: 'geo', current: true, up: 'north'}))
        );
        await page.goto(srv.url + '?poll=' + POLL);
        const legend = (k) =>
            page.locator('#curlegend text', {hasText: `max ${(0.5 * (k + 1)).toFixed(1)} kn`}).waitFor();
        const shows = async (k) => {
            await legend(k);
            assert.equal(await page.textContent('#curDay'), names[k]);
            assert.match(await page.textContent('#mapLine'), new RegExp(`current ${names[k]}`));
            assert.equal(await page.isDisabled('#curPrev'), k === 0);
            assert.equal(await page.isDisabled('#curNext'), k === 3);
        };
        const age = async () => Number(/^current (\d+) hours old$/.exec(await page.textContent('#curage'))[1]);
        await shows(3);
        const a = await age();
        // On the legend's backing, a finger wide, clear of the rows and of each other.
        const box = await page.evaluate(() => {
            const b = (q) => document.querySelector(q).getBoundingClientRect();
            const [k, p, d, n, l, m] = ['.curback', '#curPrev', '#curDay', '#curNext', '#curlegend', '#map'].map(b);
            return {
                on: [p, d, n].every((x) => x.left >= k.left && x.right <= k.right && x.top >= k.top),
                clear: [p, n].every((x) => x.bottom <= l.top + 2) && p.right <= d.left && d.right <= n.left,
                finger: [p, n].every((x) => x.width >= 44 && x.height >= 36),
                map: k.right <= m.right && k.top >= m.top
            };
        });
        assert.deepEqual(box, {on: true, clear: true, finger: true, map: true});
        if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, `current-step-${name}.png`)});
        // Back a day: one not read yet. The one shown stays, and the buttons, until it is.
        const sel = await page.evaluate(() => {
            const b = ND.view.all.find((x) => !x.isUs && x.cur);
            ND.select(b.id, 100, 200);
            document.getElementById('tipClose').dispatchEvent(new Event('pointerdown'));
            document.getElementById('tipClose').click();
            return ND.view.sel;
        });
        assert.ok(sel);
        const chart = () => page.evaluate(() => ({...ND.tabs.geo.state(), viewT: ND.model.viewT, sel: ND.view.sel}));
        const before = await chart();
        let go;
        slow = new Promise((resolve) => (go = resolve));
        await page.tap('#curPrev');
        await page.locator('#wait-current[data-state="wait"]').waitFor();
        assert.equal(await page.textContent('#curDay'), names[2]);
        await legend(3);
        assert.equal(await age(), a, 'the age of the one drawn');
        go();
        slow = null;
        await shows(2);
        assert.equal(await age(), a + 24);
        const after = await chart();
        for (const k of ['zoom', 'viewT', 'sel']) assert.deepEqual(after[k], before[k], `${k} as it was`);
        await page.tap('#curPrev');
        await shows(1);
        await page.tap('#curPrev');
        await shows(0);
        await page.waitForTimeout(4 * POLL);
        await shows(0); // through polls
        await page.tap('#curNext');
        await shows(1);
        // The time moved: the map for that time.
        await page.click('#timeBack');
        await shows(3);
        // Moved and put back while another tab is shown: the same.
        await page.click('#timeFwd');
        await page.tap('#curPrev');
        await shows(2);
        await page.click('#tabbar button[data-tab="boats"]');
        await page.click('#timeBack');
        await page.click('#timeFwd');
        assert.equal(await page.evaluate(() => ND.model.viewT), null, 'live again');
        await page.click('#tabbar button[data-tab="geo"]');
        await shows(3);
        // Live, left alone for 5 minutes since the last step: back by itself.
        const later = (min) =>
            page.evaluate((ms) => {
                const now = Date.now;
                Date.now = () => now() + ms;
            }, min * 60e3);
        await page.tap('#curPrev');
        await shows(2);
        await later(4);
        await page.tap('#curPrev');
        await shows(1);
        await later(4);
        await page.waitForTimeout(3 * POLL);
        await shows(1); // 8 after the first step, 4 after the last
        await later(1);
        await shows(3);
        // Looking back, it stays.
        await page.click('#timeBack');
        await shows(3);
        await page.tap('#curPrev');
        await shows(2);
        await later(6);
        await page.waitForTimeout(3 * POLL);
        await shows(2);
        // Only one held: nothing to step through.
        held = 1;
        await page.locator('#curstep').waitFor({state: 'hidden'});
        await legend(3);
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('View, Current: the legend steps back to maps from before the start, fetched when asked for', async () => {
    // GC2026's start is real; the maps from it, listed as IMOS does.
    const probe = await startDevServer({hoursIn: 24, replayOpts: {dataDir: tmpdir()}});
    const start = (await probe.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body.start.t;
    await probe.close();
    const DAY = 86400e3;
    // The replay's start is a day before now, at any time of day: the last map before it is the
    // race's first, and those from 7.5 days before it (lib/current.js backTo) can be stepped to.
    const day0 = Math.floor(start / DAY) * DAY;
    const last = -Math.floor(7.5 - (start - day0) / DAY);
    const at = (d) => new Date(day0 + d * DAY).toISOString().replace(/[-:]/g, '').slice(0, 15);
    const name = (d) => new Date(day0 + d * DAY).toLocaleDateString('en-AU', {day: 'numeric', month: 'short'});
    const ocean = oceanSim({days: [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0].map(at), field: () => [0.4, 0.4]});
    let open = Promise.resolve();
    const fetch = async (...a) => {
        await open;
        return ocean.fetch(...a);
    };
    const mine = await startDevServer({hoursIn: 24, replayOpts: {dataDir: tmpdir(), fetch}});
    const ctx = await browser.newContext(PHONE);
    try {
        const page = await ctx.newPage();
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript(() =>
            localStorage.setItem('nd_prefs', JSON.stringify({tab: 'geo', current: true, up: 'north'}))
        );
        await page.goto(mine.url + '?poll=' + POLL);
        const shows = (d) => page.locator('#mapLine', {hasText: `current ${name(d)}`}).waitFor();
        await shows(0);
        await page.locator('#curstep').waitFor(); // one map held, more to be had
        const got = () => ocean.log.filter((u) => u.includes('.ascii')).length;
        assert.equal(got(), 1, 'the others not fetched yet');
        // Fetching: said so, the map shown staying.
        let go;
        open = new Promise((resolve) => (go = resolve));
        await page.tap('#curPrev');
        await page.locator('#wait-current[data-state="wait"]').waitFor();
        await page.waitForTimeout(3 * POLL);
        await shows(0);
        assert.equal(await page.locator('#wait-current').getAttribute('data-state'), 'wait');
        go();
        await shows(-1);
        assert.equal(await page.textContent('#curDay'), name(-1));
        await page.locator('#wait-current[data-state=""]').waitFor({state: 'attached'});
        assert.equal(got(), 2, 'one a step');
        for (let d = -2; d >= last; d--) {
            await page.tap('#curPrev');
            await shows(d);
        }
        assert.ok(await page.isDisabled('#curPrev'), 'a week before the start: no further');
        // Forward again: held.
        await page.tap('#curNext');
        await shows(last + 1);
        assert.equal(got(), 1 - last);
        // Asked for, then the time moved: the map for that time, and it stays.
        await page.tap('#curPrev');
        await shows(last);
        await page.click('#timeBack');
        await shows(0);
        await page.waitForTimeout(3 * POLL);
        await shows(0);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
        await mine.close();
    }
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
    // View, Contrast: the arrows' pale edges, and the legend's.
    const curEdges = () => page.locator('#mapcurrent .curedge, #curlegend .curedge').count();
    assert.ok((await curEdges()) >= 3);
    await page.click('#viewBtn');
    await page.uncheck('#edgeChk'); // on White too, where only the current has them
    assert.equal(await curEdges(), 0);
    assert.equal(await page.locator('#mapcurrent .curline').count(), 5);
    await page.check('#edgeChk');
    assert.ok((await curEdges()) >= 3);
    await page.click('#viewBtn');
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
