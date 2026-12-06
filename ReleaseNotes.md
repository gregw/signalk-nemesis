## 1.0.0 Raced offshore: own state fixed, a reworked webapp, full tracks, automatic TCFs and review pages
 + Fix: with our position, COG and SOG from NMEA 0183 (each sentence its own update, heading
   at 10 Hz), our own state often had a position but no COG or SOG: "Us" showed no speed,
   Geo pointed our hull north, and our VMG and the boats' Lead dropped out (Kanreki, Cabbage
   Tree 2026, with the Zeus as the only source). Each own sample now carries the latest COG,
   SOG and heading received in the last 5 s.
 + Development: `live-feed.js --log0183` plays a signalk-server raw NMEA 0183 log as the
   boat's TCP feed, history first then in real time (wiki Development). With `--real` it
   keeps the log's recorded times, and it always says what race start to set on Setup, Course.
 + Review pages: Export on Setup, Data saves one HTML file (new `GET /export`) with the race
   from the start to the chosen time, our track and every boat's, the whole race read from
   CYCA when one is picked. It opens from the file with no network: time, Show, Up, the sorts
   and nemeses can be changed there, nothing is saved, and of Setup only
   About is shown. It opens on the
   Chart, framing the whole course and our whole track.
 + Setup, CYCA: "Load the whole race" reads every boat's tracker track from the race start,
   on request (the live poll reports only boats still racing), and shows how many fixes it
   added. A TCF box on each boat's row.
 + Our own CYCA (YB) fixes fill gaps in our own track where no instrument sample is within
   10 minutes (before a log starts, after it ends, an outage); instruments always win.
   Between fixes our state is dead-reckoned, so VMG, Lead, range and the next mark work from
   the tracker alone.
 + CYCA suggestions compare over the latest hour both boats were heard, so a finished race
   still matches. AIS boats still missing a name are looked up again every 30 s.
 + Named boats come before those known only by number in every list by name (the Pick AIS
   list, Boats and TCF name sorts).
 + The (i) help buttons are gone: the **?** beside the title opens the wiki page Using the
   webapp. The 'Boats shown/total' count is gone, and the time button no longer says how
   long ago a past view is (it is marked as not live). It shows local time; race time is on
   its own line in the time popup. Time goes back to the race start, even before the oldest
   report held. The Boats headings are just VMG and
   Lead (Up says toward what). Our boat shows by its vessel name in place of "Us".
 + A compact top bar: the title and the time button, then Show and Up without labels
   (Up's choices read "↑ Course" and so on), two lines on a phone and one on a wide screen.
 + Up is kept per tab: Boats, Vectors and Chart each remember their own. It is disabled on
   TCF and Setup, which do not use it. Review pages keep each tab's Up.
 + TCF: after a finish, Expected is what the boat still racing can sail in the time it has
   left to be level on corrected time, so Net no longer drifts while Actual shrinks; with
   both finished, Net is the result. The name column keeps one width as the chart layout
   cycles.
 + Review page: opens at the race start; End goes to the export time.
 + Review page: our VMG chart is drawn with Show = Nemeses (our state at each shown boat's
   report times was missing, leaving one point).
 + TCF: tapping a Net chart hides TCF, DTF and Expected/Actual for wider charts, then
   doubles the row height, then goes back. With rows twice as tall, on TCF or Boats, the
   Limit chart ranges limit doubles.
 + The time popup opens at the very top of the page, with an × to close it. ‹ and › either
   side of the time button step 10 minutes back and forward (sized for a finger).
 + Strip charts read left to right, the newest at the right, with the value at the right edge.
 + Boats: the Sort menu is gone; tap a heading to sort. Boat steps through name, SOG, COG
   and range, then each reversed; VMG and Lead sort by that column. A triangle marks the
   sort. Each other boat's row shows its range.
 + Course: each mark has a gate, a line out from it on the outside of the turn (across the
   leg at the start, the finish and a mark passed straight). A boat passes the mark when its
   track crosses the gate and unpasses it if it drifts back over it; otherwise its next mark
   changes only near the next mark, after a long gap, or after an hour of sailing for
   another. Progress to a mark passed wide is measured to its gate, so VMG no longer dips
   and flickers abeam of it (Fingal at 0.9 nm). Before the start it is the first mark. The
   plugin tells the webapp each report's mark from the whole track, so the start of a
   period's window no longer guesses. The finish is not left once reached.
 + Finishes: each boat's finish time, and ours, is recorded (the CYCA results' official time
   when a race is picked, else from the track) and kept across restarts. A finished boat
   shows 'finished', has nothing left to sail and no VMG; between two finished boats there
   is no lead, and Expected stops growing at the later finish. A finished boat stays
   'finished' (with its last fix time) however long after its last report, and its Lead
   and Net charts end at its finish.
 + Boats with Up = North: SOG (or delta SOG) in place of VMG, and lead along our COG at the
   time shown, which the Lead heading names.
 + TCF always works along the course from Setup, Course (Actual, and the VMC behind Expected),
   whatever Up is; with no course it says so.
 + The Absolute/Relative Mode menu is gone. The VMG heading steps through VMG and delta VMG,
   each both ways; delta VMG stays while other columns are sorted, until VMG is tapped again.
 + TCF: tap a heading (Boat, TCF, DTF, Expected, Actual, Net) to sort by it, again to reverse.
   Net, the handicap standing, is the default. The explanation lines at the top are gone.
 + Boats: tap a strip chart to show its column full width, again for rows twice as tall,
   again to go back.
 + Vectors: with another boat selected, only it and we are drawn, ours at its report times.
 + Chart: the basemap is a selector, and the Course, Wind and TCF boxes are in a View popup,
   with two new ones: COG indicator (the SOG/COG lines) and Names (boat names on the chart).
 + Limit chart ranges (Setup, Data, on by default): Lead and TCF Net charts at most 5 nm high
   per hour of period, VMG and SOG at most 10 kn, centred on the latest value when the data
   spans more.
 + TCF: Expected (formerly Should) above Actual in one cell (its heading sorts by Expected,
   then Actual), and each boat's next mark of the course under its name.
 + A selected boat stays selected across tabs, and when the top bar or a heading is used.
 + The Geo tab is renamed Chart. It draws a SOG/COG line from each boat for the period,
   TCF corrected when its TCF box is ticked, and each course leg dashed, a little to the
   right of its direction, so an out-and-back's return leg shows beside the outbound.
 + Vectors: boats drawn see-through, so overlapping boats show. The tails are gone; a TCF
   box scales each boat's velocity by our TCF / its TCF, and a Wind box draws a wind ladder
   (rungs across the wind in kn made good toward it).
 + TCF: Sailed over DTF, the distance each boat has sailed along its track since the start
   (to its finish once finished), so a finished fleet shows who went the longer way. Each
   report in `/tracks` carries it (`sd`, metres). Legs join fixes at least 9 minutes apart,
   so it is the route chosen, not every tack, and AIS and tracker boats compare.
 + Wind ladders (Chart and Vectors): three arrows on the central rung point the way the wind blows.
 + The boat popup has a Nemesis box, to mark or clear a nemesis from any tab.
 + Tabs in the order Chart, Boats, Vectors, Race; Race is the TCF tab renamed.
 + Up lists North, Course, Waypoint, COG, Upwind, Downwind, then the marks of the course.
 + Vectors and Chart: ticking a display box no longer clears the selected boat.
 + Up is plainly greyed out where it does not apply, and says Course on TCF.
 + Chart: our whole track back to the race start as a thin line, and the selected boat's,
   besides the period's tails (new `/trails` endpoint). Our long track is kept at one point
   per thinning interval for the history hours, rebuilt from the journal, where compacted
   segments now keep our thinned positions.
 + Setup, the ⚙ tab, holds what is set up before a race, apart from the tabs used while
   racing: Course (with the race start, moved from TCF), CYCA, and Data (Stale after,
   Clear history and Clear all TCFs), and About (version, and links to the wiki, GitHub,
   npm and Signal K). The time popup keeps only Time and Period.
 + IRC TCFs from CYCA are set automatically when a race is picked, on every boat still at
   1.000 (TCFs set by hand are kept), trying again every 10 minutes until the results list
   them, once per race. "Reset TCFs from CYCA" on Setup, CYCA sets them all, after a confirm.
 + The selected CYCA race's start is used when there is neither a manual start nor
   signalk-racer's. The CYCA feed gives one start per race, not per division (checked on
   the 2026 Cabbage Tree race): set a divisional start by hand on Setup, Course.

