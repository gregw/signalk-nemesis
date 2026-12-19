# Plan: Nemesis 2.0, a race tracker import plugin, and weather from another plugin

Status: draft, started 2026-12-10. Nothing here is built. Items marked `TODO(verify)` have not been checked against signalk-server 2.30.0 (the HALPI2 version); checks so far were against the 2.38.0 install in `/usr/lib/node_modules/signalk-server`.

## 1. Goal

Move race tracker data (CYCA feed, YB) out of Nemesis into a dedicated plugin that publishes it into the Signal K data model under the competitors' own AIS vessel contexts, or a uuid context for a boat explicitly marked No AIS. Nemesis then works from tracked vessels of any source, telling them apart by `$source`.

Benefits: other Signal K clients see tracker positions for AIS boats out of range; Nemesis loses its CYCA specific ingest; other tracker sources can be added as publishers.

## 2. Preconditions

- **Permission (pending).** Greg wrote to YB Tracking (support@ybtracking.com) and the CYCA Sailing Office (sailingoffice@cyca.com.au) on 2026-12-10. Findings so far:
  - YB "Race Viewer & Data Terms of Use" (https://www.ybtracking.com/raceviewerdatatermsofuse) forbid automated access (5.1(a)), republishing or making Tracking Data available through another application (5.1(c)), race monitoring services (5.1(d)) and feed access (7.1) without written authorisation.
  - The 2026-27 CYCA Summer Program, General Conditions of Racing 17.2 (RRS 41 e), as replaced by Permanent Amendment 2 of 1 Dec 2026, lets a boat retrieve data from CYCA event websites and `http://yb.tl/Links/BWPS2026` while racing. It is a racing rule permission to receive, not a licence to redistribute.
- **The importer runs on board.** A shore server polling the feed and sending processed or linked data to the boat risks RRS 41 e)'s ban on information customised for a particular boat.
- **Tracker data stays on board.** It must not reach AIS output (NMEA 2000 or 0183 AIS re-emission) or server-to-server sharing off the boat, unless permission says otherwise.

## 3. Decisions so far (Greg, 2026-12-10)

1. A dedicated plugin imports tracker data as tracked vessels. Working name `signalk-race-tracker` (name not decided). It is one plugin with a source adapter per tracker; the CYCA feed is a variant of YB (CYCA races are YB tracked). It ships with at least three sources, YB, CYCA and one other, so the general core is shaped by more than one feed.
2. **Publish only acknowledged boats.** The importer publishes a tracker boat only when the navigator has acknowledged, for the current race, either a mapping to its AIS MMSI(s) or an explicit **No AIS** mark. Unmapped, unmarked boats are never published: poor identity data is not put into Signal K.
3. Races at Category 2 and 3+ require AIS (2026-27 Summer Program GCR 17.3, Special Regulation 3.29.1), so those boats have an MMSI. An MMSI not yet seen on AIS can be looked up and entered by hand. Some races do not make AIS compulsory; there a boat without AIS can be marked No AIS and is published under a context of its own (6.3).
4. **Mapping page**, as in the current CYCA tab: all known tracker boats, unmapped first, proposed mappings highlighted. MMSIs can be picked from seen AIS boats or entered manually, more than one per boat allowed.
5. **Persistence of mappings.** YB trackers are allocated race by race, so a race mapping is per race. A name to MMSI(s) table is persisted across races and only proposes the mapping next race; it is applied once acknowledged.
6. **Several MMSIs for one boat.** Typically only one is active in a race. If two are active, only one is published to, and it must go stale before publishing switches to the other.
7. Nemesis 2.0 keeps its built-in CYCA fetch, deprecated, and hides it when the importer is detected.
8. **Weather too** (Greg, 2026-12-19). The Bureau of Meteorology radar and satellite built into Nemesis 1.1.0 are a companion to the CYCA races. Later releases take the weather from another plugin, as they will the race tracker, so Nemesis applies beyond CYCA races and Australian waters (7.5).

## 4. What the current plugin does (for reference)

