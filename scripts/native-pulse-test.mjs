// Deterministic weather only. No push tokens, network calls or real recipients.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  handlePlanWatchNotificationConfigRequest, handlePlanWatchNotificationRegisterRequest,
  planWatchApnsPayload, evaluatePlanWatchPlan, evaluateSavedPlaceWatch, planWatchCandidateInCooldown, planWatchCandidateInQuietHours
} from "../workers/radar-capability.mjs";

globalThis.fetch = async () => { throw Error("Network unavailable in Pulse tests"); };
const expected = { planID: "walk", placeID: "maryville", latitude: 38.72, longitude: -89.96,
  timezone: "America/Chicago", date: "2027-05-17", hour: 13 };
const now = Date.parse("2027-05-17T16:00:00Z"); // 11 AM in Maryville
const HOUR = 3600_000;
const place = { id: expected.placeID, timezone: expected.timezone, place: {
  name: "Maryville", countryCode: "US", latitude: expected.latitude, longitude: expected.longitude
} };
const basic = { client: { owner: "native-v1", timezone: expected.timezone, unit: "fahrenheit" } };
const policy = { quietStart: 22, quietEnd: 7, minimumIntervalMinutes: 60, pulseVersion: 1 };
const record = { client: { ...basic.client, notificationPolicy: policy } };
const objects = new Map();
const env = {
  PLAN_WATCH_R2: {
    async put(key, value) { objects.set(key, JSON.parse(value)); },
    async get(key) { return objects.has(key) ? { json: async () => structuredClone(objects.get(key)) } : null; },
    async delete(key) { objects.delete(key); },
    async list({ prefix }) { return { objects: [...objects.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), truncated: false }; }
  },
  PLAN_WATCH_REGISTRATION_RATE_LIMITER: { limit: async () => ({ success: true }) },
  PLAN_WATCH_REGISTRATION_GLOBAL_RATE_LIMITER: { limit: async () => ({ success: true }) },
  PLAN_WATCH_APNS_TEAM_ID: "fixture", PLAN_WATCH_APNS_KEY_ID: "fixture", PLAN_WATCH_APNS_PRIVATE_KEY: "fixture",
  PLAN_WATCH_APNS_BUNDLE_ID: "app.nearcast.ios"
};
const path = "https://getnearcast.app/api/watch/notifications/";
async function register(client) {
  const input = { client, plans: [], places: [place],
    nativeChannel: { token: "ab".repeat(32), bundleId: "app.nearcast.ios", environment: "production" } };
  return handlePlanWatchNotificationRegisterRequest(new Request(path + "register", {
    method: "POST", body: JSON.stringify(input), headers: { "Content-Type": "application/json" }
  }), env);
}
assert.equal((await (await handlePlanWatchNotificationConfigRequest(new Request(path + "config"), env)).json()).nativePulseVersion, 1);
assert.equal((await (await register(basic.client)).json()).pulseVersion, undefined);
assert.equal((await (await register(record.client)).json()).pulseVersion, 1);
const stored = [...objects.keys()].find(key => key.includes("/subscriptions/"));
assert.deepEqual(objects.get(stored).client.notificationPolicy, policy);
const stamps = [now - 9 * HOUR, now - 4 * HOUR];
objects.get(stored).pulseSentAt = stamps;
for (const invalid of [true, "1", 0, 2, null]) {
  assert.equal((await register({ ...basic.client, notificationPolicy: { ...policy, pulseVersion: invalid } })).status, 400);
}
await register(record.client);
assert.deepEqual(objects.get(stored).pulseSentAt, stamps);
const routine = { type: "place-snow", priority: 111 };
const urgent = { type: "place-alert", priority: 135 };
assert.equal(planWatchCandidateInCooldown({ ...record, pulseSentAt: stamps }, routine, now), true);
assert.equal(planWatchCandidateInCooldown({ ...record, pulseSentAt: stamps }, urgent, now), false);
assert.equal(planWatchCandidateInCooldown({ ...record, pulseSentAt: stamps }, routine, now + 15 * HOUR), false);
assert.equal(planWatchCandidateInCooldown({ ...record, lastRoutineSentAt: new Date(now - 2 * HOUR).toISOString() }, routine, now), true);
assert.equal(planWatchCandidateInQuietHours(record, routine, {}, new Date("2027-05-17T04:30:00Z")), true);
assert.equal(planWatchCandidateInQuietHours(record, urgent, {}, new Date("2027-05-17T04:30:00Z")), false);
console.log("PASS Pulse opt-in, old clients, receipt, validation, rolling limit, quiet hours and official warning priority");

