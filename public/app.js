const $ = (id) => document.getElementById(id);
let liveTimer;
let overviewTimer;
let videoTimer;
let currentPeriod = "";
let seenPhotoAt = null;
let stripView = "hourly";

async function api(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function showApp(authenticated) {
  $("login-view").classList.toggle("hidden", authenticated);
  $("app-view").classList.toggle("hidden", !authenticated);
  $("logout").classList.toggle("hidden", !authenticated);
  if (authenticated) startDashboard();
  else { clearInterval(liveTimer); clearInterval(overviewTimer); clearInterval(videoTimer); }
}
function formatTime(date) { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date); }
function updateClock() {
  $("clock-time").textContent = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date());
  $("clock-zone").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ").toUpperCase();
}
async function updateLive() {
  if (document.hidden) return;
  try {
    const response = await fetch(`/api/live?t=${Date.now()}`, { cache: "no-store" });
    if (response.status === 401) return showApp(false);
    if (!response.ok) throw new Error("Offline");
    const blob = await response.blob();
    const nextUrl = URL.createObjectURL(blob);
    const image = $("live-image");
    const previousUrl = image.dataset.url;
    image.src = nextUrl;
    image.dataset.url = nextUrl;
    image.classList.remove("hidden");
    $("live-placeholder").classList.add("hidden");
    $("live-badge").classList.remove("offline");
    $("live-badge").lastElementChild.textContent = "Live";
    $("live-updated").textContent = `Updated ${new Intl.DateTimeFormat(undefined, { timeStyle: "medium" }).format(new Date())}`;
    if (previousUrl) URL.revokeObjectURL(previousUrl);
  } catch {
    $("live-badge").classList.add("offline");
    $("live-badge").lastElementChild.textContent = "Waiting for camera";
    $("live-image").classList.add("hidden");
    $("live-placeholder").classList.remove("hidden");
  }
}
// The last week of days (in the camera's time zone), then months, years and all time.
function periodOptions(months, timeZone) {
  if (!months.length) return { html: '<option value="">No photos yet</option>', values: [] };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const days = [];
  for (let i = 0; i < 7; i++) {
    const date = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10) - i, 12));
    const label = i === 0 ? "Today" : i === 1 ? "Yesterday" : new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" }).format(date);
    days.push([date.toISOString().slice(0, 10), label]);
  }
  const monthItems = months.map((month) => [month, new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T12:00:00Z`))]);
  const years = [...new Set(months.map((month) => month.slice(0, 4)))].map((year) => [year, year]);
  const group = (label, items) => `<optgroup label="${label}">${items.map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</optgroup>`;
  const html = group("Days · every photo", days) + group("Months · one photo an hour", monthItems) + group("Years · one photo a day", years) + '<option value="all">All time · one photo a day</option>';
  return { html, values: [...days, ...monthItems, ...years].map(([value]) => value).concat("all") };
}
function periodLabel(value) {
  const option = $("period-select").selectedOptions[0];
  return option ? option.textContent : value;
}
async function updateOverview() {
  try {
    const data = await api("/api/overview");
    const select = $("period-select");
    const previous = select.value;
    const periods = periodOptions(data.months, data.timeZone);
    select.innerHTML = periods.html;
    select.value = periods.values.includes(previous) ? previous : periods.values[0] || "";
    const archiveChanged = data.lastPhotoAt && data.lastPhotoAt !== seenPhotoAt;
    seenPhotoAt = data.lastPhotoAt;
    updateCustomBounds(data);
    if (select.value !== currentPeriod || archiveChanged) await selectPeriod();
    if (archiveChanged) await updateStrip();
  } catch (error) { $("video-status").textContent = error.message; }
}
async function selectPeriod() {
  currentPeriod = $("period-select").value;
  clearInterval(videoTimer);
  $("video-player").pause();
  $("video-player").removeAttribute("src");
  $("video-player").classList.add("hidden");
  $("download-video").classList.add("hidden");
  if (!currentPeriod) { $("prepare-video").disabled = true; return; }
  const data = await api(`/api/photos?period=${currentPeriod}`);
  $("photo-count").textContent = `${data.count.toLocaleString()} photo${data.count === 1 ? "" : "s"}`;
  const seconds = Math.ceil(data.frames / data.fps);
  $("video-duration").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} video`;
  $("prepare-video").disabled = !data.count;
  $("video-status").textContent = data.count ? "Prepare the video to watch these frames." : "No photos in this period.";
  await updateVideoState();
}
// The photo strip: one photo an hour for the last day, or the photo nearest
// noon for each of the last 30 days, newest first.
async function updateStrip() {
  const data = await api(`/api/strip?view=${stripView}`);
  if (data.view !== stripView) return;
  const daily = stripView === "noon";
  const label = (at) => daily
    ? new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(at)
    : new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
  const grid = $("photo-grid");
  grid.replaceChildren();
  for (const photo of data.photos.slice().reverse()) {
    const at = new Date(photo.at);
    const link = document.createElement("a");
    link.className = "photo-card";
    link.href = `/api/photo?key=${encodeURIComponent(photo.key)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.title = formatTime(at);
    const image = document.createElement("img");
    image.src = link.href;
    image.alt = `Photo captured ${formatTime(at)}`;
    image.loading = "lazy";
    const caption = document.createElement("span");
    caption.textContent = label(at);
    link.append(image, caption);
    grid.append(link);
  }
  if (!data.photos.length) {
    grid.innerHTML = daily
      ? '<p class="muted">No photos near noon in the last 30 days yet.</p>'
      : '<p class="muted">No photos in the last 24 hours. The camera takes one every 5 minutes.</p>';
  }
}
function setStripView(view) {
  stripView = view;
  for (const button of document.querySelectorAll(".strip-switch button")) button.setAttribute("aria-pressed", String(button.dataset.view === view));
  updateStrip().catch(() => {});
}
async function updateVideoState() {
  if (!currentPeriod) return;
  const state = await api(`/api/video/status?period=${currentPeriod}`);
  if (state.state === "ready") {
    const url = `${state.url}&t=${Date.now()}`;
    if ($("video-player").src !== new URL(url, location.href).href) $("video-player").src = url;
    $("video-player").classList.remove("hidden");
    $("download-video").href = url;
    $("download-video").classList.remove("hidden");
    $("video-status").textContent = "Ready to watch.";
    $("prepare-video").textContent = "Video ready";
    clearInterval(videoTimer);
  } else if (state.state === "building") {
    $("video-status").textContent = "Preparing your video. This may take a few minutes for a large archive.";
    $("prepare-video").textContent = "Preparing…";
    $("prepare-video").disabled = true;
  } else if (state.state === "failed") {
    $("video-status").textContent = `Video preparation failed: ${state.error || "try again"}`;
    $("prepare-video").textContent = "Try again";
    $("prepare-video").disabled = false;
    clearInterval(videoTimer);
  } else {
    $("prepare-video").textContent = "Prepare video ↗";
    $("prepare-video").disabled = state.state === "empty";
  }
}
async function startDashboard() {
  updateClock();
  await updateOverview();
  await updateStrip().catch(() => {});
  await updateLive();
  clearInterval(liveTimer);
  clearInterval(overviewTimer);
  liveTimer = setInterval(updateLive, 1500);
  overviewTimer = setInterval(updateOverview, 60_000);
}
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").textContent = "";
  try {
    await api("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("password").value }) });
    $("password").value = "";
    showApp(true);
  } catch (error) { $("login-error").textContent = error.message; }
});
$("logout").addEventListener("click", async () => { await api("/api/logout", { method: "POST" }); showApp(false); });
$("period-select").addEventListener("change", () => selectPeriod().catch((error) => { $("video-status").textContent = error.message; }));
for (const button of document.querySelectorAll(".strip-switch button")) button.addEventListener("click", () => setStripView(button.dataset.view));
$("prepare-video").addEventListener("click", async () => {
  try {
    await api(`/api/video?period=${currentPeriod}`, { method: "POST" });
    await updateVideoState();
    clearInterval(videoTimer);
    videoTimer = setInterval(() => updateVideoState().catch(() => {}), 3000);
  } catch (error) { $("video-status").textContent = error.message; }
});

// Custom videos. Every choice is kept possible: dates and times are held
// between the first photo and now, the end stays after the start, and an
// interval that would give one frame or a too-long video can't be picked.
const STEP = 5 * 60_000;
const custom = { min: null, max: null, fps: 30, maxFrames: 9000, intervals: [], start: null, end: null, every: 5, timer: null, preview: null, ready: false };
const pad = (n) => String(n).padStart(2, "0");
const localDate = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const localTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const floorStep = (ms) => Math.floor(ms / STEP) * STEP;
function readLocal(dateId, timeId) {
  const date = $(dateId).value;
  const time = $(timeId).value;
  if (!date || !time) return null;
  const at = new Date(`${date}T${time}`).valueOf();
  return Number.isFinite(at) ? floorStep(at) : null;
}
function intervalLabel(minutes) {
  if (minutes === 1440) return "Once a day, at the start time";
  if (minutes >= 60) return `Every ${minutes / 60 === 1 ? "hour" : `${minutes / 60} hours`}`;
  return `Every ${minutes} minutes`;
}
function formatLength(frames) {
  const seconds = frames / custom.fps;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} seconds`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${pad(whole % 60)} minutes`;
}
function formatSpan(ms) {
  const plural = (n, word) => n ? `${n} ${word}${n === 1 ? "" : "s"}` : "";
  const minutes = Math.round(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const parts = days >= 2 ? [plural(days, "day"), plural(hours, "hour")] : [plural(days * 24 + hours, "hour"), plural(minutes % 60, "minute")];
  return parts.filter(Boolean).join(" ");
}
const slots = (every) => Math.ceil((custom.end - custom.start) / (every * 60_000));
function updateCustomBounds(data) {
  custom.fps = data.fps || custom.fps;
  if (data.custom) { custom.intervals = data.custom.intervals; custom.maxFrames = data.custom.maxFrames; }
  if (!data.firstPhotoAt) { $("custom-build").disabled = true; $("custom-note").textContent = "No photos yet."; return; }
  custom.min = floorStep(Date.parse(data.firstPhotoAt));
  custom.max = Math.max(custom.min + 2 * STEP, floorStep(Date.now()));
  for (const id of ["custom-start-date", "custom-end-date"]) { $(id).min = localDate(custom.min); $(id).max = localDate(custom.max); }
  if (custom.start === null) {
    $("custom-zone").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll("_", " ");
    usePreset("day");
  }
}
// Shortcuts that fill in the boxes, which can still be changed after.
function usePreset(name) {
  if (custom.min === null) return;
  custom.end = custom.max;
  if (name === "day") { custom.start = custom.end - 24 * 3_600_000; custom.every = 5; }
  if (name === "week") { custom.start = custom.end - 7 * 24 * 3_600_000; custom.every = 60; }
  if (name === "month") {
    // From local noon 30 days ago (or the first noon after the first photo),
    // so each daily frame is taken at noon.
    const first = new Date(Math.max(custom.min, custom.end - 30 * 24 * 3_600_000));
    first.setHours(12, 0, 0, 0);
    if (first.valueOf() < custom.min) first.setDate(first.getDate() + 1);
    custom.start = first.valueOf();
    custom.every = 1440;
  }
  custom.start = Math.max(custom.min, custom.start);
  applyCustom("preset");
  for (const button of document.querySelectorAll(".custom-presets button")) button.setAttribute("aria-pressed", String(button.dataset.preset === name));
}
// Reads the inputs, moves anything impossible to the nearest possible value,
// writes the result back and shows the video length.
function applyCustom(changed) {
  if (custom.min === null) return;
  if (changed !== "preset") for (const button of document.querySelectorAll(".custom-presets button")) button.setAttribute("aria-pressed", "false");
  const notes = [];
  const span = custom.end - custom.start;
  let start = changed === "start" ? readLocal("custom-start-date", "custom-start-time") ?? custom.start : custom.start;
  let end = changed === "end" ? readLocal("custom-end-date", "custom-end-time") ?? custom.end : custom.end;
  if (changed === "every") custom.every = Number($("custom-every").value);
  const shortest = 2 * STEP;
  if (start < custom.min) { start = custom.min; notes.push("The start moved to the first photo."); }
  if (start > custom.max - shortest) { start = custom.max - shortest; notes.push("The start moved to just before the latest photo."); }
  if (changed === "start" && end <= start) end = Math.min(custom.max, start + span);
  if (end > custom.max) { end = custom.max; notes.push("The end moved to now."); }
  if (end < start + shortest) {
    end = start + shortest;
    notes.push("The end moved to 10 minutes after the start.");
  }
  custom.start = start;
  custom.end = end;
  $("custom-start-date").value = localDate(start);
  $("custom-start-time").value = localTime(start);
  $("custom-end-date").value = localDate(end);
  $("custom-end-time").value = localTime(end);
  // Only intervals that give at least two frames and fit the longest video.
  const usable = (every) => slots(every) >= 2 && slots(every) <= custom.maxFrames;
  if (!usable(custom.every)) {
    const options = custom.intervals.filter(usable);
    const next = options.find((every) => every > custom.every) ?? options.at(-1) ?? custom.intervals[0];
    notes.push(`${intervalLabel(next)} now, since ${intervalLabel(custom.every).toLowerCase()} ${slots(custom.every) < 2 ? "gives too few frames" : "would be too long"}.`);
    custom.every = next;
  }
  $("custom-every").innerHTML = custom.intervals.map((every) => {
    const reason = slots(every) < 2 ? " (too few frames)" : slots(every) > custom.maxFrames ? " (too long)" : "";
    return `<option value="${every}"${reason ? " disabled" : ""}>${intervalLabel(every)}${reason}</option>`;
  }).join("");
  $("custom-every").value = String(custom.every);
  const frames = slots(custom.every);
  $("custom-length").textContent = formatLength(frames);
  $("custom-frames").textContent = `${frames.toLocaleString()} frames over ${formatSpan(end - start)}`;
  $("custom-note").textContent = notes.join(" ");
  resetCustomVideo();
  clearTimeout(custom.timer);
  custom.timer = setTimeout(() => previewCustom().catch((error) => { $("custom-status").textContent = error.message; }), 350);
}
function customQuery() {
  return `period=custom&start=${new Date(custom.start).toISOString()}&end=${new Date(custom.end).toISOString()}&every=${custom.every}`;
}
function resetCustomVideo() {
  clearInterval(custom.poll);
  $("custom-player").pause();
  $("custom-player").removeAttribute("src");
  $("custom-player").classList.add("hidden");
  $("custom-download").classList.add("hidden");
  $("custom-build").disabled = true;
  $("custom-build").firstChild.textContent = "Build video ";
  $("custom-status").textContent = "Counting photos…";
}
// Asks the server how many frames there really are (the camera may have
// been off) and whether this video was built before.
async function previewCustom() {
  const query = customQuery();
  custom.preview = query;
  const data = await api(`/api/photos?${query}`);
  if (custom.preview !== query) return;
  if (!data.tooLong) {
    $("custom-length").textContent = formatLength(data.frames);
    const expected = slots(custom.every);
    $("custom-frames").textContent = `${data.frames.toLocaleString()} frames over ${formatSpan(custom.end - custom.start)}` + (data.frames < expected ? ` (${(expected - data.frames).toLocaleString()} missing while the camera was off)` : "");
  }
  await updateCustomState();
}
async function updateCustomState() {
  const query = customQuery();
  const state = await api(`/api/video/status?${query}`);
  if (query !== customQuery()) return;
  const button = $("custom-build");
  if (state.state === "ready") {
    const url = `${state.url}&t=${Date.now()}`;
    $("custom-player").src = url;
    $("custom-player").classList.remove("hidden");
    $("custom-download").href = url;
    $("custom-download").classList.remove("hidden");
    $("custom-status").textContent = "Ready to watch.";
    button.firstChild.textContent = "Video ready ";
    button.disabled = true;
    clearInterval(custom.poll);
  } else if (state.state === "building") {
    $("custom-status").textContent = "Building your video. A long one can take a few minutes.";
    button.firstChild.textContent = "Building… ";
    button.disabled = true;
  } else if (state.state === "failed") {
    $("custom-status").textContent = `The video could not be built: ${state.error || "try again"}`;
    button.firstChild.textContent = "Try again ";
    button.disabled = false;
    clearInterval(custom.poll);
  } else if (state.state === "empty") {
    $("custom-status").textContent = "There are no photos in this span.";
    button.disabled = true;
  } else {
    $("custom-status").textContent = "";
    button.firstChild.textContent = "Build video ";
    button.disabled = state.state !== "needed";
  }
}
for (const id of ["custom-start-date", "custom-start-time"]) $(id).addEventListener("change", () => applyCustom("start"));
for (const id of ["custom-end-date", "custom-end-time"]) $(id).addEventListener("change", () => applyCustom("end"));
$("custom-every").addEventListener("change", () => applyCustom("every"));
for (const button of document.querySelectorAll(".custom-presets button")) button.addEventListener("click", () => usePreset(button.dataset.preset));
$("custom-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    $("custom-build").disabled = true;
    await api(`/api/video?${customQuery()}`, { method: "POST" });
    await updateCustomState();
    clearInterval(custom.poll);
    custom.poll = setInterval(() => updateCustomState().catch(() => {}), 3000);
  } catch (error) { $("custom-status").textContent = error.message; $("custom-build").disabled = false; }
});
setInterval(updateClock, 30_000);
api("/api/session").then((data) => showApp(data.authenticated)).catch(() => showApp(false));
