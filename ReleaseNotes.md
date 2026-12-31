## Unreleased
 + Boats and their dots are drawn alike whatever their fixes come from, solid in the boat's colour
   (tracker fixes were hollow), with an outline only on the boat selected. The popup has a Source line: AIS, tracker (YB) or, for us, instruments.
 + Chart: a key to the relative performance halos, green faster than us and red slower, while they are shown.
 + Chart: View, Range circles: circles round us, labelled in nm. Off at first.
 + Chart: the wind ladder is drawn in a colour for each basemap, dark with a pale edge on OSM and
   Sea, where it was hard to see.
 + Chart: View, Contrast: the pale edges on the wind ladder, range circles and current arrows can be turned off. On at first.
 + Popup: ‹ and › either side of the report's time step it from fix to fix (hold to keep
   going), and the fix it shows is ringed on the Chart, which otherwise stays as it is.
 + The Vectors tab is removed. The Chart's View, COG indicator shows each boat's speed and direction.
 + Chart: View, Current: the ocean current off eastern Australia, as arrows, darker and thicker the stronger, with a legend of the slowest, average and
   fastest shown in knots, from the daily maps of IMOS OceanCurrent (three to four days old; no tide or wind
   drift, and unreliable close to the coast). Off at first; needs internet to fetch, then kept.
   Looking back shows the map of that day: the race's maps are fetched as they come out.
   A label on the chart says how old the map is at the time shown.
   Exporting a review page can include them (Ocean current, in its dialog).
 + Time: hold down ‹ or › to keep stepping, about an hour of the race a second.
 + Time and Period sliders: the page is redrawn as the finger moves, not only when it stops.
   Looking back, tracks for 3 hours either side are held, so most sliding needs no fetch.
 + Chart: the current legend has ‹ and › to step through the days' current maps held. Moving the
   time goes back to the map for the time shown, as does 5 minutes without a step when live.
   ‹ also fetches the days before the race, back to a week before the start.
 + Chart: a turning mark at the top while a radar, satellite or current overlay is on its way, or
   a note that it is not available. Ticking one asks for it at once, not at the next poll.
 + Popup: a bigger x to close it, easier to tap.
 + Popup: its x no longer also taps what is under it, such as a tab.
 + Chart: a larger North arrow, on a disc so it stands out over tracks and map tiles.
 + Less work for a slow computer: once the full resolution window was full of our own samples,
   every poll walked our whole track again. That also left other boats without their distance
   sailed, and finishes not found; both are fixed.
 + The webapp polls every 15 s (was 5 s), not at all while hidden, and is sent only what is new
   (it was sent every track again each minute). While polls fail, or radar or satellite is
   shown, it still polls every 5 s.
 + CYCA to AIS matching is worked out once a minute, not on every poll of every webapp.
 + The track journal is written every 5 s (was 1 s): a power cut loses at most that much.
 + Waypoints are read every 5 minutes (was 30 s), and at once on the Course tab.
 + Boats are coloured by their division of the picked race; with none known, one colour for
   sailing boats and another for other vessels. A key on the Chart.
 + Race: on a phone, a tap on the lower half of a boat's name selects the boat; it opened the
   next mark picker.
 + Chart: the selected boat's track is drawn in full colour, not faded with age, and stays
   when another boat is selected; tap an empty part of the chart to clear them all.
 + Chart: View, Names is now called Labels.
 + Chart: View, Initials: the first letter of each word of the boats' names, a little larger,
   in place of Labels.
 + Popup: the boat's design after its name, for boats in the picked CYCA race, from the race
   site's Yachts page.
 + Popup: text 20% larger.
 + Popup: BTW under COG, the boat's own bearing to its next mark (or the Waypoint).
 + Popup: the boat's TCF.
 + Popup: a TCF box at the top, at first as the TCF box in the Chart's View.
   Ticked, the differences in speed are TCF corrected, and Lead is Lead TCF: the lead
   corrected for TCF, the same as Net on Race, and its change over the period.
 + Popup: a small table: SOG and VMC (VMG with Up a direction), each with the difference from
   us at the time of the boat's report; then COG and
   its difference from ours (+ to the right), range and
   bearing from us, lead toward Up (+ when it is ahead), its change over the period (+ when it gained on us), DTF or DTG, and the report's time. Another boat has two VMC rows: at its
   report, and avg, averaged since its previous one. The next mark and the period's average are gone.
 + CYCA: a tracker slot not published yet is asked for again within minutes, and slots missed
   (published late, the network or the server down, up to 6 hours) are filled in for the
   whole fleet.
 + Chart: with a short period the Average discs no longer all disappear when the latest
   tracker reports are more than 20 minutes old.
 + Course: a boat well offshore that has passed a mark's line is no longer put back on that
   mark when it steers in, which gave it a negative VMC (Green Cape in the Hobart).
 + Course: a boat's newest report has its next mark and distance sailed also when the same
   report arrives twice (a loaded track, then the live feed).
 + Chart: the Instant ring compares a boat's latest report with our latest speed, even when
   ours is newer, rather than with ours at the time of its report. The Average disc and the
   popup's numbers still compare like with like in time.
 + CYCA: a finished boat whose track the feed gives with every point twice (the double handed
   boats in the Sydney Hobart) was shown back at sea, at mid race positions.
 + CYCA: some boats' tracks come from the feed with every point twice, which loaded them at
   half speed with a jump at the end (the double handed boats in the Hobart). They are now
   read right; to correct tracks already loaded, Clear history and load the race again.
 + Show: All in race, every boat known to be in the picked CYCA race, whatever its division.
   It comes from the entry list, so it is there before the results list the divisions.
 + Course: a boat's next mark no longer jumps to a later mark that is nearer in a straight
   line (Hobart from up the coast, before Tasman Island): a later mark is taken only once the
   boat has sailed far enough to have rounded the ones before it. Needs the race start.
 + Race: tap a boat's next mark (ours too) to set it by hand, for when the plugin has it
   wrong. It shows as 'set', on every screen, until the boat rounds that mark, then marks are
   automatic again; Auto goes back at once. Changing the course clears them.
 + Our own popup's VMC is of this moment, from the SOG and COG beside it, so it can no longer
   be higher than our SOG. With Show = Nemeses it could be an average over many minutes.
 + Boats: sorting by VMG or VMC places us by the value our chart shows, with Show = Nemeses too.

