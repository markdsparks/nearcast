// Scheduled ActivityKit updates use the same forecast service and interval
// boundaries as NativeRadarPointOutlook. No radar arrival or ETA is inferred.
import { handleSharedForecastRequest } from "./shared-forecast-service.mjs";

const QUARTER = 900_000;
const HOUR = 4 * QUARTER;
const UNKNOWN = Object.freeze({ kind: "unknown" });
const probability = n => Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
const amount = n => Number.isFinite(n) && n >= 0 ? n : null;
const thunder = code => [95, 96, 99].includes(code);
const epoch = ms => Math.floor(ms / 1000);

export async function liveArrivalForecast(place, env, dependencies = {}) {
  const { latitude, longitude } = place;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  // Shared 5-minute cache, request coalescing and rate limiter. No push
  // identifiers, user preferences or activity tokens enter the cache key.
  const url = new URL("https://getnearcast.app/api/forecast");
  url.search = new URLSearchParams({ lat: latitude.toFixed(3), lon: longitude.toFixed(3),
    unit: "fahrenheit", precipitation_unit: "mm" });
  const response = await handleSharedForecastRequest(new Request(url), env, {}, { ...dependencies, arrivalOnly: true });
  if (!response.ok) return null;
  const data = await response.json();
  const meta = data?._nearcastForecast;
  if (!Number.isFinite(meta?.latitude) || !Number.isFinite(meta?.longitude) ||
      Math.abs(meta.latitude - latitude) > 0.0011 || Math.abs(meta.longitude - longitude) > 0.0011) return null;
  return data;
}

function phase(code) {
  if ([56, 57, 66, 67].includes(code)) return "Freezing precipitation";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "Snow";
  if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(code)) return "Rain";
  return null;
}

function forecastClock(timeZone, issued, clock24) {
  // A fixed UTC offset would silently shift a band by an hour across DST.
  // Match wall-clock rows against the real offsets on both sides of issue.
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  function local(ms) {
    const fields = Object.fromEntries(formatter.formatToParts(ms).map(p => [p.type, p.value]));
    return Date.UTC(+fields.year, +fields.month - 1, +fields.day, +fields.hour, +fields.minute, +fields.second);
  }
  const offsets = new Set([-12, 0, 12].map(h => {
    const base = Math.floor(issued / 1000) * 1000 + h * HOUR;
    return local(base) - base;
  }));
  function parse(raw, previous, reference = issued) {
    if (typeof raw !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?$/.test(raw)) return NaN;
    if (/(Z|[+-]\d\d:\d\d)$/.test(raw)) return Date.parse(raw);
    const wall = Date.parse(raw + "Z");
    if (!Number.isFinite(wall)) return NaN;
    const candidates = [...offsets].map(offset => wall - offset).filter(ms => local(ms) === wall).sort((a,b) => a-b);
    if (!candidates.length) return NaN;
    if (previous == null) return candidates.filter(ms => ms <= reference).at(-1) ?? candidates[0];
    return candidates.find(ms => ms > previous) ?? candidates[0];
  }
  function label(ms) {
    const time = new Date(local(ms)), h = time.getUTCHours(), m = time.getUTCMinutes();
    const pad = n => String(n).padStart(2, "0");
    const text = clock24 ? pad(h) + ":" + pad(m) : (h % 12 || 12) + (m ? ":" + pad(m) : "") + (h < 12 ? " AM" : " PM");
    const hour = Math.floor(time.getTime() / HOUR);
    if (offsets.size === 1 || ![-HOUR, HOUR].some(d => Math.floor(local(ms + d) / HOUR) === hour)) return text;
    const zone = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(ms).find(p => p.type === "timeZoneName");
    return zone ? text + " " + zone.value : text;
  }
  return { parse, label };
}

function possibleThunder(nws, start, now) {
  if (!Number.isFinite(nws?.checkedAt) || now - nws.checkedAt > 2 * HOUR || nws.checkedAt > now + 60_000 ||
      !Array.isArray(nws.periods)) return false;
  return nws.periods.some(p => Number.isFinite(p?.startMs) && Number.isFinite(p.endMs) &&
    p.endMs > p.startMs && p.startMs < start + QUARTER && p.endMs > start &&
    typeof p.shortForecast === "string" && /thunder/i.test(p.shortForecast) && !/no thunder/i.test(p.shortForecast) &&
    (p.probability == null || probability(p.probability) > 0));
}

