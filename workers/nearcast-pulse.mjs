// Pulse uses the same forecast request, watch consent, channel, receipts and
// dedupe path as normal notifications. Keep evidence here separate from the
// original baselines so a client changing its preference cannot manufacture
// a shift in weather. All times are local to the watched place.
const HOUR = 3600_000;

function clock(minutes) {
  const hour = Math.floor(minutes / 60) % 24;
  const minute = minutes % 60;
  return (hour % 12 || 12) + (minute ? ":" + String(minute).padStart(2, "0") : "") + (hour < 12 ? " AM" : " PM");
}

function hoursForDay(forecast, date, civil, metric) {
  // Repeated/skipped wall times cannot be matched unambiguously with these
  // unzoned provider strings. Keep standard watch handling on transition days.
  if (!civil || civil.endMs - civil.startMs !== 24 * HOUR) return null;
  const raw = forecast.hourly;
  const solar = forecast.daily?.time?.indexOf(date);
  function minute(stamp) {
    if (typeof stamp !== "string" || stamp.slice(0, 10) !== date || !/T([01]\d|2[0-3]):[0-5]\d$/.test(stamp)) return NaN;
    return Number(stamp.slice(11, 13)) * 60 + Number(stamp.slice(14));
  }
  const sunrise = minute(forecast.daily?.sunrise?.[solar]);
  const sunset = minute(forecast.daily?.sunset?.[solar]);
  const times = new Map();
  // Derive the next civil date from its calendar label. Date arithmetic on
  // the UTC representation of that label never uses the device's zone.
  const midnight = new Date(Date.parse(date + "T00:00:00Z") + 24 * HOUR).toISOString().slice(0, 10) + "T00:00";
  for (const [i, time] of (raw?.time || []).entries()) {
    if (time === midnight) {
      if (times.has(24)) return null;
      times.set(24, i);
      continue;
    }
    if (typeof time !== "string" || time.length !== 16 || !time.startsWith(date + "T") || !time.endsWith(":00")) continue;
    const hour = minute(time) / 60;
    if (times.has(hour)) return null;
    times.set(hour, i);
  }
  const snowScale = { cm: 1, inch: 2.54, in: 2.54, "″": 2.54 }[forecast.hourly_units?.snowfall];
  const rows = [];
  // Match the native forecast's interval semantics. Totals and probabilities
  // belong to the hour ENDING at each provider timestamp. Never borrow an
  // adjacent row for a missing timestamp or bridge midnight by array offset.
  for (let hour = 0; hour < 24; hour++) {
    const i = times.get(hour), j = times.get(hour + 1);
    if (i == null || j == null) continue;
    const chance = raw.precipitation_probability?.[j], amount = raw.precipitation?.[j];
    const snow = raw.snowfall?.[j], code = raw.weather_code?.[j];
    const feels = raw.apparent_temperature?.[i], wind = raw.wind_speed_10m?.[i], gust = raw.wind_gusts_10m?.[j];
    if (![chance, amount, code, feels, wind, gust, raw.temperature_2m?.[i]].every(Number.isFinite) ||
        chance < 0 || chance > 100 || amount < 0 || amount * (metric ? 1 : 25.4) > 999 ||
        wind < 0 || wind > 999 || gust < 0 || gust > 999 || Math.abs(feels) > 200 ||
        !Number.isInteger(code) || code < 0 || code > 99) continue;
    const snowCM = Number.isFinite(snow) && snow >= 0 && Number.isFinite(snowScale) && snow * snowScale <= 100
      ? snow * snowScale : null;
    // The phone keeps personal limits locally. Use the intersection of its
    // default walking, running and yard work presets for positive guidance.
    const celsius = metric ? feels : (feels - 32) * 5 / 9;
    const kph = metric ? 1 : 1.609344;
    const dry = chance <= 20 && amount === 0 && snowCM === 0 && code <= 3 &&
      Number.isInteger(raw.weather_code?.[i]) && raw.weather_code[i] >= 0 && raw.weather_code[i] <= 3 &&
      wind * kph <= 20 && gust * kph < 40 && celsius >= 7 && celsius <= 24;
    rows[hour] = { chance, snowCM, dry, code, at: civil.startMs + hour * HOUR };
  }
  function window(start, end) {
    const selected = [];
    for (let h = Math.floor(start / 60); h * 60 < end; h++) {
      if (!rows[h]) return null;
      selected.push(rows[h]);
    }
    return selected.length ? selected : null;
  }
  function dryWindow(start, end) {
    if (!(start >= sunrise && end <= sunset)) return null;
    const hours = window(start, end);
    return hours?.every((item) => item.dry) ? hours : null;
  }
  return { window, dryWindow, rows };
}

