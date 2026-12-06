'use strict';
/*
 * AIS source adapter: subscribes to other vessels' contexts and emits normalised
 * Reports {boatId, t, lat, lon, cogRad, sogMs, src: 'ais'} (brief section 4).
 *
 * Contexts are `vessels.urn:mrn:imo:mmsi:<MMSI>` (verified: n2k-signalk
 * mmsi-context.js, nmea0183-signalk hooks/VDM.js). boatId is the MMSI string.
 * Our own context (app.selfContext) is excluded; own state comes from OwnAdapter.
 *
 * policy 'instant' is required: 'fixed'/period resampling would replace report
 * times with buffer times (signalk-server src/subscriptionmanager.ts).
 */

const {Coalescer} = require('./coalescer');

const NAME_RETRY_MS = 30e3;
const NAME_REFRESH_MS = 600e3;

const MMSI_CONTEXT = /^vessels\.urn:mrn:imo:mmsi:(\d{1,9})$/;

function mmsiOf(context) {
    const m = MMSI_CONTEXT.exec(context);
    return m ? m[1] : null;
}

class AisSourceAdapter {
    /**
     * @param {object} app Signal K server app
     * @param {(report: object) => void} onReport
     * @param {(boatId: string, name: string) => void} onName
     * @param {() => number} clock
     * @param {(boatId: string, shipType: number) => void} onShipType
     */
    constructor(app, onReport, onName, clock = Date.now, onShipType = () => {}) {
        this.app = app;
        this.onReport = onReport;
        this.onName = onName;
        this.onShipType = onShipType;
        this.clock = clock;
        this.names = new Map(); // boatId -> {name, shipType, checkedAt, context}
        this.unsubscribes = [];
        this.sweepTimer = null;
        this.coalescer = new Coalescer((context, r) => {
            const boatId = mmsiOf(context);
            if (!boatId) return;
            this.onReport({boatId, src: 'ais', ...r});
            this._lookupName(context, boatId);
        });
    }

    start() {
        // Boats still missing a name or type are looked up again even if no report comes:
        // a replayed log sends a boat's reports before its static data, and then nothing.
        this.sweepTimer = setInterval(() => this.sweep(), NAME_RETRY_MS);
        this.sweepTimer.unref?.();
        const self = this.app.selfContext;
        this.app.subscriptionmanager.subscribe(
            {
                context: 'vessels.*',
                subscribe: [
                    {path: 'navigation.position', policy: 'instant'},
                    {path: 'navigation.courseOverGroundTrue', policy: 'instant'},
                    {path: 'navigation.speedOverGround', policy: 'instant'}
                ]
            },
            this.unsubscribes,
            (err) => this.app.error(`AIS subscription error: ${err}`),
            (delta) => {
                try {
                    if (!delta || delta.context === self) return;
                    this.coalescer.accept(delta);
                } catch (e) {
                    // Never let one bad delta break ingest.
                    this.app.debug(`AIS delta ignored: ${e && e.message}`);
                }
            }
        );
    }

    /*
     * Names are read from the full data model rather than subscribed to. Verified on
     * signalk-server 2.30.0: N2K PGN 129809 maps the name as path '' with value {name}
     * (n2k-signalk pgns/129809.js) and a subscription to path 'name' never delivers it,
     * although the data model holds it at vessels.<id>.name. app.getPath works however
     * the name arrived (it is _.get on the full model: src/interfaces/plugins.ts).
     *
     * The AIS ship type is read the same way, from data model path design.aisShipType,
     * value {id, name} (nmea0183-signalk hooks/VDM.js, n2k-signalk pgns/129794.js and
     * 129810.js; ids in signalk-schema schemas/groups/design.json, 36 Sailing, 37 Pleasure).
     *
     * Boats missing either are looked up at most every NAME_RETRY_MS, others every
     * NAME_REFRESH_MS.
     */
    _lookupName(context, boatId) {
        const now = this.clock();
        const known = this.names.get(boatId);
        const complete = known && known.name && known.shipType != null;
        if (known && now - known.checkedAt < (complete ? NAME_REFRESH_MS : NAME_RETRY_MS)) return;
        let name = null;
        let shipType = null;
        try {
            const v = this.app.getPath(context + '.name');
            name = typeof v === 'string' ? v : v && typeof v.value === 'string' ? v.value : null;
            const t = this.app.getPath(context + '.design.aisShipType');
            const tv = t && t.value !== undefined ? t.value : t;
            const id = tv && typeof tv === 'object' ? Number(tv.id) : NaN;
            shipType = Number.isInteger(id) && id > 0 ? id : null;
        } catch (e) {
            this.app.debug(`AIS name lookup failed: ${e && e.message}`);
        }
        name = name && name.trim() ? name.trim() : (known?.name ?? null);
        shipType = shipType ?? known?.shipType ?? null;
        this.names.set(boatId, {name, shipType, checkedAt: now, context});
        if (name && name !== known?.name) this.onName(boatId, name);
        if (shipType != null && shipType !== known?.shipType) this.onShipType(boatId, shipType);
    }

