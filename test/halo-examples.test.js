'use strict';
/*
 * DRAW.perfHalo (the Chart's relative performance halo) with worked values, and the wiki's
 * halo pictures (tools/halo-examples.js) kept in step with it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {render, loadDraw, KN} = require('../tools/halo-examples');

const DRAW = loadDraw();
const circles = (svg) =>
    [...svg.matchAll(/<circle class="(perf|perfnow)"[^>]*\br="([\d.]+)"[^>]*>/g)].map((m) => ({
        cls: m[1],
        r: Number(m[2]),
        tag: m[0]
    }));

test('perfHalo: disc and ring radii on the 22 px hull, full at 2 kn', () => {
    // r = 22 x (0.6 + 0.23 x min(2, |dv| / 1 kn)): 0.5 kn 15.73, 2 kn 23.32, 3 kn as 2 kn.
    const c = circles(DRAW.perfHalo(0, 0, 22, 0.5 * KN, 3 * KN));
    assert.deepEqual(
        c.map((x) => [x.cls, x.r]),
        [
            ['perf', 15.7],
            ['perfnow', 23.3]
        ]
    );
    assert.match(c[0].tag, /fill="#1e9e3a" fill-opacity="0.5" stroke="none"/);
    assert.match(c[1].tag, /fill="none" stroke="#1e9e3a" stroke-width="2"/);
    assert.doesNotMatch(c[1].tag, /dasharray/);
});

test('perfHalo: the ring left out when the same, kept when the sign differs', () => {
    assert.equal(circles(DRAW.perfHalo(0, 0, 22, 0.5 * KN, 0.52 * KN)).length, 1);
    const opp = circles(DRAW.perfHalo(0, 0, 22, -0.5 * KN, 0.5 * KN));
    assert.equal(opp.length, 2);
    assert.match(opp[0].tag, /fill="#d23a2a"/);
    assert.match(opp[1].tag, /stroke="#1e9e3a"/);
    assert.equal(opp[0].r, opp[1].r);
});

test('perfHalo: either alone, and dashed', () => {
    assert.deepEqual(
        circles(DRAW.perfHalo(0, 0, 22, null, -1 * KN)).map((x) => x.cls),
        ['perfnow']
    );
    assert.deepEqual(
        circles(DRAW.perfHalo(0, 0, 22, 0, null)).map((x) => [x.cls, x.r]),
        [['perf', 13.2]]
    );
    assert.equal(DRAW.perfHalo(0, 0, 22, null, null), '');
    assert.match(DRAW.perfHalo(0, 0, 22, 0.1 * KN, KN, {dashed: true}), /perfnow[^>]*stroke-dasharray="3 2"/);
});

test('halo examples: each case drawn as its caption says', () => {
    const out = render();
    const ring = (name) => circles(out[`halo-${name}.svg`]);
    const inside = (name) => ring(name)[1].r < ring(name)[0].r;
    assert.equal(inside('faster-more'), false);
    assert.equal(inside('faster-less'), true);
    assert.equal(inside('slower-more'), false);
    assert.equal(inside('slower-less'), true);
    assert.equal(ring('faster-steady').length, 1);
    assert.equal(ring('slower-steady').length, 1);
    assert.match(ring('faster-now-slower')[1].tag, /stroke="#d23a2a"/);
    assert.match(ring('slower-now-faster')[1].tag, /stroke="#1e9e3a"/);
    assert.equal(circles(out['halo-scale.svg']).length, 12);
});

test('halo examples: the wiki pictures are up to date (node tools/halo-examples.js)', (t) => {
    const dir = path.join(__dirname, '..', 'wiki', 'images');
    if (!fs.existsSync(dir)) return t.skip('no wiki checkout');
    for (const [file, svg] of Object.entries(render()))
        assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), svg, file);
});

test('perfHalo: level, within 0.1 kn either way, is grey, disc and ring', () => {
    const fill = (dv) => DRAW.perfHalo(0, 0, 22, dv * KN, null).match(/fill="([^"]+)"/)[1];
    assert.equal(fill(0), '#8a9099');
    assert.equal(fill(0.1), '#8a9099');
    assert.equal(fill(-0.1), '#8a9099');
    assert.equal(fill(0.11), '#1e9e3a');
    assert.equal(fill(-0.11), '#d23a2a');
    assert.match(DRAW.perfHalo(0, 0, 22, null, -0.05 * KN), /perfnow[^>]*stroke="#8a9099"/);
    // Level on average, just gaining now: radii 13.7 and 13.8, but the colour differs, so the ring shows.
    const c = circles(DRAW.perfHalo(0, 0, 22, 0.09 * KN, 0.12 * KN));
    assert.equal(c.length, 2);
    assert.match(c[1].tag, /stroke="#1e9e3a"/);
    // Both level: the same, no ring.
    assert.equal(circles(DRAW.perfHalo(0, 0, 22, 0.05 * KN, -0.05 * KN)).length, 1);
});