## 1.1.1 Relative performance averaged over the period
 + Chart: relative performance averaged over the period. View, Relative performance has two
   boxes, Instant and Average, both on at first. Average is a disc under each boat for how it
   has done over the tails' period; Instant is a ring on the same scale for how it is doing
   now: outside the disc when better now, inside when worse, none when the same. The scale is
   unchanged; only the size shows the value, no longer the strength.
 + Chart: a boat level with us (within 0.1 kn either way) has a grey halo, disc or ring,
   rather than green.
 + Chart: the halos keep growing up to a 2 kn difference, rather than stopping at 1 kn.
 + A selected boat's popup gives its relative performance now and averaged over the period,
   as ΔVMC, ΔVMG or ΔSOG as Up measures, under the ΔSOG line.

## 1.1.0 Weather radar and satellite on the Chart
 + Weather is built into this plugin for now, as a companion to the CYCA races it already
   follows: radar and satellite from the Australian Bureau of Meteorology. As planned for
   Nemesis 2 (Plan-v2.md), future releases will take the weather from another plugin, as
   they will the race tracker, so Nemesis will work for races and waters beyond the CYCA's.
 + Chart: weather radar from the Bureau of Meteorology (Australia). Pick up to 8 radars on
   the new Setup, Weather tab; the server fetches each one's latest image about every 5
   minutes, when it has internet, and only while a browser is showing them. View, Radar
   shows each radar, its coverage, a ring at the range picked beside the basemap (each
   screen its own), and its image. Never exported.
 + Chart: satellite cloud pictures from the Bureau of Meteorology. View, Satellite (off at
   first) lays the latest one over the chart, cloud white and clear sky see-through. A
   selector beside the basemap picks infrared (the default), enhanced infrared, visible or
   true colour, each screen its own.
   The server fetches only the part a Chart is showing, a few small tiles, and only while
   one is. Never exported.
 + Chart: radar and satellite images are fetched only for now, never for a past time, but
   those fetched are kept as long as the track history and shown again when the time is
   moved back. Looking back, the range and picture selectors offer only those held from then.
 + Chart: a Dark basemap, dark slate grey, so satellite cloud stands out.

## 1.0.4 Divisions in Show, wind through a replayed race
 + Show: Div 1, Div 2 and so on, one per division of the picked CYCA race, from its IRC
   results. Read once per race and kept, so they survive a restart without a connection.
 + Fix: a wind reading stamped later than the rest (such as the server's last one from an
   earlier replay run) no longer leaves our track without TWD until the clock reaches it,
   so Upwind, Downwind and the Wind box work back through a replayed race.

