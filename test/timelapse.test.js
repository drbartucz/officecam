import test from "node:test";
import assert from "node:assert/strict";
import { parsePeriod, parseCustom, customSlots, MAX_CUSTOM_FRAMES, photoTime, dayRange, prefixesFor, photosIn, framesFor, prefixesBetween, stripPhotos } from "../timelapse.js";

const zone = "America/Chicago";
// Every 5 minutes from `start` (UTC) for `hours` hours, as storage keys.
function keys(start, hours) {
  const result = [];
  for (let at = Date.parse(start); at < Date.parse(start) + hours * 3_600_000; at += 300_000) {
    const iso = new Date(at).toISOString();
    result.push(`photos/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(0, 13)}-${iso.slice(14, 16)}-00Z.jpg`);
  }
  return result;
}

test("periods are all time, a year, a month or a real day", () => {
  assert.deepEqual(parsePeriod("all"), { kind: "all", value: "all" });
  assert.deepEqual(parsePeriod("2026"), { kind: "year", value: "2026" });
  assert.deepEqual(parsePeriod("2026-12"), { kind: "month", value: "2026-12" });
  assert.deepEqual(parsePeriod("2026-12-09"), { kind: "day", value: "2026-12-09" });
  for (const bad of ["", "2026-13", "2026-02-30", "26-12-09", "../x", "2026-12-9"]) assert.equal(parsePeriod(bad), null, bad);
});

test("photo times read both hourly and 5-minute names", () => {
  assert.equal(photoTime("photos/2026/12/2026-12-09T14-00-00Z.jpg"), Date.parse("2026-12-09T14:00:00Z"));
  assert.equal(photoTime("photos/2026/12/2026-12-09T14-35-00Z.jpg"), Date.parse("2026-12-09T14:35:00Z"));
});

test("a day is the local calendar day, including daylight-saving changes", () => {
  assert.deepEqual(dayRange("2026-12-09", zone), [Date.parse("2026-12-09T06:00:00Z"), Date.parse("2026-12-10T06:00:00Z")]);
  const [start, end] = dayRange("2026-03-08", zone); // clocks go forward
  assert.equal(start, Date.parse("2026-03-08T06:00:00Z"));
  assert.equal(end - start, 23 * 3_600_000);
  // The last local day of November reaches into December in UTC.
  assert.deepEqual(prefixesFor(parsePeriod("2026-11-30"), zone), ["photos/2026/11/", "photos/2026/12/"]);
  assert.deepEqual(prefixesFor(parsePeriod("2026-11-15"), zone), ["photos/2026/11/"]);
});

test("a day's video uses every photo of that local day", () => {
  const all = keys("2026-12-09T00:00:00Z", 48);
  const period = parsePeriod("2026-12-09");
  const photos = photosIn(period, all, zone);
  assert.equal(photos.length, 288);
  assert.equal(photos[0], "photos/2026/12/2026-12-09T06-00-00Z.jpg");
  assert.deepEqual(framesFor(period, photos, zone), photos);
});

test("a month's video uses the first photo of each hour", () => {
  const photos = keys("2026-12-01T00:00:00Z", 24 * 31);
  const frames = framesFor(parsePeriod("2026-12"), photos, zone);
  assert.equal(frames.length, 744); // about 25 seconds at 30 fps
  assert.ok(frames.every((key) => key.endsWith("-00-00Z.jpg")));
  // A missed :00 photo is replaced by the next one that hour.
  const gap = framesFor(parsePeriod("2026-12"), photos.filter((key) => !key.endsWith("T05-00-00Z.jpg")), zone);
  assert.ok(gap.includes("photos/2026/12/2026-12-01T05-05-00Z.jpg"));
});

test("a year's video uses the photo nearest local noon each day", () => {
  const photos = keys("2026-06-01T00:00:00Z", 24 * 10);
  const frames = framesFor(parsePeriod("2026"), photos, zone);
  assert.equal(frames.length, 10);
  // Noon in Chicago is 17:00 UTC in summer.
  assert.ok(frames.every((key) => key.endsWith("T17-00-00Z.jpg")), frames.join());
  // Days without a photo near noon are skipped instead of showing night.
  const evening = framesFor(parsePeriod("2026"), keys("2026-06-01T02:00:00Z", 4), zone);
  assert.deepEqual(evening, []);
  const winter = framesFor(parsePeriod("all"), keys("2026-12-01T00:00:00Z", 48), zone);
  assert.ok(winter.every((key) => key.endsWith("T18-00-00Z.jpg")), winter.join());
});

