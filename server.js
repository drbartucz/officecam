import http from "node:http";
import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { createStorage } from "./storage.js";
import { FPS, parsePeriod, parseCustom, customSlots, CUSTOM_INTERVALS, MAX_CUSTOM_FRAMES, prefixesFor, photosIn, framesFor, photoTime, STRIP_VIEWS, prefixesBetween, stripPhotos } from "./timelapse.js";

const password = process.env.SITE_PASSWORD;
const sessionSecret = process.env.SESSION_SECRET;
const deviceToken = process.env.DEVICE_TOKEN;
if (!password || !sessionSecret || !deviceToken) {
  throw new Error("SITE_PASSWORD, SESSION_SECRET, and DEVICE_TOKEN are required");
}
const storage = await createStorage();
const port = Number(process.env.PORT || 3000);
// Days in the archive and the "noon" frames of long videos follow this zone.
const timeZone = process.env.OFFICECAM_TIME_ZONE || "America/Chicago";
new Intl.DateTimeFormat("en-US", { timeZone }); // fails at startup on an unknown zone
const jobs = new Map();
const loginAttempts = new Map();
let liveFrame = null;
let liveAt = 0;
let lastViewerAt = 0;
let lastPhotoAt = null;

function json(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}
function text(res, code, message) {
  res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(message);
}
function hash(value) { return createHash("sha256").update(value).digest(); }
function equalSecret(a, b) { return timingSafeEqual(hash(a), hash(b)); }
function cookie(req, name) {
  const item = (req.headers.cookie || "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : "";
}
function signedSession(expiry) {
  const value = String(expiry);
  const signature = createHmac("sha256", sessionSecret).update(value).digest("hex");
  return `${value}.${signature}`;
}
function isLoggedIn(req) {
  const value = cookie(req, "officecam_session");
  const [expiry, signature] = value.split(".");
  if (!/^\d+$/.test(expiry || "") || !/^[a-f0-9]{64}$/.test(signature || "")) return false;
  if (Number(expiry) < Date.now()) return false;
  return equalSecret(signedSession(expiry), value);
}
function isDevice(req) {
  const token = req.headers.authorization?.replace(/^Bearer /, "") || "";
  return equalSecret(token, deviceToken);
}
function requireLogin(req, res) { if (isLoggedIn(req)) return true; json(res, 401, { error: "Password required" }); return false; }
function requireDevice(req, res) { if (isDevice(req)) return true; json(res, 401, { error: "Invalid device token" }); return false; }
async function body(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Upload too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function jpeg(bytes) { return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9; }
function periodFromQuery(url) {
  const value = url.searchParams.get("period") || "";
  if (value === "custom") {
    const { start, end, every } = Object.fromEntries(url.searchParams);
    return parseCustom(start, end, every);
  }
  return parsePeriod(value);
}
const queryFor = (period) => period.query || `period=${period.value}`;
// A custom period too long to build quickly, checked before any photos are listed.
const tooLong = (period) => period.kind === "custom" && customSlots(period) > MAX_CUSTOM_FRAMES;
function keyForCapture(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.valueOf()) || date.toISOString() !== iso || date.getUTCSeconds() || date.getUTCMilliseconds()) return null;
  if (date.valueOf() > Date.now() + 300_000 || date.valueOf() < Date.UTC(2020, 0, 1)) return null;
  return `photos/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(0, 13)}-${iso.slice(14, 16)}-00Z.jpg`;
}
// Listing a year means about 100 bucket requests, so listings are kept in
// memory and new uploads are added to them. They are refreshed now and then in
// case photos were changed in the bucket directly.
const listings = new Map();
async function listPhotos(prefix) {
  const cached = listings.get(prefix);
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.keys;
  const pending = storage.list(prefix).then(({ keys }) => keys.sort());
  listings.set(prefix, { at: Date.now(), keys: pending });
  pending.catch(() => listings.delete(prefix));
  return pending;
}
function rememberPhoto(key) {
  for (const [prefix, cached] of listings) {
    if (!key.startsWith(prefix)) continue;
    cached.keys = cached.keys.then((keys) => {
      if (keys.includes(key)) return keys;
      return keys.length && keys.at(-1) < key ? [...keys, key] : [...keys, key].sort();
    });
  }
}
async function periodPhotos(period) {
  const lists = await Promise.all(prefixesFor(period, timeZone).map(listPhotos));
  return photosIn(period, lists.flat(), timeZone);
}
async function periodFrames(period) {
  const photos = await periodPhotos(period);
  return { photos, frames: framesFor(period, photos, timeZone) };
}
async function firstPhotoAt(months) {
  const oldest = months.at(-1);
  if (!oldest) return null;
  const keys = await listPhotos(`photos/${oldest.slice(0, 4)}/${oldest.slice(5, 7)}/`);
  return keys.length ? new Date(photoTime(keys[0])).toISOString() : null;
}
async function availableMonths() {
  const years = (await storage.list("photos/", "/")).prefixes;
  const months = (await Promise.all(years.map((year) => storage.list(year, "/")))).flatMap((result) => result.prefixes);
  return months.map((prefix) => `${prefix.slice(7, 11)}-${prefix.slice(12, 14)}`).sort().reverse();
}
// A video is named for its period and last frame, so a new frame makes a new
// video. Long periods only gain a frame each hour or day.
function videoKey(period, lastFrame) {
  const stamp = path.basename(lastFrame, ".jpg");
  return `videos/${period.value}/${stamp}.mp4`;
}
async function videoState(period) {
  if (tooLong(period)) return { state: "too_long", frames: customSlots(period) };
  const { frames } = await periodFrames(period);
  if (!frames.length) return { state: "empty", frames: 0 };
  const key = videoKey(period, frames.at(-1));
  if (await storage.exists(key)) return { state: "ready", frames: frames.length, url: `/api/video/file?${queryFor(period)}` };
  const job = jobs.get(key);
  if (job) return { state: job.state, frames: frames.length, error: job.error };
  return { state: "needed", frames: frames.length };
}
async function createVideo(key, photos) {
  const folder = await mkdtemp(path.join(tmpdir(), "officecam-"));
  const output = path.join(folder, "timelapse.mp4");
  const child = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-framerate", String(FPS), "-vcodec", "mjpeg", "-i", "pipe:0",
    "-vf", "scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let errorText = "";
  child.stderr.on("data", (chunk) => { errorText = (errorText + chunk.toString()).slice(-2000); });
  child.stdin.on("error", () => {});
  const finished = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${errorText}`)));
  });
  finished.catch(() => {});
  try {
    for (const photo of photos) {
      const object = await storage.get(photo);
      if (!object) throw new Error(`Missing photo ${photo}`);
      for await (const chunk of object.body) {
        if (child.exitCode !== null) throw new Error(`ffmpeg stopped before reading ${photo}: ${errorText}`);
        if (!child.stdin.write(chunk)) await Promise.race([
          once(child.stdin, "drain"),
          finished.then(() => { throw new Error("ffmpeg closed before all photos were sent"); }),
        ]);
      }
    }
    child.stdin.end();
    await finished;
    await storage.putFile(key, output, "video/mp4");
    const prefix = key.slice(0, key.lastIndexOf("/") + 1);
    const older = (await storage.list(prefix)).keys.filter((item) => item !== key);
    await Promise.all(older.map((item) => storage.delete(item)));
    if (key.startsWith("videos/custom/")) await pruneCustomVideos();
  } catch (error) {
    child.kill();
    child.stdin.destroy();
    await finished.catch(() => {});
    throw error;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
// Only the most recently built custom videos are kept; others can be rebuilt.
const KEEP_CUSTOM_VIDEOS = 5;
async function pruneCustomVideos() {
  const { keys, times } = await storage.list("videos/custom/");
  const old = keys.filter((key) => key.endsWith(".mp4")).sort((a, b) => times[b] - times[a]).slice(KEEP_CUSTOM_VIDEOS);
  await Promise.all(old.map((key) => storage.delete(key)));
}
function startVideo(period, res) {
  if (tooLong(period)) return json(res, 400, { error: "That video would be too long. Choose a shorter span or a longer interval." });
  periodFrames(period).then(async ({ frames }) => {
    if (!frames.length) return json(res, 404, { error: "No photos yet" });
    const key = videoKey(period, frames.at(-1));
    if (await storage.exists(key)) return json(res, 200, { state: "ready" });
    if (!jobs.has(key) || jobs.get(key).state === "failed") {
      const job = { state: "building", error: null };
      jobs.set(key, job);
      createVideo(key, frames).then(() => { job.state = "ready"; }, (error) => {
        job.state = "failed"; job.error = error.message;
        console.error("Video build failed", error);
      });
    }
    json(res, 202, { state: "building", frames: frames.length });
  }).catch((error) => { console.error(error); json(res, 500, { error: "Could not start video" }); });
}
async function sendObject(req, res, key, contentType) {
  const range = contentType === "video/mp4" ? req.headers.range : undefined;
  const object = await storage.get(key, range);
  if (!object) return text(res, 404, "Not found");
  const headers = { "Content-Type": contentType, "Cache-Control": "private, max-age=300", "Accept-Ranges": contentType === "video/mp4" ? "bytes" : "none" };
  if (object.length) headers["Content-Length"] = object.length;
  if (object.contentRange) headers["Content-Range"] = object.contentRange;
  res.writeHead(object.contentRange ? 206 : 200, headers);
  try {
    await pipeline(object.body, res);
  } catch (error) {
    // The viewer left, or the bucket dropped the connection, part way
    // through. The response can't be fixed now, so just note it.
    console.warn(`Stopped sending ${key}: ${error.code || error.message}`);
    res.destroy();
  }
}
async function staticFile(res, filename, contentType) {
  const bytes = await readFile(new URL(`./public/${filename}`, import.meta.url));
  res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600" });
  res.end(bytes);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'");
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") return text(res, 200, "ok");
    if (req.method === "GET" && url.pathname === "/") return await staticFile(res, "index.html", "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/app.css") return await staticFile(res, "app.css", "text/css; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/app.js") return await staticFile(res, "app.js", "text/javascript; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/api/session") return json(res, 200, { authenticated: isLoggedIn(req) });
    if (req.method === "POST" && url.pathname === "/api/login") {
      const ip = req.headers["x-real-ip"] || req.socket.remoteAddress || "unknown";
      const attempt = loginAttempts.get(ip) || { count: 0, until: 0 };
      if (attempt.until > Date.now()) return json(res, 429, { error: "Too many attempts. Try again later." });
      const input = JSON.parse((await body(req, 1024)).toString());
      if (!equalSecret(String(input.password || ""), password)) {
        attempt.count += 1;
        if (attempt.count >= 8) { attempt.until = Date.now() + 15 * 60_000; attempt.count = 0; }
        loginAttempts.set(ip, attempt);
        return json(res, 401, { error: "Incorrect password" });
      }
      loginAttempts.delete(ip);
      const expiry = Date.now() + 30 * 24 * 60 * 60_000;
      res.setHeader("Set-Cookie", `officecam_session=${signedSession(expiry)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
      return json(res, 200, { authenticated: true });
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      res.setHeader("Set-Cookie", "officecam_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
      return json(res, 200, { authenticated: false });
    }
    if (req.method === "GET" && url.pathname === "/api/device/status") {
      if (!requireDevice(req, res)) return;
      return json(res, 200, { stream: Date.now() - lastViewerAt < 10_000 });
    }
    if (req.method === "POST" && url.pathname === "/api/device/live") {
      if (!requireDevice(req, res)) return;
      const bytes = await body(req, 1_000_000);
      if (!jpeg(bytes)) return json(res, 400, { error: "JPEG required" });
      liveFrame = bytes; liveAt = Date.now();
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/device/photo") {
      if (!requireDevice(req, res)) return;
      const key = keyForCapture(req.headers["x-captured-at"] || "");
      if (!key) return json(res, 400, { error: "Capture time must be on a whole minute" });
      const bytes = await body(req, 8_000_000);
      if (!jpeg(bytes)) return json(res, 400, { error: "JPEG required" });
      if (!(await storage.exists(key))) await storage.put(key, bytes, "image/jpeg");
      rememberPhoto(key);
      lastPhotoAt = req.headers["x-captured-at"];
      return json(res, 200, { ok: true, key });
    }
    if (!requireLogin(req, res)) return;
    if (req.method === "GET" && url.pathname === "/api/live") {
      lastViewerAt = Date.now();
      if (!liveFrame || Date.now() - liveAt > 10_000) return json(res, 503, { error: "Camera offline or starting" });
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": liveFrame.length, "X-Frame-Time": new Date(liveAt).toISOString() });
      return res.end(liveFrame);
    }
    if (req.method === "GET" && url.pathname === "/api/overview") {
      const months = await availableMonths();
      return json(res, 200, {
        months, timeZone, lastPhotoAt, liveAt: liveAt ? new Date(liveAt).toISOString() : null,
        firstPhotoAt: await firstPhotoAt(months), fps: FPS, custom: { intervals: CUSTOM_INTERVALS, maxFrames: MAX_CUSTOM_FRAMES },
      });
    }
    if (req.method === "GET" && url.pathname === "/api/photos") {
      const period = periodFromQuery(url);
      if (!period) return json(res, 400, { error: "Invalid period" });
      if (tooLong(period)) return json(res, 200, { count: null, frames: customSlots(period), fps: FPS, photos: [], tooLong: true });
      const { photos, frames } = await periodFrames(period);
      const latest = photos.slice(-8).map((key) => ({ key, at: new Date(photoTime(key)).toISOString() }));
      return json(res, 200, { count: photos.length, frames: frames.length, fps: FPS, photos: latest });
    }
    if (req.method === "GET" && url.pathname === "/api/strip") {
      const view = url.searchParams.get("view") || "hourly";
      if (!Object.hasOwn(STRIP_VIEWS, view)) return json(res, 400, { error: "Invalid view" });
      const now = Date.now();
      const lists = await Promise.all(prefixesBetween(now - STRIP_VIEWS[view].span, now).map(listPhotos));
      const keys = stripPhotos(view, lists.flat(), now, timeZone);
      return json(res, 200, { view, photos: keys.map((key) => ({ key, at: new Date(photoTime(key)).toISOString() })) });
    }
    if (req.method === "GET" && url.pathname === "/api/photo") {
      const key = url.searchParams.get("key") || "";
      if (!/^photos\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-00Z\.jpg$/.test(key)) return text(res, 400, "Invalid photo");
      return await sendObject(req, res, key, "image/jpeg");
    }
    if (url.pathname === "/api/video/status" && req.method === "GET") {
      const period = periodFromQuery(url);
      if (!period) return json(res, 400, { error: "Invalid period" });
      return json(res, 200, await videoState(period));
    }
    if (url.pathname === "/api/video" && req.method === "POST") {
      const period = periodFromQuery(url);
      if (!period) return json(res, 400, { error: "Invalid period" });
      return startVideo(period, res);
    }
    if (url.pathname === "/api/video/file" && req.method === "GET") {
      const period = periodFromQuery(url);
      if (!period) return json(res, 400, { error: "Invalid period" });
      if (tooLong(period)) return text(res, 404, "No such video");
      const { frames } = await periodFrames(period);
      if (!frames.length) return text(res, 404, "No photos");
      return await sendObject(req, res, videoKey(period, frames.at(-1)), "video/mp4");
    }
    return text(res, 404, "Not found");
  } catch (error) {
    console.error(error);
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : "Server error" });
    else res.destroy(error);
  }
});

// A backstop: a stray failed promise is logged instead of stopping the
// server and every viewer and upload with it.
process.on("unhandledRejection", (error) => console.error("Unhandled rejection", error));

server.listen(port, "0.0.0.0", () => console.log(`Officecam listening on ${port}`));
