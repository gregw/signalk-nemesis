'use strict';
/*
 * Nemesis Delta: Signal K server plugin entry point.
 *
 * Layers (keep them distinct):
 *  - Data model paths consumed: other vessels' navigation.position,
 *    courseOverGroundTrue, speedOverGround, name; our own position, COG, SOG,
 *    headingTrue, environment.wind.directionTrue (smoothed, lib/wind.js);
 *    navigation.courseRhumbline|courseGreatCircle.nextPoint.* (raw NMEA
 *    next point); Course API getCourse() and waypoint/route resources (waypoint seam);
 *    navigation.racing.startTime from signalk-racer (start time seam).
 *  - Data model paths published: none yet (brief section 8, Greg's call).
 *  - REST endpoints (read only): /plugins/<id>/* and /signalk/v1/api/nemesis/*.
 *  - PUT handlers (writes): navigation.racing.nemesis.setNemesis, .setTcf, .setTcfs, .setNextMark, .setStartTime
 *    and the others in PUT_PATHS.
 *  - Internal plugin state: TrackStore, OwnState, UserState, StartTime; track history
 *    journaled to <data dir>/journal so it survives a restart (lib/journal.js).
 *
 * The webapp in public/ is served by the server at /<package name>/
 * (signalk-server src/interfaces/webapps.js).
 */

const fs = require('node:fs');
const path = require('node:path');
const {TrackStore, lastArrival} = require('./lib/track-store');
const {OwnState} = require('./lib/own-state');
const {OwnTrail} = require('./lib/own-trail');
const {thinReports} = require('./lib/thin');
const {AisSourceAdapter, OwnAdapter} = require('./lib/ais-adapter');
const {TwdSmoother, WindAdapter} = require('./lib/wind');
const {WaypointSource} = require('./lib/waypoint');
const {UserState, validTcf} = require('./lib/user-state');
const {buildSnapshot, buildTracks, pickReport, OWN_ID} = require('./lib/snapshot');
const {fetchTcfs} = require('./lib/cyca-handicap');
const {fetchFinishTimes} = require('./lib/cyca-finish-times');
// Official finish times are read from the CYCA results this often while a race is picked.
const OFFICIAL_FINISH_MS = 5 * 60e3;
const {AutoTcfs} = require('./lib/cyca-auto-tcf');
const {CycaDivisions, fetchDivisions} = require('./lib/cyca-divisions');
const {CycaDesigns, fetchDesigns} = require('./lib/cyca-designs');
const {Radar, parseRange} = require('./lib/radar');
const {Satellite, parseWant} = require('./lib/satellite');
const {Current} = require('./lib/current');
const exporter = require('./lib/export');
const exportSources = require('./lib/export-sources');
const VERSION = require('./package.json').version;
const {StartTime, RacerStartAdapter} = require('./lib/start-time');
const {Journal} = require('./lib/journal');
const {CycaState} = require('./lib/cyca-state');
const {CycaRaces} = require('./lib/cyca-races');
const {RecordedRaces} = require('./lib/recorded-race');
const {CycaAdapter} = require('./lib/cyca-adapter');
const {mergedView} = require('./lib/cyca-merge');
const {mappingRows} = require('./lib/cyca-mapping');
const {BackfillPlanner} = require('./lib/cyca-backfill');
const {nameKey} = require('./lib/cyca-feed');
const {CourseStore, resolveCourse, routeToMarks, routeList, waypointList} = require('./lib/course');
const {Finishes} = require('./lib/finishes');
const DERIVE = require('./public/derive.js');
// Reports walked for finishes per snapshot (lib/finishes.js): the first walk of a long
// history is spread over several polls.
const FINISH_WALK_BUDGET = 20000;
// How long the snapshot polls share one CYCA to AIS matching.
const MAPPING_HOLD_MS = 60e3;
// Track journal writes (each an fdatasync): a power cut loses at most this much.
const JOURNAL_FLUSH_MS = 5000;

const PLUGIN_ID = 'signalk-nemesis';
const API_PREFIX = '/nemesis';
// PUT handler paths, under our own name within signalk-racer's navigation.racing group.
const PUT_PATHS = {
    setNemesis: 'navigation.racing.nemesis.setNemesis',
    setTcf: 'navigation.racing.nemesis.setTcf',
    setTcfs: 'navigation.racing.nemesis.setTcfs',
    setStartTime: 'navigation.racing.nemesis.setStartTime',
    setCycaRace: 'navigation.racing.nemesis.setCycaRace',
    setCycaLink: 'navigation.racing.nemesis.setCycaLink',
    setCycaNoAis: 'navigation.racing.nemesis.setCycaNoAis',
    setCourse: 'navigation.racing.nemesis.setCourse',
    setNextMark: 'navigation.racing.nemesis.setNextMark',
    clearHistory: 'navigation.racing.nemesis.clearHistory',
    clearTcfs: 'navigation.racing.nemesis.clearTcfs',
    unlinkAllCyca: 'navigation.racing.nemesis.unlinkAllCyca',
    loadCycaRace: 'navigation.racing.nemesis.loadCycaRace',
    setRadar: 'navigation.racing.nemesis.setRadar'
};
const MAX_PERIOD_MS = 24 * 3600e3;
// Our own CYCA fixes fill our track only where no instrument sample is this near.
const OWN_TRACKER_GAP_MS = 10 * 60e3;
// Backfill depth: the longest display period a webapp asked /tracks for lately.
const WANT_PERIOD_DEFAULT_MS = 60 * 60e3;
const WANT_PERIOD_HOLD_MS = 10 * 60e3;

const schema = {
    title: 'Nemesis Delta',
    type: 'object',
    properties: {
        boats: {
            type: 'array',
            title: 'Nemesis boats, entered in advance',
            description:
                'Each is made a nemesis with its TCF when added, or when its TCF here changes; webapp edits ' +
                'are kept across restarts. The name replaces the AIS name in this plugin only.',
            default: [],
            items: {
                type: 'object',
                required: ['mmsi'],
                properties: {
                    mmsi: {type: 'string', title: 'MMSI', pattern: '^[0-9]{9}$'},
                    name: {type: 'string', title: 'Name'},
                    tcf: {type: 'number', title: 'TCF', exclusiveMinimum: 0, maximum: 3}
                }
            }
        },
        staleSeconds: {
            type: 'number',
            title: 'Stale after (seconds without a report)',
            default: 1800,
            minimum: 60
        },
        historyHours: {
            type: 'number',
            title: 'Track history kept, in memory and on disk (hours)',
            description: 'Default 5 days, for long offshore races. Survives a restart.',
            default: 120,
            minimum: 1
        },
        recentHours: {
            type: 'number',
            title: 'Full resolution window (hours)',
            description:
                'History newer than this keeps every report and our own state at full rate. ' +
                'Older history is thinned to one report per boat per thinning interval.',
            default: 6,
            minimum: 0.25
        },
        thinSeconds: {
            type: 'number',
            title: 'Thinning interval for older history (seconds)',
            default: 120,
            minimum: 10
        },
        maxReportsPerBoat: {
            type: 'number',
            title: 'Maximum reports kept per boat',
            description: 'A hard memory bound on top of the time limits',
            default: 5000,
            minimum: 10
        },
        maxBoats: {
            type: 'number',
            title: 'Maximum boats tracked',
            default: 500,
            minimum: 1
        },
        ownSampleSeconds: {
            type: 'number',
            title: 'Minimum interval between stored own-state samples (seconds)',
            default: 1,
            minimum: 0.1
        },
        windSmoothSeconds: {
            type: 'number',
            title: 'True wind direction smoothed over (seconds)',
            description: 'For Up = Upwind and Downwind: a circular mean of our TWD over this long.',
            default: 120,
            minimum: 1
        },
        tcfVmgSeconds: {
            type: 'number',
            title: 'TCF: smooth VMG to the waypoint over this long (seconds)',
            description:
                "The handicap Should distance is the time owed at the trailing boat's VMG, " +
                'measured over this period to ride through tacks and gybes.',
            default: 600,
            minimum: 60
        },
        maxRaceHours: {
            type: 'number',
            title: 'Ignore a start time older than this (hours)',
            description: "Stops a previous race's start time feeding the TCF numbers of the next race",
            default: 96,
            minimum: 1
        },
        waypointOrder: {
            type: 'string',
            title: 'Next waypoint: which source wins when both are available',
            description:
                'The Course API covers Signal K routes and destinations set in Freeboard-SK. ' +
                'NMEA is the next point sent by the instruments or navigation software (RMB, BWC, PGN 129284).',
            enum: ['course,nmea', 'nmea,course'],
            enumNames: ['Course API, then NMEA', 'NMEA, then Course API'],
            default: 'course,nmea'
        },
        nmeaWaypointStaleSeconds: {
            type: 'number',
            title: 'Ignore an NMEA next point not updated for this long (seconds)',
            default: 30,
            minimum: 1
        },
        waypointNames: {
            type: 'array',
            title: 'Fallback waypoints, looked up by name in the waypoint resources (e.g. made in Freeboard-SK)',
            description:
                'The first one found is the waypoint when neither the Course API nor NMEA has a next ' +
                'point; with none, the waypoint based values (Up = Waypoint, VMC, TCF Should) are not ' +
                'shown. Each one found can be picked as Up in the webapp. The course for Up = Course ' +
                "is set on the webapp's Course tab; until it is, this list is the course.",
            default: ['nemesis'],
            items: {type: 'string', title: 'Name'}
        }
    }
};