- `lib/cyca-state.js`: links keyed by normalised CYCA name (`nameKey`, `lib/cyca-feed.js:245`) to **one** MMSI, persisted in `cyca-state.json` and applied **automatically** in later races. One MMSI links to at most one name. "No AIS" marks are per race, by `entryId`.
- `lib/cyca-mapping.js`: rows ranked needs-action, unlinked, linked, No AIS; candidates only from AIS boats already seen (`store.all()`), suggested by `lib/cyca-match.js` position matching.
- Differences to resolve: one MMSI becomes MMSI(s); automatic carry-over becomes a proposal to acknowledge; manual MMSI entry; "No AIS" stays, but now means the boat is published under its own uuid context (decision 2), so it must be an explicit choice, distinct from "MMSI not yet known".

## 5. Signal K facts this relies on

Checked in signalk-server 2.38.0 source, `TODO(verify)` on 2.30.0:

- `app.handleMessage(id, delta)` accepts any context; only a missing context or `vessels.self` is rewritten to self (`dist/index.js:453`).
- A source label matching `^[A-Za-z0-9-_.]+$` is kept, otherwise replaced by the plugin id; `$source` is derived from it (`dist/index.js:484-491`).
- An update's own `timestamp` is kept unless `overrideTimestampWithNow` is set (`dist/index.js:512`), so slot times survive.
- AIS contexts are `vessels.urn:mrn:imo:mmsi:<mmsi>` from both N2K (`n2k-signalk/dist/mmsi-context.js`) and VDM (`nmea0183-signalk/dist/hooks/VDM.js:473`).
- One context holds the same path from several sources, each kept under the path's `values[<$source>]`. Source priorities apply only to `vessels.self` (`dist/deltaPriority.js`, `if (delta.context === selfContext)`): on another vessel the exposed value of each path is simply the last to arrive, whatever its timestamp. Paths are independent, so after a tracker fix a boat's position, COG and SOG are the tracker's while `navigation.headingTrue` is still the last AIS one. Seen with `test/sim/tracker-feed.js` (Cabbage Tree 2026, 2026-12-14), where a 6 hour old AIS position also sat over a fresh tracker fix because it was sent later.
- The server's built-in `sk-ais-status` marks every other vessel, a uuid tracker boat included, `sensors.ais.status: unconfirmed` (seen 2026-12-14). So a No AIS context does get an AIS-looking path, not from us (6.3).
- Custom paths (e.g. `racing.*`) on another vessel's context: `TODO(verify)` accepted and served without warnings on 2.30.0.
- `app.getPluginsList()` and `app.registerHistoryProvider` exist in 2.38.0 (`dist/interfaces/plugins.js`). `TODO(verify)` both on 2.30.0, and that `getPluginsList` is reachable from a plugin's app object.

## 6. The importer plugin

### 6.1 Responsibilities

- Race selection, feed polling and backoff (from `lib/cyca-feed.js`, `cyca-races.js`).
- Mapping state and page (from `lib/cyca-state.js`, `cyca-mapping.js`, `cyca-match.js`), reworked per section 3.
- Publishing mapped boats into their AIS contexts.
- History of tracker fixes for the race, served over its own API (or as a history provider, see 5).
- Race metadata: official IRC TCFs, finish times, divisions (from `lib/cyca-handicap.js`, `cyca-auto-tcf.js`, `cyca-finish-times.js`).

### 6.2 Mapping model

