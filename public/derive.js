/*
 * Derivations (wiki section 3), shared by the webapp (global DERIVE) and the unit tests.
 * Pure functions, SI throughout: positions {lat, lon} in degrees, angles in radians
 * true, speeds in m/s, distances in metres, times in epoch ms.
 *
 * A report or own sample is {t, lat, lon, cogRad, sogMs}. Series are arrays sorted by t.
 * Every comparison with us uses our state at the other boat's report time (section 2.2).
 *
 * Sign convention (wiki section 8): positive always means the other boat is doing
 * better than us, so in Relative mode and for the lead, negative is good for us.
 *
 * Distances to the waypoint all use the waypoint in use now. Comparing two positions
 * with the same mark stays consistent after a mark rounding; only the absolute DTG of
 * old reports refers to a mark they were not yet sailing to.
 */

(function (root) {
    'use strict';
    const G = typeof module !== 'undefined' && module.exports ? require('./geo.js') : root.GEO;

    // Our own VMC (Waypoint frame) is measured over at least this long, so the 1 Hz
    // position jitter of our own samples doesn't swamp it.
    const OWN_VMC_MIN_MS = 60e3;

    const fin = (v) => typeof v === 'number' && Number.isFinite(v);

    /** Distance (m) from point m to the segment a-b (local flat approximation, fine over tens of nm). */
    function segDist(m, a, b) {
        const k = Math.cos((a.lat * Math.PI) / 180);
        const x = (p) => (p.lon - a.lon) * k * 111195;
        const y = (p) => (p.lat - a.lat) * 111195;
        const bx = x(b);
        const by = y(b);
        const mx = x(m);
        const my = y(m);
        const l2 = bx * bx + by * by;
        const f = l2 > 0 ? Math.max(0, Math.min(1, (mx * bx + my * by) / l2)) : 0;
        return Math.hypot(mx - f * bx, my - f * by);
    }

    // A leg is a boat's leg while its COG is within this of the leg's heading: wide enough
    // for beating (tacks some 45 to 60 degrees off) and current, narrow enough to tell an
    // out-and-back's outbound and return legs apart (about 170 degrees off).
    const LEG_MAX_OFF = (100 * Math.PI) / 180;
    const SAME_M = 1; // a repeated mark: distances equal within this
    // The held next mark changes only where the boat could have reached it since its previous
    // report (at up to about 49 kn, plus a mile), or after disagreeing with it this long.
    const REACH_RATE_MS = 25;
    // Each mark's gate (decided 2026-12-06): the half of it inside the turn reaches this far
    // from the mark (a wrong-side pass, a fix that cuts the corner); at a sharp turn it lies
    // between the legs, where a longer one would count a tack as a rounding.
    const GATE_INNER_M = 1852;
    // Straight on within this (the two legs' unit vectors summing to less): the gate is a
    // full line across the course.
    const GATE_STRAIGHT = 0.1;
    // Legs closer than this (an out-and-back's turning mark): the inner half lies along them,
    // so the gate is the outer half alone.
    const GATE_INNER_MIN = (60 * Math.PI) / 180;
    // Legs closer than this: which way the boat goes round is unknown, so a crossing of the
    // outer half either way passes it.
    const GATE_SIDED_MIN = (20 * Math.PI) / 180;
    // A crossing inside the turn beyond the inner half, but within this of the mark, still
    // passes it when the boat's own pick is already the mark after (or, back, the one
    // before): two fixes either side of a rounding join by a chord that cuts inside the mark
    // (Tollgate: 90 m inside at 60 s; more with trackers' 10 minutes).
    const GATE_ASSIST_M = 2 * 1852;
    // Forward only, a mark this close to the track between two reports may have been passed
    // unseen by its gate (a first fix already over the start line, a short gap at a mark):
    // the boat's own pick of a later mark is taken (decided 2026-12-06, kept from the rule
    // the gates replaced; backward needs the gate, so a wide pass no longer flickers).
    const ROUND_M = 3 * 1852;
    // Over a gap longer than this a boat may have rounded marks unseen: its own pick is
    // taken where it could have sailed there (REACH_RATE_MS).
    const LONG_GAP_MS = 30 * 60e3;
    // Below this SOG a report's COG says nothing: it does not change the held mark.
    const PICK_MIN_SOG_MS = 0.5;
    const REACH_SLACK_M = 1852;
    // A later mark is taken on a boat's own pick only once it has sailed this share of the way
    // round every mark before it and on to where it is (decided 2026-12-28): the marks round
    // Tasman Island are nearer in a straight line from up the coast than the island itself
    // (Hobart 2026: four boats on Hobart, 156 to 218 nm short of Tasman).
    const SAILED_SHARE = 0.9;
    // Over a long gap the distance sailed unseen: up to this much faster than its known SOG.
    const GAP_SOG_FACTOR = 1.5;
    const ESCAPE_MS = 5 * 60e3; // while the held mark is only the first report's pick
    // Once a later report has agreed with the held mark, disagreeing must last this long,
    // over this many reports (a tracker boat's 20 minute tack is two or three fixes).
    const ESCAPE_CONFIRMED_MS = 60 * 60e3;
    const ESCAPE_CONFIRMED_N = 4;
    // A series' first pick: the own pick most of its first reports (up to this many, within
    // FIRST_MS) agree on, not the first report's alone (it may be a wobble).
    const FIRST_N = 5;
    const FIRST_MS = 30 * 60e3;
    // Holding the finish this close to its mark (from the leg before) counts as finished.
    const FINISH_M = 926;

    /*
     * A target is what the Waypoint and Course frames measure progress toward:
     *  - a point {lat, lon}: the waypoint;
     *  - a course (makeCourse): marks in order; a mark may be listed more than once (one
     *    passed on the way out and again on the way back). Each report makes its own pick
     *    (drifting backwards must not count as a rounding, decided 2026-10-16), then along
     *    a boat's series the held mark changes only near it or after a long gap (pickSeries,
     *    decided 2026-12-06). The own pick is by leg (decided
     *    2026-10-20): of the marks it has positive instant VMC toward, those whose leg
     *    (from the previous mark) heads within LEG_MAX_OFF of its COG, the closest; the
     *    first leg has no previous mark, so no heading test (it is often pre-start). A
     *    mark listed twice at the same distance goes to the better aligned leg. With no
     *    such mark, the closest with positive VMC, else the closest. Its distance to go
     *    (DTF) is to that mark, then along every later mark.
     * mark(p) picks a handle for a position; dist(p, h) and brg(p, h) use it, so two
     * positions can be measured toward the same mark (VMC across a mark switch).
     */
    const pointTargets = new WeakMap();
    function target(wp) {
        if (!wp) return null;
        if (wp.isCourse) return wp;
        let t = pointTargets.get(wp);
        if (!t) {
            t = {mark: () => 0, dist: (p) => G.distance(p, wp), brg: (p) => G.bearing(p, wp)};
            pointTargets.set(wp, t);
        }
        return t;
    }

    /** A course target from marks [{lat, lon, name}] in course order, or null if none. */
    /**
     * opts.startT: the race start (epoch ms); before it every boat's next mark is the
     * first mark of the course.
     */
    function makeCourse(marks, opts = {}) {
        const ms = (marks || []).filter((m) => m && fin(m.lat) && fin(m.lon));
        if (!ms.length) return null;
        const startT = fin(opts.startT) ? opts.startT : null;
        // Length of the leg from mark j to mark j + 1, and the course from the first mark to mark j.
        const legLen = ms.map((m, j) => (j + 1 < ms.length ? G.distance(m, ms[j + 1]) : 0));
        const cum = ms.map((m, j) => legLen.slice(0, j).reduce((a, b) => a + b, 0));
        // Whether a boat at time t could be sailing to mark r: every mark before it rounded
        // since the start, at REACH_RATE_MS (always, with no start or before it).
        const plausible = (r, t) =>
            startT === null ||
            t <= startT ||
            r === 0 ||
            cum[r - 1] <= (REACH_RATE_MS * (t - startT)) / 1000 + REACH_SLACK_M;
        /*
         * Whether a boat at p that has sailed at most sl (m, an upper bound) since the start
         * could have rounded every mark before r. sl is Infinity with no start known.
         */
        const sailedRound = (r, p, sl) =>
            r === 0 || SAILED_SHARE * (cum[r - 1] + G.distance(ms[r - 1], p)) <= sl + REACH_SLACK_M;
        /** The most a boat first seen at p can have sailed since the start. */
        const sailedAtFirst = (p) => (startT === null ? Infinity : (REACH_RATE_MS * Math.max(0, p.t - startT)) / 1000);
        /** The most it can have sailed from prev to s: the track, or over a long gap by its speed. */
        function sailedMost(prev, s) {
            const d = G.distance(prev, s);
            const dt = s.t - prev.t;
            if (dt <= LONG_GAP_MS) return d;
            const known = [prev.sogMs, s.sogMs, d / (dt / 1000)].filter(fin);
            return Math.max(d, (Math.min(REACH_RATE_MS, GAP_SOG_FACTOR * Math.max(...known)) * dt) / 1000);
        }
        const after = new Array(ms.length).fill(0); // distance from mark k to the last mark
        for (let k = ms.length - 2; k >= 0; k--) after[k] = after[k + 1] + G.distance(ms[k], ms[k + 1]);
        // Heading of the leg ending at mark k; the first leg has none. A repeated mark
        // listed twice in a row is a zero-length leg: no heading either.
        const legBrg = ms.map((m, k) => (k > 0 && G.distance(ms[k - 1], m) > SAME_M ? G.bearing(ms[k - 1], m) : null));
        const cosMax = Math.cos(LEG_MAX_OFF);
        const raw = new WeakMap(); // report -> its own pick (reports are immutable)
        /*
         * Each mark's gate (decided 2026-12-06): a line through the mark along the bisector
         * of the widest angle between its two legs, so it points away from the course on the
         * outside of the turn. Its outer half is unbounded; its inner half reaches
         * GATE_INNER_M. The first mark, the finish, a mark with one leg of length (a repeat),
         * and a mark the course runs straight on through get a full line across their leg,
         * like a start or finish line. Crossing it between two reports passes the mark, and
         * crossing back unpasses it. Progress toward a mark is toward its gate's outer half
         * (the whole line when full): wide abeam of a mark the boat closes on the line, not
         * on a point it is passing, so VMG does not dip (Kanreki passing Fingal 0.9 nm off).
         * Gate geometry uses an azimuthal equidistant frame at the mark (distances and
         * bearings from the mark exact). phi: bearing of the outer half; before: the side
         * (+1 or -1, the sign of the cross product) a boat approaching the mark is on, 0 at
         * a turning mark whose legs nearly coincide (either way round passes it).
         */
        const gates = ms.map((m, k) => {
            const back = k > 0 && G.distance(m, ms[k - 1]) > SAME_M ? G.bearing(m, ms[k - 1]) : null;
            const out = k < ms.length - 1 && G.distance(m, ms[k + 1]) > SAME_M ? G.bearing(m, ms[k + 1]) : null;
            if (back === null && out === null) return null;
            const sideOf = (phi, b) => (Math.sin(b - phi) >= 0 ? 1 : -1);
            if (back !== null && out !== null) {
                const sx = Math.sin(back) + Math.sin(out);
                const sy = Math.cos(back) + Math.cos(out);
                if (Math.hypot(sx, sy) >= GATE_STRAIGHT) {
                    const phi = Math.atan2(-sx, -sy);
                    const alpha = Math.acos(Math.max(-1, Math.min(1, Math.cos(back - out)))); // between the legs
                    return {
                        m,
                        phi,
                        inner: alpha >= GATE_INNER_MIN ? GATE_INNER_M : 0,
                        full: false,
                        point: false,
                        before: alpha >= GATE_SIDED_MIN ? sideOf(phi, back) : 0
                    };
                }
            }
            // A line across the leg: perpendicular to it, through the mark. The first mark's
            // target stays the mark (it may be a turning mark, approached from anywhere before
            // the start); its line only tells when it is passed.
            const phi = (back !== null ? back : out) + Math.PI / 2;
            return {
                m,
                phi,
                inner: Infinity,
                full: true,
                point: k === 0,
                before: back !== null ? sideOf(phi, back) : -sideOf(phi, out)
            };
        });
        /** p in the gate's frame: along its outer half (a), and across it (c, signed). */
        function gateXY(g, p) {
            const r = G.distance(g.m, p);
            if (r < 0.01) return {a: 0, c: 0, r};
            const th = G.bearing(g.m, p) - g.phi;
            return {a: r * Math.cos(th), c: r * Math.sin(th), r};
        }
        /** Distance from p to mark k's target: its gate's outer half (or line), else the mark. */
        function toMark(p, k) {
            const g = gates[k];
            if (!g || g.point) return G.distance(p, ms[k]);
            const q = gateXY(g, p);
            return g.full || q.a > 0 ? Math.abs(q.c) : q.r;
        }
        /** Bearing from p to the nearest point of mark k's target. */
        function brgMark(p, k) {
            const g = gates[k];
            if (!g || g.point) return G.bearing(p, ms[k]);
            const q = gateXY(g, p);
            if (!(g.full || q.a > 0) || Math.abs(q.c) < 0.01) return G.bearing(p, ms[k]);
            // Straight across to the line: perpendicular to it, toward it.
            return g.phi + (q.c > 0 ? -Math.PI / 2 : Math.PI / 2);
        }
        /*
         * Where the track from a to b crosses mark k's gate, as a fraction of the way (0 to
         * 1), forward (dir +1: from the side before the mark to the side after) or back (-1);
         * else -1. assist: the boat's own pick agrees (GATE_ASSIST_M).
         */
        function crossing(a, b, k, dir, assist = false) {
            const g = gates[k];
            if (!g) return -1;
            const p = gateXY(g, a);
            const q = gateXY(g, b);
            if (g.before === 0) {
                // Either way round: any change of side.
                if (!((p.c >= 0 && q.c < 0) || (p.c < 0 && q.c >= 0))) return -1;
            } else {
                const from = dir > 0 ? g.before : -g.before;
                if (!(p.c * from >= 0 && q.c * from < 0)) return -1;
            }
            const f = p.c / (p.c - q.c);
            const along = p.a + f * (q.a - p.a);
            return along >= -g.inner || (assist && along >= -GATE_ASSIST_M) ? f : -1;
        }
        // Distance to finish from p toward mark k; nothing left once finished.
        const dist = (p, k) => (state.get(p)?.finished ? 0 : toMark(p, k) + after[k]);
        function rawMark(p) {
            let k = raw.get(p);
            if (k !== undefined) return k;
            let leg = -1; // closest positive VMC mark on a leg the boat is sailing
            let legD = Infinity;
            let legA = -Infinity;
            let ahead = -1; // closest positive VMC mark
            let aheadD = Infinity;
            let near = 0;
            let nearD = Infinity;
            const moving = fin(p.sogMs) && fin(p.cogRad);
            for (let i = 0; i < ms.length; i++) {
                const d = G.distance(p, ms[i]);
                if (d < nearD) {
                    nearD = d;
                    near = i;
                }
                if (!moving || !(Math.cos(p.cogRad - G.bearing(p, ms[i])) * p.sogMs > 0)) continue;
                if (d < aheadD) {
                    aheadD = d;
                    ahead = i;
                }
                // Alignment with the leg: 0 (neutral) for a leg with no heading.
                const a = legBrg[i] == null ? 0 : Math.cos(p.cogRad - legBrg[i]);
                if (legBrg[i] != null && a < cosMax) continue;
                if (d < legD - SAME_M || (Math.abs(d - legD) <= SAME_M && a > legA)) {
                    legD = d;
                    legA = a;
                    leg = i;
                }
            }
            k = leg >= 0 ? leg : ahead >= 0 ? ahead : near;
            raw.set(p, k);
            return k;
        }
        const last = ms.length - 1;
        const state = new WeakMap(); // report -> {k, disT, disN, disR, ok, finished, finT, penult, sl, man} after pickSeries
        /*
         * One step of the durable pick (decided 2026-12-06): report s after prev, whose state
         * is st. The held mark k is passed when the track from prev to s crosses its gate
         * forward (then the next, if the same track crosses that too), and unpassed when it
         * crosses the previous mark's gate back (drifting back round it), whatever the
         * boat's own pick r says, and however slow. Otherwise it moves on to a later r where
         * the track passes within ROUND_M of every mark before r, and changes to r after a
         * gap over LONG_GAP_MS that could have taken the boat round to r, or after its own
         * picks have agreed on r long enough (ESCAPE_MS while k is a first pick no later
         * report has agreed with; ESCAPE_CONFIRMED_MS over ESCAPE_CONFIRMED_N reports
         * after). A later r is only ever taken off a boat's own pick if it can have sailed far
         * enough to have rounded the marks before it (sailedRound; sl, the most it can have
         * sailed since the start, is carried along). Before the start, the first mark. The finish is never left once crossed,
         * or reached within FINISH_M (a tracker stops short), after holding the mark before.
         */
        /** Whether every mark from k to r - 1 is within ROUND_M of the track from prev to s. */
        function nearAll(prev, s, k, r) {
            for (let j = k; j < r; j++) if (segDist(ms[j], prev, s) > ROUND_M) return false;
            return true;
        }
        function canReach(prev, s, k, r) {
            if (r < k && r !== k - 1) return false;
            const lo = r > k ? k : r;
            const hi = r > k ? r - 1 : r;
            const avail = (REACH_RATE_MS * Math.max(0, s.t - prev.t)) / 1000 + REACH_SLACK_M;
            let d = G.distance(prev, ms[lo]);
            for (let j = lo; j < hi && d <= avail; j++) d += legLen[j];
            return d + G.distance(ms[hi], s) <= avail;
        }
        function step(st, prev, s, first, seeded = false) {
            const r = pastGates(s, rawMark(s));
            const sl = st && prev && prev.t >= (startT ?? -Infinity) ? st.sl + sailedMost(prev, s) : sailedAtFirst(s);
            if (startT !== null && s.t < startT)
                return {k: 0, disT: null, disN: 0, ok: true, finished: false, finT: null, penult: last === 1, sl};
            if (!st) {
                const k = first ?? (plausible(r, s.t) && sailedRound(r, s, sl) ? r : 0);
                // A seed from the plugin's walk of the whole track is as good as confirmed.
                return {k, disT: null, disN: 0, ok: seeded, finished: false, finT: null, penult: k === last - 1, sl};
            }
            let {k, disT, disN, disR, ok, finished, finT, penult, man} = st;
            const slow = !(fin(s.sogMs) && s.sogMs >= PICK_MIN_SOG_MS);
            if (finished) k = last;
            else {
                // Gates first: geometry, whatever the pick or the speed.
                let moved = false;
                let f;
                while (k < last && (f = crossing(prev, s, k, 1, r === k + 1)) >= 0) {
                    k++;
                    moved = true;
                    if (k === last - 1) penult = true;
                }
                if (k === last && penult && (f = crossing(prev, s, last, 1)) >= 0) {
                    finished = true;
                    finT = Math.round(prev.t + f * (s.t - prev.t));
                    moved = true;
                }
                if (!moved && k > 0 && crossing(prev, s, k - 1, -1, r === k - 1) >= 0) {
                    k--;
                    moved = true;
                }
                if (moved) {
                    man = false; // rounded the mark set by hand: automatic from here
                    disT = null;
                    disN = 0;
                    ok = true;
                } else if (slow) {
                    // Nothing to go on (becalmed, COG wandering): keep k.
                } else if (r === k) {
                    disT = null;
                    disN = 0;
                    ok = true;
                } else if (r > k && nearAll(prev, s, k, r)) {
                    k = r;
                    man = false;
                    disT = null;
                    disN = 0;
                    ok = true;
                } else if (
                    s.t - prev.t > LONG_GAP_MS &&
                    canReach(prev, s, k, r) &&
                    (r < k ? !man && !isPast(r, s) : sailedRound(r, s, sl))
                ) {
                    k = r;
                    man = false;
                    disT = null;
                    disN = 0;
                    ok = true;
                } else {
                    // Disagreeing: counted while the reports agree on one other mark.
                    if (disT === null || disR !== r) {
                        disT = s.t;
                        disN = 0;
                        disR = r;
                    }
                    disN++;
                    const escape =
                        !man &&
                        plausible(r, s.t) &&
                        (r < k ? !isPast(r, s) : sailedRound(r, s, sl)) &&
                        (ok
                            ? s.t - disT >= ESCAPE_CONFIRMED_MS && disN >= ESCAPE_CONFIRMED_N
                            : s.t - disT >= ESCAPE_MS);
                    if (escape) {
                        k = r;
                        disT = null;
                        disN = 0;
                    }
                }
            }
            if (last > 0 && k === last - 1) penult = true;
            // Within FINISH_M of the finish mark, sailing for it from the leg before: finished
            // (a tracker stops reporting at the line), at the time it would take to get there.
            if (!finished && last > 0 && k === last && penult) {
                const d = G.distance(s, ms[last]);
                if (d <= FINISH_M) {
                    finished = true;
                    const v = fin(s.sogMs) && s.sogMs > 0.5 ? s.sogMs : null;
                    finT = s.t + (v ? Math.min(600e3, (d / v) * 1000) : 0);
                }
            }
            return {k, disT, disN, disR, ok, finished, finT, penult, sl, man};
        }
        /*
         * Whether p is past mark r: on the far side of its gate's outer half, or of its whole
         * line. A boat is not put back on such a mark by its own picks, only by crossing the
         * gate back: well offshore, steering in, Green Cape was the nearest mark ahead again
         * hours after its line was crossed (Min River, Hobart 2026, VMC -4.6 kn).
         */
        function isPast(r, p) {
            const g = gates[r];
            if (!g || g.before === 0) return false;
            const q = gateXY(g, p);
            return (g.full || q.a >= 0) && q.c * g.before < 0;
        }
        /*
         * A next mark set by hand (the Race tab, decided 2026-12-28), {k, t}: it holds from the
         * first report at or after t (and the start), whatever the boat's own picks say, until
         * the boat rounds it; then marks are automatic again. Whether s is that first report:
         * the one before it is older, or s begins the track no more than LONG_GAP_MS after t
         * (later, the boat may have rounded it since) and carries no mark of the plugin's.
         */
        function setHere(prev, s, set, seeded) {
            if (!set || !Number.isInteger(set.k) || set.k < 0 || set.k > last) return false;
            const from = Math.max(set.t, startT ?? -Infinity);
            if (!(s.t >= from)) return false;
            return prev ? prev.t < from : !seeded && s.t - from <= LONG_GAP_MS;
        }
        /*
         * step, then the plugin's own pick for the report (mk, on /tracks reports) where it has
         * one: it walked the whole track, and a window of it cannot tell how far the boat has
         * sailed. Without this a boat could jump ahead here and not there.
         */
        function advance(st, prev, s, first, seeded, set) {
            const n = step(st, prev, s, first, seeded);
            if (setHere(prev, s, set, seeded))
                return {
                    ...n,
                    k: set.k,
                    disT: null,
                    disN: 0,
                    ok: true,
                    finished: false,
                    finT: null,
                    penult: set.k >= last - 1,
                    man: true
                };
            const mk = s.mk;
            if (!Number.isInteger(mk) || mk < 0 || mk > last || mk === n.k) return n;
            return {
                ...n,
                k: mk,
                disT: null,
                disN: 0,
                ok: true,
                finished: false,
                finT: null,
                penult: n.penult || mk === last - 1,
                man: false
            };
        }
        /*
         * The own pick r as step uses it, or past it while p is beyond its gate
         * (on the side after the mark, off its outer half): a boat that passed a mark wide
         * between two fixes can still pick it as the nearest ahead (LUNA BLUE 2.6 nm off
         * Fingal, heading for Cabbage Tree).
         */
        function pastGates(p, r) {
            while (r < last) {
                const g = gates[r];
                if (!g || g.full || g.before === 0) break;
                const q = gateXY(g, p);
                if (!(q.a >= 0 && q.c * g.before < 0)) break;
                r++;
            }
            return r;
        }
        /** The own pick most of a series' first reports agree on (ties: the earliest). */
        function firstPick(series) {
            const n = new Map();
            let best = null;
            for (let i = 0; i < series.length && i < FIRST_N && series[i].t - series[0].t <= FIRST_MS; i++) {
                const r = pastGates(series[i], rawMark(series[i]));
                if (!sailedRound(r, series[i], sailedAtFirst(series[i]))) continue;
                if (!plausible(r, series[i].t) || !(series[i].sogMs >= PICK_MIN_SOG_MS)) continue;
                n.set(r, (n.get(r) || 0) + 1);
                if (best === null || n.get(r) > n.get(best)) best = r;
            }
            return best;
        }
        return {
            isCourse: true,
            marks: ms,
            after,
            legBrg,
            /** A report's next mark: as pickSeries (or pickAfter) decided it, else its own pick. */
            mark(p) {
                const st = state.get(p);
                return st ? st.k : rawMark(p);
            },
            /** The held mark of report p if a series walk decided it, else null. */
            held(p) {
                const st = state.get(p);
                return st ? st.k : null;
            },
            /** Whether the mark held at report p was set by hand and is not rounded yet. */
            manual(p) {
                const st = state.get(p);
                return !!(st && st.man);
            },
            /** Whether the boat had finished at report p (pickSeries / pickAfter / setFinished). */
            finished(p) {
                const st = state.get(p);
                return !!(st && st.finished);
            },
            /** When the boat finished, as of report p; null if not (yet). */
            finishT(p) {
                const st = state.get(p);
                return st && st.finished ? st.finT : null;
            },
            /** Every report of a series at or after finishT is finished (the plugin's finish time). */
            setFinished(series, finishT) {
                if (typeof finishT !== 'number' || !Number.isFinite(finishT)) return;
                for (let i = indexAtOrBefore(series, finishT - 1) + 1; i < series.length; i++) {
                    const st = state.get(series[i]);
                    state.set(series[i], {
                        ...(st || {disT: null, penult: true}),
                        k: last,
                        finished: true,
                        finT: finishT
                    });
                }
            },
            /*
             * Picks along one boat's series (sorted by t), each report after the one before
             * (step). A report's own pick alone can flip to a mark far back along the course on
             * a wobbly COG (Disko Trooper, Cabbage Tree 2026: COG 131 among 40 to 68 picked the
             * outbound North Head, its DTF 70 nm out). set: a next mark set by hand (setHere).
             */
            pickSeries(series, set = null) {
                let st = null;
                let prev = null;
                // The plugin's held mark for the first report (from its whole track), else
                // the pick most of the first reports agree on.
                const mk = series.length ? series[0].mk : undefined;
                const seeded = Number.isInteger(mk) && mk >= 0 && mk <= last;
                const first = seeded ? mk : series.length ? firstPick(series) : null;
                for (const s of series) {
                    st = advance(st, prev, s, first, seeded, set);
                    state.set(s, st);
                    prev = s;
                }
            },
            /** The pick of a state derived from report prev (our dead-reckoned position). */
            pickAfter(s, prev, set = null) {
                state.set(s, advance(state.get(prev) || null, prev, s, undefined, false, set));
            },
            dist,
            brg: brgMark,
            gates
        };
    }

    /**
     * A course list's mark i ([{found}], unfound marks among them) as an index into the
     * course made of the found ones, or null when it is not found.
     */
    function foundIndex(list, i) {
        if (!list || !list[i] || !list[i].found) return null;
        let k = 0;
        for (let j = 0; j < i; j++) if (list[j].found) k++;
        return k;
    }

    /** Index of the latest item with item.t <= t in a sorted series, or -1. */
    function indexAtOrBefore(series, t) {
        let lo = 0;
        let hi = series.length - 1;
        let k = -1;
        while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (series[m].t <= t) {
                k = m;
                lo = m + 1;
            } else hi = m - 1;
        }
        return k;
    }

    /** Latest item at or before t, if no older than maxAgeMs; else null. */
    function stateAt(series, t, maxAgeMs) {
        const k = indexAtOrBefore(series, t);
        return k >= 0 && t - series[k].t <= maxAgeMs ? series[k] : null;
    }

    /** Frames measured toward a target (a waypoint or a course): VMC and distance to go. */
    const toward = (frame) => frame === 'waypoint' || frame === 'course';

    /**
     * The direction of a frame set by our own state u (rad true): cog = our COG, upwind =
     * our smoothed TWD (where the wind comes from), downwind = the opposite. Else null.
     */
    function frameDir(frame, u) {
        if (!u) return null;
        if (frame === 'cog') return fin(u.cogRad) ? u.cogRad : null;
        if (frame === 'upwind' || frame === 'downwind') {
            if (!fin(u.twdRad)) return null;
            return frame === 'upwind' ? u.twdRad : (u.twdRad + Math.PI) % (2 * Math.PI);
        }
        return null;
    }
    const byDir = (frame) => frame === 'cog' || frame === 'upwind' || frame === 'downwind';

    /**
     * Up direction (rad true): north 0, cog = our COG, upwind / downwind = into / away from
     * our smoothed TWD, waypoint = bearing from us to the waypoint, course = bearing from us
     * to our next mark. Null when not known.
     */
    function upDir(frame, us, wp) {
        if (frame === 'north') return 0;
        if (!us) return null;
        if (byDir(frame)) return frameDir(frame, us);
        if (toward(frame)) {
            const T = target(wp);
            return T ? T.brg(us, T.mark(us)) : null;
        }
        return null;
    }

    /** Distance to go (m): to the waypoint, or along the course from this position's next mark; or null. */
    function dtg(p, wp) {
        const T = target(wp);
        return p && T ? T.dist(p, T.mark(p)) : null;
    }

    /**
     * Bearing to waypoint (rad true): from this position to the waypoint, or to its next mark
     * of the course, the one its VMC is toward; null when not known or finished.
     */
    function btw(p, wp) {
        const T = target(wp);
        if (!p || !T || (T.finished && T.finished(p))) return null;
        return T.brg(p, T.mark(p));
    }

    /**
     * VMC (m/s, + closing) between two positions of one boat, toward cur's mark (or mark h)
     * for both, or null if the gap is not in (0, maxGapMs].
     */
    function vmc(prev, cur, wp, maxGapMs, h) {
        const T = target(wp);
        if (!prev || !cur || !T) return null;
        if (T.finished && T.finished(cur)) return null; // no VMC after the finish
        const dtMs = cur.t - prev.t;
        if (!(dtMs > 0) || dtMs > maxGapMs) return null;
        const k = h ?? T.mark(cur);
        return (T.dist(prev, k) - T.dist(cur, k)) / (dtMs / 1000);
    }

    /**
     * Instant VMC (m/s, + closing) from one report: SOG x cos(COG - that boat's own
     * bearing to the waypoint). The fallback when there is no usable previous report
     * (first report, or a gap over stale). Over ground like the positional VMC, but
     * not averaged over the report interval. Null without SOG, COG or waypoint.
     */
    function vmcInstant(s, wp) {
        const T = target(wp);
        if (!s || !T || !fin(s.sogMs) || !fin(s.cogRad)) return null;
        if (T.finished && T.finished(s)) return null;
        return s.sogMs * Math.cos(s.cogRad - T.brg(s, T.mark(s)));
    }

    /**
     * Absolute VMG toward Up of the report at index i of a boat's series.
     * ctx: {frame, wp, us (our series), staleMs, usGapMs}
     * Waypoint: VMC from the boat's own previous report (section 3.2), else from this
     * report's SOG and COG (vmcInstant).
     * Course: the same toward the boat's own next mark of the course.
     * COG: SOG x cos(COG - our COG at their report time).
     */
    function vmgAbs(reports, i, ctx) {
        const s = reports[i];
        if (!s) return null;
        switch (ctx.frame) {
            case 'waypoint':
            case 'course': {
                const v = vmc(reports[i - 1], s, ctx.wp, ctx.staleMs);
                return v != null ? v : vmcInstant(s, ctx.wp);
            }
            case 'north':
                return fin(s.sogMs) && fin(s.cogRad) ? s.sogMs * Math.cos(s.cogRad) : null;
            case 'cog':
            case 'upwind':
            case 'downwind': {
                // Along our direction at their report time (our COG, or the wind then).
                const dir = frameDir(ctx.frame, stateAt(ctx.us, s.t, ctx.usGapMs));
                if (dir == null || !fin(s.sogMs) || !fin(s.cogRad)) return null;
                return s.sogMs * Math.cos(s.cogRad - dir);
            }
        }
        return null;
    }

    /**
     * Our VMG toward Up matched to the boat report at index i: for the Waypoint frame over
     * the same interval as their VMC, so theirs minus ours compares like with like; when
     * theirs is instant (no usable previous report), ours is instant too.
     */
    function ourVmgFor(reports, i, ctx) {
        const s = reports[i];
        if (!s) return null;
        const u = stateAt(ctx.us, s.t, ctx.usGapMs);
        if (!u) return null;
        switch (ctx.frame) {
            case 'waypoint':
            case 'course': {
                const p = reports[i - 1];
                if (vmc(p, s, ctx.wp, ctx.staleMs) == null) return vmcInstant(u, ctx.wp);
                const u0 = stateAt(ctx.us, p.t, ctx.usGapMs);
                return u0 && u0 !== u ? vmc(u0, u, ctx.wp, ctx.staleMs) : null;
            }
            case 'north':
                return fin(u.sogMs) && fin(u.cogRad) ? u.sogMs * Math.cos(u.cogRad) : null;
            case 'cog':
            case 'upwind':
            case 'downwind':
                return alongDir(u, ctx.frame);
        }
        return null;
    }

    /** Our speed along a direction frame's own direction (for COG, just our SOG). */
    function alongDir(u, frame) {
        const dir = frameDir(frame, u);
        if (dir == null || !fin(u.sogMs) || !fin(u.cogRad)) return null;
        return u.sogMs * Math.cos(u.cogRad - dir);
    }

    /** VMG for the strip chart: absolute, or theirs minus ours in Relative mode. */
    function vmgToward(reports, i, ctx, mode) {
        const v = vmgAbs(reports, i, ctx);
        if (v == null || mode !== 'rel') return v;
        const o = ourVmgFor(reports, i, ctx);
        return o == null ? null : v - o;
    }

    /**
     * TCF corrected relative performance (m/s, + = they gain on us on corrected time) of
     * the report at index i of a boat's series; ratio = our TCF / theirs. North up: their
     * SOG x ratio minus our SOG at their report time. Other Ups: their VMG (VMC for
     * Waypoint and Course) toward Up x ratio minus ours over the same interval (ourVmgFor).
     * Null when either side is unknown.
     */
    function relPerf(reports, i, ctx, ratio) {
        const s = reports[i];
        if (!s || !fin(ratio)) return null;
        if (ctx.frame === 'north') {
            const u = stateAt(ctx.us, s.t, ctx.usGapMs);
            return u && fin(s.sogMs) && fin(u.sogMs) ? s.sogMs * ratio - u.sogMs : null;
        }
        const v = vmgAbs(reports, i, ctx);
        const o = v == null ? null : ourVmgFor(reports, i, ctx);
        return o == null ? null : v * ratio - o;
    }

    /**
     * As relPerf, but against our state now (index j of our series us), however much newer
     * than their report i: the Chart's Instant ring (decided 2026-12-28), how the boat as last
     * heard is doing against us as we are. Along a direction (COG, wind) both use ours now.
     */
    function relPerfNow(reports, i, us, j, ctx, ratio) {
        const s = reports[i];
        const u = us[j];
        if (!s || !u || !fin(ratio)) return null;
        if (ctx.frame === 'north') return fin(s.sogMs) && fin(u.sogMs) ? s.sogMs * ratio - u.sogMs : null;
        let v;
        if (toward(ctx.frame)) v = vmgAbs(reports, i, ctx);
        else {
            const dir = frameDir(ctx.frame, u);
            v = dir == null || !fin(s.sogMs) || !fin(s.cogRad) ? null : s.sogMs * Math.cos(s.cogRad - dir);
        }
        const o = v == null ? null : ownVmgAbs(us, j, ctx);
        return o == null ? null : v * ratio - o;
    }

    /**
     * Relative performance averaged over spanMs up to report i (decided 2026-12-21, the
     * Chart's average halo): relPerf at each report, weighted by the time since the boat's
     * previous report (clipped to the span), as each report's value covers the interval
     * ending at it. A gap longer than ctx.staleMs, or a report with no value, adds nothing,
     * so a dropout does not count as level. Null when less than AVG_MIN_COVER of the span
     * has a value (a boat just seen has no average yet).
     */
    const AVG_MIN_COVER = 0.5;
    function relPerfAvg(reports, i, ctx, ratio, spanMs) {
        const s = reports[i];
        if (!s || !(spanMs > 0)) return null;
        const from = s.t - spanMs;
        let sum = 0;
        let w = 0;
        for (let j = i; j > 0 && reports[j].t > from; j--) {
            const t0 = reports[j - 1].t;
            if (reports[j].t - t0 > ctx.staleMs) continue;
            const v = relPerf(reports, j, ctx, ratio);
            if (v == null) continue;
            const dt = reports[j].t - Math.max(t0, from);
            sum += v * dt;
            w += dt;
        }
        return w >= AVG_MIN_COVER * spanMs ? sum / w : null;
    }

    /** Our own absolute VMG at index j of our series (VMC over at least OWN_VMC_MIN_MS). */
    function ownVmgAbs(us, j, ctx) {
        const u = us[j];
        if (!u) return null;
        switch (ctx.frame) {
            case 'waypoint':
            case 'course': {
                let k = j - 1;
                while (k >= 0 && u.t - us[k].t < OWN_VMC_MIN_MS) k--;
                const v = k >= 0 ? vmc(us[k], u, ctx.wp, ctx.staleMs) : null;
                return v != null ? v : vmcInstant(u, ctx.wp);
            }
            case 'north':
                return fin(u.sogMs) && fin(u.cogRad) ? u.sogMs * Math.cos(u.cogRad) : null;
            case 'cog':
            case 'upwind':
            case 'downwind':
                return alongDir(u, ctx.frame);
        }
        return null;
    }

    /**
     * Lead toward Up (m), + = they are ahead (section 3.3), comparing their report s with
     * our state u at their report time.
     */
    function lead(s, u, frame, wp) {
        if (!s || !u) return null;
        if (toward(frame)) {
            // Each boat's own distance to go (for a course: from its own next mark). Both
            // finished: distance no longer tells them apart, so no lead (decided 2026-12-06).
            const T = target(wp);
            if (!T) return null;
            if (T.finished && T.finished(u) && T.finished(s)) return null;
            return T.dist(u, T.mark(u)) - T.dist(s, T.mark(s));
        }
        const d = G.displacement(u, s);
        if (frame === 'north') return d.n;
        if (byDir(frame)) {
            const dir = frameDir(frame, u);
            return dir == null ? null : d.e * Math.sin(dir) + d.n * Math.cos(dir);
        }
        return null;
    }

    /**
     * Lead (m) along one fixed direction (rad true), + = they are ahead: their report s
     * against our state u at their report time. The Boats tab with Up = North uses our COG
     * at the view time, the same direction for every report.
     */
    function leadAlong(s, u, dirRad) {
        if (!s || !u || !fin(dirRad)) return null;
        const d = G.displacement(u, s);
        return d.e * Math.sin(dirRad) + d.n * Math.cos(dirRad);
    }

    /**
     * How a boat's lead changed over the spanMs up to its report i: {d, ms}, d (m) + = it
     * gained on us, ms the time it is over. leadAt(r) is the lead at a report (m, or null).
     * The lead at the start is interpolated between the reports either side of it; with no
     * usable pair (a track starting later, a gap over maxGapMs), it is that of the first
     * report after, and ms is shorter. Null with no lead now or at any earlier report.
     */
    function leadChange(reports, i, leadAt, spanMs, maxGapMs) {
        const s = reports[i];
        const now = s ? leadAt(s) : null;
        if (!fin(now) || !(spanMs > 0)) return null;
        const from = s.t - spanMs;
        let k = i;
        while (k > 0 && reports[k - 1].t >= from) k--;
        const a = reports[k - 1];
        const b = reports[k];
        if (a && b.t > from && b.t - a.t <= maxGapMs) {
            const la = leadAt(a);
            const lb = leadAt(b);
            if (fin(la) && fin(lb)) return {d: now - (la + ((lb - la) * (from - a.t)) / (b.t - a.t)), ms: spanMs};
        }
        for (; k < i; k++) {
            const l = leadAt(reports[k]);
            if (fin(l)) return {d: now - l, ms: s.t - reports[k].t};
        }
        return null;
    }

    /** A velocity rotated so Up is +y: {x, y} in m/s (section 3.7). Relative subtracts ours. */
    function vectorPoint(s, u, mode, upRad) {
        if (!s || !fin(s.sogMs) || !fin(s.cogRad)) return null;
        let v = G.velocity(s.cogRad, s.sogMs);
        if (mode === 'rel') {
            if (!u || !fin(u.sogMs) || !fin(u.cogRad)) return null;
            const o = G.velocity(u.cogRad, u.sogMs);
            v = {e: v.e - o.e, n: v.n - o.n};
        }
        const c = Math.cos(upRad);
        const sn = Math.sin(upRad);
        return {x: v.e * c - v.n * sn, y: v.e * sn + v.n * c};
    }

    /**
     * Smoothed VMC toward the waypoint (m/s, + closing) of a series at time t: from the
     * latest item at or before t - windowMs to the latest at or before t. Uses the oldest
     * item after t - windowMs when there is none before it, so a boat first heard
     * recently still has a value. With no usable interval (one report, or a gap over
     * windowMs + maxGapMs), the instant VMC of the latest item. Null if the latest item
     * is older than maxGapMs at t.
     */
    function vmcOver(series, t, wp, windowMs, maxGapMs) {
        const T = target(wp);
        if (!T || !series || !series.length) return null;
        let j = indexAtOrBefore(series, t);
        // Up to a finish: the latest report still racing (a finished one has no VMC).
        if (T.finished) while (j >= 0 && T.finished(series[j])) j--;
        if (j < 0 || t - series[j].t > maxGapMs) return null;
        let i = indexAtOrBefore(series, t - windowMs);
        if (i < 0) i = 0;
        // Toward the latest item's mark for the whole window (a course switches marks).
        const v = vmc(series[i], series[j], wp, windowMs + maxGapMs, T.mark(series[j]));
        return v != null ? v : vmcInstant(series[j], wp);
    }

    /**
     * Should (m): how far ahead a boat must be to be level on corrected time (section 3.6),
     * time on time, "if the race ended now". Level when TCFus x Tus = TCFboat x Tboat.
     * The time owed builds up over the elapsed time e; the trailing boat at the finish
     * covers it at its own VMG:
     *   boat owes us (TCFboat > TCFus): dt = e (TCFboat / TCFus - 1); Should = + ourVmg x dt
     *   we owe it    (TCFboat < TCFus): dt = e (TCFus / TCFboat - 1); Should = - itsVmg x dt
     * The VMG is only needed for the side that trails. Null when it is unknown or not
     * positive (no progress toward the waypoint, so no distance equivalent).
     */
    function should(elapsedMs, tcfUs, tcfBoat, vmgUsMs, vmgBoatMs) {
        if (!fin(elapsedMs) || !(tcfUs > 0) || !(tcfBoat > 0)) return null;
        if (elapsedMs <= 0 || tcfBoat === tcfUs) return 0;
        if (tcfBoat > tcfUs) {
            if (!fin(vmgUsMs) || vmgUsMs <= 0) return null;
            return vmgUsMs * (elapsedMs / 1000) * (tcfBoat / tcfUs - 1);
        }
        if (!fin(vmgBoatMs) || vmgBoatMs <= 0) return null;
        return -vmgBoatMs * (elapsedMs / 1000) * (tcfUs / tcfBoat - 1);
    }

    /**
     * TCF row for one boat's report s and our state u at its time.
     * series / usSeries: the boat's reports and our samples, for the smoothed VMGs
     * (over vmgMs, toward the waypoint in use now). maxGapMs: stale limit.
     * @returns {{should, actual, net, reason}} metres; reason says why Should is missing.
     */
    function tcfRow({s, u, series, usSeries, frame, wp, startT, tcfUs, tcfBoat, vmgMs, maxGapMs}) {
        const out = {should: null, actual: null, net: null, reason: null};
        if (!s || !u) {
            out.reason = 'no data';
            return out;
        }
        out.actual = lead(s, u, frame, wp);
        if (startT == null) out.reason = 'no start time';
        else if (s.t <= startT) out.reason = 'before start';
        else if (!wp) out.reason = 'no waypoint';
        else {
            const T = target(wp);
            const fb = T.finishT ? T.finishT(s) : null;
            const fu = T.finishT ? T.finishT(u) : null;
            const first = fb != null && fu != null ? Math.min(fb, fu) : (fb ?? fu);
            if (first != null && first < s.t) {
                Object.assign(
                    out,
                    afterFinish({s, u, series, usSeries, frame, wp, startT, tcfUs, tcfBoat, vmgMs, maxGapMs, fb, fu})
                );
                return out;
            }
            const endT = s.t;
            const owesUs = tcfBoat > tcfUs;
            const vUs = owesUs ? vmcOver(usSeries, fu != null ? Math.min(s.t, fu) : s.t, wp, vmgMs, maxGapMs) : null;
            const vBoat =
                tcfBoat < tcfUs ? vmcOver(series, fb != null ? Math.min(s.t, fb) : s.t, wp, vmgMs, maxGapMs) : null;
            out.should = should(endT - startT, tcfUs, tcfBoat, vUs, vBoat);
            if (out.should == null) out.reason = owesUs ? 'no VMG (ours)' : 'no VMG (theirs)';
        }
        if (out.should != null && out.actual != null) out.net = out.actual - out.should;
        return out;
    }

    /**
     * Should once one boat has finished (decided 2026-12-06): its corrected time is fixed, so
     * the one still racing has a time left L to finish and be level, and Should is the
     * distance it sails in L at its VMG (smoothed, as above). Actual is our DTF minus theirs,
     * so Net = Actual - Should stays flat while the racer holds that VMG, and moves only as it
     * gains or loses on corrected time.
     *   we finished at fu:   L = start + (fu - start) TCFus / TCFboat - t; Should = - itsVmg x L
     *   it finished at fb:   L = start + (fb - start) TCFboat / TCFus - t; Should = + ourVmg x L
     * (+ Net: it beats us.) Both finished: as at the later finish, where the later finisher's
     * DTF is 0, so Net = -Should there: the result, as a distance at the later finisher's VMG.
     * At the first finish it equals the race-ended-now Should above when the racer is the side
     * that trails (the VMG used is the same); otherwise the VMG changes side, a small step.
     */
    function afterFinish({s, u, series, usSeries, frame, wp, startT, tcfUs, tcfBoat, vmgMs, maxGapMs, fb, fu}) {
        const both = fb != null && fu != null;
        const weFirst = fu != null && (fb == null || fu <= fb);
        const t = both ? Math.max(fb, fu) : s.t;
        const out = {should: null, actual: both ? null : lead(s, u, frame, wp), net: null, reason: null};
        if (weFirst) {
            const v = vmcOver(series, t, wp, vmgMs, maxGapMs);
            if (!fin(v) || v <= 0) return {...out, reason: 'no VMG (theirs)'};
            out.should = -v * ((startT + ((fu - startT) * tcfUs) / tcfBoat - t) / 1000);
        } else {
            const v = vmcOver(usSeries, t, wp, vmgMs, maxGapMs);
            if (!fin(v) || v <= 0) return {...out, reason: 'no VMG (ours)'};
            out.should = v * ((startT + ((fb - startT) * tcfBoat) / tcfUs - t) / 1000);
        }
        const actual = both ? 0 : out.actual;
        if (actual != null) out.net = actual - out.should;
        return out;
    }

    /** Age fraction: 1 at nowMs, 0 at nowMs - spanMs (timestamp based, for irregular AIS cadence). */
    function ageFrac(t, nowMs, spanMs) {
        return Math.max(0, Math.min(1, 1 - (nowMs - t) / Math.max(1, spanMs)));
    }

    /** A round step (1, 2 or 5 x 10^n) giving about count rings or ticks up to max. */
    function niceStep(max, count = 3) {
        const raw = max / count || 1;
        const pw = Math.pow(10, Math.floor(Math.log10(raw)));
        const n = raw / pw;
        return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * pw;
    }

    /*
     * Distance sailed since the start (m), walked report by report in time order (decided
     * 2026-12-07), by the plugin (lib/finishes.js) and a review page (static-source.js)
     * alike. w: the walk so far ({} to begin), updated; returns r's distance, or null with
     * no start. Legs join counted points at least SAILED_STEP_MS (9 minutes) apart: the
     * route's strategic choices, not every tack on a knock, gust or lift, and every boat
     * measured alike, an AIS boat as a tracker boat seen every 10 minutes (decided
     * 2026-12-07). A point between them gets the distance so far plus its straight line
     * from the last counted point. Before the start 0; the leg across the start counts only
     * its share after the start. A boat with no fix for longer (out of AIS range, no
     * tracker) reads short over the gap.
     */
    const SAILED_STEP_MS = 9 * 60e3;
    function sailedStep(w, r, startT, stepMs = SAILED_STEP_MS) {
        if (!fin(startT)) return null;
        if (!r || !fin(r.t) || !fin(r.lat) || !fin(r.lon)) return fin(w.sd) ? w.sd : null;
        const a = w.anchor;
        if (!a || r.t <= startT) {
            w.anchor = r;
            w.sd = 0;
            return 0;
        }
        if (r.t <= a.t) return w.sd;
        let d = G.distance(a, r);
        if (a.t < startT) d *= (r.t - startT) / (r.t - a.t);
        if (r.t - a.t < stepMs) return w.sd + d;
        w.sd += d;
        w.anchor = r;
        return w.sd;
    }

    const DERIVE = {
        SAILED_STEP_MS,
        sailedStep,
        OWN_VMC_MIN_MS,
        indexAtOrBefore,
        stateAt,
        frameDir,
        upDir,
        dtg,
        btw,
        vmc,
        vmcInstant,
        makeCourse,
        foundIndex,
        vmgAbs,
        ourVmgFor,
        vmgToward,
        relPerf,
        relPerfNow,
        relPerfAvg,
        ownVmgAbs,
        leadAlong,
        leadChange,
        lead,
        vectorPoint,
        vmcOver,
        should,
        tcfRow,
        ageFrac,
        niceStep
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = DERIVE;
    else root.DERIVE = DERIVE;
})(this);
