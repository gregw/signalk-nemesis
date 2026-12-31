'use strict';
/*
 * The four tabs in real headless Chromium (Playwright) against the plugin running on
 * replayed GC2026 AIS data: rendering, the sign convention, TCF entry, the start time
 * override, selection popups, map gestures (pinch via CDP touch events) and the time
 * window. Screenshots go to $SHOT_DIR when set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {PUT_PATHS} = require('../../index');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const PHONE = {viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, deviceScaleFactor: 2};
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

let browser;
let srv;

test.before(async () => {
    browser = await chromium.launch();
    // One boat entered in advance under another name (AIS name Ambition).
    // Named waypoints: "Mark A" exists, "Gone" is configured but not in the resources.
    srv = await startDevServer({
        hoursIn: 6,
        config: {
            boats: [{mmsi: '500018921', name: 'Nemo'}],
            waypointNames: ['Mark A', 'Gone', 'Cape Byron Lighthouse Northern Approach']
        },
        resources: {
            waypoints: {
                m1: {
                    name: 'Mark A',
                    feature: {type: 'Feature', geometry: {type: 'Point', coordinates: [153.2, -32.6]}}
                },
                m2: {
                    name: 'Cape Byron Lighthouse Northern Approach',
                    feature: {type: 'Feature', geometry: {type: 'Point', coordinates: [153.64, -28.6]}}
                }
            }
        }
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
});

async function open(device, show = 'all') {
    const ctx = await browser.newContext(device);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.selectOption('#showSel', show);
    return {ctx, page, errors};
}

async function tab(page, name) {
    if (['course', 'cyca', 'data', 'about'].includes(name)) {
        await page.click('#tabbar button[data-tab="setup"]');
        await page.click(`#subbar button[data-tab="${name}"]`);
    } else await page.click(`#tabbar button[data-tab="${name}"]`);
    await page.waitForTimeout(POLL * 2);
}

async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
}

async function noPageScroll(page) {
    const m = await page.evaluate(() => ({
        vw: innerWidth,
        vh: innerHeight,
        sw: document.scrollingElement.scrollWidth,
        sh: document.scrollingElement.scrollHeight
    }));
    assert.ok(m.sw <= m.vw, `no horizontal page scroll (${m.sw} > ${m.vw})`);
    assert.ok(m.sh <= m.vh + 1, `no vertical page scroll (${m.sh} > ${m.vh})`);
}

const num = (s) => Number(String(s).replace('−', '-').replace('+', ''));

test('every tab renders on phone and tablet, without errors or page scroll', async () => {
    for (const [name, dev] of [
        ['phone', PHONE],
        ['tablet', TABLET]
    ]) {
        const {ctx, page, errors} = await open(dev);
        await tab(page, 'boats');
        assert.ok((await page.locator('#blist .spk .dot').count()) > 5, 'strip chart dots');
        assert.ok((await page.locator('#blist .cv').count()) > 5, 'values over the latest dots');
        // The range under every other boat's name, whatever the sort.
        const rgs = await page.locator('#blist .brow[data-id]:not(.us):not(.gone) .rd.nm .rg').allTextContents();
        assert.ok(rgs.length > 5, `ranges ${rgs.length}`);
        for (const r of rgs) assert.match(r, /^\d+\.\dnm$/);
        assert.equal(await page.locator('#blist .brow.us .rg').count(), 0, 'not on our row');
        await noPageScroll(page);
        await shot(page, `${name}-boats`);
        await tab(page, 'tcf');
        assert.ok((await page.locator('#tcflist .tcfin').count()) > 10, 'TCF boxes');
        assert.ok((await page.locator('#tcflist .spk .dot').count()) > 10, 'Net strip charts');
        assert.ok((await page.locator('#tcflist .spk .fx').count()) > 50, 'a dot per AIS report');
        const dtg = await page.locator('#tcflist .dtg').allTextContents();
        assert.ok(dtg.length > 10 && dtg.every((d) => /^\d+(\.\d)?$/.test(d)), `DTF column: ${dtg.slice(0, 3)}`);
        // The Net chart is not squeezed out on a phone.
        // Measured in one evaluate: a re-render between finding and measuring detaches it.
        let w = 0;
        await waitFor(async () => {
            w = await page.evaluate(() => {
                const e = document.querySelector('#tcflist .chart.net');
                return e ? e.getBoundingClientRect().width : 0;
            });
            return w >= 70;
        }, 'the Net chart at least 70 px wide');
        assert.ok(await page.locator('#tcfErr').isHidden(), 'no explanation lines when all is well');
        await noPageScroll(page);
        await shot(page, `${name}-tcf`);
        await tab(page, 'geo');
        assert.ok((await page.locator('#mapcontent polygon').count()) > 10, 'hulls on the map');
        // Setup: the start with the course; Data with Stale after and the clears.
        await tab(page, 'course');
        assert.match(await page.locator('#startVal').textContent(), /signalk-racer/);
        await noPageScroll(page);
        await shot(page, `${name}-setup-course`);
        await tab(page, 'data');
        assert.ok(await page.locator('#staleMin').isVisible());
        assert.ok(await page.locator('#clearHist').isVisible());
        await shot(page, `${name}-setup-data`);
        await tab(page, 'geo');
        await noPageScroll(page);
        await shot(page, `${name}-geo`);
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('sign convention: Boats lead chart agrees with TCF Actual (+ = they are ahead)', async () => {
    const {ctx, page} = await open(TABLET);
    await page.selectOption('#upSel', 'course'); // TCF is always toward the course
    await tab(page, 'boats');
    await page.locator('#blist .brow[data-id]:not(.us) [data-chart="lead"] .cv').nth(5).waitFor();
    const leads = await page.$$eval('#blist .brow[data-id]:not(.us)', (rows) =>
        rows.map((r) => ({id: r.dataset.id, v: r.querySelectorAll('.chart')[1].querySelector('.cv')?.textContent}))
    );
    await tab(page, 'tcf');
    const actual = await page.$$eval('#tcflist .brow[data-id]:not(.us)', (rows) =>
        Object.fromEntries(rows.map((r) => [r.dataset.id, r.querySelector('.sa .ac').textContent]))
    );
    let compared = 0;
    let ahead = 0;
    for (const l of leads) {
        if (l.v == null || actual[l.id] == null || actual[l.id] === '–') continue;
        const a = num(actual[l.id]);
        assert.ok(Math.abs(num(l.v) - a) <= 0.6, `${l.id}: lead ${l.v} vs actual ${actual[l.id]}`);
        if (a > 0.1) ahead++;
        compared++;
    }
    assert.ok(compared > 10, `compared ${compared}`);
    assert.ok(ahead > 0 && ahead < compared, 'some boats ahead, some behind');

    // The Net chart's latest value is Actual minus Should, with a TCF that makes Should matter.
    const id = leads.find((l) => l.v != null).id;
    await page.locator(`#tcflist .brow[data-id="${id}"] .tcfin`).fill('1.05');
    await page.keyboard.press('Enter');
    const row = page.locator(`#tcflist .brow[data-id="${id}"]`);
    await waitFor(async () => num(await row.locator('.sa .sh').textContent()) > 1, 'Should after TCF set');
    const should = num(await row.locator('.sa .sh').textContent());
    const act = num(await row.locator('.sa .ac').textContent());
    const net = num(await row.locator('.chart.net .cv').textContent());
    assert.ok(Math.abs(net - (act - should)) <= 0.15, `net ${net} = actual ${act} - should ${should}`);
    // With TCF ticked the popup's Lead TCF is that Net, whatever Up is; none on ours.
    for (const up of ['course', 'cog', 'north']) {
        const [tip, chip] = await page.evaluate(
            ([id, up]) => {
                ND.setPrefs({up, vecTcf: true});
                ND.render(true);
                ND.select(id, 5, 5);
                const td = document.querySelector('#tip tr[data-row="net"]');
                const cv = document.querySelector(`#tcflist .brow[data-id="${id}"] .chart.net .cv`);
                return [td.textContent, cv.textContent];
            },
            [id, up]
        );
        assert.match(tip, /^Lead TCF[+\u2212]?[\d.]+nm Δ [+\u2212]?[\d.]+nm\/\d+m$/, up);
        assert.ok(
            Math.abs(num(tip.replace(/^Lead TCF|nm Δ.*$/g, '')) - num(chip)) <= 0.6,
            `${up}: ${tip}, Net ${chip}`
        );
    }
    await page.evaluate(() => ND.select(ND.view.all.find((b) => b.isUs).id, 5, 5));
    assert.equal(await page.locator('#tip tr[data-row="net"]').count(), 0);
    await page.evaluate(() => ND.clearSel());
    await page.locator(`#tcflist .brow[data-id="${id}"] .tcfin`).fill('1');
    await page.keyboard.press('Enter');
    await waitFor(async () => [undefined, 1].includes((await srvUser()).tcf[id]), 'TCF reset');
    await ctx.close();
});

test('TCF is toward the course whatever Up is', async () => {
    const {ctx, page, errors} = await open(TABLET);
    const values = async (up) => {
        await tab(page, 'boats');
        await page.selectOption('#upSel', up);
        await tab(page, 'tcf');
        assert.ok(await page.locator('#upSel').isDisabled(), 'Up disabled on TCF');
        assert.equal(await page.locator('#upSel').inputValue(), 'course', 'and shows Course');
        await page.locator('#tcflist .brow[data-id]:not(.us) .sa .ac').nth(5).waitFor();
        await page.waitForTimeout(POLL * 2);
        return page.$$eval('#tcflist .brow[data-id]:not(.us)', (rows) =>
            Object.fromEntries(rows.map((r) => [r.dataset.id, r.querySelector('.sa .ac').textContent]))
        );
    };
    const course = await values('course');
    assert.ok(Object.values(course).filter((v) => v !== '–').length > 10);
    for (const up of ['north', 'cog', 'waypoint']) assert.deepEqual(await values(up), course, up);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('TCF: typing is not re-rendered by polls; Enter saves on the server and sets Should', async () => {
    const {ctx, page} = await open(PHONE);
    await tab(page, 'tcf');
    const row = page.locator('#tcflist .brow[data-id]:not(.us)').first();
    const id = await row.getAttribute('data-id');
    const inp = row.locator('.tcfin');
    await inp.click();
    await inp.fill('1.1');
    await inp.evaluate((el) => (el.dataset.mark = '1'));
    await page.waitForTimeout(POLL * 4);
    assert.equal(await page.locator('#tcflist .tcfin[data-mark]').count(), 1, 'same input node while focused');
    assert.equal(await page.locator('#tcflist .tcfin[data-mark]').inputValue(), '1.1');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await srvUser()).tcf[id] === 1.1, 'server saved TCF');
    const should = page.locator(`#tcflist .brow[data-id="${id}"] .sa .sh`);
    await waitFor(async () => num(await should.textContent()) > 1, 'Should for a higher rated boat');
    await shot(page, 'phone-tcf-entry');
    // Back to the default so other tests are unaffected.
    await page.locator(`#tcflist .brow[data-id="${id}"] .tcfin`).fill('1');
    await page.keyboard.press('Enter');
    await waitFor(async () => (await srvUser()).tcf[id] == null || (await srvUser()).tcf[id] === 1, 'TCF reset');
    await ctx.close();
});

test('start time: Now sets the override, Clear goes back to signalk-racer', async () => {
    const {ctx, page} = await open(PHONE);
    await tab(page, 'course');
    await page.click('#startNow');
    await page.locator('#startVal', {hasText: 'set here'}).waitFor();
    assert.equal((await snapshot()).start.src, 'override');
    await page.click('#startClear');
    await page.locator('#startVal', {hasText: 'signalk-racer'}).waitFor();
    assert.equal((await snapshot()).start.src, 'racer');
    await ctx.close();
});

test('names before numbers: an AIS boat known only by MMSI sorts after the named, either way', async () => {
    const {ctx, page} = await open(PHONE);
    const order = await page.evaluate(() => {
        const bs = [
            {id: '503000009', name: '503000009'},
            {id: '503000001', name: 'Zeus'},
            {id: '503000002', name: null},
            {id: 'cyca:1', name: 'Alive'}
        ];
        const ids = (dir) => [...bs].sort((x, y) => ND.cmpNames(x, y, dir)).map((b) => b.name || b.id);
        return [ids(1), ids(-1)];
    });
    assert.deepEqual(order, [
        ['Alive', 'Zeus', '503000002', '503000009'],
        ['Zeus', 'Alive', '503000009', '503000002']
    ]);
    await ctx.close();
});

test('Setup, About: the links and the plugin version', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'about');
    const version = require('../../package.json').version;
    await page.locator('#aboutVer', {hasText: `signalk-nemesis ${version}`}).waitFor();
    const links = await page.$$eval('#pane-about a', (as) => as.map((a) => [a.textContent.trim(), a.href, a.target]));
    assert.deepEqual(links, [
        ['Wiki', 'https://github.com/gregw/signalk-nemesis/wiki', '_blank'],
        ['GitHub', 'https://github.com/gregw/signalk-nemesis', '_blank'],
        ['npm', 'https://www.npmjs.com/package/signalk-nemesis', '_blank'],
        ['Signal K', 'https://signalk.org/', '_blank']
    ]);
    await shot(page, 'phone-about');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('TCF: no explanation lines, only a problem (no start time) shown', async () => {
    const {ctx, page} = await open(PHONE);
    await tab(page, 'tcf');
    await page.locator('#tcflist .brow[data-id]').first().waitFor();
    assert.ok(await page.locator('#tcfErr').isHidden());
    await page.route('**/nemesis/snapshot', async (route) => {
        const r = await route.fetch();
        const j = await r.json();
        j.start = null;
        await route.fulfill({response: r, json: j});
    });
    await page.locator('#tcfErr', {hasText: 'no start time: set it on Setup, Course'}).waitFor();
    await ctx.close();
});

/** The snapshot as with a race's divisions: 0, 1, 2 by turns, every fourth boat of none, one a ship. */
async function withDivisions(page) {
    await page.route('**/nemesis/snapshot*', async (route) => {
        try {
            const a = await route.fetch();
            const json = await a.json();
            json.divisions = {category: 'IRC', list: ['0', '1', '2']};
            json.boats.forEach((b, i) => {
                if (i % 4 < 3) b.division = String(i % 4);
                else b.shipType = i === 3 ? 70 : null; // 70: cargo
                if (i === 3) b.nemesis = false;
            });
            await route.fulfill({response: a, json});
        } catch {
            // the page closed
        }
    });
    await page.waitForFunction(() => ND.view.all.some((b) => b.division === '2'));
}

test('a colour per division, one for sailing boats of none, one for other vessels; a key on the Chart', async () => {
    const {ctx, page, errors} = await open(PHONE);
    const key = (el) => page.locator(`${el} .colorkey text`).allTextContents();
    await page.evaluate(() => ND.setPrefs({show: 'all'}));
    await tab(page, 'geo');
    assert.deepEqual(await key('#mapoverlay'), [], 'no key with no divisions');
    assert.ok(
        await page.evaluate(() =>
            ND.view.all.every((b) => b.isUs || [DRAW.SAILING_COLOR, DRAW.OTHER_COLOR].includes(b.color))
        )
    );
    await withDivisions(page);
    const r = await page.evaluate(() => {
        const of = (f) => [...new Set(ND.view.all.filter((b) => !b.isUs && f(b)).map((b) => b.color))];
        return {
            divs: ['0', '1', '2'].map((d) => of((b) => b.division === d)),
            want: DRAW.DIV_COLORS.slice(0, 3).map((c) => [c]),
            ship: of((b) => b.shipType === 70),
            rest: of((b) => b.division == null && b.shipType == null),
            greys: [[DRAW.OTHER_COLOR], [DRAW.SAILING_COLOR]],
            us: ND.view.all.find((b) => b.isUs).color === DRAW.US_COLOR,
            unknown: DRAW.colorOf({division: '9', sailing: true}, ['0']) === DRAW.SAILING_COLOR,
            distinct: new Set([...DRAW.DIV_COLORS, DRAW.OTHER_COLOR, DRAW.SAILING_COLOR, DRAW.US_COLOR]).size
        };
    });
    assert.deepEqual(r.divs, r.want);
    assert.deepEqual([r.ship, r.rest], r.greys);
    assert.ok(r.us && r.unknown);
    assert.equal(r.distinct, 11);
    const all = ['Div 0', 'Div 1', 'Div 2', 'sailing', 'other'];
    await waitFor(async () => (await key('#mapoverlay')).length === 5, 'the key');
    assert.deepEqual(await key('#mapoverlay'), all);
    await shot(page, 'phone-geo-divisions');
    // Only what is shown.
    await page.evaluate(() => ND.setPrefs({show: 'div:1'}));
    await tab(page, 'geo');
    await waitFor(async () => (await key('#mapoverlay')).length === 1, 'one division');
    await page.evaluate(() => ND.setPrefs({show: 'all'}));
    assert.deepEqual(errors, []);
    await page.unrouteAll({behavior: 'ignoreErrors'});
    await ctx.close();
});

