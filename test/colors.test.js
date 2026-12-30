'use strict';
/*
 * The Chart's colours can be told apart, also with red-green colour blindness: OKLab distance
 * x 100, as seen and through the Machado et al. 2009 matrices (protanopia, deuteranopia).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {loadDraw} = require('../tools/halo-examples');

const DRAW = loadDraw();

function rgb(c) {
    const m = c.match(/^hsl\(([\d.]+) ([\d.]+)% ([\d.]+)%\)$/);
    if (!m) return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
    const [h, s, l] = [Number(m[1]), m[2] / 100, m[3] / 100];
    return [0, 8, 4].map((n) => {
        const k = (n + h / 30) % 12;
        return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    });
}
const lin = (c) => rgb(c).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
const CVD = [
    [
        [0.152286, 1.052583, -0.204868],
        [0.114503, 0.786281, 0.099216],
        [-0.003882, -0.048116, 1.051998]
    ],
    [
        [0.367322, 0.860646, -0.227968],
        [0.280085, 0.672501, 0.047413],
        [-0.01182, 0.04294, 0.968881]
    ]
];
const mul = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
function oklab(v) {
    const lms = mul(
        [
            [0.4122214708, 0.5363325363, 0.0514459929],
            [0.2119034982, 0.6806995451, 0.1073969566],
            [0.0883024619, 0.2817188376, 0.6299787005]
        ],
        v.map((x) => Math.min(1, Math.max(0, x)))
    ).map(Math.cbrt);
    return mul(
        [
            [0.2104542553, 0.793617785, -0.0040720468],
            [1.9779984951, -2.428592205, 0.4505937099],
            [0.0259040371, 0.7827717662, -0.808675766]
        ],
        lms
    );
}
const dist = (a, b) => 100 * Math.hypot(...a.map((x, i) => x - b[i]));
/** {seen, cvd}: how far apart, as seen and at worst with red-green colour blindness. */
function apart(a, b) {
    const [x, y] = [lin(a), lin(b)];
    return {
        seen: dist(oklab(x), oklab(y)),
        cvd: Math.min(...CVD.map((m) => dist(oklab(mul(m, x)), oklab(mul(m, y)))))
    };
}
function check(a, b, seen, cvd) {
    const d = apart(a, b);
    assert.ok(d.seen >= seen && d.cvd >= cvd, `${a} and ${b}: ${d.seen.toFixed(1)}, ${d.cvd.toFixed(1)}`);
}

test('the measure: the old green and red were alike with red-green colour blindness', () => {
    const d = apart('#1e9e3a', '#d23a2a');
    assert.ok(d.seen > 30 && d.cvd < 4, JSON.stringify(d));
});

test('halos: faster and slower apart on every basemap, and from the selection', () => {
    for (const {faster, slower} of Object.values(DRAW.PERF_COLORS)) {
        check(faster, slower, 20, 20);
        for (const c of [faster, slower]) check(c, DRAW.SEL_COLOR, 19, 11);
    }
});

test('divisions: apart from each other, the halos, the selection, us and the greys', () => {
    const D = DRAW.DIV_COLORS;
    D.forEach((a, i) => D.slice(0, i).forEach((b) => (i < 6 ? check(a, b, 19, 9.5) : check(a, b, 14, 6))));
    const others = [
        ...Object.values(DRAW.PERF_COLORS).flatMap((c) => [c.faster, c.slower]),
        DRAW.SEL_COLOR,
        DRAW.US_COLOR,
        DRAW.SAILING_COLOR,
        DRAW.OTHER_COLOR
    ];
    for (const a of D) for (const b of others) check(a, b, 11, 5);
});
