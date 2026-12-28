'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../public/derive');
const geo = require('../lib/geo');

const NM = 1852;
const KN = NM / 3600;
const DEG = Math.PI / 180;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

// Waypoint due north of the origin, far enough that bearings to it barely change locally.
const WP = {lat: 1, lon: 0};
const at = (t, lat, lon, cogDeg = 0, sogKn = 6) => ({t, lat, lon, cogRad: cogDeg * DEG, sogMs: sogKn * KN});
// A position x nm north of the equator at lon 0 (nm of latitude = 1 minute, near enough for tests via distance()).
const north = (nm) => (nm * NM) / (geo.EARTH_RADIUS_M * DEG);
const ctxOf = (frame, us, extra = {}) => ({frame, wp: WP, us, staleMs: 1800e3, usGapMs: 10e3, ...extra});

test('TCF Should: time owed at the trailing boat VMG (worked values)', () => {
    const E = 6 * 3600e3;
    // Boat owes us 10%: 36 min after 6 h; we trail, at our 6 kn: it must be 3.6 nm ahead.
    near(D.should(E, 1.0, 1.1, 6 * KN, 99) / NM, 3.6, 1e-9, 'owes us');
    // We owe it 10% of our time: 36 min; it trails, at its 8 kn: it may be 4.8 nm behind.
    near(D.should(E, 1.1, 1.0, 99, 8 * KN) / NM, -4.8, 1e-9, 'we owe it');
    // Symmetric in the ratio: either way round, 25% of the elapsed time.
    near(D.should(E, 1.0, 1.25, 6 * KN, null) / NM, 9, 1e-9, '25%');
    near(D.should(E, 1.25, 1.0, null, 6 * KN) / NM, -9, 1e-9, '25%, we owe it');
    assert.equal(D.should(E, 1.1, 1.1, null, null), 0, 'equal TCF: level, VMG not needed');
    assert.equal(D.should(0, 1, 1.1, null, null), 0, 'at the start');
    assert.equal(D.should(E, 1, 1.1, 0, 8 * KN), null, 'trailing VMG (ours) not positive');
    assert.equal(D.should(E, 1, 1.1, null, 8 * KN), null, 'our VMG unknown');
    assert.equal(D.should(E, 1.1, 1, 8 * KN, -1), null, 'trailing VMG (theirs) not positive');
    assert.equal(D.should(null, 1, 1.1, 6 * KN, 6 * KN), null);
});

test('vmcOver: smoothed over the window, shorter for a boat first heard recently', () => {
    // 6 kn due north toward WP, one report a minute for 30 min.
    const s = [];
    for (let k = 0; k <= 30; k++) s.push(at(k * 60e3, north((6 * k) / 60), 0));
    near(D.vmcOver(s, 30 * 60e3, WP, 600e3, 1800e3) / KN, 6, 0.01, '10 min window');
    // A tack in the last 2 minutes (heading away) barely moves the 10 min value.
    const t = s.slice(0, 29).concat([at(29 * 60e3, north(2.8), 0), at(30 * 60e3, north(2.7), 0)]);
    assert.ok(D.vmcOver(t, 30 * 60e3, WP, 600e3, 1800e3) / KN > 3, 'smoothed through the tack');
    assert.ok(D.vmc(t[29], t[30], WP, 1800e3) < 0, 'while the last interval is negative');
    near(D.vmcOver(s, 5 * 60e3, WP, 600e3, 1800e3) / KN, 6, 0.01, 'from the first report');
    near(D.vmcOver(s, 0, WP, 600e3, 1800e3) / KN, 6, 1e-6, 'one report: instant from SOG and COG');
    assert.equal(D.vmcOver(s, 30 * 60e3 + 1801e3, WP, 600e3, 1800e3), null, 'stale at t');
    assert.equal(D.vmcOver(s, 30 * 60e3, null, 600e3, 1800e3), null, 'no waypoint');
});

test('instant VMC: SOG x cos(COG - the boat own bearing to the mark), for a first report', () => {
    near(D.vmcInstant(at(0, 0, 0, 60, 8), WP) / KN, 4, 1e-6, 'mark due north, COG 060');
    // The boat's own bearing, not ours: a boat 1 deg east of the mark's meridian, heading at it.
    const off = {lat: 0, lon: 1};
    const brg = geo.bearing(off, WP) / DEG;
    near(D.vmcInstant(at(0, off.lat, off.lon, brg, 8), WP) / KN, 8, 1e-6, 'heading straight at it');
    near(D.vmcInstant(at(0, 0, 0, 180, 5), WP) / KN, -5, 1e-6, 'sailing away (e.g. rounded): negative');
    assert.equal(D.vmcInstant({t: 0, lat: 0, lon: 0, cogRad: null, sogMs: 3}, WP), null, 'no COG');
    assert.equal(D.vmcInstant(at(0, 0, 0), null), null, 'no waypoint');
    // Relative: theirs instant, so ours is instant at their time too (like with like).
    const us = [at(0, 0, 0.01, 0, 5)];
    near(D.vmgToward([at(0, 0, 0, 0, 7)], 0, ctxOf('waypoint', us), 'rel') / KN, 2, 1e-3, 'rel from instants');
    // Our own first sample.
    near(D.ownVmgAbs(us, 0, ctxOf('waypoint', us)) / KN, 5, 1e-3, 'own: instant without a minute of history');
});

test('course: each report picks its closest mark with positive VMC; DTF along the later marks', () => {
    // North to A, east to B, south to the finish C.
    const A = {lat: 0.5, lon: 0, name: 'A'};
    const B = {lat: 0.5, lon: 0.5, name: 'B'};
    const C = {lat: 0, lon: 0.5, name: 'C'};
    const c = D.makeCourse([A, B, C]);
    const AB = geo.distance(A, B);
    const BC = geo.distance(B, C);
    near(c.after[0], AB + BC, 1e-6, 'after A');
    assert.equal(c.after[2], 0, 'after the finish');

    const beat = at(0, 0.2, 0, 0, 6); // heading north to A; B is ahead too but further
    assert.equal(c.mark(beat), 0);
    near(D.dtg(beat, c), geo.distance(beat, A) + AB + BC, 1e-6, 'DTF from before A');
    const reach = at(0, 0.5, 0.1, 90, 6); // rounded A, heading east: A is behind
    assert.equal(c.mark(reach), 1);
    near(D.dtg(reach, c), geo.distance(reach, B) + BC, 1e-6, 'DTF from after A');
    near(D.btw(beat, c), geo.bearing(beat, A), 1e-9, 'BTW to its next mark, A');
    near(D.btw(reach, c), geo.bearing(reach, B), 1e-9, 'BTW to its next mark, B');
    near(D.btw({lat: 0, lon: 0}, {lat: 0, lon: 1}), Math.PI / 2, 1e-9, 'BTW to a waypoint due east');
    assert.equal(D.btw(beat, null), null, 'nothing to measure toward');
    assert.equal(c.mark({t: 0, lat: 0.45, lon: 0, cogRad: null, sogMs: null}), 0, 'no COG: the closest mark');
    assert.equal(D.makeCourse([]), null);

    // VMC across a mark switch uses the newer report's mark for both positions.
    const before = at(0, 0.49, 0, 0, 6);
    const after = at(600e3, 0.5, 0.02, 90, 6);
    const v = D.vmc(before, after, c, 1800e3);
    near(v, (geo.distance(before, B) - geo.distance(after, B)) / 600, 1e-9, 'toward B for both');
    assert.ok(v > 0 && v < 10 * KN, 'no leg-sized jump');

    // Lead: each boat's own DTF. A boat round A is well ahead of us on the beat.
    const ctx = ctxOf('course', [], {wp: c});
    assert.ok(D.lead(reach, beat, 'course', c) > 15 * NM, 'rounded boat ahead');
    near(D.vmgAbs([reach], 0, ctx) / KN, 6 * Math.cos(geo.bearing(reach, B) - Math.PI / 2), 1e-6, 'instant toward B');
    near(D.upDir('course', beat, c), 0, 1e-9, 'Up: our next mark (A, due north)');
    near(D.upDir('course', reach, c), geo.bearing(reach, B), 1e-12, 'Up after our rounding: B');
});