test("Chart: a key to the halos' colours under the divisions', while they are shown", async () => {
    const {ctx, page, errors} = await open(TABLET);
    await withDivisions(page);
    await page.evaluate(() => ND.setPrefs({show: 'all', relPerf: true, relPerfAvg: true}));
    await tab(page, 'geo');
    await page.locator('#mapoverlay .perfkey').waitFor({state: 'attached'});
    const r = await page.evaluate(() => {
        const box = (q) => document.querySelector(q).getBoundingClientRect();
        const key = document.querySelector('#mapoverlay .perfkey');
        return {
            fills: [...key.querySelectorAll('circle')].map((c) => c.getAttribute('fill')),
            text: [...key.querySelectorAll('text')].map((t) => t.textContent),
            gap: box('#mapoverlay .perfkey').top - box('#mapoverlay .colorkey').bottom
        };
    });
    assert.deepEqual(r.fills, ['#1e9e3a', '#d23a2a']);
    assert.deepEqual(r.text, ['faster than us', 'slower than us']);
    assert.ok(r.gap > -3 && r.gap < 14, `under the divisions' key ${r.gap}`);
    await page.evaluate(() => ND.setPrefs({relPerf: false, relPerfAvg: false}));
    await page.waitForFunction(() => !document.querySelector('#mapoverlay .perfkey'));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test("Chart: the selected boat's track in full colour, not faded with age; the others as before", async () => {
    const {ctx, page, errors} = await open(TABLET);
    await withDivisions(page);
    await page.evaluate(() => ND.setPrefs({show: 'all'}));
    await tab(page, 'geo');
    await page.waitForFunction(() => document.querySelectorAll('#mapcontent path').length > 10);
    assert.equal(await page.locator('#mapcontent .seltrack').count(), 0, 'none selected');
    await page.evaluate(() => {
        const b = ND.view.visible.find((x) => x.division === '1' && x.cur && x.series.length > 5);
        ND.select(b.id, 5, 5);
    });
    await page.locator('#mapcontent .seltrack').first().waitFor({state: 'attached'});
    const read = () =>
        page.evaluate(() => {
            const of = (sel) =>
                [...document.querySelectorAll(sel)].map((p) => ({
                    c: p.getAttribute('stroke'),
                    o: Number(p.getAttribute('opacity')),
                    w: Number(p.getAttribute('stroke-width'))
                }));
            return {
                sel: of('#mapcontent .seltrack'),
                rest: of('#mapcontent path[stroke-linecap]:not(.seltrack)'),
                hue: DRAW.DIV_COLORS[1].split(' ')[0]
            };
        });
    const r = await read();
    for (const p of r.sel) assert.deepEqual([p.c, p.o], [`${r.hue} 100% 35%)`, 1]);
    assert.ok(new Set(r.sel.map((p) => p.w)).size > 1, 'still tapered');
    assert.ok(r.rest.length > 10 && r.rest.every((p) => p.o < 1 && !/ 100% /.test(p.c)), 'the others faded');
    await shot(page, 'geo-selected-track');
    // Another boat: the first keeps its track, both to the start too, but only one is selected.
    const first = r.hue;
    const hues = () =>
        page.evaluate(() => {
            const of = (q) => [
                ...new Set([...document.querySelectorAll(q)].map((p) => p.getAttribute('stroke').split(' ')[0]))
            ];
            return {
                tail: of('#mapcontent .seltrack').sort(),
                full: of('#mapcontent polyline.full[opacity="1"]').sort()
            };
        });
    const second = await page.evaluate(() => {
        const b = ND.view.visible.find((x) => x.division === '2' && x.cur && x.series.length > 5);
        ND.select(b.id, 5, 5);
        return b.color.split(' ')[0];
    });
    const both = [first, second].sort();
    await waitFor(async () => (await hues()).full.length === 2, 'both full tracks');
    assert.deepEqual(await hues(), {tail: both, full: both});
    assert.equal(await page.locator('#mapcontent polygon.hi').count(), 1, 'one boat selected');
    // Outlined, and the only hull that is.
    const outlined = () =>
        page.$$eval('#mapcontent polygon', (els) =>
            els.filter((e) => getComputedStyle(e).stroke !== 'none').map((e) => e.getAttribute('class'))
        );
    assert.deepEqual(await outlined(), ['hi']);
    // The popup's close, another tab and the time keep them; empty chart clears them all.
    await page.click('#tipClose');
    await tab(page, 'boats');
    await tab(page, 'geo');
    await page.waitForTimeout(POLL * 2);
    assert.deepEqual((await hues()).tail, both, 'kept');
    await shot(page, 'geo-selected-tracks');
    const empty = await page.evaluate(() => {
        const m = document.querySelector('#map').getBoundingClientRect();
        const hulls = [...document.querySelectorAll('#mapcontent polygon, #mapcontent circle')].map((e) =>
            e.getBoundingClientRect()
        );
        for (let y = m.top + 30; y < Math.min(m.bottom, innerHeight) - 30; y += 15)
            for (let x = m.left + 30; x < m.right - 30; x += 15)
                if (
                    document.elementFromPoint(x, y)?.closest('#map') &&
                    hulls.every((h) => Math.hypot(h.x + h.width / 2 - x, h.y + h.height / 2 - y) > 60)
                )
                    return {x, y};
        return null;
    });
    await page.mouse.click(empty.x, empty.y);
    await page.waitForFunction(() => ND.view.sel == null && !ND.view.picked.size);
    await waitFor(async () => (await page.locator('#mapcontent .seltrack').count()) === 0, 'tails cleared');
    assert.deepEqual(await hues(), {tail: [], full: []}, 'all cleared');
    assert.deepEqual(await outlined(), [], 'no hull outlined');
    // Our own: near black, so only not faded.
    await page.evaluate(() => ND.select(ND.view.all.find((b) => b.isUs).id, 5, 5));
    await page.waitForFunction(
        (c) => {
            const p = document.querySelector('#mapcontent .seltrack');
            return p && p.getAttribute('stroke') === c;
        },
        await page.evaluate(() => DRAW.US_COLOR)
    );
    assert.ok((await read()).sel.every((p) => p.o === 1));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('display boxes keep the selected boat: the Chart View boxes', async () => {
    const {ctx, page, errors} = await open(TABLET);
    const other = await page.evaluate(() => ND.view.visible.find((b) => !b.isUs && b.cur).id);
    await page.evaluate((id) => ND.select(id), other);
    const sel = () => page.evaluate(() => ND.view.sel);
    await page.waitForFunction((id) => ND.view.sel === id, other);
    await tab(page, 'geo');
    await page.click('#viewBtn');
    await page.click('#namesLbl');
    await page.click('#namesLbl');
    assert.equal(await sel(), other, 'still selected after View, Labels');
    // Elsewhere still clears it.
    await tab(page, 'tcf');
    await page.evaluate(() =>
        document.getElementById('tcflist').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))
    );
    await page.waitForFunction(() => ND.view.sel == null);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Up lists North, Course, Waypoint, COG, Upwind, Downwind, then the marks of the course', async () => {
    const {ctx, page, errors} = await open(PHONE);
    const opts = await page.$$eval('#upSel option', (os) => os.map((o) => o.value));
    assert.deepEqual(opts.slice(0, 6), ['north', 'course', 'waypoint', 'cog', 'upwind', 'downwind']);
    assert.ok(opts.length > 6 && opts.slice(6).every((v) => v.startsWith('wpt:')), JSON.stringify(opts));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('geo: stepping the time pans so our boat keeps its place on screen', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'geo');
    await page.waitForTimeout(POLL * 2);
    // Our offset from the map centre in screen pixels, from the map state and our position.
    const ourSpot = () =>
        page.evaluate(() => {
            const s = ND.tabs.geo.state();
            const u = ND.view.usNow;
            const sin = Math.sin((u.lat * Math.PI) / 180);
            const wx = u.lon / 360 + 0.5;
            const wy = 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
            const sc = 256 * 2 ** s.zoom;
            const x = (wx - s.center.wx) * sc;
            const y = (wy - s.center.wy) * sc;
            const a = (-s.rotDeg * Math.PI) / 180;
            return {x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a), t: ND.view.now};
        });
    // Drag us off centre, so following alone would not put us back.
    const box = await page.locator('#map').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 90, {steps: 5});
    await page.mouse.up();
    await page.waitForTimeout(POLL);
    const a = await ourSpot();
    for (const btn of ['#timeBack', '#timeBack', '#timeFwd']) {
        await page.click(btn);
        await page.waitForTimeout(POLL * 2);
        const b = await ourSpot();
        assert.notEqual(b.t, a.t, 'the time moved');
        assert.ok(Math.hypot(b.x - a.x, b.y - a.y) < 1, `our spot ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('geo: pinch zooms about the fingers, drag pans, Fit follows us again', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'geo');
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, pts) =>
        cdp.send('Input.dispatchTouchEvent', {type, touchPoints: pts.map(([x, y], id) => ({x, y, id}))});
    const box = await page.locator('#map').boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const state = () => page.evaluate(() => ND.tabs.geo.state());
    // World point under a client position, from the map state (inverse of the render).
    const worldAt = (s, x, y) => {
        const px = ((x - box.x) * s.W) / box.width - s.W / 2;
        const py = ((y - box.y) * s.H) / box.height - s.H / 2;
        const a = (s.rotDeg * Math.PI) / 180;
        const sc = 256 * 2 ** s.zoom;
        return [
            s.center.wx + (px * Math.cos(a) - py * Math.sin(a)) / sc,
            s.center.wy + (px * Math.sin(a) + py * Math.cos(a)) / sc
        ];
    };

    const s0 = await state();
    const mid = [cx + 30, cy - 40];
    const before = worldAt(s0, ...mid);
    await touch('touchStart', [
        [mid[0] - 40, mid[1]],
        [mid[0] + 40, mid[1]]
    ]);
    for (let k = 1; k <= 5; k++) {
        await touch('touchMove', [
            [mid[0] - 40 - 8 * k, mid[1]],
            [mid[0] + 40 + 8 * k, mid[1]]
        ]);
    }
    await touch('touchEnd', []);
    const s1 = await state();
    assert.ok(Math.abs(s1.zoom - s0.zoom - 1) < 0.01, `pinch doubled the spread: zoom ${s0.zoom} -> ${s1.zoom}`);
    const after = worldAt(s1, ...mid);
    const px = 256 * 2 ** s1.zoom;
    assert.ok(
        Math.hypot((after[0] - before[0]) * px, (after[1] - before[1]) * px) < 1,
        'point under the fingers stays put'
    );
    assert.equal(s1.follow, false, 'stops following us after a gesture');

    // A one-finger drag pans.
    const s2 = await state();
    await touch('touchStart', [[cx, cy]]);
    for (let k = 1; k <= 5; k++) await touch('touchMove', [[cx + 20 * k, cy + 10 * k]]);
    await touch('touchEnd', []);
    const s3 = await state();
    assert.ok(s3.center.wx !== s2.center.wx || s3.center.wy !== s2.center.wy, 'panned');
    await shot(page, 'phone-geo-gestures');

    // Fit follows us again.
    await page.click('#fitBtn');
    assert.equal((await state()).follow, true);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('time slider goes back to the race start when the oldest report is later', async () => {
    const {ctx, page} = await open(TABLET);
    let startT = null;
    await page.route('**/nemesis/snapshot', async (route) => {
        const r = await route.fetch();
        const j = await r.json();
        startT = j.start.t;
        j.oldestT = j.start.t + 2 * 3600e3; // as a log that begins after the start
        await route.fulfill({response: r, json: j});
    });
    await page.click('#timeBtn');
    await page.waitForFunction(() => ND.model.snap && ND.model.snap.oldestT > ND.model.snap.start.t);
    await page.$eval('#timeSlider', (sl) => {
        sl.value = '0';
        sl.dispatchEvent(new Event('input'));
    });
    assert.equal(await page.evaluate(() => ND.model.viewT), startT);
    assert.match(await page.locator('#timeVal').textContent(), / · race \+0h00$/);
    // Back from there: no earlier.
    await page.click('#backBtn');
    assert.equal(await page.evaluate(() => ND.model.viewT), startT);
    await ctx.close();
});

test('time slider: redrawn while the finger keeps moving, on a slow network, mostly from what is held', async () => {
    const {ctx, page, errors} = await open(PHONE);
    // At the webapp's own poll rate, so only the slider asks; each answer takes 400 ms.
    await page.goto(srv.url);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    const asked = {tracks: 0, snapshot: 0, trails: 0};
    await page.route(/nemesis\/(tracks|snapshot|trails)/, async (route) => {
        asked[/nemesis\/(\w+)/.exec(route.request().url().replace('signalk-nemesis', ''))[1]]++;
        await new Promise((r) => setTimeout(r, 400));
        await route.continue();
    });
    await tab(page, 'geo');
    await page.click('#timeBtn');
    Object.assign(asked, {tracks: 0, snapshot: 0, trails: 0});
    const drag = await page.evaluate(async () => {
        const sl = document.getElementById('timeSlider');
        const map = document.getElementById('mapcontent');
        const whole = () => {
            // The whole window at the time shown is held, and boats of then are drawn.
            const m = ND.model;
            const others = ND.view.all.filter((b) => !b.isUs && b.cur).length;
            return m.from <= ND.view.now - 60 * 60e3 && m.to >= ND.view.now && others > 5;
        };
        const out = {whole: 0, late: 0, steps: 0, redrawn: 0};
        let was = '';
        // 4 s of movement with no pause, back from now and forward again.
        for (let i = 1; i <= 100; i++) {
            const back = i <= 50 ? i : 100 - i;
            sl.value = String(Number(sl.max) - 30 - 4 * back);
            sl.dispatchEvent(new Event('input'));
            if (i > 25) {
                out.steps++;
                if (whole()) out.whole++;
                if (map.innerHTML !== was) out.redrawn++;
                if (ND.view.all.some((b) => b.series.some((r) => r.t > ND.view.now))) out.late++;
            }
            was = map.innerHTML;
            await new Promise((r) => setTimeout(r, 40));
        }
        return out;
    });
    const what = JSON.stringify({drag, asked});
    assert.equal(drag.whole, drag.steps, `every step after the first fetch has its boats: ${what}`);
    assert.equal(drag.redrawn, drag.steps, `and is drawn: ${what}`);
    assert.equal(drag.late, 0, `nothing after the time shown: ${what}`);
    assert.ok(asked.tracks >= 1 && asked.tracks <= 4, `few fetches: ${what}`);
    assert.ok(asked.snapshot <= 1 && asked.trails <= 1, `no boat list or full tracks: ${what}`);

    // The same boats and reports as when fetched afresh for that time.
    const shown = () =>
        page.evaluate(() => JSON.stringify(ND.view.all.map((b) => [b.id, b.series.map((r) => r.t), b.cur && b.cur.t])));
    const held = await shown();
    await page.evaluate(() => {
        ND.model.tracksKey = '';
        document.getElementById('timeSlider').dispatchEvent(new Event('input'));
    });
    await page.waitForFunction(() => ND.model.tracksKey !== '');
    await page.waitForTimeout(100);
    assert.equal(await shown(), held);
    // Back to live: the live tracks again, and nothing held from the past.
    await page.click('#liveBtn');
    await page.waitForFunction(() => ND.model.tracksKey.startsWith('live:'));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('boat popup: its x over a tab closes the popup and leaves the tab, by touch and by mouse', async () => {
    for (const how of ['tap', 'click']) {
        const {ctx, page, errors} = await open(how === 'tap' ? PHONE : TABLET);
        await tab(page, 'boats');
        for (const over of ['#tabbar [data-tab="tcf"]', '#tabbar [data-tab="geo"]', '#timeBtn']) {
            const id = await page.evaluate((q) => {
                const b = ND.model.snap.boats.find((x) => !x.isUs && x.name);
                ND.select(b.id, 100, 300);
                // Put the x over the middle of the control.
                const mid = (e) => {
                    const r = e.getBoundingClientRect();
                    return [r.x + r.width / 2, r.y + r.height / 2];
                };
                const tip = document.getElementById('tip');
                const [cx, cy] = mid(document.querySelector(q));
                const [x, y] = mid(document.getElementById('tipClose'));
                tip.style.left = parseFloat(tip.style.left) + cx - x + 'px';
                tip.style.top = parseFloat(tip.style.top) + cy - y + 'px';
                return b.id;
            }, over);
            assert.ok(id != null);
            await page.locator('#tipClose')[how]();
            await page.waitForTimeout(400); // a late click would have landed
            const what = `${how} over ${over}`;
            assert.equal(await page.locator('#tip').isVisible(), false, `${what}: closed`);
            assert.equal(await page.evaluate(() => ND.prefs.tab), 'boats', `${what}: same tab`);
            assert.equal(await page.locator('#timepop').isVisible(), false, `${what}: no time popup`);
        }
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('boat popup: its x is a finger wide, and nothing else is under it', async () => {
    for (const [name, opts] of [
        ['narrow', {...PHONE, viewport: {width: 320, height: 640}}],
        ['phone', PHONE],
        ['tablet', TABLET]
    ]) {
        const {ctx, page, errors} = await open(opts);
        await tab(page, 'boats');
        // Us, a boat, and one with a long name and design.
        for (const who of ['us', 'boat', 'long']) {
            const r = await page.evaluate((who) => {
                const b = ND.view.all.find((x) => x.isUs === (who === 'us') && x.cur);
                if (who === 'long') {
                    const name = ND.model.snap.boats.find((x) => x.id === b.id);
                    Object.assign(name, {name: 'Kraken Sails Toecutter (DH)', design: 'Beneteau First 44.7'});
                    ND.setPrefs({}); // drawn again, with it
                }
                ND.select(b.id, 100, 200);
                const box = (e) => e.getBoundingClientRect();
                const x = box(document.getElementById('tipClose'));
                const tip = document.getElementById('tip');
                const over = [];
                const walk = document.createTreeWalker(tip, NodeFilter.SHOW_TEXT);
                const rects = [...tip.querySelectorAll('button, input')].map((e) => [e.id || e.textContent, box(e)]);
                while (walk.nextNode()) {
                    if (walk.currentNode.parentElement.id === 'tipClose') continue;
                    const g = document.createRange();
                    g.selectNodeContents(walk.currentNode);
                    for (const c of g.getClientRects()) rects.push([walk.currentNode.data, c]);
                }
                for (const [what, c] of rects)
                    if (c.width && c.left < x.right && c.right > x.left && c.top < x.bottom && c.bottom > x.top)
                        over.push(what);
                const t = box(tip);
                const nav = box(tip.querySelector('.tipnav'));
                return {
                    w: x.width,
                    h: x.height,
                    over,
                    text: tip.querySelector('.tiphead').textContent,
                    step: box(document.getElementById('tipBack')).width,
                    inside: x.left >= t.left && x.right <= t.right && x.top >= t.top,
                    onScreen: t.left >= 0 && t.right <= innerWidth,
                    gap: nav.top - box(tip.querySelector('.tiphead')).bottom
                };
            }, who);
            const what = `${name}, ${who}: ${JSON.stringify(r)}`;
            assert.ok(r.w >= 44 && r.h >= 44, what);
            assert.deepEqual(r.over, [], what);
            assert.ok(r.inside && r.onScreen, what);
            assert.ok(r.step >= 40, what);
            assert.equal(who === 'long', /Toecutter.*44\.7/.test(r.text), what);
            assert.ok(r.gap < 12, `the time beside it, not below: ${what}`);
            await shot(page, `popup-x-${name}-${who}`);
            // Near its corner, not only its middle.
            const x = await page.locator('#tipClose').boundingBox();
            await page.touchscreen.tap(x.x + 5, x.y + x.height - 5);
            await page.locator('#tip').waitFor({state: 'hidden'});
        }
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('time popup: look back an hour, then back to live', async () => {
    const {ctx, page} = await open(TABLET);
    await tab(page, 'boats');
    await page.click('#timeBtn');
    await page.locator('#timepop').waitFor({state: 'visible'});
    for (let i = 0; i < 6; i++) await page.click('#backBtn');
    // Looking back: the local time of the view on the button, marked as not live; the
    // race time in the popup, clear of the close button.
    await page.locator('#timeBtn.past').waitFor();
    const want = await page.evaluate(() => {
        const d = new Date(ND.model.viewT);
        const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        const today = new Date().toDateString() === d.toDateString();
        return (today ? '' : d.toLocaleDateString([], {weekday: 'short'}) + ' ') + hm;
    });
    assert.equal(await page.locator('#timeBtnVal').textContent(), want + ' · 60m');
    assert.match(await page.locator('#timeVal').textContent(), / · race \+5h0\d$/);
    const [tv, x] = await Promise.all(['#timeVal', '#timeClose'].map((s) => page.locator(s).boundingBox()));
    assert.ok(tv.y >= x.y + x.height - 1 || tv.x + tv.width <= x.x, 'race time not under the close button');
    await waitFor(async () => (await page.evaluate(() => ND.model.tracksKey)).startsWith('at:'), 'history fetched');
    assert.ok((await page.locator('#blist .spk .dot').count()) > 5, 'charts drawn from history');
    await shot(page, 'tablet-history');
    await page.click('#liveBtn');
    await page.locator('#timeVal', {hasText: / · race \+6h00 · live$/}).waitFor();
    assert.match(await page.locator('#timeBtnVal').textContent(), /^(\w+ )?\d\d:\d\d · 60m$/);
    assert.equal(await page.evaluate(() => ND.model.viewT), null);
    await ctx.close();
});

test('time popup opens at the very top of the page and its x closes it (phone)', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.click('#timeBtn');
    const pop = page.locator('#timepop');
    await pop.waitFor({state: 'visible'});
    const r = await pop.boundingBox();
    assert.ok(r.y <= 8, `popup top ${r.y}`);
    assert.ok(r.x >= 0 && r.x + r.width <= 390, `popup inside the screen ${r.x}..${r.x + r.width}`);
    await shot(page, 'phone-timepop');
    await page.click('#timeClose');
    await pop.waitFor({state: 'hidden'});
    assert.equal(await page.locator('#timeBtn.on').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Boats: headings sort; Boat cycles name, SOG, COG, range, then reversed', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'boats');
    await page.locator('#blist .brow[data-id]').nth(3).waitFor();
    assert.equal(await page.locator('#sortSel').count(), 0, 'no Sort menu');
    const boatHead = page.locator('#bhead [data-sort="boat"] b');
    // Stored default (the old Near): range, nearest first.
    assert.equal(await boatHead.textContent(), 'Range ▲');
    const seen = [];
    for (let i = 0; i < 8; i++) {
        await page.click('#bhead [data-sort="boat"]');
        seen.push(await boatHead.textContent());
    }
    assert.deepEqual(seen, ['Boat ▼', 'SOG ▲', 'COG ▼', 'Range ▼', 'Boat ▲', 'SOG ▼', 'COG ▲', 'Range ▲']);
    // A-Z: our row first, then names in order.
    while ((await boatHead.textContent()) !== 'Boat ▲') await page.click('#bhead [data-sort="boat"]');
    const names = await page.locator('#blist .brow[data-id] .bn').allTextContents();
    const others = names.slice(1);
    assert.deepEqual(
        others,
        [...others].sort((a, b) => a.localeCompare(b))
    );
    // VMG: best first (the latest VMG shown in each chart), our row in its place.
    await page.click('#bhead [data-sort="vmg"]');
    assert.equal(await page.locator('#bhead [data-sort="vmg"] b').textContent(), 'VMC ▼');
    assert.equal(await boatHead.textContent(), 'Boat');
    const vmgs = await page.$$eval('#blist .brow[data-id]:not(.gone)', (rows) =>
        rows
            .map((r) => r.querySelector('.chart .cv'))
            .filter(Boolean)
            .map((c) => Number(c.textContent.replace('\u2212', '-')))
    );
    for (let i = 1; i < vmgs.length; i++) assert.ok(vmgs[i] <= vmgs[i - 1] + 0.05, `VMG order ${vmgs}`);
    await page.click('#bhead [data-sort="vmg"]');
    assert.equal(await page.locator('#bhead [data-sort="vmg"] b').textContent(), 'VMC ▲');
    // Remembered across a reload.
    await page.reload();
    await page.locator('#blist .brow[data-id]').nth(3).waitFor();
    assert.equal(await page.locator('#bhead [data-sort="vmg"] b').textContent(), 'VMC ▲');
    await shot(page, 'phone-boats-sorted');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Boats: tapping a chart widens its column, then doubles the rows, then back', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'boats');
    await page.locator('#blist .brow[data-id]').nth(3).waitFor();
    const size = () =>
        page.evaluate(() => {
            const row = document.querySelectorAll('#blist .brow[data-id]')[1];
            const box = (s) => {
                const e = row.querySelector(s);
                const r = e.getBoundingClientRect();
                return {w: r.width, h: r.height, shown: getComputedStyle(e).display !== 'none'};
            };
            return {
                vmg: box('[data-chart="vmg"]'),
                lead: box('[data-chart="lead"]'),
                row: row.getBoundingClientRect().height,
                list: row.getBoundingClientRect().width
            };
        });
    const a = await size();
    assert.ok(a.vmg.shown && a.lead.shown);
    await page.locator('#blist .brow[data-id]').nth(1).locator('[data-chart="lead"]').click();
    const b = await size();
    assert.ok(!b.vmg.shown, 'VMG hidden');
    assert.ok(b.lead.w > a.lead.w * 1.7, `Lead wide ${a.lead.w} -> ${b.lead.w}`);
    assert.equal(await page.locator('#bhead [data-col="vmg"]').isVisible(), false, 'VMG heading hidden');
    await shot(page, 'phone-boats-wide');
    await page.locator('#blist .brow[data-id]').nth(1).locator('[data-chart="lead"]').click();
    const c = await size();
    assert.ok(c.lead.h > b.lead.h * 1.8, `Lead tall ${b.lead.h} -> ${c.lead.h}`);
    assert.ok(c.lead.w > a.lead.w * 1.7, 'still wide');
    await shot(page, 'phone-boats-tall');
    // Kept across a reload.
    await page.reload();
    await page.locator('#blist .brow[data-id]').nth(3).waitFor();
    assert.deepEqual(await size(), c);
    await page.locator('#blist .brow[data-id]').nth(1).locator('[data-chart="lead"]').click();
    const d = await size();
    assert.ok(d.vmg.shown && d.lead.shown && Math.abs(d.lead.h - a.lead.h) < 1, 'back to normal');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('TCF: Sailed over DTF in one cell; no heading overlaps another, on a phone and a wide screen', async () => {
    for (const dev of [PHONE, TABLET]) {
        const {ctx, page, errors} = await open(dev);
        await tab(page, 'tcf');
        await page.locator('#tcflist .brow[data-id] .sl').nth(5).waitFor();
        const r = await page.evaluate(() => {
            const box = (e) => e.getBoundingClientRect();
            const bs = [...document.querySelectorAll('#tcfhead b')].map((b) => {
                const x = box(b);
                return {t: b.textContent, l: x.left, r: x.right, top: x.top, bot: x.bottom};
            });
            const row = document.querySelector('#tcflist .brow[data-id]:not(.us)');
            return {bs, sl: box(row.querySelector('.sl')), dtg: box(row.querySelector('.sd .dtg'))};
        });
        for (const a of r.bs)
            for (const b of r.bs) {
                if (a === b || a.bot <= b.top || b.bot <= a.top) continue;
                assert.ok(a.r <= b.l + 0.5 || b.r <= a.l + 0.5, `${a.t} overlaps ${b.t}`);
            }
        assert.ok(r.sl.bottom <= r.dtg.top + 1, 'Sailed above DTF');
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('TCF: tapping a Net chart hides TCF, DTF and Expected/Actual for wider charts, then doubles the rows, then back', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'tcf');
    await page.locator('#tcflist .brow:not(.us)').nth(2).waitFor();
    const size = () =>
        page.evaluate(() => {
            const row = document.querySelectorAll('#tcflist .brow:not(.us)')[0];
            const shown = (s) => getComputedStyle(row.querySelector(s)).display !== 'none';
            const r = row.querySelector('.chart.net').getBoundingClientRect();
            return {
                w: r.width,
                h: r.height,
                name: row.querySelector('.tid').getBoundingClientRect().width,
                head: document.querySelector('#tcfhead .th-name').getBoundingClientRect().width,
                tcf: shown('.tcfin'),
                dtf: shown('.tn.sd'),
                sa: shown('.tn.sa'),
                heads: [...document.querySelectorAll('#tcfhead .th-tcf, #tcfhead .th-n')].filter(
                    (e) => getComputedStyle(e).display !== 'none'
                ).length,
                right: row.getBoundingClientRect().right,
                vw: innerWidth
            };
        });
    const net = () => page.locator('#tcflist .brow:not(.us) .chart.net').first().click();
    const a = await size();
    assert.ok(a.tcf && a.dtf && a.sa && a.heads === 3, JSON.stringify(a));
    await net();
    const b = await size();
    assert.ok(!b.tcf && !b.dtf && !b.sa && b.heads === 0, `columns hidden: ${JSON.stringify(b)}`);
    assert.ok(b.w > a.w * 1.7, `Net wide ${a.w} -> ${b.w}`);
    assert.ok(b.right <= b.vw + 0.5);
    assert.ok(Math.abs(a.name - a.head) < 1 && a.name >= 60, `name column ${a.name}, heading ${a.head}`);
    assert.equal(b.name, a.name, 'the name column keeps its width');
    await shot(page, 'phone-tcf-wide');
    await net();
    const c = await size();
    assert.ok(c.h > b.h * 1.8 && c.w > a.w * 1.7, `tall and still wide: ${b.h} -> ${c.h}`);
    assert.equal(c.name, a.name, 'the name column keeps its width');
    await noPageScroll(page);
    await shot(page, 'phone-tcf-tall');
    await page.reload();
    await page.locator('#tcflist .brow:not(.us)').nth(2).waitFor();
    assert.deepEqual(await size(), c, 'kept across a reload');
    // A tap on the name still selects rather than stepping.
    await page.locator('#tcflist .brow:not(.us) .bn').first().click();
    await page.locator('#tip').waitFor({state: 'visible'});
    await page.locator('#tipClose').click();
    assert.deepEqual(await size(), c);
    await net();
    const d = await size();
    assert.ok(
        d.tcf && d.dtf && d.sa && Math.abs(d.h - a.h) < 1 && Math.abs(d.w - a.w) < 1,
        `back to normal: ${JSON.stringify([a, d])}`
    );
    assert.deepEqual(errors, []);
    await ctx.close();
    // A wide screen too: the name column never moves.
    const t = await open(TABLET);
    await tab(t.page, 'tcf');
    await t.page.locator('#tcflist .brow:not(.us)').nth(2).waitFor();
    const nameW = () =>
        t.page.evaluate(() => document.querySelector('#tcflist .brow:not(.us) .tid').getBoundingClientRect().width);
    const ws = [await nameW()];
    for (let k = 0; k < 3; k++) {
        await t.page.locator('#tcflist .brow:not(.us) .chart.net').first().click();
        ws.push(await nameW());
    }
    assert.ok(ws.every((w) => w === ws[0]) && ws[0] > 200, `tablet name widths ${ws}`);
    assert.deepEqual(t.errors, []);
    await t.ctx.close();
});

test('a boat selected on one tab stays selected on the others', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'boats');
    const row = page.locator('#blist .brow[data-id]:not(.us)').first();
    const id = await row.getAttribute('data-id');
    await row.locator('.bn').click();
    await page.locator('#tip').waitFor({state: 'visible'});
    await page.locator('#tipClose').click();
    for (const t of ['tcf', 'geo', 'boats']) {
        await tab(page, t);
        assert.equal(await page.evaluate(() => ND.view.sel), id, `selected on ${t}`);
    }
    await tab(page, 'tcf');
    await page.locator(`#tcflist .brow.hi[data-id="${id}"]`).waitFor();
    await page.selectOption('#showSel', 'all');
    await page.click('#tcfhead [data-sort="dtf"]');
    assert.equal(await page.evaluate(() => ND.view.sel), id, 'kept by the top bar and sorting');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('popup: a small table of speeds, less ours, COG, range, lead and time; its TCF box corrects them', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.evaluate(() => ND.setPrefs({show: 'all'}));
    await page.selectOption('#upSel', 'waypoint');
    await tab(page, 'boats');
    await page.locator('#blist .brow:not(.us)').first().waitFor();
    const id = await page.evaluate(
        () => ND.view.all.find((b) => !b.isUs && b.cur && b.series.length > 3 && ND.view.usAt(b.cur.t)).id
    );
    if (!(await page.evaluate((id) => ND.view.all.find((b) => b.id === id).nemesis, id)))
        await page.evaluate((id) => ND.toggleNemesis(id), id);
    try {
        // Show = Nemeses draws our track only at their report times: neither number may use that.
        await page.evaluate(() => ND.setPrefs({show: 'nemeses'}));
        await page.waitForFunction(() => ND.view.all.find((b) => b.isUs).atReports);
        // The rows as shown, and as worked out from the reports.
        const read = (id, flip = false) =>
            page.evaluate(
                ([id, flip]) => {
                    ND.render(true);
                    const v = ND.view;
                    const us = v.all.find((x) => x.isUs);
                    const b = id ? v.all.find((x) => x.id === id) : us;
                    ND.select(b.id);
                    const box = document.getElementById('tipTcf');
                    const first = box && box.checked;
                    if (flip) box.click();
                    const tcf = !!box && document.getElementById('tipTcf').checked;
                    const kn = (x) => UNITS.fmt(UNITS.kn(x), 1);
                    const d = (x) => DRAW.signed(UNITS.kn(x), 1).replace('&minus;', '\u2212');
                    const d2 = (x) => DRAW.signed(UNITS.nm(x), 1).replace('&minus;', '\u2212');
                    const i = b.series.indexOf(b.cur);
                    const u = v.usAt(b.cur.t);
                    const ctx = v.frame === 'north' ? {...v.ctx, frame: 'waypoint', wp: v.course || v.wp} : v.ctx;
                    const V = DERIVE.vmgAbs(b.series, i, ctx);
                    const o = DERIVE.ourVmgFor(b.series, i, ctx);
                    const k = tcf ? us.tcf / b.tcf : 1;
                    const I = DERIVE.vmcInstant(b.cur, ctx.wp);
                    const oi = DERIVE.vmcInstant(u, ctx.wp);
                    const rows = {};
                    for (const tr of document.querySelectorAll('#tip tr[data-row]'))
                        rows[tr.dataset.row] = [...tr.children].map((c) => c.textContent);
                    return {
                        rows,
                        first,
                        tcf,
                        head: [...document.querySelectorAll('#tip .tiph td')].map((c) => c.textContent),
                        text: document.querySelector('#tip').innerText,
                        sog: b.cur.sogMs,
                        instant: DERIVE.vmcInstant(b.cur, v.wp),
                        instantKn: kn(DERIVE.vmcInstant(b.cur, v.wp)),
                        wantSog: ['SOG', kn(b.cur.sogMs), d(b.cur.sogMs * k - u.sogMs)],
                        wantV: [kn(V), d(V * k - o)],
                        lead: d2(
                            v.frame === 'north'
                                ? DERIVE.dtg(u, v.course || v.wp) - DERIVE.dtg(b.cur, v.course || v.wp)
                                : DERIVE.lead(b.cur, u, v.frame, v.wp)
                        ),
                        net: (() => {
                            const n = v.course ? ND.raceRow(v, b, b.cur).net : null;
                            if (n == null) return null;
                            const at = (r) => ND.raceRow(v, b, r).net;
                            const g = DERIVE.leadChange(b.series, i, at, v.periodMs, v.staleMs);
                            return `${d2(n)}nm` + (g ? ` Δ ${d2(g.d)}nm/${UNITS.fmtAge(g.ms)}` : '');
                        })(),
                        // The change since the period began, from the reports either side of then.
                        gain: (() => {
                            const at = (r) => {
                                const o = v.usAt(r.t);
                                if (!o) return null;
                                if (v.frame === 'cog') return DERIVE.leadAlong(r, o, DERIVE.frameDir('cog', u));
                                const to = v.frame === 'north' ? v.course || v.wp : v.wp;
                                return DERIVE.dtg(o, to) - DERIVE.dtg(r, to);
                            };
                            const from = b.cur.t - v.periodMs;
                            const n = b.series.findIndex((r) => r.t >= from);
                            const [p, q] = [b.series[n - 1], b.series[n]];
                            const usable = p && q.t - p.t <= v.staleMs && at(p) != null && at(q) != null;
                            const f = usable ? (from - p.t) / (q.t - p.t) : 1;
                            const was = usable ? at(p) + (at(q) - at(p)) * f : at(q);
                            const ms = usable ? v.periodMs : b.cur.t - q.t;
                            return `${d2(at(b.cur) - was)}nm/${UNITS.fmtAge(ms)}`;
                        })(),
                        dtg: UNITS.fmt(
                            UNITS.nm(DERIVE.dtg(b.cur, v.frame === 'waypoint' ? v.wp : v.course || v.wp)),
                            1
                        ),
                        // From the boat itself to the mark it is sailing to.
                        btw: (() => {
                            const to = v.frame === 'waypoint' ? v.wp : v.course || v.wp;
                            const m = to.isCourse ? to.marks[to.mark(b.cur)] : to;
                            const deg = Math.round((GEO.bearing(b.cur, m) * 180) / Math.PI) % 360;
                            return `${String(deg).padStart(3, '0')}°`;
                        })(),
                        dtgName: v.frame !== 'waypoint' && v.course ? 'DTF' : 'DTG',
                        // Theirs less ours, the short way round.
                        turn: (() => {
                            const x = Math.round(((((b.cur.cogRad - u.cogRad) * 180) / Math.PI + 540) % 360) - 180);
                            return `${x > 0 ? '+' : x < 0 ? '\u2212' : ''}${Math.abs(x)}°`;
                        })(),
                        wantI: ['VMC', kn(I), d(I * k - oi)],
                        range: UNITS.fmt(UNITS.nm(GEO.distance(u, b.cur)), 1)
                    };
                },
                [id, flip]
            );
        const us = await read(null);
        assert.equal(us.first, null, 'no TCF box on us');
        assert.ok(us.instant <= us.sog, 'never above SOG');
        assert.deepEqual(us.rows.vmg, ['VMC', us.instantKn]);
        assert.deepEqual(us.head, ['kn'], 'no differences on us');
        assert.deepEqual(Object.keys(us.rows), ['sog', 'vmg', 'cog', 'btw', 'dtg', 'tcf', 'src']);
        assert.match(us.rows.tcf[1], /^\d\.\d{3}$/);
        assert.deepEqual(us.rows.btw, ['BTW', us.btw]);
        assert.deepEqual(us.rows.dtg, [us.dtgName, `${us.dtg}nm`]);
        // A TCF, so corrected and as sailed differ. The box opens as View's TCF.
        assert.equal((await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1.25})).status, 200);
        await page.waitForFunction((id) => ND.view.all.find((b) => b.id === id).tcf === 1.25, id);
        for (const [up, label] of [
            ['cog', 'VMG'],
            ['north', 'avg VMC'],
            ['waypoint', 'avg VMC']
        ]) {
            await page.evaluate((up) => ND.setPrefs({up}), up);
            await page.waitForFunction((up) => ND.view.frame === up, up);
            const seen = {};
            for (const [view, flip] of [
                [false, false],
                [false, true],
                [true, false],
                [true, true]
            ]) {
                await page.evaluate((vecTcf) => ND.setPrefs({vecTcf}), view);
                const p = await read(id, flip);
                const at = `${up}, View TCF ${view}${flip ? ', then tapped' : ''}`;
                assert.equal(p.first, view, `${at}: opens as View`);
                assert.equal(p.tcf, view !== flip, at);
                seen[p.tcf] = p.rows;
                const inst = up === 'cog' ? [] : ['vmc']; // VMG is of the moment already
                const lead = p.tcf && p.net !== null ? 'net' : 'lead';
                assert.deepEqual(
                    Object.keys(p.rows),
                    ['sog', ...inst, 'vmg', 'cog', 'btw', 'range', lead, 'dtg', 'tcf', 'src'],
                    at
                );
                assert.deepEqual(p.rows.btw, ['BTW', p.btw], at);
                assert.deepEqual(p.rows.tcf, ['TCF', '1.250'], at);
                if (lead === 'net') assert.deepEqual(p.rows.net, ['Lead TCF', p.net], at);
                else assert.deepEqual(p.rows.lead, ['Lead', `${p.lead}nm Δ ${p.gain}`], at);
                assert.deepEqual(p.rows.dtg, [p.dtgName, `${p.dtg}nm`], at);
                if (inst.length) assert.deepEqual(p.rows.vmc, p.wantI, at);
                assert.deepEqual(p.head, ['kn', p.tcf ? 'Δ TCF' : 'Δ'], at);
                assert.deepEqual(p.rows.sog, p.wantSog, at);
                assert.deepEqual(p.rows.vmg, [label, ...p.wantV], at);
                assert.match(p.rows.cog[1], /^\d{3}° Δ [+\u2212]?\d{1,3}°$/);
                assert.equal(p.rows.cog[1].split(' Δ ')[1], p.turn, at);
                assert.match(p.rows.range[1], new RegExp(`^${p.range}nm @ \\d{3}°$`));
                assert.match(p.text, /\d\d:\d\d \(.+ ago\)/);
                assert.doesNotMatch(p.text, /next|us at/, 'nothing more');
            }
            assert.notEqual(seen.true.sog[2], seen.false.sog[2], `${up}: the box changes the difference`);
            assert.equal(seen.true.sog[1], seen.false.sog[1], `${up}: not the SOG`);
        }
        // It opens as View's TCF. A finger's tap changes this popup only, and
        // keeps it open and on the screen.
        await page.evaluate(() => ND.setPrefs({vecTcf: false}));
        await tab(page, 'geo');
        await page.evaluate((id) => ND.select(id, 380, 400), id);
        assert.equal(await page.isChecked('#tipTcf'), false, 'as View, TCF');
        const lbl = await page.locator('#tip .tiptcf').boundingBox();
        assert.ok(lbl.height >= 28 && lbl.width >= 44, `a finger's size: ${JSON.stringify(lbl)}`);
        await page.locator('#tip .tiptcf').tap();
        assert.equal(await page.isChecked('#tipTcf'), true);
        assert.equal(await page.locator('#tip').isVisible(), true, 'still open');
        assert.deepEqual(await page.evaluate(() => ND.prefs.vecTcf), false);
        const wide = await page.locator('#tip').boundingBox();
        assert.ok(wide.x >= 0 && wide.x + wide.width <= PHONE.viewport.width, JSON.stringify(wide));
        await shot(page, 'phone-popup-tcf');
        await page.evaluate((id) => ND.select(id, 380, 400), id);
        assert.equal(await page.isChecked('#tipTcf'), false, 'opened again: as View, TCF');
        await shot(page, 'phone-popup-sailed');
        await page.evaluate(() => ND.setPrefs({vecTcf: false}));
        await tab(page, 'boats');
        // The difference in COG across north, both ways; none when either COG is unknown.
        const cogs = await page.evaluate((id) => {
            const b = ND.view.all.find((x) => x.id === id);
            const ours = ND.view.usSeries;
            const was = [b.cur.cogRad, ours.map((x) => x.cogRad)];
            const R = Math.PI / 180;
            const out = [
                [10, 350],
                [350, 10],
                [90, 90],
                [90, null],
                [null, 90]
            ].map(([t, o]) => {
                b.cur.cogRad = t == null ? null : t * R;
                for (const x of ours) x.cogRad = o == null ? null : o * R;
                ND.select(id);
                return document.querySelector('#tip tr[data-row="cog"] td').textContent;
            });
            b.cur.cogRad = was[0];
            ours.forEach((x, j) => (x.cogRad = was[1][j]));
            ND.select(id);
            return out;
        }, id);
        assert.deepEqual(cogs, ['010° Δ +20°', '350° Δ \u221220°', '090° Δ 0°', '090°', '---°']);
        // Each row on one line, inside the screen.
        const heights = await page.evaluate(() =>
            [...document.querySelectorAll('#tip tr[data-row]')].map((r) => r.offsetHeight)
        );
        assert.ok(Math.max(...heights) < 26, heights.join());
        const box = await page.locator('#tip').boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= PHONE.viewport.width, JSON.stringify(box));
        // Its longest line, with three figures everywhere, stays inside it too.
        const over = await page.evaluate(() => {
            const td = document.querySelector('#tip tr[data-row="lead"] .tipw');
            const was = td.innerHTML;
            td.innerHTML = '&minus;187.2nm &Delta; &minus;13.0nm/720m';
            const t = document.querySelector('#tip');
            const r = [t.scrollWidth - t.clientWidth, getComputedStyle(t).fontSize];
            td.innerHTML = was;
            return r;
        });
        assert.ok(over[0] <= 0, `popup overflows by ${over[0]} px`);
        assert.equal(over[1], '15.6px');
        await shot(page, 'phone-popup-table');

        // Sorting by VMC places us by our whole track, not the samples Show draws.
        const order = await page.evaluate(() => {
            const calls = [];
            const f = DERIVE.ownVmgAbs;
            DERIVE.ownVmgAbs = (s, j, c) => (calls.push(s === ND.view.usSeries || s.length), f(s, j, c));
            const full = ND.view.usSeries.length;
            const cut = ND.view.all.find((b) => b.isUs).series.length;
            ND.render(true);
            DERIVE.ownVmgAbs = f;
            return {n: calls.length, short: calls.filter((x) => x !== true && x < full).length, full, cut};
        });
        assert.ok(order.cut < order.full && order.n > 0, JSON.stringify(order));
        assert.equal(order.short, 0, JSON.stringify(order));
        assert.deepEqual(errors, []);
    } finally {
        await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1});
        await page.evaluate(() => ND.setPrefs({up: 'waypoint', vecTcf: true})).catch(() => {});
        await page.evaluate((id) => ND.toggleNemesis(id), id).catch(() => {});
        await page.evaluate(() => ND.setPrefs({show: 'all'})).catch(() => {});
        await page.waitForTimeout(500);
        await ctx.close();
    }
});

