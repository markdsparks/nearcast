import "../shared-forecast.js";
import "../current-reality.js";
import { infraredTile } from "./sky-evidence.mjs";

const shared = globalThis.NearcastSharedForecast;
const CACHE_SECONDS = 300;
const inflight = new Map();
const NWS_HEADERS = { Accept: "application/geo+json", "User-Agent": "Nearcast/3.0 (+https://getnearcast.app)" };

function coordinate(value, limit) {
  if (value === null || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= limit ? Number(number.toFixed(3)) : null;
}

function response(body, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? `public, max-age=${CACHE_SECONDS}, s-maxage=${CACHE_SECONDS}` : "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS"
    }
  });
}

async function json(url, fetcher, { headers, timeout = 6500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const result = await fetcher(url, { headers, signal: controller.signal });
    if (!result.ok) throw new Error(`forecast-provider-${result.status}`);
    return await result.json();
  } finally {
    clearTimeout(timer);
  }
}

async function optionalWithin(promise, timeout = 7500) {
  let timer;
  try {
    return await Promise.race([promise.catch(() => null), new Promise(resolve => {
      timer = setTimeout(() => resolve(null), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPrimaryForecast(url, fetcher) {
  try {
    return await json(url, fetcher);
  } catch (error) {
    // A cold provider request can finish just beyond our first deadline. One
    // short retry fits inside the phone/native budgets; never retry throttling
    // or malformed responses and never extend this into an unbounded loop.
    if (error?.name !== "AbortError") throw error;
    return json(url, fetcher, { timeout: 2000 });
  }
}

async function nwsEvidence(latitude, longitude, unit, fetcher, nowMs) {
  const point = await json(`https://api.weather.gov/points/${latitude.toFixed(4)},${longitude.toFixed(4)}`, fetcher, {
    headers: NWS_HEADERS, timeout: 3500
  });
  const read = async url => {
    // Provider links are data, never permission to request arbitrary hosts.
    if (!/^https:\/\/api\.weather\.gov\//.test(String(url || ""))) return null;
    return json(url, fetcher, { headers: NWS_HEADERS, timeout: 3500 }).catch(() => null);
  };
  const [hourly, daily] = await Promise.all([read(point?.properties?.forecastHourly), read(point?.properties?.forecast)]);
  if (!hourly && !daily) return null;
  return { ...shared.normalizeNwsEvidence(hourly, daily, { unit, checkedAt: nowMs }),
    hourlyAvailable: Boolean(hourly), dailyAvailable: Boolean(daily) };
}

// Keep the provider's interval end labels. Models must share the complete
// primary time grid, including the local timezone and daylight-saving folds.
function addSnowfallGuidance(data, models) {
  const stamps = data.hourly.time;
  if (!models || models.timezone !== data.timezone ||
      !Number.isFinite(data.utc_offset_seconds) || models.utc_offset_seconds !== data.utc_offset_seconds ||
      !Array.isArray(models.hourly?.time) || models.hourly.time.length !== stamps.length ||
      !stamps.every((stamp, index) => typeof stamp === "string" && stamp === models.hourly.time[index])) return;
  for (const {id, suffix} of shared.FORECAST_MODELS) {
    const column = "snowfall_" + suffix;
    const amounts = models.hourly[column];
    if (!Array.isArray(amounts) || amounts.length !== stamps.length || models.hourly_units?.[column] !== "cm") continue;
    const values = amounts.map(v => Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);
    if (!values.some(v => v !== null)) continue;
    data.hourly["snowfall_" + id] = values;
    data.hourly_units ??= {};
    data.hourly_units["snowfall_" + id] = "cm";
  }
}

export async function buildSharedForecast({ latitude, longitude, unit, precipitationUnit, fetcher = fetch, observationsLoader, nowMs = Date.now(), sky = false }) {
  const params = shared.buildForecastParams({ latitude, longitude, unit, precipitationUnit });
  const guidanceParams = new URLSearchParams({
    latitude: String(latitude), longitude: String(longitude), hourly: "temperature_2m",
    models: shared.FORECAST_MODELS.map(model => model.suffix).join(","),
    forecast_days: "14", temperature_unit: unit, timezone: "auto"
  });
  // Existing providers only. Independent guidance is optional and bounded;
  // a missing source is represented as missing, never as agreement.
  const basic = `https://api.open-meteo.com/v1/forecast?${params}`;
  if (sky) {
    const winds = [850, 600, 300].flatMap(level => [`wind_speed_${level}hPa`, `wind_direction_${level}hPa`]);
    params.set("hourly", [params.get("hourly"), "cape", "surface_pressure", ...winds].join(","));
  }
  const primary = fetchPrimaryForecast(`https://api.open-meteo.com/v1/forecast?${params}`, fetcher)
    .catch(error => {
      if (sky && /^forecast-provider-(400|422)$/.test(error.message)) return fetchPrimaryForecast(basic, fetcher);
      throw error;
    });
  const infrared = sky ? infraredTile(latitude, longitude, nowMs, fetcher).catch(() => null) : null;
  const temperaturesOnly = guidanceParams.toString();
  const includeSnow = precipitationUnit === "mm";
  if (includeSnow) {
    guidanceParams.set("hourly", "temperature_2m,snowfall");
    guidanceParams.set("precipitation_unit", "mm");
  }
  const fetchGuidance = query => json("https://api.open-meteo.com/v1/forecast?" + query, fetcher);
  const guidance = optionalWithin(fetchGuidance(guidanceParams).catch(error => {
    if (includeSnow && /^forecast-provider-(400|422)$/.test(error.message)) return fetchGuidance(temperaturesOnly);
    throw error;
  }));
  const nws = optionalWithin(nwsEvidence(latitude, longitude, unit, fetcher, nowMs));
  const observations = observationsLoader
    ? optionalWithin(Promise.resolve().then(() => observationsLoader(latitude, longitude)))
    : Promise.resolve(null);
  const [data, guidanceJson, nwsData, observationData] = await Promise.all([primary, guidance, nws, observations]);
  if (!data?.current || !Array.isArray(data?.hourly?.time) || !Array.isArray(data?.daily?.time) || !data?.timezone) {
    throw new Error("forecast-provider-invalid");
  }
  if (includeSnow) addSnowfallGuidance(data, guidanceJson);
  const baseline = shared.temperatureBaseline(data);
  const temperatureGuidance = guidanceJson ? shared.normalizeTemperatureGuidance(guidanceJson, { fetchedAtMs: nowMs }) : null;
  const rawCurrent = { ...data.current };
  shared.applyTemperatureGuidance(data, { baseline, guidance: temperatureGuidance,
    nwsHourly: nwsData?.hourlyTemperatures, nwsDaily: nwsData?.daily, nowMs });
  const resolvedCurrent = shared.canonicalCurrentSnapshot(data, { nowMs });
  const numeric = value => typeof value === "number" && Number.isFinite(value);
  const required = ["temperature_2m", "apparent_temperature", "weather_code", "wind_speed_10m", "wind_direction_10m", "is_day"];
  if (required.some(key => !numeric(rawCurrent[key]) && !numeric(data.hourly[key]?.[resolvedCurrent.hourlyIndex]))) {
    // Native current fields are required. Fail back to the last known forecast
    // instead of transporting defaults that look like real zero readings.
    throw new Error("forecast-current-incomplete");
  }
  data.current = resolvedCurrent;
  const reality = observationData?.status === "ready"
    ? globalThis.NearcastCurrentReality.currentRealityPresentation({ nowMs, unit, current: data.current, observations: observationData })
    : null;
  if (reality?.applied) {
    data.current.temperature_2m = reality.temperature_2m;
    data.current.apparent_temperature = reality.apparent_temperature;
  }
  data._nearcastForecast = {
    version: 1, generatedAtMs: nowMs, latitude, longitude, unit, precipitationUnit,
    sources: {
      temperature: temperatureGuidance?.status === "ready" ? "ready" : "unavailable",
      nws: nwsData ? (nwsData.hourlyAvailable && nwsData.dailyAvailable ? "ready" : "partial") : "unavailable",
      observations: observationData?.status === "ready" ? "ready" : "unavailable"
    },
    baseline, rawCurrent, temperatureGuidance, nws: nwsData,
    observations: observationData?.status === "ready" ? observationData : null,
    nearbyApplied: Boolean(reality?.applied),
    ...(infrared ? { infrared: await optionalWithin(infrared, 120) } : {})
  };
  return data;
}

export async function handleSharedForecastRequest(request, env = {}, ctx = {}, dependencies = {}) {
  if (request.method === "OPTIONS") return response(null, 204);
  if (request.method !== "GET") return response({ error: "method-not-allowed" }, 405);
  const url = new URL(request.url);
  const latitude = coordinate(url.searchParams.get("lat"), 90);
  const longitude = coordinate(url.searchParams.get("lon"), 180);
  const unit = url.searchParams.get("unit") || "fahrenheit";
  const precipitationUnit = url.searchParams.get("precipitation_unit") || (unit === "fahrenheit" ? "inch" : "mm");
  if (latitude === null || longitude === null || !["fahrenheit", "celsius"].includes(unit) || !["inch", "mm"].includes(precipitationUnit)) {
    return response({ error: "invalid-forecast-request" }, 400);
  }
  const cacheUrl = new URL("/api/forecast", url.origin);
  cacheUrl.search = new URLSearchParams({ lat: latitude.toFixed(3), lon: longitude.toFixed(3), unit, precipitation_unit: precipitationUnit }).toString();
  const sky = url.searchParams.get("sky") === "3";
  if (sky) cacheUrl.searchParams.set("sky", "3");
  // An internal Live Activity request omits the optional station lookup.
  // Never serve this stripped response in place of an enriched app forecast.
  if (dependencies.arrivalOnly === true) cacheUrl.searchParams.set("scope", "arrival");
  const key = cacheUrl.toString();
  const cache = dependencies.cache ?? globalThis.caches?.default;
  const cached = cache ? await cache.match(new Request(key)) : null;
  if (cached) return cached;
  const limiter = env.FORECAST_RATE_LIMITER;
  if (limiter?.limit) {
    // Internal schedules share cached forecasts but have independent budgets.
    const key = dependencies.weatherWatch === true ? "weather-watch" : request.headers.get("CF-Connecting-IP") || "anonymous";
    const result = await limiter.limit({ key });
    if (!result.success) return response({ error: "forecast-rate-limited" }, 429);
  }
  try {
    let pending = inflight.get(key);
    if (!pending) {
      pending = buildSharedForecast({ latitude, longitude, unit, precipitationUnit, sky,
        fetcher: dependencies.fetcher, observationsLoader: dependencies.observationsLoader, nowMs: dependencies.nowMs })
        .finally(() => { if (inflight.get(key) === pending) inflight.delete(key); });
      inflight.set(key, pending);
    }
    const result = response(await pending);
    if (cache) {
      const write = cache.put(new Request(key), result.clone()).catch(() => {});
      if (ctx.waitUntil) ctx.waitUntil(write);
      else await write;
    }
    return result;
  } catch (error) {
    const reason = error?.name === "AbortError" ? "forecast-provider-timeout"
      : /^forecast-(provider-\d{3}|provider-invalid|current-incomplete)$/.test(error?.message || "") ? error.message
      : "forecast-provider-unavailable";
    return response({ error: "forecast-unavailable", reason }, 503);
  }
}
