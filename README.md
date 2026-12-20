# Aurausovellus – GitHub Pages + Cloudflare Worker

## Contents

- `index.html`, `sw.js`, `manifest.webmanifest`, `assets/`: installable web app and service worker.
- `cloudflare-foreca/src/index.js`: complete Cloudflare Worker source (Foreca proxy, FMI snow-depth/counter endpoints, and Web Push delivery).
- `cloudflare-foreca/PUSH-SETUP.md`: required Cloudflare setup and Android installation steps.
- `cloudflare-foreca/wrangler.jsonc`: KV binding placeholder and the three Cron schedules.

## Data sources and station caveat

- Weather forecasts use separate Foreca coordinates for Vantaa and Riihimäki.
- The current verified frequent FMI `snow_aws` data feed is Hyvinkää Hyvinkäänkylä, FMISID `101130`. As agreed, both Vantaa and Riihimäki snow-depth displays and background snow alerts use this same physical station as a regional proxy. The page labels it accordingly.
- FMI `snow_aws` is total measured snow depth, not fresh snowfall. A measurement is considered fresh for snow alerts only when it is no more than 30 minutes old. A two-minute Worker check does not mean FMI publishes a new measurement every two minutes.
- Fintraffic values are local road-weather sensor readings; a nearby station does not represent every street.

## Background notifications

GitHub Pages does not run scheduled jobs. Background Web Push is delivered by the paired Cloudflare Worker after a device owner grants notification permission and subscribes the device. The Worker checks the measured snow-depth threshold every two minutes and sends one notification per above-threshold episode. If both city labels use the same threshold, the Worker combines them into one notification because they currently share the same FMI station.

The background push trigger currently uses the configured measured snow-depth threshold. The risk and road-surface-temperature controls are not yet separate server-side push conditions. The 24-hour outlook sliders are a separate forecast-based indicator.

## Deploy

1. Copy the contents of this folder to the root of the GitHub Pages `main` branch.
2. Follow `cloudflare-foreca/PUSH-SETUP.md` to add the new `VAPID_PRIVATE_JWK` Secret, deploy the Worker, and add Cron Trigger `*/2 * * * *`. Keep existing `FORECA_API_KEY`, `FORECA_CACHE`, `*/15 * * * *`, and `*/10 * * * *`.
3. On each Android phone, open the HTTPS GitHub Pages site in Chrome, install/add it to the home screen, then enable background notifications under **Hälytys-asetukset**. Enabling background notifications automatically sends an immediate test push to that device, so the owner can verify delivery without waiting for a snow event.

Never commit `VAPID_PRIVATE_JWK-SECRET.txt` or the private JWK value to GitHub.
