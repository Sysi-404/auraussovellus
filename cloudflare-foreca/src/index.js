const API = "https://weatherapi.foreca.net/api/v1";
const FMI_WFS = "https://opendata.fmi.fi/wfs";
const CITIES = {
  vantaa: "25.0378,60.2934",
  riihimaki: "24.7771,60.7372"
};
const SNOW_STATIONS = {
  vantaa: { fmisid: "100968", name: "Helsinki-Vantaa lentoasema" },
  riihimaki: { fmisid: "101130", name: "Hyvinkää Hyvinkäänkylä" }
};
const CACHE_TTL = 24 * 60 * 60;
const SNOW_MAX_AGE_MS = 30 * 60 * 1000;
const COUNTER_PREFIX = "snow-counter:";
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
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
    // snow_aws is reported in centimetres. Negative/non-numeric values are missing-value markers.
    if (Number.isFinite(timestamp) && Number.isFinite(value) && value >= 0 && value <= 1000) {
      records.push({ time: new Date(timestamp).toISOString(), depthCm: value });
    }
  }
  records.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return records;
}

async function latestFmiSnowObservation(city) {
  const station = SNOW_STATIONS[city];
  if (!station) throw new Error("Tuntematon kaupunki.");
  const now = new Date();
  const start = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  const url = new URL(FMI_WFS);
  const params = {
    service: "WFS",
    version: "2.0.0",
    request: "getFeature",
    storedquery_id: "fmi::observations::weather::timevaluepair",
    fmisid: station.fmisid,
    parameters: "snow_aws",
    starttime: start.toISOString(),
    endtime: now.toISOString()
  };
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8" },
    cf: { cacheTtl: 0 }
  });
  if (!response.ok) throw new Error(`FMI HTTP ${response.status}`);
  const xml = await response.text();
  const readings = parseFmiSnowXml(xml);
  if (!readings.length) throw new Error(`FMI ei palauttanut snow_aws-lukemia asemalta ${station.name} (${station.fmisid}) viimeisen 6 tunnin ajalta.`);
  const latest = readings[readings.length - 1];
  const ageMs = Date.now() - Date.parse(latest.time);
  if (ageMs < -60_000) throw new Error("FMI palautti tulevaisuuteen ajoitetun havaintoajan.");
  return { ...latest, ageMs: Math.max(0, ageMs), stationId: station.fmisid, stationName: station.name };
}

function counterKey(city) { return `${COUNTER_PREFIX}${city}`; }

async function readCounter(city, env) {
  const session = await env.FORECA_CACHE.get(counterKey(city), "json");
  const sampleAgeMinutes = session?.lastSampleAt
    ? Math.max(0, (Date.now() - Date.parse(session.lastSampleAt)) / 60000)
    : null;
  return { city, active: !!session?.active, session: session || null, sampleAgeMinutes, serverTime: new Date().toISOString() };
}

async function startCounter(city, env) {
  if (!SNOW_STATIONS[city]) throw new Error("Käytä city=vantaa tai city=riihimaki.");
  const sample = await latestFmiSnowObservation(city);
  if (sample.ageMs > SNOW_MAX_AGE_MS) {
    throw new Error(`Viimeisin FMI-lumensyvyyshavainto on ${Math.round(sample.ageMs / 60000)} minuuttia vanha. Laskenta voidaan aloittaa vain enintään 30 minuuttia vanhasta havainnosta.`);
  }
  const now = new Date().toISOString();
  const session = {
    sessionId: crypto.randomUUID(),
    city,
    active: true,
    startedAt: now,
    baselineDepthCm: sample.depthCm,
    baselineObservedAt: sample.time,
    latestDepthCm: sample.depthCm,
    lastSampleAt: sample.time,
    peakDepthCm: sample.depthCm,
    newSnowCm: 0,
    sampleCount: 1,
    stationId: sample.stationId,
    stationName: sample.stationName,
    lastAttemptAt: now,
    lastError: null,
    stoppedAt: null
  };
  // Replacing this KV record ends any previous counter for this city and starts from a fresh baseline.
  await env.FORECA_CACHE.put(counterKey(city), JSON.stringify(session));
  return readCounter(city, env);
}

