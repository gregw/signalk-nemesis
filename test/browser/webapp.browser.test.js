'use strict';
/*
 * Webapp checks in real headless Chromium (Playwright), against the plugin
 * running on replayed GC2026 AIS data behind a stand-in HTTP server.
 *
 * Screenshots go to $SHOT_DIR when set, for eyeballing layout.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;

let browser;
let srv;

test.before(async () => {
    browser = await chromium.launch();
    srv = await startDevServer({hoursIn: 6, replayOpts: {selfName: 'Kanreki'}});
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

const PHONE = {viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

async function open(device) {
    const ctx = await browser.newContext(device);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    return {ctx, page, errors};
}

async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
}

/** Layout invariants that must hold at every width. */
async function assertLayout(page) {
    const m = await page.evaluate(() => {
        const vw = window.innerWidth;
        const rect = (sel) => document.querySelector(sel).getBoundingClientRect();
        const tabs = [...document.querySelectorAll('#tabbar button')].map((b) => ({
            r: b.getBoundingClientRect(),
            fits: b.scrollWidth <= b.clientWidth
        }));
        return {
            vw,
            vh: window.innerHeight,
            scrollW: document.scrollingElement.scrollWidth,
            docH: document.scrollingElement.scrollHeight,
            tabs: tabs.map(({r, fits}) => ({l: r.left, r: r.right, h: r.height, fits})),
            stage: rect('.stage')
        };
    });
    assert.ok(m.scrollW <= m.vw, `no horizontal page scroll (${m.scrollW} > ${m.vw})`);
    assert.ok(m.docH <= m.vh + 1, `page itself does not scroll vertically (${m.docH} > ${m.vh})`);
    assert.equal(m.tabs.length, 5, 'Chart, Boats, Vectors, Race and the Setup gear');
    assert.deepEqual(
        await page.$$eval('#tabbar button', (bs) => bs.map((b) => [b.dataset.tab, b.textContent.trim()])),
        [
            ['geo', 'Chart'],
            ['boats', 'Boats'],
            ['vectors', 'Vectors'],
            ['tcf', 'Race'],
            ['setup', '\u2699']
        ]
    );
    for (const t of m.tabs) {
        assert.ok(t.l >= 0 && t.r <= m.vw, 'tab inside viewport');
        assert.ok(t.fits, 'tab label not clipped');
        assert.ok(t.h >= 30, `tab tall enough to tap (${t.h}px)`);
    }
    assert.ok(m.stage.height > m.vh * 0.4, `stage gets most of the height (${m.stage.height}px)`);
}