function forecast(dates) {
  const time = dates.flatMap(date => Array.from({ length: 24 }, (_, hour) => date + "T" + String(hour).padStart(2, "0") + ":00"));
  const values = { temperature_2m: 70, apparent_temperature: 69, precipitation_probability: 10, precipitation: 0,
    wind_gusts_10m: 10, wind_speed_10m: 5, snowfall: 0, weather_code: 1, uv_index: 0 };
  return { timezone: expected.timezone, utc_offset_seconds: -5 * 3600,
    daily: { time: dates, sunrise: dates.map(date => date + "T06:00"), sunset: dates.map(date => date + "T18:59") },
    hourly: { time, ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, time.map(() => value)])) },
    hourly_units: { snowfall: "cm" } };
}
function context(data, at = now, alerts = { readiness: "supported", alerts: [] }) {
  return { now: at,
    forecastCache: new Map([["38.720:-89.960:fahrenheit", data], ["38.720:-89.960:celsius", data]]),
    alertsCache: new Map([["38.720:-89.960:alerts", alerts]]) };
}

const original = forecast([expected.date, "2027-05-18"]);
original.hourly.precipitation_probability[15] = 80; // 2 to 3 PM
const baseline = await evaluateSavedPlaceWatch(place, record, context(original));
assert.equal(baseline.candidate, null);
const dry = structuredClone(original);
dry.hourly.precipitation_probability[15] = 10;
const opening = await evaluateSavedPlaceWatch(baseline.place, record, context(dry));
assert.equal(opening.candidate?.type, "place-dry-window");
assert.match(opening.candidate.notification.body, /From 1 PM to 3 PM/);
const url = new URL(opening.candidate.notification.url);
assert.equal(url.searchParams.get("hour"), String(expected.hour));
assert.equal(url.searchParams.get("date"), expected.date);
assert.equal(url.searchParams.get("detail"), "rain");
assert.equal(url.searchParams.get("placeId"), expected.placeID);
assert.equal((await evaluateSavedPlaceWatch(opening.place, record, context(dry))).candidate, null);
assert.equal((await evaluateSavedPlaceWatch(baseline.place, basic, context(dry))).candidate.type, "place-clearing");
for (const field of ["snowfall", "precipitation", "temperature_2m", "wind_speed_10m", "apparent_temperature"]) {
  const incomplete = structuredClone(dry);
  incomplete.hourly[field][15] = incomplete.hourly[field][14] = null;
  assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, context(incomplete))).candidate, null);
}
for (const [field, value] of [["wind_speed_10m", 13], ["apparent_temperature", 76], ["wind_gusts_10m", 25], ["weather_code", 45]]) {
  const outside = structuredClone(dry);
  outside.hourly[field][14] = outside.hourly[field][15] = value;
  assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, context(outside))).candidate, null);
}
const celsius = { client: { ...record.client, unit: "celsius" } };
const mild = structuredClone(original);
mild.hourly.apparent_temperature.fill(20);
mild.hourly.wind_speed_10m.fill(20);
const mildInitial = await evaluateSavedPlaceWatch(place, celsius, context(mild));
mild.hourly.precipitation_probability[15] = 10;
assert.equal((await evaluateSavedPlaceWatch(mildInitial.place, celsius, context(mild))).candidate.type, "place-dry-window");
mild.hourly.wind_speed_10m.fill(21);
assert.equal((await evaluateSavedPlaceWatch(mildInitial.place, celsius, context(mild))).candidate, null);
const dark = structuredClone(dry);
dark.daily.sunset[0] = expected.date + "T14:30";
assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, context(dark))).candidate, null);
const noCoverage = context(dry, now, { readiness: "unsupported", alerts: [] });
assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, noCoverage)).candidate, null);
const watch = context(dry, now, { readiness: "supported", alerts: [{ event: "Tornado Warning",
  onset: "2027-05-17T16:05:00Z", ends: "2027-05-17T21:30:00Z" }] });
assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, watch)).candidate.type, "place-alert");
objects.get(stored).places[0].lastKnown = baseline.place.lastKnown;
await register(basic.client);
assert.equal(objects.get(stored).places[0].lastKnown.snapshot.pulse, undefined);
assert.deepEqual(objects.get(stored).places[0].lastKnown.snapshot.days, baseline.place.lastKnown.snapshot.days);
const transition = forecast(["2027-11-07", "2027-11-08"]);
transition.hourly.precipitation_probability[15] = 80;
const transitionAt = Date.parse("2027-11-07T17:00:00Z");
const transitionBaseline = await evaluateSavedPlaceWatch(place, record, context(transition, transitionAt));
transition.hourly.precipitation_probability[15] = 10;
assert.equal((await evaluateSavedPlaceWatch(transitionBaseline.place, record, context(transition, transitionAt))).candidate, null,
  "Do not infer a Pulse window on a repeated-hour day");
console.log("PASS Pulse dry-window change, exact Hourly link, repeat suppression, partial data, darkness and warnings");

const snow = structuredClone(original);
snow.hourly.snowfall[24 + 7] = 8.89; // 6 to 7 AM tomorrow
const snowy = await evaluateSavedPlaceWatch(baseline.place, record, context(snow));
assert.equal(snowy.candidate.type, "place-snow");
assert.match(snowy.candidate.notification.body, /6 AM to 12 PM.*3.5 in/);
assert.equal(new URL(snowy.candidate.notification.url).searchParams.get("date"), "2027-05-18");
for (const key of ["snowfall", "precipitation"]) {
  const missing = structuredClone(snow);
  missing.hourly[key][24 + 12] = null;
  assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, context(missing))).candidate, null);
}
const imperialSnow = structuredClone(snow);
imperialSnow.hourly_units.snowfall = "inch";
imperialSnow.hourly.snowfall[24 + 7] = 3.5;
assert.match((await evaluateSavedPlaceWatch(baseline.place, record, context(imperialSnow))).candidate.notification.body, /3.5 in/);
const unknown = structuredClone(snow);
unknown.hourly_units.snowfall = "mm";
assert.equal((await evaluateSavedPlaceWatch(baseline.place, record, context(unknown))).candidate, null);
const metric = { client: { ...record.client, unit: "celsius" } };
const metricInitial = await evaluateSavedPlaceWatch(place, metric, context(original));
assert.match((await evaluateSavedPlaceWatch(metricInitial.place, metric, context(snow))).candidate.notification.body, /9 cm/);
const noDelta = structuredClone(snow);
noDelta.hourly.snowfall[24 + 7] = 9;
assert.equal((await evaluateSavedPlaceWatch(snowy.place, record, context(noDelta))).candidate, null);
console.log("PASS Pulse snowfall over matched windows, metric and US units, missing intervals, missing units and small changes");

