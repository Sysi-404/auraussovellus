# Aurausovellus

Browser-based PWA for monitoring FMI observations for Vantaa and Riihimäki.

## Features
- Finnish-language responsive web interface based on the previous Aurausappi design.
- Direct browser requests to FMI Open Data WFS for measured air temperature and snow depth.
- Refresh every 2 minutes while the page is visible.
- Separate local settings per city: snow-depth threshold (default 3 cm), slipperiness risk threshold (3/5), road-surface threshold (0 °C), notifications toggle and mute duration (default 60 minutes).
- Browser notifications when measured snow depth crosses the configured threshold; one alert per above-threshold episode.
- Notification action to mute alerts for the selected duration where supported.
- Installable PWA and basic offline shell caching.

## Important notification limitation
This GitHub Pages build checks data and can show notifications while the website is open and active in a browser (browsers may throttle background tabs). A static GitHub Pages website cannot run a scheduled job in the user's browser after all tabs are closed, and it cannot independently send Web Push notifications. Reliable notifications while the site is closed require a push backend (for example a small server/Cloudflare Worker/Firebase function) plus VAPID keys and stored push subscriptions. This repository does not pretend to provide that yet.

Browser notifications require HTTPS and explicit permission. GitHub Pages serves HTTPS.

## Data limitations
- FMI `snow_aws` is measured total snow depth, not fresh snowfall.
- The current web alert is based on measured total snow depth.
- Slipperiness-risk and road-surface-temperature controls are saved, but are not yet used to trigger alerts: the FMI air-temperature observation is not road-surface temperature, and a defensible 1–5 road-risk value needs road-weather station data.
- The station map from the Android build is not included in this web conversion yet.
- FMI API availability and browser CORS policy can affect direct browser fetching. If the browser blocks cross-origin requests, add a small same-origin proxy backend; GitHub Pages itself cannot provide server-side proxying.

## Deploy to the existing GitHub repository `auraussovellus`
1. Extract this ZIP.
2. Copy the contents of this folder into your existing repository working folder, replacing the Android project files. Do not copy `.gradle`, `app/build`, or Android Studio `.idea` files from the old Android project.
3. Commit and push the files to the `main` branch.
4. On GitHub, open **Settings → Pages**.
5. Under **Build and deployment**, choose **Deploy from a branch**, select `main` and `/(root)`, then Save.
6. Wait for deployment. The site URL will be `https://YOUR-GITHUB-USERNAME.github.io/auraussovellus/`.

## Local preview
Because service workers and notifications require a secure context, use a local server rather than opening `index.html` directly. For example:
`python -m http.server 8000`
Then open `http://localhost:8000` (localhost is treated as a secure context by browsers).

## Source
Weather observations: Finnish Meteorological Institute Open Data WFS. See https://en.ilmatieteenlaitos.fi/open-data-manual-fmi-wfs-services.