test('course: an out-and-back past a mark both ways picks by leg heading (Tollgate Islands)', () => {
    // Sydney south past Jervis Bay to the Tollgate Islands, back past Jervis to North Head.
    const J = {lat: -35.074, lon: 150.8508, name: 'Jervis'};
    const T = {lat: -35.7451, lon: 150.2626, name: 'Tollgate'};
    const N = {lat: -33.8288, lon: 151.304, name: 'NorthHead'};
    const JT = geo.distance(J, T);
    const JN = geo.distance(J, N);
    const p = (lat, lon, cogDeg) => at(0, lat, lon, cogDeg, 7);
    const south = p(-34.95, 150.95, 205); // southbound, just north of Jervis
    const pastJ = p(-35.3, 150.65, 215); // southbound, past Jervis
    const back = p(-35.6, 150.4, 40); // northbound from Tollgate
    const beating = p(-35.5, 150.5, 330); // northbound, beating on port: 66 degrees off the leg
    const home = p(-34.9, 151.0, 30); // northbound, past Jervis

    // Jervis listed twice: the true distance to finish all the way round.
    const c = D.makeCourse([J, T, J, N]);
    assert.equal(c.legBrg[0], null, 'the first leg has no heading');
    assert.equal(c.mark(south), 0, 'the outbound Jervis');
    near(D.dtg(south, c), geo.distance(south, J) + 2 * JT + JN, 1e-6, 'DTF includes the out-and-back');
    assert.equal(c.mark(pastJ), 1);
    assert.equal(c.mark(back), 2, 'the return Jervis: same mark, the leg from Tollgate');
    assert.equal(c.mark(beating), 2);
    near(D.dtg(back, c), geo.distance(back, J) + JN, 1e-6, 'DTF on the way back');
    assert.equal(c.mark(home), 3);

    // Jervis listed only on the way back: southbound boats are not on the leg from
    // Tollgate, so they keep Tollgate (positive VMC toward Jervis alone picked it).
    const once = D.makeCourse([T, J, N]);
    assert.equal(once.mark(south), 0);
    near(D.dtg(south, once), geo.distance(south, T) + JT + JN, 1e-6, 'no skipped out-and-back');
    assert.equal(once.mark(back), 1);
    assert.equal(once.mark(home), 2);
});

test('course: the held mark changes only near it, after a long gap, or after 5 min (pickSeries)', () => {
    // Out and back past Jervis, as above; a boat on the way back, north of Tollgate.
    const J = {lat: -35.074, lon: 150.8508, name: 'Jervis'};
    const T = {lat: -35.7451, lon: 150.2626, name: 'Tollgate'};
    const N = {lat: -33.8288, lon: 151.304, name: 'NorthHead'};
    const mk = () => D.makeCourse([J, T, J, N]);
    // Northbound every 30 s at 7 kn, some reports swung to COG 200 (alone: Tollgate, far back).
    const step = (i, cog, dtS = 30) => {
        const q = geo.destination({lat: -35.6, lon: 150.4}, 40 * DEG, i * dtS * 7 * KN);
        return at(i * dtS * 1000, q.lat, q.lon, cog, 7);
    };
    const wobbly = (n, bad, dtS) => [...Array(n).keys()].map((i) => step(i, bad.includes(i) ? 200 : 40, dtS));
    const picks = (c, rs) => (c.pickSeries(rs), rs.map((r) => c.mark(r)));

    let rs = wobbly(8, [3, 4, 5]);
    assert.equal(mk().mark(rs[3]), 1, 'on its own a wobble picks Tollgate');
    assert.deepEqual(picks(mk(), rs), [2, 2, 2, 2, 2, 2, 2, 2], 'a run of wobbles keeps the return Jervis');

    // A held mark confirmed by a later report: disagreeing must last 60 min over 4 reports.
    // A tracker boat (every 10 min) tacking away for 20 min keeps it.
    rs = wobbly(8, [3, 4], 600);
    assert.deepEqual(picks(mk(), rs), Array(8).fill(2), "a tracker boat's tack");
    rs = wobbly(
        140,
        [...Array(140).keys()].filter((i) => i >= 4)
    );
    const long = picks(mk(), rs);
    const sw = long.indexOf(1);
    const after = (rs[sw].t - rs[4].t) / 60e3;
    assert.ok(after >= 60 && after < 61, `switched after ${after} min`);

    // A series' first pick: the one most of its first reports agree on, not a first wobble
    // (VIXEN, Cabbage Tree 2026, its first fix in a 70 min window).
    rs = wobbly(6, [0]);
    assert.deepEqual(picks(mk(), rs), Array(6).fill(2), 'a wobbly first report');

    // A long gap: any switch (here reports 2 h apart, the boat could have gone anywhere).
    rs = wobbly(3, [2], 7200);
    assert.deepEqual(picks(mk(), rs), [2, 2, 1]);

    // A rounding: near the held mark, the switch is taken at once.
    const a = at(0, -35.745, 150.27, 220, 7); // just short of Tollgate, southbound
    const b = at(60e3, -35.744, 150.258, 40, 7); // just round it, northbound
    assert.deepEqual(picks(mk(), [a, b]), [1, 2], 'rounding Tollgate');

    // Our dead-reckoned state follows on from its fix.
    const c = mk();
    rs = wobbly(4, []);
    c.pickSeries(rs);
    const dr = {...rs[3], t: rs[3].t + 60e3, cogRad: 200 * DEG};
    c.pickAfter(dr, rs[3]);
    assert.equal(c.mark(dr), 2);
});