test('Race on a phone: a tap anywhere on the name selects the boat, on the next mark opens its picker', async () => {
    const saved = (await snapshot()).course.map(({name, waypointId, lat, lon}) =>
        waypointId ? {name, waypointId} : {name, lat, lon}
    );
    const A = (await srv.app.call('GET', '/signalk/v1/api/nemesis/tracks', {query: {periodS: '3600'}})).body.own[0];
    const marks = ['One', 'Two'].map((name, i) => ({name, lat: A.lat + 2 + i, lon: A.lon}));
    assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks})).status, 200);
    const {ctx, page, errors} = await open(PHONE);
    try {
        await tab(page, 'tcf');
        await page.waitForFunction(() => ND.view.course && document.querySelector('#tcflist [data-mark]'));
        // The name's and the button's place now: rows can move at a poll.
        const place = () =>
            page.evaluate(() => {
                const n = document.querySelectorAll('#tcflist button[data-mark]')[1];
                const name = n.closest('[data-sel]').querySelector('.bn').getBoundingClientRect();
                const b = n.getBoundingClientRect();
                return {id: n.dataset.mark, x: name.left + 12, top: name.top, h: b.top - name.top, mark: b.top + 14};
            });
        const pick = page.locator('#markpop');
        for (const f of [0.1, 0.5, 0.7, 0.95]) {
            const p = await place();
            await page.touchscreen.tap(p.x, p.top + p.h * f);
            await page.waitForFunction((id) => ND.view.sel === id, p.id);
            assert.equal(await pick.isVisible(), false, `no picker at ${f} of the name`);
            await page.evaluate(() => ND.clearSel());
        }
        const p = await place();
        await page.touchscreen.tap(p.x, p.mark);
        await pick.waitFor({state: 'visible'});
        assert.equal(await page.evaluate(() => ND.view.sel), null, 'the button does not select');
        assert.deepEqual(errors, []);
    } finally {
        await srv.app.put(PUT_PATHS.setCourse, {marks: saved});
        await ctx.close();
    }
});

