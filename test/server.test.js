import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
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
  return { base, directory };
}
async function login(base, password = "test-password", headers = {}) {
  return fetch(`${base}/api/login`, { method: "POST", headers, body: JSON.stringify({ password }) });
}
async function viewerHeaders(base) {
  const response = await login(base);
  assert.equal(response.status, 200);
  return { Cookie: response.headers.get("set-cookie").split(";")[0] };
}
function currentHour() {
  const at = new Date();
  at.setUTCMinutes(0, 0, 0);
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
  const photo = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...wrong, "X-Captured-At": currentHour() }, body: tinyJpeg });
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

test("hourly uploads must be on a UTC hour and a JPEG", async (t) => {
  const { base } = await startServer(t);
  const offHour = new Date(currentHour());
  offHour.setUTCMinutes(30);
  const upload = (capturedAt, body) => fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": capturedAt }, body });
  assert.equal((await upload(offHour.toISOString(), tinyJpeg)).status, 400);
  assert.equal((await upload("2019-12-31T23:00:00.000Z", tinyJpeg)).status, 400);
  assert.equal((await upload(currentHour(), Buffer.from("not a jpeg"))).status, 400);
  assert.equal((await upload(currentHour(), tinyJpeg)).status, 200);
});

test("hourly photos are listed, private, and served as time-lapse video", async (t) => {
  const { base, directory } = await startServer(t);
  const viewer = await viewerHeaders(base);
  const captureAt = currentHour();
  const upload = await fetch(`${base}/api/device/photo`, { method: "POST", headers: { ...device, "X-Captured-At": captureAt }, body: tinyJpeg });
  assert.equal(upload.status, 200);

  const month = captureAt.slice(0, 7);
  const overview = await fetch(`${base}/api/overview`, { headers: viewer });
  assert.deepEqual((await overview.json()).months, [month]);
  const photos = await fetch(`${base}/api/photos?month=${month}`, { headers: viewer });
  const list = (await photos.json()).photos;
  assert.equal(list.length, 1);
  assert.equal(list[0].at, captureAt);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent(list[0].key)}`)).status, 401);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent(list[0].key)}`, { headers: viewer })).status, 200);
  assert.equal((await fetch(`${base}/api/photo?key=${encodeURIComponent("../server.js")}`, { headers: viewer })).status, 400);

  const video = await fetch(`${base}/api/video/status?month=${month}`, { headers: viewer });
  assert.deepEqual((await video.json()).state, "needed");
  const stamp = path.basename(list[0].key, ".jpg");
  const videoFolder = path.join(directory, "videos", month);
  await mkdir(videoFolder, { recursive: true });
  await writeFile(path.join(videoFolder, `${stamp}.mp4`), Buffer.from("abcdef"));
  const clip = await fetch(`${base}/api/video/file?month=${month}`, { headers: { ...viewer, Range: "bytes=1-3" } });
  assert.equal(clip.status, 206);
  assert.equal(clip.headers.get("content-range"), "bytes 1-3/6");
  assert.equal(await clip.text(), "bcd");
});
