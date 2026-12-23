import assert from "node:assert/strict";
import { liveArrivalUpdate, liveArrivalForecast } from "../workers/live-arrival.mjs";

const Q = 900_000;
const winter = Date.parse("2026-12-23T19:00:00Z");
const position = { latitude: 38.72, longitude: -89.95 };
const fixtures = [];
function forecast(start, cells, offset = () => -6) {
  const local = t => new Date(t + offset(t) * 3600000).toISOString().slice(0, 16);
  const series = { time: [], precipitation: [], precipitation_probability: [], weather_code: [] };
  for (let i = 0; i <= 10; i++) {
    const [mm, code, chance] = cells[i - 1] ?? [0, 2, 5];
    series.time.push(local(start + Q * i));
    series.precipitation.push(mm);
    series.precipitation_probability.push(chance);
    series.weather_code.push(code);
  }
  return {
    timezone: "America/Chicago",
    _nearcastForecast: { version: 1, ...position, generatedAtMs: start, unit: "fahrenheit", precipitationUnit: "mm" },
    current: { time: local(start), interval: 900, weather_code: 2, precipitation: 0, basis: "modeled-current" },
    current_units: { precipitation: "mm" },
    minutely_15: series, minutely_15_units: { precipitation: "mm", precipitation_probability: "%" }
  };
}
function check(data, expected, range, { clock24 = false, now = data._nearcastForecast.generatedAtMs + 120000, parity = true } = {}) {
  const options = { uses24HourClock: clock24, expiresAt: new Date(now + 7200000).toISOString() };
  const result = liveArrivalUpdate(data, options, now);
  assert.equal(result.state?.status ?? result.kind, expected);
  if (range) assert.equal(result.state.noticeWindow, range);
  if (result.state) {
    assert.ok(result.state.expiresAtEpoch * 1000 > now);
    assert.ok(result.state.expiresAtEpoch <= result.state.noticeEndEpoch);
    assert.equal(result.state.arrivalAtEpoch, undefined);
    assert.equal(result.state.etaMinutes, 0);
    assert.doesNotMatch(JSON.stringify(result), /latitude|longitude|placeName|token/);
  }
  if (parity) fixtures.push({ data, now, clock24, result });
  return result.state;
}
const rain = [0.5, 61, 70], snow = [0.25, 73, 85];
const onset = forecast(winter, [, rain, rain]);
const state = check(onset, "Rain may start", "1:15 PM–1:30 PM");
assert.equal(state.rainChance, 70);
assert.equal(state.noticeIssued, "1 PM");
assert.equal(state.noticePhase, "onset");
assert.equal(state.noticeStartEpoch, (winter + Q) / 1000);
check(forecast(winter, [rain, rain]), "Rain may taper off", "1:15 PM–1:45 PM");
check(forecast(winter, [rain]), "Rain may taper off", "1:02 PM–1:30 PM");
check(forecast(winter, [rain,, , , , ,rain]), "Rain may ease", "1:15 PM–1:30 PM");
check(forecast(winter, [rain, [2, 65, 90], rain, rain]), "Rain may intensify", "13:15–13:30", {clock24:true});
check(forecast(winter, [, snow]), "Snow may start");
check(forecast(winter, [, [0.3, 66, 45]]), "Freezing precipitation may start");
check(forecast(winter, [, [0.2, null, null]]), "Precipitation may start");
check(forecast(winter, [rain, , [0, 95, 20]]), "Storms possible", "1:30 PM–1:45 PM");
const nws = forecast(winter, [,rain]);
nws._nearcastForecast.nws = { checkedAt: winter, periods: [
  { startMs: winter + 2*Q, endMs: winter + 3*Q, shortForecast: "Scattered thunderstorms", probability: 40 }
]};
check(nws, "Storms possible", "1:30 PM–1:45 PM");
const current = structuredClone(onset);
current.current.precipitation = 0.5;
check(current, "Rain possible");
check(forecast(winter, []), "dry");
check(forecast(winter, [[0, 3, 40]]), "unknown");
check(forecast(winter, [[0, 3, null]]), "unknown");
check(forecast(winter, [[null, 3, 0],rain]), "unknown");
const missing = structuredClone(onset);
missing.minutely_15.time.splice(1,1);
check(missing, "unknown");
const duplicate = structuredClone(onset);
duplicate.minutely_15.time[2] = duplicate.minutely_15.time[1];
check(duplicate, "unknown");
check(forecast(Date.parse("2026-12-24T05:30Z"), [,rain]), "Rain may start", "11:45 PM–12 AM");
check(forecast(Date.parse("2026-11-01T06:30Z"), [,rain], t => t < Date.parse("2026-11-01T07:00Z") ? -5 : -6),
  "Rain may start", "1:45 AM CDT–1 AM CST");
check(forecast(Date.parse("2026-03-08T07:30Z"), [,rain], t => t < Date.parse("2026-03-08T08:00Z") ? -6 : -5),
  "Rain may start", "1:45 AM–3 AM");
const invalid = structuredClone(onset);
invalid.minutely_15_units.precipitation = "inch";
check(invalid, "unknown", null, {parity:false});
check(onset, "unknown", null, {now:winter+4*Q,parity:false});
check(onset, "unknown", null, {now:winter-61000,parity:false});
const deadline = winter + 60000;
const expiresAt = new Date(deadline).toISOString();
assert.equal(liveArrivalUpdate(onset, {expiresAt}, winter).state.expiresAtEpoch, deadline/1000);
assert.equal(liveArrivalUpdate(onset, {expiresAt}, deadline).kind, "unknown");
const deps = { cache: { async match(req) {
  assert.equal(new URL(req.url).searchParams.get("precipitation_unit"), "mm");
  assert.equal(new URL(req.url).searchParams.get("scope"), "arrival");
  return Response.json(onset);
} } };
assert.deepEqual(await liveArrivalForecast(position, {}, deps), onset);
assert.equal(await liveArrivalForecast({...position, longitude:0}, {}, deps), null);
if (process.argv.includes("--fixtures")) console.log(JSON.stringify(fixtures));
else console.log("PASS Live Arrival window, phase, uncertainty, expiry, cache, provenance, DST and missing coverage");
