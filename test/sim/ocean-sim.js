'use strict';
/*
 * A fake fetch of the IMOS THREDDS server (lib/current.js), answering as it did on
 * 2026-12-29. Every map has the same made-up current: u and v from field(lat, lon) in m/s, or
 * null for land.
 */
const SCALE = 1.5259487586406848e-4;
const FILL = -32766;
const D = 0.2;

function oceanSim({days, field, year}) {
    const log = [];
    const sim = {
        log,
        days, // stamps, '20261226T000000'
        fail: null, // a status every request gets
        fetch: async (url) => {
            const u = String(url);
            log.push(u);
            const answer = (status, body) => ({ok: status === 200, status, text: async () => body});
            if (sim.fail) return answer(sim.fail, '');
            const cat = /\/catalog\/IMOS\/OceanCurrent\/GSLA\/NRT\/(\d{4})\/catalog\.xml$/.exec(u);
            if (cat) {
                const mine = sim.days.filter((s) => s.startsWith(cat[1]));
                if (!mine.length && year !== cat[1]) return answer(404, 'no such catalog');
                return answer(
                    200,
                    `<catalog>${mine.map((s) => `<dataset urlPath="${file(s)}"/>`).join('\n')}</catalog>`
                );
            }
            if (/\/dodsC\/.*\.nc\.das$/.test(u)) return answer(200, das());
            const m =
                /\/dodsC\/.*\.nc\.ascii\?UCUR\[0\]\[(\d+):(\d+)\]\[(\d+):(\d+)\],VCUR\[0\]\[\1:\2\]\[\3:\4\]$/.exec(u);
            if (m) return answer(200, ascii(...m.slice(1).map(Number), field));
            return answer(404, '');
        }
    };
    return sim;
}

const file = (s) => `IMOS/OceanCurrent/GSLA/NRT/${s.slice(0, 4)}/IMOS_OceanCurrent_HV_${s}Z_GSLA_FV02_NRT.nc`;

function das() {
    const v = (name) =>
        `    ${name} {\n        Int16 _FillValue ${FILL};\n        String units "m/s";\n` +
        `        Float64 scale_factor ${SCALE.toExponential().replace('e', 'E')};\n    }\n`;
    return `Attributes {\n    GSLA {\n        Float64 scale_factor 9.0;\n    }\n${v('UCUR')}${v('VCUR')}}\n`;
}

function ascii(j0, j1, i0, i1, field) {
    const lats = [];
    const lons = [];
    for (let j = j0; j <= j1; j++) lats.push(Math.fround(-60 + j * D));
    for (let i = i0; i <= i1; i++) lons.push(Math.fround(57 + i * D));
    const part = (name, k) =>
        `${name}.${name}[1][${lats.length}][${lons.length}]\n` +
        lats
            .map(
                (lat, j) =>
                    `[0][${j}], ` +
                    lons
                        .map((lon) => {
                            const c = field(lat, lon);
                            return c ? Math.round(c[k] / SCALE) : FILL;
                        })
                        .join(', ')
            )
            .join('\n') +
        `\n\n${name}.TIME[1]\n15334.0\n\n${name}.LATITUDE[${lats.length}]\n${lats.join(', ')}\n\n` +
        `${name}.LONGITUDE[${lons.length}]\n${lons.join(', ')}\n\n\n`;
    return `Dataset {\n} x;\n---------------------------------------------\n${part('UCUR', 0)}${part('VCUR', 1)}`;
}

module.exports = {oceanSim, das, ascii};