test('course: a seed from the plugin, the race start, a slow report and a rounding between tracker fixes', () => {
    const J = {lat: -35.074, lon: 150.8508, name: 'Jervis'};
    const T = {lat: -35.7451, lon: 150.2626, name: 'Tollgate'};
    const N = {lat: -33.8288, lon: 151.304, name: 'NorthHead'};
    const step = (i, cog, dtS = 30, sog = 7) => {
        const q = geo.destination({lat: -35.6, lon: 150.4}, 40 * DEG, i * dtS * 7 * KN);
        return at(i * dtS * 1000, q.lat, q.lon, cog, sog);
    };
    const picks = (c, rs) => (c.pickSeries(rs), rs.map((r) => c.mark(r)));

    // The plugin's held mark (mk, from its walk of the whole track) seeds the first report,
    // as confirmed: three wobbles in five would otherwise make Tollgate the first pick.
    let rs = [200, 200, 200, 40, 40, 40].map((cog, i) => step(i, cog));
    assert.equal(picks(D.makeCourse([J, T, J, N]), rs)[0], 1, 'unseeded: the majority');
    rs[0].mk = 2;
    assert.deepEqual(picks(D.makeCourse([J, T, J, N]), rs), Array(6).fill(2), 'seeded');
    assert.equal(D.makeCourse([J, T, J, N]).held(rs[0]), null, 'not walked: nothing held');

    // With the race start: before it the first mark; just after it, a mark beyond the
    // reach of any boat since the start (the return Jervis, round Tollgate) is never picked.
    rs = [0, 1, 2, 3].map((i) => step(i, 40));
    const c = D.makeCourse([J, T, J, N], {startT: rs[1].t});
    assert.deepEqual(picks(c, rs), [0, 0, 0, 0]);
    assert.equal(c.held(rs[3]), 0);

    // Under 0.5 m/s a report's COG says nothing: it keeps the held mark at once.
    rs = [40, 40, 200, 40].map((cog, i) => step(i, cog, 600, i === 2 ? 0.5 : 7));
    rs[0].mk = 2;
    const c2 = D.makeCourse([J, T, J, N]);
    assert.equal(c2.mark(rs[2]), 1, 'on its own Tollgate');
    assert.deepEqual(picks(c2, rs), [2, 2, 2, 2], 'drifting: kept');

    // A rounding between two tracker fixes 10 min apart, 1.6 and 1 nm from the mark: the
    // mark lies within 3 nm of the track between them.
    const a = at(0, -35.73, 150.29, 220, 7);
    const b = at(600e3, -35.735, 150.245, 40, 7);
    assert.ok(geo.distance(a, T) > 1852 && geo.distance(b, T) > 1852);
    assert.deepEqual(picks(D.makeCourse([J, T, J, N]), [a, b]), [1, 2], 'rounding Tollgate');
    // The same switch 12 nm from the mark is a tack: kept, as for the tracker boat above.
    const far = (lat, lon, t, cog) => at(t, lat, lon, cog, 7);
    const a2 = far(-35.55, 150.45, 0, 220);
    const b2 = far(-35.56, 150.42, 600e3, 40);
    a2.mk = 1;
    assert.deepEqual(picks(D.makeCourse([J, T, J, N]), [a2, b2]), [1, 1], 'far from Tollgate');
});

test('course: a later mark, nearer in a straight line, is not taken before the boat can have rounded the rest', () => {
    // Sydney Hobart 2026: down the coast, Iron Pot and Hobart are nearer than Tasman Island.
    const marks = [
        {lat: -33.85, lon: 151.26, name: 'Start'},
        {lat: -37.267, lon: 150.103, name: 'Green Cape'},
        {lat: -43.249, lon: 148.005, name: 'Tasman Is'},
        {lat: -43.243, lon: 147.799, name: 'Raoul'},
        {lat: -43.062, lon: 147.411, name: 'Iron Pot'},
        {lat: -42.888, lon: 147.34, name: 'Hobart'}
    ];
    // Tracker fixes every 10 min at 12 kn: to Green Cape, 150 nm on, then 3 h steering 250.
    const rs = [];
    let p = marks[0];
    const go = (cog, n) => {
        for (let i = 0; i < n; i++) {
            rs.push(at(rs.length * 600e3, p.lat, p.lon, cog / DEG, 12));
            p = geo.destination(p, cog, 600 * 12 * KN);
        }
    };
    go(geo.bearing(marks[0], marks[1]), Math.ceil(geo.distance(marks[0], marks[1]) / (2 * NM)) + 1);
    go(geo.bearing(p, marks[2]), 75);
    const turn = rs.length;
    go(250 * DEG, 18);
    const lastR = rs.at(-1);
    const c = D.makeCourse(marks, {startT: 0});
    assert.ok(c.mark(lastR) > 2, 'on its own the report picks a mark past Tasman');
    c.pickSeries(rs);
    assert.equal(c.held(rs[turn - 1]), 2);
    assert.equal(c.held(lastR), 2, 'still sailing for Tasman');

    // The same after a 5 h gap at the end (out of range): it cannot have got there either.
    const q = geo.destination(p, 250 * DEG, 5 * 12 * NM);
    const late = at(lastR.t + 5 * 3600e3, q.lat, q.lon, 250, 12);
    const g = D.makeCourse(marks, {startT: 0});
    g.pickSeries([...rs, late]);
    assert.equal(g.held(late), 2, 'after a gap');

    // Rounding them for real moves on through each.
    const r = D.makeCourse(marks, {startT: 0});
    const all = rs.slice(0, turn);
    p = all.at(-1);
    const legTo = (m) => {
        const cog = geo.bearing(p, m);
        const n = Math.ceil(geo.distance(p, m) / (2 * NM));
        for (let i = 1; i <= n; i++) {
            const x = geo.destination(p, cog, i * 2 * NM);
            all.push(at(all.length * 600e3, x.lat, x.lon, cog / DEG, 12));
        }
        p = all.at(-1);
    };
    legTo(geo.destination(marks[2], 170 * DEG, NM));
    legTo(geo.destination(marks[3], 180 * DEG, NM));
    legTo(marks[4]);
    legTo(marks[5]);
    r.pickSeries(all);
    assert.equal(r.held(all.at(-1)), 5, all.map((x) => r.held(x)).join(''));

    // The webapp has only a window, and cannot know how far the boat has sailed: it follows
    // the plugin's mark on every report, not only the first.
    const win = rs.slice(-15).map((x) => ({...x, t: x.t + 1000 * 3600e3, mk: 2}));
    const w = D.makeCourse(marks, {startT: 0});
    w.pickSeries(win);
    assert.deepEqual([...new Set(win.map((x) => w.held(x)))], [2]);
    win[10].mk = 3;
    w.pickSeries(win);
    assert.equal(w.held(win[10]), 3);
    assert.equal(w.held(win[11]), 2);
});

test('course: a mark whose line is crossed far offshore is not next again when steering in', () => {
    // Min River, Sydney Hobart 2026: 120 nm off Green Cape, past its line, then steering 200
    // to 250, Green Cape was the nearest mark ahead again and the VMC negative.
    const marks = [
        {lat: -33.85, lon: 151.26, name: 'Start'},
        {lat: -37.267, lon: 150.103, name: 'Green Cape'},
        {lat: -43.249, lon: 148.005, name: 'Tasman Is'},
        {lat: -42.888, lon: 147.34, name: 'Hobart'}
    ];
    const rs = [];
    let p = marks[0];
    const go = (cog, n) => {
        for (let i = 0; i < n; i++) {
            rs.push(at(rs.length * 600e3, p.lat, p.lon, cog, 7));
            p = geo.destination(p, cog * DEG, 600 * 7 * KN);
        }
    };
    go(165, 215); // offshore, to about 38 S
    const c = D.makeCourse(marks, {startT: 0});
    c.pickSeries(rs);
    assert.equal(c.held(rs.at(-1)), 2, 'past the line: Tasman');
    const n = rs.length;
    go(250, 24);
    const c2 = D.makeCourse(marks, {startT: 0});
    c2.pickSeries(rs);
    assert.deepEqual([...new Set(rs.slice(n).map((r) => c2.held(r)))], [2], 'still Tasman');
});