## 0.4.0 Handicaps from CYCA, tracker and AIS told apart
 + TCF tab: 'IRC TCFs from CYCA' sets every boat's TCF from the selected CYCA race's IRC
   results, after a confirm that says how many change and what ours becomes. Our own entry
   goes on us, a linked boat on its AIS boat, any other on its CYCA boat and an AIS boat of
   the same name. It needs internet.
 + TCF tab: a DTF column, the distance to finish along the course from the Course tab to its
   last mark, whatever Up is.
 + TCF tab: 'Clear all TCFs', after a confirm. The Net charts have a dot per report.
 + Show 'In range' is now 'AIS in range': a boat with an AIS report within the stale time. A
   tracker fix alone no longer counts.
 + Show = Nemeses draws our own track only at the times of the nemeses' reports (and our
   latest), not at every other boat's. The TCF and VMG figures still use our whole track.
 + Tracker fixes are drawn hollow and AIS fixes solid on Geo and Vectors, with a key. The
   Boats strip charts have a small dot per report: solid for AIS, a ring for the tracker.
 + 'Clear history' in the Time popup forgets every boat's track and ours (names, nemeses,
   TCFs and links are kept); the CYCA boats are read again at once, so nemeses can be
   backfilled. 'Unlink all' on the CYCA tab removes every CYCA link. Both ask first.
 + A new nemesis's history is filled in from the CYCA tracker within seconds. CYCA fixes
   timed in the future are dropped.
 + Recorded races: a file named recorded-race-<key>.json in the plugin's data folder is
   offered on the CYCA tab and served as the feed would, up to now. For testing and replays.
 + Fix: with Up = COG, our newest hull is always on the centre line.

