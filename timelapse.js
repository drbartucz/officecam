// Which stored photos become frames of a time-lapse, so that videos of long
// periods stay short. The Pi takes a photo every few minutes; a day's video
// uses every photo, a month's uses one an hour, and a year's (or all time)
// uses the photo nearest local noon each day, so it doesn't flicker between
// day and night.

export const FPS = 30;

const day = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

// Returns { kind, value } for "all", "2026", "2026-12" or "2026-12-09", else null.
export function parsePeriod(value) {
  if (value === "all") return { kind: "all", value };
  if (/^\d{4}$/.test(value)) return { kind: "year", value };
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return { kind: "month", value };
  const match = day.exec(value);
  if (match) {
    const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
    if (date.toISOString().slice(0, 10) === value) return { kind: "day", value };
  }
  return null;
}

// photos/2026/12/2026-12-09T14-05-00Z.jpg -> milliseconds since 1970.
export function photoTime(key) {
  const stamp = key.slice(key.lastIndexOf("/") + 1);
  return Date.UTC(+stamp.slice(0, 4), +stamp.slice(5, 7) - 1, +stamp.slice(8, 10), +stamp.slice(11, 13), +stamp.slice(14, 16));
}

const formatters = new Map();
function wallClock(ms, timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }));
  }
  const parts = Object.fromEntries(formatters.get(timeZone).formatToParts(ms).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: +parts.hour * 60 + +parts.minute, parts };
}
// The local date and minute of the day for one photo, remembered because a
// year has about 100,000 photos and status checks repeat every few seconds.
const localCache = new Map();
function localTime(key, timeZone) {
  const cacheKey = `${timeZone}|${key}`;
  let value = localCache.get(cacheKey);
  if (!value) {
    const { date, minutes } = wallClock(photoTime(key), timeZone);
    value = { date, minutes };
    localCache.set(cacheKey, value);
  }
  return value;
}
// The instant local midnight starts on a date such as "2026-12-09".
function localMidnight(date, timeZone) {
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));
  let start = guess;
  for (let i = 0; i < 2; i++) {
    const { parts } = wallClock(start, timeZone);
    const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    start = guess - (shown - start);
  }
  return start;
}

// The local calendar day [start, end) of a "YYYY-MM-DD" period.
export function dayRange(date, timeZone) {
  const next = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + 1)).toISOString().slice(0, 10);
  return [localMidnight(date, timeZone), localMidnight(next, timeZone)];
}

// Storage prefixes that hold a period's photos. Photos are filed by UTC month,
// so a local day can need two months.
export function prefixesFor(period, timeZone) {
  if (period.kind === "custom") {
    const months = [];
    const first = new Date(period.start);
    for (let at = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1); at < period.end; ) {
      const iso = new Date(at).toISOString();
      months.push(`photos/${iso.slice(0, 4)}/${iso.slice(5, 7)}/`);
      const next = new Date(at);
      at = Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 1);
    }
    return months;
  }
  if (period.kind === "all") return ["photos/"];
  if (period.kind === "year") return [`photos/${period.value}/`];
  if (period.kind === "month") return [`photos/${period.value.slice(0, 4)}/${period.value.slice(5, 7)}/`];
  const [start, end] = dayRange(period.value, timeZone);
  const months = new Set([start, end - 1].map((ms) => new Date(ms).toISOString().slice(0, 7)));
  return [...months].map((month) => `photos/${month.slice(0, 4)}/${month.slice(5, 7)}/`);
}

// The period's photos from sorted storage keys (a day's keys may include
// photos from neighbouring days in the same UTC months).
export function photosIn(period, keys, timeZone) {
  if (period.kind === "custom") return keys.filter((key) => { const at = photoTime(key); return at >= period.start && at < period.end; });
  if (period.kind !== "day") return keys;
  const [start, end] = dayRange(period.value, timeZone);
  return keys.filter((key) => { const at = photoTime(key); return at >= start && at < end; });
}

