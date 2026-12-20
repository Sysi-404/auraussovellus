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
const PUSH_SUB_PREFIX = "push-sub:";
const PUSH_STATE_PREFIX = "push-state:";
const VAPID_PUBLIC_KEY = "BJtCTWCAQgzx_bu50ERvof6BpneGZ4O-fMOtMOZm68zJ6q-hHUhv_bWO73s094903e8pZfBdnV8gSDFizV7w8kE";
const VAPID_SUBJECT = "https://auraus-foreca.miikokalevi.workers.dev";
const PUSH_MAX_AGE_MS = 30 * 60 * 1000;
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


function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
function concatBytes(...arrays) {
  const total = arrays.reduce((sum, item) => sum + item.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const item of arrays) { output.set(item, offset); offset += item.length; }
  return output;
}
async function sha256Hex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
function normalizeEcdsaSignature(signature) {
  const sig = new Uint8Array(signature);
  if (sig.length === 64) return sig;
  // Some WebCrypto implementations expose DER; convert it to JOSE r||s.
  if (sig[0] !== 0x30) throw new Error("Unexpected ECDSA signature encoding.");
  let offset = 2;
  if (sig[1] & 0x80) offset = 2 + (sig[1] & 0x7f);
  if (sig[offset++] !== 0x02) throw new Error("Invalid ECDSA signature r value.");
  const rLength = sig[offset++];
  let r = sig.slice(offset, offset + rLength); offset += rLength;
  if (sig[offset++] !== 0x02) throw new Error("Invalid ECDSA signature s value.");
  const sLength = sig[offset++];
  let s = sig.slice(offset, offset + sLength);
  while (r.length > 32 && r[0] === 0) r = r.slice(1);
  while (s.length > 32 && s[0] === 0) s = s.slice(1);
  const output = new Uint8Array(64);
  output.set(r, 32 - r.length);
  output.set(s, 64 - s.length);
  return output;
}
async function createVapidAuthorization(endpoint, env) {
  if (!env.VAPID_PRIVATE_JWK) throw new Error("Cloudflare Secret VAPID_PRIVATE_JWK puuttuu.");
  const privateJwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey(
    "jwk", privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
  );
  const audience = new URL(endpoint).origin;
  const header = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({
    aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: VAPID_SUBJECT
  })));
  const unsigned = `${header}.${claims}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned)
  );
  return `vapid t=${unsigned}.${bytesToBase64Url(normalizeEcdsaSignature(signature))}, k=${VAPID_PUBLIC_KEY}`;
}
async function hkdf(inputKey, salt, info, length) {
  const key = await crypto.subtle.importKey("raw", inputKey, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8
  );
  return new Uint8Array(bits);
}
async function encryptWebPush(subscription, payload) {
  const p256dh = base64UrlToBytes(subscription.keys.p256dh);
  const auth = base64UrlToBytes(subscription.keys.auth);
  if (p256dh.length !== 65 || auth.length < 16) throw new Error("Virheelliset Push-tilauksen avaimet.");
  const clientPublicKey = await crypto.subtle.importKey(
    "raw", p256dh, { name: "ECDH", namedCurve: "P-256" }, false, []
  );
  const serverKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]
  );
  const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", serverKeys.publicKey));
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: clientPublicKey }, serverKeys.privateKey, 256
  ));
  const encoder = new TextEncoder();
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), p256dh, serverPublic);
  const inputKeyMaterial = await hkdf(sharedSecret, auth, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await hkdf(inputKeyMaterial, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(inputKeyMaterial, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", contentKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const plaintext = concatBytes(encoder.encode(JSON.stringify(payload)), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, plaintext
  ));
  // RFC 8291 aes128gcm body: salt(16) || rs(4) || key-id-length(1) || key-id || ciphertext.
  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096 bytes
  return concatBytes(salt, recordSize, new Uint8Array([serverPublic.length]), serverPublic, ciphertext);
}
function validatePushSubscription(subscription) {
  if (!subscription || typeof subscription.endpoint !== "string" || !subscription.keys) {
    throw new Error("Push-tilaus puuttuu tai on virheellinen.");
  }
  const url = new URL(subscription.endpoint);
  const host = url.hostname.toLowerCase();
  const allowed = host === "fcm.googleapis.com" || host === "web.push.apple.com" ||
    host === "updates.push.services.mozilla.com" || host.endsWith(".push.services.mozilla.com");
  if (url.protocol !== "https:" || !allowed) throw new Error("Push-palvelun osoitetta ei hyväksytä.");
  if (typeof subscription.keys.p256dh !== "string" || typeof subscription.keys.auth !== "string") {
    throw new Error("Push-tilauksesta puuttuvat salausavaimet.");
  }
  return url;
}
function sanitizePushPreferences(input) {
  const output = {};
  for (const city of Object.keys(SNOW_STATIONS)) {
    const value = input?.[city] || {};
    output[city] = {
      enabled: value.enabled !== false,
      snowCm: Math.min(20, Math.max(0.5, Number.isFinite(Number(value.snowCm)) ? Number(value.snowCm) : 3)),
      muteMinutes: Math.min(1440, Math.max(15, Number.isFinite(Number(value.muteMinutes)) ? Number(value.muteMinutes) : 60))
    };
  }
  return output;
}
async function savePushSubscription(subscription, preferences, env) {
  validatePushSubscription(subscription);
  const id = await sha256Hex(subscription.endpoint);
  const record = {
    subscription: {
      endpoint: subscription.endpoint,
      expirationTime: subscription.expirationTime || null,
      keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth }
    },
    preferences: sanitizePushPreferences(preferences),
    updatedAt: new Date().toISOString()
  };
  await env.FORECA_CACHE.put(`${PUSH_SUB_PREFIX}${id}`, JSON.stringify(record));
  return { subscriptionId: id.slice(0, 12), updatedAt: record.updatedAt };
}
async function sendWebPush(subscription, payload, env) {
  const endpoint = validatePushSubscription(subscription);
  const body = await encryptWebPush(subscription, payload);
  const authorization = await createVapidAuthorization(subscription.endpoint, env);
  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high"
    },
    body
  });
  return { ok: response.ok, status: response.status, detail: response.ok ? "" : (await response.text()).slice(0, 240) };
}
async function pushTest(request, env) {
  const body = await request.json();
  validatePushSubscription(body.subscription);
  const result = await sendWebPush(body.subscription, {
    title: "Aurausovellus – testiviesti",
    body: "Taustailmoitukset toimivat tällä laitteella.",
    url: "./",
    tag: "auraus-push-test",
    kind: "test"
  }, env);
  if (!result.ok) throw new Error(`Push-palvelu palautti HTTP ${result.status}: ${result.detail}`);
  return { sent: true, status: result.status };
}
async function listPushSubscriptions(env) {
  const records = [];
  let cursor;
  do {
    const page = await env.FORECA_CACHE.list({ prefix: PUSH_SUB_PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys || []) {
      const value = await env.FORECA_CACHE.get(key.name, "json");
      if (value?.subscription?.endpoint) records.push({ id: key.name.slice(PUSH_SUB_PREFIX.length), ...value });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return records;
}
async function checkBackgroundPush(env) {
  if (!env.VAPID_PRIVATE_JWK) {
    console.error("Taustailmoitukset ohitettu: VAPID_PRIVATE_JWK-secret puuttuu.");
    return;
  }
  const subscriptions = await listPushSubscriptions(env);
  if (!subscriptions.length) return;

  // Vantaa and Riihimäki intentionally share the same verified FMI snow-depth station.
  // Fetch its data once per run and evaluate each device's city-specific thresholds.
  const now = new Date();
  let latest = null;
  let stationError = null;
  try {
    const readings = await fetchFmiSnowReadings("vantaa", new Date(now.getTime() - 36 * 60 * 60 * 1000), now);
    latest = readings.at(-1) || null;
    if (!latest || now.getTime() - Date.parse(latest.time) > PUSH_MAX_AGE_MS) latest = null;
  } catch (error) {
    stationError = error?.message || String(error);
  }
  if (stationError) {
    console.error("Taustahälytysten FMI-luku epäonnistui:", stationError);
    return;
  }
  if (!latest) {
    console.log("Taustahälytyksiä ei arvioitu: FMI:n uusin lumensyvyyslukema puuttuu tai on yli 30 minuuttia vanha.");
    return;
  }

  const outcomes = await Promise.allSettled(subscriptions.map(async record => {
    const candidates = [];
    for (const city of Object.keys(SNOW_STATIONS)) {
      const pref = record.preferences?.[city];
      const stateKey = `${PUSH_STATE_PREFIX}${record.id}:${city}`;
      const state = await env.FORECA_CACHE.get(stateKey, "json") || { above: false, thresholdCm: null };
      if (!pref?.enabled) {
        state.above = false;
        state.thresholdCm = pref?.snowCm ?? state.thresholdCm;
        await env.FORECA_CACHE.put(stateKey, JSON.stringify(state));
        continue;
      }
      const threshold = Number(pref.snowCm) || 3;
      const above = latest.depthCm >= threshold;
      const sameThreshold = Number(state.thresholdCm) === threshold;
      if (!above) {
        state.above = false;
        state.thresholdCm = threshold;
        state.lastObservationAt = latest.time;
        await env.FORECA_CACHE.put(stateKey, JSON.stringify(state));
        continue;
      }
      if (state.above === true && sameThreshold) continue;
      candidates.push({ city, threshold, pref, stateKey, state });
    }

    // Both city labels currently point to one physical FMI station. If their threshold
    // is identical, send one combined notification rather than two duplicate alerts.
    const groups = new Map();
    for (const item of candidates) {
      const key = String(item.threshold);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    for (const group of groups.values()) {
      const names = group.map(item => item.city === "vantaa" ? "Vantaa" : "Riihimäki");
      const cityLabel = names.join(" / ");
      const threshold = group[0].threshold;
      const payload = {
        title: "Aurausovellus – lumihälytys",
        body: `${cityLabel}: mitattu lumensyvyys ${latest.depthCm.toFixed(1)} cm (hälytysraja ${threshold.toFixed(1)} cm). Asema: Hyvinkää Hyvinkäänkylä.`,
        url: "./",
        tag: `snow-${group.map(item => item.city).sort().join("-")}`,
        kind: "snow",
        city: group[0].city,
        cities: group.map(item => item.city),
        depthCm: latest.depthCm,
        thresholdCm: threshold,
        observedAt: latest.time
      };
      const sent = await sendWebPush(record.subscription, payload, env);
      if (sent.status === 404 || sent.status === 410) {
        await env.FORECA_CACHE.delete(`${PUSH_SUB_PREFIX}${record.id}`);
        for (const city of Object.keys(SNOW_STATIONS)) {
          await env.FORECA_CACHE.delete(`${PUSH_STATE_PREFIX}${record.id}:${city}`);
        }
        break;
      }
      if (!sent.ok) throw new Error(`Push HTTP ${sent.status}: ${sent.detail}`);
      const sentAt = new Date().toISOString();
      for (const item of group) {
        item.state.above = true;
        item.state.thresholdCm = item.threshold;
        item.state.lastObservationAt = latest.time;
        item.state.lastSentAt = sentAt;
        await env.FORECA_CACHE.put(item.stateKey, JSON.stringify(item.state));
      }
    }
  }));
  for (const result of outcomes) if (result.status === "rejected") console.error("Taustapush-tilauksen käsittely epäonnistui:", result.reason);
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

    if (url.pathname === "/api/push/public-key" && request.method === "GET") {
      return json({ publicKey: VAPID_PUBLIC_KEY, enabled: !!env.VAPID_PRIVATE_JWK });
    }

    if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
      try {
        const body = await request.json();
        return json({ ok: true, ...(await savePushSubscription(body.subscription, body.preferences, env)) }, 201);
      } catch (error) { return json({ error: error.message || "Push-tilauksen tallennus epäonnistui." }, 400); }
    }

    if (url.pathname === "/api/push/settings" && request.method === "POST") {
      try {
        const body = await request.json();
        return json({ ok: true, ...(await savePushSubscription(body.subscription, body.preferences, env)) });
      } catch (error) { return json({ error: error.message || "Push-asetusten tallennus epäonnistui." }, 400); }
    }

    if (url.pathname === "/api/push/unsubscribe" && request.method === "POST") {
      try {
        const body = await request.json();
        validatePushSubscription(body.subscription);
        const id = await sha256Hex(body.subscription.endpoint);
        await env.FORECA_CACHE.delete(`${PUSH_SUB_PREFIX}${id}`);
        for (const city of Object.keys(SNOW_STATIONS)) await env.FORECA_CACHE.delete(`${PUSH_STATE_PREFIX}${id}:${city}`);
        return json({ ok: true, removed: true });
      } catch (error) { return json({ error: error.message || "Push-tilauksen poisto epäonnistui." }, 400); }
    }

    if (url.pathname === "/api/push/test" && request.method === "POST") {
      try { return json(await pushTest(request, env)); }
      catch (error) { return json({ error: error.message || "Testipush epäonnistui." }, 502); }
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
    if (controller?.cron === "*/2 * * * *") {
      ctx.waitUntil(checkBackgroundPush(env));
      return;
    }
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