test('course: a next mark set by hand holds from its time until rounded, then marks are automatic', () => {
    // North up a line of marks 60 nm apart, sailing 90 off it so nothing is rounded.
    const m = (lat, name) => ({lat, lon: 151, name});
    const marks = [m(-36, 'S'), m(-35, 'A'), m(-34, 'B'), m(-33, 'C')];
    const mk = () => D.makeCourse(marks);
    const rs = [];
    for (let i = 0; i < 40; i++) rs.push(at(i * 600e3, -35.5 + i * 0.02, 151.01, 0, 7.2));
    const held = (c) => rs.map((r) => c.held(r)).join('');
    const auto = mk();
    auto.pickSeries(rs);
    assert.equal(auto.held(rs[0]), 1);
    assert.equal(auto.held(rs[39]), 2, 'rounded A on the way');

    // Set to C from report 5: before it nothing changes; it holds although every report's own
    // pick is another mark for hours, and past A's gate.
    const c = mk();
    c.pickSeries(rs, {k: 3, t: rs[5].t});
    assert.equal(held(c), '1'.repeat(5) + '3'.repeat(35));
    assert.ok(!c.manual(rs[4]) && c.manual(rs[5]) && c.manual(rs[39]));

    // Set back to S from report 5 (north of it, sailing away): kept too.
    const b = mk();
    b.pickSeries(rs, {k: 0, t: rs[5].t});
    assert.equal(b.held(rs[39]), 0);

    // Set to A: rounding it goes on to B, automatic again.
    const a = mk();
    a.pickSeries(rs, {k: 1, t: rs[5].t});
    assert.equal(a.held(rs[39]), 2);
    assert.ok(a.manual(rs[5]) && !a.manual(rs[39]), 'spent once rounded');

    // A track that begins long after it was set: it may have been rounded, so not applied.
    const l = mk();
    l.pickSeries(rs, {k: 3, t: rs[0].t - 3600e3});
    assert.equal(l.held(rs[0]), 1);
    // The webapp: the plugin's marks (mk) win but at the report it is set from.
    const w = mk();
    const win = rs.map((r) => ({...r, mk: 1}));
    w.pickSeries(win, {k: 3, t: win[38].t});
    assert.deepEqual(
        [37, 38].map((i) => w.held(win[i])),
        [1, 3]
    );
    // One report at a time, as our live position.
    const live = {...rs[39], t: rs[39].t + 1000};
    a.pickAfter(live, rs[39], {k: 0, t: live.t});
    assert.ok(a.held(live) === 0 && a.manual(live));

    // Not found marks are skipped in the course: a list index is mapped.
    const list = [{found: true}, {found: false}, {found: true}];
    assert.deepEqual(
        [0, 1, 2, 3].map((i) => D.foundIndex(list, i)),
        [0, null, 1, null]
    );
});

test('course gates: a wide pass of a mark keeps VMG and switches once; drifting back unpasses it', () => {
    // North to F, then on to N bearing a little left (like Fingal then North Head reversed):
    // the widest angle between the legs is about 200 degrees.
    const S = {lat: -34.0, lon: 152.0, name: 'S'};
    const F = {lat: -33.0, lon: 152.0, name: 'F'};
    const N = {lat: -32.0, lon: 151.8, name: 'N'};
    const c = D.makeCourse([S, F, N]);
    const g = c.gates[1];
    assert.ok(!g.full && g.inner === 1852 && g.before !== 0, 'a pass mark: outer half, 1 nm inner');
    // Sailing north at 6 kn, 0.9 nm east of F (the outside of the turn), 30 s apart.
    const east = 0.9 * NM;
    const rs = [];
    for (let i = 0; i <= 120; i++) {
        const q = geo.destination(geo.destination(F, Math.PI / 2, east), 0, (i - 60) * 30 * 6 * KN);
        rs.push(at(i * 30e3, q.lat, q.lon, 0, 6));
    }
    c.pickSeries(rs);
    const marks = rs.map((r) => c.mark(r));
    const switches = marks.filter((k, i) => i > 0 && k !== marks[i - 1]).length;
    assert.equal(switches, 1, `one switch: ${marks.join('')}`);
    assert.equal(marks[0], 1);
    assert.equal(marks.at(-1), 2);
    const ctx = {frame: 'course', wp: c, staleMs: 1800e3};
    const vmgs = rs.slice(1).map((r, j) => D.vmgAbs(rs, j + 1, ctx) / KN);
    assert.ok(Math.min(...vmgs) > 5, `no dip passing F: min ${Math.min(...vmgs).toFixed(2)} kn`);

    // Drifting back south over F's gate, slowly: back to F.
    const past = rs.at(-1);
    const back = [past, at(past.t + 3600e3, F.lat - 0.02, F.lon + 0.0175, 180, 0.3)];
    const c2 = D.makeCourse([S, F, N]);
    c2.pickSeries([...rs, back[1]]);
    assert.equal(c2.mark(back[1]), 1, 'drifted back over the gate');
});

test('course gates: a chord cutting inside a turning mark, a first fix over the start line, a first pick past a gate', () => {
    // Out and back: S, T (turn), S.
    const S = {lat: -34.0, lon: 151.0, name: 'S'};
    const T = {lat: -33.0, lon: 151.0, name: 'T'};
    const E = {lat: -34.0, lon: 151.01, name: 'E'};
    const c = D.makeCourse([S, T, E]);
    assert.equal(c.gates[1].before, 0, 'legs together: either way round');
    assert.equal(c.gates[1].inner, 0, 'no inner half along the legs');
    // Tracker fixes 10 min apart either side of T, the chord 0.3 nm inside it (south).
    const a = at(0, T.lat - 0.005, T.lon - 0.012, 0, 7);
    const b = at(600e3, T.lat - 0.005, T.lon + 0.012, 180, 7);
    c.pickSeries([at(-600e3, T.lat - 0.1, T.lon - 0.01, 0, 7), a, b]);
    assert.equal(c.mark(b), 2, 'rounded: its own pick agrees');
    // Tacking up the leg across the same inner line: not a rounding.
    const c2 = D.makeCourse([S, T, E]);
    const t1 = at(0, T.lat - 0.02, T.lon - 0.005, 45, 7);
    const t2 = at(600e3, T.lat - 0.01, T.lon + 0.005, 315, 7);
    c2.pickSeries([at(-600e3, T.lat - 0.1, T.lon, 0, 7), t1, t2]);
    assert.equal(c2.mark(t2), 1, 'still heading for T');

    // The first fix after the gun already over the start line: on at the next fix near it.
    const A = {lat: -33.5, lon: 151.0, name: 'A'};
    const startT = 0;
    const c3 = D.makeCourse([S, A, T], {startT});
    const f1 = at(5 * 60e3, S.lat + 0.01, S.lon, 0, 7);
    const f2 = at(15 * 60e3, S.lat + 0.03, S.lon, 0, 7);
    c3.pickSeries([at(-60e3, S.lat - 0.002, S.lon, 0, 3), f1, f2]);
    assert.equal(c3.mark(f2), 1, 'sailing for A');

    // A first pick with no history, already beyond a mark's gate on the outside of the turn
    // (passed it wide) though it is the nearest mark ahead: the next.
    const P = {lat: -33.0, lon: 151.0, name: 'P'};
    const Q = {lat: -32.9, lon: 150.9, name: 'Q'};
    const c4 = D.makeCourse([{lat: -34, lon: 151, name: 'O'}, P, Q]);
    const w = at(0, P.lat + 0.03, P.lon + 0.05, 315, 7); // NE of P, heading NW for Q
    c4.pickSeries([w]);
    assert.equal(c4.mark(w), 2);
});

