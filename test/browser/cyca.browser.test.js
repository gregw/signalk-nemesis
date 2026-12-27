'use strict';
/*
 * The CYCA tab in headless Chromium against the plugin replaying GC2026 at 24 h,
 * with the fake CYCA feed (test/sim/cyca-sim.js): race picker, the badge, linking
 * from a suggested chip, unlink, No AIS, persistence across reload, and phone layout.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {cycaFeed} = require('../sim/cyca-sim');
const {tmpdir} = require('../sim/tmpdir');
const {PUT_PATHS} = require('../../index');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 360, height: 740}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

let browser;
let srv;

test.before(async () => {
    browser = await chromium.launch();
    srv = await startDevServer({
        hoursIn: 24,
        replayOpts: {
            dataDir: tmpdir(),
            selfName: 'Kanreki',
            fetchFor: (shiftMs) => cycaFeed({shiftMs, clock: Date.now})
        }
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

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

async function layoutOk(page) {
    const m = await page.evaluate(() => ({
        vw: innerWidth,
        sw: document.scrollingElement.scrollWidth,
        tabs: [...document.querySelectorAll('#tabbar button')].map((b) => [
            b.textContent,
            b.scrollWidth,
            b.clientWidth
        ]),
        rows: [...document.querySelectorAll('#cycalist .crow')].map((r) => r.getBoundingClientRect().right)
    }));
    assert.ok(m.sw <= m.vw, `no horizontal page scroll (${m.sw} > ${m.vw})`);
    for (const [name, sw, cw] of m.tabs) assert.ok(sw <= cw, `tab ${name} fits (${sw} > ${cw})`);
    for (const right of m.rows) assert.ok(right <= m.vw + 0.5, `row inside the viewport (${right})`);
}

test('pick the race, link from a suggestion, unlink, No AIS; state survives reload', async () => {
    const {ctx, page, errors} = await open(TABLET);
    const badge = page.locator('#tabbar button[data-tab="setup"]');
    assert.equal(await badge.evaluate((b) => b.classList.contains('attn')), false, 'no badge with no race');
    await badge.click();
    await page.click('#subbar button[data-tab="cyca"]');
    await page.locator('#cycaRace option', {hasText: 'we are entered'}).waitFor({state: 'attached'});
    assert.match(await page.textContent('#cycaStatus'), /Pick the race/);
    // On a wide screen the race picker is as wide as its names, Refresh straight after.
    const [s, b] = [await page.locator('#cycaRace').boundingBox(), await page.locator('#cycaRefresh').boundingBox()];
    assert.ok(s.width < 500, `race picker not stretched: ${s.width}px`);
    assert.ok(b.x - (s.x + s.width) < 12 && Math.abs(b.y - s.y) < 10, 'Refresh right after the picker');
    await page.selectOption('#cycaRace', '194');
    await page.locator('#cycaStatus', {hasText: 'last fetch'}).waitFor();
    // AIS names equal CYCA names in the replay: boats heard on AIS get a suggestion.
    await page.locator('#tabbar button.attn[data-tab="setup"]').waitFor();
    const first = page.locator('#cycalist .crow.attn').first();
    const name = await first.locator('.cname b').textContent();
    await shot(page, 'cyca-tablet');
    // The Pick AIS list: named boats first, then those known only by MMSI.
    const opts = await first.locator('select option').allTextContents();
    const named = opts.slice(1).map((o) => !/^\d+ \(/.test(o));
    assert.ok(named.indexOf(false) < 0 || named.slice(named.indexOf(false)).every((n) => !n), opts.join('|'));
    await first.locator('button.cand.rec').first().click();
    const row = page.locator('#cycalist .crow', {has: page.locator('.cname b', {hasText: name})});
    await row.locator('.linked').waitFor();
    assert.match(await row.locator('.linked').textContent(), new RegExp(name));
    // Its TCF can be set here: kept on the linked AIS boat.
    const tin = row.locator('input.tcfin');
    const mmsi = await tin.getAttribute('data-id');
    assert.match(mmsi, /^\d{9}$/);
    await tin.fill('1.123');
    await tin.press('Enter');
    const user = async () => (await srv.app.call('GET', '/signalk/v1/api/nemesis/user')).body;
    for (let i = 0; i < 50 && (await user()).tcf[mmsi] !== 1.123; i++) await page.waitForTimeout(100);
    assert.equal((await user()).tcf[mmsi], 1.123);
    await page.locator('#cycalist input.tcfin[value="1.123"]').waitFor({state: 'attached'});

    // Its design after its name in the popup, and ours.
    await page.waitForFunction((id) => ND.view.all.some((b) => b.id === id && b.design), mmsi);
    const heads = await page.evaluate((id) => {
        const us = ND.view.all.find((b) => b.isUs).id;
        return [id, us].map((x) => {
            ND.select(x);
            const tip = document.querySelector('#tip');
            const design = tip.querySelector('#tipDesign');
            return {name: tip.querySelector('b').textContent, design: design.textContent, h: design.offsetHeight};
        });
    }, mmsi);
    assert.equal(heads[0].name, name);
    assert.match(heads[0].design, /^S&S \d+$/, 'escaped once');
    assert.equal(heads[1].design, 'Cookson 12');
    await shot(page, 'popup-design');

    // Survives a reload: the plugin holds the race and the link.
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await row.locator('.linked').waitFor();
    assert.equal(await page.inputValue('#cycaRace'), '194');

    await row.locator('button[data-act="unlink"]').click();
    await row.locator('button.cand').first().waitFor();
    await row.locator('button[data-act="noais"]').click();
    await row.locator('.noais').waitFor();
    assert.equal(await row.evaluate((r) => r.classList.contains('attn')), false);
    await row.locator('button[data-act="noais"]').click();
    await row.locator('button.cand').first().waitFor();

    // Load the whole race: every boat's track from the start, on request.
    assert.equal(await page.textContent('#cycaLoadMsg'), '');
    await page.click('#cycaLoad');
    await page.locator('#cycaLoadMsg', {hasText: /^\d+ tracker fix(es)? loaded$/}).waitFor({timeout: 20000});
    assert.equal(await page.locator('#cycaLoad').isDisabled(), false);
    await shot(page, 'cyca-loaded');
    const subs = await page.locator('#cycalist .cand-sub').allTextContents();
    assert.ok(
        subs.length > 5 && !subs.some((t) => t.includes('&')),
        `no escaped entities: ${subs.find((t) => t.includes('&'))}`
    );
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('phone: the tab bar and the table fit, and an open pick list is not rebuilt', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="cyca"]');
    await page.locator('#cycalist .crow').first().waitFor();
    await layoutOk(page);
    await shot(page, 'cyca-phone');
    const pick = page.locator('#cycalist select.pick').first();
    await pick.focus();
    await pick.evaluate((s) => (s.dataset.mark = 'kept'));
    await page.waitForTimeout(POLL * 3 * 2 + 500); // two tab refreshes
    assert.equal(await page.locator('#cycalist select.pick[data-mark="kept"]').count(), 1, 'focused select kept');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Link all links every clear suggestion and clears the badge; our own entry is not listed', async () => {
    const {ctx, page, errors} = await open(TABLET);
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="cyca"]');
    const all = page.locator('#cycaLinkAll');
    await all.waitFor();
    const n = Number((await all.textContent()).match(/\d+/)[0]);
    assert.ok(n > 20, `${n} suggested`);
    await all.click();
    await page.locator('#cycaStatus', {hasText: `${n} linked`}).waitFor();
    assert.equal(await all.isHidden(), true);
    await page.locator('#tabbar button[data-tab="setup"]:not(.attn)').waitFor();
    // Ambiguous rows (no clear winner) may remain; every clear one is linked.
    assert.equal(await page.locator('#cycalist .crow.attn button.cand.rec').count(), 0);
    await shot(page, 'cyca-linked');
    assert.equal(await page.locator('#cycalist .cname b', {hasText: /^Kanreki$/}).count(), 0);
    // Linked boats show as their AIS boats: no cyca: ids left for them in the snapshot.
    const snap = await page.evaluate(() => fetch('/signalk/v1/api/nemesis/snapshot').then((r) => r.json()));
    assert.equal(snap.boats.filter((b) => b.cycaId && !b.id.startsWith('cyca:')).length, n);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Show lists the race divisions from the CYCA results, before None; a division shows only its boats', async () => {
    assert.equal((await srv.app.put(PUT_PATHS.setCycaRace, {raceId: 194})).status, 200);
    const {ctx, page, errors} = await open(TABLET);
    // GC2026 IRC (fixture of the real results): divisions 0 to 3.
    await page.locator('#showSel option[value="div:3"]').waitFor({state: 'attached'});
    const opts = await page.$$eval('#showSel option', (os) => os.map((o) => [o.value, o.textContent]));
    assert.deepEqual(opts.slice(-6), [
        ['race', 'All in race'],
        ['div:0', 'Div 0'],
        ['div:1', 'Div 1'],
        ['div:2', 'Div 2'],
        ['div:3', 'Div 3'],
        ['none', 'None']
    ]);
    await page.selectOption('#showSel', 'div:1');
    await page.click('#tabbar button[data-tab="boats"]');
    const shown = () =>
        page.evaluate(() => {
            const v = ND.view;
            return {
                others: v.visible.filter((b) => !b.isUs).map((b) => b.division),
                us: v.visible.some((b) => b.isUs),
                inDiv: v.all.filter((b) => !b.isUs && b.division === '1').length,
                rows: document.querySelectorAll('#blist .brow:not(.us)').length
            };
        });
    await page.waitForFunction(() => ND.view && ND.view.visible.some((b) => !b.isUs));
    const a = await shown();
    assert.ok(a.others.length > 3, `${a.others.length} shown`);
    assert.ok(
        a.others.every((d) => d === '1'),
        a.others.join()
    );
    assert.equal(a.others.length, a.inDiv, 'every boat of the division');
    assert.equal(a.us, true, 'we are always shown');
    assert.equal(a.rows, a.others.length);
    await shot(page, 'boats-show-division');
    // All in race: every division, and entries with none; not the other AIS boats.
    await page.selectOption('#showSel', 'race');
    const r = await page.evaluate(() => {
        const v = ND.view;
        const others = v.visible.filter((b) => !b.isUs);
        return {
            n: others.length,
            inRace: v.all.filter((b) => b.inRace).length,
            divs: new Set(others.map((b) => b.division).filter((d) => d != null)).size,
            withDiv: v.all.filter((b) => !b.isUs && b.division != null).length,
            shownDiv: others.filter((b) => b.division != null).length,
            us: v.visible.some((b) => b.isUs)
        };
    });
    assert.ok(r.n === r.inRace && r.us && r.n > a.others.length, JSON.stringify(r));
    assert.ok(r.divs === 4 && r.shownDiv === r.withDiv, JSON.stringify(r));
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.inputValue('#showSel'), 'race', 'kept over a reload');
    // With no race picked it stays picked, says so, and shows only us; gone once not picked.
    assert.equal((await srv.app.put(PUT_PATHS.setCycaRace, {raceId: null})).status, 200);
    await page
        .locator('#showSel option[value="race"]', {hasText: 'All in race (no race)'})
        .waitFor({state: 'attached'});
    await page.waitForFunction(() => ND.view.visible.length === 1 && ND.view.visible[0].isUs);
    await page.selectOption('#showSel', 'all');
    assert.equal(await page.locator('#showSel option[value="race"]').count(), 0);
    assert.equal((await srv.app.put(PUT_PATHS.setCycaRace, {raceId: 194})).status, 200);
    await page.locator('#showSel option[value="div:3"]').waitFor({state: 'attached'});
    await page.selectOption('#showSel', 'div:1');
    // Kept over a reload, and listed before the server answers.
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.inputValue('#showSel'), 'div:1');
    // A stored division the race does not have stays picked, marked, and shows no one else.
    await page.evaluate(() => {
        const p = JSON.parse(localStorage.getItem('nd_prefs'));
        localStorage.setItem('nd_prefs', JSON.stringify({...p, show: 'div:9'}));
    });
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#showSel option[value="div:3"]').waitFor({state: 'attached'});
    assert.equal(await page.inputValue('#showSel'), 'div:9');
    assert.equal(await page.textContent('#showSel option[value="div:9"]'), 'Div 9 (not listed)');
    await page.waitForFunction(() => ND.view && ND.view.visible.length === 1 && ND.view.visible[0].isUs);
    await page.selectOption('#showSel', 'all');
    assert.equal(await page.locator('#showSel option[value="div:9"]').count(), 0, 'gone once not picked');
    assert.deepEqual(errors, []);
    await ctx.close();
});

// Last: it clears the history.
test('with no instrument track, our own tracker fixes give us VMG, a next mark and a lead', async () => {
    assert.equal((await srv.app.put(PUT_PATHS.setCycaRace, {raceId: 194})).status, 200);
    assert.equal((await srv.app.put(PUT_PATHS.clearHistory, true)).status, 200);
    const {ctx, page, errors} = await open(TABLET);
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="cyca"]');
    await page.click('#cycaLoad');
    await page.locator('#cycaLoadMsg', {hasText: /tracker fix(es)? loaded$/}).waitFor({timeout: 20000});
    await page.selectOption('#showSel', 'all');
    await page.click('#tabbar button[data-tab="boats"]');
    // Our series is our tracker fixes; the view has our state and our VMG.
    await page.waitForFunction(() => ND.model.us.length > 3 && ND.model.us.every((o) => o.src === 'cyca'));
    await page.locator('#blist .brow.us [data-chart="vmg"] .cv').waitFor();
    const r = await page.evaluate(() => {
        const v = ND.view;
        const f = ND.model.us.at(-2);
        const dr = v.usAt(f.t + 5 * 60e3); // between two fixes: dead-reckoned
        const d = Math.hypot(dr.lat - f.lat, (dr.lon - f.lon) * Math.cos((f.lat * Math.PI) / 180)) * 111195;
        return {
            usNow: !!v.usNow,
            d,
            want: f.sogMs * 300,
            leads: document.querySelectorAll('#blist .brow:not(.us) [data-chart="lead"] .cv').length
        };
    });
    assert.ok(r.usNow, 'our state at the view time');
    assert.ok(Math.abs(r.d - r.want) < Math.max(20, 0.02 * r.want), `dead-reckoned ${r.d} m, want ${r.want}`);
    assert.ok(r.leads > 5, `leads ${r.leads}`);
    await shot(page, 'cyca-own-from-tracker');
    assert.deepEqual(errors, []);
    await ctx.close();
});