## 1.0.3 Relative performance halos on the Chart
 + Chart: a relative performance halo under each other boat, green when it is gaining on us
   and red when losing, larger and stronger up to 1 kn. As sailed, or on corrected time with
   View, TCF; dashed when corrected and the boat has no TCF set. Turned on and off with
   View, Relative performance.
 + Chart View: TCF and Relative performance are on by default, COG indicator off; the
   options are reordered.
 + Setup: Limit chart ranges is now Limit strip chart ranges.
 + Recorded races: official finish times move with the replay, and when the file is
   rewritten the tracker fixes held from the earlier run are dropped.

## 1.0.2 Screenshots in the app store
 + The app store shows the screenshots, in the README and in its screenshot gallery.

## 1.0.1 Export dialog: a permission warning and a choice of sources
 + Export review page now opens a dialog first. It warns that the file holds other boats'
   positions from AIS and race trackers and should not be distributed without appropriate
   permission, and lists each source of tracked boats to tick; an unticked source is left
   out of the file.

## 1.0.0 Raced offshore: a reworked webapp, finishes, full tracks, automatic TCFs and review pages
 + Fix: with NMEA 0183 instruments, our own boat often had no COG or SOG, so "Us" showed no
   speed and our VMG and the boats' Lead dropped out.
 + Tabs: Chart (the Geo tab renamed), Boats, Vectors and Race (the TCF tab renamed), plus a
   ⚙ Setup tab for what is set up before a race: Course and race start, CYCA, Data and About.
 + A compact top bar: title, time, Show and Up. ‹ and › step 10 minutes back and forward, and
   time goes back to the race start. The **?** opens the wiki's webapp guide in place of the
   (i) buttons. Our boat shows by its vessel name
 + Up is kept per tab and lists North, Course, Waypoint, COG, Upwind, Downwind,
   course marks. On Race it is greyed out and shows Course; on Setup it is greyed out.
 + Sorting by tapping a heading on Boats and Race. Tapping a strip chart widens it, then
   doubles the row height. Charts read left to right, newest at the right.
 + The Mode menu is gone: the VMG heading toggles VMG and delta VMG. With Up = North, Boats
   shows SOG and Range in place of VMG and Lead.
 + A selected boat stays selected across tabs and display changes. Its popup has a Nemesis
   box, and with Up = North, COG, Upwind or Downwind its VMC and DTF are along the course.
 + Boats: the first column reads VMC when Up is Course, Waypoint or a mark. Named boats sort before those known only by MMSI.
 + Limit chart ranges (Setup, Data, on by default) keeps Lead, Net, VMG and SOG charts to a
   readable scale.
 + Course: each mark has a gate, so a boat's next mark changes when it rounds, not when it
   wobbles, and VMG no longer dips abeam of a mark passed wide.
 + Finishes: each boat's finish time is recorded (CYCA's official time when available) and
   kept across restarts. A finished boat shows finished, with no VMG or lead, and its
   charts end at its finish.
 + Race: always measured along the course. Sailed over DTF shows the distance each boat has
   sailed since the start, ignoring short tacks, so a finished fleet shows who went the
   longer way. Expected over Actual, each boat's next mark under its name, and after a
   finish Net settles to the result.
 + Chart: basemap selector and a View popup (Course, Wind, TCF, COG indicator, Names, which
   now labels us by vessel name too), SOG/COG lines per boat, course legs dashed, and our
   whole track and the selected boat's back to the start. Moving the time keeps our boat in
   its place on screen.
 + Vectors: boats drawn see-through. The tails are replaced by a TCF box (velocities scaled
   by TCF) and a Wind box (a wind ladder, on by default).
 + Wind ladders on Chart and Vectors show arrows for the way the wind blows.
 + CYCA: IRC TCFs are set automatically when a race is picked (hand-set TCFs are kept), with
   a Reset on Setup. "Load the whole race" reads every boat's full track. Our own tracker
   fixes fill gaps in our instrument track. The race's start is used when no other is set.
   Suggestions still match on a finished race.
 + Review pages: Export on Setup, Data saves the race so far as a single HTML file that
   opens anywhere without a network.
 + Development: `live-feed.js --log0183` replays a raw NMEA 0183 log as the boat's feed.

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