test("a custom period needs whole-minute times in order and a known interval", () => {
  const now = Date.parse("2026-12-17T16:00:00Z");
  const period = parseCustom("2026-12-16T16:00:00.000Z", "2026-12-17T16:00:00.000Z", "5", now);
  assert.equal(period.value, "custom/2026-12-16T16-00Z_2026-12-17T16-00Z_5m");
  assert.equal(customSlots(period), 288);
  assert.ok(parseCustom("2026-12-16T16:00Z", "2026-12-17T16:00Z", "60", now));
  for (const [start, end, every] of [
    ["2026-12-17T16:00Z", "2026-12-16T16:00Z", "5"], // backwards
    ["2026-12-16T16:00Z", "2026-12-16T16:00Z", "5"], // empty
    ["2026-12-16T16:00Z", "2026-12-17T16:00Z", "7"], // not offered
    ["2026-12-16T16:00:30Z", "2026-12-17T16:00Z", "5"], // not a whole minute
    ["2026-12-16T16:00Z", "2026-12-18T16:00Z", "5"], // in the future
    ["2019-12-16T16:00Z", "2026-12-17T16:00Z", "1440"], // before the camera
    ["../x", "2026-12-17T16:00Z", "5"],
  ]) assert.equal(parseCustom(start, end, every, now), null, `${start} ${end} ${every}`);
  // A year at 5 minutes is far longer than the cap.
  assert.ok(customSlots(parseCustom("2025-12-17T16:00Z", "2026-12-17T16:00Z", "5", now)) > MAX_CUSTOM_FRAMES);
});

test("a custom video takes the first photo of each interval from the start", () => {
  const all = keys("2026-11-25T00:00:00Z", 24 * 10);
  const period = parseCustom("2026-11-28T18:00Z", "2026-12-03T18:00Z", "1440", Date.parse("2027-01-01T00:00:00Z"));
  assert.deepEqual(prefixesFor(period, zone), ["photos/2026/11/", "photos/2026/12/"]);
  const photos = photosIn(period, all, zone);
  assert.equal(photos[0], "photos/2026/11/2026-11-28T18-00-00Z.jpg");
  assert.equal(photos.at(-1), "photos/2026/12/2026-12-03T17-55-00Z.jpg");
  const frames = framesFor(period, photos, zone);
  assert.equal(frames.length, 5);
  assert.ok(frames.every((key) => key.endsWith("T18-00-00Z.jpg")), frames.join());
  // A missing photo is replaced by the next one in that interval.
  const hourly = parseCustom("2026-11-28T18:00Z", "2026-11-28T21:00Z", "60", Date.parse("2027-01-01T00:00:00Z"));
  const gap = framesFor(hourly, photosIn(hourly, all.filter((key) => !key.endsWith("T19-00-00Z.jpg")), zone), zone);
  assert.deepEqual(gap.map((key) => key.slice(-14)), ["T18-00-00Z.jpg", "T19-05-00Z.jpg", "T20-00-00Z.jpg"]);
});

test("the strip's time span lists every UTC month it touches", () => {
  assert.deepEqual(prefixesBetween(Date.parse("2026-12-16T15:00:00Z"), Date.parse("2026-12-17T15:00:00Z")), ["photos/2026/12/"]);
  assert.deepEqual(prefixesBetween(Date.parse("2026-11-17T15:00:00Z"), Date.parse("2027-01-01T01:00:00Z")),
    ["photos/2026/11/", "photos/2026/12/", "photos/2027/01/"]);
});

test("the hourly strip is the first photo of each of the last 24 hours", () => {
  const all = keys("2026-12-15T00:00:00Z", 72);
  const now = Date.parse("2026-12-17T15:52:00Z");
  const strip = stripPhotos("hourly", all, now, zone);
  assert.equal(strip.length, 24);
  assert.equal(strip.at(-1), "photos/2026/12/2026-12-17T15-00-00Z.jpg");
  assert.equal(strip[0], "photos/2026/12/2026-12-16T16-00-00Z.jpg");
  assert.ok(strip.every((key) => key.endsWith("-00-00Z.jpg")));
});

test("the noon strip is the photo nearest local noon on each of the last 30 days", () => {
  const all = keys("2026-11-10T00:00:00Z", 40 * 24);
  const now = Date.parse("2026-12-17T15:52:00Z");
  const strip = stripPhotos("noon", all, now, zone);
  assert.equal(strip.length, 30);
  // 9:52 AM in Chicago, so today's noon photo isn't taken yet.
  assert.equal(strip.at(-1), "photos/2026/12/2026-12-16T18-00-00Z.jpg");
  assert.ok(strip.every((key) => key.includes("T18-00-00Z")), "noon in Chicago is 18:00 UTC in winter");
  assert.equal(strip[0], "photos/2026/11/2026-11-17T18-00-00Z.jpg");
});
