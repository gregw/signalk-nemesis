'use strict';
/*
 * True wind direction (TWD) for the Upwind and Downwind frames: our own instruments'
 * environment.wind.directionTrue (rad, relative to true north; @signalk/signalk-schema
 * 1.0.3 keyswithmetadata.json, the version signalk-server 2.30.0 depends on), smoothed
 * as a circular mean over a time window. Wind is where it blows from (meteorological),
 * as instruments report it. TODO(verify) on the boat that directionTrue is the "from"
 * direction for the H5000 via the NGT-1.
 *
 * A seam for the wind source: a later source (derived from heading and TWA, or the CYCA
 * weather grid for replay) feeds the same smoother through add().
 */
const {RingBuffer} = require('./track-store');

const TWO_PI = 2 * Math.PI;
const MIN_SPACING_MS = 250; // faster input is thinned, which bounds the buffer

class TwdSmoother {
    /** @param {{windowMs?: number}} [o] */
    constructor({windowMs = 120e3} = {}) {
        this.windowMs = windowMs;
        // Twice a window at the thinned rate: readings out of time order (below) take room too.
        this.buf = new RingBuffer(2 * Math.ceil(windowMs / MIN_SPACING_MS) + 1);
    }

    /**
     * One instrument reading at time t (epoch ms). Non-finite values are ignored.
     *
     * Kept in time order whatever the order they arrive in, and never trimmed against the
     * newest reading: when full, the oldest goes. A reading stamped later than the rest
     * must not empty the window for those that follow. Checked 2026-12-18 on a scratch
     * signalk-server 2.38.0 replaying the Cabbage Tree log fast: the server's last
     * directionTrue from the previous run, hours after the new run's history, arrived
     * first and every historic reading was trimmed on arrival, so no own sample got a
     * TWD. derived-data 1.48.0 also sends a few readings stamped hours early (the oldest
     * of its inputs' timestamps).
     */
    add(t, rad) {
        if (!Number.isFinite(t) || !Number.isFinite(rad)) return;
        // Thinned against the reading before it in time, not the last to arrive.
        const prev = this.buf.atOrBefore(t);
        if (prev && t > prev.t && t - prev.t < MIN_SPACING_MS) return;
        this.buf.insert({t, s: Math.sin(rad), c: Math.cos(rad)});
    }

    /**
     * The smoothed TWD (rad, 0 to 2 pi) at time t: the circular mean of the readings in
     * the window ending at t. Null with no reading in that window (wind lost or not fitted).
     * Only about two windows of readings are kept, so t is meant to be about the time of
     * the latest readings (an own sample's time).
     */
    at(t) {
        let s = 0;
        let c = 0;
        let n = 0;
        for (const r of this.buf.between(t - this.windowMs, t)) {
            s += r.s;
            c += r.c;
            n++;
        }
        if (!n || (s === 0 && c === 0)) return null;
        const a = Math.atan2(s, c);
        return a < 0 ? a + TWO_PI : a;
    }
}

/** Subscribes to our own true wind direction and feeds the smoother. */
class WindAdapter {
    constructor(app, smoother) {
        this.app = app;
        this.smoother = smoother;
        this.unsubscribes = [];
    }

    start() {
        this.app.subscriptionmanager.subscribe(
            {context: 'vessels.self', subscribe: [{path: 'environment.wind.directionTrue', policy: 'instant'}]},
            this.unsubscribes,
            (err) => this.app.error(`Wind subscription error: ${err}`),
            (delta) => {
                try {
                    for (const u of delta.updates || []) {
                        const t = Date.parse(u && u.timestamp);
                        for (const pv of (u && u.values) || []) {
                            if (pv && pv.path === 'environment.wind.directionTrue') this.smoother.add(t, pv.value);
                        }
                    }
                } catch (e) {
                    this.app.debug(`Wind delta ignored: ${e && e.message}`);
                }
            }
        );
    }

    stop() {
        this.unsubscribes.forEach((f) => f());
        this.unsubscribes = [];
    }
}

module.exports = {TwdSmoother, WindAdapter};
