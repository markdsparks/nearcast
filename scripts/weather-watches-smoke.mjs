import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import worker, { nativeWeatherWatches } from "../workers/radar-capability.mjs";
import { weatherWatchNotice, weatherWatchReading } from "../workers/weather-watches.mjs";

// Offline only. Exercise the production request router, conditional writes,
// forecast decision and APNs serialization. No token or account is contacted.
let time = Date.parse("2026-12-24T08:00:00Z");
const originalNow = Date.now,
  originalFetch = globalThis.fetch;
Date.now = () => time;
const requests = [],
  rows = new Map();
let revision = 0,
  status = 200;
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), headers: new Headers(init.headers), payload: JSON.parse(init.body) });
  return new Response(null, { status });
};
const bucket = {
  async put(key, json, { onlyIf, customMetadata }) {
    if (onlyIf.etagMatches ? rows.get(key)?.etag !== onlyIf.etagMatches : rows.has(key)) return null;
    const row = { key, customMetadata, etag: String(++revision), json: () => JSON.parse(json) };
    rows.set(key, row);
    return row;
  },
  async get(key) {
    return rows.get(key);
  },
  async list({ prefix }) {
    return { objects: [...rows.values()].filter((row) => row.key.startsWith(prefix)) };
  },
  async delete(key) {
    rows.delete(key);
  },
};
const limiter = { limit: async () => ({ success: true }) };
const env = {
  PLAN_WATCH_R2: bucket,
  PLAN_WATCH_REGISTRATION_RATE_LIMITER: limiter,
  PLAN_WATCH_REGISTRATION_GLOBAL_RATE_LIMITER: limiter,
  PLAN_WATCH_APNS_TEAM_ID: "test",
  PLAN_WATCH_APNS_KEY_ID: "test",
  PLAN_WATCH_DELIVERY_RETRY_ATTEMPTS: 1,
  PLAN_WATCH_APNS_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
    format: "pem",
    type: "pkcs8",
  }),
};
const call = (action, body) =>
  worker.fetch(
    new Request(
      "https://getnearcast.app/api/weather-watches/v1/" + action,
      body ? { method: "POST", body: JSON.stringify(body) } : {},
    ),
    env,
  );
