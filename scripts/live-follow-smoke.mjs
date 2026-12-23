import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import worker, { nativeLiveFollow } from "../workers/radar-capability.mjs";

// Local fixtures only. The token and signing key are generated for this run.
// No service calls or Apple credentials are used.
const originalNow = Date.now, originalFetch = globalThis.fetch;
let time = Date.parse("2026-12-23T19:02:00Z"), serial = 0, response = 200;
Date.now = () => time;
const requests = [], objects = new Map();
globalThis.fetch = async (url, options) => {
  requests.push({ url: String(url), headers: new Headers(options.headers), aps: JSON.parse(options.body).aps });
  return new Response(null, { status: response });
};
const bucket = {
  async put(key, data, { onlyIf }) {
    const old = objects.get(key);
    if (onlyIf.etagMatches ? old?.etag !== onlyIf.etagMatches : old !== undefined) return null;
    const result = { etag: String(++serial), json: () => JSON.parse(data) };
    objects.set(key, result);
    return result;
  },
  async get(key) { return objects.get(key); },
  async head(key) { return objects.get(key); },
  async delete(key) { objects.delete(key); },
  async list({ prefix, limit }) {
    return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(key => ({ key })) };
  }
};
const limiter = { async limit() { return { success: true }; } };
const env = {
  PLAN_WATCH_R2: bucket, PLAN_WATCH_REGISTRATION_RATE_LIMITER: limiter,
  PLAN_WATCH_REGISTRATION_GLOBAL_RATE_LIMITER: limiter,
  PLAN_WATCH_APNS_TEAM_ID: "test", PLAN_WATCH_APNS_KEY_ID: "test", PLAN_WATCH_DELIVERY_RETRY_ATTEMPTS: 1,
  PLAN_WATCH_APNS_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" })
};
const body = () => ({
  token: "ab".repeat(32), sessionId: randomUUID(), latitude: 38.721234, longitude: -89.941234,
  placeName: "private", url: "private", environment: "development", bundleId: "unexpected",
  uses24HourClock: false, startedAtEpoch: time / 1000, issuedAtEpoch: time / 1000 - 120
});
const request = (route, payload) => worker.fetch(new Request("https://getnearcast.app/api/live-activities/v2/" + route,
  payload ? { method: "POST", body: JSON.stringify(payload) } : {}), env);
const record = () => [...objects.values()][0]?.json();
const shape = (dry = false) => {
  const start = Math.floor(time / 900000) * 900000;
  const rows = Array.from({ length: 10 }, (_, i) => new Date(start + i * 900000).toISOString().slice(0,16));
  return {
    timezone: "UTC", _nearcastForecast: { version: 1, generatedAtMs: time, precipitationUnit: "mm" },
    current: { time: rows[0], precipitation: 0, weather_code: 2, interval: 900, basis: "modeled-current" },
    current_units: { precipitation: "mm" },
    minutely_15_units: { precipitation: "mm", precipitation_probability: "%" },
    minutely_15: {
      time: rows, precipitation: rows.map((_, i) => i === 2 && !dry ? 1 : 0),
      precipitation_probability: rows.map((_, i) => i === 2 && !dry ? 68 : 0),
      weather_code: rows.map((_, i) => i === 2 && !dry ? 61 : 2)
    }
  };
};
const evaluate = (forecast = async () => shape()) => nativeLiveFollow(env, { forecast }).evaluate();

