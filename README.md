# WXER — NEXRAD radar viewer

A MapLibre weather radar app that decodes NWS Level III products in the browser and draws them at native resolution on the GPU.

```sh
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/
```

No API keys or backend. Every data source is public, and all but one allow cross-origin requests. The exception is live flights (adsb.fi), which the dev and preview servers proxy (see Live traffic).

## Desktop app (Electron)

```sh
npm run electron:dev   # Vite + an Electron window, with hot reload
npm run electron       # build, then run the built app in Electron
npm run dist           # installer for this OS in release/ (dist:mac → .dmg, dist:win → NSIS .exe)
```

Build each installer on its own OS. Run `npm run dist:win` on the Windows PC. The builds are unsigned, so macOS Gatekeeper and Windows SmartScreen warn on first launch.

- **Window:** frameless, with the app's own title bar, which fades into the map (`src/desktop.ts`, styles at the end of `src/style.css`).
  - The map runs on underneath the bar, frosted like the islands.
  - The bar shows the title and a UTC clock, and it is the window's drag handle.
  - On macOS the traffic lights sit inset in it. On Windows and Linux it has its own minimise, maximise and close buttons.
  - It hides in full screen (F11, or ⌃⌘F on macOS), and the islands move up into its place.
  - In a browser none of this exists, and the layout is unchanged.
- **Serving:** `electron/main.js` loads `dist/` over a private `app://` scheme rather than `file://`, so absolute paths resolve and settings persist. The scheme also forwards `/adsb/*` to adsb.fi, standing in for the Vite proxy, and answers `/streams.json`.
- **Window state:** window size, position and maximised state are remembered.
- **Links:** external links open in the system browser.
- **Bundling:** every library is bundled by Vite, so all packages are dev dependencies and the packaged app holds only `dist/` and `electron/`.

## What it shows

