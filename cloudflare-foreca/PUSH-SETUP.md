# Aurausovellus – Cloudflare Worker ja taustailmoitukset

Worker URL: `https://auraus-foreca.miikokalevi.workers.dev`

## Existing Cloudflare resources to keep

- Secret `FORECA_API_KEY` (keep your existing value)
- KV binding name `FORECA_CACHE` (keep the existing namespace)
- Existing Cron Triggers `*/15 * * * *` and `*/10 * * * *`

## New requirement: VAPID secret

The Worker now supports encrypted Web Push. Add one new **Secret** under Cloudflare Dashboard → Workers & Pages → `auraus-foreca` → Settings → Variables and Secrets:

- Type: **Secret**
- Name: `VAPID_PRIVATE_JWK`
- Value: copy the entire one-line JSON value from the separate `VAPID_PRIVATE_JWK-SECRET.txt` file supplied with this release.

Do not put that private key into GitHub, `index.html`, or any public repository. The website contains only the VAPID public key.

## Deploy the Worker

1. Open Cloudflare Dashboard → Workers & Pages → `auraus-foreca` → Edit code.
2. Replace the Worker code with `cloudflare-foreca/src/index.js` from this package.
3. Deploy.
4. Open Settings → Triggers → Cron Triggers.
5. Keep `*/15 * * * *` (Foreca refresh) and `*/10 * * * *` (snow counter).
6. Add `*/2 * * * *` (background push checks).

The `wrangler.jsonc` in this folder also contains all three schedules for deployments made with Wrangler. Cloudflare cron jobs run on UTC time. Cloudflare's current documentation lists five-field cron syntax and scheduled Worker handlers: https://developers.cloudflare.com/workers/configuration/cron-triggers/.

## Deploy the website

Publish the contents of `auraussovellus-website` to the root of the GitHub Pages `main` branch, replacing the older `index.html`, `sw.js`, manifest and assets. The new service worker cache is `auraus-web-v13-push` so the previous cache is replaced.

## Enable on the Android phone

1. Open the published GitHub Pages HTTPS address in Google Chrome.
2. Use Chrome's menu → **Install app** or **Add to Home screen**.
3. Open the installed Aurausovellus app.
4. Go to **Hälytys-asetukset** → **Ota taustailmoitukset käyttöön** and allow notifications.
5. Press **Testaa ilmoitus** and confirm the test notification appears.
6. Set the city's snow-depth alert threshold. Saved settings are sent to the Worker for this device.

Each phone must subscribe separately. A setting saved on one phone does not automatically change another phone's settings.

## What the background alert currently checks

Cloudflare checks the latest FMI `snow_aws` observation every two minutes. It sends one notification when the measured total snow depth reaches or exceeds the device's configured **Lumikertymän hälytysraja** for that city. Another alert is eligible after a later fresh measurement falls below the threshold and then crosses it again, or after that device changes the threshold.

Both Vantaa and Riihimäki currently use the same physical station, Hyvinkää Hyvinkäänkylä (FMISID `101130`), as an agreed regional proxy. The page labels this source accordingly. FMI must have published a measurement within the last 30 minutes for an alert to be evaluated; checking every two minutes does not make FMI publish new readings every two minutes.

The current background push implementation uses the snow-depth threshold. The risk and road-surface-temperature controls are not yet independent server-side push triggers. This should not be confused with the separate 24-hour forecast sliders.

## Notes

- A phone must have internet access and allow notifications for Chrome/Aurausovellus.
- Android may delay or suppress notifications under battery/data restrictions; do not treat this as a certified emergency-alert system.
- Push subscriptions are saved in the existing `FORECA_CACHE` KV namespace. Expired push endpoints are removed when the push service returns HTTP 404 or 410.
- No new KV namespace is needed.