/**
 * @param {object} app Signal K server app
 * @param {object} [deps] test seams: {fetch} for the CYCA feed and ocean currents, {bom: {host, port}} for the
 *   Bureau of Meteorology's FTP service (radar and satellite)
 */
module.exports = function (app, deps = {}) {
    const fetchImpl = deps.fetch || globalThis.fetch;
    const plugin = {
        id: PLUGIN_ID,
        name: 'Nemesis Delta',
        description: 'Track how your nemesis boats are sailing relative to you',
        schema
    };

    let state = null; // everything created in start(), dropped in stop()

    plugin.start = function (options) {
        const cfg = withDefaults(options);
        const store = new TrackStore({
            maxReportsPerBoat: cfg.maxReportsPerBoat,
            maxSpanMs: cfg.historyHours * 3600e3,
            maxBoats: cfg.maxBoats
        });
        const own = new OwnState({minIntervalMs: cfg.ownSampleSeconds * 1000, maxSpanMs: cfg.recentHours * 3600e3});
        // Our long track (Geo, back to the race start), thinned as old history is.
        const trail = new OwnTrail({intervalMs: cfg.thinSeconds * 1000, maxSpanMs: cfg.historyHours * 3600e3});
        const journal = new Journal({
            dir: path.join(app.getDataDirPath(), 'journal'),
            retainMs: cfg.historyHours * 3600e3,
            recentMs: cfg.recentHours * 3600e3,
            thinMs: cfg.thinSeconds * 1000,
            flushMs: JOURNAL_FLUSH_MS,
            onError: (e) => app.error(`Track journal: ${e.message}`)
        });
        const userState = new UserState(app.getDataDirPath(), (e) => app.error(`Saving state failed: ${e.message}`));
        userState.applyConfig(cfg.boats);
        // Every source's reports go in the same way: AIS and the CYCA tracker.
        const ingest = (r) => {
            // Our state at their report time travels with the report, so it outlives
            // our own continuous history (kept only for the recent window).
            const us = own.at(r.t);
            const rep = {
                ...r,
                us: us
                    ? {t: us.t, lat: us.lat, lon: us.lon, cogRad: us.cogRad, sogMs: us.sogMs, twdRad: us.twdRad ?? null}
                    : null
            };
            store.add(rep);
            trail.add(rep.us);
            journal.append({k: 'r', ...rep});
        };
        const setName = (id, name) => {
            store.setName(id, name);
            journal.append({k: 'n', id, name});
        };
        const ais = new AisSourceAdapter(app, ingest, setName, Date.now, (id, shipType) => {
            store.setShipType(id, shipType);
            journal.append({k: 'n', id, shipType});
        });
        // Our smoothed true wind direction travels with each own sample (Up = Upwind, Downwind).
        const twd = new TwdSmoother({windowMs: cfg.windSmoothSeconds * 1000});
        const wind = new WindAdapter(app, twd);
        const ownAdapter = new OwnAdapter(app, (s) => {
            const o = {...s, twdRad: twd.at(s.t)};
            trail.add(o);
            if (own.add(o)) journal.append({k: 'o', ...o});
        });
        const startTime = new StartTime({
            dataDir: app.getDataDirPath(),
            maxRaceMs: cfg.maxRaceHours * 3600e3,
            onError: (e) => app.error(`Saving start time failed: ${e.message}`),
            // The selected CYCA race's start, after a manual one and signalk-racer's.
            cyca: () => (state && state.startTime === startTime ? cycaStartOf(state) : null)
        });
        const racerStart = new RacerStartAdapter(app, startTime);
        // The course is set on the webapp's Course tab; until then, the old waypointNames.
        const course = new CourseStore(app.getDataDirPath(), cfg.waypointNames, (e) =>
            app.error(`Saving the course failed: ${e.message}`)
        );
        const onCycaError = (e) => app.error(`Saving CYCA state failed: ${e.message}`);
        const cycaState = new CycaState(app.getDataDirPath(), onCycaError);
        const cycaRaces = new CycaRaces({
            fetch: fetchImpl,
            dataDir: app.getDataDirPath(),
            ourName: () => selfName(app),
            onError: onCycaError
        });
        // Recorded races (recorded-race-<key>.json in the data dir) are offered beside the
        // feed's; picking one serves the feed's requests from its file.
        // A replay rewrites its file with new times each run: the selected race is then
        // picked afresh, so its start is read again and its polls start over. The tracker
        // fixes already held are on the old run's clock (a whole race loaded, or a backfill
        // after Clear history but before the new run wrote the file): they go, from the
        // tracks, our own track and the journal, and the new run's are polled afresh.
        const recorded = new RecordedRaces({
            dataDir: app.getDataDirPath(),
            onChange: (raceId) =>
                setImmediate(() => {
                    if (!state || state.cyca !== cyca || state.cycaState.raceId !== raceId) return;
                    const s = state;
                    s.store.dropSource('cyca');
                    s.own.dropSource('cyca');
                    s.trail.dropSource('cyca');
                    s.ais.forgetNames(); // a boat dropped with its fixes is named again
                    s.journal
                        .drop((r) => (r.k === 'r' || r.k === 'o' || r.k === 'p') && r.src === 'cyca')
                        .catch((e) => app.error(`Dropping old tracker fixes from the journal failed: ${e.message}`));
                    s.filled++; // the webapp refetches its tracks
                    cyca.setRace(null);
                    cyca.setRace(raceId);
                    s.backfillPlanner.reset();
                    s.officialFin = null; // its finishes move with the new start
                })
        });
        /*
         * One of our own CYCA (YB) fixes, as an own sample where the instruments left a gap:
         * none of theirs within OWN_TRACKER_GAP_MS (before a log starts, after it ends, an
         * outage). Instruments always win; the fix keeps src 'cyca' so it draws as one.
         */
        const ownFromTracker = (r) => {
            if (!Number.isFinite(r.t) || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) return;
            const near = own.between(r.t - OWN_TRACKER_GAP_MS, r.t + OWN_TRACKER_GAP_MS);
            if (near.some((x) => x.src !== 'cyca')) return;
            const o = {
                t: r.t,
                lat: r.lat,
                lon: r.lon,
                cogRad: r.cogRad ?? null,
                sogMs: r.sogMs ?? null,
                headingRad: null,
                twdRad: twd.at(r.t),
                src: 'cyca'
            };
            trail.add(o);
            if (own.add(o)) journal.append({k: 'o', ...o});
        };
        const cyca = new CycaAdapter({
            fetch: recorded.fetchWith(fetchImpl),
            onChange: () => {
                if (state && state.cyca === cyca) backfill(state);
            },
            heldT: () => {
                let t = null;
                for (const b of store.all())
                    if (b.id.startsWith('cyca:') && Number.isFinite(b.lastHeard) && !(b.lastHeard <= t))
                        t = b.lastHeard;
                return t;
            },
            ready: () => state && state.cyca === cyca && state.ready,
            onFilled: () => {
                if (state && state.cyca === cyca) state.filled++; // the webapp refetches its tracks
            },
            isHeld: (id, t) => {
                const e = cyca.entries.get(Number(id.slice('cyca:'.length)));
                if (e && nameKey(e.name) === nameKey(selfName(app) || '')) return own.between(t, t).length > 0;
                const b = store.get(id);
                return !!b && b.track.atOrBefore(t)?.t === t;
            },
            onReport: (r) => {
                const e = cyca.entries.get(Number(r.boatId.slice('cyca:'.length)));
                // We are in the fleet too: our own entry is not a competitor, but its fixes
                // fill gaps in our own track (decided 2026-12-06).
                if (e && nameKey(e.name) === nameKey(selfName(app) || '')) return ownFromTracker(r);
                ingest(r);
                // Entries arrive before reports, and the store names only boats it holds.
                const b = store.get(r.boatId);
                if (e && b && b.name !== e.name) setName(r.boatId, e.name);
            }
        });

        state = {
            cfg,
            walkedTo: 0,
            runId: `${process.pid}-${Date.now().toString(36)}`, // /tracks revs are of this run
            store,
            own,
            finishes: new Finishes(app.getDataDirPath(), (e) => app.error(`Saving finishes failed: ${e.message}`)),
            trail,
            setName,
            userState,
            waypoints: new WaypointSource(app, cfg, {ownAt: (t) => own.at(t)}),
            ais,
            ownAdapter,
            wind,
            startTime,
            racerStart,
            journal,
            cycaState,
            cycaRaces,
            recorded,
            cyca,
            course,
            backfillPlanner: new BackfillPlanner(),
            backfilling: false,
            // Load the whole race (Setup, CYCA): {raceId, state: 'reading'|'done'|'failed', added?, error?, t}
            raceLoad: null,
            filled: 0, // bumped when a backfill adds reports: the webapp then refetches tracks
            wantPeriod: {ms: WANT_PERIOD_DEFAULT_MS, at: 0},
            thinTimer: null,
            recordedTimer: null,
            ready: null, // promise: journal loaded
            // Live clock. The replay harness shifts recorded times to wall-clock time.
            clock: () => Date.now()
        };
        ais.start();
        ownAdapter.start();
        wind.start();
        racerStart.start();
        state.waypoints.start();
        // A recorded race is only served once its file is read.
        // IRC TCFs from the CYCA results, set once for each race picked (on boats at 1.000).
        const mine0 = state;
        state.autoTcfs = new AutoTcfs({
            getTcfs: () => cycaTcfs(mine0),
            apply: (t) => userState.setTcfs(t),
            tcfOf: (id) => userState.tcfOf(id),
            isDone: (id) => cycaState.isTcfsDone(id),
            markDone: (id) => cycaState.markTcfsDone(id),
            onError: (e) => app.error(`IRC TCFs from CYCA: ${e.message}`)
        });
        // Each boat's division (Show, Div <n>), read once per race picked and kept on disk.
        state.divisions = new CycaDivisions({
            dataDir: app.getDataDirPath(),
            getDivisions: (raceId) => {
                const feedId = raceId < 0 ? mine0.recorded.feedRaceIdOf(raceId) : raceId;
                if (feedId === null)
                    return Promise.resolve({ok: false, error: 'the recorded race does not name its CYCA race'});
                return fetchDivisions({fetch: mine0.cyca.fetch, raceId: feedId});
            },
            onError: (e) => app.error(`Divisions from CYCA: ${e.message}`)
        });
        // Each boat's design (the popup), likewise, from the race site's Yachts page.
        state.designs = new CycaDesigns({
            dataDir: app.getDataDirPath(),
            getDesigns: (raceId) => {
                const feedId = raceId < 0 ? mine0.recorded.feedRaceIdOf(raceId) : raceId;
                if (feedId === null)
                    return Promise.resolve({ok: false, error: 'the recorded race does not name its CYCA race'});
                return fetchDesigns({fetch: mine0.cyca.fetch, raceId: feedId});
            },
            onError: (e) => app.error(`Designs from CYCA: ${e.message}`)
        });
        // Weather radar images for the Chart (lib/radar.js): nothing is fetched until a radar
        // is picked on Setup, Weather. Its clock is the wall clock: the frames carry real times.
        state.radar = new Radar({
            dataDir: app.getDataDirPath(),
            host: deps.bom && deps.bom.host,
            port: deps.bom && deps.bom.port,
            keepMs: cfg.historyHours * 3600e3, // as long as the track history
            onError: (e) => app.error(`Radar: ${e.message}`)
        });
        state.radar.start();
        // Satellite cloud images (lib/satellite.js): only the tiles a webapp shows, only while
        // one does.
        state.satellite = new Satellite({
            dataDir: app.getDataDirPath(),
            host: deps.bom && deps.bom.host,
            port: deps.bom && deps.bom.port,
            keepMs: cfg.historyHours * 3600e3,
            onError: (e) => app.error(`Satellite: ${e.message}`)
        });
        state.satellite.start();
        // Ocean current maps (lib/current.js): one a day, looked for only while a webapp shows them.
        state.current = new Current({
            dataDir: app.getDataDirPath(),
            fetch: fetchImpl,
            onError: (e) => app.error(`Current: ${e.message}`)
        });
        state.current.start();
        recorded.scan().then(() => {
            if (state && state.cyca === cyca) {
                cyca.setRace(cycaState.raceId);
                state.autoTcfs.setRace(cycaState.raceId);
                state.divisions.setRace(cycaState.raceId);
                state.designs.setRace(cycaState.raceId);
            }
        });
        // A selected recorded race's file is checked every 5 s: a new replay run is picked
        // up at once, not at the next 10 minute poll.
        state.recordedTimer = setInterval(() => {
            if (state && state.recorded === recorded && state.cycaState.raceId < 0)
                recorded.check(state.cycaState.raceId);
        }, 5e3);
        state.recordedTimer.unref?.();
        registerPutHandlers();
        app.setPluginStatus('Loading track history');

        // Live ingest runs while history loads; the stores accept out-of-order data.
        const mine = state;
        mine.ready = journal
            .load(
                (rec) => applyRecord(mine, rec),
                () => state !== mine
            )
            .then((n) => {
                if (state !== mine) return;
                store.thin(mine.clock(), cfg.recentHours * 3600e3, cfg.thinSeconds * 1000);
                journal.start();
                mine.thinTimer = setInterval(
                    () => store.thin(mine.clock(), cfg.recentHours * 3600e3, cfg.thinSeconds * 1000),
                    60e3
                );
                mine.thinTimer.unref?.();
                app.setPluginStatus(`Started, ${n} history records loaded`);
            })
            .catch((e) => {
                if (state === mine) app.error(`Loading track history failed: ${e.message}`);
            });
    };

    // Replays one journal record into the in-memory stores (never re-journaled).
    function applyRecord(s, rec) {
        if (rec.k === 'r' && typeof rec.boatId === 'string' && Number.isFinite(rec.t)) {
            const {k, ...r} = rec;
            s.store.add(r);
            s.trail.add(r.us); // rebuilds our long track where only reports are left
        } else if (rec.k === 'o' && Number.isFinite(rec.t)) {
            const {k, ...o} = rec;
            s.own.add(o);
            s.trail.add(o);
        } else if (rec.k === 'p') {
            s.trail.add(rec);
        } else if (rec.k === 'n' && typeof rec.id === 'string') {
            if (rec.name !== undefined) s.store.setName(rec.id, rec.name);
            if (rec.shipType !== undefined) s.store.setShipType(rec.id, rec.shipType);
        }
    }

    /** Resolves once track history has been loaded from the journal (used by tests). */
    plugin.whenReady = () => (state ? state.ready : Promise.resolve());

    plugin.stop = function () {
        if (!state) return;
        try {
            state.ais.stop();
        } catch (e) {
            app.debug(e);
        }
        if (state.thinTimer) clearInterval(state.thinTimer);
        if (state.recordedTimer) clearInterval(state.recordedTimer);
        for (const a of [
            state.ownAdapter,
            state.wind,
            state.racerStart,
            state.waypoints,
            state.cyca,
            state.autoTcfs,
            state.divisions,
            state.designs,
            state.radar,
            state.satellite,
            state.current,
            state.journal
        ]) {
            try {
                a.stop();
            } catch (e) {
                app.debug(e);
            }
        }
        state = null;
    };

    /*
     * Writes are Signal K PUT handlers, as in signalk-racer: reachable over the
     * WebSocket or as REST PUT /signalk/v1/api/vessels/self/<path> with body {value}.
     * The server checks write permission (signalk-server 2.30.0 dist/put.js
     * shouldAllowPut). A plugin router PUT under /signalk/v1/api cannot work: the
     * server's own data model PUT route is registered first and answers 400.
     */
    function registerPutHandlers() {
        app.registerPutHandler('vessels.self', PUT_PATHS.setNemesis, (ctx, path, value) =>
            command(() => {
                if (!value || typeof value.id !== 'string' || typeof value.nemesis !== 'boolean')
                    return complete(400, 'value must be {id: string, nemesis: boolean}');
                const s = state;
                return s.userState.setNemesis(value.id, value.nemesis).then(() => {
                    backfill(s); // a new nemesis may have gaps the tracker can fill
                    return complete(200, 'OK');
                });
            })
        );
        app.registerPutHandler('vessels.self', PUT_PATHS.setTcf, (ctx, path, value) =>
            command(() => {
                if (!value || typeof value.id !== 'string' || !validTcf(value.tcf))
                    return complete(400, 'value must be {id: string, tcf: number in (0, 3]}');
                return state.userState.setTcf(value.id, value.tcf).then(() => complete(200, 'OK'));
            })
        );
        // value {tcfs: {boatId: tcf}} sets several at once (the IRC TCFs from CYCA); all or none.
        app.registerPutHandler('vessels.self', PUT_PATHS.setTcfs, (ctx, path, value) =>
            command(() => {
                const t = value && value.tcfs;
                if (!t || typeof t !== 'object' || Array.isArray(t) || !Object.values(t).every(validTcf))
                    return complete(400, 'value must be {tcfs: {id: tcf in (0, 3]}}');
                return state.userState.setTcfs(t).then(() => complete(200, 'OK'));
            })
        );
        // value {raceId: integer} selects the CYCA race to poll; {raceId: null} turns it off.
        app.registerPutHandler('vessels.self', PUT_PATHS.setCycaRace, (ctx, path, value) =>
            command(() => {
                if (!value || !(value.raceId === null || Number.isInteger(value.raceId)))
                    return complete(400, 'value must be {raceId: integer|null}');
                state.cyca.setRace(value.raceId);
                state.backfillPlanner.reset();
                const s = state;
                return state.cycaState.setRace(value.raceId).then(() => {
                    if (state === s) {
                        s.autoTcfs.setRace(s.cycaState.raceId);
                        s.divisions.setRace(s.cycaState.raceId);
                        s.designs.setRace(s.cycaState.raceId);
                    }
                    return complete(200, 'OK');
                });
            })
        );
        // value {name: CYCA boat name, mmsi: string} links it (kept across races); mmsi null unlinks.
        app.registerPutHandler('vessels.self', PUT_PATHS.setCycaLink, (ctx, path, value) =>
            command(() => {
                if (
                    !value ||
                    typeof value.name !== 'string' ||
                    !(value.mmsi === null || typeof value.mmsi === 'string')
                )
                    return complete(400, 'value must be {name: string, mmsi: string|null}');
                try {
                    return state.cycaState.link(value.name, value.mmsi).then(() => complete(200, 'OK'));
                } catch (e) {
                    return complete(400, e.message);
                }
            })
        );
        // value {entryId: integer, noAis: boolean}: the boat has no AIS this race (silences the badge).
        app.registerPutHandler('vessels.self', PUT_PATHS.setCycaNoAis, (ctx, path, value) =>
            command(() => {
                if (!value || !Number.isInteger(value.entryId) || typeof value.noAis !== 'boolean')
                    return complete(400, 'value must be {entryId: integer, noAis: boolean}');
                return state.cycaState.setNoAis(value.entryId, value.noAis).then(() => complete(200, 'OK'));
            })
        );
        // value true: forget every boat's track and our own, in memory and in the journal.
        // Names, nemeses, TCFs, links and the course are kept; boats reappear as they report.
        app.registerPutHandler('vessels.self', PUT_PATHS.clearHistory, (ctx, path, value) =>
            command(async () => {
                if (value !== true) return complete(400, 'value must be true');
                const s = state;
                // After the journal has loaded, or its records would come back.
                await s.ready.catch(() => {});
                if (state !== s) return complete(503, 'plugin restarted');
                s.store.clear();
                s.mapping = null;
                s.own.clear();
                s.trail.clear();
                s.finishes.clear();
                s.ais.forgetNames(); // the store's names went with its boats
                s.backfillPlanner.reset();
                await s.journal.clear();
                s.filled++; // the webapp refetches its tracks
                // The CYCA boats went too, and backfill fills only boats it knows as CYCA
                // boats: have them reported again now, not at the next slot (up to 10
                // minutes away, and then only boats with a new fix)).
                s.cyca.repoll();
                return complete(200, 'OK');
            })
        );
        // value true: every TCF back to 1.000, ours too.
        app.registerPutHandler('vessels.self', PUT_PATHS.clearTcfs, (ctx, path, value) =>
            command(() => {
                if (value !== true) return complete(400, 'value must be true');
                return state.userState.clearTcfs().then(() => complete(200, 'OK'));
            })
        );
        // value {sites: [radar id]}: the radars whose images are
        // fetched for the Chart (Setup, Weather; lib/radar.js). {sites: []} stops fetching.
        app.registerPutHandler('vessels.self', PUT_PATHS.setRadar, (ctx, path, value) =>
            command(() => state.radar.set(value).then((r) => (r.ok ? complete(200, 'OK') : complete(400, r.error))))
        );
        // value true: remove every CYCA link (they are kept across races, by CYCA name).
        // value true: read every CYCA boat's whole track from the start (Setup, CYCA, Load the
        // whole race). The live poll reports only boats still racing, so a race joined late or
        // reviewed after it ended needs this (decided 2026-12-06: a button, not automatic).
        // Answers at once; the progress is in the snapshot's cyca.tracks.
        app.registerPutHandler('vessels.self', PUT_PATHS.loadCycaRace, (ctx, path, value) =>
            command(() => {
                if (value !== true) return complete(400, 'value must be true');
                const s = state;
                if (s.cycaState.raceId === null) return complete(409, 'no CYCA race picked');
                if (s.raceLoad && s.raceLoad.state === 'reading') return complete(409, 'already loading');
                const raceId = s.cycaState.raceId;
                s.raceLoad = {raceId, state: 'reading', t: s.clock()};
                fillRaceTracks(s)
                    .catch((e) => ({error: String((e && e.message) || e)}))
                    .then((r) => {
                        if (state !== s || !s.raceLoad || s.raceLoad.raceId !== raceId) return;
                        s.raceLoad = r.error
                            ? {raceId, state: 'failed', error: r.error, added: r.added || 0, t: s.clock()}
                            : {raceId, state: 'done', added: r.added || 0, t: s.clock()};
                    });
                return complete(200, 'OK');
            })
        );
        app.registerPutHandler('vessels.self', PUT_PATHS.unlinkAllCyca, (ctx, path, value) =>
            command(() => {
                if (value !== true) return complete(400, 'value must be true');
                return state.cycaState.unlinkAll().then(() => complete(200, 'OK'));
            })
        );
        // value {id, mark: index into the course, name?} sets a boat's next mark by hand (id
        // 'self' for ours) from its latest report until it rounds it; mark null: automatic.
        // name, the mark's, guards against a course changed on another screen meanwhile.
        app.registerPutHandler('vessels.self', PUT_PATHS.setNextMark, (ctx, path, value) =>
            command(() => {
                if (!value || typeof value.id !== 'string' || !(value.mark === null || Number.isInteger(value.mark)))
                    return complete(400, 'value must be {id: string, mark: integer|null, name?: string}');
                const s = state;
                if (value.mark === null) return s.course.setNext(value.id, null).then(() => complete(200, 'OK'));
                const m = resolveCourse(s.course.marks, s.waypoints.waypoints())[value.mark];
                if (!m || !m.found) return complete(400, 'no such mark on the course');
                if (typeof value.name === 'string' && value.name !== m.name)
                    return complete(409, 'the course has changed');
                const b = value.id === OWN_ID ? null : viewOf(s).get(value.id);
                const latest = value.id === OWN_ID ? s.own.latest() : b && b.track.latest();
                if (!latest) return complete(404, 'no reports from that boat');
                return s.course.setNext(value.id, value.mark, latest.t).then(() => complete(200, 'OK'));
            })
        );
        // value {marks: [{name, waypointId?, lat?, lon?}]} replaces the course;
        // {routeId} replaces it with that route resource's points.
        app.registerPutHandler('vessels.self', PUT_PATHS.setCourse, (ctx, path, value) =>
            command(async () => {
                if (!value || !(Array.isArray(value.marks) || typeof value.routeId === 'string'))
                    return complete(400, 'value must be {marks: [...]} or {routeId: string}');
                const s = state;
                let marks = value.marks;
                if (typeof value.routeId === 'string') {
                    let route;
                    try {
                        route = await app.resourcesApi.getResource('routes', value.routeId);
                    } catch (e) {
                        return complete(404, `route ${value.routeId} not found`);
                    }
                    try {
                        marks = routeToMarks(route, s.waypoints.waypoints());
                    } catch (e) {
                        return complete(400, e.message);
                    }
                }
                try {
                    await s.course.set(marks);
                } catch (e) {
                    if (e instanceof RangeError) return complete(400, e.message);
                    throw e;
                }
                s.waypoints.refresh();
                return complete(200, 'OK');
            })
        );
        // value {startTime: RFC 3339 string} sets the override; {startTime: null} clears it.
        app.registerPutHandler('vessels.self', PUT_PATHS.setStartTime, (ctx, path, value) =>
            command(() => {
                if (!value || !('startTime' in value)) return complete(400, 'value must be {startTime: string|null}');
                try {
                    return state.startTime.setOverride(value.startTime).then(() => complete(200, 'OK'));
                } catch (e) {
                    return complete(400, e.message);
                }
            })
        );
    }

    // Runs a PUT command; never throws into the server, and refuses when stopped.
    function command(fn) {
        if (!state) return complete(503, 'plugin not running');
        try {
            return Promise.resolve(fn()).catch((e) => complete(500, e.message));
        } catch (e) {
            return complete(500, e.message);
        }
    }

    function complete(statusCode, message) {
        return {state: 'COMPLETED', statusCode, message};
    }

    /*
     * Read-only REST handlers are mounted twice:
     *  - /plugins/signalk-nemesis/* via registerWithRouter. With security on, the server
     *    puts all of /plugins behind admin-only middleware (signalk-server 2.30.0
     *    dist/tokensecurity.js, app.use('/plugins', adminAuthenticationMiddleware)).
     *  - /signalk/v1/api/nemesis/* via signalKApiRoutes (dist/interfaces/plugins.js).
     *    There GET needs read access and PUT needs readwrite (tokensecurity.js
     *    app.put('/signalk/v1/*', writeAuthenticationMiddleware)), so crew devices
     *    with ordinary accounts can use the webapp.
     */
    plugin.registerWithRouter = function (router) {
        addRoutes(router, '');
    };

    plugin.signalKApiRoutes = function (router) {
        addRoutes(router, API_PREFIX);
        return router;
    };

    function addRoutes(router, prefix) {
        // Handlers read `state` on each request: the router outlives start/stop cycles.
        const running = (res) => {
            if (state) return state;
            res.status(503).json({error: 'plugin not running'});
            return null;
        };

        router.get(prefix + '/snapshot', (req, res) => {
            const s = running(res);
            if (!s) return;
            // radar=<km>: this webapp is showing radar images at that range now (lib/radar.js
            // fetches only then); radar=1, as before ranges were picked on the Chart: 128 km.
            if (req.query.radar) s.radar.want(req.query.radar === '1' ? 128 : parseRange(req.query.radar));
            // sat=product,west,south,east,north,degrees a pixel: the satellite product this
            // webapp shows, and the view it shows it in.
            const satView = req.query.sat ? parseWant(req.query.sat) : null;
            if (satView) s.satellite.want(satView);
            const snap = snapshotOf(s, s.clock(), viewOf(s));
            // cur=1: this webapp is showing ocean currents, looking back too: the race's maps,
            // from its start, or with none known from the oldest report held.
            // curback=<stamp>: it steps back from that map: the one before it.
            if (req.query.cur)
                s.current.want(snap.start ? snap.start.t : (snap.oldestT ?? null), String(req.query.curback || ''));
            s.walkedTo = lastArrival(); // everything got so far has its mark and distance sailed
            // Here, not in snapshotOf: radar and satellite images never go into an exported
            // review page. at=<epoch ms>: the time the Chart shows, moved back: the images
            // held near it (never fetched for it).
            const at = Number(req.query.at);
            const t = Number.isFinite(at) && at > 0 ? at : undefined;
            snap.radar = s.radar.summary(t);
            snap.satellite = s.satellite.summary(t, satView);
            snap.current = s.current.summary();
            res.json(snap);
        });

        // Setup, Weather and the Chart: the site list, the picks with their coverage, and the
        // fetching state (lib/radar.js). The site list is read from the Bureau the first time
        // it is asked for, and again with ?refresh=1; ?wait=1 answers once that read is done.
        router.get(prefix + '/radar', (req, res) => {
            const s = running(res);
            if (!s) return;
            const r = s.radar;
            const read = req.query.refresh || (!r.sites.length && !r.sitesTried) ? r.refreshSites() : null;
            if (read && req.query.wait) read.then(() => res.json(r.toJSON()));
            else res.json(r.toJSON());
        });

        // A held radar frame by name (?f=IDR713.T.202612190921.png). Names carry their time, so
        // one never changes: cached by the browser.
        router.get(prefix + '/radar/img', (req, res) => {
            const s = running(res);
            if (!s) return;
            const file = s.radar.framePath(req.query.f);
            if (!file) return res.status(404).json({error: 'no such radar frame'});
            fs.readFile(file, (err, buf) => {
                if (err) return res.status(404).json({error: 'no such radar frame'});
                res.status(200);
                res.setHeader('Content-Type', 'image/png');
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                res.end(buf);
            });
        });

        // Setup, Weather: the satellite fetching state and the newest frames (lib/satellite.js).
        router.get(prefix + '/satellite', (req, res) => {
            const s = running(res);
            if (s) res.json(s.satellite.toJSON());
        });

        // A held satellite tile by name (?f=IDE00431.202612191000.0.14.11.jpg): never changes.
        router.get(prefix + '/satellite/img', (req, res) => {
            const s = running(res);
            if (!s) return;
            const file = s.satellite.tilePath(req.query.f);
            if (!file) return res.status(404).json({error: 'no such satellite tile'});
            fs.readFile(file, (err, buf) => {
                if (err) return res.status(404).json({error: 'no such satellite tile'});
                res.status(200);
                res.setHeader('Content-Type', 'image/jpeg');
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                res.end(buf);
            });
        });

        // A held ocean current map by its stamp (?f=20261226T000000): never changes.
        router.get(prefix + '/current/map', (req, res) => {
            const s = running(res);
            if (!s) return;
            const file = s.current.mapPath(req.query.f);
            if (!file) return res.status(404).json({error: 'no such current map'});
            fs.readFile(file, (err, buf) => {
                if (err) return res.status(404).json({error: 'no such current map'});
                res.status(200);
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                res.end(buf);
            });
        });

        // The review page: one HTML file with the webapp and the data from the race start to
        // toT (default now) baked in (lib/export.js). With a CYCA race picked, every CYCA
        // boat's track is first read from the start (cyca=0 skips it). prefs: the webapp's
        // settings (JSON). exclude: sources of tracked boats to leave out, comma separated
        // (lib/export-sources.js; decided 2026-12-14). current=1: with the ocean current maps
        // of its days (their licence allows it, unlike radar and satellite). One at a time.
        router.get(prefix + '/export', async (req, res) => {
            const s = running(res);
            if (!s) return;
            if (s.exporting) return res.status(409).json({error: 'an export is already running'});
            const now = s.clock();
            const toT = req.query.toT == null || req.query.toT === '' ? now : Math.min(Number(req.query.toT), now);
            if (!Number.isFinite(toT)) return res.status(400).json({error: 'bad toT'});
            let prefs = {};
            if (typeof req.query.prefs === 'string' && req.query.prefs) {
                try {
                    prefs = req.query.prefs.length <= 8192 ? JSON.parse(req.query.prefs) : null;
                } catch (e) {
                    prefs = null;
                }
                if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs))
                    return res.status(400).json({error: 'bad prefs'});
            }
            const exclude = exportSources.parseExclude(req.query.exclude);
            if (!exclude) return res.status(400).json({error: 'bad exclude'});
            s.exporting = true;
            try {
                const data = await exportData(s, {
                    toT,
                    now,
                    prefs,
                    cyca: req.query.cyca !== '0',
                    exclude,
                    current: req.query.current === '1'
                });
                if (state !== s) return res.status(503).json({error: 'plugin restarted'});
                if (data.error) return res.status(data.status).json({error: data.error});
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Content-Disposition', `attachment; filename="${data.fileName}"`);
                if (data.data.current) res.setHeader('X-Current-Maps', String(data.data.current.maps.length));
                await exporter.writeHtml(data.data, (c) => res.write(c));
                res.end();
            } catch (e) {
                app.error(`Export failed: ${e.message}`);
                if (!res.headersSent) res.status(500).json({error: e.message});
                else res.end();
            } finally {
                s.exporting = false;
            }
        });

        // The sources of tracked boats an export would hold, for its dialog: {sources: [{id,
        // label, boats}]}. A picked CYCA race counts even before its tracks are read.
        router.get(prefix + '/export/sources', (req, res) => {
            const s = running(res);
            if (!s) return;
            const also = s.cycaState.raceId !== null ? ['cyca'] : [];
            res.json({sources: exportSources.sourcesOf({view: viewOf(s), own: s.own, also})});
        });

        router.get(prefix + '/tracks', (req, res) => {
            const s = running(res);
            if (!s) return;
            const periodS = Number(req.query.periodS ?? 3600);
            if (!Number.isFinite(periodS) || periodS < 0) return res.status(400).json({error: 'bad periodS'});
            const ids = typeof req.query.ids === 'string' && req.query.ids ? new Set(req.query.ids.split(',')) : null;
            // toT: end of the window (epoch ms, default now), for looking back in history.
            // sinceT: only reports newer than this. after: the rev of an earlier answer for a live
            // window: only what is new since (inc: true). A rev from before a restart, or none:
            // everything.
            const optT = (k) => (req.query[k] == null || req.query[k] === '' ? null : Number(req.query[k]));
            const toT = optT('toT');
            const sinceT = optT('sinceT');
            if ((toT != null && !Number.isFinite(toT)) || (sinceT != null && !Number.isFinite(sinceT)))
                return res.status(400).json({error: 'bad toT or sinceT'});
            const now = s.clock();
            const periodMs = Math.min(periodS * 1000, MAX_PERIOD_MS);
            if (toT == null && sinceT == null) wantPeriod(s, periodMs, now);
            const after = toT == null && sinceT == null ? parseRev(s, req.query.after) : null;
            // Up to the last snapshot's walk: a report got since is sent now without its mark and
            // distance sailed, and again next time with them.
            const rev = `${s.runId}:${s.walkedTo}:${now}`;
            res.json({
                rev,
                ...buildTracks({
                    store: viewOf(s),
                    own: s.own,
                    now,
                    periodMs,
                    toT: toT ?? now,
                    sinceT,
                    ids,
                    markOf: (r) => s.finishes.markOf(r),
                    sailedOf: (r) => s.finishes.sailedOf(r),
                    // Our own track walked again: everything, as our state goes with each report.
                    after: after && s.finishes.rewalkedAt(OWN_ID) > after.arrival ? null : after,
                    rewalkedAt: (id) => s.finishes.rewalkedAt(id)
                })
            });
        });

        // Full tracks for the Geo tab, from the race start to toT (default now): ours, thinned
        // to one point per thinSeconds, and one boat's (?id=), at most one point a minute.
        // Points are [t, lat, lon]. No start time known: none (fromT null).
        router.get(prefix + '/trails', (req, res) => {
            const s = running(res);
            if (!s) return;
            const now = s.clock();
            const toT = req.query.toT == null || req.query.toT === '' ? now : Number(req.query.toT);
            if (!Number.isFinite(toT)) return res.status(400).json({error: 'bad toT'});
            res.json(buildTrails(s, Math.min(toT, now), typeof req.query.id === 'string' ? req.query.id : null));
        });

        router.get(prefix + '/course', (req, res) => {
            const s = running(res);
            if (!s) return;
            res.json({seeded: s.course.seeded, marks: resolveCourse(s.course.marks, s.waypoints.waypoints())});
        });

        // Everything the Course tab can add: the waypoint resources, and the routes to import.
        router.get(prefix + '/course/waypoints', (req, res) => {
            const s = running(res);
            // Read now: the plugin's own reading of them is minutes apart. Never rejects.
            if (s) s.waypoints.refresh().then(() => res.json(waypointList(s.waypoints.waypoints())));
        });

        router.get(prefix + '/course/routes', (req, res) => {
            const s = running(res);
            if (!s) return;
            const list = app.resourcesApi?.listResources;
            if (!list) return res.json([]);
            Promise.resolve()
                .then(() => list.call(app.resourcesApi, 'routes', {}))
                .then(
                    (all) => res.json(routeList(all)),
                    (e) => res.status(502).json({error: `routes: ${e && e.message}`})
                );
        });

        router.get(prefix + '/cyca', (req, res) => {
            const s = running(res);
            if (s) res.json(cycaSummary(s, s.clock()));
        });

        // The race picker's list; ?refresh=1 reads the feed first (the cached list if that fails).
        router.get(prefix + '/cyca/races', (req, res) => {
            const s = running(res);
            if (!s) return;
            const send = () =>
                res.json({
                    ...s.cycaRaces.toJSON(),
                    races: [...s.recorded.listings(), ...s.cycaRaces.races],
                    recordedErrors: s.recorded.errors,
                    selected: s.cycaState.raceId
                });
            if (req.query.refresh) Promise.all([s.cycaRaces.refresh(), s.recorded.scan()]).then(send, send);
            else send();
        });

        // The selected race's IRC TCFs from the feed, each on the boat it applies to here
        // (read only: the webapp confirms, then sets them with setTcfs).
        router.get(prefix + '/cyca/tcfs', (req, res) => {
            const s = running(res);
            if (!s) return;
            cycaTcfs(s).then(
                (r) => (r.error ? res.status(r.status || 502).json({error: r.error}) : res.json(r)),
                (e) => res.status(500).json({error: String((e && e.message) || e)})
            );
        });

        router.get(prefix + '/cyca/mapping', (req, res) => {
            const s = running(res);
            if (!s) return;
            const mapping = cycaMapping(s, s.clock(), true);
            res.json({...cycaSummary(s, s.clock()), ...mapping});
        });

        router.get(prefix + '/user', (req, res) => {
            const s = running(res);
            if (s) res.json(s.userState.toJSON());
        });
    }

    /** What a webapp already has, from the rev of an earlier /tracks answer of this run, or null. */
    function parseRev(s, rev) {
        const [run, arrival, toT] = typeof rev === 'string' ? rev.split(':') : [];
        if (run !== s.runId || !/^\d+$/.test(arrival) || !/^\d+$/.test(toT)) return null;
        return {arrival: Number(arrival), toT: Number(toT)};
    }

    /** Note the period a webapp shows; a longer one than before backfills at once. */
    function wantPeriod(s, periodMs, now) {
        const w = s.wantPeriod;
        const longer = periodMs > w.ms;
        if (longer || now - w.at > WANT_PERIOD_HOLD_MS) s.wantPeriod = {ms: periodMs, at: now};
        else if (periodMs === w.ms) w.at = now;
        if (longer) backfill(s);
    }

    /**
     * Fill gaps in nemesis boats' tracks over the display period from the CYCA tracks
     * (one run at a time; the adapter queues the fetches). Never throws.
     */
    function backfill(s) {
        if (s.backfilling || s.cycaState.raceId === null || !s.cyca.race) return;
        const now = s.clock();
        const jobs = s.backfillPlanner.plan({
            boats: viewOf(s).all(),
            isNemesis: (id) => s.userState.isNemesis(id),
            now,
            periodMs: s.wantPeriod.ms,
            staleMs: s.cfg.staleSeconds * 1000,
            startT: s.cyca.race.startT
        });
        if (!jobs.length) return;
        s.backfilling = true;
        (async () => {
            for (const j of jobs) {
                if (state !== s) return;
                const own = s.store.get('cyca:' + j.entryId);
                const known = (t) => !!own && own.track.atOrBefore(t)?.t === t;
                const added = await s.cyca.fillTrack(j.entryId, j.fromT, j.toT, known);
                if (added > 0) s.filled++;
                s.backfillPlanner.done(j.entryId, j.fromT, now, added);
            }
        })()
            .catch((e) => app.error(`CYCA backfill: ${e.message}`))
            .finally(() => (s.backfilling = false));
    }

    // Tracks with CYCA links applied: a linked CYCA boat shows as its AIS boat.
    function buildTrails(s, toT, id) {
        const st = s.startTime.get();
        if (!st || st.t >= toT) return {fromT: null, toT, own: [], boat: null};
        const pt = (p) => [p.t, +p.lat.toFixed(5), +p.lon.toFixed(5)];
        const own = s.trail.between(st.t, toT).map(pt);
        let boat = null;
        const b = id
            ? viewOf(s)
                  .all()
                  .find((x) => x.id === id)
            : null;
        if (b) {
            const kept = thinReports(
                b.track.between(st.t, toT).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon)),
                60e3
            );
            boat = {id, track: kept.map(pt)};
        }
        return {fromT: st.t, toT, own, boat};
    }

    /**
     * The snapshot at `now` from a store view (the live one, or one cut at an export time).
     * opts (an export leaving sources out): own, an OwnState view; finishes, a Finishes of
     * its own (memory only, so the live record is untouched); noCyca, no CYCA race summary
     * and no official finish times.
     */
    function snapshotOf(s, now, view, opts = {}) {
        const snap = buildSnapshot({
            store: view,
            own: opts.own || s.own,
            userState: s.userState,
            waypoint: s.waypoints.get(),
            start: s.startTime.get(),
            names: s.cfg.names,
            configured: s.cfg.configuredIds,
            namedWaypoints: s.waypoints.namedList(),
            waypointNames: s.cfg.waypointNames,
            tcfVmgMs: s.cfg.tcfVmgSeconds * 1000,
            staleMs: s.cfg.staleSeconds * 1000,
            now
        });
        snap.cyca = opts.noCyca ? null : cycaSummary(s, now);
        // Our vessel name, so the webapp can show it in place of "Us".
        snap.ownName = selfName(app);
        snap.course = resolveCourse(s.course.marks, s.waypoints.waypoints());
        snap.version = VERSION;
        addFinishes(s, snap, view, now, opts);
        if (!opts.noCyca) {
            addDivisions(s, snap);
            addDesigns(s, snap);
            addInRace(s, snap);
        }
        return snap;
    }

    /**
     * The race's divisions (snap.divisions {category, list}) and each boat's (boats[].division,
     * ownDivision): by its CYCA entry, else, like the CYCA TCFs, an AIS boat not linked to
     * another entry by its name.
     */
    function addDivisions(s, snap) {
        const d = s.divisions && s.divisions.get();
        if (!d || d.raceId !== s.cycaState.raceId || !d.list.length) return;
        snap.divisions = {category: d.category ? d.category.name : null, list: d.list};
        for (const b of snap.boats) {
            let div = b.cycaId ? d.byEntry.get(Number(b.cycaId.slice('cyca:'.length))) : undefined;
            if (div === undefined && !b.cycaId && !s.cycaState.nameOf(b.id))
                div = d.byName.get(nameKey(b.aisName || ''));
            if (div !== undefined) b.division = div;
        }
        const own = d.byName.get(nameKey(selfName(app) || ''));
        if (own !== undefined) snap.ownDivision = own;
    }

    /**
     * Each boat's design (boats[].design, ownDesign) from the picked race's site: by its CYCA
     * entry, else an AIS boat by the entry name it is linked to, or its own.
     */
    function addDesigns(s, snap) {
        const d = s.designs && s.designs.get();
        if (!d || d.raceId !== s.cycaState.raceId) return;
        for (const b of snap.boats) {
            const design = b.cycaId
                ? d.byEntry.get(Number(b.cycaId.slice('cyca:'.length)))
                : d.byName.get(s.cycaState.nameOf(b.id) || nameKey(b.aisName || ''));
            if (design) b.design = design;
        }
        const own = d.byName.get(nameKey(selfName(app) || ''));
        if (own) snap.ownDesign = own;
    }

    /**
     * The boats known to be in the picked race (boats[].inRace, snap.raceBoats how many entries
     * are known, for Show, All in race): by CYCA entry, else an AIS boat linked to an entry's
     * name or, not linked, of the same name, as for divisions. From the entry list, so it does
     * not wait for the results, and a boat with no division counts.
     */
    function addInRace(s, snap) {
        if (s.cycaState.raceId === null) return;
        const d = s.divisions && s.divisions.get();
        const known = cycaEntries(s).concat(d && d.raceId === s.cycaState.raceId ? d.entries : []);
        const ids = new Set(known.map((e) => e.entryId));
        const names = new Set(known.map((e) => nameKey(e.name)).filter(Boolean));
        if (!ids.size) return;
        snap.raceBoats = ids.size;
        for (const b of snap.boats) {
            if (
                b.cycaId
                    ? ids.has(Number(b.cycaId.slice('cyca:'.length)))
                    : names.has(s.cycaState.nameOf(b.id) || nameKey(b.aisName || ''))
            )
                b.inRace = true;
        }
    }

    /**
     * Each boat's finish time (boats[].finishT) and ours (ownFinishT), when at or before now,
     * from lib/finishes.js over the course in the snapshot.
     */
    function addFinishes(s, snap, view, now, opts = {}) {
        const f = opts.finishes || s.finishes;
        const off = opts.noCyca ? null : officialFinishes(s);
        f.setCourse(
            snap.course.filter((m) => m.found),
            snap.start ? snap.start.t : null
        );
        // Next marks set by hand: every one, for the webapp to walk the same; on while it holds.
        const next = new Map();
        for (const [id, n] of s.course.next) {
            const k = DERIVE.foundIndex(snap.course, n.mark);
            if (k !== null && n.t <= now) next.set(id, {k, t: n.t});
        }
        f.setNext(next);
        f.allow(opts.finishes ? Infinity : FINISH_WALK_BUDGET); // an export's own walks it all
        const ids = new Set([OWN_ID]);
        // CYCA's official time where it has one (the line is not at the finish mark), else ours.
        const ownOff = off ? off.byName.get(nameKey(selfName(app) || '')) : undefined;
        const ownItems = (opts.own || s.own).between(-Infinity, now);
        const ownT = f.update(OWN_ID, ownItems) ?? null;
        const ownFin = ownOff ?? ownT;
        if (Number.isFinite(ownFin) && ownFin <= now) {
            snap.ownFinishT = ownFin;
            const fix = finishFix(ownItems, ownFin, f);
            if (fix) snap.ownFinishFix = fix;
        }
        const tracks = new Map(view.all().map((b) => [b.id, b.track.items]));
        const upToNow = (items) =>
            !items.length || items[items.length - 1].t <= now ? items : items.filter((r) => r.t <= now);
        for (const b of snap.boats) {
            ids.add(b.id);
            const det = f.update(b.id, upToNow(tracks.get(b.id) || []));
            const entry = b.cycaId ? Number(b.cycaId.slice('cyca:'.length)) : null;
            // Not `off && ... ?? det`: a boat with no CYCA entry would get false, not det.
            const o = off && entry !== null ? off.byEntry.get(entry) : undefined;
            const t = o ?? det;
            if (Number.isFinite(t) && t <= now) {
                b.finishT = t;
                const fix = finishFix(tracks.get(b.id) || [], t, f);
                if (fix) b.finishFix = fix;
            }
        }
        f.keep(ids);
        snap.nextMarks = {};
        for (const id of next.keys()) {
            const items = id === OWN_ID ? ownItems : upToNow(tracks.get(id) || []);
            const r = items[items.length - 1];
            snap.nextMarks[id] = {...s.course.next.get(id), on: !r || f.manualOf(r)};
        }
    }

    /*
     * Where a boat finished: its last report at or before its finish time (a tracker stops
     * short of the line), else its first after. The webapp holds it however long after the
     * finish it is looked at, when no later report is in its window. Binary search. With
     * its distance sailed (sd, m) from the walk (f, lib/finishes.js) when it has one.
     */
    function finishFix(items, t, f) {
        let lo = 0;
        let hi = items.length;
        while (lo < hi) {
            const m = (lo + hi) >> 1;
            if (items[m].t <= t) lo = m + 1;
            else hi = m;
        }
        const r = items[lo - 1] || items[0];
        if (!r || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) return null;
        const p = pickReport(r);
        const sd = f ? f.sailedOf(r) : null;
        if (sd != null) p.sd = sd;
        return p;
    }

    /**
     * The selected race's official finish times, {byEntry: Map(entryId -> t), byName:
     * Map(name key -> t)}, or null. Read in the background (one request at a time) when the
     * race changes and every OFFICIAL_FINISH_MS; never blocks a snapshot.
     */
    function officialFinishes(s) {
        const raceId = s.cycaState.raceId;
        const o = s.officialFin || (s.officialFin = {raceId: null, at: 0, busy: false, data: null});
        if (raceId === null) return null;
        if (o.raceId !== raceId) Object.assign(o, {raceId, at: 0, data: null});
        const now = Date.now();
        if (!o.busy && now - o.at >= OFFICIAL_FINISH_MS) {
            const feedId = raceId < 0 ? s.recorded.feedRaceIdOf(raceId) : raceId;
            o.at = now;
            if (feedId !== null) {
                o.busy = true;
                fetchFinishTimes({fetch: s.cyca.fetch, raceId: feedId})
                    .then((r) => {
                        if (!r.ok || o.raceId !== raceId) return;
                        // A recorded race replayed on another clock: its feed race's finishes
                        // move with it, by the file's start less the feed race's start.
                        let shift = 0;
                        if (raceId < 0) {
                            const recStart = s.recorded.startTOf(raceId);
                            if (!Number.isFinite(recStart) || !Number.isFinite(r.startT)) return;
                            shift = recStart - r.startT;
                        }
                        o.data = {
                            byEntry: new Map(r.finishes.map((f) => [f.entryId, f.t + shift])),
                            byName: new Map(r.finishes.map((f) => [nameKey(f.name), f.t + shift]))
                        };
                    })
                    .catch(() => {})
                    .finally(() => (o.busy = false));
            }
        }
        return o.data;
    }

    /**
     * Reads every CYCA boat's track from fromT to toT into the store (as the backfill does,
     * through the adapter's queue): the whole race. Our own entry is skipped.
     * Resolves {added: fixes added, failed: tracks not read}.
     */
    async function fillWholeRace(s, fromT, toT) {
        let total = 0;
        let failed = 0;
        // Our own entry first: its fixes fill gaps in our own track (onReport).
        const ourKey = nameKey(selfName(app) || '');
        const ours = ourKey ? s.cyca.fleet().filter((e) => nameKey(e.name) === ourKey) : [];
        for (const e of [...ours, ...cycaEntries(s)]) {
            if (state !== s) break;
            const id = 'cyca:' + e.entryId;
            const isOurs = ours.includes(e);
            if (!isOurs && !(s.store.get(id) && s.store.get(id).name) && e.name) s.setName(id, e.name);
            const known = (t) => {
                // Ours: known if kept already, or an instrument sample is near (it would be skipped).
                if (isOurs)
                    return s.own
                        .between(t - OWN_TRACKER_GAP_MS, t + OWN_TRACKER_GAP_MS)
                        .some((x) => x.t === t || x.src !== 'cyca');
                const b = s.store.get(id);
                return !!b && b.track.atOrBefore(t)?.t === t;
            };
            const added = await s.cyca.fillTrack(e.entryId, fromT, toT, known);
            if (added > 0) total += added;
            if (added === null) failed++;
        }
        if (total) s.filled++;
        return {added: total, failed};
    }

    /** Load the whole race: every boat's track from the start to now, once the race is read. */
    async function fillRaceTracks(s) {
        await s.cyca.pollNow(); // the race detail and the entries
        if (state !== s) return {error: 'plugin restarted'};
        const race = s.cyca.race;
        if (!race || !Number.isFinite(race.startT)) return {error: s.cyca.lastError || 'race not read'};
        const now = s.clock();
        if (now < race.startT) return {error: 'the race has not started'};
        if (!s.cyca.fleet().length) return {error: 'no entries read'};
        const r = await fillWholeRace(s, race.startT, now);
        return r.failed ? {added: r.added, error: `${r.failed} tracks not read`} : {added: r.added};
    }

    // An hour before the start is kept: the webapp's windows reach back before the period.
    const EXPORT_LEAD_MS = 3600e3;

    async function exportData(s, {toT, now, prefs, cyca, exclude = new Set(), current = false}) {
        const st = s.startTime.get();
        const startT = st && st.t < toT ? st.t : null;
        const noCyca = exclude.has('cyca');
        if (cyca && !noCyca && s.cycaState.raceId !== null && s.cyca.race && Number.isFinite(s.cyca.race.startT))
            await fillWholeRace(s, Math.min(startT ?? Infinity, s.cyca.race.startT), toT);
        // Sources left out (lib/export-sources.js): views hiding their reports, and finishes
        // walked afresh in memory from what is left.
        const view = exportSources.filterView(viewOf(s), exclude);
        const own = exportSources.filterOwn(s.own, exclude);
        const trail = exportSources.filterTrail(s.trail, exclude);
        const snapOpts = exclude.size ? {own, noCyca, finishes: new Finishes(null)} : {};
        let oldest = Infinity;
        for (const b of view.all()) if (b.track.items.length) oldest = Math.min(oldest, b.track.items[0].t);
        if (!Number.isFinite(oldest)) {
            // No boats (all their sources left out): from our own oldest sample.
            const o = own.between(-Infinity, toT)[0];
            if (o) oldest = o.t;
        }
        const fromT = Math.max(
            startT != null ? startT - EXPORT_LEAD_MS : -Infinity,
            Number.isFinite(oldest) ? oldest : toT
        );
        const rows = exporter.exportRows({view, own, trail, fromT, toT});
        if (rows.rows > exporter.MAX_ROWS)
            return {error: `too much data (${rows.rows} rows): export a shorter time`, status: 413};
        const snapshot = snapshotOf(s, toT, exporter.cutView(view, toT), snapOpts);
        snapshot.oldestT = fromT;
        snapshot.excludedSources = [...exclude];
        // The ocean current maps, when asked: listed in the snapshot as the live one's.
        const cur = current ? await s.current.forExport(startT ?? fromT, fromT, toT) : null;
        if (cur) snapshot.current = {maps: cur.maps, state: 'ok', error: null};
        const listing = snapshot.cyca && snapshot.cyca.listing;
        const name = (listing && listing.name) || (snapshot.ownName ? snapshot.ownName : 'race');
        const stamp = new Date(toT).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
        const slug = String(name)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 40);
        return {
            fileName: `nemesis-${slug || 'race'}-${stamp}Z.html`,
            data: {
                version: exporter.VERSION,
                exportedAt: now,
                fromT,
                toT,
                prefs,
                snapshot,
                boats: rows.boats,
                own: rows.own,
                ...(cur ? {current: cur} : {})
            }
        };
    }

    function viewOf(s) {
        // One view until a report, a name or a link changes: a webapp's snapshot and tracks, and
        // every webapp's, share it.
        const key = `${s.store.rev}:${s.cycaState.rev}`;
        if (!s.view || s.view.key !== key)
            s.view = {key, view: mergedView(s.store, (name) => s.cycaState.linkOf(name))};
        return s.view.view;
    }

    function cycaEntries(s) {
        const ours = nameKey(selfName(app) || '');
        let fleet = s.cyca.fleet();
        // Entries not read yet (offline since a restart): the CYCA boats already in the store.
        if (!fleet.length && s.cyca.raceId !== null)
            fleet = s.store
                .all()
                .filter((b) => b.id.startsWith('cyca:') && b.name)
                .map((b) => ({entryId: Number(b.id.slice(5)), name: b.name, owner: '', club: ''}));
        return ours ? fleet.filter((e) => nameKey(e.name) !== ours) : fleet; // we are not a competitor
    }

    /*
     * The CYCA tab's rows. Matching compares every unlinked entry with every AIS boat, so the
     * snapshot polls (for needsAction) share one result for up to MAPPING_HOLD_MS, until a
     * link, a No AIS mark, the race or the entries change; the tab itself asks for it fresh.
     */
    function cycaMapping(s, now, fresh = false) {
        if (s.cycaState.raceId === null) return {rows: [], needsAction: false};
        const entries = cycaEntries(s);
        const key = `${s.cycaState.rev}:${entries.length}`;
        const c = s.mapping;
        if (!fresh && c && c.key === key && Math.abs(now - c.at) < MAPPING_HOLD_MS) return c.value;
        const value = mappingRows({entries, store: s.store, cycaState: s.cycaState, now});
        s.mapping = {key, at: now, value};
        return value;
    }

    /**
     * The IRC TCFs of the selected race (for a recorded race, of the feed race it was
     * recorded from), each on the boats it applies to here: our own entry on us; a linked
     * entry on its AIS boat; any other on its CYCA boat and on an AIS boat of the same
     * name, if any. {category, rows: [{entryId, name, ids, tcf, current}]} (current: of
     * ids[0]) or {error, status}.
     */
    async function cycaTcfs(s) {
        const raceId = s.cycaState.raceId;
        if (raceId === null) return {error: 'no CYCA race selected', status: 409};
        const feedId = raceId < 0 ? s.recorded.feedRaceIdOf(raceId) : raceId;
        if (feedId === null) return {error: 'the recorded race does not name its CYCA race', status: 409};
        const r = await fetchTcfs({fetch: s.cyca.fetch, raceId: feedId});
        if (!r.ok) return {error: r.error, status: 502};
        const ours = nameKey(selfName(app) || '');
        const aisByName = new Map();
        for (const b of s.store.all()) if (!b.id.startsWith('cyca:') && b.name) aisByName.set(nameKey(b.name), b.id);
        const rows = r.rows.map((x) => {
            const e = s.cyca.entries.get(x.entryId);
            const name = (e && e.name) || x.name;
            const k = nameKey(name);
            const linked = s.cycaState.linkOf(name);
            let ids;
            if (ours && k === ours) ids = [OWN_ID];
            else if (linked) ids = [linked];
            else
                ids = [
                    'cyca:' + x.entryId,
                    ...(aisByName.has(k) && !s.cycaState.nameOf(aisByName.get(k)) ? [aisByName.get(k)] : [])
                ];
            return {entryId: x.entryId, name, ids, tcf: x.tcf, current: s.userState.tcfOf(ids[0])};
        });
        return {category: r.category, rows};
    }

    function cycaSummary(s, now) {
        // race: the adapter's race detail; listing: the picker's row (name, fleet, entered).
        return {
            ...s.cyca.toJSON(),
            raceId: s.cycaState.raceId,
            filled: s.filled,
            links: s.cycaState.links.size,
            listing:
                s.cycaRaces.byId(s.cycaState.raceId) ||
                s.recorded.listings().find((r) => r.raceId === s.cycaState.raceId) ||
                null,
            needsAction: cycaMapping(s, now).needsAction,
            tcfs: s.autoTcfs ? s.autoTcfs.toJSON() : null,
            tracks: s.raceLoad && s.raceLoad.raceId === s.cycaState.raceId ? s.raceLoad : null
        };
    }

    /** The selected CYCA race's start (epoch ms) or null: from its race detail, else its listing. */
    function cycaStartOf(s) {
        const id = s.cycaState.raceId;
        if (id === null) return null;
        if (s.cyca.raceId === id && s.cyca.race && Number.isFinite(s.cyca.race.startT)) return s.cyca.race.startT;
        const l = s.cycaRaces.byId(id) || s.recorded.listings().find((r) => r.raceId === id);
        return l && Number.isFinite(l.startT) ? l.startT : null;
    }

    return plugin;
};