test('Race: tap a next mark to set it by hand, marked as set, back to Auto; shared by the server', async () => {
    const saved = (await snapshot()).course.map(({name, waypointId, lat, lon}) =>
        waypointId ? {name, waypointId} : {name, lat, lon}
    );
    const tr = (await srv.app.call('GET', '/signalk/v1/api/nemesis/tracks', {query: {periodS: '3600'}})).body;
    const A = tr.own[0];
    const marks = ['One', 'Two', 'Three', 'Four'].map((name, i) => ({name, lat: A.lat + 2 + i, lon: A.lon}));
    assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks})).status, 200);
    const {ctx, page, errors} = await open(PHONE);
    try {
        await tab(page, 'tcf');
        await page.waitForFunction(() => ND.view.course && ND.view.course.marks.length === 4);
        const id = await page.locator('#tcflist .brow:not(.us):not(.gone)').first().getAttribute('data-id');
        const btn = page.locator(`#tcflist [data-mark="${id}"]`);
        const pop = page.locator('#markpop');
        const auto = await btn.textContent();
        assert.match(auto, /^→ (One|Two|Three|Four)$/);
        // Measured in the page: the list is rebuilt at each poll, and boundingBox is null then.
        const tall = await page.evaluate(
            (id) => document.querySelector(`#tcflist [data-mark="${id}"]`).getBoundingClientRect().height,
            id
        );
        assert.ok(tall >= 28, 'tall enough to tap');
        await btn.tap();
        await pop.waitFor({state: 'visible'});
        assert.equal(await page.locator('#tip').isVisible(), false, 'not the details popup');
        assert.deepEqual(await pop.locator('[data-set]').allTextContents(), [
            `Auto (${auto.slice(2)})`,
            '1. One',
            '2. Two',
            '3. Three',
            '4. Four'
        ]);
        const box = await pop.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844);
        await shot(page, 'phone-race-next-mark-pop');
        // It stays open over polls; a tap elsewhere closes it and changes nothing.
        await page.waitForTimeout(POLL * 4);
        assert.equal(await pop.isVisible(), true);
        await page.locator('#tcfhead').tap({position: {x: 3, y: 3}});
        await pop.waitFor({state: 'hidden'});
        assert.equal(await btn.textContent(), auto);

        const dtf = () =>
            page.evaluate((id) => DERIVE.dtg(ND.view.all.find((b) => b.id === id).cur, ND.view.course), id);
        const before = await dtf();
        await btn.tap();
        await pop.locator('[data-set="3"]').tap();
        await pop.waitFor({state: 'hidden'});
        await page.waitForFunction((id) => ND.model.snap.nextMarks[id]?.mark === 3, id);
        await page.waitForTimeout(POLL * 4); // held over the refetch
        assert.equal(await btn.textContent(), 'set → Four');
        assert.ok(Math.abs((await dtf()) - before) > 1852, 'DTF follows');
        assert.equal((await snapshot()).nextMarks[id].on, true, 'on the server');
        await noPageScroll(page);
        await shot(page, 'phone-race-next-mark-set');
        // Another screen shows it too.
        const two = await open(TABLET);
        await tab(two.page, 'tcf');
        assert.equal(await two.page.locator(`#tcflist [data-mark="${id}"]`).textContent(), 'set → Four');
        await two.ctx.close();

        await btn.tap();
        assert.equal(await pop.locator('.on').textContent(), '4. Four');
        await pop.locator('[data-set="auto"]').tap();
        await page.waitForFunction(
            ([id, t]) => document.querySelector(`#tcflist [data-mark="${id}"]`).textContent === t,
            [id, auto]
        );
        await page.waitForTimeout(POLL * 4);
        assert.equal(await btn.textContent(), auto);
        assert.deepEqual((await snapshot()).nextMarks, {});

        // Refused: put back, with the reason.
        const said = page.waitForEvent('dialog').then(async (d) => (await d.accept(), d.message()));
        await page.evaluate((id) => {
            ND.view.snap.course[1].name = 'Old name';
            document.querySelector(`#tcflist [data-mark="${id}"]`).click();
            document.querySelector('#markpop [data-set="1"]').click();
        }, id);
        assert.match(await said, /Set next mark failed/);
        await page.waitForTimeout(POLL * 4);
        assert.equal(await btn.textContent(), auto);
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
        assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: saved})).status, 200);
    }
});

test('boat popup: with Up = North, VMC and DTF along the course; with Up = Waypoint, toward it', async () => {
    const saved = (await snapshot()).course.map(({name, waypointId, lat, lon}) =>
        waypointId ? {name, waypointId} : {name, lat, lon}
    );
    // A course nowhere near the waypoint: the boats' latest positions say which is used.
    const tr = (await srv.app.call('GET', '/signalk/v1/api/nemesis/tracks', {query: {periodS: '3600'}})).body;
    const A = tr.own[0];
    const marks = [
        {name: 'Top', lat: A.lat, lon: A.lon},
        {name: 'South', lat: A.lat - 1, lon: A.lon}
    ];
    assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks})).status, 200);
    const {ctx, page, errors} = await open(PHONE);
    try {
        await page.selectOption('#upSel', 'north');
        await tab(page, 'boats');
        await page.waitForFunction(() => ND.view.course && ND.view.course.marks.length === 2);
        const row = page.locator('#blist .brow[data-id]:not(.us)').first();
        const id = await row.getAttribute('data-id');
        const tipFor = async () => {
            await row.locator('.bn').tap();
            await page.locator('#tip').waitFor({state: 'visible'});
            return page.locator('#tip').textContent();
        };
        const want = (useCourse) =>
            page.evaluate(
                ([id, useCourse]) => {
                    const v = ND.view;
                    const b = v.all.find((x) => x.id === id);
                    const wp = useCourse ? v.course : v.wp;
                    const i = b.series.indexOf(b.cur);
                    const vmc = DERIVE.vmgAbs(b.series, i, {...v.ctx, frame: 'waypoint', wp});
                    return {vmc: UNITS.fmt(UNITS.kn(vmc), 1), d: UNITS.fmt(UNITS.nm(DERIVE.dtg(b.cur, wp)), 1)};
                },
                [id, useCourse]
            );
        let t = await tipFor();
        let w = await want(true);
        assert.ok(t.includes(`VMC${w.vmc}`) && t.includes(`DTF${w.d}nm`), t);
        await page.locator('#tipClose').tap();
        await page.selectOption('#upSel', 'waypoint');
        t = await tipFor();
        w = await want(false);
        assert.ok(t.includes(`VMC${w.vmc}`) && t.includes(`DTG${w.d}nm`), t);
        assert.deepEqual(errors, []);
        await ctx.close();
    } finally {
        await page.evaluate(() => ND.setPrefs({up: 'waypoint'})).catch(() => {});
        assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: saved})).status, 200);
    }
});

