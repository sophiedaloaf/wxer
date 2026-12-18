# WXER — NEXRAD radar viewer

A MapLibre weather radar app that decodes NWS Level III products in the browser and draws them at native resolution on the GPU.

```sh
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/
```

No API keys or backend. Every data source is public and allows cross-origin requests.

## What it shows

| Mode | Source | Products |
| --- | --- | --- |
| National | NWS GeoServer (`opengeo.ncep.noaa.gov`), time-enabled WMS | Base reflectivity, composite reflectivity, echo tops, precip type |
| National (archive) | Iowa Environmental Mesonet (IEM) N0Q composite | Reflectivity, years of history |
| Single site | Unidata Level III archive on AWS (`unidata-nexrad-level3`) | All gridded and radial Level III products, every tilt (see below) |
| Forecast | In-browser nowcast model | 0–120 min extrapolation |
| Forecast | NOAA HRRR via IEM tiles | Simulated reflectivity, 15-min steps to 18 h |
| Overlay | `api.weather.gov` | Active storm-based warnings (refreshes every 2 min) |
| Overlay | GOES-East/West GLM on AWS (`noaa-goes16/18/19`, no key) | Lightning flashes, last 5 min (see below) |
| Overlay | Open-Meteo marine + wind APIs (no key; free for non-commercial use) | Sea state for the animated ocean (see below) |
| Basemap | EOX Sentinel-2 cloudless 2020 satellite (default; no key; CC BY-NC-SA 4.0, non-commercial), or the CARTO light map | Satellite keeps CARTO's vector labels, borders and roads on top |
| Basemap | NASA GIBS VIIRS Black Marble (no key; public domain) | City lights on the night side (see Day & night) |

Single-site products: super-res reflectivity and velocity (N0B/N0G…, 0.25 km × 0.5°), storm-relative velocity, ZDR, CC, KDP, hydrometeor classification (tilts 1–4 plus SAILS), digital hybrid scan reflectivity, composite reflectivity, enhanced echo tops, digital VIL, instantaneous precip rate (DPR), 1-hour / 3-hour / 24-hour / storm-total accumulations, the difference products, and the legacy 16-level products. The picker only lists products the site has issued in the last 3 hours.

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

`Space` play/pause · `←` `→` step · `Home`/`End` first/latest · `/` search radars. Drag the timeline or scroll on it to scrub. Pick a date and time to browse the archive, and use LIVE to return. URLs are shareable: `#/KTLX/N0G/2h` (add `/3d` for the 3D view). `[` `]` step tilt, `H` hides panels, `3` toggles 3D (tilting the map with right-drag, ctrl-drag or two fingers enters it too; laying it flat leaves it), `V` toggles the 3D volume, `X` draws a cross-section, `I` toggles the value readout under the cursor (also the crosshair button on the right; off by default). `#…/vol-mix` opens the cloud view.

## Lightning

Lightning comes from the GOES Geostationary Lightning Mapper (GLM L2 LCFA). Each file covers 20 seconds. The app downloads the files straight from NOAA's public S3 buckets and decodes the netCDF4/HDF5 in a worker with `jsfive`. It uses GOES-East for longitudes east of 110°W and GOES-West for the rest.

- **Map:** flashes from the last 5 minutes are drawn as dots that fade from white to yellow, orange and red with age. Each flash also gives a brief glow when it happens. Live data runs about 1 minute behind real time, the time GLM takes to publish. In the archive, the minute before the timeline position plays on a loop.
- **Clouds view:** each flash lights up the cloud from inside. The flash is placed at mid-cloud height in the most cloud-filled column within 6 km, because GLM positions are only good to about 8 km. Brightness follows the flash's optical energy, with short return-stroke pulses.
- **Bolts:** about a third of flashes that sit over a rain shaft also get a branching channel drawn down to the ground. GLM measures *total* lightning and can't tell cloud-to-ground strikes from in-cloud flashes, so these bolts are illustrative and are not real strike points.
- **Night lighting:** clouds are shaded by the real sun position at scan time, so a night storm renders dark and moonlit and its flashes stand out.
- **Playback:** volume flashes are skipped during 3D playback; the 2D dots still play.

## Ocean

The basemap's water is drawn as an animated sea (`src/ocean/`). The **Ocean waves** toggle in the layers panel turns it off.