/** Our vessel name: a plain string at self.name (getSelfPath is lodash.get on self, signalk-server 2.30.0). */
function selfName(app) {
    const v = app.getSelfPath('name');
    if (typeof v === 'string') return v;
    return v && typeof v.value === 'string' ? v.value : null;
}

function withDefaults(options) {
    const o = options || {};
    const d = (k) => (Number.isFinite(o[k]) ? o[k] : schema.properties[k].default);
    return {
        staleSeconds: d('staleSeconds'),
        historyHours: d('historyHours'),
        maxReportsPerBoat: d('maxReportsPerBoat'),
        maxBoats: d('maxBoats'),
        ownSampleSeconds: d('ownSampleSeconds'),
        recentHours: Math.min(d('recentHours'), d('historyHours')),
        thinSeconds: d('thinSeconds'),
        maxRaceHours: d('maxRaceHours'),
        tcfVmgSeconds: d('tcfVmgSeconds'),
        windSmoothSeconds: d('windSmoothSeconds'),
        waypointOrder: o.waypointOrder === 'nmea,course' ? 'nmea,course' : 'course,nmea',
        nmeaWaypointStaleSeconds: d('nmeaWaypointStaleSeconds'),
        waypointNames: waypointNames(o),
        ...configuredBoats(o.boats)
    };
}