test('course: the finish is never left once reached from the leg before it', () => {
    const A = {lat: -33.0, lon: 151.5, name: 'A'};
    const F = {lat: -33.84, lon: 151.27, name: 'Finish'};
    const S = {lat: -33.864, lon: 151.245, name: 'Start'}; // just past the finish
    const c = D.makeCourse([S, A, F]);
    // Toward A, round it, south to the finish, then on past it into the harbour.
    const p = (t, lat, lon, cog) => at(t * 60e3, lat, lon, cog, 6);
    const rs = [
        p(0, -33.1, 151.45, 30),
        p(10, -33.0, 151.5, 200),
        p(200, -33.82, 151.28, 200),
        p(205, -33.85, 151.26, 220),
        p(215, -33.87, 151.23, 230),
        p(300, -33.86, 151.24, 230)
    ];
    assert.equal(c.mark(rs[4]), 0, 'on its own, past the finish picks the start');
    c.pickSeries(rs);
    assert.deepEqual(
        rs.map((r) => c.mark(r)),
        [1, 2, 2, 2, 2, 2]
    );
    assert.deepEqual(
        rs.map((r) => c.finished(r)),
        [false, false, false, true, true, true]
    );
    // Over the finish line (through F, across the leg from A) between 200 and 205 min,
    // where the track crosses it.
    const toward = (p) => geo.distance(F, p) * Math.cos(geo.bearing(F, p) - geo.bearing(F, A));
    const [sa, sb] = [toward(rs[2]), toward(rs[3])];
    assert.ok(sa > 0 && sb < 0, 'either side of the line');
    near(c.finishT(rs[5]), rs[2].t + (5 * 60e3 * sa) / (sa - sb), 1, 'finish time');
    assert.equal(D.dtg(rs[5], c), 0, 'nothing left to sail');
    assert.equal(D.btw(rs[5], c), null, 'no bearing to a mark once finished');

    // A tracker stops at the line: within half a mile, sailing for it, is finished.
    const c2 = D.makeCourse([S, A, F]);
    const near1 = p(203, -33.835, 151.274, 210); // about 0.35 nm short, sailing for it
    c2.pickSeries([rs[0], rs[1], rs[2], near1]);
    assert.ok(c2.finished(near1));
    assert.ok(c2.finishT(near1) > near1.t && c2.finishT(near1) < near1.t + 10 * 60e3);

    // The plugin's finish time applied to a series the webapp holds (setFinished).
    const c3 = D.makeCourse([S, A, F]);
    const late = rs.slice(4); // both past the finish
    c3.pickSeries(late);
    assert.equal(c3.mark(late[0]), 0, 'without its finish in the window: the start again');
    c3.setFinished(late, c.finishT(rs[5]));
    assert.deepEqual(
        late.map((r) => [c3.mark(r), c3.finished(r)]),
        [
            [2, true],
            [2, true]
        ]
    );
});

test('upDir per frame', () => {
    const us = at(0, 0, 0, 45);
    assert.equal(D.upDir('north', us, WP), 0);
    near(D.upDir('cog', us, WP), 45 * DEG, 1e-12, 'cog is our COG');
    near(D.upDir('waypoint', us, WP), 0, 1e-12, 'waypoint due north');
    near(D.upDir('waypoint', us, {lat: 0, lon: 1}), Math.PI / 2, 1e-12, 'waypoint due east');
    assert.equal(D.upDir('wind', us, WP), null);
    assert.equal(D.upDir('cog', null, WP), null);
});

test('VMC from the boat own previous report, ignoring long gaps', () => {
    const r = [at(0, 0, 0), at(1800e3, north(3), 0)];
    near(D.vmgAbs(r, 1, ctxOf('waypoint', [])) / KN, 6, 0.01, '3 nm closer in 30 min');
    near(D.vmgAbs(r, 0, ctxOf('waypoint', [])) / KN, 6, 1e-6, 'no previous report: instant');
    const slow = [at(0, 0, 0), at(1800e3, north(3), 0, 60, 4)];
    near(D.vmgAbs(slow, 1, ctxOf('waypoint', [], {staleMs: 1800e3 - 1})) / KN, 2, 1e-3, 'gap over stale: instant');
    near(D.vmc(r[1], at(3600e3, 0, 0), WP, 1e9) / KN, -6, 0.01, 'opening is negative');
});

test('VMG for North and COG frames', () => {
    const s = [at(1000, 0, 0, 60, 10)];
    near(D.vmgAbs(s, 0, ctxOf('north', [])) / KN, 5, 1e-9, 'SOG cos COG');
    const us = [at(1000, 0, 0.01, 90, 8)];
    near(D.vmgAbs(s, 0, ctxOf('cog', us)) / KN, 10 * Math.cos(30 * DEG), 1e-9, 'projected on our COG');
    assert.equal(D.vmgAbs(s, 0, ctxOf('cog', [])), null, 'no own state at their time');
    assert.equal(D.vmgAbs(s, 0, ctxOf('cog', [at(1000 - 11e3, 0, 0)])), null, 'own state too old');
});

test('relative VMG is theirs minus ours over the same interval', () => {
    // They close 3 nm in 30 min, we close 2 nm over the same interval.
    const r = [at(0, 0, 0), at(1800e3, north(3), 0)];
    const us = [at(0, 0, 0), at(900e3, north(0.5), 0), at(1800e3, north(2), 0)];
    near(D.vmgToward(r, 1, ctxOf('waypoint', us), 'rel') / KN, 2, 0.02, '+ = they gain');
    near(D.vmgToward(r, 1, ctxOf('waypoint', us), 'abs') / KN, 6, 0.02, 'absolute');
    // Course frame: ours is our SOG.
    const s = [at(5000, 0, 0, 0, 7)];
    near(D.vmgToward(s, 0, ctxOf('cog', [at(5000, 0, 0, 0, 9)]), 'rel') / KN, -2, 1e-9, 'slower than us');
});

test('relative performance: TCF corrected, SOG with North up, VMG toward Up otherwise (worked values)', () => {
    // North up: their 8 kn SOG x 1.0 / 1.25 = 6.4 kn against our 6 kn, whatever the COGs.
    const s = [at(1000, 0, 0, 120, 8)];
    const us = [at(1000, 0, 0.01, 0, 6)];
    near(D.relPerf(s, 0, ctxOf('north', us), 1 / 1.25) / KN, 0.4, 1e-9, 'north: corrected SOG');
    near(D.relPerf(s, 0, ctxOf('north', us), 1) / KN, 2, 1e-9, 'north: TCF 1');
    assert.equal(D.relPerf(s, 0, ctxOf('north', []), 1), null, 'north: no own state');
    // COG up (our COG 0): theirs 8 cos 120 = -4 kn, x 1.1 = -4.4, less our 6 = -10.4.
    near(D.relPerf(s, 0, ctxOf('cog', us), 1.1) / KN, -10.4, 1e-9, 'cog: along our COG');
    // Waypoint: they close 3 nm in 30 min (6 kn) x 0.9 = 5.4 against our 4 kn: +1.4.
    const r = [at(0, 0, 0), at(1800e3, north(3), 0)];
    const us2 = [at(0, 0, 0), at(900e3, north(0.5), 0), at(1800e3, north(2), 0)];
    near(D.relPerf(r, 1, ctxOf('waypoint', us2), 0.9) / KN, 1.4, 0.02, 'waypoint: corrected VMC');
    // Upwind (TWD 0): they beat at 45 deg, 8 kn: 5.657 kn x 1 against our 6 cos 45 = 4.243.
    const w = (u) => ({...u, twdRad: 0});
    const wus = [w(at(0, 0, 0, 45, 6)), w(at(60e3, north(0.1), 0, 45, 6))];
    near(D.relPerf([at(60e3, 0, 0, 315, 8)], 0, ctxOf('upwind', wus), 1) / KN, 2 * Math.cos(45 * DEG), 1e-9, 'upwind');
    assert.equal(D.relPerf([at(60e3, 0, 0, 315, 8)], 0, ctxOf('upwind', us), 1), null, 'no wind, no value');
    assert.equal(D.relPerf(s, 0, ctxOf('north', us), NaN), null, 'no ratio');
});

