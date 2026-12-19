# Aurausovellus – Cloudflare Worker

Website endpoint: `https://auraus-foreca.miikokalevi.workers.dev`

## Existing Cloudflare configuration

Keep these existing settings; no new secret or KV namespace is needed:

- Secret: `FORECA_API_KEY`
- KV binding name: `FORECA_CACHE`
- Existing Cron Trigger: `*/15 * * * *` (refreshes Foreca every 15 minutes)

## New background snow counter

The worker now supports persistent, per-city snow-depth counters. It uses FMI's `snow_aws` observation in centimetres from:

- Vantaa: Helsinki-Vantaa airport, FMISID `100968`
- Riihimäki proxy: Hyvinkää Hyvinkäänkylä, FMISID `101130`

Endpoints:

- `GET /api/snow-counter?city=vantaa|riihimaki` – read the saved counter
- `POST /api/snow-counter/start?city=vantaa|riihimaki` – fetch a fresh FMI snow-depth observation and replace/reset the city's existing counter
- `POST /api/snow-counter/stop?city=vantaa|riihimaki` – stop collection and preserve the final result

Starting requires a latest FMI `snow_aws` observation no more than 30 minutes old. The counter baseline is the sensor's latest snow depth at Start. It reports the greatest increase in measured ground snow depth above that baseline. This is a conservative ground-depth-change estimate, not a direct measurement of all snowfall: settling, drifting and melting can affect it.

## Important: add a second Cron Trigger

The website can start/stop sessions, but collection after the browser is closed requires the Worker Cron Trigger.

1. Open Cloudflare Dashboard → **Workers & Pages** → `auraus-foreca`.
2. Open **Settings → Triggers → Cron Triggers**.
3. Keep the existing `*/15 * * * *` trigger (Foreca refresh).
4. Add a second trigger: `*/10 * * * *` (snow-depth sampling).
5. Deploy the updated Worker code in `src/index.js`.

Do not replace the 15-minute trigger with the 10-minute trigger. The worker distinguishes them: Foreca runs every 15 minutes and the snow counter samples every 10 minutes. Cron schedules run in UTC. Cloudflare says trigger changes can take up to 15 minutes to propagate.

No new secret or binding is required. The same `FORECA_CACHE` KV namespace stores both Foreca snapshots and snow-counter sessions.

## Deploying in Cloudflare's browser editor

1. Open the existing Worker and choose **Edit code**.
2. Replace all contents of `worker.js` with `cloudflare-foreca/src/index.js` from this project.
3. Click **Deploy**.
4. Add the additional `*/10 * * * *` Cron Trigger as described above.

## Website deployment

Open the project's `index.html` using Live Server or publish the complete folder to GitHub Pages. The website calls the deployed Worker for counter state/actions. The existing Foreca API key remains server-side and must not be added to the website.
