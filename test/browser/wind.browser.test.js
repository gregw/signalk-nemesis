'use strict';
/*
 * Up = Upwind and Downwind in headless Chromium, against the plugin replaying GC2026 with
 * a made-up true wind (test/sim/ais-sim.js simTwdRad): the frame's labels, the Geo wind
 * ladder (rungs level on screen, about 12 to the view, a whole 1/2/5 step, rescaled on
 * zoom; in other frames at the wind's angle; the Wind box), and a server with no wind
 * (said so, never guessed).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};

let browser;
let srv;
let still;

test.before(async () => {
    browser = await chromium.launch();
    srv = await startDevServer({hoursIn: 6});
    still = await startDevServer({hoursIn: 6, replayOpts: {wind: false}});
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
    await still?.close();
});

async function open(server, prefs) {
    const ctx = await browser.newContext(PHONE);
    // Seeded once per context, so a reload keeps what the page stored.
    await ctx.addInitScript(
        (p) => localStorage.getItem('nd_prefs') || localStorage.setItem('nd_prefs', JSON.stringify(p)),
        {show: 'all', ...prefs}
    );
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(server.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.waitForTimeout(POLL * 3);
    return {ctx, page, errors};
}

async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
}

/** The ladder rungs drawn on Geo: their screen y, the step between them and the labels. */
async function rungs(page) {
    return page.$$eval('#maprings line', (ls) =>
        ls.map((l) => ({
            y1: Number(l.getAttribute('y1')),
            y2: Number(l.getAttribute('y2')),
            x2: Number(l.getAttribute('x2'))
        }))
    );
}

/** The wind arrows in a container: each one's direction on screen (unit, y down) and centre. */
async function arrows(page, sel) {
    return page.$$eval(`${sel} path.windarrow`, (ps) =>
        ps.map((p) => {
            const n = p
                .getAttribute('d')
                .match(/-?[\d.]+/g)
                .map(Number);
            const [bx, by, hx, hy] = n;
            const l = Math.hypot(hx - bx, hy - by);
            return {ux: (hx - bx) / l, uy: (hy - by) / l, x: bx, y: by};
        })
    );
}

