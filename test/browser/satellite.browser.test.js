'use strict';
/*
 * Satellite in headless Chromium against the plugin replaying GC2026 at 24 h, with a fake
 * of the Bureau's FTP service (test/sim/ftp-sim.js, bom-sim.js): every tile of the fake
 * frame is a dark square with a white disc in its middle (test/data/sat-tile-*.jpg).
 * Nothing is fetched until a Chart shows View, Satellite; then only some tiles, drawn with
 * the disc where Mercator puts the tile's middle row; 30 minutes back, a frame held from
 * then and no asks, the selector offering only the pictures held from then; 50 back, none
 * and no selector; unticked: gone and no more asks; the selector beside the basemap picks the
 * picture, each screen its own; the Dark basemap.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {chromium} = require('playwright');
const {startDevServer} = require('../sim/dev-server');
const {ftpSim} = require('../sim/ftp-sim');
const {addSatFrame} = require('../sim/bom-sim');
const {tmpdir} = require('../sim/tmpdir');
const SAT = require('../../public/satellite');

const POLL = 300;
const SHOT_DIR = process.env.SHOT_DIR;
const TABLET = {viewport: {width: 1024, height: 768}, hasTouch: true};

let browser;
let srv;
let ftp;
let heldT; // a frame held from 30 to 40 minutes ago
let liveT; // the newest on the FTP service
const hhmm = (t) => new Date(t).toLocaleTimeString('en-AU', {hour: '2-digit', minute: '2-digit', hour12: false});

test.before(async () => {
    browser = await chromium.launch();
    const files = new Map();
    liveT = Math.floor((Date.now() - 15 * 60e3) / 600e3) * 600e3;
    addSatFrame(files, liveT);
    addSatFrame(files, liveT, {product: 'IDE00436'});
    ftp = await ftpSim({files});
    // A frame held from then (fetched then, kept for the history): every page 2 tile. The FTP
    // service no longer has it.
    const dataDir = tmpdir();
    const dir = path.join(dataDir, 'satellite');
    fs.mkdirSync(dir, {recursive: true});
    heldT = Math.floor((Date.now() - 35 * 60e3) / 600e3) * 600e3;
    const stamp = new Date(heldT).toISOString().replace(/[-:T]/g, '').slice(0, 12);
    const pages = [
        {w: 6111, h: 4167, tw: 256, th: 256},
        {w: 3056, h: 2084, tw: 128, th: 128},
        {w: 1528, h: 1042, tw: 128, th: 128}
    ];
    const tile = fs.readFileSync(path.join(__dirname, '..', 'data', 'sat-tile-128.jpg'));
    // Infrared and true colour held from then; enhanced infrared and visible not.
    for (const product of ['IDE00431', 'IDE00436']) {
        const meta = {product, stamp, t: heldT, geo: {lon0: 85, lat0: 20, dlon: 0.018, dlat: 0.018}, pages};
        fs.writeFileSync(path.join(dir, `${product}.${stamp}.json`), JSON.stringify(meta));
        for (let c = 0; c < 12; c++)
            for (let r = 0; r < 9; r++) fs.writeFileSync(path.join(dir, `${product}.${stamp}.2.${c}.${r}.jpg`), tile);
    }
    srv = await startDevServer({
        hoursIn: 24,
        replayOpts: {dataDir, bom: {host: '127.0.0.1', port: ftp.port}}
    });
});
test.after(async () => {
    await browser?.close();
    await srv?.close();
    await ftp?.close();
});

async function shot(page, name) {
    if (SHOT_DIR) await page.screenshot({path: path.join(SHOT_DIR, name + '.png')});
}

test('View, Satellite: fetched only while shown; the tile placed by Mercator; the picture picked above the Chart', async () => {
    const ctx = await browser.newContext(TABLET);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    let asks = 0;
    page.on('request', (r) => {
        if (/\/snapshot\?(.*&)?sat=/.test(r.url())) asks++;
    });
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();

    // Setup, Weather: the satellite state, no picture setting; nothing fetched.
    await page.click('#tabbar button[data-tab="setup"]');
    await page.click('#subbar button[data-tab="radar"]');
    assert.equal(await page.textContent('#subbar button[data-tab="radar"]'), 'Weather');
    await page.locator('#satStatus', {hasText: 'Fetched only while a Chart shows satellite'}).waitFor();
    assert.equal(await page.locator('#satProduct').count(), 0);
    // The Bureau notes in small print, smaller than the status lines.
    const px = await page.evaluate(() =>
        ['.radarnote', '#satStatus'].map((q) => parseFloat(getComputedStyle(document.querySelector(q)).fontSize))
    );
    assert.ok(px[0] < px[1] * 0.9 && px[0] >= 9, `note ${px[0]} px, status ${px[1]} px`);
    await shot(page, 'tablet-setup-weather');

    // The Chart, View: Labels before Radar and Satellite; Satellite off at first.
    await page.click('#tabbar button[data-tab="geo"]');
    await page.selectOption('#upSel', 'north');
    await page.click('#viewBtn');
    const labels = (await page.locator('#viewpop label').allTextContents()).map((s) => s.trim());
    const at = (name) => labels.indexOf(name);
    assert.ok(at('Labels') >= 0 && at('Labels') < at('Radar') && at('Radar') < at('Satellite'), labels.join(', '));
    assert.equal(await page.isChecked('#satChk'), false);
    assert.equal(await page.isVisible('#satSel'), false, 'no picture selector without Satellite');
    await page.waitForTimeout(3 * POLL);
    assert.equal(asks, 0);
    assert.ok(!ftp.log.some((l) => l.startsWith('RETR')), 'nothing fetched before it is shown');

    await page.check('#satChk');
    await page.click('#viewBtn');
    // Live: the selector, every picture to be had, Infrared at first.
    await page.locator('#satSel').waitFor({state: 'visible'});
    assert.equal(await page.inputValue('#satSel'), 'IDE00431');
    assert.deepEqual(await page.$$eval('#satSel option', (os) => os.map((o) => [o.textContent, o.disabled])), [
        ['Infrared', false],
        ['Enhanced', false],
        ['Visible', false],
        ['Colour', false]
    ]);
    // The newest, fetched now (the held one, up to 45 minutes old, may show first).
    await page.locator('#mapLine', {hasText: 'satellite ' + hhmm(liveT)}).waitFor();
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});
    assert.ok(asks > 0);
    const retrs = ftp.log.filter((l) => l.startsWith('RETR')).length;
    assert.ok(retrs >= 2 && retrs <= 1 + 12, `the header and a few tiles, not the file (${retrs})`);
    assert.match(await page.textContent('#mapLine'), /satellite \d\d:\d\d/);
    assert.match(
        await page.textContent('#mapoverlay'),
        /Satellite &?.*Bureau of Meteorology|Satellite © Bureau of Meteorology/
    );

    // The white disc: in the middle column, and in the row where Mercator puts the tile's
    // middle row (a little above half way down here: Mercator stretches the poleward half).
    const drawn = await page.evaluate(async () => {
        const out = [];
        for (const im of document.querySelectorAll('#mapsat image.satimg')) {
            const bmp = await createImageBitmap(await (await fetch(im.getAttribute('href'))).blob());
            const c = new OffscreenCanvas(bmp.width, bmp.height);
            const g = c.getContext('2d');
            g.drawImage(bmp, 0, 0);
            const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
            let n = 0;
            let sx = 0;
            let sy = 0;
            let clear = 0;
            for (let y = 0; y < bmp.height; y++)
                for (let x = 0; x < bmp.width; x++) {
                    const a = d[(y * bmp.width + x) * 4 + 3];
                    if (a > 200) {
                        n++;
                        sx += x + 0.5;
                        sy += y + 0.5;
                    } else if (a === 0) clear++;
                }
            out.push({w: bmp.width, h: bmp.height, n, fx: sx / n / bmp.width, fy: sy / n / bmp.height, clear});
        }
        return out;
    });
    const snap = (await srv.app.call('GET', '/signalk/v1/api/nemesis/snapshot')).body;
    const f = snap.satellite.frames.IDE00431;
    assert.ok(f && f.tiles.length >= 1);
    const b = SAT.tileBounds(f, f.tiles.find((id) => id.startsWith('0.')) || f.tiles[0]);
    const mY = (lat) => {
        const s = Math.sin((lat * Math.PI) / 180);
        return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    };
    const midLat = b.north - (b.sh / 2) * b.dlat;
    const want = (mY(midLat) - mY(b.north)) / (mY(b.south) - mY(b.north));
    for (const d of drawn) {
        assert.ok(d.n > 100, `the disc is opaque (${JSON.stringify(d)})`);
        assert.ok(d.clear > d.w * d.h * 0.3, 'the dark around it is clear');
        assert.ok(Math.abs(d.fx - 0.5) < 0.01, `in the middle column (${d.fx})`);
        assert.ok(Math.abs(d.fy - want) < 0.01, `at Mercator's middle row: ${d.fy} vs ${want}`);
    }
    assert.ok(want < 0.5 && want > 0.49, `Mercator moves it up a little: ${want}`);
    await shot(page, 'tablet-chart-satellite');

    // True colour picked: fetched now, for this screen; the choice kept over a reload.
    await page.selectOption('#satSel', 'IDE00436');
    await page.locator('#mapLine', {hasText: 'satellite ' + hhmm(liveT)}).waitFor();
    for (let i = 0; i < 100 && !ftp.log.some((l) => /^RETR IDE00436/.test(l)); i++) await page.waitForTimeout(50);
    assert.ok(
        ftp.log.some((l) => /^RETR IDE00436/.test(l)),
        'true colour fetched'
    );
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#satSel').waitFor({state: 'visible'});
    assert.equal(await page.inputValue('#satSel'), 'IDE00436');
    await page.selectOption('#satSel', 'IDE00431');
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});

    // 30 minutes back: the frame held from then, none fetched, no asks. The selector offers
    // the two pictures held from then, the others disabled.
    const retrs2 = ftp.log.filter((l) => l.startsWith('RETR')).length;
    for (let i = 0; i < 3; i++) await page.click('#timeBack');
    await page.locator('#mapLine', {hasText: 'satellite ' + hhmm(heldT)}).waitFor();
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});
    await page.waitForFunction(() => document.querySelector('#satSel option[value="IDE00432"]')?.disabled);
    assert.deepEqual(await page.$$eval('#satSel option', (os) => os.map((o) => [o.value, o.disabled])), [
        ['IDE00431', false],
        ['IDE00433', true],
        ['IDE00432', true],
        ['IDE00436', false]
    ]);
    assert.equal(await page.inputValue('#satSel'), 'IDE00431');
    await shot(page, 'tablet-chart-satellite-back');
    await page.waitForTimeout(2 * POLL);
    let before = asks;
    await page.waitForTimeout(4 * POLL);
    assert.equal(asks, before, 'looking back: none wanted');
    assert.equal(ftp.log.filter((l) => l.startsWith('RETR')).length, retrs2, 'none fetched for the past');
    // 50 minutes back: nothing held from then; no choice, so no selector.
    for (let i = 0; i < 2; i++) await page.click('#timeBack');
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'detached'});
    assert.doesNotMatch(await page.textContent('#mapLine'), /satellite/);
    await page.locator('#satSel').waitFor({state: 'hidden'});
    for (let i = 0; i < 4; i++) if (!(await page.isDisabled('#timeFwd'))) await page.click('#timeFwd');
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});

    // Unticked: gone, no asks, kept over a reload.
    await page.click('#viewBtn');
    await page.uncheck('#satChk');
    await page.click('#viewBtn');
    assert.equal(await page.locator('#mapsat > *').count(), 0);
    await page.waitForTimeout(2 * POLL);
    before = asks;
    await page.waitForTimeout(4 * POLL);
    assert.equal(asks, before, 'unticked: none wanted');
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.click('#viewBtn');
    assert.equal(await page.isChecked('#satChk'), false);
    await page.click('#viewBtn');

    // The Dark basemap: dark slate grey under the chart.
    await page.selectOption('#baseSel', 'dark');
    assert.equal(await page.getAttribute('#mapbg', 'fill'), '#2f4f4f');
    await page.reload();
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    assert.equal(await page.inputValue('#baseSel'), 'dark');
    assert.equal(await page.getAttribute('#mapbg', 'fill'), '#2f4f4f');
    await page.click('#viewBtn');
    await page.check('#satChk');
    await page.click('#viewBtn');
    await page.locator('#mapsat image.satimg').first().waitFor({state: 'attached'});
    await shot(page, 'tablet-chart-satellite-dark');
    await page.selectOption('#baseSel', 'white');
    assert.equal(await page.getAttribute('#mapbg', 'fill'), '#ffffff');
    assert.deepEqual(errors, []);
    await ctx.close();
});

test('phone: the Chart header row with the satellite selector fits, no page scroll sideways', async () => {
    const ctx = await browser.newContext({
        viewport: {width: 360, height: 740},
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() =>
        localStorage.setItem('nd_prefs', JSON.stringify({tab: 'geo', satellite: true, satProduct: 'IDE00433'}))
    );
    await page.goto(srv.url + '?poll=' + POLL);
    await page.locator('#conn', {hasText: 'live'}).waitFor();
    await page.locator('#satSel').waitFor({state: 'visible'});
    // With a radar picked the range selector is there too (this server has none: shown
    // here as tab-geo.js fills it).
    await page.evaluate(() => {
        const r = document.getElementById('radarRangeSel');
        r.innerHTML = [64, 128, 256, 512].map((k) => `<option value="${k}">${k} km</option>`).join('');
        r.value = '512';
        r.classList.remove('hidden');
    });
    const m = await page.evaluate(() => {
        const row = document.querySelector('#pane-geo .hbtns');
        const head = document.querySelector('#pane-geo .plothead');
        const sel = document.getElementById('satSel');
        return {
            vw: innerWidth,
            sw: document.scrollingElement.scrollWidth,
            sel: sel.getBoundingClientRect().width,
            rowRight: row.getBoundingClientRect().right,
            headRight: head.getBoundingClientRect().right,
            rowLeft: row.getBoundingClientRect().left,
            headLeft: head.getBoundingClientRect().left,
            // The spread of the controls' tops: a wrapped row puts one a whole line lower.
            spread: (() => {
                const tops = [...row.children].filter((c) => c.offsetParent).map((c) => c.getBoundingClientRect().top);
                return Math.max(...tops) - Math.min(...tops);
            })(),
            font: parseFloat(getComputedStyle(sel).fontSize),
            // The label shown is not cut: the select is at least as wide as its text.
            fits: (() => {
                const st = getComputedStyle(sel);
                const span = document.createElement('span');
                span.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${st.font}`;
                span.textContent = sel.selectedOptions[0].textContent;
                document.body.appendChild(span);
                const w = span.getBoundingClientRect().width;
                span.remove();
                return w + parseFloat(st.paddingLeft) + 12 <= sel.clientWidth; // 12: the arrow
            })()
        };
    });
    assert.ok(m.sw <= m.vw, `no horizontal page scroll (${m.sw} > ${m.vw})`);
    assert.ok(m.rowRight <= m.headRight + 0.5, `the buttons stay in the header (${JSON.stringify(m)})`);
    assert.ok(m.rowLeft >= m.headLeft - 0.5, `the buttons stay in the header (${JSON.stringify(m)})`);
    assert.ok(m.spread < 8, `the five on one line (${JSON.stringify(m)})`);
    assert.ok(m.sel <= 11 * m.font, `the selector is narrow (${m.sel} px)`);
    assert.ok(m.fits, `'Enhanced' is not cut (${JSON.stringify(m)})`);
    await shot(page, 'phone-chart-satellite');
    assert.deepEqual(errors, []);
    await ctx.close();
});
