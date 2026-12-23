// A Live Activity is authorized by a random per-session identifier, never
// a plan subscription or a device-wide notification token. Each registration
// expires independently of the (much shorter) forecast validity interval.
import { liveArrivalForecast, liveArrivalUpdate } from "./live-arrival.mjs";

const lifetime = 7200;
// The shared forecast limiter allows 30 uncached checks/minute. Even a
// full beta of distinct locations must fit when the five-minute job runs.
const maxActive = 30;
const validID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const terminal = new Set([400, 404, 410]);

function registration(body, now, previous) {
  const { token, latitude, longitude, uses24HourClock, startedAtEpoch, issuedAtEpoch } = body;
  const expiresAtEpoch = startedAtEpoch + lifetime;
  if (typeof token !== "string" || !/^(?:[0-9a-f]{2}){16,256}$/i.test(token) ||
      !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      typeof uses24HourClock !== "boolean" ||
      !Number.isSafeInteger(startedAtEpoch) || startedAtEpoch > now + 60 ||
      expiresAtEpoch <= now || !Number.isSafeInteger(issuedAtEpoch) ||
      issuedAtEpoch < startedAtEpoch - 3600 || issuedAtEpoch > startedAtEpoch + 60) return null;

  const place = { latitude: +latitude.toFixed(3), longitude: +longitude.toFixed(3) };
  if (previous) {
    // Relaunch and token rotation cannot renew, revive or redirect a session.
    if (previous.closed || previous.startedAtEpoch !== startedAtEpoch ||
        previous.place?.latitude !== place.latitude || previous.place?.longitude !== place.longitude ||
        previous.uses24HourClock !== uses24HourClock) return null;
    return { ...previous, token, lastUpdate: token === previous.token ? previous.lastUpdate : null };
  }
  if (now - startedAtEpoch > 180) return null;
  return {
    version: 2, token, place, uses24HourClock, startedAtEpoch,
    expiresAt: new Date(expiresAtEpoch * 1000).toISOString(),
    lastIssue: issuedAtEpoch, lastUpdate: null, dryIssue: null
  };
}

function endState() {
  return { etaMinutes: 0, status: "Forecast updates ended", detail: "Open Nearcast for current conditions.",
    geometryQuality: "nearcast-now", confidence: "Ended", expiresAtEpoch: 0 };
}