    /** Look up again every boat heard that still lacks a name or type (throttled as above). */
    sweep() {
        for (const [boatId, k] of this.names) if (!(k.name && k.shipType != null)) this._lookupName(k.context, boatId);
    }

    /** Forget the names and types passed on, so each is looked up and passed on again. */
    forgetNames() {
        this.names.clear();
    }

    stop() {
        if (this.sweepTimer) clearInterval(this.sweepTimer);
        this.sweepTimer = null;
        this.coalescer.flushAll();
        this.unsubscribes.forEach((f) => f());
        this.unsubscribes = [];
    }
}

/**
 * Own vessel adapter. Unlike an AIS report, our own state does not arrive as one update:
 * over NMEA 0183 each sentence is its own update with its own timestamp (GGA, GLL and
 * RMC positions carry the sentence time; VTG COG/SOG and HDG heading the receive time,
 * the heading at up to 10 Hz), so grouping values by timestamp (Coalescer) made samples
 * with a position and no COG or SOG (Kanreki, Cabbage Tree 2026).
 *
 * Instead the latest value of each path is kept with when it arrived, and a position
 * yields a sample, stamped with its time, carrying the latest COG, SOG and heading if they
 * arrived within freshMs. The sample is made windowMs after the position (at once if a
 * position with a new time comes first), so values of the same update, delivered per
 * path, are in it. Another sample for the same time is made only if its COG or SOG
 * differs (bounding the journal): from the Zeus, GGA gives a sample with the last
 * second's COG and SOG, GLL none, and RMC one with its own, which replaces it in OwnState.
 * A path set to null (an invalid fix) counts as unknown, not as its older value.
 */
const OWN_PATHS = {
    'navigation.position': 'position',
    'navigation.courseOverGroundTrue': 'cogRad',
    'navigation.speedOverGround': 'sogMs',
    'navigation.headingTrue': 'headingRad'
};

class OwnAdapter {
    /**
     * @param {object} app Signal K server app
     * @param {(sample: object) => void} onSample
     * @param {object} [opts]
     * @param {number} [opts.freshMs=5000] how long a COG, SOG or heading stays usable
     * @param {number} [opts.windowMs=50] wait after a position for the rest of its update
     */
    constructor(app, onSample, {freshMs = 5000, windowMs = 50} = {}) {
        this.app = app;
        this.onSample = onSample;
        this.freshMs = freshMs;
        this.windowMs = windowMs;
        this.unsubscribes = [];
        this.latest = {}; // key -> {value, t (update timestamp), at (arrival)}
        this.timer = null;
        this.last = null; // the last sample made
    }

    start() {
        this.app.subscriptionmanager.subscribe(
            {
                context: 'vessels.self',
                subscribe: Object.keys(OWN_PATHS).map((p) => ({path: p, policy: 'instant'}))
            },
            this.unsubscribes,
            (err) => this.app.error(`Own subscription error: ${err}`),
            (delta) => {
                try {
                    this.accept(delta);
                } catch (e) {
                    this.app.debug(`Own delta ignored: ${e && e.message}`);
                }
            }
        );
    }

    /** Feed one subscription delta. Never throws on malformed input. */
    accept(delta) {
        if (!delta || !Array.isArray(delta.updates)) return;
        const at = Date.now();
        for (const update of delta.updates) {
            const t = Date.parse(update && update.timestamp);
            if (!Number.isFinite(t) || !Array.isArray(update.values)) continue;
            // A position at a new time completes the pending sample.
            const pos = this.latest.position;
            const hasPos = update.values.some((pv) => pv && pv.path === 'navigation.position');
            if (this.timer && hasPos && pos && pos.t !== t) this._emit();
            for (const pv of update.values) {
                const key = pv && OWN_PATHS[pv.path];
                if (!key) continue;
                let value = pv.value;
                if (key === 'position') {
                    const ok = value && Number.isFinite(value.latitude) && Number.isFinite(value.longitude);
                    value = ok ? {latitude: value.latitude, longitude: value.longitude} : null;
                } else if (!Number.isFinite(value)) value = null;
                this.latest[key] = {value, t, at};
                if (key === 'position' && value && !this.timer) {
                    this.timer = setTimeout(() => this._emit(), this.windowMs);
                }
            }
        }
    }

    _emit() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        const pos = this.latest.position;
        if (!pos || !pos.value) return;
        const fresh = (key) => {
            const e = this.latest[key];
            return e && e.value != null && Math.abs(pos.at - e.at) <= this.freshMs ? e.value : null;
        };
        const s = {
            t: pos.t,
            lat: pos.value.latitude,
            lon: pos.value.longitude,
            cogRad: fresh('cogRad'),
            sogMs: fresh('sogMs'),
            headingRad: fresh('headingRad')
        };
        const l = this.last;
        if (l && l.t === s.t && l.cogRad === s.cogRad && l.sogMs === s.sogMs) {
            return;
        }
        this.last = s;
        this.onSample(s);
    }

    stop() {
        if (this.timer) this._emit();
        this.unsubscribes.forEach((f) => f());
        this.unsubscribes = [];
    }
}

module.exports = {AisSourceAdapter, OwnAdapter, mmsiOf};
