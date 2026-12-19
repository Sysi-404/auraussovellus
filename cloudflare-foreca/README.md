# Aurausovellus – Cloudflare Foreca Worker

The website is already configured to call the deployed Worker:

`https://auraus-foreca.miikkokalevi.workers.dev`

## Required Cloudflare configuration

- Secret: `FORECA_API_KEY` (your private Foreca API key)
- KV namespace binding: variable name `FORECA_CACHE`, bound to your KV namespace
- Cron trigger: `*/15 * * * *`

Do not put the Foreca key in the website or commit it to GitHub.

## Endpoints

- `/health` – confirms the Worker is running
- `/api/foreca?city=vantaa` – Vantaa current conditions and hourly forecast
- `/api/foreca?city=riihimaki` – Riihimäki current conditions and hourly forecast

The Worker requests current conditions and a 24-hour hourly forecast for both cities every 15 minutes (four Foreca requests per scheduled run). Results are cached in KV. If a city has no cached result yet, its endpoint fetches and caches one on demand.

The deployed Worker has already been tested successfully with both city endpoints. The bundled source is provided as a matching reference/redeployment copy; you do not need to redeploy it if your current Worker is already returning weather JSON.