try {
  let initial = body();
  assert.equal((await (await request("config")).json()).available, false);
  assert.equal((await request("register", initial)).status, 503);
  env.ENABLE_LIVE_ACTIVITY_V2 = "true";
  assert.equal((await (await request("config")).json()).available, true);
  env.PLAN_WATCH_REGISTRATION_RATE_LIMITER = { async limit() { return { success: false }; } };
  assert.equal((await request("register", initial)).status, 429);
  env.PLAN_WATCH_REGISTRATION_RATE_LIMITER = limiter;
  assert.equal((await request("end", { sessionId: initial.sessionId })).status, 200);
  assert.equal((await request("register", initial)).status, 400, "a late registration cannot undo dismissal");
  time += 300000;
  await evaluate();
  initial = body();
  for (const invalid of [{ token: "x" }, { sessionId: "abc" }, { latitude: null }, { longitude: 360 },
      { startedAtEpoch: time / 1000 + 90 }, { issuedAtEpoch: 1 }, { uses24HourClock: null }]) {
    assert.equal((await request("register", { ...initial, ...invalid })).status, 400);
  }
  assert.equal((await request("register", initial)).status, 200);
  assert.equal(objects.size, 1);
  assert.deepEqual(record().place, { latitude: 38.721, longitude: -89.941 });
  assert.doesNotMatch(JSON.stringify(record()), /private|url|bundleId|sessionId/);
  assert.equal(Date.parse(record().expiresAt), time + 7200000);
  assert.equal((await request("register", { ...initial, latitude: 38 })).status, 400);
  assert.equal((await request("register", { ...initial, startedAtEpoch: time / 1000 + 1 })).status, 400);
  const rotated = "cb".repeat(32);
  assert.equal((await request("register", { ...initial, token: rotated })).status, 200);
  const fresh = shape();
  assert.equal((await evaluate(async () => fresh)).updated, 1);
  const { url, headers, aps } = requests[0];
  assert.ok(url.endsWith(rotated));
  assert.equal(headers.get("apns-topic"), "app.nearcast.ios.push-type.liveactivity");
  assert.equal(headers.get("apns-priority"), "5");
  assert.equal(headers.get("apns-push-type"), "liveactivity");
  assert.equal(aps.event, "update");
  assert.equal(aps["content-state"].noticePhase, "onset");
  assert.equal(aps["content-state"].rainChance, 68);
  assert.equal(aps["content-state"].refreshed, true);
  assert.ok(aps["content-state"].noticeIssued);
  assert.equal(aps["stale-date"], aps["content-state"].expiresAtEpoch);
  assert.ok(+headers.get("apns-expiration") <= aps["stale-date"]);
  assert.doesNotMatch(JSON.stringify(aps), /token|latitude|longitude|private|arrivalAtEpoch/);
  time += 300000;
  assert.equal((await evaluate(async () => fresh)).skipped, 1);
  assert.equal((await evaluate(async () => null)).skipped, 1);
  assert.equal((await evaluate(async () => { throw Error("network"); })).failed, 1);
  assert.equal(requests.length, 1);
  const dry = shape(true);
  await evaluate(async () => dry);
  await evaluate(async () => dry);
  assert.equal(requests.length, 1, "one dry issue repeated cannot end the activity");
  time += 300000;
  await evaluate(async () => shape(true));
  assert.equal(requests.at(-1).aps.event, "end");
  assert.ok(requests.at(-1).aps["dismissal-date"] < time / 1000);
  assert.equal(objects.size, 0);

  const next = body();
  await request("register", next);
  const count = requests.length;
  await evaluate(async () => {
    assert.equal((await request("end", { sessionId: next.sessionId })).status, 200);
    return shape();
  });
  assert.equal(requests.length, count, "dismissal during fetch blocks the push");
  assert.ok(record().closed && !record().token && !record().place);
  assert.equal((await request("register", next)).status, 400);
  time += 300000;
  await evaluate();
  assert.equal(objects.size, 0);

  await request("register", body());
  response = 503;
  assert.equal((await evaluate()).failed, 1);
  assert.ok(record().token && !record().lastUpdate, "transient failures retain the last successful state");
  response = 410;
  assert.equal((await evaluate()).failed, 1);
  assert.ok(record().closed && !record().token);
  response = 200;
  time += 300000;
  await evaluate();
  await request("register", body());
  time += 7200000;
  assert.equal((await evaluate()).ended, 1);
  assert.equal(objects.size, 0);
  assert.equal(requests.at(-1).aps.event, "end");
  await request("register", body());
  await request("register", body());
  let fetches = 0;
  assert.equal((await evaluate(async () => { fetches++; return shape(); })).updated, 2);
  assert.equal(fetches, 1);
  for (let i = 2; i < 30; i++) assert.equal((await request("register", body())).status, 200);
  assert.equal((await request("register", body())).status, 503, "bounded beta capacity");
  env.ENABLE_LIVE_ACTIVITY_V2 = "false";
  await evaluate();
  assert.equal(objects.size, 0);
  console.log("PASS Live 2.0 consent, bounded sessions, token rotation, stale APNs, cache sharing, dry confirmation, dismissal and expiry");
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
}