function comparable(previous, now, timezone) {
  return previous?.timezone === timezone && Number.isFinite(previous.at) &&
    previous.at <= now && now - previous.at <= 24 * HOUR;
}

// Keep only hours and values needed to compare future windows on later runs.
// No client values are trusted as observations or alternate start times.
export function pulsePlaceReview(snapshot, previous, forecast, civilFor, change) {
  if (change?.type === "place-alert") return change;
  const { checkedAt: now, timezone, placeName } = snapshot;
  const metric = snapshot.unit === "celsius";
  const matched = comparable(previous?.pulse, now, timezone) && snapshot.unit === previous?.unit &&
    Array.isArray(previous.pulse.hours);
  snapshot.pulse = { at: now, timezone, hours: [] };
  const before = new Map((matched ? previous.pulse.hours : []).map((row) => [row.at, row]));
  let snowUpdate, opening;
  for (const day of snapshot.days) {
    const civil = civilFor(day.date);
    const view = hoursForDay(forecast, day.date, civil, metric);
    if (!view) continue;
    for (const row of view.rows) {
      if (row && row.at > now) snapshot.pulse.hours.push({ at: row.at, chance: row.chance, snowCM: row.snowCM });
    }
    if (!matched || day.alertTone || day.stormPotential) continue;
    for (const hour of [0, 6, 12, 18]) {
      const rows = view.window(hour * 60, (hour + 6) * 60);
      if (!rows || rows[0].at < now + HOUR || !rows.every((r) => Number.isFinite(r.snowCM) &&
          Number.isFinite(before.get(r.at)?.snowCM))) continue;
      const next = rows.reduce((total, row) => total + row.snowCM, 0);
      const old = rows.reduce((total, row) => total + before.get(row.at).snowCM, 0);
      if (next < 5 || next - old < 2.5) continue;
      const format = (amount) => metric ? Math.round(amount) : Math.round(amount / 2.54 * 2) / 2;
      snowUpdate ??= {
        type: "place-snow", title: placeName + " · More snow " + day.label,
        body: "The " + clock(hour * 60) + " to " + clock((hour + 6) * 60) +
          " snowfall forecast rose from " + format(old) + " to " + format(next) + (metric ? " cm." : " in."),
        day, hour, tone: "caution", priority: 111, notify: true, updateBaseline: true
      };
    }
    if (snapshot.alertReadiness !== "supported") continue;
    for (let hour = 0; hour < 23; hour++) {
      const rows = view.dryWindow(hour * 60, (hour + 2) * 60);
      if (!rows || rows[0].at < now + HOUR || rows[0].at > now + 6 * HOUR ||
          !rows.every((row) => before.has(row.at)) || !rows.some((row) => before.get(row.at).chance >= 60)) continue;
      opening ??= {
        type: "place-dry-window", title: placeName + " · A drier window " + day.label,
        body: "From " + clock(hour * 60) + " to " + clock((hour + 2) * 60) +
          ", precipitation chances are now " + Math.ceil(Math.max(...rows.map((r) => r.chance))) + "% or less each hour.",
        day, hour, tone: "good", priority: 72, notify: true, updateBaseline: true
      };
    }
  }
  if (change?.notify && !["place-rain", "place-rain-timing", "place-clearing"].includes(change.type)) return change;
  if (snowUpdate) return snowUpdate;
  if (opening && (!change?.notify || change.type === "place-clearing")) return opening;
  if (change?.type === "place-clearing" || !matched) {
    // Never call a whole day clear based on a lower daily maximum.
    return { ...change, notify: Boolean(change?.notify && change.type !== "place-clearing"), updateBaseline: true };
  }
  return change;
}