## 0.3.0 CYCA race tracker
 + Optional second source: the CYCA race tracker (the YB units on the Sydney Gold Coast, the
   Hobart and the Blue Water Pointscore races), for boats beyond AIS range. It needs internet.
   The SIs allow reading it while racing (2025 NSGCYR SI 10.3, the BWPS addition to RRS 41).
 + New CYCA tab: pick the race from a menu of current and upcoming races, with the ones we are
   entered in marked. The plugin then polls the race every 10 minutes while it runs.
 + CYCA boats are linked to their AIS boats on the CYCA tab, so the two show as one boat.
   Suggestions come from AIS boats that were in the same place at the same times over the
   last hour, or that have the same name; 'Link all' takes every clear one. Links are kept
   for the next race and can be undone. The tab is highlighted while a likely match is not
   yet linked.
 + A linked boat's tracker positions fill only the gaps in its AIS track (none within 10
   minutes of an AIS report). Nemesis boats are backfilled from their CYCA tracks over the
   display period, so a boat that went out of range, or a period made longer, fills in.
 + Our own CYCA entry is never shown as a competitor.
 + New Course tab: the course for Up = Course is set in the webapp and kept by the plugin for
   every screen. Add waypoints, move them up and down, or import a Signal K route. Waypoint
   marks follow the waypoint if it is moved. `waypointNames` in the plugin config now only
   names the fallback waypoints, and is the course until one is set on the tab.
 + Up = Course picks each boat's next mark by leg: of the marks ahead of it, the closest whose
   leg from the previous mark heads within 100 degrees of its COG. A mark can be listed twice
   (out and back). Before this, boats heading out on an out-and-back course could pick a mark
   meant for the way back and skip the whole out-and-back in their DTF.
 + Up = Upwind and Downwind: VMG and lead along our true wind direction
   (environment.wind.directionTrue), smoothed over 2 minutes (`windSmoothSeconds`). Without
   wind instruments these say 'no wind'.
 + Geo wind ladder in any Up frame when our true wind is known, about 12 rungs across the
   view, with a Wind box to hide it.
 + Geo shows the course from the Course tab whatever Up is, with a Course box to hide it.
 + The Course and CYCA tab pickers are only as wide as their names, with their buttons after.
 + Show = Nemesi is now spelt Nemeses. A screen that had it picked starts on Nemeses, the default.
 + Tests leave no temporary directories behind.

## 0.2.1 Show = Sailing
 + Show = Sailing hides boats of a known non sailing AIS ship type, Pleasure craft (type 37)
   included, and boats under 0.5 kn, unless they are a nemesis or configured.

## 0.2.0 Up = Course
 + Up = Course: the named waypoints in order are the course, and each boat's lead and VMG
   are by its distance to finish along it. Each boat picks its own next mark, shown on the
   Boats tab. The old Course (our COG) is now called COG.
 + VMC to the waypoint from a single report when there is no previous one.
 + The README points at the GitHub release download.

## 0.1.0 First release
 + AIS competitors relative to us, on four tabs: Boats (VMG and lead toward Up, as strip
   charts), TCF (time-on-time Should, Actual and Net), Vectors and Geo.
 + Up = Waypoint (the active next point, or named waypoints, each pickable by hand), COG or
   North.
 + Nemesis boats and their TCFs can be entered in advance in the plugin config; the nemesis
   list, TCFs and track history are kept on the server and survive restarts.
