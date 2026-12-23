import assert from 'node:assert/strict';
import {
  evaluatePlanWatchPlan, planTimeChoiceEvidence, planTimeChoiceChange, normalizeNativeNotificationPolicy, planWatchCandidateInCooldown,
  planWatchCandidateInQuietHours, planWatchPersistedEvaluationTargets
} from '../workers/radar-capability.mjs';
const policy = { quietStart: 21, quietEnd: 8, minimumIntervalMinutes: 180 };
const now = new Date('2026-11-01T07:30:00Z'); // second 01:30 after Chicago's fall-back
const routine = { type: 'plan-rain', priority: 80, notification: { memoryId: 'walk' } };
const warning = { type: 'plan-alert', priority: 140, notification: { memoryId: 'walk' } };
const record = { client: { owner: 'native-v1', timezone: 'America/Chicago', notificationPolicy: policy },
  lastRoutineSentAt: new Date(now - 60_000).toISOString() };
assert.deepEqual(normalizeNativeNotificationPolicy(policy), policy);
for (const bad of [null, {}, { ...policy, quietStart: -1 }, { ...policy, quietEnd: 24 },
  { ...policy, quietStart: 21.5 }, { ...policy, minimumIntervalMinutes: 0 },
  { ...policy, minimumIntervalMinutes: '180' }]) assert.equal(normalizeNativeNotificationPolicy(bad), null);
assert.equal(planWatchCandidateInQuietHours(record, routine, {}, now), true);
assert.equal(planWatchCandidateInQuietHours(record, routine, {}, new Date('2026-11-01T06:30:00Z')), true,
  'both repeated fall-back hours are quiet');
assert.equal(planWatchCandidateInQuietHours(record, routine, {}, new Date('2026-11-01T14:00:00Z')), false,
  'quiet hours end at the place-independent device-local clock');
assert.equal(planWatchCandidateInQuietHours(record, warning, {}, now), false);
assert.equal(planWatchCandidateInQuietHours(record, { ...routine, priority: 200 }, {}, now), true,
  'ordinary forecast risk cannot masquerade as an urgent official warning');
assert.equal(planWatchCandidateInQuietHours({ client: { ...record.client, notificationPolicy: { ...policy, quietStart: 8, quietEnd: 8 } } }, routine, {}, now), false);
assert.equal(planWatchCandidateInQuietHours({ client: { ...record.client, notificationPolicy: { ...policy, quietStart: 9, quietEnd: 17 } } }, routine, {}, new Date('2026-11-01T16:00:00Z')), true,
  'same-day quiet intervals work');
assert.equal(planWatchCandidateInCooldown(record, routine, now), true);
assert.equal(planWatchCandidateInCooldown(record, warning, now), false);
assert.equal(planWatchCandidateInCooldown(record, { ...routine, priority: 200 }, now), true);
assert.equal(planWatchCandidateInCooldown(record, routine, new Date(Date.parse(record.lastRoutineSentAt) + 180 * 60_000)), false);
assert.equal(planWatchCandidateInCooldown({ ...record, lastRoutineSentAt: 'invalid' }, routine, now), false);
assert.equal(planWatchCandidateInCooldown({ ...record, lastRoutineSentAt: new Date(+now + 60_000).toISOString() }, routine, now), false);
assert.equal(planWatchCandidateInCooldown({ ...record, client: { ...record.client, owner: undefined } }, routine, now), false,
  'legacy clients retain their delivery behavior');
const previous = { id: 'walk', lastKnown: { snapshot: { rainChance: 10 } } };
const updated = { id: 'walk', lastKnown: { snapshot: { rainChance: 80 } } };
const deferred = planWatchPersistedEvaluationTargets({ plans: [previous], evaluatedPlans: [updated], candidates: [routine] });
assert.deepEqual(deferred.plans, [previous], 'quiet/cooldown deferral retains the material comparison baseline');
assert.equal(deferred.deferred, 1);
const delivered = planWatchPersistedEvaluationTargets({ plans: [previous], evaluatedPlans: [updated], candidates: [routine], deliveredCandidate: routine });
assert.deepEqual(delivered.plans, [updated]);
console.log('PASS selective notification policy: validation, device time zone, DST, quiet hours, urgent bypass, cooldown and deferred baselines');

const date = '2026-12-06';
const timePlan = { title: 'Nine holes', targetDate: date, startHour: 15, endHour: 17, timezone: 'America/Chicago',
  startRange: { earliest: 14, latest: 16 } };
