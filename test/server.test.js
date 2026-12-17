import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]);
const device = { Authorization: "Bearer device-secret" };

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitForServer(base, child, output) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch {}
    if (child.exitCode !== null) throw new Error(`Server exited: ${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not start: ${output()}`);
}

// Starts a fresh server with local storage, so each test has its own state.
async function startServer(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "officecam-test-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve("."),
    env: { ...process.env, PORT: String(port), STORAGE_DIR: directory, SITE_PASSWORD: "test-password", SESSION_SECRET: "session-secret", DEVICE_TOKEN: "device-secret", BUCKET_NAME: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  t.after(async () => { child.kill(); await rm(directory, { recursive: true, force: true }); });
  await waitForServer(base, child, () => output);
  return { base, directory, child, output: () => output };
}
async function login(base, password = "test-password", headers = {}) {
  return fetch(`${base}/api/login`, { method: "POST", headers, body: JSON.stringify({ password }) });
}
async function viewerHeaders(base) {
  const response = await login(base);
  assert.equal(response.status, 200);
  return { Cookie: response.headers.get("set-cookie").split(";")[0] };
}
// The start of the current 5-minute capture slot, as the Pi sends it.
function currentSlot() {
  const at = new Date();
  at.setUTCMinutes(at.getUTCMinutes() - at.getUTCMinutes() % 5, 0, 0);
  return at.toISOString();
}

test("page sends a CSP that allows blob images for the live view", async (t) => {
  const { base } = await startServer(t);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /img-src[^;]*blob:/);
});

test("viewer API requires the site password", async (t) => {
  const { base } = await startServer(t);
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);
  assert.equal((await login(base, "wrong")).status, 401);
  const viewer = await viewerHeaders(base);
  assert.equal((await fetch(`${base}/api/overview`, { headers: viewer })).status, 200);
  const session = await fetch(`${base}/api/session`, { headers: viewer });
  assert.equal((await session.json()).authenticated, true);
});

test("repeated wrong passwords lock out that address", async (t) => {
  const { base } = await startServer(t);
  const from = { "X-Real-IP": "203.0.113.7" };
  for (let i = 0; i < 8; i++) assert.equal((await login(base, "wrong", from)).status, 401);
  assert.equal((await login(base, "test-password", from)).status, 429);
  assert.equal((await login(base, "test-password", { "X-Real-IP": "203.0.113.8" })).status, 200);
});

test("device endpoints reject a wrong token", async (t) => {
  const { base } = await startServer(t);
  const wrong = { Authorization: "Bearer not-the-token" };
  assert.equal((await fetch(`${base}/api/device/status`, { headers: wrong })).status, 401);
  assert.equal((await fetch(`${base}/api/device/live`, { method: "POST", headers: wrong, body: tinyJpeg })).status, 401);
  const photo = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...wrong, "X-Captured-At": currentSlot() }, body: tinyJpeg });
  assert.equal(photo.status, 401);
});

test("live view asks the Pi to stream and serves its latest frame", async (t) => {
  const { base } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const idle = await fetch(`${base}/api/device/status`, { headers: device });
  assert.equal((await idle.json()).stream, false);
  assert.equal((await fetch(`${base}/api/live`, { headers: viewer })).status, 503);
  const active = await fetch(`${base}/api/device/status`, { headers: device });
  assert.equal((await active.json()).stream, true);

  assert.equal((await fetch(`${base}/api/device/live`, { method: "POST", headers: device, body: Buffer.from("not a jpeg") })).status, 400);
  assert.equal((await fetch(`${base}/api/device/live`, { method: "POST", headers: device, body: tinyJpeg })).status, 200);
  const live = await fetch(`${base}/api/live`, { headers: viewer });
  assert.equal(live.status, 200);
  assert.deepEqual(Buffer.from(await live.arrayBuffer()), tinyJpeg);
});

test("uploads must be on a whole minute and a JPEG", async (t) => {
  const { base } = await startServer(t);
  const offMinute = new Date(currentSlot());
  offMinute.setUTCSeconds(30);
  const upload = (capturedAt, body) => fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": capturedAt }, body });
  assert.equal((await upload(offMinute.toISOString(), tinyJpeg)).status, 400);
  assert.equal((await upload("2019-12-31T23:00:00.000Z", tinyJpeg)).status, 400);
  assert.equal((await upload(currentSlot(), Buffer.from("not a jpeg"))).status, 400);
  assert.equal((await upload(currentSlot(), tinyJpeg)).status, 200);
});

