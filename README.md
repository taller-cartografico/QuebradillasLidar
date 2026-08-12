# Quebradillas — interactive 3D hillshade

An interactive viewer built with [three.js](https://threejs.org/) that renders the
repository's LiDAR DEM as a hillshaded relief model on a black background, with the
parcel boundary, 1-foot contours and a derived runoff network draped over the
surface as unfilled line layers. It switches between a 3D perspective view and a
flat 2D map, carries a cross-section tool that profiles the terrain along any line
you draw, and can swap the bare-earth terrain for the digital surface model —
canopy, roofs, structures — over the same footprint.

This is the same viewer built for [`taller-cartografico/ciales`](https://github.com/taller-cartografico/ciales),
retargeted at a different DEM and a different parcel — see [Porting to a new site](#porting-to-a-new-site)
for what actually changes between the two.

| Source | Role |
| --- | --- |
| `DDEM.tif` | 0.5 m LiDAR DTM (bare earth), 2731 × 1675 px, NAD83(2011) / Puerto Rico (EPSG:6566), elevations 0.42–129.04 m |
| `DSM_Quebradillas.tif` | 1 m LiDAR DSM (first-return surface), 1000 × 1000 px, same CRS family, elevations 3.68–134.35 m |
| `Geojson Finca.geojson` | parcel polygon, catastro 008-059-002-40, Quebradillas |

## Running it

The viewer fetches its data over HTTP, so it needs a server — opening `index.html`
straight off the filesystem will not work (`file://` blocks the texture fetch).

```bash
python3 -m http.server 8000
# then open http://localhost:8000/
```

Everything it needs is committed, including three.js under `vendor/`, so there is no
build step, no npm install, and no network access required at runtime.

## Regenerating the data

`data/` is derived from the two source files and is already committed. Rebuild it
after changing either source:

```bash
pip install -r tools/requirements.txt
python3 tools/prepare_data.py
python3 tools/prepare_contours.py
python3 tools/prepare_water.py
python3 tools/prepare_surface.py
```

`prepare_data.py` writes:

- **`data/terrain.png`** — the DEM as an RGBA image. Elevation is normalised to 16
  bits and packed big-endian across the R (high byte) and G (low byte) channels;
  alpha is the validity mask (the DEM is clipped to an irregular footprint, and
  ~29% of the raster is nodata). The packed channels must be sampled with
  `NearestFilter` — interpolating the low byte across a carry would spike the
  surface.
- **`data/terrain.json`** — grid size, cell size, elevation range, extent, CRS, and
  the convex hull of the cells that carry data (used to frame the camera).
- **`data/boundary.json`** — the parcel reprojected into the DEM's CRS, densified to
  2 m, draped by bilinear sampling of the DEM, and expressed in the viewer's local
  metre grid. Also carries `parcelLabel` (the catastro number, read from the
  source's `NUM_CATAST`/`OLDPID` property) for the footer.

`prepare_contours.py` writes:

- **`data/contours.bin`** — contour polylines as Int16 x/z pairs in the viewer's
  local metre grid, quantised to 5 cm and packed back to back.
- **`data/contours.json`** — the index: for each polyline its elevation in whole
  feet and its vertex count. Elevation is constant along a contour, so it is never
  stored per vertex.

Both accept flags (`--interval-ft`, `--stride`, `--sigma`, `--simplify`); see
`python3 tools/prepare_contours.py --help`.

## Contours

Cut at whole-foot elevations from 2 ft to 422 ft — **421 levels at a 1 ft
interval**. The DEM is smoothed (σ ≈ 1.5 m) before contouring, because raw 0.5 m
LiDAR against a 0.3 m contour interval traces sensor noise rather than landform, and
the result is simplified with a 0.4 m Douglas-Peucker tolerance. That trims
929 K vertices to 96 K — a 0.4 MB payload — with no visible change to the lines.

At full extent the lines still land close enough together to read as a wash, so they
are generated in three tiers and the viewer picks one by zoom level:

| Tier | Interval | Shown when |
| --- | --- | --- |
| major | every 50 ft | always |
| index | every 10 ft | below 1.5 m per pixel |
| fine | every 1 ft | below 0.2 m per pixel |

The **Interval** dropdown overrides this — pick `1 ft — all` to force every level at
any zoom. The contour layer as a whole toggles with **Show contours**, and turning
off **Show hillshade** drops the DEM surface entirely, leaving the contours and the
parcel outline alone on black — a stacked contour model in 3D, a plain contour map
in 2D.

## Surface model (DTM / DSM)

A **Terrain (DTM) / Surface (DSM)** switch at the top of the Terrain group — present
only where a DSM exists for the site; nothing appears here in the Ciales build. DTM
is the bare-earth model everything else in this viewer is built from. DSM is the
first-return surface: canopy, roofs, structures, whatever the laser actually hit.

`prepare_surface.py` resamples the DSM onto the *exact* grid `terrain.png` already
uses — same origin, cell size and dimensions as `terrain.json` — via
`rasterio.warp.reproject` with bilinear resampling. That is the whole trick: once
the two height sources share a grid, switching between them at render time is
nothing but swapping which texture `uHeight` points at and which `zMin`/`zRange`
decode it, with no new geometry, no new UV mapping, and no change to camera framing.
`uZMid` — the vertical reference the whole scene (camera framing, contours,
drainage, the boundary) is built around — never moves, so a DSM's canopy correctly
renders as sitting *above* the DTM ground at its true relative height, rather than
being re-centred around its own range.

Two things worth knowing about this DSM specifically:

- **It only covers 15% of the DTM's tile.** The DSM is a separate 1 km × 1 km
  capture at 1 m resolution, and only the part of it directly over the surveyed
  parcel has real data — the rest of that square is nodata. Toggle to Surface and
  the wider hillside the DTM shows will discard to black; only the parcel's
  immediate footprint renders. The panel notes the exact percentage.
- **Contours, drainage and the boundary stay tied to the DTM always.** They are
  bare-earth products by definition — a contour line under a tree canopy should
  still describe the ground, not the top of the tree — so switching to Surface
  does not re-drape any of them. What you see is the DSM's texture with the DTM's
  reference lines laid over it at their true bare-earth heights, which is also
  what makes the comparison useful: gaps between a contour and the surface above it
  *are* canopy or structure height.

The nodata fill this needed is identical to `prepare_data.py`'s: masked cells are
grown from their nearest valid neighbours before quantising, not left at elevation
0. Skipping that step was the first thing that went wrong building this — every
edge of the DSM's footprint rendered as a near-vertical skirt down to the baseline,
because the discarded fragments' *vertices* were still displaced to 0 and the
shader only discards fragments, not the triangles reaching toward them.

## Runoff / drainage

`prepare_water.py` routes water over the DEM with [pysheds](https://github.com/mdbartos/pysheds):
fill pits → fill depressions → resolve flats → D8 flow direction → flow
accumulation. Cells whose contributing area clears 1,000 m² form the channel
network; it is traced into polylines, split at confluences and wherever the flow
class changes, and simplified. 13.5 km of channel comes to 2.6 K vertices — a 21 KB
payload, written as `data/water.bin` + `data/water.json`.

Nodata is written as a deep moat before routing, so water reaching the tile's
irregular edge drains out rather than ponding against it. Channel weight tracks
contributing area across three bands, selectable from **Channels**:

| Tier | Contributing area | Weight |
| --- | --- | --- |
| minor | 0.1 ha+ | 1.2 px |
| mid | 1 ha+ | 2 px |
| major | 10 ha+ | 3.2 px |

**Accumulation only counts cells inside this tile.** Any channel's real catchment
extends past the DEM, so the 24.9 ha reported for the largest one is a floor, not
the true value. Treat the network as the shape of runoff concentration, not as
calibrated discharge.

## Hypsometric tint

An optional elevation ramp under the hillshade, off by default. The stops run the
conventional green → yellow → brown → pale sweep, but they are spread across the
DEM's *own* 0.4–129 m range rather than an absolute scale — on a global ramp a tile
with 129 m of relief would come out one flat green.

The ramp is baked into a 256 × 1 lookup texture and sampled per fragment from the
elevation texture, not interpolated from the mesh, so the colour bands follow the
DEM instead of the tessellation. It supplies the fully lit colour and the hillshade
modulates it, which keeps the relief readable instead of flooding it with colour. A
legend appears with the ramp and the elevation range in feet.

Contours switch from orange to a warm white while the tint is on: the orange is
tuned for the grey hillshade and collides with the tan high ground, whereas the warm
white holds against green, brown and shadow alike.

## Cross-section tool

**Draw section** arms it. Then either **drag a line across the map** — the
profile updates live under the cursor and the section finishes when you release
— or **click point to point** for a bent section of any number of vertices,
ending with a double-click or Enter. Esc clears. While the tool is armed,
left-drag draws instead of panning; right-drag still pans and the wheel still
zooms.

Elevations come from a CPU-side copy of the heightmap decoded at load, sampled
bilinearly, so a reading is exact rather than interpolated off the display mesh.
The line breaks wherever it crosses the DEM's nodata gaps instead of inventing
ground across them. The chart labels elevation in feet on the left and metres on
the right; hovering it drops a marker on the map at that station.

### Resolution

Three things bound how much of the terrain a section can actually show, and the
tight one is not the one you would guess.

**Sampling** runs at the DEM's own 0.5 m cell — sampling finer only interpolates.
The cap is 20,000 samples and only bounds pathologically long zig-zags; the readout
states the spacing actually achieved.

**Vertical pixels** are the real limit. Even this DEM's more modest 129 m of relief
crosses a chart in a hurry — the chart starts at 240 px tall and its bottom-right
corner drags taller, up to 68% of the window.

**Distance span** is the other one, and it is the strongest lever. Drag across
the chart to zoom into a stretch: the elevation axis refits to just that window,
resolving benches and terraces invisible across the full section. Double-click to
zoom back out. The readout reports the current vertical exaggeration so you know
how stretched what you are looking at is, and both exports follow the zoom — a
zoomed CSV contains only the visible window.

The readout carries length, min, max, relief, net change, cumulative climb and
descent, and mean and maximum slope. Two exports:

- **Download PNG** — the chart re-rendered at 2800 × 1120 with a caption and the
  summary line, not a screenshot of the on-screen panel. Wide enough that even a
  native-resolution profile gets more than a pixel per sample.
- **Download CSV** — every sample as `distance_m, easting_m, northing_m,
  elevation_m, elevation_ft`, with the source, CRS and timestamp in comment
  headers. Eastings and northings are EPSG:6566, ready to drop into CAD or GIS.

The tool switches to 2D on activation and stays there while you draw: picking is
a ray cast onto the ground plane, which only agrees with what you see when the
camera looks straight down at flat terrain. Once the section exists you can
switch back to 3D and it drapes over the relief with everything else.

## PDF export

**Export layered PDF** produces a print-ready, north-up US Letter map with a
base image (hillshade + hypsometric tint, captured at a fixed high resolution
regardless of the current camera) and three vector layers — drainage network,
contours, parcel boundary — each embedded as a genuine PDF **Optional Content
Group (OCG)**. That is the same mechanism QGIS/ArcGIS "export with layers"
uses and the one Adobe Acrobat's own Layers panel reads (View → Show/Hide →
Navigation → Layers): open the file in Acrobat and check or uncheck "Drainage
network" like any other layer. Nothing about the PDF depends on this site or a
live connection once it is downloaded.

Each layer's default shown/hidden state in the PDF mirrors its on-screen
checkbox at the moment of export. The sidebar lists the layers, an elevation
ramp (the base image always carries hypsometric tint, so the ramp is always
shown), a scale bar sized to a round number of metres, a north arrow, and a
footer with source raster, CRS and date.

Built with [pdf-lib](https://pdf-lib.js.org/) (vendored, no bundler) using its
low-level object API: an `/OCProperties` entry on the document catalog lists
the OCGs and their default `ON`/`OFF` state, each OCG is registered in the
page's `/Resources/Properties` dict, and the corresponding content is wrapped
in `/OC /MC0 BDC … EMC` marked-content operators. This only works because the
structure is exactly right — get either part wrong and the layers panel
either does not appear or does nothing, so the technique was verified
structurally (pikepdf) and visually, including toggling a layer via an
independent renderer (PyMuPDF), before being wired into the app.

## How it renders

- The terrain is a `PlaneGeometry` (1024 segments on the long axis) displaced in the
  vertex shader by the heightmap, so mesh density and shading detail are independent
  — the hillshade always samples the full 0.5 m raster no matter how coarse the mesh.
- The hillshade is computed per fragment: Horn's 3 × 3 kernel gives the east and
  north gradients, those become a surface normal, and the normal is dotted with a
  sun direction built from the azimuth/altitude sliders. Gradients are scaled by the
  same vertical exaggeration as the geometry, so the shading always matches the
  relief you see. Fragments over nodata are discarded, leaving the background black.
- The boundary is drawn as fat lines (`Line2`), never as a filled polygon. It is
  drawn twice: once depth-tested, and once as a faint ghost that stays visible when
  a ridge hides part of the parcel. Contours are plain 1 px `LineSegments`, one draw
  call per tier.
- Every draped layer hangs off a single group whose Y scale *is* the vertical
  exaggeration. Geometry carries true elevation relative to the mid-height, so
  flattening the terrain flattens the overlays with it — that is the whole 2D mode.

**2D map mode** swaps in an orthographic camera looking straight down with north up,
drops the mesh displacement to zero, and locks rotation. The hillshade keeps its
exaggeration, since it is computed from the texture rather than the geometry — so
the flat map is a true shaded-relief map, not a flat gray plane. In that mode the
Relief slider controls shading strength alone.

Viewer axes are **+X east, +Y up, +Z south**, origin at the raster's centre — the
same frame both prep scripts write into.

## Controls

| Control | Effect |
| --- | --- |
| 3D / 2D map | perspective orbit, or orthographic top-down map |
| Azimuth / Altitude | sun position driving the hillshade (default 315° / 45°) |
| Terrain (DTM) / Surface (DSM) | which height source drives the hillshade — only shown where a DSM exists |
| Show hillshade | hides the active surface, leaving the line layers on black |
| Hypsometric tint | colours the surface by elevation, with a legend |
| Relief | vertical exaggeration, 0.5×–5× (shading only in 2D) |
| Contrast | tonal spread of the hillshade |
| Show contours / Interval | 1 ft contour layer, auto-thinned by zoom |
| Show runoff / Channels | D8 drainage network, filtered by contributing area |
| Show outline / Ghost when hidden / Width | parcel boundary rendering |
| Draw section / Clear | terrain cross-section tool, with PNG and CSV export |
| Auto-rotate, Reset view | camera |

In 3D, drag to orbit, scroll to zoom, right-drag to pan; in 2D, drag to pan and
scroll to zoom. `window.quebradillas` exposes the scene, both cameras, controls,
and shader uniforms for poking at from the console.

## Porting to a new site

Everything here is generic except two constants — `tools/prepare_data.py`'s `TIF`
and `GEOJSON` — and the place names in `index.html`/`js/main.js`. `vendor/`,
`css/style.css`, `js/profile.js`, and the shape of `js/main.js` carry over
unchanged.

One thing this port needed that Ciales's source data didn't: the parcel GeoJSON
here declares its coordinates in **EPSG:32161**, not the CRS84 (lon/lat) the
GeoJSON spec mandates — common for exports out of a GIS desktop that keep whatever
projected CRS the editor was working in. `prepare_data.py` reads the file's own
`crs` member and reprojects from whatever it names, falling back to CRS84 only when
that member is absent, so the same script now handles both.

`tools/prepare_surface.py` and the surface-model switch are additive: `js/main.js`
soft-fetches `data/surface.json` and simply never shows the control if it 404s, so
a site without a DSM — Ciales, currently — needs no changes at all to stay on the
Ciales codebase unmodified. Pointing the port at a new DSM is the same shape as the
DTM/boundary constants: change `DSM` in `prepare_surface.py`.

## Known limits

- The heightmap must be sampled with `NearestFilter`, so zooming past the DEM's
  native 0.5 m resolution shows visible texel blocking in the hillshade.
- On slopes steeper than about 45° the 1 ft lines are closer than a pixel at any
  practical zoom, and merge into a band. That is the interval, not the renderer.