test('Chart: a SOG/COG line per current boat as long as the period; TCF box corrects it', async () => {
    const {ctx, page, errors} = await open(TABLET);
    await tab(page, 'geo');
    // COG indicator lines on, uncorrected (both not the defaults).
    await openView(page);
    await page.check('#cogChk');
    await page.uncheck('#vecTcfChk');
    await page.locator('#mapLine').tap();
    await page.locator('#mapcontent line.vec').nth(5).waitFor({state: 'attached'});
    // Each line: as far as the boat sails in the period at its SOG, along its COG.
    const measure = () =>
        page.evaluate(() => {
            const v = ND.view;
            const ppn = ND.tabs.geo.state().ppn;
            return [...document.querySelectorAll('#mapcontent line.vec')].map((l) => {
                const b = v.all.find((x) => x.id === l.dataset.id);
                const px = Math.hypot(l.x2.baseVal.value - l.x1.baseVal.value, l.y2.baseVal.value - l.y1.baseVal.value);
                return {id: b.id, us: !!b.isUs, px, want: ((b.cur.sogMs * v.periodMs) / 1000 / 1852) * ppn};
            });
        });
    let ls = await measure();
    const hulls = await page.locator('#mapcontent polygon').count();
    assert.ok(ls.length > 10 && ls.length <= hulls, `lines ${ls.length}, hulls ${hulls}`);
    for (const l of ls) assert.ok(Math.abs(l.px - l.want) <= Math.max(1, 0.02 * l.want), JSON.stringify(l));
    await shot(page, 'tablet-chart-vectors');
    // TCF corrected: x our TCF / its TCF. One boat at 1.25 against our 1.0: 0.8 as long.
    const id = ls.find((l) => !l.us && l.want > 20).id;
    assert.equal((await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1.25})).status, 200);
    await page.waitForFunction((id) => ND.view.all.find((b) => b.id === id).tcf === 1.25, id);
    const before = (await measure()).find((l) => l.id === id);
    await openView(page);
    await page.check('#vecTcfChk');
    await page.waitForTimeout(POLL * 2);
    ls = await measure();
    const after = ls.find((l) => l.id === id);
    assert.ok(Math.abs(after.px / before.px - 0.8) < 0.02, `ratio ${after.px / before.px}`);
    const us = ls.find((l) => l.us);
    if (us) assert.ok(Math.abs(us.px - us.want) <= Math.max(1, 0.02 * us.want), 'ours unchanged');
    assert.equal(await page.evaluate(() => ND.prefs.vecTcf), true);
    await page.uncheck('#vecTcfChk');
    assert.equal((await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1})).status, 200);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Chart: a relative performance halo per other boat, as sailed or TCF corrected, by Up; dashed without a TCF', async () => {
    const {ctx, page, errors} = await open(TABLET);
    let id = null;
    try {
        await tab(page, 'geo');
        // COG indicator lines on, uncorrected (both not the defaults); the instant halo alone.
        await openView(page);
        await page.check('#cogChk');
        await page.uncheck('#vecTcfChk');
        await page.uncheck('#relPerfAvgChk');
        await page.locator('#mapLine').tap();
        await page.locator('#mapcontent circle.perfnow').nth(5).waitFor({state: 'attached'});
        // Each ring: DERIVE.relPerfNow, the boat's newest report against our latest, green when +, red when -.
        const halos = () =>
            page.evaluate(() => {
                const v = ND.view;
                const us = v.all.find((x) => x.isUs);
                return [...document.querySelectorAll('#mapcontent circle.perfnow')].map((c) => {
                    const b = v.all.find((x) => x.id === c.dataset.id);
                    const k = b.series.length - 1;
                    const tcf = ND.prefs.vecTcf;
                    const want = DERIVE.relPerfNow(
                        b.series,
                        k,
                        v.usSeries,
                        v.usSeries.lastIndexOf(us.cur),
                        v.ctx,
                        tcf ? us.tcf / b.tcf : 1
                    );
                    return {
                        id: b.id,
                        us: !!b.isUs,
                        tcf: b.tcf,
                        dashWant: tcf && b.tcf === 1,
                        dv: Number(c.dataset.dv),
                        want,
                        fill: c.getAttribute('stroke'),
                        noFill: c.getAttribute('fill') === 'none',
                        dashed: c.hasAttribute('stroke-dasharray'),
                        r: Number(c.getAttribute('r'))
                    };
                });
            });
        const check = async (up) => {
            const hs = await halos();
            assert.ok(hs.length > 5, `${up}: halos ${hs.length}`);
            for (const h of hs) {
                assert.ok(!h.us, 'none on us');
                assert.ok(Math.abs(h.dv - h.want) < 1e-3, `${up} ${JSON.stringify(h)}`);
                const lvl = Math.abs(h.want) <= (0.1 * 1852) / 3600; // full precision: data-dv is rounded
                assert.equal(
                    h.fill,
                    lvl ? '#8a9099' : h.want > 0 ? '#1e9e3a' : '#d23a2a',
                    `${up} colour ${JSON.stringify(h)}`
                );
                assert.equal(h.dashed, h.dashWant, `${up} dashed only corrected, without a TCF`);
                assert.ok(h.noFill, 'a ring, no fill');
            }
            return hs;
        };
        // As sailed at first (TCF unticked): no dashes.
        assert.equal(await page.evaluate(() => ND.prefs.vecTcf), false);
        const hs0 = await check('waypoint as sailed');
        assert.ok(hs0.every((h) => !h.dashed));
        // TCF ticked: corrected, dashed without a TCF.
        await openView(page);
        await page.check('#vecTcfChk');
        await page.waitForTimeout(POLL);
        const hs = await check('waypoint');
        assert.ok(
            hs.some((h) => h.dashed),
            'no TCFs set: dashed'
        );
        // At most one per other boat's hull; the check above covers near-level ones (no dead band).
        const hulls = await page.locator('#mapcontent polygon').count();
        assert.ok(hs.length <= hulls - 1, `halos ${hs.length}, hulls ${hulls}`);
        await shot(page, 'tablet-chart-relperf');
        // Selecting a boat leaves its halo the same size (and so do the others).
        const radii = (list) => Object.fromEntries(list.map((x) => [x.id, x.r]));
        const before = radii(hs);
        const pick = hs[0].id;
        await page.evaluate((id) => ND.select(id), pick);
        await page.waitForFunction((id) => ND.view.sel === id, pick);
        await page.waitForTimeout(POLL);
        const after = radii(await halos());
        assert.equal(after[pick], before[pick], `selected halo r ${before[pick]} -> ${after[pick]}`);
        assert.deepEqual(after, before);
        await shot(page, 'tablet-chart-relperf-selected');
        await page.evaluate(() => ND.select(null));
        await page.waitForTimeout(POLL);
        assert.equal(await page.locator('#tip').isHidden(), true, 'no selection: the details closed');
        // A TCF: solid, and its value corrected by our TCF / its TCF.
        id = hs.find((h) => h.dv > 0).id;
        assert.equal((await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1.25})).status, 200);
        await page.waitForFunction((id) => ND.view.all.find((b) => b.id === id).tcf === 1.25, id);
        await page.waitForTimeout(POLL * 2);
        const h = (await check('waypoint tcf')).find((x) => x.id === id);
        assert.equal(h.dashed, false);
        for (const up of ['north', 'cog', 'course']) {
            await page.selectOption('#upSel', up);
            await page.waitForTimeout(POLL);
            await check(up);
        }
        // North up: plain corrected SOG against our latest.
        await page.selectOption('#upSel', 'north');
        await page.waitForTimeout(POLL);
        const north = await page.evaluate((id) => {
            const v = ND.view;
            const b = v.all.find((x) => x.id === id);
            const s = b.series[b.series.length - 1];
            const u = v.all.find((x) => x.isUs).cur; // our latest, not ours at their report
            const c = document.querySelector(`#mapcontent circle.perfnow[data-id="${CSS.escape(id)}"]`);
            return {dv: Number(c.dataset.dv), want: (s.sogMs * v.all.find((x) => x.isUs).tcf) / 1.25 - u.sogMs};
        }, id);
        assert.ok(Math.abs(north.dv - north.want) < 1e-3, JSON.stringify(north));
        // Unticked TCF: as sailed again, the 1.25 no longer counts.
        await openView(page);
        await page.uncheck('#vecTcfChk');
        await page.waitForTimeout(POLL);
        await check('north as sailed');
        // The tick box turns them off, and is remembered. TCF stays usable while either
        // COG indicator or Relative performance is ticked.
        assert.equal(await page.isChecked('#relPerfChk'), true, 'on by default');
        await page.uncheck('#relPerfChk');
        await page.waitForTimeout(POLL);
        assert.equal(await page.locator('#mapcontent circle.perfnow').count(), 0);
        assert.equal(await page.evaluate(() => ND.prefs.relPerf), false);
        assert.equal(await page.isDisabled('#vecTcfChk'), false, 'COG indicator still on');
        await page.uncheck('#cogChk');
        await page.waitForTimeout(POLL);
        assert.equal(await page.isDisabled('#vecTcfChk'), true, 'neither: TCF greyed out');
        await page.check('#relPerfChk');
        await page.waitForTimeout(POLL);
        assert.equal(await page.isDisabled('#vecTcfChk'), false, 'Relative performance alone');
        await page.check('#cogChk');
        assert.deepEqual(errors, []);
    } finally {
        await page
            .evaluate(() =>
                ND.setPrefs({up: 'waypoint', relPerf: true, relPerfAvg: true, vecTcf: true, cogLines: false})
            )
            .catch(() => {});
        if (id) await srv.app.put(PUT_PATHS.setTcf, {id, tcf: 1});
        await ctx.close();
    }
});

test('Chart: tracks held reach a whole period before a newest report as old as the stale time', async () => {
    const {ctx, page, errors} = await open(TABLET);
    let was = null;
    try {
        await tab(page, 'geo');
        await page.locator('#mapcontent circle.perf').nth(5).waitFor({state: 'attached'});
        was = await page.evaluate(() => ({periodMin: ND.prefs.periodMin, staleMin: ND.prefs.staleMin}));
        const asked = page.waitForRequest((r) => /\/tracks\?periodS=\d+$/.test(r.url()));
        await page.evaluate(() => ND.setPrefs({periodMin: 30, staleMin: 30}));
        const periodS = Number(new URL((await asked).url()).searchParams.get('periodS'));
        assert.ok(periodS >= 70 * 60, `asked for ${periodS / 60} min`);
        // 25 min after the last report, as the page would then hold them: still averages.
        await page.waitForFunction(() => ND.view.periodMs === 30 * 60e3);
        await page.waitForTimeout(POLL * 2);
        const n = await page.evaluate((spanS) => {
            const v = ND.view;
            let avg = 0;
            for (const b of v.all) {
                if (b.isUs || !b.series.length) continue;
                const from = b.series.at(-1).t + 25 * 60e3 - spanS * 1000;
                const s = b.series.filter((r) => r.t >= from);
                if (DERIVE.relPerfAvg(s, s.length - 1, v.ctx, 1, v.periodMs) != null) avg++;
            }
            return avg;
        }, periodS);
        assert.ok(n > 5, `averages ${n}`);
        assert.deepEqual(errors, []);
    } finally {
        if (was) await page.evaluate((p) => ND.setPrefs(p), was).catch(() => {});
        await ctx.close();
    }
});

test('Chart: relative performance averaged over the period as a borderless disc, the instant value an unfilled ring', async () => {
    const {ctx, page, errors} = await open(TABLET);
    try {
        await tab(page, 'geo');
        await page.locator('#mapcontent circle.perf').nth(5).waitFor({state: 'attached'});
        // Each disc: DERIVE.relPerfAvg over the period, no border; each ring DERIVE.relPerfNow,
        // no fill, sized as a disc of its value would be; a ring left out only when it would
        // sit on the disc's edge in the disc's colour.
        const read = () =>
            page.evaluate(() => {
                const v = ND.view;
                const us = v.all.find((x) => x.isUs);
                const out = [];
                for (const b of v.all) {
                    if (b.isUs) continue;
                    const q = (cls) =>
                        document.querySelector(`#mapcontent circle.${cls}[data-id="${CSS.escape(b.id)}"]`);
                    const c = q('perf');
                    const ring = q('perfnow');
                    if (!c && !ring) continue;
                    const k = b.series.length - 1;
                    const ratio = ND.prefs.vecTcf ? us.tcf / b.tcf : 1;
                    const attrs = (e) =>
                        e && {
                            dv: Number(e.dataset.dv),
                            r: Number(e.getAttribute('r')),
                            stroke: e.getAttribute('stroke'),
                            fill: e.getAttribute('fill'),
                            opacity: e.getAttribute('fill-opacity')
                        };
                    out.push({
                        id: b.id,
                        avg: DERIVE.relPerfAvg(b.series, k, v.ctx, ratio, v.periodMs),
                        now: DERIVE.relPerfNow(
                            b.series,
                            k,
                            v.usSeries,
                            v.usSeries.lastIndexOf(v.all.find((x) => x.isUs).cur),
                            v.ctx,
                            ratio
                        ),
                        disc: attrs(c),
                        ring: attrs(ring)
                    });
                }
                return out;
            });
        const len = 22;
        // Grows 0.23 len a knot up to 2 kn; grey within 0.1 kn either way.
        const radius = (dv) => len * (0.6 + 0.23 * Math.min(2, Math.abs(dv) / (1852 / 3600)));
        const colour = (dv) => (Math.abs(dv) <= (0.1 * 1852) / 3600 ? '#8a9099' : dv > 0 ? '#1e9e3a' : '#d23a2a');
        const out = await read();
        let rings = 0;
        let inside = 0;
        let outside = 0;
        let discs = 0;
        for (const h of out) {
            const j = JSON.stringify(h);
            if (h.avg == null) assert.equal(h.disc, null, `no average yet, no disc ${j}`);
            else {
                discs++;
                assert.ok(Math.abs(h.disc.dv - h.avg) < 1e-3, `the disc is the average ${j}`);
                assert.ok(Math.abs(h.disc.r - radius(h.avg)) < 0.06, `disc radius ${j}`);
                assert.equal(h.disc.stroke, 'none', `no border ${j}`);
                assert.equal(h.disc.fill, colour(h.avg), j);
                assert.equal(h.disc.opacity, '0.5', `one fill strength, only the size varies ${j}`);
            }
            const same =
                h.avg != null &&
                h.now != null &&
                colour(h.now) === colour(h.avg) &&
                Math.abs(radius(h.now) - radius(h.avg)) < 1;
            if (h.now == null || same) {
                assert.equal(h.ring, null, `no ring ${j}`);
                continue;
            }
            rings++;
            assert.ok(Math.abs(h.ring.dv - h.now) < 1e-3, `the ring is the instant value ${j}`);
            assert.ok(Math.abs(h.ring.r - radius(h.now)) < 0.06, `ring radius on the disc's scale ${j}`);
            assert.equal(h.ring.stroke, colour(h.now), j);
            assert.equal(h.ring.fill, 'none', `no fill ${j}`);
            if (h.disc) {
                if (h.ring.r < h.disc.r) inside++;
                else outside++;
            }
        }
        assert.ok(discs > 5, 'discs for most boats');
        assert.ok(rings > 0, 'some boats are doing differently now');
        await shot(page, 'tablet-chart-relperf-both');
        // Average alone: discs, no rings.
        await openView(page);
        await page.uncheck('#relPerfChk');
        await page.waitForTimeout(POLL);
        assert.equal(await page.locator('#mapcontent circle.perfnow').count(), 0, 'no rings');
        assert.ok((await page.locator('#mapcontent circle.perf').count()) > 5);
        assert.equal(await page.isDisabled('#vecTcfChk'), false, 'TCF usable with the average alone');
        // Instant alone: rings, no discs.
        await page.check('#relPerfChk');
        await page.uncheck('#relPerfAvgChk');
        await page.waitForTimeout(POLL);
        assert.equal(await page.locator('#mapcontent circle.perf').count(), 0, 'no discs');
        assert.ok((await page.locator('#mapcontent circle.perfnow').count()) > 5);
        assert.equal(await page.evaluate(() => ND.prefs.relPerfAvg), false, 'kept');
        console.log(`# rings ${rings}: ${inside} inside, ${outside} outside; discs ${discs}`);
        assert.deepEqual(errors, []);
    } finally {
        await page.evaluate(() => ND.setPrefs({relPerf: true, relPerfAvg: true})).catch(() => {});
        await ctx.close();
    }
});

test('Chart: an out-and-back course draws its return leg beside the outbound, both dashed', async () => {
    const saved = (await snapshot()).course.map(({name, waypointId, lat, lon}) =>
        waypointId ? {name, waypointId} : {name, lat, lon}
    );
    const us = (await snapshot()).own;
    const A = {name: 'Out', lat: us.lat, lon: us.lon};
    const B = {name: 'Back', lat: us.lat + 0.05, lon: us.lon + 0.05};
    assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: [A, B, A]})).status, 200);
    const {ctx, page, errors} = await open(TABLET);
    try {
        await tab(page, 'geo');
        await page.waitForFunction(() => document.querySelectorAll('#mapcontent line.course').length === 2);
        const ls = await page.$$eval('#mapcontent line.course', (els) =>
            els.map((l) =>
                ['x1', 'y1', 'x2', 'y2']
                    .map((k) => Number(l.getAttribute(k)))
                    .concat(l.getAttribute('stroke-dasharray'))
            )
        );
        // Parallel, opposite ways, 2 x 3 px apart, each dashed.
        const [o, r] = ls;
        const len = Math.hypot(o[2] - o[0], o[3] - o[1]);
        const gap = Math.abs((o[2] - o[0]) * (r[1] - o[1]) - (o[3] - o[1]) * (r[0] - o[0])) / len;
        assert.ok(Math.abs(gap - 6) < 0.5, `legs ${gap.toFixed(2)} px apart`);
        assert.ok(Math.hypot(r[0] - o[2], r[1] - o[3]) < 7, 'the return starts where the outbound ends');
        assert.deepEqual([o[4], r[4]], ['6 5', '6 5']);
        await shot(page, 'tablet-course-out-back');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
        assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: saved})).status, 200);
    }
});