test('phone: loads live data, shows the fleet, layout fits', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.selectOption('#showSel', 'all');
    const rows = page.locator('#blist .brow[data-id]');
    await rows.first().waitFor();
    const n = await rows.count();
    assert.ok(n > 3, `fleet rows ${n}`);
    assert.equal(await page.locator('#blist .brow.us').count(), 1, 'our own row');
    // Our row is named for our vessel, not "Us".
    assert.equal(await page.locator('#blist .brow.us .bn').textContent(), 'Kanreki');
    // Help is one link to the wiki beside the title; no per-tab (i) buttons, no boat count.
    assert.match(await page.getAttribute('#helpLink', 'href'), /github\.com\/gregw\/signalk-nemesis\/wiki\//);
    assert.equal(await page.locator('.info, #fleetCount').count(), 0);
    assert.deepEqual(await page.locator('#bhead .bh-col b').allTextContents(), ['VMC', 'Lead']);
    // The top bar is two lines on a phone: title and time, then Show and Up unlabelled.
    const bar = await page.evaluate(() => {
        const r = (s) => document.querySelector(s).getBoundingClientRect();
        return {
            top: r('.topbar'),
            time: r('#timeBtn'),
            name: r('.brand .name'),
            sels: ['#showSel', '#upSel'].map(r),
            labels: document.querySelectorAll('.topbar .ctl-label').length
        };
    });
    assert.equal(bar.labels, 0, 'no labels on the selectors');
    assert.ok(Math.abs(bar.time.top - bar.name.top) < 20, 'time button beside the title');
    const ys = bar.sels.map((r) => Math.round(r.top));
    assert.ok(Math.max(...ys) - Math.min(...ys) < 4, `selectors on one line ${ys}`);
    assert.ok(bar.sels[0].top > bar.time.bottom - 4, 'selectors under the title line');
    assert.ok(bar.top.height < 100, `top bar height ${bar.top.height}`);
    assert.equal(await page.locator('#upSel option:checked').textContent(), '↑ Waypoint');
    // Strip charts read left to right: the latest dot at the right, its value at the right edge.
    const charts = await page.evaluate(() =>
        [...document.querySelectorAll('#blist .brow[data-id] .chart')]
            .map((c) => {
                const box = c.getBoundingClientRect();
                const dot = c.querySelector('.spk .dot');
                const cv = c.querySelector('.cv');
                if (!dot || !cv) return null;
                const d = dot.getBoundingClientRect();
                return {
                    dotX: (d.left + d.width / 2 - box.left) / box.width,
                    cvRight: (box.right - cv.getBoundingClientRect().right) / box.width
                };
            })
            .filter(Boolean)
    );
    assert.ok(charts.length > 4, `charts ${charts.length}`);
    const atRight = charts.filter((c) => c.dotX > 0.8).length;
    assert.ok(atRight >= charts.length * 0.8, `latest dots at the right: ${atRight} of ${charts.length}`);
    assert.ok(
        charts.every((c) => c.cvRight < 0.05),
        'values at the right edge'
    );
    // Values reach the UI converted from SI: SOG in kn, COG in whole degrees.
    const other = await page.locator('#blist .brow[data-id]:not(.us)').first().textContent();
    assert.match(other, /\d+\.\dkn \d{3}°/);
    await assertLayout(page);
    await shot(page, 'phone-all');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('tablet: layout fits', async () => {
    const {ctx, page, errors} = await open(TABLET);
    await page.selectOption('#showSel', 'all');
    await page.locator('#blist .brow[data-id]').first().waitFor();
    await assertLayout(page);
    await shot(page, 'tablet-all');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('tapping the nemesis button persists on the server and survives reload', async () => {
    const {ctx, page} = await open(PHONE);
    await page.selectOption('#showSel', 'all');
    const row = page.locator('#blist .brow[data-id]:not(.us)').first();
    await row.waitFor();
    const id = await row.getAttribute('data-id');
    await row.locator('.bico').tap();
    await page.locator(`#blist .brow[data-id="${id}"] .bico.nem`).waitFor();
    await waitFor(async () => (await srvUser()).nemesis.includes(id), 'server recorded nemesis');

    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    // Show filter was remembered (localStorage) and the default Nemeses view lists the boat.
    await page.selectOption('#showSel', 'nemeses');
    await page.locator(`#blist .brow[data-id="${id}"] .bico.nem`).waitFor();
    assert.equal(await page.locator('#blist .brow[data-id]').count(), 2, 'us and the nemesis');
    await shot(page, 'phone-nemeses');

    // Untoggle so other tests start clean.
    await page.locator(`#blist .brow[data-id="${id}"] .bico`).tap();
    await waitFor(async () => !(await srvUser()).nemesis.includes(id), 'server cleared nemesis');
    await ctx.close();
});

test("a stored Show value no longer offered (the old 'nemesi') falls back to Nemeses", async () => {
    const ctx = await browser.newContext(PHONE);
    await ctx.addInitScript(() => localStorage.setItem('nd_prefs', JSON.stringify({show: 'nemesi'})));
    const page = await ctx.newPage();
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.locator('#showSel').inputValue(), 'nemeses');
    assert.equal(await page.locator('#showSel option:checked').textContent(), 'Nemeses');
    assert.equal(await page.locator('#blist .brow[data-id]').count(), 1, 'just us: no nemeses yet');
    await ctx.close();
});

test('list scroll position survives re-renders from polling', async () => {
    const {ctx, page} = await open({...PHONE, viewport: {width: 390, height: 500}});
    await page.selectOption('#showSel', 'all');
    await page.locator('#blist .brow[data-id]').first().waitFor();
    const scrollable = await page.$eval('#blist', (el) => el.scrollHeight > el.clientHeight + 50);
    assert.ok(scrollable, 'list is long enough to scroll at this height');
    // Tag the current row nodes; a re-render replaces them.
    await page.$eval('#blist', (el) => {
        el.scrollTop = 120;
        el.querySelector('.brow[data-id]').dataset.old = '1';
    });
    await page.waitForTimeout(POLL * 4); // several polls and re-renders
    assert.equal(await page.locator('#blist [data-old]').count(), 0, 'list was re-rendered');
    assert.equal(await page.$eval('#blist', (el) => el.scrollTop), 120);
    await ctx.close();
});

test('server outage shows stale, keeps last data, and recovers', async () => {
    const {ctx, page} = await open(PHONE);
    await page.selectOption('#showSel', 'all');
    await page.locator('#blist .brow[data-id]').first().waitFor();
    const before = await page.locator('#blist .brow[data-id]').count();

    srv.setFail(503);
    await page.locator('#conn', {hasText: 'stale'}).waitFor();
    assert.equal(await page.locator('#blist .brow[data-id]').count(), before, 'last data still shown');
    await shot(page, 'phone-stale');

    srv.setFail(null);
    // Backoff is short with a 300 ms poll, so recovery is quick.
    await page.locator('#conn', {hasText: 'live'}).waitFor({timeout: 10000});
    await ctx.close();
});

test('401 from the server (security on, not logged in) shows login needed, then recovers', async () => {
    const {ctx, page} = await open(PHONE);
    srv.setFail(401);
    await page.locator('#conn', {hasText: 'login needed'}).waitFor();
    await shot(page, 'phone-login');
    srv.setFail(null);
    await page.locator('#conn', {hasText: 'live'}).waitFor({timeout: 10000});
    await ctx.close();
});

/** User state read through the plugin's own REST handler, as the webapp would. */
async function srvUser() {
    return (await srv.app.call('GET', '/signalk/v1/api/nemesis/user')).body;
}

async function waitFor(cond, what, timeoutMs = 3000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await cond()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('timed out waiting for ' + what);
}

test('polls every 15 s, sooner after a failure, only for what is new, and not while hidden', async () => {
    const ctx = await browser.newContext(PHONE);
    const page = await ctx.newPage();
    // The clock is ours, so the test need not wait.
    await page.clock.install();
    const asked = [];
    page.on('request', (r) => /\/nemesis\/(snapshot|tracks)/.test(r.url()) && asked.push(r.url().split('/nemesis')[1]));
    const settled = async (n) => {
        for (let i = 0; i < 100 && asked.length < n; i++) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 200)); // the answer handled, the next poll set
    };
    await page.goto(srv.url);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await settled(2);
    assert.equal(asked.length, 2);
    assert.doesNotMatch(asked[1], /after=/);
    await page.clock.runFor(14000);
    await settled(2);
    assert.equal(asked.length, 2, 'nothing within 14 s');
    await page.clock.runFor(1500);
    await settled(4);
    assert.equal(asked.length, 4, 'a poll at 15 s');
    assert.match(asked[3], /^\/tracks\?periodS=\d+&after=/);

    // A failed poll is tried again after 5 s.
    await page.route('**/nemesis/snapshot*', (r) => r.abort());
    await page.clock.runFor(15500);
    await settled(5);
    await page.unroute('**/nemesis/snapshot*');
    await page.clock.runFor(5500);
    await settled(7);
    assert.equal(asked.length, 7, 'again 5 s after a failure');

    // Hidden: the poll due is the last; shown again: one at once.
    const setHidden = (h) =>
        page.evaluate((v) => {
            Object.defineProperty(document, 'hidden', {value: v, configurable: true});
            document.dispatchEvent(new Event('visibilitychange'));
        }, h);
    await setHidden(true);
    await page.clock.runFor(60000);
    await settled(9);
    const n = asked.length;
    assert.ok(n <= 9, `${n - 7} requests once hidden`);
    await page.clock.runFor(120000);
    await settled(n);
    assert.equal(asked.length, n, 'none while hidden');
    await setHidden(false);
    await settled(n + 2);
    assert.equal(asked.length, n + 2, 'at once when shown');
    await ctx.close();
});