- **Where the water is:** MapLibre itself works this out. A fill layer (`ocean-key`) paints the basemap's water in key colours (one for open sea, one for inland water). Custom layers capture the screen just before and just after that fill, and the per-pixel difference gives water coverage. That is exactly the coastline MapLibre rendered, at the right tile level, with antialiased edges, and hidden behind hills when 3D terrain is on. No geometry is built.
- **Upscaler:** the expensive shading runs at a fraction of the screen's resolution. A full-resolution composite then upsamples it onto the water mask, so coastlines stay sharp however low the shading resolution goes. The fraction adapts to measured frame times.
- **Real sea state:** swell height, direction and period, wind-sea height and period, and 10 m wind come from Open-Meteo for the displayed time, archive dates included. A wave period T gives a wavelength gT²/2π.
- **Waves:** the surface is built from summed waves shaped like exp(sin x − 1), which gives sharp crests and broad troughs. Each wave drags the sample point of the next, so the waves bunch and fold into one another. This follows afl_ext's "Very fast procedural ocean" on Shadertoy. Here, the first wave takes the real dominant wavelength and direction. Shorter waves turn from the swell's direction toward the wind's, every wave moves at its deep-water speed, and the height scale follows the significant wave height.
- **Scale-aware, no shimmer:** only waves of at least about 6 shading texels per wavelength are drawn, and the last one fades in smoothly. Finer slopes become roughness (Cox–Munk mean-square slope for the wind) that widens the sun's glint. So does the normal's change within a texel (specular antialiasing), which is what stops glints from sparkling pixel by pixel.
- **Lighting:** Fresnel sky reflection, sun glint from the real sun position, a sky with a sun halo, ACES tone mapping graded to each basemap (on satellite, the imagery's own water colour shows through as shallows and sediment), whitecaps from the wind (Monahan's coverage law, as streaks along the wind), gust patches, lightning flashes reflected in the water, and dark seas at night.
- **Surface texture:** roughness varies at every scale a real sea shows from above: gust patches (kilometres), cat's paws stretched along the wind (hundreds of metres), wind streaks (tens of metres apart, from about 2 m/s), and calm slicks in light winds. Each scale fades to its average before it gets too fine to draw. The variations show in the glint and the sky's reflection.
- **Full-resolution detail:** the final full-resolution pass adds the short waves the reduced-resolution shading can't show. They brighten or darken the reflected light, so the upscaler doesn't blur the water.
- **Lakes and rivers:** a fetch-limited chop from the local wind, no swell.
- **Data budget:** Open-Meteo's free tier counts one unit per location (600 a minute, about 10,000 a day). Points come in fixed 4×4 blocks of a global grid that gets coarser as you zoom out, at most 3×3 blocks per view, only where there's water. Each block is fetched for a whole UTC day and kept in Cache Storage, and requests are paced to stay under 480 units a minute. A new view typically costs 64–260 units; revisiting a view or replaying a day costs nothing.

## Graphics quality

**Graphics** in the layers panel: Auto, High, Balanced or Low. A browser's user agent doesn't identify the GPU, so Auto asks WebGL instead: the `WEBGL_debug_renderer_info` extension reports names like "Apple M1". From the name, Auto picks a starting tier:
- **High:** discrete GPUs, Apple M-series Pro/Max/Ultra, and M3 or later.
- **Balanced:** base M1/M2 and unknown GPUs.
- **Low:** older Intel integrated graphics, mobile GPUs and software rendering.

The heavy passes then adapt to measured frame times. Low also renders the whole map at 1.25× instead of the screen's 2× and lets the browser upscale, which cuts the pixel count by about 2.5×. The ocean only requests redraws while its motion is visible (zoomed in, or during lightning). Zoomed out, it costs nothing between other updates.

## Globe

Zoomed out, the map is a globe with an atmosphere glow. It blends into the flat map between zoom 5 and 6.5, so close-up views are unchanged. That zoom range is where the 3D terrain, beam-height scans and the volume work, and all of it stays on the flat map. The projection is set in `src/render/globe.ts` (`GLOBE_PROJECTION`).

MapLibre's own layers handle the globe natively. The custom WebGL layers each needed changes:
- **Single-site scans:** placed on the sphere and blended into the flat map as the globe flattens, using the same planet frame MapLibre uses.
- **Ocean:** the water mask is screen-space and works unchanged. The shading intersects the planet instead of a flat sea plane.
- **3D volume:** waits for the flat map, since a storm volume is only a few pixels tall at globe zooms.

A basemap switch carries the projection inside the new style (`transformStyle`). Calling `setProjection` while a style's sources start loading left the satellite imagery never requesting tiles.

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
- **Ocean:** the sea uses the same per-pixel sun, so glint, sky reflection and scattering fade out across the terminator.
- **Map basemap:** the light map is a plain cartographic map and has no day/night.

## 3D terrain

Uses Mapzen terrarium elevation tiles from AWS Open Data, with hillshade and sky. Right-drag (or Ctrl-drag) to tilt and rotate. Single-site scans are drawn on a tessellated mesh. In **Beam** mode, each polar scan is lifted to its true beam height using the 4/3-earth model (`h = √(r² + Rₑ² + 2rRₑ·sin θ) − Rₑ` above the antenna), and depth-tested against terrain so ridges hide the beam behind them. In **Ground** mode, scans are draped on the terrain. Rasters, mosaics, HRRR and warnings always drape. Exaggeration (1–4×) applies to both terrain and beam height.

## 3D volume (Level II)