test("Geo: our full track back to the start as a thin line, and the selected boat's", async () => {
    const {ctx, page, errors} = await open(TABLET);
    await tab(page, 'geo');
    const full = page.locator('#mapcontent polyline.full');
    await full.first().waitFor({state: 'attached'});
    const lines = () =>
        page.$$eval('#mapcontent polyline.full', (ls) =>
            ls.map((l) => ({
                n: l.getAttribute('points').split(' ').length,
                stroke: l.getAttribute('stroke'),
                w: l.getAttribute('stroke-width')
            }))
        );
    const usColor = await page.evaluate(() => ND.view.all.find((b) => b.isUs).color);
    let ls = await lines();
    assert.equal(ls.length, 1, 'ours only');
    // 6 h at one point per 2 min, though the tail covers only the 60 min period.
    assert.ok(ls[0].n > 150, `our points ${ls[0].n}`);
    assert.equal(ls[0].stroke, usColor);
    assert.ok(Number(ls[0].w) <= 1.5, 'thin');
    // Select a boat: its full track too.
    const id = await page.evaluate(() => ND.view.visible.find((b) => !b.isUs && b.cur).id);
    await page.evaluate((id) => ND.select(id), id);
    const color = await page.evaluate((id) => DRAW.vivid(ND.view.all.find((b) => b.id === id).color), id);
    await waitFor(async () => (await lines()).length === 2, "the selected boat's full track");
    ls = await lines();
    const theirs = ls.find((l) => l.stroke === color);
    assert.ok(theirs && theirs.n > 20, `their points ${theirs && theirs.n}`);
    await page.click('#fitBtn');
    await shot(page, 'tablet-geo-full');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('TCF: headings sort, Net by default; tap again to reverse', async () => {
    const {ctx, page, errors} = await open(TABLET);
    await tab(page, 'tcf');
    await page.locator('#tcflist .brow[data-id]').nth(3).waitFor();
    assert.equal(await page.locator('#tcfhead [data-sort="net"] b').textContent(), 'Net ▼');
    const nums = (a) => a.map((v) => Number(v.replace('\u2212', '-'))).filter(Number.isFinite);
    const dtfs = () =>
        page.$$eval('#tcflist .brow[data-id]', (rows) => rows.map((r) => r.querySelector('.dtg').textContent));
    const sails = () =>
        page.$$eval('#tcflist .brow[data-id]', (rows) => rows.map((r) => r.querySelector('.sl').textContent));
    const dtfHead = page.locator('#tcfhead [data-sort="dtf"]');
    // Sailed over DTF share a heading: DTF, Sailed (furthest first), then each reversed.
    await dtfHead.click();
    assert.deepEqual(await dtfHead.locator('b').allTextContents(), ['Sailed', 'DTF ▲']);
    assert.equal(await page.locator('#tcfhead [data-sort="net"] b').textContent(), 'Net');
    let d = nums(await dtfs());
    assert.ok(d.length > 5, 'DTFs');
    for (let i = 1; i < d.length; i++) assert.ok(d[i] >= d[i - 1], `DTF ascending ${d}`);
    await dtfHead.click();
    assert.deepEqual(await dtfHead.locator('b').allTextContents(), ['Sailed ▼', 'DTF']);
    d = nums(await sails());
    assert.ok(d.length > 5 && d.some((v) => v > 1), `Sailed: ${d}`);
    for (let i = 1; i < d.length; i++) assert.ok(d[i] <= d[i - 1], `Sailed descending ${d}`);
    await dtfHead.click();
    assert.deepEqual(await dtfHead.locator('b').allTextContents(), ['Sailed', 'DTF ▼']);
    d = nums(await dtfs());
    for (let i = 1; i < d.length; i++) assert.ok(d[i] <= d[i - 1], `DTF descending ${d}`);
    await dtfHead.click();
    // Should and Actual share a heading: Should, Actual, then each reversed.
    const sa = page.locator('#tcfhead [data-sort="sa"]');
    const seen = [];
    for (let i = 0; i < 4; i++) {
        await sa.click();
        seen.push((await sa.textContent()).replace(/\s+/g, ' '));
    }
    assert.deepEqual(seen, ['Expected ▼Actualnm', 'ExpectedActual ▼nm', 'Expected ▲Actualnm', 'ExpectedActual ▲nm']);
    // Each row: Should above Actual in one cell, the next mark of the course under the name.
    const cell = await page.evaluate(() => {
        const row = document.querySelector('#tcflist .brow[data-id]:not(.us)');
        const r = (s) => row.querySelector(s).getBoundingClientRect();
        return {
            sh: r('.sa .sh'),
            ac: r('.sa .ac'),
            bn: r('.bn'),
            nx: row.querySelector('.nx')?.textContent,
            nxr: r('.nx')
        };
    });
    assert.ok(cell.ac.top >= cell.sh.bottom - 1, 'Actual under Should');
    assert.ok(cell.nxr.top >= cell.bn.bottom - 1, 'next mark under the name');
    assert.match(cell.nx, /^→ \S/);
    await shot(page, 'tablet-tcf-sa');
    await page.click('#tcfhead [data-sort="boat"]');
    const names = await page.locator('#tcflist .brow[data-id] .bn').allTextContents();
    assert.deepEqual(
        names.slice(1),
        [...names.slice(1)].sort((a, b) => a.localeCompare(b))
    );
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Boats VMG heading: VMG and delta VMG each way; delta stays until VMG is sorted again', async () => {
    const {ctx, page, errors} = await open(TABLET);
    assert.equal(await page.locator('#modeSel').count(), 0, 'no Mode menu');
    await tab(page, 'boats');
    const head = () => page.locator('#bhead [data-sort="vmg"] b').textContent();
    // Values over the latest dot of other boats: signed in delta, plain otherwise.
    const chips = () => page.locator('#blist .brow[data-id]:not(.us) [data-chart="vmg"] .cv').allTextContents();
    const steps = [];
    for (let k = 0; k < 5; k++) {
        await page.click('#bhead [data-sort="vmg"]');
        steps.push(await head());
        if (k === 2) {
            const cs = await chips();
            assert.ok(cs.length > 5 && cs.every((c) => /^[+\-−]\d/.test(c) || c === '0.0'), `delta chips ${cs}`);
            await shot(page, 'tablet-boats-dvmg');
        }
        if (k === 1)
            assert.ok(
                (await chips()).every((c) => /^-?\d/.test(c)),
                'absolute chips'
            );
    }
    assert.deepEqual(steps, ['VMC ▼', 'VMC ▲', 'ΔVMC ▼', 'ΔVMC ▲', 'VMC ▼']);
    // To delta, then another column: still delta, and kept across a reload.
    await page.click('#bhead [data-sort="vmg"]');
    await page.click('#bhead [data-sort="vmg"]');
    assert.equal(await head(), 'ΔVMC ▼');
    await page.click('#bhead [data-sort="lead"]');
    assert.equal(await head(), 'ΔVMC');
    await page.click('#bhead [data-sort="boat"]');
    assert.equal(await head(), 'ΔVMC');
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await head(), 'ΔVMC');
    assert.match(await page.locator('#bhead').textContent(), /SOG\/COG/);
    assert.doesNotMatch(await page.locator('#bhead').textContent(), /ΔSOG/);
    // Sorting by VMC again goes back from delta.
    await page.click('#bhead [data-sort="vmg"]');
    assert.equal(await head(), 'VMC ▼');
    // Chart: no relative view.
    await tab(page, 'geo');
    assert.match(await page.locator('#mapLine').textContent(), / · z\d/);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Boats with Up = North: SOG in place of VMG, and Range in place of Lead', async () => {
    const {ctx, page, errors} = await open(TABLET);
    await page.selectOption('#showSel', 'all');
    await page.selectOption('#upSel', 'north');
    await tab(page, 'boats');
    await page.locator('#blist .brow[data-id]:not(.us) [data-chart="vmg"] .cv').nth(5).waitFor();
    const head = () => page.locator('#bhead [data-sort="vmg"] b').textContent();
    assert.equal(await head(), 'SOG');
    // Each row's latest value is its SOG, as shown under its name.
    const rows = await page.$$eval('#blist .brow[data-id]', (els) =>
        els.map((e) => ({
            sog: (e.querySelector('.rd').textContent.match(/^([\d.]+)kn/) || [])[1],
            chip: (e.querySelector('[data-chart="vmg"] .cv') || {}).textContent
        }))
    );
    const both = rows.filter((r) => r.sog && r.chip);
    assert.ok(both.length > 10, `rows ${both.length}`);
    for (const r of both) assert.equal(r.chip, r.sog);
    // Range: the distance from us, unsigned, as shown under each name.
    assert.equal(await page.locator('#bhead [data-sort="lead"] b').textContent(), 'Range');
    const ranges = await page.$$eval('#blist .brow[data-id]:not(.us)', (els) =>
        els.map((e) => ({
            rg: (e.querySelector('.rg') || {}).textContent,
            chip: (e.querySelector('[data-chart="lead"] .cv') || {}).textContent
        }))
    );
    const withBoth = ranges.filter((r) => r.rg && r.chip);
    assert.ok(withBoth.length > 10, `rows ${withBoth.length}`);
    for (const r of withBoth) {
        assert.doesNotMatch(r.chip, /^[+−-]/, 'no sign');
        const nm = Number(r.rg.replace('nm', ''));
        if (nm < 10) assert.equal(r.chip, nm.toFixed(1));
    }
    // Sorting by it: nearest first, our row on top.
    await page.click('#bhead [data-sort="lead"]');
    assert.equal(await page.locator('#bhead [data-sort="lead"] b').textContent(), 'Range ▲');
    const order = await page.$$eval('#blist .brow[data-id]', (els) =>
        els.map((e) =>
            e.classList.contains('us')
                ? 0
                : Number(((e.querySelector('.rg') || {}).textContent || 'NaN').replace('nm', ''))
        )
    );
    const known = order.filter((x) => Number.isFinite(x));
    assert.equal(order[0], 0, 'us first');
    for (let i = 1; i < known.length; i++) assert.ok(known[i] >= known[i - 1] - 0.05, `nearest first: ${known}`);
    // Delta: theirs minus ours.
    await page.click('#bhead [data-sort="vmg"]');
    await page.click('#bhead [data-sort="vmg"]');
    await page.click('#bhead [data-sort="vmg"]');
    assert.equal(await head(), 'ΔSOG ▼');
    await shot(page, 'tablet-boats-north');
    // Another Up: VMG again.
    await page.selectOption('#upSel', 'cog');
    await page.waitForFunction(() => /^ΔVMG/.test(document.querySelector('#bhead [data-sort="vmg"] b').textContent));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Boats: the Boat column is 103 px (91 on a phone), headings in line with the rows', async () => {
    for (const [dev, want] of [
        [TABLET, 103],
        [PHONE, 91]
    ]) {
        const {ctx, page, errors} = await open(dev);
        await page.selectOption('#showSel', 'all');
        await tab(page, 'boats');
        await page.locator('#blist .brow[data-id] .idcol').nth(3).waitFor();
        const m = await page.evaluate(() => {
            const r = (q) => document.querySelector(q).getBoundingClientRect();
            return {
                id: r('#blist .brow[data-id] .idcol').width,
                head: r('#bhead .bh-id').width,
                headX: r('#bhead .bh-id').left,
                idX: r('#blist .brow[data-id] .idcol').left,
                chartRight: r('#blist .brow[data-id] [data-chart="lead"]').right,
                vw: document.documentElement.clientWidth,
                sw: document.scrollingElement.scrollWidth
            };
        });
        assert.equal(Math.round(m.id), want, JSON.stringify(m));
        assert.equal(Math.round(m.head), want);
        assert.ok(Math.abs(m.headX - m.idX) < 1, 'heading over the names');
        assert.ok(m.chartRight <= m.vw && m.sw <= m.vw, `no sideways scroll: ${JSON.stringify(m)}`);
        await shot(page, `${dev === PHONE ? 'phone' : 'tablet'}-boats-wider-names`);
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('finished: a course whose finish we passed half an hour ago; finished boats read so', async () => {
    const saved = (await snapshot()).course.map(({name, waypointId, lat, lon}) =>
        waypointId ? {name, waypointId} : {name, lat, lon}
    );
    // Our own track: the mark where we were 3 h ago, the finish where we were 30 min ago.
    const now = (await snapshot()).now;
    const tr = (await srv.app.call('GET', '/signalk/v1/api/nemesis/tracks', {query: {periodS: String(4 * 3600)}})).body;
    const near = (t) => tr.own.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
    const A = near(now - 3 * 3600e3);
    const F = near(now - 30 * 60e3);
    assert.equal(
        (
            await srv.app.put(PUT_PATHS.setCourse, {
                marks: [
                    {name: 'Top', lat: A.lat, lon: A.lon},
                    {name: 'Line', lat: F.lat, lon: F.lon}
                ]
            })
        ).status,
        200
    );
    const {ctx, page, errors} = await open(TABLET);
    try {
        // The plugin records our finish, about 30 min ago, and the boats that crossed it.
        await waitFor(async () => (await snapshot()).ownFinishT != null, 'our finish', 8000);
        const snap = await snapshot();
        assert.ok(Math.abs(snap.ownFinishT - F.t) < 3 * 60e3, `our finish ${(snap.ownFinishT - F.t) / 60e3} min off`);
        const done = snap.boats.filter((b) => b.finishT != null);
        assert.ok(done.length > 0, 'some boats finished');
        await page.selectOption('#upSel', 'course');
        await tab(page, 'boats');
        await page.locator('#blist .brow.us .nx.fin', {hasText: 'finished'}).waitFor();
        // A finished boat against finished us: no lead.
        const b = done.find((x) => x.current) || done[0];
        const row = page.locator(`#blist .brow[data-id="${b.id}"]`);
        assert.equal(await row.count(), 1, `${b.name} listed`);
        {
            await row.locator('.nx.fin').waitFor();
            const v = await page.evaluate((id) => {
                const view = ND.view;
                const bb = view.all.find((x) => x.id === id);
                return DERIVE.lead(bb.cur, view.usAt(bb.cur.t), 'course', view.course);
            }, b.id);
            assert.equal(v, null, 'both finished: no lead');
        }
        // TCF: our distance to finish is nothing.
        await tab(page, 'tcf');
        assert.equal((await page.locator('#tcflist .brow.us .dtg').textContent()).trim(), '0.0');
        await shot(page, 'tablet-tcf-finished');
        assert.deepEqual(errors, []);
    } finally {
        await ctx.close();
        assert.equal((await srv.app.put(PUT_PATHS.setCourse, {marks: saved})).status, 200);
    }
});

test('an old Relative mode setting carries over as delta VMG', async () => {
    const ctx = await browser.newContext(TABLET);
    await ctx.addInitScript(() => {
        if (!sessionStorage.getItem('seeded')) {
            sessionStorage.setItem('seeded', '1');
            localStorage.setItem('nd_prefs', JSON.stringify({mode: 'rel', show: 'all'}));
        }
    });
    const page = await ctx.newPage();
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#bhead [data-sort="vmg"] b', {hasText: 'ΔVMC'}).waitFor();
    assert.equal(await page.evaluate(() => 'mode' in ND.prefs), false);
    await ctx.close();
});

async function srvUser() {
    return (await srv.app.call('GET', '/signalk/v1/api/nemesis/user')).body;
}
async function snapshot() {
    return (await srv.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body;
}

test('Limit strip chart ranges: lead and Net at most 5 nm per hour of period, speed 10 kn; untick to fit all', async () => {
    const {ctx, page, errors} = await open(TABLET);
    // Ten minutes back, so the data does not move between the readings compared below.
    await page.click('#timeBack');
    await page.waitForFunction(() => ND.model.viewT != null);
    // The shortest period: 10 min, so lead and Net at most 0.83 nm high.
    await page.evaluate(() => {
        const ps = document.getElementById('periodSlider');
        ps.value = ps.min;
        ps.dispatchEvent(new Event('input'));
    });
    const periodMin = Number(await page.getAttribute('#periodSlider', 'min'));
    // The replay's leads move less than 5 nm an hour: a lower limit here, so it bites.
    await page.evaluate(() => (DRAW.LEAD_NM_PER_H = 0.5));
    const cap = (0.5 * periodMin) / 60;
    const spans = async () => {
        await page.waitForTimeout(POLL * 3);
        const [v, d] = (await page.locator('#bhead .bh-rng').allTextContents()).map((t) => num(t.split(' ')[1]));
        return {v, d};
    };
    await tab(page, 'boats');
    const on = await spans();
    await tab(page, 'tcf');
    const tcfOn = await page.evaluate(() =>
        [...document.querySelectorAll('#tcflist .cv')].map((e) => e.getBoundingClientRect())
    );
    await tab(page, 'data');
    assert.ok(await page.locator('#limitsChk').isChecked(), 'on by default');
    await page.locator('#limitsChk').uncheck();
    await tab(page, 'boats');
    const off = await spans();
    assert.ok(on.d <= cap + 0.01, `lead capped: ${on.d} nm <= ${cap}`);
    assert.ok(on.v <= 10, `speed capped: ${on.v} kn`);
    assert.ok(off.d > cap, `unticked, the lead column fits all its data: ${off.d} nm`);
    assert.ok(off.v >= on.v && on.v === Math.min(off.v, 10), `speed: ${on.v} = min(${off.v}, 10)`);
    // Every latest value's chip stays inside its chart, capped or not.
    for (const sel of ['#blist', '#tcflist']) {
        if (sel === '#tcflist') {
            await tab(page, 'data');
            await page.locator('#limitsChk').check();
            await tab(page, 'tcf');
        }
        const out = await page.evaluate((sel) => {
            const bad = [];
            for (const c of document.querySelectorAll(sel + ' .chart')) {
                const cv = c.querySelector('.cv');
                if (!cv) continue;
                const [a, b] = [c.getBoundingClientRect(), cv.getBoundingClientRect()];
                if (b.top < a.top - 1 || b.bottom > a.bottom + 1) bad.push([a.top, a.bottom, b.top, b.bottom]);
            }
            return bad;
        }, sel);
        assert.deepEqual(out, [], `${sel} chips inside their charts`);
    }
    assert.ok(tcfOn.length > 5);
    await shot(page, 'tablet-tcf-limited');

    // Rows twice as tall: twice the limit. A limit a third of the lead data's range, so both bite.
    const lim = (off.d * 60) / periodMin / 3;
    await page.evaluate((l) => (DRAW.LEAD_NM_PER_H = l), lim);
    const tcfSpan = async () => {
        await page.waitForTimeout(POLL * 3);
        return num((await page.locator('#tcfhead .th-chart .bh-sub').last().textContent()).split(' ')[1]);
    };
    const tNorm = await tcfSpan();
    const net = () => page.locator('#tcflist .brow:not(.us) .chart.net').first().click();
    await net();
    assert.equal(await tcfSpan(), tNorm, 'wide alone keeps the limit');
    await net();
    const tTall = await tcfSpan();
    assert.ok(Math.abs(tTall - 2 * tNorm) <= 0.02 * tTall + 0.01, `TCF tall doubles: ${tNorm} -> ${tTall}`);
    await net();
    await tab(page, 'boats');
    const bNorm = await spans();
    const lead = () => page.locator('#blist .brow[data-id] [data-chart="lead"]').nth(1).click();
    await lead();
    await lead();
    const bTall = await spans();
    assert.ok(Math.abs(bTall.d - 2 * bNorm.d) <= 0.02 * bTall.d + 0.01, `Boats tall doubles: ${bNorm.d} -> ${bTall.d}`);
    await lead();
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Chart: basemap selector; View popup with Course, Wind, Labels, Initials, Radar, Satellite, COG indicator, Relative performance and TCF', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'geo');
    // One line of header on a phone, the basemap a selector.
    const head = await page.evaluate(() => {
        const r = (id) => document.getElementById(id).getBoundingClientRect();
        return {sel: r('baseSel'), view: r('viewBtn'), fit: r('fitBtn'), vw: innerWidth};
    });
    assert.ok(Math.abs(head.sel.top - head.fit.top) < 6 && head.fit.right <= head.vw, JSON.stringify(head));
    assert.equal(await page.locator('#pane-geo .stepbtn, #mapBack, #mapFwd').count(), 0, 'no step buttons here');
    await page.selectOption('#baseSel', 'sea');
    assert.equal(await page.evaluate(() => ND.prefs.base), 'sea');
    await page.selectOption('#baseSel', 'white');

    assert.ok(await page.locator('#viewpop').isHidden(), 'closed until View');
    await openView(page);
    const labels = (await page.locator('#viewpop label').allTextContents()).map((x) => x.trim());
    assert.deepEqual(labels, [
        'Course',
        'Wind',
        'Range circles',
        'Labels',
        'Initials',
        'Radar',
        'Satellite',
        'Current',
        'Contrast',
        'COG indicator',
        'Instant',
        'Average',
        'TCF'
    ]);
    // Relative performance: a heading, its two boxes indented under it.
    const rp = await page.evaluate(() => {
        const x = (sel) => document.querySelector(sel).getBoundingClientRect();
        return {
            head: document.querySelector('#viewpop .viewhead').textContent.trim(),
            headY: x('#viewpop .viewhead').top,
            cogX: x('#cogChk').left,
            instX: x('#relPerfChk').left,
            avgX: x('#relPerfAvgChk').left,
            instY: x('#relPerfLbl').top,
            cogY: x('#cogLbl').top
        };
    });
    assert.equal(rp.head, 'Relative performance:');
    assert.ok(rp.cogY < rp.headY && rp.headY < rp.instY, `heading between ${JSON.stringify(rp)}`);
    assert.ok(rp.instX > rp.cogX + 10 && rp.avgX === rp.instX, `indented ${JSON.stringify(rp)}`);
    const pop = await page.locator('#viewpop').boundingBox();
    assert.ok(pop.x >= 0 && pop.x + pop.width <= head.vw, `popup inside the screen ${JSON.stringify(pop)}`);
    assert.equal(await page.isChecked('#cogChk'), false, 'COG indicator off by default');
    assert.equal(await page.isChecked('#relPerfChk'), true, 'Instant on by default');
    assert.equal(await page.isChecked('#relPerfAvgChk'), true, 'Average on by default');
    assert.equal(await page.isChecked('#vecTcfChk'), true, 'TCF on by default');
    assert.equal(await page.isChecked('#namesChk'), false, 'Labels off by default');
    assert.equal(await page.isChecked('#radarChk'), true, 'Radar on by default');
    assert.equal(await page.isDisabled('#radarChk'), true, 'but greyed out with no radar picked');
    await shot(page, 'phone-geo-view');

    const lines = () => page.locator('#mapcontent line.vec').count();
    const names = () => page.locator('#mapcontent text.bname').count();
    assert.equal(await lines(), 0);
    assert.equal(await names(), 0);
    const ourName = await page.evaluate(() => ND.view.visible.find((b) => b.isUs).name);
    const allText = await page.locator('#mapcontent text').allTextContents();
    assert.ok(!allText.includes('US') && !allText.includes(ourName), `no label on us with Labels off: ${allText}`);
    await page.locator('#cogLbl').tap();
    await page.waitForTimeout(POLL);
    assert.ok((await lines()) > 5, 'COG indicator lines');
    await page.locator('#cogLbl').tap();
    await page.waitForTimeout(POLL);
    assert.equal(await lines(), 0, 'no COG indicator lines');
    assert.equal(await page.isDisabled('#vecTcfChk'), false, 'TCF still corrects the halos');
    await page.locator('#namesLbl').tap();
    await page.waitForTimeout(POLL);
    const n = await names();
    assert.ok(n > 5, `names ${n}`);
    // Each name is one of the shown boats', ours among them by our vessel name.
    const shown = await page.evaluate(() => ND.view.visible.map((b) => b.name));
    const texts = await page.locator('#mapcontent text.bname').allTextContents();
    for (const t of texts) assert.ok(shown.includes(t), t);
    const ours = await page.evaluate(() => ND.view.visible.find((b) => b.isUs).name);
    assert.ok(texts.includes(ours), `our name ${ours} in ${texts}`);
    await shot(page, 'phone-geo-names');
    // Initials in place of Labels, a little larger; never both.
    const boxes = async () => [await page.isChecked('#namesChk'), await page.isChecked('#initialsChk')];
    const size = () => page.locator('#mapcontent text.bname').first().getAttribute('font-size').then(Number);
    const nameSize = await size();
    assert.deepEqual(await boxes(), [true, false]);
    await page.locator('#initialsLbl').tap();
    await page.waitForTimeout(POLL);
    assert.deepEqual(await boxes(), [false, true], 'Initials unticks Labels');
    const inits = await page.locator('#mapcontent text.bname').allTextContents();
    assert.ok(inits.length > 5 && inits.every((t) => /^[\p{Lu}\p{N}]{1,6}$/u.test(t)), inits.join());
    assert.ok(inits.includes(await page.evaluate((n) => DRAW.initials(n), ours)), 'ours too');
    assert.ok((await size()) > nameSize && (await size()) <= nameSize * 1.5, 'slightly larger');
    assert.deepEqual(
        await page.evaluate(() =>
            [
                'Min River (DH)',
                'Love & War',
                'shes the culprit',
                'V5',
                'Wild Thing 100',
                '(DH)',
                '503098600',
                '',
                null
            ].map(DRAW.initials)
        ),
        ['MR', 'LW', 'STC', 'V', 'WT1', 'D', '', '', '']
    );
    await shot(page, 'phone-geo-initials');
    await page.locator('#initialsLbl').tap();
    await page.waitForTimeout(POLL);
    assert.deepEqual(await boxes(), [false, false], 'or neither');
    assert.equal(await names(), 0);
    await page.locator('#initialsLbl').tap();
    await page.locator('#namesLbl').tap();
    await page.waitForTimeout(POLL);
    assert.deepEqual(await boxes(), [true, false], 'Labels unticks Initials');
    // A tap outside closes it; the choices are remembered.
    await page.locator('#mapLine').tap();
    assert.ok(await page.locator('#viewpop').isHidden(), 'closed by a tap outside');
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.waitForTimeout(POLL * 3);
    assert.equal(await lines(), 0);
    assert.ok((await names()) > 5);
    await page.evaluate(() => ND.setPrefs({cogLines: false, names: false}));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('‹ and › either side of the time button step 10 minutes, on a phone and a wide screen', async () => {
    for (const dev of [PHONE, TABLET]) {
        const {ctx, page, errors} = await open(dev);
        const r = await page.evaluate(() => {
            const b = (id) => document.getElementById(id).getBoundingClientRect();
            return {back: b('timeBack'), time: b('timeBtn'), fwd: b('timeFwd'), vw: innerWidth};
        });
        assert.ok(r.back.right <= r.time.left && r.time.right <= r.fwd.left, `in order: ${JSON.stringify(r)}`);
        assert.ok(r.fwd.right <= r.vw && Math.abs(r.back.top - r.fwd.top) < 2, 'one row, inside the screen');
        assert.ok(
            r.back.width >= 40 && r.back.height >= 32 && r.fwd.width >= 40,
            `big enough for a finger: ${JSON.stringify(r)}`
        );
        await noPageScroll(page);
        assert.equal(await page.isDisabled('#timeFwd'), true, 'live: nothing ahead');
        const viewT = () => page.evaluate(() => ND.model.viewT);
        await page.locator('#timeBack').click();
        await page.locator('#timeBack').click();
        const live = await page.evaluate(() => ND.liveNow());
        const t2 = await viewT();
        assert.ok(t2 != null && Math.abs(live - 20 * 60e3 - t2) < 90e3, `20 min back: ${(live - t2) / 60e3}`);
        assert.equal(await page.isDisabled('#timeFwd'), false);
        await page.locator('#timeFwd').click();
        assert.ok(Math.abs((await viewT()) - (t2 + 10 * 60e3)) < 1000, '10 min forward');
        await shot(page, `${dev === PHONE ? 'phone' : 'tablet'}-time-steps`);
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

test('‹ and › held down keep stepping until let go, by touch and by mouse', async () => {
    for (const dev of [PHONE, TABLET]) {
        const {ctx, page, errors} = await open(dev);
        await tab(page, 'geo');
        const cdp = await ctx.newCDPSession(page);
        const at = async (sel) => {
            const r = await page.locator(sel).boundingBox();
            return {x: r.x + r.width / 2, y: r.y + r.height / 2};
        };
        const touch = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
        // A finger wobbles while it holds: that must not end it.
        const press = async (sel) => {
            const p = await at(sel);
            if (dev === PHONE) {
                await touch('touchStart', [p]);
                for (const d of [3, 9, 16]) await touch('touchMove', [{x: p.x, y: p.y + d}]);
            } else {
                await page.mouse.move(p.x, p.y);
                await page.mouse.down();
            }
        };
        const release = () => (dev === PHONE ? touch('touchEnd', []) : page.mouse.up());
        const viewT = () => page.evaluate(() => ND.model.viewT);
        const steps = (a, b) => Math.round((b - a) / 600e3);
        // Still where it was let go: no more steps, and none for the click.
        const still = async (msg) => {
            const t = await viewT();
            await page.waitForTimeout(700);
            assert.equal(await viewT(), t, msg);
            return t;
        };
        const live = await page.evaluate(() => ND.liveNow());
        await press('#timeBack');
        await page.waitForFunction((t) => ND.model.viewT != null && ND.model.viewT < t, live - 95 * 60e3);
        await release();
        const t1 = await still('stops when let go');
        assert.ok(steps(t1, live) >= 9 && steps(t1, live) <= 14, `steps back: ${steps(t1, live)}`);
        // A tap is still one step, straight after a hold too.
        await page.locator('#timeBack').click();
        assert.equal(steps(await viewT(), t1), 1, 'one step for a tap');
        // Let go off the button: it stops all the same.
        await press('#timeFwd');
        await page.waitForFunction((t) => ND.model.viewT >= t, t1 + 20 * 60e3);
        if (dev === TABLET) await page.mouse.move(400, 500);
        await release();
        await still('stops when let go off the button');
        // Forward to live, where it ends by itself; the next tap back is one step.
        await press('#timeFwd');
        await page.waitForFunction(() => ND.model.viewT == null);
        await release();
        assert.equal(await still('stays live'), null);
        await page.locator('#timeBack').click();
        assert.equal(steps(await viewT(), await page.evaluate(() => ND.liveNow())), 1, 'one step back from live');
        // The popup's own buttons, back to the earliest time, and a key is one step.
        await page.click('#timeBtn');
        await press('#backBtn');
        await page.waitForFunction(
            () => ND.model.viewT === ND.model.snap.start.t || ND.model.viewT === ND.model.snap.oldestT
        );
        const first = await still('no earlier');
        await release();
        await page.focus('#fwdBtn');
        await page.keyboard.press('Enter');
        assert.equal(steps(first, await viewT()), 1, 'a key is one step');
        assert.deepEqual(errors, []);
        await ctx.close();
    }
});

/** Open the Chart's View popup (its tick boxes) unless it is open. */
async function openView(page) {
    if (await page.locator('#viewpop').isHidden()) await page.locator('#viewBtn').click();
    await page.locator('#viewpop').waitFor();
}

async function waitFor(cond, what, timeoutMs = 4000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await cond()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail('timed out waiting for ' + what);
}

test('configured boat: its configured name everywhere, the AIS name in the popup', async () => {
    const {ctx, page, errors} = await open(PHONE, 'nemeses');
    await tab(page, 'boats');
    const row = page.locator('#blist .brow[data-id="500018921"]');
    assert.equal((await row.locator('.bn').textContent()).trim(), 'Nemo');
    await row.locator('.bn').click();
    await page.locator('#tip').waitFor({state: 'visible'});
    assert.match(await page.locator('#tip').textContent(), /Nemo.*AIS: Ambition/);
    await tab(page, 'tcf');
    assert.equal((await page.locator('#tcflist .brow[data-id="500018921"] .bn').textContent()).trim(), 'Nemo');
    await shot(page, 'phone-configured');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Up is kept per tab: Boats and Chart each their own; disabled on TCF and Setup', async () => {
    const {ctx, page, errors} = await open(TABLET);
    const up = () => page.locator('#upSel').inputValue();
    const want = {boats: 'north', geo: 'course'};
    for (const [t, v] of Object.entries(want)) {
        await tab(page, t);
        await page.selectOption('#upSel', v);
    }
    for (const t of ['boats', 'geo']) {
        await tab(page, t);
        assert.equal(await up(), want[t], t);
        assert.equal(await page.locator('#upSel').isDisabled(), false, t);
    }
    assert.match(await page.locator('#mapLine').textContent(), /course → /);
    for (const t of ['tcf', 'course', 'data']) {
        await tab(page, t);
        assert.ok(await page.locator('#upSel').isDisabled(), `disabled on ${t}`);
        if (t === 'tcf') {
            assert.equal(await up(), 'course', 'TCF shows Course');
            const st = await page.locator('#upSel').evaluate((e) => {
                const c = getComputedStyle(e);
                return {op: Number(c.opacity), border: c.borderTopStyle};
            });
            assert.ok(st.op < 0.6 && st.border === 'dashed', `looks disabled: ${JSON.stringify(st)}`);
        }
    }
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.ok(await page.locator('#upSel').isDisabled(), 'still on Data: disabled');
    for (const t of ['geo', 'boats']) {
        await tab(page, t);
        assert.equal(await up(), want[t], `${t} after a reload`);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Up: a named waypoint picked by hand; one no longer found stays picked and shows no waypoint', async () => {
    const {ctx, page, errors} = await open(PHONE);
    const opts = await page.$$eval('#upSel option', (os) => os.map((o) => [o.value, o.textContent]));
    assert.deepEqual(
        opts.slice(-2).map((o) => o[0]),
        ['wpt:Mark A', 'wpt:Cape Byron Lighthouse Northern Approach'],
        'only those found are offered, in configured order'
    );
    await page.selectOption('#upSel', 'wpt:Cape Byron Lighthouse Northern Approach');
    await noPageScroll(page);
    const up = await page.locator('#upSel').boundingBox();
    const bar = await page.locator('.topbar').boundingBox();
    assert.ok(
        up.x + up.width <= bar.x + bar.width - 8,
        `long name: Up control inside the bar (right edge ${up.x + up.width}, bar ${bar.x + bar.width})`
    );
    await page.selectOption('#upSel', 'wpt:Mark A');
    await tab(page, 'boats');
    assert.doesNotMatch(await page.locator('#bhead').textContent(), /no waypoint/);
    assert.ok((await page.locator('#blist .spk .dot').count()) > 5, 'charts toward Mark A');
    await tab(page, 'geo');
    await page.selectOption('#upSel', 'wpt:Mark A');
    assert.ok(
        (await page.locator('#mapoverlay text, #mapcontent text', {hasText: 'Mark A'}).count()) > 0,
        'Mark A on the map'
    );
    await shot(page, 'phone-up-mark');

    // Picked on another visit, then removed from the server's waypoints.
    await page.evaluate(() => {
        const p = JSON.parse(localStorage.getItem('nd_prefs') || '{}');
        delete p.upBy; // a single stored Up, from before Up was kept per tab
        localStorage.setItem('nd_prefs', JSON.stringify({...p, up: 'wpt:Gone', tab: 'boats'}));
    });
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.waitForTimeout(POLL * 2);
    assert.equal(await page.locator('#upSel').inputValue(), 'wpt:Gone');
    assert.equal(await page.locator('#upSel option:checked').textContent(), '↑ WPT Gone (not found)');
    assert.match(await page.locator('#bhead').textContent(), /no waypoint/);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Up = Course: each boat toward its own next mark of the named waypoints; COG and North kept', async () => {
    const {ctx, page, errors} = await open(PHONE);
    const opts = await page.$$eval('#upSel option', (os) => os.map((o) => o.value));
    assert.deepEqual(opts.slice(0, 6), ['north', 'course', 'waypoint', 'cog', 'upwind', 'downwind']);
    await tab(page, 'boats');
    assert.equal(await page.locator('#blist .rd.nm .nx').count(), 0, 'no next mark unless Up = Course');
    await page.selectOption('#upSel', 'course');
    await tab(page, 'geo');
    await page.selectOption('#upSel', 'course');
    // The course is Mark A then Cape Byron ("Gone" is configured but not found).
    assert.match(await page.locator('#mapLine').textContent(), /course → Mark A \(not found: Gone\) up · /);
    await tab(page, 'boats');
    const head = await page.locator('#bhead').textContent();
    assert.match(head, /VMC/);
    assert.doesNotMatch(head, /no course/);
    assert.ok((await page.locator('#blist .spk .dot').count()) > 5, 'charts along the course');
    const nexts = await page.locator('#blist .brow[data-id] .rd.nm .nx').allTextContents();
    assert.ok(nexts.length > 10, 'next mark on every row with a fix');
    for (const n of nexts) assert.match(n, /^→ (Mark A|Cape Byron Lighthouse Northern Approach)$/);
    await shot(page, 'phone-course-boats');
    await page.locator('#blist .brow[data-id]:not(.us) .bn').first().click();
    await page.locator('#tip').waitFor({state: 'visible'});
    assert.match(await page.locator('#tip').textContent(), /VMC.*DTF\d+\.\dnm/);
    await page.locator('#tipClose').click();
    await tab(page, 'geo');
    assert.equal(await page.locator('#mapcontent line.course').count(), 1, 'course line');
    for (const n of ['Mark A', 'Cape Byron Lighthouse Northern Approach'])
        assert.equal(await page.locator('#mapcontent text', {hasText: n}).count(), 1, n);
    await shot(page, 'phone-course');
    await tab(page, 'tcf');
    // DTF: along the course to its last mark, not to the next mark, whatever Up is.
    const dtf = () =>
        page.evaluate(() => {
            const v = ND.view;
            return [...document.querySelectorAll('#tcflist .brow[data-id]')].map((row) => {
                const b = v.all.find((x) => x.id === row.dataset.id);
                const toEnd = b.cur ? UNITS.nm(DERIVE.dtg(b.cur, v.course)) : null;
                const toNext = b.cur ? UNITS.nm(DERIVE.dtg(b.cur, v.course.marks[v.course.mark(b.cur)])) : null;
                return [row.querySelector('.dtg').textContent, toEnd, toNext];
            });
        });
    for (const up of ['course', 'north']) {
        await tab(page, 'boats');
        await page.selectOption('#upSel', up);
        await tab(page, 'tcf');
        await page.waitForTimeout(POLL * 2);
        const rows = await dtf();
        assert.ok(rows.length > 10, up);
        for (const [shown, toEnd] of rows) assert.equal(shown, toEnd.toFixed(toEnd < 100 ? 1 : 0), up);
        assert.ok(
            rows.some(([, toEnd, toNext]) => toEnd - toNext > 1),
            `${up}: some boat short of the last leg, so past the next mark matters`
        );
    }
    assert.match(await page.locator('#tcfhead').textContent(), /DTF/);

    // A stored Up of 'course' from before means COG.
    await page.evaluate(() => {
        const p = JSON.parse(localStorage.getItem('nd_prefs') || '{}');
        delete p.upV;
        delete p.upBy;
        localStorage.setItem('nd_prefs', JSON.stringify({...p, up: 'course', tab: 'boats'}));
    });
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.locator('#upSel').inputValue(), 'cog');

    // Geo shows the course whatever Up is, behind its Course box.
    await tab(page, 'geo');
    const courseLine = () => page.locator('#mapcontent line.course').count();
    const markLabels = () => page.locator('#mapcontent text', {hasText: /Mark A|Cape Byron/}).count();
    assert.equal(await page.locator('#courseChk').isChecked(), true, 'on by default');
    assert.equal(await page.locator('#courseChk').isDisabled(), false);
    assert.equal(await courseLine(), 1, 'course line with Up = COG');
    assert.equal(await markLabels(), 2);
    const fit = await page.evaluate(() => ({
        vw: window.innerWidth,
        right: document.getElementById('fitBtn').getBoundingClientRect().right,
        sw: document.scrollingElement.scrollWidth
    }));
    assert.ok(fit.right <= fit.vw && fit.sw <= fit.vw, `Geo header fits: ${JSON.stringify(fit)}`);
    await shot(page, 'phone-geo-cog-course');
    await openView(page);
    await page.locator('#courseLbl').tap();
    await page.waitForTimeout(POLL);
    assert.equal(await courseLine(), 0, 'unticked: no course');
    assert.equal(await markLabels(), 0);
    // Up = Course with the course hidden: just our next mark, which Up points to.
    await page.selectOption('#upSel', 'course');
    await page.waitForTimeout(POLL * 2);
    assert.equal(await courseLine(), 0);
    assert.equal(await page.locator('#mapcontent text', {hasText: 'Mark A'}).count(), 1, 'our next mark');
    assert.equal(await markLabels(), 1);
    await openView(page);
    await page.locator('#courseLbl').tap();
    await page.waitForTimeout(POLL);
    assert.equal(await courseLine(), 1, 'ticked again');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Show = Sailing: hides known non sailing types and moored boats, keeps nemesis', async () => {
    const {toDelta} = require('../sim/ais-sim');
    const snap = (await srv.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body;
    const near = (dLat, cogRad, sogMs) => ({
        t: Date.now(),
        lat: snap.own.lat + dLat,
        lon: snap.own.lon,
        cogRad,
        sogMs
    });
    // [mmsi, name, ship type id or null, report]
    const extra = [
        ['600000001', 'Big Tanker', 80, near(0.02, 1, 6)],
        ['600000002', 'Moored Yacht', 37, near(0.01, 0, 0.1)],
        ['600000003', 'Racing Yacht', 36, near(-0.01, 2, 3)],
        ['600000005', 'Motor Cruiser', 37, near(-0.015, 2, 3)],
        ['600000004', 'No Type Yet', null, near(-0.02, 3, 3)]
    ];
    for (const [mmsi, name, type, r] of extra) {
        const context = 'vessels.urn:mrn:imo:mmsi:' + mmsi;
        const values = [{path: '', value: {name}}];
        if (type) values.push({path: 'design.aisShipType', value: {id: type, name: 'x'}});
        srv.app.deliver({context, updates: [{timestamp: new Date().toISOString(), values}]});
        srv.app.deliver(toDelta(context, r));
    }
    const {ctx, page, errors} = await open(PHONE, 'sailing');
    await tab(page, 'boats');
    const ids = async () => page.locator('#blist .brow[data-id]').evaluateAll((es) => es.map((e) => e.dataset.id));
    await page.locator('#blist .brow[data-id="600000003"]').waitFor();
    const shown = new Set(await ids());
    assert.ok(shown.has('600000003'), 'moving sailing yacht');
    assert.ok(!shown.has('600000005'), 'pleasure craft hidden');
    assert.ok(shown.has('600000004'), 'no ship type yet');
    assert.ok(!shown.has('600000001'), 'tanker hidden');
    assert.ok(!shown.has('600000002'), 'moored yacht hidden');
    assert.ok(shown.has('500018921'), 'configured nemesis boat');
    await shot(page, 'phone-show-sailing');
    await page.selectOption('#showSel', 'all');
    await page.locator('#blist .brow[data-id="600000001"]').waitFor();
    const all = new Set(await ids());
    assert.ok(all.has('600000002'), 'All still shows everything');
    assert.ok(all.size > shown.size);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('the boat popup has a Nemesis box: tick to mark, untick to clear; none for us', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'boats');
    const row = page.locator('#blist .brow[data-id]:not(.us)').first();
    const id = await row.getAttribute('data-id');
    const nemOnServer = async () => (await snapshot()).boats.find((b) => b.id === id).nemesis;
    const was = await nemOnServer();
    await row.locator('.bn').tap();
    const box = page.locator('#tip #tipNem');
    await box.waitFor();
    assert.equal(await box.isChecked(), was);
    const bb = await page.locator('#tip .tipnem').boundingBox();
    assert.ok(bb.height >= 24, `big enough to tap: ${bb.height}`);
    await page.locator('#tip .tipnem').tap();
    for (let i = 0; i < 50 && (await nemOnServer()) === was; i++) await page.waitForTimeout(100);
    assert.equal(await nemOnServer(), !was, 'saved on the server');
    assert.equal(await page.evaluate(() => ND.view.sel), id, 'still selected');
    assert.equal(await page.locator('#tip').isVisible(), true, 'popup still open');
    await page.waitForFunction(
        ([id, want]) => document.querySelector(`#blist .bico[data-nem="${id}"]`)?.classList.contains('nem') === want,
        [id, !was]
    );
    await page.locator('#tip .tipnem').tap();
    for (let i = 0; i < 50 && (await nemOnServer()) !== was; i++) await page.waitForTimeout(100);
    assert.equal(await nemOnServer(), was, 'back as it was');
    // Our own popup has no box.
    await page.locator('#blist .brow.us .bn').tap();
    await page.locator('#tip').waitFor({state: 'visible'});
    assert.equal(await page.locator('#tip #tipNem').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('a screen left on the Vectors tab, gone since, opens on Boats with its other choices kept', async () => {
    const ctx = await browser.newContext(PHONE);
    await ctx.addInitScript((p) => localStorage.setItem('nd_prefs', JSON.stringify(p)), {
        tab: 'vectors',
        velTcf: true,
        velWind: false,
        up: 'cog',
        upV: 2,
        upBy: {boats: 'north', vectors: 'cog', geo: 'course'}
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.ok(await page.isVisible('#pane-boats'));
    assert.equal(await page.locator('#upSel').inputValue(), 'north');
    const left = await page.evaluate(() => [ND.prefs.tab, ND.prefs.upBy, 'velTcf' in ND.prefs, 'velWind' in ND.prefs]);
    assert.deepEqual(left, ['boats', {boats: 'north', geo: 'course'}, false, false]);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('popup from a past dot: the dot is ringed; ‹ and › step fix to fix, the Chart otherwise as it was', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.evaluate(() => ND.setPrefs({show: 'all', periodMin: 60}));
    await tab(page, 'geo');
    // A boat with plenty of fixes, one in the middle of them picked, as a tap on its dot does.
    const start = await page.evaluate(() => {
        const v = ND.view;
        const b = v.visible.find((x) => !x.isUs && x.cur && ND.fixes(x, v).length > 12);
        const fs = ND.fixes(b, v);
        const s = fs[fs.length >> 1];
        ND.select(b.id, 195, 500, s.t);
        return {id: b.id, t: s.t};
    });
    const now = () =>
        page.evaluate(() => {
            const v = ND.view;
            const b = v.all.find((x) => x.id === v.sel);
            const ring = document.querySelector('#selfix circle');
            const s = b.series.find((x) => x.t === v.selT);
            const dots = [...document.querySelectorAll('#mapcontent > circle')];
            const box = (id) => {
                const r = document.getElementById(id).getBoundingClientRect();
                return [r.x, r.y, r.width, r.height].map(Math.round);
            };
            return {
                k: ND.fixes(b, v).findIndex((x) => x.t === v.selT),
                n: ND.fixes(b, v).length,
                t: v.selT,
                ringed: !!ring,
                onDot:
                    !!ring && dots.some((d) => ['cx', 'cy'].every((a) => d.getAttribute(a) === ring.getAttribute(a))),
                sog: document.querySelector('#tip [data-row="sog"] td').textContent,
                want: UNITS.fmt(UNITS.kn(s.sogMs), 1),
                time: document.getElementById('tipTime').textContent.slice(0, 5),
                clock: new Date(s.t).toTimeString().slice(0, 5),
                tcf: document.getElementById('tipTcf').checked,
                back: box('tipBack'),
                fwd: box('tipFwd'),
                zoom: ND.tabs.geo.state().zoom,
                rot: document.getElementById('maprot').getAttribute('transform'),
                viewT: ND.model.viewT
            };
        });
    const right = (s) => {
        assert.equal(s.sog, s.want);
        assert.equal(s.time, s.clock);
    };
    const a = await now();
    right(a);
    assert.equal(a.t, start.t);
    assert.ok(a.onDot, 'its dot ringed');
    assert.ok(a.back[2] >= 40 && a.back[3] >= 34, 'a finger wide');
    await shot(page, 'phone-popup-past-fix');
    await page.locator('#tip .tiptcf').tap();
    const tcf = !a.tcf;
    await page.tap('#tipBack');
    const b = await now();
    right(b);
    assert.equal(b.k, a.k - 1);
    assert.ok(b.onDot && b.t < a.t);
    assert.equal(b.tcf, tcf, 'the TCF box keeps its choice');
    assert.deepEqual([b.back, b.fwd], [a.back, a.fwd], 'the buttons stay put');
    assert.deepEqual([b.zoom, b.rot, b.viewT], [a.zoom, a.rot, a.viewT], 'the Chart as it was');
    await page.tap('#tipFwd');
    await page.tap('#tipFwd');
    assert.equal((await now()).k, a.k + 1);
    // Held: on to the latest fix, its hull, and stops there; no ring on the hull.
    const f = (await now()).fwd;
    await page.mouse.move(f[0] + f[2] / 2, f[1] + f[3] / 2);
    await page.mouse.down();
    await page.locator('#tipFwd[disabled]').waitFor({timeout: 15000});
    await page.mouse.up();
    const e = await now();
    right(e);
    assert.equal(e.k, e.n - 1);
    assert.equal(e.ringed, false);
    // Back again: ringed; the x takes the ring off and keeps the boat.
    await page.tap('#tipBack');
    assert.ok((await now()).ringed);
    await page.tap('#tipClose');
    await page.waitForFunction(() => !document.getElementById('selfix'));
    assert.equal(await page.evaluate(() => ND.view.sel), start.id);
    // The oldest fix in the period: nothing before it.
    await page.evaluate((id) => {
        const v = ND.view;
        ND.select(
            id,
            195,
            500,
            ND.fixes(
                v.all.find((x) => x.id === id),
                v
            )[0].t
        );
    }, start.id);
    assert.ok(await page.isDisabled('#tipBack'));
    assert.equal(await page.isDisabled('#tipFwd'), false);
    // Our own dots, 2 minutes apart.
    const own = await page.evaluate(() => {
        const v = ND.view;
        const fs = ND.fixes(
            v.all.find((x) => x.isUs),
            v
        );
        ND.select('self', 195, 500, fs[5].t);
        return ND.view.selT;
    });
    await page.tap('#tipBack');
    assert.ok(own - (await page.evaluate(() => ND.view.selT)) >= 120e3);
    assert.ok(await page.locator('#selfix').count());
    // Another tab: closed, and no ring on coming back.
    await tab(page, 'boats');
    await tab(page, 'geo');
    assert.equal(await page.locator('#selfix').count(), 0);
    assert.deepEqual(errors, []);
    await ctx.close();
});

test("popup on the Chart opens where it hides the fewest of the boat's dots", async () => {
    const {ctx, page, errors} = await open(PHONE);
    await page.evaluate(() => ND.setPrefs({show: 'all', periodMin: 60}));
    await tab(page, 'geo');
    const r = await page.evaluate(() => {
        const v = ND.view;
        const b = v.visible.find((x) => !x.isUs && x.cur && ND.fixes(x, v).length > 12);
        const fs = ND.fixes(b, v);
        const pts = ND.tabs.geo.fixesOnScreen(b.id);
        const [x, y] = pts[pts.length >> 1];
        ND.select(b.id, x, y, fs[fs.length >> 1].t);
        const t = document.getElementById('tip').getBoundingClientRect();
        return {
            n: pts.length,
            hid: pts.filter(([a, c]) => a > t.left && a < t.right && c > t.top && c < t.bottom).length,
            inside: t.left >= 0 && t.top >= 0 && t.right <= innerWidth && t.bottom <= innerHeight
        };
    });
    await shot(page, 'phone-popup-placed');
    assert.ok(r.inside);
    assert.ok(r.n > 12 && r.hid <= r.n / 2, JSON.stringify(r));
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('Chart: View, Range circles: round us, at their distance, a round step following the zoom; off at first, remembered', async () => {
    const {ctx, page, errors} = await open(PHONE);
    await tab(page, 'geo');
    const read = () =>
        page.evaluate(() => {
            const n = (e, k) => Number(e.getAttribute(k));
            const us = document.querySelector('#mapcontent polygon[fill="#1a2a3a"]');
            const map = document.getElementById('map').getBoundingClientRect();
            const u = us && us.getBoundingClientRect();
            const v = ND.view;
            const pts = [...document.querySelectorAll('#mapcircles .range')];
            return {
                cs: pts.map((c) => ({nm: Number(c.dataset.nm), r: n(c, 'r'), x: n(c, 'cx'), y: n(c, 'cy')})),
                us: u && {x: u.x + u.width / 2 - map.x, y: u.y + u.height / 2 - map.y},
                labels: [...document.querySelectorAll('#mapcirclelabels text')].map((t) => t.textContent),
                boats: v.visible
                    .filter((b) => !b.isUs && b.cur && v.now - b.cur.t <= v.staleMs)
                    .map((b) => {
                        const p = ND.tabs.geo.fixesOnScreen(b.id).at(-1);
                        return {nm: GEO.distance(v.usNow, b.cur) / 1852, x: p[0] - map.x, y: p[1] - map.y};
                    }),
                w: map.width,
                h: map.height
            };
        });
    assert.equal((await read()).cs.length, 0, 'off at first');
    await page.click('#viewBtn');
    await page.locator('#rangeLbl').tap();
    await shot(page, 'phone-range-view');
    await page.click('#viewBtn');
    const a = await read();
    const check = (r) => {
        assert.ok(r.cs.length >= 3 && r.cs.length <= 12, `${r.cs.length} circles`);
        const step = r.cs[1].nm - r.cs[0].nm;
        const m = step / 10 ** Math.floor(Math.log10(step) + 1e-9);
        assert.ok(
            [1, 2, 5].some((x) => Math.abs(x - m) < 1e-6),
            `step ${step}`
        );
        for (const c of r.cs) assert.ok(Math.abs(c.r / c.nm - r.cs[0].r / r.cs[0].nm) < 0.5, 'even');
        assert.ok(r.labels.length >= 2 && r.labels.every((l) => /^[\d.]+ nm$/.test(l)), r.labels.join());
    };
    check(a);
    assert.ok(Math.hypot(a.us.x - a.cs[0].x, a.us.y - a.cs[0].y) < 4, 'centred on us');
    let n = 0;
    for (const b of a.boats) {
        if (b.nm < 1) continue;
        const nm = Math.hypot(b.x - a.cs[0].x, b.y - a.cs[0].y) / (a.cs[0].r / a.cs[0].nm);
        assert.ok(
            Math.abs(nm - b.nm) <= 0.02 * b.nm + 0.05,
            `${nm.toFixed(2)} on the circles, ${b.nm.toFixed(2)} away`
        );
        n++;
    }
    assert.ok(n > 3, `boats compared: ${n}`);
    await shot(page, 'phone-range-white');
    // Zoomed in, a finer step.
    await page.mouse.move(a.us.x, a.us.y + 200);
    for (let i = 0; i < 9; i++) await page.mouse.wheel(0, -100);
    await page.waitForTimeout(POLL);
    const z = await read();
    check(z);
    assert.ok(z.cs[1].nm - z.cs[0].nm < a.cs[1].nm - a.cs[0].nm);
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.ok((await read()).cs.length > 2, 'remembered');
    assert.deepEqual(errors, []);
    await ctx.close();
});
