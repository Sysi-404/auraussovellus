const API = "https://weatherapi.foreca.net/api/v1";
const CITIES = {
  vantaa: "25.0378,60.2934",
  riihimaki: "24.7771,60.7372"
};
const CACHE_TTL = 24 * 60 * 60;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json; charset=utf-8"
};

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
  await env.FORECA_CACHE.put(city, JSON.stringify(data), {
    expirationTtl: CACHE_TTL
  });
  return data;
}

async function refreshAll(env) {
  const results = await Promise.allSettled(
    Object.entries(CITIES).map(([city, coordinates]) =>
      refreshCity(city, coordinates, env)
    )
  );
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) {
    console.error("Foreca refresh failures:", failures.map(x => String(x.reason)));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ status: "running" }), { headers: corsHeaders });
    }
    if (url.pathname === "/api/foreca" && request.method === "GET") {
      const city = url.searchParams.get("city");
      if (!CITIES[city]) {
        return new Response(JSON.stringify({ error: "Use city=vantaa or city=riihimaki" }), {
          status: 400,
          headers: corsHeaders
        });
      }
      try {
        let data = await env.FORECA_CACHE.get(city, "json");
        if (!data) data = await refreshCity(city, CITIES[city], env);
        return new Response(JSON.stringify(data), { headers: corsHeaders });
      } catch (error) {
        return new Response(JSON.stringify({ error: error.message }), {
          status: 502,
          headers: corsHeaders
        });
      }
    }
    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: corsHeaders
    });
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(refreshAll(env));
  }
};