// Tomorrow's sixth interval (11 PM to midnight) needs a provider row
// outside the two-day alert horizon. Today and tomorrow must not share it.
const threeDays = forecast(["2027-05-17", "2027-05-18", "2027-05-19"]);
const eveningBefore = await evaluateSavedPlaceWatch(place, record, context(threeDays));
const evening = structuredClone(threeDays);
evening.hourly.snowfall[48] = 7.62;
const eveningResult = await evaluateSavedPlaceWatch(eveningBefore.place, record, context(evening));
assert.equal(eveningResult.candidate?.type, "place-snow");
assert.match(eveningResult.candidate.notification.body, /6 PM to 12 AM.*3 in/);
assert.match(eveningResult.candidate.notification.title, /tomorrow/);
const eveningURL = new URL(eveningResult.candidate.notification.url);
assert.equal(eveningURL.searchParams.get("date"), "2027-05-18");
assert.equal(eveningURL.searchParams.get("hour"), "18");
for (const fault of ["missing", "wrong date", "duplicate", "invalid snow", "invalid gust", "missing baseline"]) {
  const bad = structuredClone(evening);
  // Earlier hours would reach the threshold even without the final hour.
  // This must never turn a five-hour subtotal into a six-hour forecast.
  bad.hourly.snowfall[47] = 8;
  if (fault === "missing") for (const values of Object.values(bad.hourly)) values.splice(48, 1);
  if (fault === "wrong date") bad.hourly.time[48] = "2027-05-20T00:00";
  if (fault === "duplicate") bad.hourly.time[49] = "2027-05-19T00:00";
  if (fault === "invalid snow") bad.hourly.snowfall[48] = null;
  if (fault === "invalid gust") bad.hourly.wind_gusts_10m[48] = null;
  const previous = fault === "missing baseline" ? opening : eveningBefore;
  assert.equal((await evaluateSavedPlaceWatch(previous.place, record, context(bad))).candidate, null, fault);
}
const beforeMidnight = Date.parse("2027-05-18T04:30:00Z"); // 11:30 PM in Chicago
const earlyLight = structuredClone(threeDays);
earlyLight.daily.sunrise[1] = "2027-05-18T04:30";
earlyLight.hourly.precipitation_probability[30] = 70;
const lateBaseline = await evaluateSavedPlaceWatch(place, record, context(earlyLight, beforeMidnight));
earlyLight.hourly.precipitation_probability[30] = 10;
const morning = await evaluateSavedPlaceWatch(lateBaseline.place, record, context(earlyLight, beforeMidnight));
assert.equal(morning.candidate?.type, "place-dry-window");
assert.match(morning.candidate.notification.title, /tomorrow/);
assert.match(morning.candidate.notification.body, /5 AM to 7 AM/);
assert.equal(morning.candidate.notification.timeScope, "tomorrow");
assert.equal(new URL(morning.candidate.notification.url).searchParams.get("date"), "2027-05-18");
assert.equal(new URL(morning.candidate.notification.url).searchParams.get("hour"), "5");
console.log("PASS Pulse exact midnight endpoint, incomplete and duplicate records, tomorrow label and hour link");

const future = new Date(Date.now() + 24 * HOUR);
if (future.getUTCDay() === 0) future.setUTCDate(future.getUTCDate() + 1);
const date = future.toISOString().slice(0, 10);
const plan = { id: expected.planID, title: "Walk with Nora", scheduleType: "single", timezone: expected.timezone,
  targetDate: date, startHour: 18, endHour: 19, windows: [{ targetDate: date, startHour: 18, endHour: 19 }], place: place.place };
