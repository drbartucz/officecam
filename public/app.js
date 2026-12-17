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
setInterval(updateClock, 30_000);
api("/api/session").then((data) => showApp(data.authenticated)).catch(() => showApp(false));