async function stopCounter(city, env) {
  const session = await env.FORECA_CACHE.get(counterKey(city), "json");
  if (!session) throw new Error("Tälle kaupungille ei ole aloitettua lumilaskentaa.");
  session.active = false;
  session.stoppedAt = new Date().toISOString();
  session.lastAttemptAt = session.stoppedAt;
  await env.FORECA_CACHE.put(counterKey(city), JSON.stringify(session));
  return readCounter(city, env);
}

async function sampleActiveCounter(city, env) {
  const key = counterKey(city);
  const before = await env.FORECA_CACHE.get(key, "json");
  if (!before?.active) return;
  try {
    const sample = await latestFmiSnowObservation(city);
    // Re-read before writing so a concurrent Stop or new Start cannot be undone by this cron run.
    const current = await env.FORECA_CACHE.get(key, "json");
    if (!current?.active || current.sessionId !== before.sessionId) return;
    current.lastAttemptAt = new Date().toISOString();
    if (sample.ageMs > SNOW_MAX_AGE_MS) {
      current.lastError = `FMI-havainto on ${Math.round(sample.ageMs / 60000)} min vanha; lukemaa ei päivitetty.`;
    } else if (Date.parse(sample.time) > Date.parse(current.lastSampleAt)) {
      current.latestDepthCm = sample.depthCm;
      current.lastSampleAt = sample.time;
      current.peakDepthCm = Math.max(Number(current.peakDepthCm ?? current.baselineDepthCm), sample.depthCm);
      // Conservative estimate: greatest rise in measured ground snow depth since Start.
      // This avoids adding sensor noise repeatedly, but is not a direct measure of all snowfall.
      current.newSnowCm = Math.max(0, current.peakDepthCm - Number(current.baselineDepthCm));
      current.sampleCount = Number(current.sampleCount || 0) + 1;
      current.lastError = null;
    } else {
      current.lastError = null;
    }
    await env.FORECA_CACHE.put(key, JSON.stringify(current));
  } catch (error) {
    const current = await env.FORECA_CACHE.get(key, "json");
    if (!current?.active || current.sessionId !== before.sessionId) return;
    current.lastAttemptAt = new Date().toISOString();
    current.lastError = error?.message || String(error);
    await env.FORECA_CACHE.put(key, JSON.stringify(current));
    console.error(`Snow counter sample failed for ${city}:`, current.lastError);
  }
}

async function sampleActiveCounters(env) {
  await Promise.all(Object.keys(SNOW_STATIONS).map(city => sampleActiveCounter(city, env)));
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

    if (url.pathname.startsWith("/api/snow-counter")) {
      const city = url.searchParams.get("city");
      if (!SNOW_STATIONS[city]) return json({ error: "Use city=vantaa or city=riihimaki" }, 400);
      try {
        if (url.pathname === "/api/snow-counter" && request.method === "GET") {
          return json(await readCounter(city, env));
        }
        if (url.pathname === "/api/snow-counter/start" && request.method === "POST") {
          return json(await startCounter(city, env), 201);
        }
        if (url.pathname === "/api/snow-counter/stop" && request.method === "POST") {
          return json(await stopCounter(city, env));
        }
        return json({ error: "Use GET /api/snow-counter, POST /start or POST /stop" }, 405);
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
    // Snow-depth counters are sampled independently every 10 minutes, even with no browser open.
    if (controller?.cron === "*/10 * * * *") {
      ctx.waitUntil(sampleActiveCounters(env));
      return;
    }
    // Safe fallback for manual/ad-hoc scheduled invocations.
    ctx.waitUntil(Promise.all([refreshAllForeca(env), sampleActiveCounters(env)]));
  }
};
