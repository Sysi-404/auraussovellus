# Aurausovellus – web/PWA

## Included in this version
- Long-range forecast section removed; hourly maintenance forecast retained.
- FMI WFS weather observations for Vantaa and Riihimäki (air temperature and measured total snow depth).
- FMI HARMONIE point forecast request for hourly forecast rows.
- Fintraffic Digitraffic road-weather stations: finds nearest active station and requests current sensor data.
- Browser notification permission request; permission remains subject to the browser/device owner.
- Snow threshold alerts for both cities while the website is open and polling.
- City-specific alert settings saved in localStorage; one alert per above-threshold episode and configurable mute duration.
- Polls observations for both cities every 2 minutes while the page is active.

## Notification and background limitations
A website cannot force a user to grant notification permission or keep that permission forever. The user must approve it in browser/OS settings and can revoke it later.
This GitHub Pages build does not provide a persistent background process. Checks run while the page is open; browsers can throttle background tabs and stop work after the page is closed.
For notifications while the website is closed, deploy a push backend (for example Cloudflare Worker + scheduled trigger + Web Push/VAPID subscriptions). GitHub Pages alone cannot send scheduled push notifications.
Service workers cannot be kept continuously running by a web page.

## Weather providers
- FMI: public WFS stored queries for weather observations and HARMONIE point forecasts. See https://en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services and https://en.ilmatieteenlaitos.fi/open-data-manual-wfs-examples-and-guidelines.
- Fintraffic Digitraffic: road weather station metadata and current sensor values. See https://www.digitraffic.fi/en/road-traffic/. Current data endpoint is `/api/weather/v1/stations/data`; station metadata endpoint is `/api/weather/v1/stations`. Data is cached around one minute and station measurement updates are near real time.
- Foreca: enabled through the Cloudflare Worker at `https://auraus-foreca.miikkokalevi.workers.dev`. The browser requests `/api/foreca?city=vantaa` or `/api/foreca?city=riihimaki`; the Foreca API key remains in Cloudflare Worker Secrets and is never included in this website. The Worker caches data in KV and refreshes on its scheduled trigger. See https://developer.foreca.com/docs/quickstart.

## Data interpretation
- FMI `t2m` is air temperature, not road-surface temperature.
- FMI `snow_aws` is total measured snow depth, not fresh snowfall.
- Digitraffic station sensors are local point measurements. The nearest active station may still be several kilometres away and may not represent every street.
- Hourly forecast table uses FMI model values. Precipitation is shown as mm; it is not automatically converted to new snow depth. A simple caution label is not an official road slipperiness rating.

## Deploy
Commit and push the contents of this folder to the `main` branch of `auraussovellus`, then enable GitHub Pages from `main` / root.


## Secure Foreca backend
See [`cloudflare-foreca/README.md`](cloudflare-foreca/README.md) for Cloudflare Worker + KV + 15-minute Cron setup. The deployed Worker URL is already configured in `index.html` as `https://auraus-foreca.miikkokalevi.workers.dev`. The Foreca key belongs only in Cloudflare Worker Secrets.


## v5 fixes
- City selection now refreshes every city-dependent section. Removed a call to a nonexistent `renderLatest()` function that stopped the click handler before requests were started.
- Added sequence protection so a slow response for the previously selected city cannot overwrite the newly selected city's readings.
- Added the missing `refreshLiveWeather()` handler used by the manual refresh button.
- FMI air temperature (`t2m`) and automatic snow depth (`snow_aws`) are queried independently, with a larger nearby-station search for snow depth. A station without a snow sensor no longer prevents temperature from appearing.
- Service-worker cache version bumped to v5 so the updated page assets replace older cached assets.

## FMI measurement stations

- Vantaa: Helsinki-Vantaa airport, FMISID `100968`.
- Riihimäki: nearby Hyvinkää Hyvinkäänkylä, FMISID `101130` (approximately 15.8 km from Riihimäki). This is a nearby proxy station, not a sensor located inside Riihimäki.
- The website prefers the automatic `snow_aws` observation and falls back to FMI daily `snow` only when the automatic value is unavailable. Readings older than 30 minutes are labelled stale and are not used to trigger snow alerts.


## Version 7 FMI observation parser fix

Version 7 fixes FMI WFS observation parsing. FMI returns the observed-property URL as the namespaced `xlink:href` attribute. The previous parser read only an unqualified `href` attribute and consequently ignored every temperature and snow-depth observation series. The parser now reads `xlink:href`, reports WFS exception messages, and uses station-ID-only requests when an FMISID is selected. The service-worker cache is bumped to `auraus-web-v7`.


## Persistent new-snow counter (v9)

The weather page includes a phone-friendly **Uuden lumen seuranta** panel. Choose a city and press **Aloita uusi laskenta** to fetch a fresh FMI `snow_aws` baseline. Starting again replaces/ends the previous counter for that city. **Lopeta laskenta** stops it and preserves the final number.

The counter is stored in the existing Cloudflare KV binding and continues to sample every 10 minutes through a separate Cloudflare Cron Trigger after the browser is closed. Keep the existing Foreca `*/15 * * * *` trigger and add `*/10 * * * *` for snow sampling. See `cloudflare-foreca/README.md` for deployment steps.

The value is the greatest increase in measured ground snow depth since the baseline, not a guaranteed total snowfall amount. Snow settling, drifting and melting can affect it. Cloudflare checks every 10 minutes, but the FMI sensor publishes observations on its own station/parameter schedule. New observations are accepted even if FMI delivered them late; duplicate timestamps are ignored. The UI displays the actual observation age separately from the last Cloudflare check. Riihimäki uses nearby Hyvinkää Hyvinkäänkylä station 101130 as a proxy.


### v9 changes

- Start no longer rejects old FMI snow-depth observations. It searches up to 365 days back and warns with the age of the baseline.
- Background sampling no longer discards a chronologically newer observation just because it is older than 30 minutes. It deduplicates by measurement timestamp.
- `GET /api/snow-counter/diagnostics?city=vantaa|riihimaki` reports the last 30 days of observation timestamps and measured gaps so the station's actual publishing rhythm can be inspected.
- The 10-minute Cloudflare Cron is a polling interval, not a promise that FMI publishes a new snow-depth observation every 10 minutes.


## Custom notification sound (v10)

The alert settings include a local audio-file picker. Supported examples include MP3, WAV, M4A, AAC, OGG and WebM audio files up to 20 MB. The selected file is stored in this browser's IndexedDB and is not uploaded to Cloudflare. The preview button tests the selected file.

When the website page is open, the custom sound is played for a newly triggered alert. Native notifications shown while the website is closed use the operating system/browser notification sound: standard Web Notifications do not expose an API to choose a custom audio file for a system notification. The selected custom sound therefore does not replace the device's notification sound when the browser is closed.