/**
 * Named waypoints, trimmed, empties dropped. Repeats are kept: the list is also the course,
 * where a mark can be passed twice (out and back). An old single waypointName still works.
 */
function waypointNames(o) {
    let list = schema.properties.waypointNames.default;
    if (Array.isArray(o.waypointNames)) list = o.waypointNames;
    else if (typeof o.waypointName === 'string') list = [o.waypointName];
    const out = [];
    for (const n of list) {
        const t = typeof n === 'string' ? n.trim() : '';
        if (t) out.push(t);
    }
    return out;
}

/**
 * Configured boats, invalid entries dropped, later duplicates ignored.
 * @returns {{boats: {mmsi, name, tcf}[], names: Map<string, string>, configuredIds: Set<string>}} names: mmsi -> configured name
 */
function configuredBoats(list) {
    const boats = [];
    const names = new Map();
    const seen = new Set();
    for (const b of Array.isArray(list) ? list : []) {
        const mmsi = b && String(b.mmsi ?? '').trim();
        if (!/^[0-9]{9}$/.test(mmsi) || seen.has(mmsi)) continue;
        seen.add(mmsi);
        const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : null;
        const tcf = validTcf(b.tcf) ? b.tcf : null;
        boats.push({mmsi, name, tcf});
        if (name) names.set(mmsi, name);
    }
    return {boats, names, configuredIds: seen};
}

module.exports.PLUGIN_ID = PLUGIN_ID;
module.exports.API_PREFIX = API_PREFIX;
module.exports.PUT_PATHS = PUT_PATHS;
module.exports.withDefaults = withDefaults;