- `nameMap`: normalised tracker name to either `mmsi[]` or `{noAis: true, uuid}`, persisted across races. Only proposes.
- `raceMap`: for the selected race, tracker entry id to `mmsi[]` or No AIS, acknowledged by the navigator. Cleared when the race changes.
- Each row is in one of three states: unmapped (not published), mapped to MMSI(s), or marked No AIS. Unmapped is the default; there is no automatic No AIS.
- Proposals, highlighted on the page, in order: `nameMap` hit (an MMSI list or No AIS), then position match against seen AIS boats.
- Acknowledging a race mapping or No AIS mark updates `nameMap` for that name.
- A No AIS boat's uuid is generated once (`urn:mrn:signalk:uuid:<v4>`) and kept in `nameMap`, so the boat has the same context race after race. If it later appears on AIS, the navigator maps it to its MMSI; its uuid context then goes stale and is no longer published to.
- One MMSI maps to at most one entry per race.
- **When a mapping stops applying** (Greg, 2026-12-15):
  - Race change: `raceMap` is cleared (above).
  - An entry's name changes within a race: if it differs only in case and spacing, nothing happens. Otherwise publishing for that entry stops and its row is flagged needs action until the navigator acknowledges it again (a corrected typo or a new sponsor name, or the tracker moved to another boat; only the navigator can tell).
  - An entry drops out of the feed (withdrawn, retired): publishing stops, the mapping is kept in case it returns.
  - A name change matters most where the feed shows no clear race boundary. The YB season link (`yb.tl/Links/BWPS2026`) is one key for the season, while races also have their own keys (Tollgate: `bwps2026_2`). `TODO(verify)` whether that feed keeps tracker ids from race to race; if it does, a name change may be the only sign a tracker now belongs to another boat.
- **Active MMSI** (decision 6): of a boat's mapped MMSIs, the one with the latest AIS report is made active when none is; the active one stays until it is stale (Nemesis `STALE_MIN` equivalent, default 30 minutes), then the most recent other becomes active. With none heard yet, the first listed. Tracker fixes are published only to the active MMSI's context. `TODO(verify)` the stale threshold to use in the importer, and that the switch is persisted so a restart does not flip it.

### 6.3 Publishing

- Context: `vessels.urn:mrn:imo:mmsi:<mmsi>` of the mapped boat's active MMSI; for a boat marked No AIS, `vessels.urn:mrn:signalk:uuid:<uuid>` from `nameMap` (the schema's uuid form, `signalk-schema/schemas/vessel.json`).
- A No AIS context carries `name` and the `racing.*` metadata but nothing that makes it look like an AIS target (no `mmsi`, no `sensors.ais.*`); the server's `sk-ais-status` still adds `sensors.ais.status` (5), so consumers cannot rely on that path to tell AIS boats.
- How other apps show them (tried 2026-12-14 with `test/sim/tracker-feed.js`, Cabbage Tree 2026): Freeboard-SK shows a uuid tracker boat (Min River) without a problem; the Binnacle plotter plugin does not show it. Wanted: Freeboard-SK showing tracker boats in a different colour, told apart by `$source`. Greg has had PRs accepted by Freeboard-SK, so once the importer has more than one source, offer them a PR for it.
- Source: label `<plugin id>.<feed>` (e.g. `.cyca`, `.yb`), so every consumer can tell tracker fixes from AIS.
- Timestamp: the fix time (CYCA: the 10 minute slot, as now).
- Paths: `navigation.position`, `navigation.courseOverGroundTrue` (rad), `navigation.speedOverGround` (m/s); metadata under a custom `racing.*` branch (entry, sail number, division, TCF, DTG/DTL in metres, finish). `TODO(verify)` naming against any existing Signal K convention for racing data.
- **AIS first, never backwards.** For a boat linked to an MMSI, a tracker fix is published only when its own fix time is later than the context's latest AIS position by more than the AIS gap, about 3 minutes (longer than Class B's normal reporting interval: 30 s underway, 3 min slow, per ITU-R M.1371, `TODO(verify)`). The test uses the fix time, not the arrival time, so a late slot fix can never land behind AIS. In AIS range nothing from the tracker gets through: no jump back to an older fix in apps that show only the latest value (Freeboard-SK), no zigzag between the tracker unit and the AIS antenna, and the exposed values stay one coherent AIS fix (5). Out of range, or with patchy AIS, the tracker fills in once AIS has gone quiet. Nemesis applies its own merge rule (7.1) on top. The gap is configurable.
- **Name.** Under an MMSI context the tracker name is published only when the context has no name yet, or one that differs by more than case and spacing (AIS sends `CALIBRE 12`, the tracker `Calibre 12`). AIS sends names only in its static reports, rare from Class B, so a linked boat often has no name otherwise. A No AIS context always gets the name.
- Never into `vessels.self`. Our own entry is published under no context; Nemesis gets it from the importer's API (open, see 9).
- Only the latest fix goes into the data model. History and backfill go through the API.