| Mode | Source | Products |
| --- | --- | --- |
| National | NWS GeoServer (`opengeo.ncep.noaa.gov`), time-enabled WMS | Base reflectivity, composite reflectivity, echo tops, precip type |
| National (archive) | Iowa Environmental Mesonet (IEM) N0Q composite | Reflectivity, years of history |
| Single site | Unidata Level III archive on AWS (`unidata-nexrad-level3`) | All gridded and radial Level III products, every tilt (see below) |
| Forecast | In-browser nowcast model | 0–120 min extrapolation |
| Forecast | NOAA HRRR via IEM tiles | Simulated reflectivity, 15-min steps to 18 h |
| Overlay | `api.weather.gov` | Active storm-based warnings (refreshes every 2 min) |
| Overlay | SPC (`spc.noaa.gov` outlook GeoJSON) | Every SPC outlook with polygons: convective Days 1–8 (Days 1–2 categorical or tornado / wind / hail probability, Day 3 categorical or any severe, Days 4–8 any severe) and fire weather Days 1–2 (wind & RH, dry thunder); significant-severe areas hatched; expired files (SPC leaves the last one up) are reported as out of date rather than drawn; refreshes every 10 min |
| Overlay | `api.weather.gov` products (SWO, FFG) | Mesoscale discussions from SPC and WPC, polygons read from the text; refreshes every 2 min |
| Sounding | Open-Meteo (HRRR, GFS); IEM (balloons) | Pressure-level forecast at a point; observed 00Z/12Z soundings |
| Posts | Bluesky public API; Facebook Page Plugin | `nws.noaa.gov`; local offices' pages |
| Overlay | GOES-East/West GLM on AWS (`noaa-goes16/18/19`, no key) | Lightning flashes, last 5 min (see below) |
| Overlay | GOES-East/West ABI L2 Cloud Cover Layers and Cloud Top Height on AWS (`noaa-goes18/19`, no key) | Real clouds in 3D, hourly (see Satellite clouds) |
| Overlay | NOAA GFS 0.25° low/middle/high cloud cover on AWS (`noaa-gfs-bdp-pds`, no key) | Cloud fill outside GOES coverage |
| Overlay | OpenStreetMap buildings (OpenMapTiles schema) from OpenFreeMap (no key) | 3D buildings from zoom 14 (see 3D buildings) |
| Overlay | ESA WorldCover 2021 v200, 10 m, via Microsoft Planetary Computer (no key; CC BY 4.0: © ESA WorldCover project, contains modified Copernicus Sentinel data processed by the ESA WorldCover consortium); USGS Annual NLCD, 30 m, in the lower 48 (public domain) | Where trees, shrubs and grass grow (see Trees & plants) |
| Models | Poly Haven (CC0) | The plants, photographed from 64 sides each (`public/textures/plants/`) |
| Textures | Poly Haven (CC0) | Walls and roofs (`public/textures/buildings/`, 17 materials) |
| Textures | Poly Haven (CC0) | The rooms behind lit windows, cut from 24 indoor panoramas (`public/textures/rooms.webp`) |
| Texture | ambientCG Rocks006 (CC0) | The 3D track's ballast (`public/textures/ballast.jpg`, 512 px) |
| Overlay | adsb.fi open data (community ADS-B receivers; no key; non-commercial use) | Live aircraft as 3D models (see Live traffic) |
| Overlay | Amtraker v3 (open API over Amtrak's train map; no key) and NTAD Amtrak Routes (BTS / FRA, public domain) | Live Amtrak trains as 3D models, the Amtrak network, 3D track close in |
| Basemap | Satellite: Mapbox Satellite with a token, or MapTiler Satellite with a key (both sub-metre aerials over the US), otherwise EOX Sentinel-2 cloudless 2020 (10 m; no key; CC BY-NC-SA 4.0, non-commercial). Or Photoreal: Google Photorealistic 3D Tiles (needs a key). Or a plain map from CARTO: Gray, Dark or Light | Satellite keeps CARTO's vector labels, borders and roads on top. Gray is the dark style recoloured in the app |
| Basemap | NASA GIBS VIIRS Black Marble (no key; public domain) | City lights on the night side (see Day & night) |

Single-site products: super-res reflectivity and velocity (N0B/N0G…, 0.25 km × 0.5°), storm-relative velocity, ZDR, CC, KDP, hydrometeor classification (tilts 1–4 plus SAILS), digital hybrid scan reflectivity, composite reflectivity, enhanced echo tops, digital VIL, instantaneous precip rate (DPR), 1-hour / 3-hour / 24-hour / storm-total accumulations, the difference products, and the legacy 16-level products. The picker only lists products the site has issued in the last 3 hours.

**Value under the cursor** (`I`): reads whatever is drawn at the target, topmost first: the strongest echo in line through the 3D volume, the single-site scan (at its beam's height when tilted into 3D, `src/render/pick.ts`), then HRRR or the national mosaic, whose colours are looked up as for the range below.

**Reflectivity range** (Layers panel): two handles hide echo below a minimum and above a maximum dBZ, wherever reflectivity is drawn. Single-site scans and the nowcast change their colour table (`src/render/dbzRange.ts`). The NWS mosaics, archived composites and HRRR come as finished pictures, so a worker (`src/render/dbzTiles.worker.ts`) looks each pixel's colour up in the table it was drawn with; for the NWS mosaics, that's good to about 2 dBZ. The 3D volume and its clouds follow too: echo below the minimum makes no cloud, and echo above the maximum counts as the maximum. The range is saved with the other settings; click the readout to show everything again.

CC is published at 1°. On the low tilts (up to about 1.5°) each scan is shown from that product first, then swapped for the raw Level II sweep at 0.25 km × 0.5° (`src/level2/sharpCC.ts`), averaged over five gates along the beam as the radar's own processing does. The last 2.5 days come from the real-time feed (`unidata-nexrad-level2-chunks`), roughly 0.4–1 MB a scan on the lowest tilt; older dates read the archived volume until the sweep is in. The scan on screen goes first, then the newest 45 of the loop. Phones, and older dates, only do the scan on screen. The resolution under the site's name shows which one you're seeing, and the 1° product stays if the raw data can't be had.

## How it works

- `src/level3/parse.ts` decodes Level III files: the WMO header, product description block, bzip2-compressed symbology, and packets 16, 0xAF1F, 0xBA0F/BA07 and 28 (generic XDR, used by DPR). Its bzip2 decoder is `bunzip.ts` (shared with Level II).
- `src/level3/products.ts` maps 8-bit data levels to physical values for each product code: digital min/increment, float scale/offset, the NEXRAD half-float used by DVL, the EET mask, and legacy threshold flags.
- `src/render/RadarLayer.ts` is a MapLibre custom WebGL2 layer. For each pixel it computes great-circle range and azimuth from the radar. It converts ground range to slant range along the beam (4/3 earth model) and fetches the exact range bin. There's no resampling and no tiles, so it stays crisp at any zoom.
- `src/nowcast/nowcast.worker.ts` is the nowcast model:
  1. Estimate motion with block matching and sub-pixel refinement over the last three scan pairs.
  2. Reject outliers and interpolate a dense motion field.
  3. Advect the latest scan forward with semi-Lagrangian midpoint integration.
  4. Apply an optional growth/decay trend and lead-time-dependent smoothing.

## Controls

`Space` play/pause · `←` `→` step · `Home`/`End` first/latest · `/` search radars. Drag the timeline or scroll on it to scrub. Pick a date and time to browse the archive, and use LIVE to return. URLs are shareable (right-click → *Copy link to this view*): `#/KTLX/N0G/2h` (add `/3d` for the 3D view). `[` `]` step tilt (`Shift`+`1`–`4` jumps to a tilt), `H` hides panels, `3` toggles 3D (tilting the map with right-drag, ctrl-drag or two fingers enters it too; laying it flat leaves it), `V` toggles the 3D volume, `X` draws a cross-section, `I` toggles the value readout under the cursor (also the crosshair button on the right; off by default). `#…/vol-mix` opens the cloud view.

Product shortcuts (`Shift` + a letter) jump to a product family and keep the current tilt where the family has one; if the site hasn't issued it, the next best product of that kind is used (super-res, then 8-bit, then 16-level). `R` reflectivity, `V` velocity, `S` storm-relative velocity, `Z` ZDR, `C` CC, `K` KDP, `H` hydrometeor classification, `M` composite reflectivity, `L` long-range reflectivity, `E` echo tops, `I` VIL, `P` precip rate, `A` one-hour accumulation, `T` storm-total accumulation. In the national view, `R`, `M`, `E` and `P` pick the base, composite, echo-tops and precip-type mosaics. The product list shows each family's key.
- The **×** in the product chip takes every product off the map (radar, forecast, 3D volume): the chip reads *No Product* and its arrows are off until National, Single Site or a product key brings radar back. The link (`#/none`) keeps it that way.
- **Right-click** the map (a right-drag still tilts it; on a phone, press and hold) for a small menu: *View* the nearest radar, *Jump to* the nearest Amtrak train or aircraft (followed in 3D; turns trains or flights on if needed; aircraft are looked up within 150 nm of the spot), centre or zoom in there, open the NWS forecast for the spot (the next 24 hours and the week, in a dialog; from `api.weather.gov`, `src/ui/forecast.ts`), open a sounding there, read a mesoscale discussion covering it, copy the coordinates, or copy a link to the view. At the bottom are the spot's coordinates and what's there (active warnings, the outlook's risk, the shown scan's value).
- **Warnings**: click one for its threat level, hazard, how it was detected, hail, wind, the storm's movement and the expiry; *Read full warning* opens the whole NWS text (hazard, impacts, places, what to do, and the hail, wind and damage tags).
- **Live streams**: when Ryan Hall, Y'all or Max Velocity is live on YouTube, his picture appears to the left of the radar search. Click it to play the stream in a floating window: drag its title bar to move it, any corner to resize it. The controls under the picture are the app's own (play, back 10 seconds, scrub, jump to live, volume, full screen), driving YouTube's player with its controls hidden (`src/ui/streamPlayer.ts`). Each window's place is remembered.
- **Quick layers**: the buttons under the left rail (on the right on a phone) toggle radar sites, lightning, day & night, live flights and Amtrak trains (lit when on; hover for status). Everything else is in the layers panel.
- **Mesoscale discussions** (*Layers*, on by default): the areas of active SPC discussions (blue, *MD*) and WPC precipitation discussions (green, *MPD*), dashed, between the warnings and the outlooks. Click one for its subject, watch chance, most probable peak tornado, wind and hail, and expiry; *Read full discussion* opens the text and the centre's map (`src/layers/discussions.ts`).
- **Sounding** (right-click menu): a skew-T with a rising parcel and wind barbs, a hodograph, CAPE/CIN/LCL/LFC/EL for three parcels, shear, helicity, the significant tornado parameter, lapse rates and moisture. *Forecast here* is the HRRR's column at the spot for the next 18 hours (the GFS outside the HRRR's area); *Nearest balloon* is the last four 00Z/12Z releases from the closest station. Move over the chart to read a level; hover a number for what it means. Heights are above ground. The maths is in `src/sounding/calc.ts`; CAPE runs about 10% under SPC's own figures for the same balloon (more when it's small).
- **NWS posts** (megaphone in the left rail): *National* shows the NWS's Bluesky account, checked every 5 minutes, with a dot on the button for new posts. *Local office* shows an office's headlines and its Facebook page (Facebook's own embed, loaded only when that tab is open): the office nearest the middle of the map, or one you pick. Some pages show only their header outside Facebook; they're marked in `src/data/offices.json`. X shows nothing without an account.
- **SPC outlooks**: the *SPC outlooks* card in the layers panel picks Severe storms or Fire weather, the day (each with its date) and the type; picking one shows it. While outlooks are on, a card at the top right names the outlook shown, steps the day with ‹ ›, keys the colours with SPC's own labels and gives the valid times; × hides them. Click an area for its risk. Drawn under the warnings.
- **Legend**: the colours of what's shown run along the bottom edge of the window, end to end, with their values on them; hover for the product's name. Reflectivity outside the dBZ range is shaded.

## On a phone

Under 640 px wide the layout rearranges: the top bar keeps National / Single Site and a round search button (it opens across the bar), with the product chip on a row below. The panel buttons become a tab bar along the bottom, and a panel opens as a sheet above it (the player steps aside while it is open). The player spans the screen, with history, speed and the archive behind its **⋯** button. Zoom is by pinch and the cursor readout is gone, so the map tools are trimmed to fit, 3D and hide-panels. Keyboard hints are hidden on touch screens, the map credits start folded to their (i), and the layout keeps clear of notches and the home bar. A phone held sideways gets the desktop layout, tightened. Desktop and tablet layouts are unchanged.

## Lightning

Lightning comes from the GOES Geostationary Lightning Mapper (GLM L2 LCFA). Each file covers 20 seconds. The app downloads the files straight from NOAA's public S3 buckets and decodes the netCDF4/HDF5 in a worker with `jsfive`. (`jsfive` can't read the attributes of a variable with more than eight; NOAA's flash times passed that in 2026, so their packing has fallbacks in `glm.worker.ts`.) It uses GOES-East for longitudes east of 110°W and GOES-West for the rest.

- **Map:** flashes from the last 5 minutes are drawn as dots that fade from white to yellow, orange and red with age. Each flash also gives a brief glow when it happens. Live data runs about 1 minute behind real time, the time GLM takes to publish. In the archive, the minute before the timeline position plays on a loop.
- **Clouds view:** each flash lights up the cloud from inside. The flash is placed at mid-cloud height in the most cloud-filled column within 6 km, because GLM positions are only good to about 8 km. Brightness follows the flash's optical energy, with short return-stroke pulses.
- **Bolts:** about a third of flashes that sit over a rain shaft also get a branching channel drawn down to the ground. GLM measures *total* lightning and can't tell cloud-to-ground strikes from in-cloud flashes, so these bolts are illustrative and are not real strike points.
- **Night lighting:** clouds are shaded by the real sun position at scan time, so a night storm renders dark and moonlit and its flashes stand out.
- **Playback:** volume flashes are skipped during 3D playback; the 2D dots still play.

## Water

The map's water is simulated (`src/water/`), in every basemap, Photoreal included. The **Water** toggle in the layers panel turns it off. None of it is measured: how a stretch of water looks follows from what kind it is, how wide it is and how far off the shore is.

- **Kinds:** OpenStreetMap says which is which. *Seas* have swell with wind waves on it, breakers and wash on open beaches, and shallows that go turquoise toward the tropics. *Lakes* have waves as long as their width lets the wind raise; ponds only ripple. *Rivers* are silty, with ripples and boils carried downstream (their centrelines are drawn the way they run). *Pools* are blue and nearly still. One kind goes over into the next, as the Hudson into the harbour.
- **Where it is:** MapLibre itself works this out. A fill layer (`ocean-key`) paints the water in key colours, one for each kind. Custom layers capture the screen just before and just after that fill, and the per-pixel difference gives water coverage: exactly the shoreline MapLibre drew, with antialiased edges, and hidden behind hills when 3D terrain is on.
- **What it's like there:** a worker (`field.worker.ts`) draws the same vector tiles from above, 768² cells round the view, and works out each spot's distance to the shore, the current, and how open the water is.
- **Waves** (`waves.ts`): 24 waves of fixed length and direction, 74 m down to 0.4 m, each at its own deep-water speed and shaped like exp(sin x − 1) (sharp crests, broad troughs, after afl_ext's "Very fast procedural ocean" on Shadertoy). Kind and place only say how high each one stands, so nothing tears where one kind meets another. Waves too short for a pixel become roughness, which widens the sun's glitter.
- **Light:** the same sky and sun as the buildings', by Fresnel; lightning reflected; dark at night. From far out over Satellite, the imagery's own sea colours show through.
- **Flat maps:** the shading runs at a fraction of the screen's resolution, adapting to measured frame times, and a full-resolution composite puts it onto the coverage. With 3D terrain it lies at the height of the water nearest the middle of the view.
- **Photoreal:** Google's surface wears the water where it lies at the water's level, so bridges, piers and boats, which stand above it, stay as they are. On High and Ultra it takes the traced shadows.
- **Reflections (High and Ultra, every basemap):** buildings, bridges, trees, hills and city lights are traced in the water as if it were calm: across the screen's own depth first, which is sharp, then through the height squares for what's off screen. Each pixel's wave then bends that image, so it ripples at full resolution without tracing anew. On Ultra, storm clouds are mirrored too, in Photoreal as well.

## Graphics quality

**Graphics** in the layers panel: Auto, Ultra, High, Balanced, Low or Performance (*Perf*). A browser's user agent doesn't identify the GPU, so Auto asks WebGL instead: the `WEBGL_debug_renderer_info` extension reports names like "Apple M1". From the name, Auto picks a starting tier:
- **High:** discrete GPUs, Apple M-series Pro/Max/Ultra, and M3 or later.
- **Balanced:** unknown GPUs.
- **Low:** base M1/M2, older Intel integrated graphics, mobile GPUs and software rendering.

The heavy passes then adapt to measured frame times. Low also renders the whole map at 1.25× instead of the screen's 2× and lets the browser upscale, which cuts the pixel count by about 2.5×. The water only requests redraws while its motion is visible (zoomed in, or during lightning). Zoomed out, it costs nothing between other updates.

The radar's 3D volumes get finer with each step up (`profile()` in `src/gfx.ts`). *Quality* in the Volume panel follows the preset unless you pick one there.

| | Perf | Low | Balanced | High | Ultra |
|---|---|---|---|---|---|
| Resolution (of CSS pixels) | 0.35 | 0.5 | 0.6 | 0.75 | 1 |
| Shortest step | 0.4 km | 0.3 km | 0.25 km | 0.2 km | 0.1 km |
| Cloud billows | soft | soft | soft | carved, self-shadowing | carved finer, longer shadows, sky light in the creases |
| Cloud grid | 512² × 0.3 km | same | same | same | 768² × 0.2 km when not playing |
| Light | grid only | grid only | grid only | grid only | + SSR and SSGI |
| Traced light on the map | – | – | – | 1 ray, half resolution | 3 rays, 0.6 |

**Ultra** is for strong graphics cards, and Auto never picks it:
- **SSR:** storms are mirrored in water, following each ray across the screen, then through the cloud volume for what the screen doesn't show. Needs *Water* on. Buildings and hills are mirrored by the traced light below.
- **SSGI:** clouds and ground light each other from what's on screen: towers fill each other's shade, the ground lights cloud bases, and lightning lights the land.
- **Finer grid:** it takes seconds of processor time and 150 MB a scan, so the usual grid shows first, and stays while the timeline plays.
- **High and Ultra pace themselves:** each march's time on the graphics card is measured, and the resolution drops (to 45% at least) to stay within 12 or 20 ms.

### Traced light

On High and Ultra, sun shadows, bounced light and reflections are traced through the whole map: ground, 3D terrain, buildings, trees and plants, water, aircraft and trains (`src/render/SceneLight.ts`). *Traced light* in the layers panel turns it off. Close in (from zoom 13.4, or zoom 7 with 3D terrain on) everything is traced together; from there out to the whole globe the basemap itself is (see the last point). It follows the design of Unreal Engine's Lumen:

- **A simple copy of the scene to trace** (Lumen: distance fields): the height of every spot seen from above, 1024² cells in five nested squares, each four times wider than the last, so that shade goes on to the horizon. Coarser copies hold the highest point of each block, so rays skip open air. Aircraft and rail cars are boxes. What this can't show is anything overhanging: bridges and arches are solid down to the ground.
- **Light remembered on surfaces** (surface cache): each cell keeps its colour, taken from the map itself, and the height below which it's in shade, so a ray that hits something needs one look-up.
- **Last frame's picture first:** what a ray hits is read from it where a building shows, already lit, so light keeps bouncing.
- **Few rays, reused:** averaged over up to 64 frames (24 with traffic about), following each spot as the camera moves, then smoothed along surfaces. When nothing moves, tracing stops.
- **Glass on its own:** each building pixel knows how much of it is glass, so windows too small to see one by one still mirror the city and the sky. Bounced light is doubled (Lumen's "diffuse colour boost"), as only a few of its bounces are followed.
- **Its own pace:** the resolution drops to stay within 4 (High) or 8 ms (Ultra) of the graphics card's time.

The satellite picture has its own light in it, so the ground is only made darker or lighter by how its light compares with an open spot's. Radar on the ground lights nothing and is hardly shaded. Terrain heights come from the same open elevation tiles as the 3D terrain.

**Performance** (called Ultra before) keeps every feature and makes each as cheap as it can be. Auto never picks it.
- **Resolution:** the map renders at 1×, a quarter of a retina screen's pixels.
- **Clouds zoomed out:** a lit 2D sheet instead of a ray-march, built from the same GOES data and noise:
  - It reads the cloud field once, at mid-cloud height.
  - Relief comes from sampling it again a step toward the sun, so thicker cloud on the sun side shades this side.
  - Low sun dims and reddens the deck, as the march's light path does.
  - The ground is shadowed by the sheet, offset toward the sun.
  - It costs a few texture reads per pixel instead of hundreds.
- **Clouds zoomed in:** between zoom 5.5 and 6.5 the sheet cross-fades into a lighter volume: 20 steps, a 2-step light march and no detail noise. The march only ever covers the pixels on screen, so it is already culled to the view.
- **Water and buildings:** both shade at lower resolution.
- **Panels:** the frosted panels lose their live blur and become solid. The browser re-blurs the moving map behind every panel on every frame of a pan or zoom, at full screen resolution, and that competes with the map for the GPU.

**Reuse across every tier.** The radar loop, lightning and traffic repaint the map many times a second while the camera is still. The expensive passes don't redo their work on those frames:
- **Clouds:** the march only reruns when the view, sun, data or fade changes.
- **Water:** zoomed out and still, the shading pass is reused until the view or sun changes or a map tile arrives.
- **Radar volume:** the 3D volume already worked this way.
- **Night lights:** the blur drops to one tap where it would be under a pixel wide.

**Zooming, on every tier:**
- **Radar loop:** while the camera moves, only the shown frame of the loop stays switched on. Hidden frames sit at zero opacity, but they still loaded and decoded tiles for every zoom level passed through, about 100 tiles per zoom-in, on the main thread. They load for the final view once the camera stops.
- **Shader warm-up:** MapLibre compiles a layer's shaders the first time it draws them in a projection. Under the loading screen, the app draws one frame in the globe-to-flat morph and one on the tilted flat map, so the first zoom down from the globe no longer freezes for about 200 ms while a dozen programs compile.

| Base M1 Air, 1440×900 window | Before | Balanced, still | Low, still / moving | Performance, still / moving |
|---|---|---|---|---|
| Globe, clouds on | 60 ms | 21 ms | 12 / 21 ms | 10 / 16 ms |
| Zoom 6, tilted | 87 ms | 33 ms | 16 / 29 ms | 13 / 22 ms |
| Zoom 9, tilted | 69 ms | 20 ms | 11 / 21 ms | 8.5 / 15 ms |
| Zoom 15, buildings | – | 31 ms | 15 / 22 ms | 12 / 18 ms |

The atmosphere around the globe is MapLibre's analytic glow and the sky is a closed-form gradient (`GLSL_SKY`). Neither is a volume, and both cost almost nothing.
- **The basemap, from far off** (`src/render/ReliefLight.ts`): sun on the slopes, the shadows hills throw and light bouncing between valley walls, traced through real elevation for any basemap, tilted or not, under the radar. It's traced on the map and not the screen (Lumen's surface cache): three nested squares round the view, averaged over a dozen rounds, then left alone until the view or the sun moves on. Heights are exaggerated as the view widens (up to 6×), or relief would vanish from far off.

## Globe

Zoomed out, the map is a globe with an atmosphere glow. It blends into the flat map between zoom 5 and 6.5, so close-up views are unchanged. That zoom range is where the 3D terrain, beam-height scans and the volume work, and all of it stays on the flat map. The projection is set in `src/render/globe.ts` (`GLOBE_PROJECTION`).

MapLibre's own layers handle the globe natively. The custom WebGL layers each needed changes:
- **Single-site scans:** placed on the sphere and blended into the flat map as the globe flattens, using the same planet frame MapLibre uses.
- **Water:** the water mask is screen-space and works unchanged. The shading intersects the planet instead of a level plane.
- **3D volume:** waits for the flat map, since a storm volume is only a few pixels tall at globe zooms.

A basemap switch carries the projection inside the new style (`transformStyle`). Calling `setProjection` while a style's sources start loading left the satellite imagery never requesting tiles.

The atmosphere is lit by the real sun through the style's light (`updateAtmosphereSun`). It used to wait for `isStyleLoaded()`, which stays false while any tile is still loading, so with live radar and traffic the sun was often never applied. The glow then came from MapLibre's default light, unrelated to the terminator, and could be dim or missing. It is now applied directly and retried on the next tick if the style isn't ready.

## Photoreal (optional)

Real cities as one photographed 3D surface, from Google's Photorealistic 3D Tiles (`src/photo/`). Set `VITE_GOOGLE_MAPS_KEY` in `.env.local` to a key with the Map Tiles API enabled; without one the Photoreal button is dimmed and says so. The key is read when the app is built or `npm run dev` starts, and `.env.local` isn't in git, so each computer that builds needs its own. It works wherever Google has it, from zoom 10.5 in; further out, Satellite stands in for it until the view is close again. Picked from far out, it goes to the nearest of the cities in `src/photo/cities.ts` (also under View → Photoreal City); right-click → See it in Photoreal goes to that spot.

- **Light:** the tiles are drawn as part of the buildings layer, so they get the real sun, shadows, bounced light and reflections. Google's own sunlight and shadows are in the photographs; the shader evens them out, but can't remove them.
- **Radar, warnings and outlooks** lie on streets, roofs and hills alike. **Trains** follow the ground in the tiles (each tile's height map, limited to grades a train could climb, so bridges and trees over the line don't lift it).
- **Slower machines:** on Balanced, Low and Performance the tiles' detail follows the frame rate while the view moves: up to 40% finer when frames keep under 20 ms, coarser when they take over 32 ms.
- **Cost:** one "root" request is billed per page load (it is good for three hours and kept across basemap switches): 1,000 a month are free, then $6 per 1,000 (December 2026). Set a daily quota in the Google Cloud console. Restrict the key to your site and to the Map Tiles API.
- **Trees:** in closed woods, our own trees (see Trees & plants) stand a third of the way sunk into Google's, so most of each shows as leaves, and let some of the colour behind them through. Where they grow comes only from the public land-cover maps and OpenStreetMap, never from Google's tiles, as its terms ask; the credits say they're added.
- **Night lights** (`src/photo/CityLights.ts`): street lamps along OpenStreetMap's roads and lit windows where it has buildings, in the mixed colours of real cities: sodium orange, amber, warm to cold whites, mercury's minty green. They come on at dusk with Day & night, and aren't worked out from Google's tiles either.
  - **Colours go by the place** (`src/photo/lights.worker.ts`): OpenStreetMap's land use picks the mix (homes warm, shops and campuses white, works and railways sodium), and each quarter has either old lamps or new ones. Big bridges are strung in a colour of their own, bars, shops and hospitals have signs, runways and taxiways their white and blue, stadiums floodlights. None of it falls on water.
  - **Rooms** (`src/render/rooms.ts`): a lit window looks into a photograph of a real room, laid on its walls so it shifts as you pass and tinted by the lamp in it. Homes, places of work and shopfronts have their own. Satellite's buildings use the same ones.
  - **Traced:** what shines is kept beside the heights the rays run through, so streets and windows light the walls and trees round them and show in glass and water, on screen or off.
- **Trains:** only the rails are ours there; the bed and the ties are in Google's photographs. Their height is the surface's, less what no train could climb: a line stays under the roads, roofs and stations over it, and up on bridges of its own.
- **Clouds:** the satellite's clouds gain detail zooming in (not on Performance graphics), sharpen while the view is still, and leave the spot you're looking at clear.
- **Google's terms:** no other map with it (our satellite picture, labels and buildings are off), its logo and the credits of the tiles in view always show, and no videos of it bar promo clips (see *Rendering the timeline*).

## High-resolution satellite (optional)

Copy `.env.example` to `.env.local` (git-ignored), set `VITE_MAPBOX_TOKEN` to a public token (`pk.…`) from the [Mapbox console](https://console.mapbox.com/account/access-tokens/) and restart `npm run dev`. The satellite basemap then uses Mapbox Satellite at every zoom, and the max zoom goes from 15 to 18. `VITE_MAPTILER_KEY` (a [MapTiler Cloud](https://cloud.maptiler.com/account/keys/) key) works too, and is the fallback if both are set. Each is checked once at startup; with neither accepted, the map uses Sentinel-2 cloudless and logs a warning. Mapbox's terms want its logo and credits on the map: they show in the bottom right corner while its imagery does.

`.env.local` is deliberately kept out of git, so cloning or pulling onto another machine brings no key. The app then quietly falls back to Sentinel-2, which stops at zoom 15. Recreate the file on each machine. The desktop app bakes the key in at build time, so rebuild it afterwards.

The key ends up in the client bundle, as every browser map key does. Restrict it to your site's address in the provider's console. The desktop app's pages come from `app://wxer`, so give its build a separate, unrestricted token. Each 512 px tile counts as a request, and tilted 3D views load many. Mapbox gives 750,000 raster tiles a month free, then charges the card on file ($0.25 per 1,000, December 2026); MapTiler's free plan stops instead.

## Day & night

On the satellite map the Earth is lit by the real sun for the time on screen. Live, that is now. In an archive or a past scan, it is that moment, so the terminator, the night side and the sun glint on the sea show how the Earth was turned then. It is per pixel and fixed to the ground, so a city zoomed in at night stays night from any camera angle. Toggle it under Layers → Day & night.

- **Sun position:** `src/sun.ts` computes the subsolar point from the solar almanac: declination, right ascension, the equation of time and sidereal time. It is accurate to about 0.01°. The point is turned into a vector fixed to the Earth.
- **Lighting:** a screen-space pass (`src/render/NightLayer.ts`) runs over the imagery:
  - It captures the frame and finds each pixel's latitude and longitude on the globe or the flat map.
  - It shades the day side by sun elevation, adds a warm twilight band and blends across civil twilight into the night.
- **Night lights:** NASA's VIIRS Black Marble is drawn between two captures and composited only on the night side. Its blue moonlit land is split off as a faint, neutral moonlight, and the city lights roll off instead of clipping.
- **Close up:** Black Marble's real detail is about 3 km, so past zoom 8 its pixels are blurred. The light is then placed where it really is:
  - The basemap's roads are drawn in a key colour between the captures and lit by class (motorways brightest), in proportion to how urban Black Marble says the area is. Country roads stay dark.
  - A faint glow comes off built-up ground in the day imagery.
  - Fields, parks, blocks and water stay dark.
  - Night lights are only fetched and drawn while some of the view is in darkness.
- **Atmosphere:** MapLibre's atmosphere light is anchored to the map and pointed at the subsolar point, so the glow at the limb is bright on the day side.
- **Water:** the sea uses the same per-pixel sun, so glint, sky reflection and scattering fade out across the terminator.
- **Gray, Dark and Light basemaps:** these are plain cartographic maps and have no day/night.

## The scan card

The card at the top right (`src/ui/scanCard.ts`) shows the scan on screen as a small radar scope: the scan's own data out to 230 km, the map's sweeping beam, and a ring with one mark per frame. Below it are the tilts of the radar's scan pattern (VCP) with the one on screen lit, the radar's mode, the scan's time, and the age of the latest scan with a bar that fills until the next one is due. A national map shows how long ago the frame was instead of a picture.

## Live traffic

Toggle **Live flights** and **Amtrak trains** with the plane and train buttons under the left rail. Both draw procedurally built 3D models at real scale, so the map's zoom limit rises from 15 to 19 while either is on. Zoomed out, the traffic shows as dots (white for aircraft, blue for trains). The dots fade out between zoom 11 and 13.5 as the models become big enough to see. Click a dot for details and **Follow in 3D**, which flies a chase camera behind that aircraft or train. While following, rotate and tilt as usual, and use the scroll wheel to move the camera nearer or farther. Dragging the map or pressing Esc stops following. The camera itself is placed behind the target and the map centre stays on the ground. (Lifting the centre to a cruising aircraft's altitude makes MapLibre request full-detail tiles out to the horizon, which used to crash the page.) High up, the camera hangs back a little more, so that MapLibre's near clip plane can't cut the aircraft away.

- **Flights:** `/adsb` is proxied to adsb.fi's open data API (`vite.config.ts`), because that API sends no CORS headers. The feed is polled every 5 s for a circle around the view, capped at 250 nm (the API's limit), so aircraft dots appear from about zoom 6. Between reports each aircraft is dead-reckoned from its ground speed, track and vertical rate, and eases onto each new fix. Bank comes from the turn rate and pitch from the climb gradient. Altitude is GNSS (ellipsoid +30 m for the geoid over the US) or barometric. With 3D terrain, the height above the ground is kept under exaggeration.
- **Aircraft models** (`src/traffic/aircraft.ts`): about 200 ICAO type codes carry their real length, span, height and fuselage width, plus their layout: engines under the wings or on the tail, T-tail, high wing, props, rotors. Propeller aircraft have real propellers: a spinner and 2–6 twisted blades per hub (by type), plus a faint swept disc. The blades spin in the vertex shader about their own hub (each mesh carries its hubs; the blade vertices' material says which). Unknown types fall back to the closest variant, then to the ADS-B emitter category. About 35 airlines get livery colours (body, belly, tail) from the callsign prefix. These are low-poly stand-ins with the right proportions, not replicas: no free, redistributable models turned up that were accurate per type.
- **Trains:** Amtraker gives each train's last position, speed and compass heading as of a fix time, refreshed every minute. Each train is snapped onto its route line, runs along it at the reported speed for up to 8 minutes, and eases onto the next fix. Each car sits on its two bogies on the line, so trains bend through curves. Each car also tilts with the grade between its bogies. The feed has no consists, so each route gets its usual equipment (`src/traffic/trains.ts`). Western long-distance trains get P42s and Superliners. Eastern long-distance trains get an ALC-42 with Viewliners and Amfleets. The Northeast Corridor gets ACS-64s with Amfleets, and Acela gets its own trainsets. The Midwest gets SC-44 Chargers with Ventures, California gets Chargers with bi-levels, and Cascades gets Talgo sets. Every locomotive and car has its own shape and its own paint, matched to photographs: the P42, ALC-42, NextGen Acela, ACS-64 and three Charger liveries; Superliners, Amfleets, Viewliners, Ventures, California cars and Talgos. The body is one skin, stretched over cross-sections that taper into the nose, with bogies, tanks, couplers, horns and pantographs built on.
- **Train skins:** `src/traffic/trainPaint.ts` paints each kind in a worker the first time one is seen (under a second): colour and glass in one picture; bumps, roughness and metalness in the other. Fluted stainless steel, seams, rivets, grilles, windows, lettering, road grime and dents are all in there, so bare steel mirrors the sky and paint doesn't.
- **Network and track:** `scripts/build-amtrak.mjs` turns the NTAD Amtrak Routes layer (49 routes, 700k points) into `public/amtrak/routes.json`, the per-route paths trains run on (simplified to ±0.4 m, 1.1 MB). It also writes `public/amtrak/track.json`, the same lines with track shared by several routes kept once (0.67 MB). Both load only when trains are turned on. At load, each route's corners are rounded into arcs. Route paths are also snapped onto the track lines, so trains on a route whose copy of a shared line was dropped still ride on the drawn track.

From zoom 15 the track around the camera is built in 3D, within up to 3 km (rails within 900 m, ties within 500 m), so a tilted view no longer builds track out to the horizon:
- an embankment and ballast shoulders, textured with photographed crushed stone (CC0, from ambientCG) laid out in metres on the ground, so it stays put as the view moves. The stones are drawn about twice their real size, so they still read at the closest zoom;
- standard-gauge flat-bottom rails (head, web and foot);
- from zoom 16.3, concrete ties with tie plates every 0.61 m, within about 450 m of the camera.

The track lies on a smoothed grade: the ground along the line is averaged over about ±50 m, lifted over dips and never buried in crests. The cars use the same heights. The track is rebuilt (in about 15 ms) as the view moves a good part of that distance, and also whenever the terrain MapLibre draws under it changes, because MapLibre switches to finer tiles close in. Heights use MapLibre's earth radius (the mean radius, 6,371 km). With the equatorial value, everything sat 0.11 % too low, about 3 m at 2,400 m, and the track sank into high ground.
- **Culling:** aircraft and trains are tested on the CPU against the view and their size on screen. Anything outside the view, or under half a pixel, isn't uploaded or drawn. Each model is a single instanced draw (`src/traffic/TrafficLayer.ts`), positioned relative to the view centre in double precision so close-ups stay steady.
- **Materials (PBR):** aircraft and trains are shaded physically (`src/render/pbr.ts`: GGX specular, Smith geometry, Schlick Fresnel) with the real sun and the analytic sky the clouds draw. Livery paint is a smooth dielectric with a clear coat's reflectance, so it catches the sun and mirrors the sky; nacelles, propellers and rail heads are metal (the rails' web and foot rusty); windows and windscreens are dark glass; ballast, concrete ties and the embankment are rough. A little self-light at night keeps the models readable on a dark map.
- **Static deployments** need the same `/adsb` forward to `https://opendata.adsb.fi` (any reverse proxy or edge function), or flights show as unavailable. Trains need nothing extra. The live-stream buttons need `/streams.json` (`electron/streams.js`, which reads the channels' YouTube pages); without it they never appear.

## 3D buildings

Toggle **3D buildings** in the layers panel (on by default; zoom 14 and closer). Footprints and heights come from OpenStreetMap in OpenMapTiles vector tiles, decoded and extruded in workers (`src/buildings/`) and drawn by `src/render/BuildingLayer.ts`:
- **Roofs:** the map only has footprints, so buildings under 13 m draw lots (the same one every time): gable, hip, gambrel, shed or flat with a parapet; wide sheds get low metal roofs. L- and T-shaped houses are taken apart into rectangles whose roofs run into each other (`src/buildings/roofs.ts`).
- **Facades:** laid out from each building's height and seed: houses in render, siding or brick, offices in stone or concrete with window bands, towers in glass curtain walls. Windows show rooms behind the glass, and some are lit at night. OSM's `building:colour` tints them where it's tagged.
- **Photographed surfaces:** walls and roofs are clad in 17 photographed materials (shingles, slate, clay tiles, sheet metal, tar, gravel, bricks, stucco, siding, concrete, facade tiles), each with its colour, bumps, roughness, crevices and metalness. Their overall tone leans toward the map's own colour at that spot, so they sit in the imagery.
- **Light:** shaded physically (`src/render/pbr.ts`) by the real sun with Day & night on, with sun shadows cast on the buildings and the ground.
- **Order:** street names and house numbers lie under the buildings, and trains and aircraft draw over them.
- **Cost:** far tiles draw only their big buildings (judged by a tile's point nearest the camera, so a tile running up to the camera never drops its small ones), and the facade detail fades out where a window would be a few pixels. The buildings render at a lower resolution while the camera moves or frames run long (the graphics tier sets the range) and are composited at full resolution with their depth.

## Trees & plants

Toggle **Trees & plants** in the layers panel (on by default; from zoom 13.4, grass from zoom 16). Drawn by `src/render/Plants.ts`, planted in workers (`src/plants/plants.worker.ts`):
- **Weight paint map:** each zoom-14 tile gets a 512² picture of how much tree, shrub and grass grows at each spot, and how dry it is. It starts from land cover (ESA WorldCover; NLCD in the lower 48, which tells evergreen from leafy woods; elsewhere latitude decides). OpenStreetMap's woods and parks are painted in, and its roads, rails, water, runways and buildings painted out.
- **Twelve kinds:** fir, pine, three broadleaved trees, four shrubs or ferns, two grasses and dandelions, picked by the map and by chance.
- **Pictures, not models:** each plant is a few triangles showing the nearest of 64 photographs, with depth facing and shade, so it's lit like anything else. The biggest are drawn first and the smallest dropped as they shrink on screen. Grass is grown on the graphics card around the camera. The graphics preset sets the most plants (18,000 on Perf to 450,000 on Ultra); Low and Perf have no grass.
- **Colour:** on the satellite map, plants lean toward the photograph's own colour under them, more so far off. Radar on the ground colours the plants standing in it.
- **Light:** they cast and catch shadows, and are in the traced light on High and Ultra.
- **No shimmer:** on Balanced and up, plants and buildings are drawn a fraction of a pixel to one side each frame and averaged into the frames before (`src/render/Temporal.ts`), so leaves thinner than a pixel don't flicker.

## Satellite clouds

Toggle **Satellite clouds (3D)** in the layers panel. Real clouds from NOAA's GOES-East and GOES-West, drawn in 3D (`src/render/CloudLayer.ts`, data in `src/clouds/`).

- **Data:** each satellite's full-disk Cloud Cover Layers product (cloud fraction in five height layers: surface–5,000 ft, 5–10k, 10–18k, 18–24k and above 24,000 ft) and Cloud Top Height, about 10 km at nadir, hourly, about 4 MB per satellite. A worker decodes them (jsfive), finds each point of a global 2048 × 1024 lat/lon grid on both satellites' fixed grids, and blends the two, weighted toward the one looking more straight down, so the hand-over has no seam. Toward the limb the data fades out. The clouds follow the time on screen: live, the latest hour; in an archive, the hour then.
- **Rest of the world:** GOES sees only the Americas and the oceans either side. Elsewhere (Europe, Africa, Asia, Australia, the poles) the low, middle and high cloud cover of NOAA's GFS model fills in: the newest cycle's analysis or forecast for that hour, 0.25°, three fields (~2 MB) read by byte range from `noaa-gfs-bdp-pds` and decoded by a small GRIB2 reader (`src/clouds/grib2.ts`, complex packing). It's a model, not an observation, and blends into the satellite clouds where GOES coverage fades. Himawari's cloud products are on AWS too, but at 300–800 MB a file they're too big for a browser; Meteosat needs a EUMETSAT account.
- **Rendering:** each pixel's ray is marched through the cloud heights (a shell around the globe, a slab over the flat map) at a fraction of the screen resolution (by graphics tier). A tiling 3D noise decides where inside each layer the cloud is, so 30 % cover is scattered puffs and 100 % a deck. Light comes from the real sun through a few steps toward it, with a forward-scattering lobe and a soft multiple-scattering term, warm near the terminator and faintly moonlit at night. The ground under the clouds gets their shadow. On the flat map, terrain in front hides them. Zoomed out the heights are exaggerated ×3 so the deck reads as 3D from orbit; zoomed in they're real.
- **Under radar:** while radar data is on screen (the national mosaics, HRRR and the nowcast cover the lower 48; a single site about 300 km around it), the clouds fade away over about a second so they don't hide the radar, and come back when the view leaves it (the rest of the globe, say).
- **With the radar's 3D storm clouds** (the Level II volume's cloud product) on, these fade out between zoom 5 and 6.2, so the storm stands on its own. Otherwise they stay all the way down to the ground.

## Performance notes

- **Warnings:** the pulsing glow used to set a data-driven value (a `match` on the warning level) 30 times a second, which made MapLibre re-tile the warnings source every time. Each level now has its own layers with plain values, and the pulse only runs while a warning is on screen (each step repaints the whole map).
- **Lightning:** the flashes "happening now" update their source 30 times a second. Only those in (or near) the view are sent, so a storm elsewhere in the country no longer keeps a zoomed-in city repainting at 30 fps.
- **Map light:** it follows the sun over the view in half-degree steps; `setLight` restyles every layer, and while panning close in it used to fire on every tick.
- **3D track:** it used to be built for the map's whole bounds, which in a tilted view reached to the horizon: hundreds of kilometres of ballast, rails and ties, rebuilt on the main thread every time the view moved a little, and its ties re-uploaded every frame. It is now built only around the camera (see Live traffic), the rails and ties only near it, from a spatial index of the network; the ties upload once per build. The cars' heights on the grade are cached along each route instead of taking 25 terrain lookups per bogie every frame.
- **3D buildings:** the tiles to draw were found by unprojecting a grid of 81 screen points with `map.unproject`, which with 3D terrain ray-casts the terrain mesh: over 10 ms a frame. The screen rays are now met with a level plane at the ground height of the view centre, in plain arithmetic.
- **Clouds:** the ray march drops to 70 % of its resolution while the camera moves and sharpens when it stops.
- **Tilted (3D) view:** with terrain on, MapLibre drapes fills, lines and rasters through textures, with a full draw of the terrain for each run of them unbroken by a label, dot or custom layer. Our overlays were spread across four such runs, so the terrain was drawn six times a frame. They are now gathered, in their own order, just under the first label: three draws (ground, the sea's water key, overlays). The map's labels now sit over the warning outlines.
- **Empty sources:** MapLibre works out every visible source's tiles each frame, a costly walk with terrain on, whether or not the source holds anything. While a GeoJSON source is empty (cross-section, motion vectors, lightning away from storms, rails and traffic while off) its layers are parked out of zoom range, and the range returns with the first feature.
- **Terrain mesh:** the terrain reads its 256 px elevation tiles declared as 512, so it loads a zoom level coarser: about half the meshes in every terrain pass (27 → 15 in a tilted Chicago view). The hillshade keeps its own full-detail source.
- **Night and sea checks:** whether night is in view (every 2 s) and which sea blocks are in view (after each move) unprojected a few dozen screen points, each ray-casting the terrain in 3D: a hitch every two seconds on phones. They now use the flat ground (`src/render/flatUnproject.ts`).
- Measured with the CPU slowed 4×, a slow turn of a tilted Chicago view: MapLibre's render CPU per frame 28.6 → 21.3 ms, frames 35 → 28 ms (flat: 9.4 → 7.4 ms). With a software GPU standing in for a phone's, tilted frames 355 → about 250 ms.

## Sky at ground level

On the satellite map, the cloud layer also paints the sky above the flat map's edge: a blue zenith over a pale horizon, an orange horizon toward the sun through twilight, dark at night, and the sun's disc and glow where the sun really is for the time on screen. The sky goes right above the ground and what's drawn on it, and under buildings and clouds, so it never crosses them; with 3D terrain it also fills in where the hills stop short of the horizon. Far clouds fade into the horizon's haze. MapLibre's own sky and its fog over the ground take the same zenith and horizon colours (`skyColors`), so the ground blends into the sky, and go back to the dark of space zoomed out. The camera can now tilt to 85° (it was 78°), which shows about 13° of sky above the horizon at ground level: the sun is in view when it's low.

## Menus (desktop app)

The title bar carries a menu strip next to the name: File, View, Radar, Layers, Volume, Timeline, Weather and Help, holding the app's functions with their shortcuts and current state. Click one, then move along the strip to browse the others; arrow keys, Enter and Esc work too. The strip is `src/ui/menuBar.ts`; the menus themselves are listed at the end of `src/main.ts`.

## Rendering the timeline

*Timeline → Render as Video or GIF…*, or the button in the player, saves the loop as a file from wherever the camera is. There's no interface, radar sweep or range rings in it. What can go in, each by its own switch: time and date, location and product, the color legend (`src/export/stamp.ts`), place names, and NWS warnings. Warnings come from Iowa State's archive with the times each one held (`src/layers/warningHistory.ts`), so they appear and expire in the video when they did, for old storms too. The map's credits and logo are always in the picture.

- **Formats:** MP4 (H.264, H.265), WebM (VP9, AV1) and GIF. Only the encodings the computer has are offered. Frames go through the browser's own video encoder; the file writers and the GIF encoder are in `src/export/`.
- **Promo clips:** with Photoreal on, the render is a promo clip, the only video [Google's terms](https://developers.google.com/maps/documentation/tile/policies) allow of its map: 30 seconds at most, marked "For promotional purposes only", with Google's logo and credits. It has to be about what the app can do, and can't be sold. Only the desktop app and localhost offer it; the website switches to Satellite.
- **Every frame waits for its data** (`src/export/render.ts`), so a slow connection makes a render slower, not worse. The map goes back to how it was afterwards.
- **Ray-traced clouds** (`src/render/CloudTracer.ts`): offered only for the Clouds product on a high-end graphics card. Each pixel follows many light paths through the storm, scattering as they go, in a cloud grid twice as fine across with extra billow detail. It is much slower than the usual clouds. Rays that meet water bounce off its waves (`WaterLayer.mirror` hands over their shape), so storms are mirrored in it; this needs *Water* on.
- **GPU + CPU** (3D volumes): the processor prepares up to five radar scans side by side so the graphics card isn't kept waiting. *Light on CPU* sticks to two.
- **Graphs while it renders** (`src/ui/loadGraphs.ts`): time per frame, GPU, CPU and memory. The last three come from the desktop app (`electron/stats.js`: `nvidia-smi`, or Windows' own counters, or `ioreg` on a Mac); a browser only shows time per frame and, in Chrome and Edge, the page's memory.

## Saved settings

Layer toggles (flights and trains included), radar opacity, basemap, terrain exaggeration, beam/ground mode, playback speed, the last view, and the last product (the URL hash) are kept in `localStorage` (`wxer.settings`). They are restored on the next visit. A link that carries a hash still opens what it names. Graphics quality, the probe and volume shadows keep their own `wxer.*` keys. The flyout panels always start closed: only the pills show on load, even when the saved view had the 3D volume on.

## 3D terrain

Uses Mapzen terrarium elevation tiles from AWS Open Data, with hillshade and sky. Right-drag (or Ctrl-drag) to tilt and rotate. Single-site scans are drawn on a tessellated mesh. In **Beam** mode, each polar scan is lifted to its true beam height using the 4/3-earth model (`h = √(r² + Rₑ² + 2rRₑ·sin θ) − Rₑ` above the antenna), and depth-tested against terrain so ridges hide the beam behind them. In **Ground** mode, scans are draped on the terrain. Rasters, mosaics, HRRR and warnings always drape. Exaggeration (1–4×) applies to both terrain and beam height.

## 3D volume (Level II)

The cloud icon in the rail opens the volume view. It loads the full NEXRAD Level II volume for the selected radar, nearest to the timeline position, from the Unidata mirror (`unidata-nexrad-level2` on AWS, CORS-enabled). A volume holds every elevation cut (14–17 tilts, 0.25 km gates, 0.5° radials) of reflectivity, velocity, ZDR and CC.

- **Decoding** (`src/level2/`): the file's ~85 bzip2 records are decompressed and parsed in parallel workers (`bunzip.ts` is a table-driven bzip2 decoder, about 45 MB/s per core and byte-identical to libbz2). Message 31 radials are grouped into tilts. Split cuts and SAILS repeats are merged by elevation, and each moment is normalized to one byte. A 13 MB volume downloads and decodes in about 2–3 s.
- **Preparation** (`src/level2/prep.ts`, in a worker): display smoothing, a coarse min/max occupancy grid per volume, a column-max composite for motion tracking, and the cloud mix.
- **Rendering** (`src/render/VolumeLayer.ts`): GPU ray marching directly in radar coordinates. The texture array has one layer per tilt (azimuth × gate) and is bilinearly filtered within each tilt. Each sample is converted to elevation angle and slant range with the 4/3-earth beam model and interpolated between the two tilts that bracket it. A warp texture supplies exact great-circle range and azimuth, so the volume lines up with the 2D layers.
  - **Radar artifacts (clouds):** echo that isn't weather (birds, insects, ground clutter) is left out by its correlation, along with interference rays and small specks. The blind disc above the radar is filled only as far as cloud surrounds it, and layers are read along each beam's height as well as up and down, so the gaps between tilts don't show as rings.
  - **Anti-aliasing (clouds):** each frame looks through a slightly different point of its pixels and is averaged into the ones before it, at twice the march's resolution. When the camera moves, the average follows each cloud to where it now is on screen; playback and lightning keep less of it. The cloud grid itself is smoothed as each scan is built, so its cells don't show as notches, and the picture is enlarged with a cubic filter.
  - **Speed:** rays jump across empty occupancy cells instead of stepping through them. The march runs at reduced resolution into an offscreen target, and drops resolution further while the camera moves. It is skipped entirely when nothing that affects it has changed, so other animated layers (pulsing warnings) cost only a composite.
  - **Surface** draws lit isosurfaces: a translucent shell at the threshold and a solid core inside it.
  - **Cloud** draws emission-absorption volume rendering with gradient lighting.
- **Fields:** reflectivity (storm cores), velocity (|V| above a threshold), ZDR (updraft columns) and CC (low values: tornado debris, melting layer, hail). Non-reflectivity fields are masked by reflectivity.
- **Clouds** (mix): an estimate of what the storms would look like, built from all four moments on a 0.78 km × 0.3 km Cartesian grid out to 200 km.
  - Low CC, insect-like ZDR and weak boundary-layer echo are dropped as non-weather.
  - Above the cloud base (a slider, 0.3–3 km, remembered), echo becomes cloud. Weak echo (anvils, light stratiform) is a translucent veil and convective cores are opaque. Small holes and weak-echo vaults are closed, and convective columns are filled between base and top.
  - Below the base, rain shafts are translucent grey with density set by reflectivity. Hail (≥ 55 dBZ, low ZDR) is shaded icy, and lofted debris (low CC with strong echo near the ground) brown.
  - **Supercells** (`src/level2/storms.ts`): each scan's velocities are unfolded and searched for rotation that is compact, deep and inside a tall, strong storm. Squall lines (strong echo over 85 km long) are left out unless there's debris. Each supercell gets an updraft tower with a dome, spiral bands and a wall cloud.
  - **Rotation:** a tight couplet near the ground (25 m/s or more from beam to beam) sets the storm's clouds turning the way radar says. The turning is much faster than life, or you wouldn't see it.
  - **Tornadoes** (`src/render/stormShape.ts`): a tight couplet with a debris signature on it (correlation of 0.80 or less in 35 dBZ or more, over at least 1 km²) gets a funnel and dust. Rope, cone, stovepipe or wedge is a guess from how much debris there is, how high it's thrown and how strong the couplet is. Photoreal mode and Ultra draw them in full detail. They are radar-indicated, not observed, and the Volume panel says so. The line above that note flies to each storm in turn.
  - **Observed-tornado warnings** (`src/layers/observedTornadoes.ts`): under an NWS warning tagged OBSERVED at the time of the scan, a tight couplet is enough to keep the tornado on the ground without debris. The warning never does it alone: as the couplet weakens the tornado lifts and thins, and with no couplet it's gone. The tag comes from Iowa State's archive, one request per scan with rotation in it. Warnings from before about 2013 have no tag.
  - **Finding one:** from above, the storm's cloud hides it, so a *Tornado · view* button shows under the product's name. It flies below the cloud base, to the side with the least rain in the way, and stays with the tornado while the clouds glide to their place. The Volume panel says so when a scan has no supercells.
  - In the archive, the map shows the warnings in force at the time on screen instead of today's, with their full text.
  - Limits: nothing past 150 km, and a weak, brief or distant tornado often shows no debris signature.
  - The cone of silence above the radar is filled from the surrounding cloud profile.
  - Sun light (actual sun position at scan time; mid-afternoon light at night) and sky light are precomputed per voxel, and noise that travels with the cloud erodes the edges.
  - This is an interpretation: radar does not see cloud droplets, so real clouds extend beyond these edges.
- **Smooth motion** (`src/level2/player.ts`): storm motion between consecutive volumes is estimated by block matching on composite reflectivity, refined to sub-cell accuracy. Each volume is advected along that field (semi-Lagrangian, midpoint rule) to the display time.
  - In the archive, the two volumes around the timeline position are advected toward it and blended (motion-compensated interpolation), and playback glides between frames.
  - Live, the latest volume is projected forward to the current time and keeps moving. When the next real scan arrives, it morphs into it and continues with the motion re-estimated from the new pair.
  - Live clouds also evolve: the change between the last two scans (growth, decay) is carried past the latest one, easing in over a few seconds and saturating at 60% of that change. Only density follows the trend, and growth only strengthens cloud the latest scan clearly has, so no new features appear. When a scan lands, the trend first relaxes back to the last real scan (0.7 s) and then morphs into the new one, so the hand-off has no jump.
  - The renderer only re-marches when the drift would be visible at the current zoom. Clouds are the exception: they re-render at ~30 fps so the projection glides continuously, and their fine edge detail boils in place (three phase-shifted noise copies cross-fading, drifting upward), so they look alive even though real storm motion is under a pixel per second.
  - Buildings and hills stand in front of the storm, or in it, by how far off each is, and buildings take its shade.
  - Cloud shadows: when the clouds volume is built, sunlight is traced down through every column (from the real sun position at scan time) to a 512×512 ground shadow map. Faint echo the renderer erodes away, such as clear air, bugs and clutter, casts no shadow. The map is softened into a ~4 km penumbra and drawn on the ground MapLibre shows: sea level, or the site's height with 3D terrain. It moves with the clouds and fades out at night. Toggle: **Cloud shadows** in the volume panel.
- **2D scan underneath** can be switched off for pure volumes.
- **Cross-section** (`X`): click two points on the map. The panel shows the vertical slice, with hover readout of distance, height and value. The volume is cut along the line, with the half nearest the camera removed so the interior face shows. The endpoints can be dragged.
- Pre-2008 gzip archives are not supported.