test('relative performance now: their latest report against our latest state, however much newer', () => {
    // North up: 8 kn 20 min ago against our 6 kn then and 9 kn now.
    const s = [at(0, 0, 0, 60, 8)];
    const us = [at(0, 0, 0.01, 0, 6), at(1200e3, north(2), 0.01, 90, 9)];
    near(D.relPerf(s, 0, ctxOf('north', us), 1) / KN, 2, 1e-9, 'then');
    near(D.relPerfNow(s, 0, us, 1, ctxOf('north', us), 1) / KN, -1, 1e-9, 'now');
    near(D.relPerfNow(s, 0, us, 1, ctxOf('north', us), 0.5) / KN, -5, 1e-9, 'corrected');
    // COG up: both along our COG now (90): 8 cos 30 less our 9.
    near(D.relPerfNow(s, 0, us, 1, ctxOf('cog', us), 1) / KN, 8 * Math.cos(30 * DEG) - 9, 1e-9, 'cog');
    // Waypoint: their 6 kn VMC since their previous report against ours in our last minutes.
    const r = [at(0, 0, 0), at(1800e3, north(3), 0)];
    const us2 = [at(1800e3, north(2), 0), at(3000e3, north(3), 0), at(3600e3, north(4.5), 0)];
    near(D.relPerfNow(r, 1, us2, 2, ctxOf('waypoint', us2), 1) / KN, 6 - 9, 0.02, 'waypoint');
    // Upwind: the wind we have now.
    const w = [
        {...us[0], twdRad: 0},
        {...us[1], cogRad: 0, twdRad: 60 * DEG}
    ];
    near(D.relPerfNow(s, 0, w, 1, ctxOf('upwind', w), 1) / KN, 8 - 9 * Math.cos(60 * DEG), 1e-9, 'upwind');
    assert.equal(D.relPerfNow(s, 0, us, -1, ctxOf('north', us), 1), null, 'no state of ours');
    assert.equal(D.relPerfNow(s, 0, us, 1, ctxOf('upwind', us), 1), null, 'no wind');
    assert.equal(D.relPerfNow(s, 0, us, 1, ctxOf('north', us), NaN), null, 'no ratio');
});

test('relative performance averaged over the period: time weighted, gaps left out (worked values)', () => {
    // North up, we sail 6 kn throughout; they sail 7, 7, 8, 9 kn at 0, 60, 120, 180 s.
    const us = [0, 60e3, 120e3, 180e3].map((t) => at(t, 0, 0.01, 0, 6));
    const s = [at(0, 0, 0, 0, 7), at(60e3, 0, 0, 0, 7), at(120e3, 0, 0, 0, 8), at(180e3, 0, 0, 0, 9)];
    const ctx = ctxOf('north', us);
    // 3 minutes: each report covers the minute up to it: (1 + 2 + 3) / 3 = 2 kn.
    near(D.relPerfAvg(s, 3, ctx, 1, 180e3) / KN, 2, 1e-9, 'three minutes');
    // 2 minutes: (2 + 3) / 2 = 2.5 kn.
    near(D.relPerfAvg(s, 3, ctx, 1, 120e3) / KN, 2.5, 1e-9, 'two minutes');
    // 90 s: the minute to 180 s (3 kn) and the 30 s of the minute to 120 s (2 kn): 2.667.
    near(D.relPerfAvg(s, 3, ctx, 1, 90e3) / KN, (3 * 60 + 2 * 30) / 90, 1e-9, 'clipped to the span');
    // Corrected: each of theirs x the ratio, less ours.
    near(D.relPerfAvg(s, 3, ctx, 0.9, 120e3) / KN, (8 * 0.9 - 6 + 9 * 0.9 - 6) / 2, 1e-9, 'corrected');
    // Less than half the span with values: no average.
    assert.equal(D.relPerfAvg(s, 3, ctx, 1, 600e3), null, '3 of 10 minutes');
    near(D.relPerfAvg(s, 3, ctx, 1, 360e3) / KN, 2, 1e-9, 'half is enough');
    // A gap longer than stale adds nothing: with stale 50 s every interval is a gap.
    assert.equal(D.relPerfAvg(s, 3, ctxOf('north', us, {staleMs: 50e3}), 1, 180e3), null, 'all gaps');
    // A dropout: no report from 60 to 180 s (stale 90 s): only the minute to 60 s... none in
    // the 2 minute span, so none; over 4 minutes the minute to 60 s, 1 kn, is not half.
    const g = [s[0], s[1], s[3]];
    assert.equal(D.relPerfAvg(g, 2, ctxOf('north', us, {staleMs: 90e3}), 1, 120e3), null, 'the dropout');
    // Our state missing at a report: that report adds nothing.
    const us2 = us.filter((u) => u.t !== 120e3);
    near(D.relPerfAvg(s, 3, ctxOf('north', us2), 1, 120e3) / KN, 3, 1e-9, 'one without ours');
    assert.equal(D.relPerfAvg(s, 3, ctx, 1, 0), null, 'no span');
});

test('own VMC spans at least a minute of our samples', () => {
    const us = [at(0, 0, 0), at(30e3, north(0.05), 0), at(60e3, north(0.1), 0), at(61e3, north(0.1), 0)];
    near(D.ownVmgAbs(us, 3, ctxOf('waypoint', us)) / KN, 6 * (60 / 61), 0.05, 'from the sample 61 s back');
    near(D.ownVmgAbs(us, 1, ctxOf('waypoint', us)) / KN, 6, 0.01, 'less than a minute of history: instant');
    near(D.ownVmgAbs(us, 0, ctxOf('cog', us)) / KN, 6, 1e-9, 'cog: our SOG');
});

test('lead toward Up: + = they are ahead, in every frame', () => {
    const u = at(0, 0, 0, 90); // we sail east
    const ahead = at(0, north(1), 0.01); // a mile closer to the waypoint, a little east
    near(D.lead(ahead, u, 'waypoint', WP) / NM, 1, 0.01, 'waypoint: DTG ours minus theirs');
    near(D.lead(ahead, u, 'north', WP) / NM, 1, 0.01, 'north: northward displacement');
    const eastNm = geo.displacement(u, ahead).e / NM;
    near(D.lead(ahead, u, 'cog', WP) / NM, eastNm, 1e-9, 'cog: along our COG');
    near(D.lead(u, ahead, 'waypoint', WP) / NM, -1, 0.01, 'behind is negative');
});

test('lead change over a span: + = they gained, interpolated at its start', () => {
    const M = 60e3;
    const reps = [0, 10, 20, 30].map((m) => ({t: m * M, l: m * m}));
    const leadAt = (r) => r.l;
    assert.deepEqual(D.leadChange(reps, 3, leadAt, 20 * M, 15 * M), {d: 800, ms: 20 * M}, 'a report at the start');
    // At 5 min, half way between 0 and 100.
    assert.deepEqual(D.leadChange(reps, 3, leadAt, 25 * M, 15 * M), {d: 850, ms: 25 * M}, 'between two');
    assert.deepEqual(D.leadChange(reps, 2, leadAt, 10 * M, 15 * M), {d: 300, ms: 10 * M}, 'up to an older report');
    assert.deepEqual(D.leadChange(reps, 3, leadAt, 60 * M, 15 * M), {d: 900, ms: 30 * M}, 'a shorter track');
    assert.deepEqual(D.leadChange(reps, 3, leadAt, 25 * M, 5 * M), {d: 800, ms: 20 * M}, 'not across a gap');
    const none = (r) => (r.t === 0 ? null : r.l);
    assert.deepEqual(D.leadChange(reps, 3, none, 25 * M, 15 * M), {d: 800, ms: 20 * M}, 'no lead before');
    assert.equal(D.leadChange(reps, 0, leadAt, 20 * M, 15 * M), null, 'one report');
    assert.equal(
        D.leadChange(reps, 3, () => null, 20 * M, 15 * M),
        null,
        'no lead'
    );
    assert.equal(D.leadChange(reps, -1, leadAt, 20 * M, 15 * M), null, 'no report');
    const lost = reps.map((r) => ({t: r.t, l: -r.l}));
    assert.equal(D.leadChange(lost, 3, leadAt, 20 * M, 15 * M).d, -800, 'they lost');
});