// This is a forecast comparison, never a reschedule. Only already watched
// schedules can be checked here. The phone checks the complete plan library
// and personal constraints when someone opens the plan and chooses to move.
export function pulsePlanReview(plan, record, forecast, alertState, civil, now, busy, snapshot, change) {
  if (change?.type?.includes("alert") || plan.routine || plan.scheduleType !== "single" ||
      plan.windows?.length !== 1 || plan.timezone !== forecast.timezone) return change;
  const first = plan.windows[0];
  if (first.targetDate !== plan.targetDate || first.startHour !== plan.startHour || first.endHour !== plan.endHour) return change;
  const eligible = plan.startRange ? plan.startRange.earliest < plan.startRange.latest :
    /\b(walk|walking|stroll|hike|hiking|run|running|jog|jogging|yard|yardwork|mow|mowing|garden|gardening|picnic|outdoor|outdoors|outside|cycling|bike|golf|tennis|park)\b/i.test(plan.title);
  if (!eligible) return change;
  const view = hoursForDay(forecast, plan.targetDate, civil, record.client.unit === "celsius");
  if (!view) return change;
  const start = Math.round(plan.startHour * 60), end = Math.round(plan.endHour * 60);
  const chosen = view.window(start, end);
  if (!chosen) return change;
  const peak = Math.round(Math.max(...chosen.map((row) => row.chance)));
  const previous = plan.lastKnown?.snapshot?.pulse;
  snapshot.pulse = { at: now, timezone: plan.timezone, peak };
  if (!comparable(previous, now, plan.timezone) || !Number.isFinite(previous.peak)) return { ...change, updateBaseline: true };
  const startMs = civil.startMs + start * 60000;
  if (startMs < now + HOUR || civil.startMs + end * 60000 > now + 72 * HOUR || peak < 60 || peak - previous.peak < 25 ||
      chosen.some((row) => row.code >= 95) || alertState.readiness !== "supported" || alertState.alerts?.length !== 0 ||
      change?.notify && !["plan-rain", "plan-score", "plan-event-rain"].includes(change.type)) return change;
  for (const shift of [60, -60, 120, -120, 180, -180]) {
    const next = start + shift, finish = end + shift;
    if (plan.startRange && (next < plan.startRange.earliest * 60 || next > plan.startRange.latest * 60)) continue;
    if (startMs + shift * 60000 < now + HOUR || civil.startMs + finish * 60000 > now + 72 * HOUR ||
        !view.dryWindow(next, finish) ||
        busy(civil.startMs + next * 60000, civil.startMs + finish * 60000)) continue;
    const activity = /\b(walk|walking|stroll)\b/i.test(plan.title) ? "walk" :
      /\b(run|running|jog|jogging)\b/i.test(plan.title) ? "run" : "plan";
    const day = new Intl.DateTimeFormat("en-US", { timeZone: plan.timezone, weekday: "short", month: "short", day: "numeric" })
      .format(startMs);
    return {
      type: "plan-rain", title: "A drier time for your " + activity + " · " + day,
      body: "Precipitation chances rose to " + peak + "% for your " + clock(start) + " " + activity +
        ". Starting at " + clock(next) + " looks drier. Compare times before moving.",
      tone: "caution", priority: 121, notify: true, updateBaseline: true, pulse: true
    };
  }
  return change;
}
