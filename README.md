# Nemesis Delta (signalk-nemesis)

A Signal K plugin and webapp that shows how nearby competitors (your nemesis boats) are
sailing relative to you during a race. It answers three questions: who is going faster
toward where we are heading, who is gaining or losing on us, and who is beating us on
handicap. It works from AIS, and for CYCA races it can add the CYCA race tracker for boats
out of AIS range.

| Chart | Boats | Vectors | Race |
| --- | --- | --- | --- |
| ![Chart tab](docs/screenshots/chart.png) | ![Boats tab](docs/screenshots/boats.png) | ![Vectors tab](docs/screenshots/vectors.png) | ![Race tab](docs/screenshots/race.png) |

Six hours into the 2026 Sydney Gold Coast race, from recorded AIS data.

Demo video: [Nemesis Delta on YouTube](https://youtu.be/OIuWYOKStu0).

## Install

In the Signal K admin UI: **Appstore > Available**, find **Nemesis Delta**, **Install**, then
restart the server. Then **Server > Plugin Config > Nemesis Delta**: enable it, and
optionally enter your nemesis boats in advance (MMSI, name, TCF).

The plugin needs Node 22 or newer; the server's Node version is shown at the bottom of the
admin UI. Without internet on the boat, see
[Installing from a package file](https://github.com/gregw/signalk-nemesis/wiki/Installing-from-a-package-file).

## Use

Open the webapp from **Webapps** in the admin UI, or at
`http://<boat computer>:3000/signalk-nemesis/`, on a phone, tablet or the nav PC. Every
screen shares the same nemesis list, TCFs and course, kept on the server.

Across the top:

- **Up**: what the charts measure toward. **Waypoint** (the active waypoint from the chart
  plotter or nav PC), **Course** (the marks set on Setup, Course), **COG**, **North**, or
  **Upwind** / **Downwind** (into or away from our true wind direction, smoothed over 2
  minutes).
- **Time**: live, or step back through the race, and the period the charts show.
- **Show**: which boats appear: nemeses only, sailing boats, all, those in range, or none.

Tap a heading to sort a table, and a boat to keep it selected on every tab.

The tabs (the **?** beside the title links to [Using the webapp](https://github.com/gregw/signalk-nemesis/wiki/Using-the-webapp)):

- **Boats**: each boat's VMG and lead toward Up as strip charts, and its range. Tap a boat's
  icon to make it a nemesis; tap a chart to enlarge it; the VMG heading also switches to
  delta VMG (theirs minus ours).
- **TCF**: time-on-time handicap. See who is beating us on corrected time; TCFs come from the
  CYCA results, or enter them.
- **Vectors**: every boat's speed and direction, with Up at the top.
- **Chart**: the boats on a map, with Up at the top, each with a SOG/COG line as far as it
  sails in the period (optionally TCF corrected), and our track (and the selected boat's)
  back to the start. A halo round each boat shows how it is doing against us: a disc for
  the average over the period, a ring for now, green gaining, red losing, grey level. The OSM and Sea maps need internet. The **Course** box shows the course, and with true wind the **Wind** box
  shows a wind ladder: lines across the wind, in nm upwind of us. **Radar** and
  **Satellite** lay the Bureau of Meteorology's latest rain radar and cloud pictures over the
  map, near now. **Current** shows the ocean current off eastern Australia as arrows, darker the stronger,
  from the daily maps of IMOS OceanCurrent.
- **⚙ Setup**, before the race:
  - **Course**: the race start (from signalk-racer or CYCA, or set it here) and the marks for
    Up = Course. Add waypoints made in your chart app, or import a route.
  - **CYCA**: pick a CYCA race to add tracker positions every 10 minutes and its IRC TCFs
    (needs internet), and link each tracker boat to its AIS boat so they show as one.
  - **Weather**: the Bureau of Meteorology radars and satellite picture for the Chart (needs
    internet; fetched only while a Chart shows them). For now built in as a companion to the
    CYCA races; later releases will take weather from a separate plugin.
  - **Data**: when a boat counts as stale (30 minutes without a report by default: greyed,
    its lines broken), and clearing the history or the TCFs.

## More

The [wiki](https://github.com/gregw/signalk-nemesis/wiki) has every configuration option,
the plugin's interfaces, development and testing, and the project brief. Changes are in
[ReleaseNotes.md](ReleaseNotes.md).