test('lead along a fixed direction: + = ahead along it', () => {
    const u = at(0, 0, 0, 90);
    const there = at(0, north(1), 0.01);
    const dsp = geo.displacement(u, there);
    near(D.leadAlong(there, u, 90 * DEG) / NM, dsp.e / NM, 1e-9, 'east');
    near(D.leadAlong(there, u, 0) / NM, 1, 0.01, 'north');
    near(D.leadAlong(there, u, 180 * DEG) / NM, -1, 0.01, 'south: behind');
    assert.equal(D.leadAlong(there, u, null), null);
    assert.equal(D.leadAlong(there, null, 0), null);
});

test('vector points rotate Up to +y; relative subtracts ours', () => {
    const s = at(0, 0, 0, 90, 10); // east at 10 kn
    let p = D.vectorPoint(s, null, 'abs', 0);
    near(p.x / KN, 10, 1e-9, 'north up: east is +x');
    near(p.y, 0, 1e-9, 'y');
    p = D.vectorPoint(s, null, 'abs', 90 * DEG);
    near(p.x, 0, 1e-9, 'east up: x');
    near(p.y / KN, 10, 1e-9, 'east up: east is +y');
    p = D.vectorPoint(s, at(0, 0, 0, 90, 8), 'rel', 90 * DEG);
    near(p.y / KN, 2, 1e-9, 'relative: 2 kn faster');
    assert.equal(D.vectorPoint(s, null, 'rel', 0), null, 'relative needs our state');
});

test('TCF row: Should from elapsed time and the smoothed VMG at their report time', () => {
    const startT = 0;
    const T = 6 * 3600e3;
    // Both sail north at 6 kn toward WP; one sample a minute over the last 20 min.
    const track = (aheadNm) => {
        const r = [];
        for (let k = 20; k >= 0; k--) r.push(at(T - k * 60e3, north(10 + aheadNm - (6 * k) / 60), 0));
        return r;
    };
    const us = track(0);
    const series = track(2); // 2 nm ahead
    const s = series[series.length - 1];
    const u = us[us.length - 1];
    const row = (o) =>
        D.tcfRow({
            s,
            u,
            series,
            usSeries: us,
            frame: 'waypoint',
            wp: WP,
            startT,
            tcfUs: 1,
            tcfBoat: 1.1,
            vmgMs: 600e3,
            maxGapMs: 1800e3,
            ...o
        });
    const r = row({});
    near(r.should / NM, 3.6, 0.01, 'Should: 36 min at our 6 kn');
    near(r.actual / NM, 2, 0.01, 'Actual');
    near(r.net / NM, 2 - 3.6, 0.02, 'Net: - it is losing to us on handicap');
    near(row({tcfUs: 1.1, tcfBoat: 1}).should / NM, -3.6, 0.01, 'we owe it: at its 6 kn');
    assert.equal(row({startT: null}).reason, 'no start time');
    assert.equal(row({startT: T + 1}).reason, 'before start');
    assert.equal(row({wp: null}).reason, 'no waypoint');
    near(row({usSeries: [u]}).should / NM, 3.6, 0.01, 'one sample of ours: instant VMG');
    assert.equal(row({usSeries: []}).reason, 'no VMG (ours)');
    assert.equal(row({tcfUs: 1.1, tcfBoat: 1, series: [{...s, cogRad: null}]}).reason, 'no VMG (theirs)');
    assert.equal(row({tcfBoat: 1, usSeries: []}).should, 0, 'equal TCF needs no VMG');
    assert.equal(row({s: null}).net, null);
});

test('TCF row after a finish: the racer has a time left to be level; Net flat while it holds its VMG (worked values)', () => {
    const H = 3600e3;
    const S = {lat: 0, lon: 0, name: 'S'};
    const F = {lat: north(30), lon: 0, name: 'F'};
    // A boat sailing north at 6 kn from 30 - d0 nm at time 0 (minute samples from t0 to t1),
    // stopped at F after it gets there.
    const sail = (behindNm, t0, t1) => {
        const r = [];
        for (let t = t0; t <= t1; t += 60e3) {
            const nmGone = (6 * t) / H - behindNm;
            r.push(nmGone >= 30 ? at(t, F.lat, 0, 0, 0) : at(t, north(nmGone), 0, 0, 6));
        }
        return r;
    };
    // We finish at 5 h (30 nm at 6 kn); they are 3.2 nm behind, 2 nm to go at 5.2 h.
    const c = D.makeCourse([S, F], {startT: 0});
    const us = sail(0, 4.5 * H, 6 * H);
    const them = sail(3.2, 4.5 * H, 6 * H);
    c.pickSeries(us);
    c.pickSeries(them);
    c.setFinished(us, 5 * H);
    const theirFin = ((30 + 3.2) / 6) * H;
    c.setFinished(them, theirFin);
    const row = (t, o = {}) => {
        const k = them.findIndex((r) => r.t === t);
        return D.tcfRow({
            s: them[k],
            u: us[us.findIndex((r) => r.t === t)],
            series: them,
            usSeries: us,
            frame: 'course',
            wp: c,
            startT: 0,
            tcfUs: 1,
            tcfBoat: 0.9,
            vmgMs: 600e3,
            maxGapMs: 1800e3,
            ...o
        });
    };
    // Level if they finish by 5 / 0.9 h: at 5.2 h, 0.356 h left at 6 kn is 2.133 nm; they have 2.
    let r = row(5.2 * H);
    near(r.actual / NM, -2, 0.01, 'Actual: their DTF behind');
    near(r.should / NM, -6 * (5 / 0.9 - 5.2), 0.01, 'Should: what they sail in the time left');
    near(r.net / NM, 6 * (5 / 0.9 - 5.2) - 2, 0.02, 'Net: + they beat us');
    const net0 = r.net;
    r = row(5.4 * H);
    near(r.net, net0, 0.02 * NM, 'flat while they hold 6 kn');
    // Both finished: the result, at their VMG.
    r = row(5.9 * H);
    assert.equal(r.actual, null, 'no lead between two finished boats');
    near(r.net, net0, 0.02 * NM, 'the result: as it was');
    near(r.net / NM, 6 * (5 / 0.9 - theirFin / H), 0.01, 'their margin at their finish');

    // The other way round: they finished first, we are racing.
    const c2 = D.makeCourse([S, F], {startT: 0});
    const us2 = sail(3.2, 4.5 * H, 6 * H);
    const them2 = sail(0, 4.5 * H, 6 * H);
    c2.pickSeries(us2);
    c2.pickSeries(them2);
    c2.setFinished(them2, 5 * H);
    const k2 = them2.findIndex((x) => x.t === 5.2 * H);
    const r2 = D.tcfRow({
        s: them2[k2],
        u: us2[k2],
        series: them2,
        usSeries: us2,
        frame: 'course',
        wp: c2,
        startT: 0,
        tcfUs: 0.9,
        tcfBoat: 1,
        vmgMs: 600e3,
        maxGapMs: 1800e3
    });
    near(r2.actual / NM, 2, 0.01, 'Actual: our DTF');
    near(r2.should / NM, 6 * (5 / 0.9 - 5.2), 0.01, 'Should: what we sail in our time left');
    near(r2.net / NM, 2 - 6 * (5 / 0.9 - 5.2), 0.02, 'Net: - we beat them');
});