export function liveFollowService(env, { prefix, configured, keyHash, admit, send, forecast = liveArrivalForecast }) {
  const bucket = env.PLAN_WATCH_R2;
  const storage = Boolean(bucket?.get && bucket?.head && bucket?.put && bucket?.list && bucket?.delete);
  const enabled = env.ENABLE_LIVE_ACTIVITY_V2 === "true";
  const ready = storage && enabled && configured;
  const reply = (status, obj) => Response.json(obj, { status, headers: { "Cache-Control": "no-store" } });
  const error = (status, message) => reply(status, { ok: false, error: message });
  const path = prefix + "/live-follow-v2/";

  // Conditional writes keep a slow forecast request from resurrecting an
  // ended activity or replacing a newly rotated token.
  const put = (key, body, etag) => bucket.put(key, JSON.stringify(body), {
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json" },
    customMetadata: { expiresAt: body.expiresAt }
  });

  async function handle(request) {
    const route = new URL(request.url).pathname.slice("/api/live-activities/v2/".length);
    if (route === "config" && request.method === "GET") return reply(200, { version: 2, available: ready });
    if (route !== "register" && route !== "end") return error(404, "unknown-action");
    if (request.method !== "POST") return error(405, "post-required");
    if (!storage || (!ready && route === "register")) return error(503, "updates-unavailable");
    if (Number(request.headers.get("content-length")) > 2048) return error(413, "request-too-large");
    const body = await request.json().catch(() => null);
    if (typeof body?.sessionId !== "string" || !validID.test(body.sessionId)) return error(400, "invalid-session");
    if (route === "register") {
      const admission = await admit(request);
      if (!admission.allowed) return error(admission.state === "rate-limited" ? 429 : 503, "try-later");
    }
    const key = path + await keyHash("weather-follow:" + body.sessionId.toLowerCase());
    const existing = await bucket.get(key);
    const previous = await existing?.json();
    if (route === "end") {
      // Keep only a brief tokenless marker against a delayed registration.
      // Deletion requests always work, including during a rollout pause.
      if (!existing && enabled) {
        // A quick dismissal may beat the initial registration. Rate-limit
        // only this missing-session case, never cancellation of an active one.
        if (!(await admit(request)).allowed) return error(429, "try-later");
        const page = await bucket.list({ prefix: path, limit: maxActive });
        if (page.objects.length >= maxActive) return error(503, "capacity");
      }
      if ((existing || enabled) && !previous?.closed) {
        const marker = { closed: true, expiresAt: new Date(Date.now() + 240_000).toISOString() };
        if (!await put(key, marker, existing?.etag)) return error(409, "registration-changed");
      }
      return reply(200, { ok: true });
    }
    const record = registration(body, Math.floor(Date.now() / 1000), previous);
    if (!record) return error(400, "invalid-registration");
    if (existing && record.token === previous.token) {
      return reply(200, { ok: true, version: 2, expiresAt: record.expiresAt });
    }
    if (!existing) {
      const page = await bucket.list({ prefix: path, limit: maxActive });
      if (page.objects.length >= maxActive) return error(503, "capacity");
    }
    if (!await put(key, record, existing?.etag)) return error(409, "registration-changed");
    return reply(200, { ok: true, version: 2, expiresAt: record.expiresAt });
  }

  async function evaluate() {
    const counts = { updated: 0, ended: 0, skipped: 0, failed: 0 };
    if (!storage) return counts;
    const page = await bucket.list({ prefix: path, limit: maxActive * 2 });
    const cache = new Map();
    async function check({ key }) {
      try {
        const row = await bucket.get(key);
        if (!row) return;
        const record = await row.json();
        const deadline = Date.parse(record.expiresAt);
        if (record.closed || !enabled || !Number.isFinite(deadline)) {
          if (!enabled || !(deadline > Date.now())) await bucket.delete(key);
          return;
        }
        const close = async () => {
          try {
            if (ready) await send(record, "end", endState(), key.slice(path.length));
          } finally {
            // Expired subscriptions never retain coordinates for delivery retries.
            await bucket.delete(key);
            counts.ended++;
          }
        };
        if (Date.now() >= deadline) { await close(); return; }
        if (!ready) { counts.skipped++; return; }

        const location = record.place.latitude + "," + record.place.longitude;
        if (!cache.has(location)) cache.set(location, forecast(record.place, env));
        const data = await cache.get(location);
        const now = Date.now();
        if (now >= deadline) { await close(); return; }
        const issue = Math.floor(data?._nearcastForecast?.generatedAtMs / 1000);
        const update = liveArrivalUpdate(data, record, now);
        if (!Number.isFinite(issue) || issue < record.lastIssue || update.kind === "unknown") {
          counts.skipped++;
          return;
        }

        // Check consent again after the potentially lengthy upstream request.
        if ((await bucket.head(key))?.etag !== row.etag) { counts.skipped++; return; }
        if (update.kind === "dry") {
          // Require two nearby independent issues. A service outage cannot
          // turn an hour-old suggestion into confirmation of a dry period.
          if (record.dryIssue && issue > record.dryIssue && issue - record.dryIssue <= 900) {
            await close();
            return;
          }
          await put(key, { ...record, dryIssue: issue, lastIssue: issue }, row.etag);
          counts.skipped++;
          return;
        }
        const state = { ...update.state, refreshed: true };
        const fingerprint = await keyHash(JSON.stringify(state));
        if (record.lastUpdate === fingerprint || state.expiresAtEpoch * 1000 <= Date.now()) {
          counts.skipped++;
          return;
        }
        const delivery = await send(record, "update", state, key.slice(path.length));
        if (!delivery.ok) {
          counts.failed++;
          if (terminal.has(delivery.status)) {
            await put(key, { closed: true, expiresAt: new Date(now + 240_000).toISOString() }, row.etag);
          }
          return;
        }
        await put(key, { ...record, lastIssue: issue, lastUpdate: fingerprint, dryIssue: null }, row.etag);
        counts.updated++;
      } catch {
        // An outage cannot imply clearing. The existing ActivityKit stale
        // deadline remains authoritative if no usable evidence arrives.
        counts.failed++;
      }
    }
    // Bound concurrent provider and APNs requests, reusing the same promise
    // for follows at one location. A slow region cannot hold the whole queue.
    for (let i = 0; i < page.objects.length; i += 3) {
      await Promise.all(page.objects.slice(i, i + 3).map(check));
    }
    return counts;
  }
  return { handle, evaluate };
}
