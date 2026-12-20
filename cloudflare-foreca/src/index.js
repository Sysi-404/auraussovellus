const API = "https://weatherapi.foreca.net/api/v1";
const FMI_WFS = "https://opendata.fmi.fi/wfs";
const CITIES = {
  vantaa: "25.0378,60.2934",
  riihimaki: "24.7771,60.7372"
};
const SNOW_STATIONS = {
  // Vantaa uses the verified 10-minute Hyvinkää Hyvinkäänkylä snow-depth feed as a regional proxy.
  // This is NOT a station inside Vantaa; the UI should identify it as Hyvinkää data.
  vantaa: { fmisid: "101130", name: "Hyvinkää Hyvinkäänkylä (Vantaa regional proxy)" },
  riihimaki: { fmisid: "101130", name: "Hyvinkää Hyvinkäänkylä" }
};
const CACHE_TTL = 24 * 60 * 60;
const COUNTER_PREFIX = "snow-counter:";
const START_LOOKBACK_DAYS = [1, 7];
const DIAGNOSTIC_LOOKBACK_DAYS = 7;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

async function foreca(path, env) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${env.FORECA_API_KEY}`,
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`Foreca HTTP ${response.status}: ${detail}`);
  }
  return response.json();
}

async function refreshCity(city, coordinates, env) {
  const [current, hourly] = await Promise.all([
    foreca(`/current/${coordinates}`, env),
    foreca(`/forecast/hourly/${coordinates}?periods=24`, env)
  ]);
  const data = {
    city,
    updated: new Date().toISOString(),
    current: current.current ?? current,
    forecast: hourly.forecast ?? []
  };
  await env.FORECA_CACHE.put(city, JSON.stringify(data), { expirationTtl: CACHE_TTL });
  return data;
}

async function refreshAllForeca(env) {
  const results = await Promise.allSettled(
    Object.entries(CITIES).map(([city, coordinates]) => refreshCity(city, coordinates, env))
  );
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) console.error("Foreca refresh failures:", failures.map(x => String(x.reason)));
}

function getXmlTag(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&");
  const match = xml.match(new RegExp(`<(?:(?:[\\w.-]+):)?${escaped}\\b[^>]*>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${escaped}\\s*>`, "i"));
  return match ? match[1].replace(/<[^>]*>/g, "").trim() : null;
}

function parseFmiSnowXml(xmlText) {
  const exception = getXmlTag(xmlText, "ExceptionText");
  if (exception) throw new Error(`FMI: ${exception}`);
  const records = [];
  const blocks = xmlText.matchAll(/<(?:[\w.-]+:)?MeasurementTVP\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?MeasurementTVP\s*>/gi);
  for (const match of blocks) {
    const time = getXmlTag(match[1], "time");
    const rawValue = getXmlTag(match[1], "value");
    const value = Number(rawValue);
    const timestamp = Date.parse(time || "");
    // FMI snow_aws is expressed in centimetres. Negative or non-numeric values are missing markers.
    if (Number.isFinite(timestamp) && Number.isFinite(value) && value >= 0 && value <= 1000) {
      records.push({ time: new Date(timestamp).toISOString(), depthCm: value });
    }
  }
  const unique = new Map();
  for (const record of records) unique.set(record.time, record);
  return [...unique.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

async function fetchFmiSnowReadings(city, start, end = new Date()) {
  const station = SNOW_STATIONS[city];
  if (!station) throw new Error("Tuntematon kaupunki.");
  const url = new URL(FMI_WFS);
  const params = {
    service: "WFS",
    version: "2.0.0",
    request: "getFeature",
    storedquery_id: "fmi::observations::weather::timevaluepair",
    fmisid: station.fmisid,
    parameters: "snow_aws",
    starttime: start.toISOString(),
    endtime: end.toISOString()
  };
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
    cf: { cacheTtl: 0 }
  });
  if (!response.ok) throw new Error(`FMI HTTP ${response.status}`);
  const xml = await response.text();
  return parseFmiSnowXml(xml);
}

// Start searches progressively further back. An old reading is accepted as a baseline,
// but its age is stored and shown prominently in the website.
async function latestFmiSnowObservation(city) {
  const now = new Date();
  let lastError = null;
  for (const days of START_LOOKBACK_DAYS) {
    const start = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    try {
      const readings = await fetchFmiSnowReadings(city, start, now);
      if (!readings.length) continue;
      const latest = readings[readings.length - 1];
      const ageMs = Math.max(0, now.getTime() - Date.parse(latest.time));
      return {
        ...latest,
        ageMs,
        lookbackDays: days,
        readingsInWindow: readings.length,
        stationId: SNOW_STATIONS[city].fmisid,
        stationName: SNOW_STATIONS[city].name
      };
    } catch (error) {
      lastError = error;
      // An FMI transport or service error is not an empty observation window; stop and report it.
      break;
    }
  }
  if (lastError) throw lastError;
  // If the last week is empty, scan older 7-day blocks in reverse chronological order.
  // Seven-day chunks stay below FMI WFS's 20,000-epoch request ceiling even for 1-minute data.
  for (let olderThanDays = 7; olderThanDays < 365; olderThanDays += 7) {
    const newerEdge = new Date(now.getTime() - olderThanDays * 24 * 60 * 60 * 1000);
    const olderEdge = new Date(now.getTime() - Math.min(olderThanDays + 7, 365) * 24 * 60 * 60 * 1000);
    const readings = await fetchFmiSnowReadings(city, olderEdge, newerEdge);
    if (readings.length) {
      const latest = readings[readings.length - 1];
      return {
        ...latest,
        ageMs: Math.max(0, now.getTime() - Date.parse(latest.time)),
        lookbackDays: Math.min(olderThanDays + 7, 365),
        readingsInWindow: readings.length,
        stationId: SNOW_STATIONS[city].fmisid,
        stationName: SNOW_STATIONS[city].name
      };
    }
  }
  throw new Error(`FMI ei palauttanut snow_aws-lukemia asemalta ${SNOW_STATIONS[city].name} (${SNOW_STATIONS[city].fmisid}) viimeisen vuoden ajalta.`);
}

async function latestSnowDepth(city) {
  const sample = await latestFmiSnowObservation(city);
  return {
    city,
    stationId: sample.stationId,
    stationName: sample.stationName,
    source: "FMI WFS snow_aws",
    snowDepthCm: sample.depthCm,
    observedAt: sample.time,
    ageMinutes: Math.round(sample.ageMs / 60000),
    lookbackDaysUsed: sample.lookbackDays
  };
}

function counterKey(city) { return `${COUNTER_PREFIX}${city}`; }

async function readCounter(city, env) {
  const session = await env.FORECA_CACHE.get(counterKey(city), "json");
  const now = Date.now();
  const sampleAgeMinutes = session?.lastSampleAt
    ? Math.max(0, (now - Date.parse(session.lastSampleAt)) / 60000)
    : null;
  const baselineObservationAgeMinutes = session?.baselineObservedAt
    ? Math.max(0, (now - Date.parse(session.baselineObservedAt)) / 60000)
    : null;
  const baselineAgeMinutes = session?.baselineAgeMinutes ?? baselineObservationAgeMinutes;
  const lastCheckAgeMinutes = session?.lastCheckedAt
    ? Math.max(0, (now - Date.parse(session.lastCheckedAt)) / 60000)
    : null;
  return {
    city,
    active: !!session?.active,
    session: session || null,
    sampleAgeMinutes,
    baselineAgeMinutes,
    baselineObservationAgeMinutes,
    lastCheckAgeMinutes,
    serverTime: new Date().toISOString()
  };
}

async function startCounter(city, env) {
  if (!SNOW_STATIONS[city]) throw new Error("Käytä city=vantaa tai city=riihimaki.");
  const sample = await latestFmiSnowObservation(city);
  const now = new Date().toISOString();
  const baselineAgeMinutes = Math.round(sample.ageMs / 60000);
  const session = {
    sessionId: crypto.randomUUID(),
    city,
    active: true,
    startedAt: now,
    baselineDepthCm: sample.depthCm,
    baselineObservedAt: sample.time,
    baselineAgeMinutes,
    baselineWarning: baselineAgeMinutes > 30
      ? `Lähtötason FMI-havainto on ${baselineAgeMinutes} minuuttia vanha. Laskenta käynnistyy silti, mutta havaintohetken ja aloitushetken välillä kertynyt lumi voi tulla mukaan laskuriin.`
      : null,
    latestDepthCm: sample.depthCm,
    lastSampleAt: sample.time,
    peakDepthCm: sample.depthCm,
    newSnowCm: 0,
    sampleCount: 1,
    stationId: sample.stationId,
    stationName: sample.stationName,
    lastAttemptAt: now,
    lastCheckedAt: now,
    lastCheckStatus: "baseline_set",
    lastError: null,
    lookbackDaysUsed: sample.lookbackDays,
    observationsFoundInLookback: sample.readingsInWindow,
    stoppedAt: null
  };
  // Replacing this KV record ends any previous counter for this city and starts from a new baseline.
  await env.FORECA_CACHE.put(counterKey(city), JSON.stringify(session));
  return readCounter(city, env);
}

async function stopCounter(city, env) {
  const session = await env.FORECA_CACHE.get(counterKey(city), "json");
  if (!session) throw new Error("Tälle kaupungille ei ole aloitettua lumilaskentaa.");
  session.active = false;
  session.stoppedAt = new Date().toISOString();
  session.lastAttemptAt = session.stoppedAt;
  session.lastCheckedAt = session.stoppedAt;
  session.lastCheckStatus = "stopped";
  await env.FORECA_CACHE.put(counterKey(city), JSON.stringify(session));
  return readCounter(city, env);
}

async function sampleActiveCounter(city, env) {
  const key = counterKey(city);
  const before = await env.FORECA_CACHE.get(key, "json");
  if (!before?.active) return;
  const checkedAt = new Date().toISOString();
  try {
    // Query only from just before the last accepted observation. If FMI publishes at uneven
    // intervals (e.g. hourly or several-hourly), the collector still finds the next new point.
    const lastAccepted = Date.parse(before.lastSampleAt || before.baselineObservedAt || checkedAt);
    const start = new Date(Math.max(lastAccepted - 60 * 60 * 1000, Date.parse("2013-01-01T00:00:00Z")));
    const readings = await fetchFmiSnowReadings(city, start, new Date(checkedAt));
    const sample = readings.length ? readings[readings.length - 1] : null;
    // Re-read before writing so a concurrent Stop or new Start cannot be undone by this cron run.
    const current = await env.FORECA_CACHE.get(key, "json");
    if (!current?.active || current.sessionId !== before.sessionId) return;
    current.lastAttemptAt = checkedAt;
    current.lastCheckedAt = checkedAt;
    if (sample && Date.parse(sample.time) > Date.parse(current.lastSampleAt)) {
      // Do NOT discard a new observation merely because FMI delivered it late. It is still
      // chronologically newer than the last point, and its age is displayed separately.
      current.latestDepthCm = sample.depthCm;
      current.lastSampleAt = sample.time;
      current.peakDepthCm = Math.max(Number(current.peakDepthCm ?? current.baselineDepthCm), sample.depthCm);
      current.newSnowCm = Math.max(0, current.peakDepthCm - Number(current.baselineDepthCm));
      current.sampleCount = Number(current.sampleCount || 0) + 1;
      current.lastCheckStatus = "new_observation";
      current.lastError = null;
    } else if (sample) {
      current.lastCheckStatus = "no_new_observation";
      current.lastError = null;
    } else {
      // An empty incremental response is normal when the station has not published a new
      // snow-depth point since the last poll. Keep the prior measurement without treating
      // this as an API failure.
      current.lastCheckStatus = "no_new_observation";
      current.lastError = null;
    }
    await env.FORECA_CACHE.put(key, JSON.stringify(current));
  } catch (error) {
    const current = await env.FORECA_CACHE.get(key, "json");
    if (!current?.active || current.sessionId !== before.sessionId) return;
    current.lastAttemptAt = checkedAt;
    current.lastCheckedAt = checkedAt;
    current.lastCheckStatus = "request_error";
    current.lastError = error?.message || String(error);
    await env.FORECA_CACHE.put(key, JSON.stringify(current));
    console.error(`Snow counter sample failed for ${city}:`, current.lastError);
  }
}

async function sampleActiveCounters(env) {
  await Promise.all(Object.keys(SNOW_STATIONS).map(city => sampleActiveCounter(city, env)));
}

function summarizeIntervals(readings) {
  const gaps = [];
  for (let i = 1; i < readings.length; i++) {
    const gap = (Date.parse(readings[i].time) - Date.parse(readings[i - 1].time)) / 60000;
    if (gap > 0) gaps.push(Math.round(gap * 10) / 10);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const median = sorted.length
    ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : null;
  const round = value => value == null ? null : Math.round(value * 10) / 10;
  return {
    intervalCount: gaps.length,
    medianIntervalMinutes: round(median),
    meanIntervalMinutes: gaps.length ? round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null,
    minimumIntervalMinutes: sorted.length ? sorted[0] : null,
    maximumIntervalMinutes: sorted.length ? sorted[sorted.length - 1] : null,
    intervalsMinutes: gaps.slice(-100)
  };
}

async function snowDiagnostics(city) {
  const station = SNOW_STATIONS[city];
  const now = new Date();
  const start = new Date(now.getTime() - DIAGNOSTIC_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const readings = await fetchFmiSnowReadings(city, start, now);
  const latest = readings.at(-1) || null;
  return {
    city,
    station,
    source: "FMI WFS snow_aws",
    lookbackDays: DIAGNOSTIC_LOOKBACK_DAYS,
    requestStartedAt: start.toISOString(),
    requestEndedAt: now.toISOString(),
    observationCount: readings.length,
    oldestObservationAt: readings[0]?.time || null,
    latestObservationAt: latest?.time || null,
    latestAgeMinutes: latest ? Math.max(0, Math.round((now.getTime() - Date.parse(latest.time)) / 60000)) : null,
    depthsCm: readings.slice(-100),
    cadence: summarizeIntervals(readings),
    explanation: "Collectorin 10 minuutin tarkistusväli ei määrää FMI-anturin havaintoväliä. Tämä raportti laskee havaintojen todelliset aikavälit FMI:n palauttamista aikaleimoista."
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (url.pathname === "/health") return json({ status: "running" });

    if (url.pathname === "/api/foreca" && request.method === "GET") {
      const city = url.searchParams.get("city");
      if (!CITIES[city]) return json({ error: "Use city=vantaa or city=riihimaki" }, 400);
      try {
        let data = await env.FORECA_CACHE.get(city, "json");
        if (!data) data = await refreshCity(city, CITIES[city], env);
        return json(data);
      } catch (error) {
        return json({ error: error.message }, 502);
      }
    }

    if (url.pathname === "/api/snow-depth" && request.method === "GET") {
      const city = url.searchParams.get("city");
      if (!SNOW_STATIONS[city]) return json({ error: "Use city=vantaa or city=riihimaki" }, 400);
      try {
        return json(await latestSnowDepth(city));
      } catch (error) {
        return json({ error: error.message }, 502);
      }
    }

    if (url.pathname.startsWith("/api/snow-counter")) {
      const city = url.searchParams.get("city");
      if (!SNOW_STATIONS[city]) return json({ error: "Use city=vantaa or city=riihimaki" }, 400);
      try {
        if (url.pathname === "/api/snow-counter" && request.method === "GET") {
          return json(await readCounter(city, env));
        }
        if (url.pathname === "/api/snow-counter/diagnostics" && request.method === "GET") {
          return json(await snowDiagnostics(city));
        }
        if (url.pathname === "/api/snow-counter/start" && request.method === "POST") {
          return json(await startCounter(city, env), 201);
        }
        if (url.pathname === "/api/snow-counter/stop" && request.method === "POST") {
          return json(await stopCounter(city, env));
        }
        return json({ error: "Use GET /api/snow-counter, GET /diagnostics, POST /start or POST /stop" }, 405);
      } catch (error) {
        return json({ error: error.message }, 502);
      }
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(controller, env, ctx) {
    // Keep Foreca API usage at its existing 15-minute cadence.
    if (controller?.cron === "*/15 * * * *") {
      ctx.waitUntil(refreshAllForeca(env));
      return;
    }
    // Snow-depth counters are checked every 10 minutes; FMI observation cadence may be slower.
    if (controller?.cron === "*/10 * * * *") {
      ctx.waitUntil(sampleActiveCounters(env));
      return;
    }
    ctx.waitUntil(Promise.all([refreshAllForeca(env), sampleActiveCounters(env)]));
  }
};