test('Wind arrows on the central rung point the way the wind blows: down with Up = Upwind, up with Downwind; Chart and Vectors', async () => {
    for (const [up, uy] of [
        ['upwind', 1],
        ['downwind', -1]
    ]) {
        const {ctx, page, errors} = await open(srv, {tab: 'geo', up, velWind: true});
        await page.waitForTimeout(POLL * 3);
        let as = await arrows(page, '#maprings');
        assert.equal(as.length, 3, `three on the Chart, ${up}`);
        for (const a of as) assert.ok(Math.abs(a.uy - uy) < 0.01, `Chart ${up}: ${JSON.stringify(a)}`);
        await page.click('#tabbar button[data-tab="vectors"]');
        await page.selectOption('#upSel', up);
        await page.waitForTimeout(POLL * 2);
        as = await arrows(page, '#polar .ladder');
        assert.equal(as.length, 3, `three on Vectors, ${up}`);
        for (const a of as) assert.ok(Math.abs(a.uy - uy) < 0.01, `Vectors ${up}: ${JSON.stringify(a)}`);
        await shot(page, `phone-vectors-arrows-${up}`);
        // North up: away from the wind's bearing, the way it blows.
        await page.selectOption('#upSel', 'north');
        await page.waitForTimeout(POLL * 2);
        const twd = await page.evaluate(() => ND.view.twd);
        for (const a of await arrows(page, '#polar .ladder')) {
            assert.ok(
                Math.abs(a.ux + Math.sin(twd)) < 0.01 && Math.abs(a.uy - Math.cos(twd)) < 0.01,
                JSON.stringify(a)
            );
        }
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('Upwind: Boats labels, and Geo turned with a ladder of about 12 whole-step rungs', async () => {
    const {ctx, page, errors} = await open(srv, {tab: 'boats', up: 'upwind'});
    const head = await page.locator('#bhead').textContent();
    // The headings say VMG and Lead; Up (upwind) is in the Up selector.
    assert.match(head, /VMG.*Lead/);
    assert.doesNotMatch(head, /no wind/);
    // Charts drawn for us and others (values, not just empty boxes).
    assert.ok((await page.locator('#blist .brow[data-id] svg polyline, #blist .brow[data-id] svg path').count()) > 4);

    await page.click('#tabbar button[data-tab="geo"]');
    await page.waitForTimeout(POLL * 3);
    assert.match(await page.locator('#mapLine').textContent(), /upwind up/);
    assert.doesNotMatch(await page.locator('#mapLine').textContent(), /unknown/);
    let rs = await rungs(page);
    assert.ok(rs.length >= 8 && rs.length <= 18, `about 12 rungs: ${rs.length}`);
    for (const r of rs) assert.equal(r.y1, r.y2, 'level on screen');
    const step = (xs) => xs[1].y1 - xs[0].y1;
    const labels = await page.$$eval('#maprings text', (ts) => ts.map((t) => t.textContent));
    assert.ok(labels.includes('us'), 'a rung through us');
    // Labels are whole steps of 1, 2 or 5 x 10^n nm.
    const nums = labels.filter((l) => l !== 'us').map(Number);
    const d = Math.min(...nums.map(Math.abs));
    const mant = d / Math.pow(10, Math.floor(Math.log10(d) + 1e-9));
    assert.ok(
        [1, 2, 5].some((m) => Math.abs(mant - m) < 1e-6),
        `step ${d} nm`
    );
    for (const n of nums) assert.ok(Math.abs(n / d - Math.round(n / d)) < 1e-6, `${n} a whole step`);
    assert.ok(nums.some((n) => n > 0) && nums.some((n) => n < 0), '+ ahead (up) and - behind');
    await shot(page, 'phone-geo-upwind');

    // Zoom in: the rungs rescale, still about 12 to the view.
    const before = step(rs);
    const m = await page.locator('#map').boundingBox();
    await page.mouse.move(m.x + m.width / 2, m.y + m.height / 2);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -100);
    await page.waitForTimeout(POLL);
    rs = await rungs(page);
    assert.ok(rs.length >= 8 && rs.length <= 18, `about 12 rungs after zoom: ${rs.length}`);
    const labels2 = await page.$$eval('#maprings text', (ts) => ts.map((t) => t.textContent).filter((l) => l !== 'us'));
    const d2 = Math.min(...labels2.map((l) => Math.abs(Number(l))));
    assert.ok(d2 < d, `finer step zoomed in: ${d2} < ${d} nm`);
    assert.ok(Number.isFinite(before));
    assert.deepEqual(errors, []);
    await ctx.close();
});

/** Screen angle of a line (deg, 0..180), as atan2 of its direction. */
const lineDeg = (l) => ((((Math.atan2(l.y2 - l.y1, l.x2 - l.x1) * 180) / Math.PI) % 180) + 180) % 180;
const mod = (a, m) => ((a % m) + m) % m;

test('Downwind: the opposite way up from Upwind', async () => {
    const angle = async (up) => {
        const {ctx, page} = await open(srv, {tab: 'geo', up});
        const tr = await page.locator('#maprot').getAttribute('transform');
        const n = await rungs(page);
        await ctx.close();
        return {deg: Number(/rotate\((-?[\d.]+)/.exec(tr)[1]), n: n.length};
    };
    const up = await angle('upwind');
    const down = await angle('downwind');
    const diff = mod(down.deg - up.deg, 360);
    assert.ok(Math.abs(diff - 180) < 1, `turned 180 deg: ${up.deg} vs ${down.deg}`);
    assert.ok(down.n > 0, 'downwind has a ladder');
});

test('the North arrow: large, on a disc, clear of the edge, turned with the map, taps go through', async () => {
    const {ctx, page, errors} = await open(srv, {tab: 'geo', up: 'upwind'});
    const look = () =>
        page.evaluate(() => {
            const g = document.querySelector('.northarrow');
            const box = (e) => e.getBoundingClientRect();
            const [b, svg, n] = [box(g), box(g.ownerSVGElement), box(g.querySelector('text'))];
            const disc = box(g.querySelector('circle'));
            const turn = (e) => Number(/rotate\((-?[\d.]+)/.exec(e.getAttribute('transform'))[1]);
            const c = [disc.x + disc.width / 2, disc.y + disc.height / 2];
            return {
                w: disc.width,
                inside: b.left >= svg.left && b.right <= svg.right && b.top >= svg.top,
                turn: turn(g.querySelector('path')),
                map: turn(document.getElementById('maprot')),
                n: (Math.atan2(n.x + n.width / 2 - c[0], c[1] - n.y - n.height / 2) * 180) / Math.PI,
                hit: !!document.elementFromPoint(...c).closest('.northarrow')
            };
        });
    const apart = (a, b) => Math.abs(mod(a - b + 180, 360) - 180);
    for (const up of ['upwind', 'north', 'downwind']) {
        await page.selectOption('#upSel', up);
        await page.waitForTimeout(POLL);
        const l = await look();
        assert.ok(l.w >= 48, `${up}: ${l.w} px across`);
        assert.ok(l.inside, `${up}: within the chart`);
        assert.ok(apart(l.turn, l.map) < 0.2, `${up}: arrow ${l.turn}, map ${l.map}`);
        assert.ok(apart(l.n, l.turn) < 12, `${up}: N at ${l.n}, arrow ${l.turn}`);
        assert.equal(l.hit, false, `${up}: taps go through`);
        await shot(page, `phone-geo-northarrow-${up}`);
    }
    await page.selectOption('#baseSel', 'dark');
    await page.waitForTimeout(POLL);
    await shot(page, 'phone-geo-northarrow-dark');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('North up: the ladder lies across the wind, + upwind; the Wind box hides it and is remembered', async () => {
    // Upwind turns the map by -TWD: that gives the TWD the page is using.
    const {ctx: c0, page: p0} = await open(srv, {tab: 'geo', up: 'upwind'});
    const twdDeg = -Number(/rotate\((-?[\d.]+)/.exec(await p0.locator('#maprot').getAttribute('transform'))[1]);
    await c0.close();

    const {ctx, page, errors} = await open(srv, {tab: 'geo', up: 'north'});
    assert.equal(await page.locator('#windChk').isChecked(), true, 'on by default');
    assert.equal(await page.locator('#windChk').isDisabled(), false);
    assert.equal(await page.locator('#courseChk').isDisabled(), true, 'no course set: Course greyed out');
    const rs = await page.$$eval('#maprings line', (ls) =>
        ls.map((l) => ['x1', 'y1', 'x2', 'y2'].reduce((o, k) => ({...o, [k]: Number(l.getAttribute(k))}), {}))
    );
    assert.ok(rs.length >= 8 && rs.length <= 18, `about 12 rungs: ${rs.length}`);
    // North up: a rung across a wind from TWD runs along screen angle TWD (mod 180).
    for (const l of rs) {
        const d = mod(lineDeg(l) - mod(twdDeg, 180) + 90, 180) - 90;
        assert.ok(Math.abs(d) < 2, `rung at ${lineDeg(l).toFixed(1)} deg, wind ${twdDeg.toFixed(1)}`);
    }
    // + labels lie toward the wind: screen direction (sin TWD, -cos TWD) with north up.
    const labels = await page.$$eval('#maprings text', (ts) => ts.map((t) => t.textContent));
    const usI = labels.indexOf('us');
    assert.ok(usI >= 0, 'a rung through us');
    const mid = (l) => [(l.x1 + l.x2) / 2, (l.y1 + l.y2) / 2];
    const a = (twdDeg * Math.PI) / 180;
    const along = (l) => {
        const [x, y] = mid(l);
        const [ux, uy] = mid(rs[usI]);
        return (x - ux) * Math.sin(a) - (y - uy) * Math.cos(a);
    };
    for (let i = 0; i < rs.length; i++) {
        if (i === usI) continue;
        const n = Number(labels[i]);
        assert.ok(
            Math.sign(n) === Math.sign(along(rs[i])),
            `${labels[i]} on the ${along(rs[i]) > 0 ? 'upwind' : 'downwind'} side`
        );
    }
    // The Geo header still fits a phone with the Wind box.
    const fit = await page.evaluate(() => ({
        vw: window.innerWidth,
        right: document.getElementById('fitBtn').getBoundingClientRect().right,
        sw: document.scrollingElement.scrollWidth
    }));
    assert.ok(fit.right <= fit.vw && fit.sw <= fit.vw, `header fits: ${JSON.stringify(fit)}`);
    await shot(page, 'phone-geo-north-ladder');

    await page.locator('#viewBtn').tap(); // the View popup holds the tick boxes
    await page.locator('#windLbl').tap();
    await page.waitForTimeout(POLL);
    assert.equal((await rungs(page)).length, 0, 'unticked: no ladder');
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.waitForTimeout(POLL * 3);
    assert.equal(await page.locator('#windChk').isChecked(), false, 'remembered');
    assert.equal((await rungs(page)).length, 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

/** The Vectors wind ladder: rungs, labels, and the origin (from the axis lines) in svg px. */
async function vecLadder(page) {
    return page.evaluate(() => {
        const n = (l, k) => Number(l.getAttribute(k));
        const ax = [...document.querySelectorAll('#polar > g > line')];
        const rs = [...document.querySelectorAll('#polar .ladder line')].map((l) => ({
            x1: n(l, 'x1'),
            y1: n(l, 'y1'),
            x2: n(l, 'x2'),
            y2: n(l, 'y2')
        }));
        const labels = [...document.querySelectorAll('#polar .ladder text')].map((t) => t.textContent);
        return {rs, labels, oX: n(ax[0], 'x1'), oY: n(ax[1], 'y1')};
    });
}

test('Vectors: the Wind box draws rungs across the wind in kn toward it; level with Up = Upwind', async () => {
    const {ctx, page, errors} = await open(srv, {tab: 'vectors', up: 'upwind'});
    assert.equal(await page.locator('#velWindChk').isChecked(), true, 'on by default');
    await page.waitForFunction(() => document.querySelectorAll('#polar .ladder line').length > 2);
    const {rs, labels, oY} = await vecLadder(page);
    for (const l of rs) assert.ok(Math.abs(l.y1 - l.y2) < 0.2, `level: ${JSON.stringify(l)}`);
    const z = labels.indexOf('0');
    assert.ok(z >= 0 && Math.abs(rs[z].y1 - oY) < 0.2, 'the 0 rung through the origin');
    // + above the origin (upwind is up), each rung one ring step apart.
    for (let i = 0; i < rs.length; i++)
        if (i !== z) assert.equal(Math.sign(Number(labels[i])), Math.sign(oY - rs[i].y1), labels[i]);
    const ys = rs.map((l) => l.y1).sort((a, b) => a - b);
    const gaps = ys.slice(1).map((y, i) => y - ys[i]);
    assert.ok(
        gaps.every((g) => Math.abs(g - gaps[0]) < 0.3),
        `even: ${gaps}`
    );
    await shot(page, 'phone-vectors-wind');
    // North up: the rungs lie across the wind, at screen angle TWD (mod 180).
    await page.selectOption('#upSel', 'north');
    await page.waitForTimeout(POLL * 2);
    const twdDeg = await page.evaluate(() => (ND.view.twd * 180) / Math.PI);
    for (const l of (await vecLadder(page)).rs) {
        const d = mod(lineDeg(l) - mod(twdDeg, 180) + 90, 180) - 90;
        assert.ok(Math.abs(d) < 1, `rung at ${lineDeg(l).toFixed(1)} deg, wind ${twdDeg.toFixed(1)}`);
    }
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#velWindLbl').tap();
    await page.waitForFunction(() => !document.querySelector('#polar .ladder'));
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.locator('#velWindChk').isChecked(), false, 'unticked: remembered');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Vectors: no wind instruments, the Wind box is greyed out and no ladder is drawn', async () => {
    const {ctx, page, errors} = await open(still, {tab: 'vectors', velWind: true});
    await page.locator('#polar polygon').first().waitFor({state: 'attached'});
    assert.equal(await page.locator('#velWindChk').isDisabled(), true);
    assert.equal((await vecLadder(page)).rs.length, 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('no wind instruments: Upwind says no wind, draws no ladder, and does not throw', async () => {
    const {ctx, page, errors} = await open(still, {tab: 'boats', up: 'upwind'});
    assert.match(await page.locator('#bhead').textContent(), /no wind/);
    await page.click('#tabbar button[data-tab="geo"]');
    await page.waitForTimeout(POLL * 2);
    assert.match(await page.locator('#mapLine').textContent(), /unknown: north up/);
    assert.equal((await rungs(page)).length, 0);
    assert.equal(await page.locator('#windChk').isDisabled(), true, 'Wind box greyed out');
    await page.selectOption('#upSel', 'north');
    await page.waitForTimeout(POLL * 2);
    assert.equal((await rungs(page)).length, 0, 'no ladder in another frame either');
    for (const t of ['vectors', 'tcf']) {
        await page.click(`#tabbar button[data-tab="${t}"]`);
        await page.waitForTimeout(POLL * 2);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
});
