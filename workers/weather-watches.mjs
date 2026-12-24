// A single user-chosen question about a fixed future window. No chat text,
// plan names or place labels leave the phone. Scheduled work shares the
// production hourly guidance and never evaluates historical dates.
import { liveArrivalForecast } from "./live-arrival.mjs";

const HOUR = 3600,
  DAY = 24 * HOUR,
  LIMIT = 30;
const kinds = new Set(["rain", "clear", "freeze", "change", "golf"]);
const bounded = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
const integer = (v, lo, hi) => Number.isInteger(v) && bounded(v, lo, hi);
const sessionPattern = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const seconds = () => Math.floor(Date.now() / 1000);
function zone(id) {
  if (typeof id !== "string" || !id.length || id.length > 80) return null;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: id,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    return null;
  }
}
function stamp(clock, time) {
  const p = Object.fromEntries(clock.formatToParts(time * 1000).map((x) => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day + "T" + p.hour + ":" + p.minute;
}
function timeline(clock, start, end) {
  const times = [];
  for (let t = start; t <= end; t += HOUR) {
    const text = stamp(clock, t);
    // Civil-time links must round-trip, including the last interval boundary.
    if (!text.endsWith(":00") || text === stamp(clock, t - HOUR) || text === stamp(clock, t + HOUR)) return null;
    if (times.length && Date.parse(text + "Z") - Date.parse(times.at(-1) + "Z") !== HOUR * 1000) return null;
    times.push(text);
  }
  return times;
}
function registration(b, now, previous) {
  const {
    placeId,
    latitude,
    longitude,
    timeZone,
    kind,
    startEpoch,
    endEpoch,
    issuedAtEpoch,
    uses24HourClock,
    metric,
    baseline: src,
    channel: ch,
    quietStart,
    quietEnd,
    quietTimeZone,
  } = b;
  const clock = zone(timeZone);
  const duration = (endEpoch - startEpoch) / HOUR;
  if (
    !clock ||
    !kinds.has(kind) ||
    !bounded(latitude, -90, 90) ||
    !bounded(longitude, -180, 180) ||
    typeof placeId !== "string" ||
    !/^[A-Za-z0-9_.:-]{1,160}$/.test(placeId) ||
    !Number.isSafeInteger(startEpoch) ||
    !Number.isSafeInteger(endEpoch) ||
    endEpoch <= now ||
    !integer(duration, 1, 6) ||
    (kind === "golf" && duration !== 3) ||
    !timeline(clock, startEpoch, endEpoch) ||
    !Number.isSafeInteger(issuedAtEpoch) ||
    typeof uses24HourClock !== "boolean" ||
    typeof metric !== "boolean" ||
    !bounded(src?.peakChance, 0, 100) ||
    !bounded(src?.lowC, -100, 75) ||
    !bounded(src?.highC, src.lowC, 75) ||
    !bounded(src?.peakWindKmh, 0, 450) ||
    ![src.thunder, src.wet, src.golf].every((v) => typeof v === "boolean") ||
    ch?.kind !== "ios-apns" ||
    ch.environment !== "production" ||
    ch.bundleId !== "app.nearcast.ios" ||
    typeof ch.token !== "string" ||
    !/^(?:[a-f\d]{2}){16,100}$/i.test(ch.token)
  )
    return null;
  const quiet = quietStart != null || quietEnd != null;
  if (quiet && (!integer(quietStart, 0, 23) || !integer(quietEnd, 0, 23) || !zone(quietTimeZone))) return null;
  const prefs = {
    uses24HourClock,
    metric,
    quietStart: quiet ? quietStart : null,
    quietEnd: quiet ? quietEnd : null,
    quietTimeZone: quiet ? quietTimeZone : null,
    channel: { kind: ch.kind, bundleId: ch.bundleId, environment: ch.environment, token: ch.token.toLowerCase() },
  };
  const identity = { placeId, latitude, longitude, timeZone, kind, startEpoch, endEpoch, issuedAtEpoch };
  if (previous) {
    if (previous.closed || Object.entries(identity).some(([k, v]) => previous[k] !== v)) return null;
    return { ...previous, ...prefs };
  }
  if (startEpoch <= now || startEpoch > now + 7 * DAY || issuedAtEpoch < now - 5400 || issuedAtEpoch > now + 60)
    return null;
  const { peakChance, lowC, highC, peakWindKmh, wet, thunder, golf } = src;
  return { ...identity, ...prefs, baseline: { peakChance, lowC, highC, peakWindKmh, wet, thunder, golf } };
}
function quietAt(r, now) {
  const a = r.quietStart,
    b = r.quietEnd;
  if (a == null || a === b) return false;
  const h = Number(stamp(zone(r.quietTimeZone), now).slice(11, 13));
  return a < b ? h >= a && h < b : h >= a || h < b;
}

export function weatherWatchReading(r, data, now) {
  const meta = data?._nearcastForecast,
    series = data?.hourly,
    units = data?.hourly_units;
  const issued = meta?.generatedAtMs / 1000;
  if (
    meta?.version !== 1 ||
    !bounded(issued, now - 1800, now + 60) ||
    Math.floor(issued) <= r.issuedAtEpoch ||
    meta.precipitationUnit !== "mm" ||
    !bounded(Math.abs(meta.latitude - r.latitude), 0, 0.0011) ||
    !bounded(Math.abs(meta.longitude - r.longitude), 0, 0.0011) ||
    data.timezone !== r.timeZone ||
    !Array.isArray(series?.time) ||
    units?.precipitation !== "mm" ||
    units?.precipitation_probability !== "%" ||
    units?.temperature_2m !== "°F" ||
    units?.wind_speed_10m !== "mp/h" ||
    units?.apparent_temperature !== "°F" ||
    units?.wind_gusts_10m !== "mp/h" ||
    units?.snowfall !== "cm"
  )
    return null;
  const times = timeline(zone(r.timeZone), r.startEpoch, r.endEpoch);
  if (!times) return null;
  const idx = times.map((s) => series.time.indexOf(s));
  if (!idx.every((i, k) => i >= 0 && series.time.lastIndexOf(times[k]) === i && i === idx[0] + k)) return null;
  const c = (f) => (Number.isFinite(f) ? ((f - 32) * 5) / 9 : NaN);
  const day = data.daily?.time?.indexOf(times[0].slice(0, 10));
  const rise = data.daily?.sunrise?.[day],
    set = data.daily?.sunset?.[day];
  let golf =
    times.length === 4 &&
    typeof rise === "string" &&
    typeof set === "string" &&
    times[0] >= rise &&
    times.at(-1) <= set &&
    rise.slice(0, 10) === times[0].slice(0, 10) &&
    set.slice(0, 10) === rise.slice(0, 10);
  let peakChance = 0,
    lowC = Infinity,
    highC = -Infinity,
    peakWindKmh = 0,
    wet = false,
    thunder = false;
  for (let n = 1; n < idx.length; n++) {
    const i = idx[n - 1],
      j = idx[n];
    // Temperature and wind are instantaneous. Amounts, gusts, wet codes
    // and precipitation chance belong to the hour ending at the next stamp.
    const t = c(series.temperature_2m?.[i]),
      feels = c(series.apparent_temperature?.[i]);
    const wind = series.wind_speed_10m?.[i],
      gust = series.wind_gusts_10m?.[j];
    const chance = series.precipitation_probability?.[j],
      amount = series.precipitation?.[j];
    const flake = series.snowfall?.[j],
      code = series.weather_code?.[j];
    if (
      !bounded(t, -100, 75) ||
      !bounded(feels, -130, 110) ||
      !bounded(wind, 0, 280) ||
      !bounded(gust, 0, 300) ||
      !bounded(chance, 0, 100) ||
      !bounded(amount, 0, 999) ||
      !bounded(flake, 0, 500) ||
      !integer(code, 0, 99)
    )
      return null;
    peakChance = Math.max(peakChance, chance);
    lowC = Math.min(lowC, t);
    highC = Math.max(highC, t);
    peakWindKmh = Math.max(peakWindKmh, wind * 1.609344);
    wet ||= code >= 51 || amount > 0 || flake > 0;
    const start = (r.startEpoch + (n - 1) * HOUR) * 1000;
    const nws = meta.nws;
    thunder ||=
      [95, 96, 99].includes(code) ||
      (bounded(nws?.checkedAt, (now - 7200) * 1000, (now + 60) * 1000) &&
        Array.isArray(nws.periods) &&
        nws.periods.some(
          (p) =>
            p?.startMs < start + 3600000 &&
            p.endMs > start &&
            /thunder/i.test(p.shortForecast) &&
            !/no thunder/i.test(p.shortForecast) &&
            p.probability !== 0,
        ));
    golf &&= feels >= 7 && feels <= 27 && gust * 1.609344 < 40 && code <= 3;
  }
  golf &&= !wet && !thunder && peakChance <= 20 && peakWindKmh <= 20;
  return { peakChance, lowC, highC, peakWindKmh, wet, thunder, golf };
}

export function weatherWatchNotice(r, next) {
  const base = r.baseline;
  const deg = (t) => Math.round(r.metric ? t : (t * 9) / 5 + 32) + (r.metric ? "°C" : "°F");
  const wind = (v) => Math.round(r.metric ? v : v / 1.609344) + (r.metric ? " km/h" : " mph");
  const peak = Math.round(next.peakChance) + "%";
  const clear = (x) => x.peakChance <= 20 && !x.wet && !x.thunder;
  let title, detail;
  if (r.kind === "rain" && base.peakChance < 60 && next.peakChance >= 60) {
    title = "Precipitation looks more likely";
    detail = "Precipitation chance rose from " + Math.round(base.peakChance) + "% to " + peak + ".";
  } else if (r.kind === "clear" && !clear(base) && clear(next)) {
    title = "A drier window";
    detail = "No measurable precipitation forecast. Peak chance " + peak + ".";
  } else if (r.kind === "freeze" && base.lowC > 0 && next.lowC <= 0) {
    title = "Freezing temperatures forecast";
    detail = "The forecast low fell to " + deg(next.lowC) + ".";
  } else if (r.kind === "golf" && !base.golf && next.golf) {
    title = "A better window for golf";
    detail = "Three dry hours forecast with winds up to " + wind(next.peakWindKmh) + ".";
  } else if (r.kind === "change") {
    title = "The forecast shifted";
    if (!base.thunder && next.thunder) detail = "Thunderstorms are now possible.";
    else if (Math.abs(next.peakChance - base.peakChance) >= 25)
      detail = "Precipitation chance changed from " + Math.round(base.peakChance) + "% to " + peak + ".";
    else if (Math.abs(next.lowC - base.lowC) >= 4)
      detail = "The low shifted from " + deg(base.lowC) + " to " + deg(next.lowC) + ".";
    else if (Math.abs(next.highC - base.highC) >= 4)
      detail = "The high shifted from " + deg(base.highC) + " to " + deg(next.highC) + ".";
    else if (Math.abs(next.peakWindKmh - base.peakWindKmh) >= 20)
      detail = "Peak wind changed from " + wind(base.peakWindKmh) + " to " + wind(next.peakWindKmh) + ".";
  }
  if (!detail) return null;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: r.timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: r.uses24HourClock ? "h23" : "h12",
  });
  const when = format.formatRange(r.startEpoch * 1000, r.endEpoch * 1000);
  const start = stamp(zone(r.timeZone), r.startEpoch);
  const query = new URLSearchParams({
    target: "hourly",
    placeId: r.placeId,
    lat: r.latitude,
    lon: r.longitude,
    timezone: r.timeZone,
    date: start.slice(0, 10),
    hour: String(Number(start.slice(11, 13))),
  });
  return {
    title,
    body: when + " · " + detail,
    url: "nearcast://weather?" + query.toString().replaceAll("+", "%20"),
    target: "hourly",
    signal: r.kind,
    source: "weather-watch",
  };
}