const baseline = { lowC: 12, highC: 16, peakWindKmh: 10, peakChance: 20, wet: false, thunder: false, golf: false };
const initial = {
  sessionId: randomUUID(),
  placeId: "city-09.78",
  latitude: 38.72,
  longitude: -89.95,
  timeZone: "America/Chicago",
  startEpoch: time / 1000 + 7 * 3600,
  endEpoch: time / 1000 + 10 * 3600,
  issuedAtEpoch: time / 1000 - 600,
  metric: false,
  uses24HourClock: false,
  kind: "rain",
  baseline,
  channel: { kind: "ios-apns", token: "ba".repeat(32), environment: "production", bundleId: "app.nearcast.ios" },
  quietStart: 22,
  quietEnd: 7,
  quietTimeZone: "America/Chicago",
  question: "not stored",
  name: "not stored",
};
const sample = () => ({
  timezone: initial.timeZone,
  _nearcastForecast: {
    generatedAtMs: time,
    latitude: initial.latitude,
    longitude: initial.longitude,
    version: 1,
    precipitationUnit: "mm",
  },
  hourly_units: {
    precipitation: "mm",
    precipitation_probability: "%",
    snowfall: "cm",
    temperature_2m: "°F",
    apparent_temperature: "°F",
    wind_speed_10m: "mp/h",
    wind_gusts_10m: "mp/h",
  },
  hourly: {
    time: ["09", "10", "11", "12"].map((h) => "2026-12-24T" + h + ":00"),
    precipitation: [0, 0, 0, 1],
    precipitation_probability: [0, 10, 10, 80],
    snowfall: [0, 0, 0, 0],
    weather_code: [2, 2, 2, 61],
    temperature_2m: [50, 51, 52, 15],
    apparent_temperature: [49, 50, 51, 15],
    wind_speed_10m: [6, 7, 8, 20],
    wind_gusts_10m: [0, 9, 10, 11],
  },
  daily: { time: ["2026-12-24"], sunrise: ["2026-12-24T07:10"], sunset: ["2026-12-24T16:40"] },
});
const read = (data, r = initial) => weatherWatchReading(r, data, time / 1000);
const evaluate = (forecast = async () => sample()) => nativeWeatherWatches(env, { forecast }).evaluate();
try {
  assert.equal((await (await call("config")).json()).available, false);
  assert.equal((await call("register", initial)).status, 503);
  env.ENABLE_WEATHER_WATCHES_V1 = "true";
  assert.equal((await (await call("config")).json()).available, true);
  env.PLAN_WATCH_REGISTRATION_RATE_LIMITER = { limit: async () => ({ success: false }) };
  assert.equal((await call("register", initial)).status, 429);
  env.PLAN_WATCH_REGISTRATION_RATE_LIMITER = limiter;
  assert.equal((await call("register", { ...initial, text: "a".repeat(4096) })).status, 413);
  for (const invalid of [
    { sessionId: "broken" },
    { startEpoch: time / 1000 },
    { issuedAtEpoch: 0 },
    { timeZone: "Bogus" },
    { latitude: 91 },
    { channel: { ...initial.channel, environment: "development" } },
    { kind: "all" },
    { baseline: {} },
    { quietEnd: 24 },
    { endEpoch: initial.startEpoch + 900 },
    { endEpoch: initial.startEpoch + 7 * 3600 },
  ])
    assert.equal((await call("register", { ...initial, ...invalid })).status, 400);
  assert.equal(rows.size, 0);
  const value = read(sample());
  assert.equal(value.peakChance, 80);
  assert.equal(value.lowC, 10);
  assert.equal(value.wet, true);
  assert.equal(value.golf, false);
  for (const edit of [
    (d) => d.hourly.time.splice(1, 1),
    (d) => d.hourly.time.push(d.hourly.time[1]),
    (d) => (d.hourly.precipitation[2] = null),
    (d) => (d.hourly_units.wind_speed_10m = "km/h"),
    (d) => (d.timezone = "America/New_York"),
    (d) => (d._nearcastForecast.generatedAtMs -= 1900000),
    (d) => (d._nearcastForecast.latitude = 53),
  ]) {
    const bad = sample();
    edit(bad);
    assert.equal(read(bad), null);
  }
  const dry = sample();
  dry.hourly.precipitation = [12, 0, 0, 0];
  dry.hourly.precipitation_probability = [100, 0, 10, 20];
  dry.hourly.weather_code = [65, 1, 1, 1];
  assert.equal(read(dry).golf, true);
  assert.equal(read(dry).wet, false);
  dry._nearcastForecast.nws = {
    checkedAt: time,
    periods: [
      {
        startMs: initial.startEpoch * 1000,
        endMs: initial.endEpoch * 1000,
        shortForecast: "Thunderstorms possible",
        probability: 30,
      },
    ],
  };
  assert.equal(read(dry).golf, false);
  for (const [kind, from, to] of [
    ["clear", value, baseline],
    ["freeze", baseline, { ...baseline, lowC: 0 }],
    ["change", baseline, { ...baseline, highC: 20 }],
    ["change", baseline, { ...baseline, thunder: true }],
    ["change", baseline, { ...baseline, peakWindKmh: 30 }],
    ["golf", baseline, { ...baseline, golf: true }],
    ["rain", baseline, value],
  ]) {
    assert.ok(weatherWatchNotice({ ...initial, kind, baseline: from }, to));
    assert.equal(weatherWatchNotice({ ...initial, kind, baseline: from }, from), null);
  }
  const id = { sessionId: initial.sessionId };
  assert.equal((await call("register", initial)).status, 200);
  assert.equal((await call("register", { ...initial, latitude: 35 })).status, 400);
  assert.doesNotMatch(JSON.stringify([...rows.values()][0].json()), /sessionId|not stored|question/);
  assert.equal((await evaluate()).sent, 0, "honor quiet hours");
  time += 5 * 3600000;
  const channel = { ...initial.channel, token: "dc".repeat(32) };
  assert.equal(
    (await call("register", { ...initial, channel })).status,
    200,
    "token rotation after baseline expires",
  );
  assert.equal((await evaluate(async () => null)).sent, 0);
  assert.equal(
    (
      await evaluate(async () => {
        throw Error("offline");
      })
    ).failed,
    1,
  );
  await Promise.all([evaluate(), evaluate()]);
  assert.equal(requests.length, 1);
  const { url, headers, payload } = requests[0];
  assert.ok(url.endsWith(channel.token));
  assert.equal(headers.get("apns-topic"), "app.nearcast.ios");
  assert.ok(Number(headers.get("apns-expiration")) <= initial.endEpoch);
  assert.match(payload.aps.alert.body, /20% to 80%/);
  const link = new URL(payload.nearcast.url);
  assert.equal(link.searchParams.get("placeId"), initial.placeId);
  assert.equal(link.searchParams.get("hour"), "9");
  assert.equal(link.searchParams.get("date"), "2026-12-24");
  assert.equal((await (await call("status", id)).json()).closed, true);
  assert.equal((await (await call("register", initial)).json()).active, false);
  assert.doesNotMatch(JSON.stringify([...rows.values()][0].json()), /token|latitude|channel/);
  const second = { ...initial, issuedAtEpoch: time / 1000 - 300, sessionId: randomUUID() };
  assert.equal((await call("register", second)).status, 200);
  await evaluate(async () => {
    await call("end", { sessionId: second.sessionId });
    return sample();
  });
  assert.equal(requests.length, 1, "cancellation while refreshing blocks delivery");
  const late = { ...second, sessionId: randomUUID() };
  await call("end", { sessionId: late.sessionId });
  assert.equal((await (await call("register", late)).json()).active, false);
  const retry = { ...second, sessionId: randomUUID() };
  await call("register", retry);
  status = 503;
  assert.equal((await evaluate()).failed, 1);
  assert.equal((await call("register", { ...retry, channel })).status, 409);
  status = 200;
  assert.equal((await evaluate()).sent, 0, "concurrent sweeps leave an in-flight claim alone");
  time += 300000;
  assert.equal((await evaluate()).sent, 1, "try again after a transient failure");
  assert.equal((await evaluate()).sent, 0, "only one accepted notification per watch");
  const expired = { ...second, sessionId: randomUUID() };
  assert.equal((await call("register", expired)).status, 200);
  time += 12 * 3600000;
  const expiredResult = await evaluate();
  assert.equal(expiredResult.sent, 0);
  assert.equal(rows.size, 0);
  if (process.argv[2]) {
    const ios = JSON.parse(readFileSync(process.argv[2], "utf8"));
    time = ios.issuedAtEpoch * 1000;
    const key = { sessionId: ios.sessionId };
    assert.equal((await (await call("register", ios)).json()).active, true);
    assert.equal((await (await call("status", key)).json()).active, true);
    assert.equal((await (await call("end", key)).json()).closed, true);
    console.log("PASS Swift registration → production Worker contract");
  }
  console.log(
    "PASS Weather watches, five conditions, interval alignment, quiet hours, consent, delivery, retirement and cancellation",
  );
} finally {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
}