const forecastDay = (date) => ({
  timezone: timePlan.timezone,
  hourly: {
    time: Array.from({length: 24}, (_, index) => date + 'T' + String(index).padStart(2, '0') + ':00'),
    ...Object.fromEntries(Object.entries({ temperature_2m: 65, apparent_temperature: 64, precipitation_probability: 10,
      precipitation: 0, weather_code: 1, wind_gusts_10m: 10, wind_speed_10m: 5, uv_index: 0 })
      .map(([key, value]) => [key, Array(24).fill(value)]))
  },
  daily: { time: [date], sunrise: [date + 'T07:00'], sunset: [date + 'T18:00'] }
});
const early = Date.parse(date + 'T14:00:00Z');
const weather = forecastDay(date);
const read = (plan = timePlan, data = weather, alerts = []) => planTimeChoiceEvidence(plan, data, 'fahrenheit', alerts, early);
const quiet = { notify: false, updateBaseline: false };
weather.hourly.precipitation_probability[18] = 95;
assert.equal(read().impact, -1, 'rain beginning at the finish stays outside the decision');
assert.deepEqual(planTimeChoiceChange(timePlan, read(), { choiceImpact: -1 }, quiet), quiet);
weather.hourly.precipitation_probability[17] = 75;
assert.equal(read().alternate, 14 * 60);
const shift = planTimeChoiceChange(timePlan, read(), { choiceImpact: -1 }, quiet);
assert.equal(shift.notify, true);
assert.match(shift.body, /4 PM during your plan.*2 PM start/);
assert.equal(read({...timePlan, startRange: { earliest: 15, latest: 15 }}).alternate, null, 'a fixed game never moves');
assert.equal(read({...timePlan, startRange: { earliest: 14.5, latest: 15 }}).alternate, null, 'no suggestion outside availability');
assert.equal(read(timePlan, weather, [{ onset: date + 'T19:55:00Z', ends: date + 'T20:30:00Z' }]).alternate, null);
const gap = structuredClone(weather);
gap.hourly.time[17] = null;
assert.equal(read(timePlan, gap), null, 'a missing closing measurement cannot imply dry weather');
assert.equal(weather.hourly.precipitation_probability[16], 10, 'comparisons never edit the source cache');
const missing = structuredClone(weather);
missing.hourly.apparent_temperature[14] = null;
assert.equal(read(timePlan, missing).alternate, null);
missing.hourly.apparent_temperature[16] = null;
assert.equal(read(timePlan, missing), null, 'partial evidence never establishes a new baseline');
assert.equal(planTimeChoiceEvidence(timePlan, weather, 'fahrenheit', [], Date.parse(date + 'T21:20:00Z')).alternate, null,
  'an activity already underway is never rescheduled');
const fractional = {...timePlan, startHour: 15.75, endHour: 16.5};
weather.hourly.precipitation_probability[16] = 80;
assert.equal(read(fractional).impact, 15.75 * 60, 'first partial hour belongs to the chosen plan');
const repeatedDay = '2027-11-07';
assert.ok(read({...timePlan, targetDate: repeatedDay}, forecastDay(repeatedDay)), 'an ordinary afternoon still works after the fall clock change');
assert.equal(read({...timePlan, targetDate: repeatedDay, startHour: 1, endHour: 2}, forecastDay(repeatedDay)), null,
  'ambiguous fall-back hours cannot manufacture a move');
const alertChange = { type: 'plan-alert', notify: true, body: 'Official warning' };
assert.equal(planTimeChoiceChange(timePlan, read(), { choiceImpact: -1 }, alertChange), alertChange);
console.log('PASS time choice: outside-window silence, overlap timing, constrained alternatives, official alerts, gaps and DST');

// Exercise registration-shaped data through the same evaluator and payload
// constructor the scheduled job uses, with both external reads in its cache.
const futureDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const watched = { ...timePlan, id: 'native-golf', targetDate: futureDate,
  windows: [{ targetDate: futureDate, startHour: 15, endHour: 17 }],
  place: { name: 'Maryville', latitude: 38.72, longitude: -89.96 } };
const evolving = forecastDay(futureDate);
const context = {
  forecastCache: new Map([['38.720:-89.960:fahrenheit', evolving]]),
  alertsCache: new Map([['38.720:-89.960:alerts', { readiness: 'supported', alerts: [] }]])
};
const client = { client: { owner: 'native-v1', unit: 'fahrenheit' } };
const baseline = await evaluatePlanWatchPlan(watched, client, context);
assert.equal(baseline.candidate, null);
assert.equal(baseline.plan.lastKnown.snapshot.choiceImpact, -1);
evolving.hourly.precipitation_probability[18] = 75;
assert.equal((await evaluatePlanWatchPlan(baseline.plan, client, context)).candidate, null);
evolving.hourly.precipitation_probability[17] = 75;
const delivery = await evaluatePlanWatchPlan(baseline.plan, client, context);
assert.equal(delivery.candidate.notification.memoryId, watched.id);
assert.match(delivery.candidate.notification.body, /4 PM during your plan.*2 PM start/);
assert.equal((await evaluatePlanWatchPlan(delivery.plan, client, context)).candidate, null);
console.log('PASS scheduled evaluator: silent baseline, outside-window silence, exact plan payload and quiet repeat');