### 6.4 Persistence

Atomic writes (temp file then rename), as `lib/persist.js`. Survives restart mid-race: selected race, `raceMap`, `nameMap`, active MMSIs, fixes for the race.

### 6.5 Source adapters

One plugin, a core and one adapter per tracker. An adapter could be split into its own plugin later only for heavy dependencies, a different licence or permission terms, or a different maintainer; then the core becomes a shared library so mapping and publishing rules stay identical. Two plugins each writing to the same MMSI contexts under their own rules must be avoided: nothing would coordinate which source is active for a boat.

**Core (general to any tracker):**

- Mapping tracker boats to MMSI(s): per-race acknowledged map, cross-race name map, position-match proposals, manual entry, the mapping page. Trackers identify boats by name or sail number, not MMSI, so this is needed for every source.
- Publishing into the active MMSI's context (or the No AIS uuid context), source label, fix timestamps.
- Deriving SOG and COG from consecutive fixes where a source gives position only (raw YB).
- History and backfill API, persistence, race picker UI.
- Safeguards: on board only, never to AIS output or off-boat sharing.

**Adapter (specific to each tracker):**

- Race discovery and identifiers (CYCA race ids; YB race keys like `bwp2023`).
- Transport, authentication, polling cadence and rate limits (CYCA: 10 minute slot snapshots; YB: its own fix times; others may stream).
- Fields present and their units (CYCA: SOG/COG as strings in knots and degrees, DTG/DTL in nm).
- What the fix time means (CYCA: the slot only; YB: real fix times).
- Entry identity and its stability across races.
- Extras: CYCA's IRC TCFs, official finish times, divisions; others have their own or none.
- The provider's and organiser's terms.

**Adapter interface (sketch):** `listRaces()`, `entries(race)`, `fixes(race, since)` returning normalised fixes `{entryKey, name, sailNo?, t, lat, lon, sogMs?, cogRad?}` in SI, and optional `metadata(race)` (TCFs, finishes, divisions). The core owns polling schedule, backoff, mapping, publishing and storage.