test('stateAt and indexAtOrBefore', () => {
    const s = [{t: 10}, {t: 20}, {t: 30}];
    assert.equal(D.indexAtOrBefore(s, 5), -1);
    assert.equal(D.indexAtOrBefore(s, 20), 1);
    assert.equal(D.indexAtOrBefore(s, 29), 1);
    assert.equal(D.stateAt(s, 29, 9).t, 20);
    assert.equal(D.stateAt(s, 29, 8), null);
});

test('ageFrac and niceStep', () => {
    assert.equal(D.ageFrac(100, 100, 50), 1);
    assert.equal(D.ageFrac(50, 100, 50), 0);
    assert.equal(D.ageFrac(75, 100, 50), 0.5);
    assert.equal(D.niceStep(9), 2);
    assert.equal(D.niceStep(0.9), 0.2);
    assert.equal(D.niceStep(1.4, 10), 0.1, 'about 10: 0.14 rounds to 0.1');
    assert.equal(D.niceStep(3, 10), 0.2, 'about 10: 0.3 rounds to 0.2');
    assert.equal(D.niceStep(30), 10);
});

test('Upwind and Downwind: along our smoothed TWD at their report time (worked values)', () => {
    // Wind from the north (TWD 0). We sail NE at 6 kn; they beat on port at 45 deg, then run.
    const w = (u, twdDeg) => ({...u, twdRad: twdDeg == null ? null : twdDeg * DEG});
    const us = [w(at(0, 0, 0, 45, 6), 0), w(at(60e3, north(0.1), 0, 45, 6), 0)];
    const beat = at(60e3, 0, 0, 315, 8);
    const run = at(60e3, 0, 0, 180, 8);
    const ctx = (frame) => ctxOf(frame, us);
    near(D.vmgAbs([beat], 0, ctx('upwind')) / KN, 8 * Math.cos(45 * DEG), 1e-9, 'beat: 8 kn x cos 45 upwind');
    near(D.vmgAbs([run], 0, ctx('upwind')) / KN, -8, 1e-9, 'run: going away from the wind');
    near(D.vmgAbs([run], 0, ctx('downwind')) / KN, 8, 1e-9, 'run: + downwind');
    near(D.ourVmgFor([beat], 0, ctx('upwind')) / KN, 6 * Math.cos(45 * DEG), 1e-9, 'ours at their time');
    near(D.ownVmgAbs(us, 1, ctx('downwind')) / KN, -6 * Math.cos(45 * DEG), 1e-9, 'our own, downwind');
    near(D.upDir('upwind', us[1], WP), 0, 1e-12, 'Up = into the wind');
    near(D.upDir('downwind', us[1], WP), Math.PI, 1e-12, 'Up = away from it');

    // Lead: a boat 1 nm north (upwind) and a little east of us.
    const u = us[1];
    const ahead = at(60e3, north(1.1), 0.01);
    const d = geo.displacement(u, ahead);
    near(D.lead(ahead, u, 'upwind', WP), d.n, 1e-6, 'upwind: displacement into the wind');
    near(D.lead(ahead, u, 'downwind', WP), -d.n, 1e-6, 'downwind: the same boat is behind');

    // The wind at their report time, not now: a 90 deg shift since then does not count.
    const shifted = [...us, w(at(120e3, north(0.2), 0, 45, 6), 90)];
    near(D.vmgAbs([beat], 0, ctxOf('upwind', shifted)) / KN, 8 * Math.cos(45 * DEG), 1e-9, 'TWD at 60 s');
});

test('Upwind and Downwind without wind: nothing, never a guess', () => {
    const us = [{...at(0, 0, 0, 45, 6), twdRad: null}];
    const b = at(0, north(1), 0, 0, 6);
    assert.equal(D.upDir('upwind', us[0], WP), null);
    assert.equal(D.vmgAbs([b], 0, ctxOf('downwind', us)), null);
    assert.equal(D.ourVmgFor([b], 0, ctxOf('upwind', us)), null);
    assert.equal(D.ownVmgAbs(us, 0, ctxOf('upwind', us)), null);
    assert.equal(D.lead(b, us[0], 'upwind', WP), null);
    assert.equal(D.frameDir('upwind', null), null);
});

test('sailedStep: distance sailed since the start (worked values)', () => {
    const MIN = 60e3;
    // Due north at 6 kn: 0.1 nm a minute. The start at 10 min, between the 9 and 11 min fixes.
    const walk = (rs, startT) => {
        const w = {};
        return rs.map((r) => D.sailedStep(w, r, startT));
    };
    const fix = (min, nm) => at(min * MIN, north(nm), 0);
    let sd = walk([fix(0, 0), fix(9, 0.9), fix(11, 1.1), fix(20, 2.0), fix(30, 3.0)], 10 * MIN);
    near(sd[0], 0, 0, 'before the start');
    near(sd[1], 0, 0, 'still before');
    near(sd[2] / NM, 0.1, 1e-4, 'only the half of the leg after the start');
    near(sd[3] / NM, 1.0, 1e-4, '9 minutes on');
    near(sd[4] / NM, 2.0, 1e-4, 'and 10 more');
    assert.equal(D.sailedStep({}, fix(0, 0), null), null, 'no start: unknown');
    // Our 1 s samples zig-zagging 5 m either side of a straight course: counted every 9 min,
    // so the jitter does not add up (all 600 10 m legs would add 6 km); between counted
    // points, the straight line from the last one.
    const rs = [];
    for (let s = 0; s <= 600; s++) {
        const p = at(s * 1000, north((s / 3600) * 6), 0);
        p.lon = ((s % 2 ? 5 : -5) / (geo.EARTH_RADIUS_M * DEG)) * 1;
        rs.push(p);
    }
    sd = walk(rs, 0);
    near(sd.at(-1) / NM, 1.0, 0.005, '10 minutes at 6 kn, jitter and all');
    // Tacking through 90 degrees every 3 minutes, 0.3 nm a tack, toward the north: over
    // 18 minutes the boat sails 1.8 nm but the 9 minute legs measure its progress, the route.
    const zz = [];
    for (let m = 0; m <= 18; m += 3) {
        const k = m / 3;
        const p = at(m * MIN, north((k * 0.3) / Math.SQRT2), 0);
        p.lon = k % 2 ? (0.3 / Math.SQRT2) * (NM / (geo.EARTH_RADIUS_M * DEG)) : 0;
        zz.push(p);
    }
    const z = walk(zz, 0);
    const legs = (a, b) => geo.distance(zz[a], zz[b]);
    near(z.at(-1), legs(0, 3) + legs(3, 6), 1e-6, 'two 9 minute legs');
    assert.ok(z.at(-1) < 0.8 * 1.8 * NM, `not the 1.8 nm of tacks: ${z.at(-1) / NM}`);
    assert.ok(
        sd.every((v, i) => !i || v >= sd[i - 1] - 15),
        'never far back'
    );
    // A fix with no position keeps the distance so far; a repeat time adds nothing.
    const w = {};
    D.sailedStep(w, fix(0, 0), 0);
    const one = D.sailedStep(w, fix(10, 1), 0);
    assert.equal(D.sailedStep(w, {t: 12 * MIN, lat: null, lon: 0}, 0), one);
    assert.equal(D.sailedStep(w, fix(10, 2), 0), one);
});