test("photos are listed, private, and served as time-lapse video", async (t) => {
  const { base, directory } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const captureAt = currentSlot();
  const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": captureAt }, body: tinyJpeg });
  assert.equal(upload.status, 200);
  assert.match((await upload.json()).key, /T\d{2}-\d{2}-00Z\.jpg$/);

  const month = captureAt.slice(0, 7);
  const overview = await (await fetch(`${base}/api/overview`, { headers: viewer })).json();
  assert.deepEqual(overview.months, [month]);
  assert.equal(overview.timeZone, "America/Chicago");
  assert.equal((await fetch(`${base}/api/photos?period=2026-13`, { headers: viewer })).status, 400);
  const photos = await fetch(`${base}/api/photos?period=${month}`, { headers: viewer });
  const data = await photos.json();
  assert.equal(data.count, 1);
  assert.equal(data.frames, 1);
  assert.equal(data.fps, 30);
  const list = data.photos;
  assert.equal(list.length, 1);
  assert.equal(list[0].at, captureAt);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent(list[0].key)}`)).status, 401);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent(list[0].key)}`, { headers: viewer })).status, 200);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent("../server.js")}`, { headers: viewer })).status, 400);

  const video = await fetch(`${base}/api/video/status?period=${month}`, { headers: viewer });
  assert.deepEqual((await video.json()).state, "needed");
  const stamp = path.basename(list[0].key, ".jpg");
  const videoFolder = path.join(directory, "videos", month);
  await mkdir(videoFolder, { recursive: true });
  await writeFile(path.join(videoFolder, `${stamp}.mp4`), Buffer.from("abcdef"));
  const clip = await fetch(`${base}/api/video/file?period=${month}`, { headers: { ...viewer, Range: "bytes=1-3" } });
  assert.equal(clip.status, 206);
  assert.equal(clip.headers.get("content-range"), "bytes 1-3/6");
  assert.equal(await clip.text(), "bcd");
});

test("a later upload in the same month shows up without restarting", async (t) => {
  const { base } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const first = new Date(currentSlot());
  first.setUTCMinutes(first.getUTCMinutes() - 5);
  const upload = (at) => fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": at }, body: tinyJpeg });
  assert.equal((await upload(first.toISOString())).status, 200);
  const period = "all";
  assert.equal((await (await fetch(`${base}/api/photos?period=${period}`, { headers: viewer })).json()).count, 1);
  assert.equal((await upload(currentSlot())).status, 200);
  const data = await (await fetch(`${base}/api/photos?period=${period}`, { headers: viewer })).json();
  assert.equal(data.count, 2);
  assert.equal(data.photos.at(-1).at, currentSlot());
});

// A viewer that leaves while a video is streaming makes the stream fail after
// the headers are sent. That must not take the server down.
test("a video download cut off part way leaves the server running", async (t) => {
  const { base, directory, child, output } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const captureAt = currentSlot();
  const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": captureAt }, body: tinyJpeg });
  const { key } = await upload.json();
  const month = captureAt.slice(0, 7);
  const videoFolder = path.join(directory, "videos", month);
  await mkdir(videoFolder, { recursive: true });
  await writeFile(path.join(videoFolder, `${path.basename(key, ".jpg")}.mp4`), Buffer.alloc(64 * 1024 * 1024));

  const controller = new AbortController();
  const clip = await fetch(`${base}/api/video/file?period=${month}`, { headers: { ...viewer, Range: "bytes=0-" }, signal: controller.signal });
  assert.equal(clip.status, 206);
  const reader = clip.body.getReader();
  await reader.read();
  controller.abort();
  await reader.closed.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 500));

  assert.equal(child.exitCode, null, `server exited: ${output()}`);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

test("custom videos report their length, refuse impossible choices and are served", async (t) => {
  const { base, directory } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const end = currentSlot();
  const times = [3, 2, 1, 0].map((n) => new Date(Date.parse(end) - n * 300_000).toISOString());
  for (const at of times) {
    const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": at }, body: tinyJpeg });
    assert.equal(upload.status, 200);
  }
  const overview = await (await fetch(`${base}/api/overview`, { headers: viewer })).json();
  assert.equal(overview.firstPhotoAt, times[0]);
  assert.ok(overview.custom.intervals.includes(5));
  assert.equal(overview.custom.maxFrames, 9000);

  const finish = new Date(Date.parse(end) + 300_000).toISOString();
  const query = (start, every) => `period=custom&start=${start}&end=${finish}&every=${every}`;
  const photos = await (await fetch(`${base}/api/photos?${query(times[0], 10)}`, { headers: viewer })).json();
  assert.equal(photos.count, 4);
  assert.equal(photos.frames, 2);

  assert.equal((await fetch(`${base}/api/photos?period=custom&start=${finish}&end=${times[0]}&every=5`, { headers: viewer })).status, 400);
  assert.equal((await fetch(`${base}/api/photos?${query(times[0], 7)}`, { headers: viewer })).status, 400);
  const yearAgo = new Date(Date.parse(end) - 365 * 86_400_000).toISOString();
  const long = await (await fetch(`${base}/api/video/status?${query(yearAgo, 5)}`, { headers: viewer })).json();
  assert.equal(long.state, "too_long");
  assert.equal((await fetch(`${base}/api/video?${query(yearAgo, 5)}`, { method: "POST", headers: viewer })).status, 400);

  const status = await (await fetch(`${base}/api/video/status?${query(times[0], 5)}`, { headers: viewer })).json();
  assert.equal(status.state, "needed");
  assert.equal(status.frames, 4);
  const period = `custom/${times[0].slice(0, 13)}-${times[0].slice(14, 16)}Z_${finish.slice(0, 13)}-${finish.slice(14, 16)}Z_5m`;
  const videoFolder = path.join(directory, "videos", ...period.split("/"));
  await mkdir(videoFolder, { recursive: true });
  await writeFile(path.join(videoFolder, `${times[3].slice(0, 13)}-${times[3].slice(14, 16)}-00Z.mp4`), Buffer.from("abcdef"));
  const ready = await (await fetch(`${base}/api/video/status?${query(times[0], 5)}`, { headers: viewer })).json();
  assert.equal(ready.state, "ready");
  const clip = await fetch(`${base}${ready.url}`, { headers: viewer });
  assert.equal(clip.status, 200);
  assert.equal(await clip.text(), "abcdef");
});

test("the photo strip shows hourly photos by default and noon photos on request", async (t) => {
  const { base } = await startServer(t);
  const viewer = await viewerHeaders(base);
  assert.equal((await fetch(`${base}/api/strip`)).status, 401);
  assert.equal((await fetch(`${base}/api/strip?view=weekly`, { headers: viewer })).status, 400);
  const captureAt = currentSlot();
  const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": captureAt }, body: tinyJpeg });
  assert.equal(upload.status, 200);
  const hourly = await (await fetch(`${base}/api/strip`, { headers: viewer })).json();
  assert.equal(hourly.view, "hourly");
  assert.deepEqual(hourly.photos.map((photo) => photo.at), [captureAt]);
  const noon = await (await fetch(`${base}/api/strip?view=noon`, { headers: viewer })).json();
  assert.equal(noon.view, "noon");
  assert.ok(Array.isArray(noon.photos));
});

// A real 16x16 JPEG, so ffmpeg can build a video from it.
const realJpeg = Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgUFBcUFxsbGxsbGyAeICEhISAgICAhISEkJCQqKiokJCQhISQkKCgqKi4vLisrKisvLzIyMjw8OTlGRkhWVmf/xABLAAEBAAAAAAAAAAAAAAAAAAAABgEBAAAAAAAAAAAAAAAAAAAABhABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsAVCX/2Q==", "base64");
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("building a custom video keeps only the five most recent", { skip: !hasFfmpeg && "ffmpeg is not installed" }, async (t) => {
  const { base, directory } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const end = currentSlot();
  const times = [2, 1, 0].map((n) => new Date(Date.parse(end) - n * 300_000).toISOString());
  for (const at of times) {
    const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": at }, body: realJpeg });
    assert.equal(upload.status, 200);
  }
  // Five custom videos built earlier, the first one oldest.
  const custom = path.join(directory, "videos", "custom");
  for (let i = 0; i < 5; i++) {
    const folder = path.join(custom, `old-${i}`);
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, "2026-01-01T00-00-00Z.mp4");
    await writeFile(file, Buffer.from("old"));
    const when = new Date(Date.now() - (10 - i) * 3_600_000);
    await utimes(file, when, when);
  }
  const query = `period=custom&start=${times[0]}&end=${new Date(Date.parse(end) + 300_000).toISOString()}&every=5`;
  assert.equal((await fetch(`${base}/api/video?${query}`, { method: "POST", headers: viewer })).status, 202);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await (await fetch(`${base}/api/video/status?${query}`, { headers: viewer })).json();
    if (state.state !== "building") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(state.state, "ready", JSON.stringify(state));
  const kept = [];
  for (const folder of await readdir(custom)) {
    for (const file of await readdir(path.join(custom, folder))) kept.push(folder);
  }
  assert.equal(kept.length, 5);
  assert.ok(!kept.includes("old-0"), kept.join());
  assert.ok(kept.some((folder) => folder.endsWith("_5m")), kept.join());
});