**Sources for the first release:** YB (`yb.tl` feeds), CYCA (feeds.cycaracing.com v2, as today) and one other. Candidates found by search on 2026-12-10, none of their feeds, formats or terms verified: Blue Water Tracks and PredictWind (satellite, offshore), TracTrac (event GPS units; SAP Sailing Analytics has a connector and a documented REST API, https://www.sapsailing.com/sailingserver/webservices/api/v1/), eStela and Kwindoo (phone or app based). Pick the third by which Australian races use it and whether its feed and terms allow this use.

## 7. Nemesis 2.0

### 7.1 Ingest

- Generalise `lib/ais-adapter.js` (currently only contexts matching `^vessels\.urn:mrn:imo:mmsi:(\d{1,9})$`) to also accept `vessels.urn:mrn:signalk:uuid:*` contexts from the importer's source (No AIS boats), keyed by context, and to classify each update by `$source`: AIS or tracker. Other uuid contexts are ignored.
- The merge rules stay in Nemesis and depend on the report's source, not on which seam supplied it: tracker fixes fill only AIS gaps over 10 minutes; "AIS in range" counts AIS only; the Sailing filter is unchanged.
- Review page export (built in 1.x, 2026-12-14): a dialog warns not to distribute the file without appropriate permission and ticks the sources of tracked boats to include (`GET /export/sources`, `/export?exclude=`, `lib/export-sources.js`). In 2.0 its sources come from each report's `$source`, one per importer feed (YB, CYCA, the third), plus AIS.
- **A fix is one source and one time.** Build a report only from position, COG and SOG with the same `$source` and timestamp, and take heading only from that same source and timestamp (an AIS position report carries all four in one update; a tracker fix has no heading). The Coalescer already groups by context and timestamp; it adds `$source`. Never take a path's exposed value on another vessel as part of a fix (5).
- A tracker seam with two implementations: built-in CYCA (deprecated) and Signal K import. Both produce the same normalised reports, keyed by MMSI.

### 7.2 Detecting the importer

- Primary: deltas on `vessels.*` whose `$source` starts with the importer's label.
- Secondary: the importer is installed and enabled (see 5).
- Config `trackerSource: auto | builtin | signalk`, default `auto`.
- Decide at start-up and when the navigator changes it, never mid-race on its own. If the importer goes quiet during a race, warn; do not start the built-in poller. Running both would poll twice and duplicate every boat.
- Start-up ordering: Nemesis may start before the importer publishes anything. `auto` should use the installed-and-enabled check, or wait a grace period, before choosing `builtin`.
- With the importer in use, the CYCA tab hides race picking and mapping and says where tracker data comes from.

### 7.3 Migration

- The importer seeds `nameMap` from Nemesis's `cyca-state.json` links through a documented Nemesis export endpoint, not by reading another plugin's data dir. Idempotent.
- Nemesis journal keys `cyca:<entryId>` for linked boats already resolve to the MMSI; unlinked `cyca:` boats are no longer produced by the importer unless marked No AIS (section 3, decision 2). Seed No AIS entries in `nameMap` only from an explicit current-race mark, never from old unlinked boats. Decide whether old journals keep showing unlinked boats for replay.

### 7.4 Versioning

- 2.0: tracker seam, Signal K import, built-in CYCA deprecated in UI and README.
- 2.x: `auto` prefers the importer.
- 3.0: remove the built-in source.

### 7.5 Weather

- Built in since 1.1.0 (`lib/radar.js`, `lib/satellite.js`, `lib/ftp.js`, `lib/geotiff.js`; the Chart's View, Radar and Satellite; Setup, Weather): Bureau of Meteorology only, fetched only while a webapp shows it, never exported (the Bureau's terms).
- To move to another plugin, as the tracker does (decision 8). Not decided: whether that plugin exists already or is written for this, how it serves images (they are not Signal K data model values), and how Nemesis finds it. Keep the fetch-only-while-shown rule and the no-export rule whichever plugin fetches.
- The same seam pattern as the tracker: a weather seam with the built-in BoM source (deprecated once another exists) and the other plugin.

## 8. Testing

- Unit: mapping model (proposal, acknowledge, race change, MMSI uniqueness), source classification, gap-fill merge by source, detection and its stickiness.
- Real server (2.30.0 under Node 22.22.2, recipe in the project memory): importer and Nemesis together, both orders of start-up, importer disabled mid-race, restart mid-race.
- Replay: Gold Coast 2026 through the AIS simulator with the recorded tracks fed through the importer, compared with 1.x results.
- Browser (Playwright): the mapping page, manual MMSI entry, hidden CYCA tab.

## 9. Open questions (Greg's call)

1. The importer's name.
2. The third source (6.5).
3. Our own tracker entry: how Nemesis gets it (importer API, or a `racing.*` path on `vessels.self`, which would put tracker data on our own context).
4. ~~Whether TCFs and finish times move to the importer or stay CYCA-aware in Nemesis.~~ Decided (Greg, 2026-12-15): the importer only supplies facts from the feed (each boat's official TCF, division and official finish time, via `metadata(race)`), with no judgement about which TCF to use. Nemesis keeps the choice of TCF (manual, auto-apply from the feed, which division), finish detection from tracks with official times preferred, and the whole Race tab. So Nemesis works on AIS alone, and the importer stays free of handicap rules. Of the current Setup, CYCA tab, the race selection and mapping move to the importer; its TCF part stays in Nemesis.
5. Old `cyca:` boats in journals after the upgrade (7.3).
6. Whether to start the Nemesis-side generalisation (7.1) before YB and CYCA reply.
7. Which plugin supplies weather, and how (7.5).