export function weatherWatchService(
  env,
  { prefix, configured, keyHash, admit, send, forecast = liveArrivalForecast },
) {
  const bucket = env.PLAN_WATCH_R2,
    enabled = env.ENABLE_WEATHER_WATCHES_V1 === "true";
  const storage = !!(bucket?.get && bucket?.put && bucket?.list && bucket?.delete);
  const ready = enabled && configured && storage;
  const path = prefix + "/weather-watches-v1/";
  const reply = (status, body) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const fail = (status, error) => reply(status, { ok: false, error });
  const put = (key, row, etag) =>
    bucket.put(key, JSON.stringify(row), {
      onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/json" },
      customMetadata: { expires: String(row.endEpoch), closed: row.closed ? "1" : "0" },
    });
  const retire = (key, old, etag) =>
    put(key, { closed: true, endEpoch: Math.max(old?.endEpoch || 0, seconds() + 5401) }, etag);
  async function handle(request) {
    const action = new URL(request.url).pathname.slice("/api/weather-watches/v1/".length);
    if (action === "config" && request.method === "GET") return reply(200, { version: 1, available: ready });
    if (!["register", "end", "status"].includes(action)) return fail(404, "unknown-action");
    if (request.method !== "POST") return fail(405, "post-required");
    if (!storage || (!ready && action === "register")) return fail(503, "unavailable");
    if (Number(request.headers.get("content-length")) > 4096) return fail(413, "request-too-large");
    // A chunked body may omit Content-Length. Bound it before parsing.
    const reader = request.body?.getReader();
    if (!reader) return fail(400, "invalid-request");
    const decoder = new TextDecoder();
    let raw = "",
      received = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > 4096) {
        await reader.cancel();
        return fail(413, "request-too-large");
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
    let b;
    try {
      b = JSON.parse(raw);
    } catch {
      return fail(400, "invalid-request");
    }
    if (typeof b?.sessionId !== "string" || !sessionPattern.test(b.sessionId)) return fail(400, "invalid-session");
    const key = path + (await keyHash("weather-question:" + b.sessionId.toLowerCase()));
    const row = await bucket.get(key),
      previous = await row?.json(),
      now = seconds();
    const closed = !!previous && (previous.closed === true || previous.endEpoch <= now);
    if (action === "status") return reply(200, { ok: true, active: !!previous && !closed && enabled, closed });
    if (closed) return reply(200, { ok: true, active: false, closed: true });
    if (action === "end" && row) {
      if (!(await retire(key, previous, row.etag))) return fail(409, "session-changed");
      return reply(200, { ok: true, active: false, closed: true });
    }
    const record = action === "register" && registration(b, now, previous);
    if (action === "register" && !record) return fail(400, "invalid-watch");
    // Reopening the app must not consume registration quota for existing
    // watches, nor move the baseline forward on token rotation.
    if ((!row || record?.channel?.token !== previous?.channel?.token) && !(await admit(request)).allowed)
      return fail(429, "try-later");
    if (!row) {
      const page = await bucket.list({ prefix: path, limit: 256, include: ["customMetadata"] });
      if (
        page.truncated ||
        page.objects.length >= 250 ||
        page.objects.filter((o) => o.customMetadata?.closed !== "1").length >= LIMIT
      )
        return fail(503, "capacity");
    }
    if (action === "end") {
      if (!(await retire(key, null, null))) return fail(409, "session-changed");
      return reply(200, { ok: true, active: false, closed: true });
    }
    // Once delivery has been claimed, preserve its ETag until it can retire
    // the token. A later foreground sync can retry the preference update.
    if (previous?.claimedUntil > now) return fail(409, "delivery-in-progress");
    if (JSON.stringify(record) !== JSON.stringify(previous) && !(await put(key, record, row?.etag)))
      return fail(409, "session-changed");
    return reply(200, { ok: true, active: true, closed: false });
  }
  async function evaluate() {
    const counts = { sent: 0, ended: 0, failed: 0 };
    if (!storage) return counts;
    const page = await bucket.list({ prefix: path, limit: 256, include: ["customMetadata"] });
    const forecasts = new Map();
    async function check({ key, customMetadata: meta }) {
      try {
        if (meta?.closed === "1" && Number(meta.expires) > seconds()) return;
        const row = await bucket.get(key);
        if (!row) return;
        const r = await row.json(),
          now = seconds();
        if (!(r.endEpoch > now)) {
          await bucket.delete(key);
          counts.ended++;
          return;
        }
        if (!enabled && !r.closed) {
          await retire(key, r, row.etag);
          counts.ended++;
          return;
        }
        if (r.closed || !ready || quietAt(r, now) || r.claimedUntil > now) return;
        const location = r.latitude + "," + r.longitude;
        if (!forecasts.has(location)) forecasts.set(location, forecast(r, env, { weatherWatch: true }));
        const data = await forecasts.get(location);
        const fresh = seconds();
        if (fresh >= r.endEpoch || quietAt(r, fresh)) return;
        const reading = weatherWatchReading(r, data, fresh);
        const message = reading && weatherWatchNotice(r, reading);
        if (!message) return;
        // Atomic claim protects against concurrent sweeps, token rotation
        // and cancellation while the forecast was in flight.
        const claim = await put(key, { ...r, claimedUntil: fresh + 240 }, row.etag);
        if (!claim) return;
        const sent = await send(
          r.channel,
          { ...message, tag: "question-" + key.slice(path.length, path.length + 40) },
          r.endEpoch,
        );
        if (sent.ok || [400, 404, 410].includes(sent.status)) {
          await retire(key, r, claim.etag);
          if (sent.ok) counts.sent++;
          else counts.ended++;
        } else counts.failed++;
      } catch {
        counts.failed++;
      }
    }
    for (let i = 0; i < page.objects.length; i += 3) await Promise.all(page.objects.slice(i, i + 3).map(check));
    return counts;
  }
  return { handle, evaluate };
}