// The photos, in order, that become video frames.
export function framesFor(period, photos, timeZone) {
  if (period.kind === "day") return photos;
  if (period.kind === "custom") {
    // The first photo in each interval, counted from the start, so a daily
    // video started at noon shows noon each day. An interval with no photo
    // (camera off) is skipped.
    const frames = [];
    let slot = -1;
    const size = period.every * 60_000;
    for (const key of photos) {
      const at = Math.floor((photoTime(key) - period.start) / size);
      if (at !== slot) { frames.push(key); slot = at; }
    }
    return frames;
  }
  if (period.kind === "month") {
    // The first photo of each hour.
    const frames = [];
    let hour = "";
    for (const key of photos) {
      const stamp = key.slice(key.lastIndexOf("/") + 1, key.lastIndexOf("/") + 14);
      if (stamp !== hour) { frames.push(key); hour = stamp; }
    }
    return frames;
  }
  // The photo nearest local noon on each local day. A day with no photo
  // within an hour of noon (camera off) is left out rather than show night.
  const best = new Map();
  for (const key of photos) {
    const { date, minutes } = localTime(key, timeZone);
    const distance = Math.abs(minutes - 12 * 60);
    if (distance > 60) continue;
    const current = best.get(date);
    if (!current || distance < current.distance) best.set(date, { key, distance });
  }
  return [...best.values()].map((item) => item.key);
}

// Custom videos: any span of time, one frame per chosen interval.
// Intervals a viewer can pick, in minutes. The camera takes a photo every 5.
export const CUSTOM_INTERVALS = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440];
// The longest custom video, so one request can't tie the server up for hours.
export const MAX_CUSTOM_FRAMES = 5 * 60 * FPS;

// "2026-12-09T14:05Z" (or with seconds) on a whole minute -> milliseconds, else null.
function wholeMinute(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:00(\.000)?)?Z$/.test(value || "")) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}
function stampOf(ms) { const iso = new Date(ms).toISOString(); return `${iso.slice(0, 13)}-${iso.slice(14, 16)}Z`; }

// A custom period from query values, or null. Its value names the video's
// folder in the bucket, so the same choices reuse the same video.
export function parseCustom(start, end, every, now = Date.now()) {
  const from = wholeMinute(start);
  const to = wholeMinute(end);
  const minutes = Number(every);
  if (from === null || to === null || !CUSTOM_INTERVALS.includes(minutes)) return null;
  if (from < Date.UTC(2020, 0, 1) || to <= from || to > now + 300_000) return null;
  return {
    kind: "custom", start: from, end: to, every: minutes,
    value: `custom/${stampOf(from)}_${stampOf(to)}_${minutes}m`,
    query: `period=custom&start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}&every=${minutes}`,
  };
}

// The most frames a custom period can have: one per interval.
export function customSlots(period) {
  return Math.ceil((period.end - period.start) / (period.every * 60_000));
}

// The photo strip under the dashboard: "hourly" is the first photo of each
// hour over the last 24 hours, and "noon" the photo nearest local noon on each
// of the last 30 days.
export const STRIP_VIEWS = { hourly: { span: 24 * 3_600_000, count: 24 }, noon: { span: 30 * 24 * 3_600_000, count: 30 } };

// Storage prefixes for the UTC months that [start, end] touches.
export function prefixesBetween(start, end) {
  const prefixes = [];
  const at = new Date(start);
  at.setUTCDate(1);
  at.setUTCHours(0, 0, 0, 0);
  while (at.getTime() <= end) {
    const month = at.toISOString().slice(0, 7);
    prefixes.push(`photos/${month.slice(0, 4)}/${month.slice(5, 7)}/`);
    at.setUTCMonth(at.getUTCMonth() + 1);
  }
  return prefixes;
}

// The strip's photos, oldest first, from sorted keys that cover its time span.
export function stripPhotos(view, keys, now, timeZone) {
  const { span, count } = STRIP_VIEWS[view];
  const recent = keys.filter((key) => { const at = photoTime(key); return at > now - span && at <= now; });
  return framesFor({ kind: view === "hourly" ? "month" : "year" }, recent, timeZone).slice(-count);
}
