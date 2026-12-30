'use strict';
/*
 * The wiki's relative performance halo examples, drawn with the Chart's own code
 * (public/draw.js DRAW.perfHalo and DRAW.boatIcon), so they look as the Chart does.
 * Writes wiki/images/halo-<name>.svg, each a boat bow up with its halo, scaled up from the
 * Chart's hull length. Values are knots gained on us: avg the disc, now the ring.
 *
 *   node tools/halo-examples.js [outDir]
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/** DRAW from public/draw.js, a browser script defining a global const. */
function loadDraw() {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'draw.js'), 'utf8');
    return vm.runInNewContext(src + '\nDRAW;', {});
}

const KN = 1852 / 3600;
const LEN = 22; // the Chart's hull length for other boats (tab-geo.js baseLen)
const BOAT = 'hsl(204 95% 50%)';
const BG = '#ffffff';
const EDGE = '#d0d7de';

/** name, avg kn (null: none), now kn (null: none), dashed. Captions are in the wiki. */
const EXAMPLES = [
    ['faster-more', 0.4, 0.9],
    ['faster-steady', 0.5, 0.5],
    ['faster-less', 0.8, 0.3],
    ['faster-now-slower', 0.7, -0.2],
    ['slower-more', -0.4, -0.9],
    ['slower-steady', -0.5, -0.5],
    ['slower-less', -0.8, -0.3],
    ['slower-now-faster', -0.7, 0.2],
    ['level', 0, 0],
    ['level-now-faster', 0, 0.3],
    ['average-only', 0.5, null],
    ['instant-only', null, 0.5],
    ['no-tcf', 0.4, 0.9, true]
];

/** One example: a square SVG, the halo centred on the hull. */
function example(DRAW, avg, now, dashed, px = 120) {
    const half = 1.12 * LEN; // the largest halo is 1.06 LEN, and the ring's width
    const halo = DRAW.perfHalo(0, 0, LEN, avg == null ? null : avg * KN, now == null ? null : now * KN, {dashed});
    const hull = `<polygon points="${DRAW.boatIcon(0, 0, -Math.PI / 2, LEN)}" fill="${BOAT}" stroke="#fff" stroke-width="1.3"/>`;
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="${-half} ${-half} ${2 * half} ${2 * half}">` +
        `<rect x="${-half}" y="${-half}" width="${2 * half}" height="${2 * half}" fill="${BG}" stroke="${EDGE}" stroke-width="0.5"/>` +
        halo +
        hull +
        '</svg>\n'
    );
}

/** The scale: discs for 0 to 3 kn gained (orange) and lost (purple), labelled. */
function scale(DRAW) {
    const kns = [0, 0.5, 1, 1.5, 2, 3];
    const step = 2.3 * LEN;
    const w = step * kns.length;
    const h = 2 * step + 14;
    let s = '';
    kns.forEach((k, i) => {
        const x = step * i + step / 2;
        for (const [row, sign] of [
            [0, 1],
            [1, -1]
        ]) {
            const y = row * step + step / 2;
            s += DRAW.perfHalo(x, y, LEN, sign * k * KN, null);
            s += `<polygon points="${DRAW.boatIcon(x, y, -Math.PI / 2, LEN)}" fill="${BOAT}" stroke="#fff" stroke-width="1.3"/>`;
        }
        const label = `${k} kn`;
        s += `<text x="${x}" y="${2 * step + 9}" font-family="sans-serif" font-size="8" text-anchor="middle" fill="#333">${label}</text>`;
    });
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w * 2.5}" height="${h * 2.5}" viewBox="0 0 ${w} ${h}">` +
        `<rect width="${w}" height="${h}" fill="${BG}" stroke="${EDGE}" stroke-width="0.5"/>` +
        s +
        '</svg>\n'
    );
}

/** {file name: svg text} for every picture. */
function render() {
    const DRAW = loadDraw();
    const out = {};
    for (const [name, avg, now, dashed] of EXAMPLES) out[`halo-${name}.svg`] = example(DRAW, avg, now, !!dashed);
    out['halo-scale.svg'] = scale(DRAW);
    return out;
}

if (require.main === module) {
    const dir = process.argv[2] || path.join(__dirname, '..', 'wiki', 'images');
    fs.mkdirSync(dir, {recursive: true});
    for (const [file, svg] of Object.entries(render())) fs.writeFileSync(path.join(dir, file), svg);
    console.log('wrote', Object.keys(render()).length, 'pictures to', dir);
}

module.exports = {render, loadDraw, EXAMPLES, KN, LEN};