function windows(data, now, clock) {
  const series = data.minutely_15, units = data.minutely_15_units;
  if (!Array.isArray(series?.time) || !Array.isArray(series.precipitation) || units?.precipitation !== "mm" ||
      (series.precipitation_probability != null && units.precipitation_probability !== "%")) return [];
  const index = new Map();
  let previous;
  for (const [i, raw] of series.time.slice(0, 100).entries()) {
    const stamp = clock.parse(raw, previous);
    if (!Number.isFinite(stamp)) continue;
    previous = stamp;
    index.set(stamp, index.has(stamp) ? null : i);
  }
  const slots = [];
  // Totals, wet codes and probabilities are END-stamped. A real pair of
  // adjacent timestamps is required, including across local midnight.
  for (let date = Math.floor(now / QUARTER) * QUARTER; date < now + 2 * HOUR; date += QUARTER) {
    const i = index.get(date + QUARTER);
    if (index.get(date) == null || i == null) break;
    const mm = amount(series.precipitation[i]);
    const chance = probability(series.precipitation_probability?.[i]);
    const code = series.weather_code?.[i];
    const type = phase(code);
    const storm = thunder(code) || possibleThunder(data._nearcastForecast.nws, date, now);
    const wet = storm || type != null || mm > 0 || chance >= 30 || (units.snowfall === "cm" && amount(series.snowfall?.[i]) > 0);
    const quiet = !wet && mm === 0 && chance != null && chance < 20;
    slots.push({ date, end: date + QUARTER, mm, chance, type, storm, wet, quiet });
  }
  return slots;
}

function assessment(slots, now, currentWet) {
  const hour = slots.filter(s => s.date < now + HOUR);
  if (!hour.length || hour.at(-1).end < now + HOUR || hour.some(s => s.mm == null)) return UNKNOWN;
  let source = hour.find(s => s.storm) ?? hour.find(s => s.wet);
  if (!source) return !currentWet && hour.every(s => s.quiet) ? { kind: "dry" } : UNKNOWN;
  if (!source.storm && !(source.mm > 0)) return UNKNOWN;

  let start = source.date, end = source.end, change = "possible";
  const dry = hour.findIndex(s => s.quiet);
  if (dry > 0 && hour.length - dry >= 2 && hour.slice(dry).every(s => s.quiet) &&
      hour.slice(0, dry).every(s => s.mm > 0 && !s.storm && s.type === source.type)) {
    start = hour[dry].date;
    end = hour[dry].end;
    const taper = source.type && slots.at(-1).end >= now + 2 * HOUR && slots.slice(dry).every(s => s.quiet);
    change = taper ? "taper" : "easing";
    if (taper) start = Math.max(now, hour[dry - 1].date);
  } else if (source.date <= now && !source.storm && source.type && hour[1].type === source.type &&
             hour[1].mm >= Math.max(source.mm * 2, source.mm + 0.25)) {
    source = hour[1];
    start = source.date;
    end = source.end;
    change = "strengthening";
  } else if (!currentWet && source.date > now && !source.storm &&
             hour.every(s => s.date >= source.date || s.quiet)) {
    change = "onset";
  }
  return { kind: "update", source, change, start, end };
}

export function liveArrivalUpdate(data, { uses24HourClock, expiresAt }, now = Date.now()) {
  const meta = data?._nearcastForecast;
  const issued = meta?.generatedAtMs, deadline = Date.parse(expiresAt);
  if (meta?.version !== 1 || meta.precipitationUnit !== "mm" || !Number.isFinite(issued) ||
      !Number.isFinite(now) || !Number.isFinite(deadline) || issued > now + 60_000 ||
      now >= issued + HOUR || now >= deadline || !data.timezone) return UNKNOWN;
  let clock;
  try { clock = forecastClock(data.timezone, issued, uses24HourClock); }
  catch { return UNKNOWN; }
  const current = data.current;
  const stamp = clock.parse(current?.time, null, now);
  // Missing current evidence cannot justify a new onset or a quiet dismissal.
  const currentWet = !Number.isFinite(stamp) || stamp > now || stamp < issued - 75 * 60_000 ||
    stamp > issued + 60_000 || now - stamp >= 90 * 60_000 ||
    amount(current?.precipitation) > 0 || (amount(current?.precipitation) == null &&
      (phase(current?.weather_code) != null || thunder(current?.weather_code)));
  const result = assessment(windows(data, now, clock), now, currentWet);
  if (result.kind !== "update") return result;
  const { source, change, start, end } = result;
  const verb = { possible: "possible", onset: "may start", easing: "may ease",
    strengthening: "may intensify", taper: "may taper off" }[change];
  const subject = source.storm ? "Storms" : source.type ?? "Precipitation";
  const symbol = source.storm ? "cloud.bolt.rain.fill" :
    ({ Snow: "cloud.snow.fill", Rain: "cloud.rain.fill", "Freezing precipitation": "cloud.sleet.fill" })[source.type] ?? "drop.fill";
  const range = clock.label(start) + "–" + clock.label(end);
  const state = {
    etaMinutes: 0, status: subject + " " + verb, detail: range, confidence: "15-min forecast",
    geometryQuality: "nearcast-now", updatedAtEpoch: epoch(issued), expiresAtEpoch: epoch(Math.min(deadline, issued + HOUR, end)),
    noticeSymbol: symbol, noticeWindow: range, noticeIssued: clock.label(issued), noticeStartEpoch: epoch(start), noticeEndEpoch: epoch(end),
    noticePhase: change
  };
  if ((change === "possible" || change === "onset") && source.chance != null) state.rainChance = Math.round(source.chance);
  return { kind: "update", state };
}