The cloud icon in the rail opens the volume view. It loads the full NEXRAD Level II volume for the selected radar, nearest to the timeline position, from the Unidata mirror (`unidata-nexrad-level2` on AWS, CORS-enabled). A volume holds every elevation cut (14–17 tilts, 0.25 km gates, 0.5° radials) of reflectivity, velocity, ZDR and CC.

- **Decoding** (`src/level2/`): the file's ~85 bzip2 records are decompressed and parsed in parallel workers (`bunzip.ts` is a table-driven bzip2 decoder, about 45 MB/s per core and byte-identical to libbz2). Message 31 radials are grouped into tilts. Split cuts and SAILS repeats are merged by elevation, and each moment is normalized to one byte. A 13 MB volume downloads and decodes in about 2–3 s.
- **Preparation** (`src/level2/prep.ts`, in a worker): display smoothing, a coarse min/max occupancy grid per volume, a column-max composite for motion tracking, and the cloud mix.
- **Rendering** (`src/render/VolumeLayer.ts`): GPU ray marching directly in radar coordinates. The texture array has one layer per tilt (azimuth × gate) and is bilinearly filtered within each tilt. Each sample is converted to elevation angle and slant range with the 4/3-earth beam model and interpolated between the two tilts that bracket it. A warp texture supplies exact great-circle range and azimuth, so the volume lines up with the 2D layers.
  - **Speed:** rays jump across empty occupancy cells instead of stepping through them. The march runs at reduced resolution into an offscreen target, and drops resolution further while the camera moves. It is skipped entirely when nothing that affects it has changed, so other animated layers (pulsing warnings) cost only a composite.
  - **Surface** draws lit isosurfaces: a translucent shell at the threshold and a solid core inside it.
  - **Cloud** draws emission-absorption volume rendering with gradient lighting.
- **Fields:** reflectivity (storm cores), velocity (|V| above a threshold), ZDR (updraft columns) and CC (low values: tornado debris, melting layer, hail). Non-reflectivity fields are masked by reflectivity.
- **Clouds** (mix): an estimate of what the storms would look like, built from all four moments on a 0.78 km × 0.3 km Cartesian grid out to 200 km.
  - Low CC, insect-like ZDR and weak boundary-layer echo are dropped as non-weather.
  - Above the cloud base (adjustable), echo becomes cloud. Weak echo (anvils, light stratiform) is a translucent veil and convective cores are opaque. Small holes and weak-echo vaults are closed, and convective columns are filled between base and top.
  - Below the base, rain shafts are translucent grey with density set by reflectivity. Hail (≥ 55 dBZ, low ZDR) is shaded icy, and lofted debris (low CC with strong echo near the ground) brown.
  - The cone of silence above the radar is filled from the surrounding cloud profile.
  - Sun light (actual sun position at scan time; mid-afternoon light at night) and sky light are precomputed per voxel, and noise that travels with the cloud erodes the edges.
  - This is an interpretation: radar does not see cloud droplets, so real clouds extend beyond these edges.
- **Smooth motion** (`src/level2/player.ts`): storm motion between consecutive volumes is estimated by block matching on composite reflectivity, refined to sub-cell accuracy. Each volume is advected along that field (semi-Lagrangian, midpoint rule) to the display time.
  - In the archive, the two volumes around the timeline position are advected toward it and blended (motion-compensated interpolation), and playback glides between frames.
  - Live, the latest volume is projected forward to the current time and keeps moving. When the next real scan arrives, it morphs into it and continues with the motion re-estimated from the new pair.
  - Live clouds also evolve: the change between the last two scans (growth, decay) is carried past the latest one, easing in over a few seconds and saturating at 60% of that change. Only density follows the trend, and growth only strengthens cloud the latest scan clearly has, so no new features appear. When a scan lands, the trend first relaxes back to the last real scan (0.7 s) and then morphs into the new one, so the hand-off has no jump.
  - The renderer only re-marches when the drift would be visible at the current zoom. Clouds are the exception: they re-render at ~30 fps so the projection glides continuously, and their fine edge detail boils in place (three phase-shifted noise copies cross-fading, drifting upward), so they look alive even though real storm motion is under a pixel per second.
  - Cloud shadows: when the clouds volume is built, sunlight is traced down through every column (from the real sun position at scan time) to a 512×512 ground shadow map. Faint echo the renderer erodes away, such as clear air, bugs and clutter, casts no shadow. The map is softened into a ~4 km penumbra and drawn on the ground MapLibre shows: sea level, or the site's height with 3D terrain. It moves with the clouds and fades out at night. Toggle: **Cloud shadows** in the volume panel.
- **2D scan underneath** can be switched off for pure volumes.
- **Cross-section** (`X`): click two points on the map. The panel shows the vertical slice, with hover readout of distance, height and value. The volume is cut along the line, with the half nearest the camera removed so the interior face shows. The endpoints can be dragged.
- Pre-2008 gzip archives are not supported.