const initial = forecast([date]);
const early = Date.parse(date + "T14:00:00Z");
const planBaseline = await evaluatePlanWatchPlan(plan, record, context(initial, early));
assert.equal(planBaseline.candidate, null);
const wet = structuredClone(initial);
wet.hourly.precipitation_probability[19] = 80;
const reviewed = await evaluatePlanWatchPlan(planBaseline.plan, record, context(wet, early));
assert.equal(reviewed.candidate?.type, "plan-rain");
assert.match(reviewed.candidate.notification.body, /80%.*6 PM walk.*5 PM/);
assert.equal(reviewed.candidate.notification.memoryId, expected.planID);
assert.ok(!reviewed.candidate.notification.body.includes("Nora"));
assert.equal((await evaluatePlanWatchPlan(reviewed.plan, record, context(wet, early))).candidate, null);
assert.equal((await evaluatePlanWatchPlan(planBaseline.plan, basic, context(wet, early))).candidate, null);
// A blocked alternate must leave the normal rain change intact. The raw
// reading at 19:00 is rain for the 18:00 walk, not the following hour.
function ordinaryRain(evaluation) {
  assert.equal(evaluation.candidate?.type, "plan-rain");
  const {title, body} = evaluation.candidate.notification;
  assert.doesNotMatch(title + " " + body, /drier|starting at|looks better/i);
  assert.match(body, /80%|6 PM during your plan/);
}
const missingEnd = structuredClone(initial);
missingEnd.hourly.time[19] = null;
const incomplete = await evaluatePlanWatchPlan(planBaseline.plan, record, context(missingEnd, early));
assert.equal(incomplete.candidate, null);
assert.equal(incomplete.plan.lastKnown.snapshot.rainChance, planBaseline.plan.lastKnown.snapshot.rainChance);
const beforeWalk = structuredClone(initial);
beforeWalk.hourly.precipitation_probability[18] = 90;
assert.equal((await evaluatePlanWatchPlan(planBaseline.plan, record, context(beforeWalk, early))).candidate, null,
  "rain ending before the walk cannot count against it");
const busy = { id: "meeting", timezone: place.timezone, windows: [{ targetDate: date, startHour: 14, endHour: 18 }] };
ordinaryRain(await evaluatePlanWatchPlan(planBaseline.plan, { ...record, plans: [busy] }, context(wet, early)));
const weekdays = [new Date(date + "T12:00:00Z").getUTCDay()];
const routineConflict = { ...busy, startHour: 14, endHour: 18, routine: { startDate: date, weekdays } };
ordinaryRain(await evaluatePlanWatchPlan(planBaseline.plan, { ...record, plans: [routineConflict] }, context(wet, early)));
const routineLater = { ...routineConflict, startHour: 20, endHour: 21 };
assert.equal((await evaluatePlanWatchPlan(planBaseline.plan, { ...record, plans: [routineLater] }, context(wet, early))).candidate.type, "plan-rain");
const exact = { ...planBaseline.plan, startRange: { earliest: 17.5, latest: 18 } };
ordinaryRain(await evaluatePlanWatchPlan(exact, record, context(wet, early)));
const hazard = context(wet, early, { readiness: "supported", alerts: [{ event: "Flood Warning",
  onset: date + "T13:00:00Z", ends: date + "T20:00:00Z" }] });
ordinaryRain(await evaluatePlanWatchPlan(planBaseline.plan, record, hazard));
const stale = structuredClone(planBaseline.plan);
stale.lastKnown.snapshot.pulse.at -= 25 * HOUR;
ordinaryRain(await evaluatePlanWatchPlan(stale, record, context(wet, early)));
const fixed = { ...planBaseline.plan, startRange: { earliest: 18, latest: 18 } };
ordinaryRain(await evaluatePlanWatchPlan(fixed, record, context(wet, early)));
console.log("PASS Pulse drier plan, privacy, same plan deep link, repeated checks, fixed starts, stale data, conflict and old clients");

const apns = { plan: planWatchApnsPayload(reviewed.candidate.notification),
  place: planWatchApnsPayload(opening.candidate.notification), expected };
assert.equal(apns.plan.aps.alert.body, reviewed.candidate.notification.body);
assert.equal(apns.plan.nearcast.url, "https://getnearcast.app/" + reviewed.candidate.notification.url.slice(2));
assert.equal(apns.place.nearcast.url, opening.candidate.notification.url);
assert.ok(reviewed.candidate.notification.url.startsWith("./?"), "Web payload stays relative");
for (const link of ["./", "./?target=plan", "https://example.com/", "//example.com/", reviewed.candidate.notification.url.replace("walk", "another")]) {
  assert.equal(planWatchApnsPayload({ ...reviewed.candidate.notification, url: link }).nearcast.url, link);
}
console.log("PASS APNs trusted plan origin, unchanged web, place and unrelated notification links");
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(apns, null, 2));
