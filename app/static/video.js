const $ = (id) => document.getElementById(id);
const LABELS = {
  queued: "Waiting for a free slot…",
  fetching: "Finding the video…",
  downloading: "Downloading audio",
  converting: "Preparing your file…",
  receiving: "Sending it to your browser",
};
class Friendly extends Error {} // safe to show as is
class Locked extends Friendly {}
let controller; // cancels the previous conversion
let fileUrl;

const picked = (name) => document.querySelector(`[name=${name}]:checked`).value;
const saved = { // private browsing can block storage: then the password is asked for each visit
  get() { try { return localStorage.getItem("password") || ""; } catch { return ""; } },
  set(value) { try { localStorage.setItem("password", value); } catch { /* not remembered */ } },
};
const clock = (s) => {
  s = Math.round(s);
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};

/** Sends the link and yields progress updates, then the file as a Blob.
 *  The response is one JSON object per line; after the "done" line come the raw file bytes. */
async function* request(body, signal) {
  const response = await fetch("/api/convert", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new (response.status === 401 ? Locked : Friendly)(typeof detail === "string" ? detail : "Couldn't convert this link. Try again.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = new Uint8Array();
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Friendly("The connection ended early. Try again, or try a shorter video.");
    const joined = new Uint8Array(pending.length + value.length);
    joined.set(pending);
    joined.set(value, pending.length);
    pending = joined;

    let end;
    while ((end = pending.indexOf(10)) >= 0) {
      const update = JSON.parse(decoder.decode(pending.subarray(0, end)));
      pending = pending.slice(end + 1);
      if (update.status === "error") throw new Friendly(update.error);
      if (update.status !== "done") { yield update; continue; }

      const chunks = [pending];
      let received = pending.length;
      while (received < update.size) {
        yield { ...update, status: "receiving", progress: Math.floor((received * 100) / update.size) };
        const next = await reader.read();
        if (next.done) throw new Friendly("The download was cut off. Try again.");
        chunks.push(next.value);
        received += next.value.length;
      }
      yield { ...update, blob: new Blob(chunks, { type: body.format === "mp4" ? "video/mp4" : "audio/mpeg" }) };
      return;
    }
  }
}

function show(job) {
  $("result").hidden = false;
  $("title").textContent = job.title || (job.platform === "instagram" ? "Instagram video" : "YouTube video");
  $("meta").textContent = [
    job.author,
    job.duration && clock(job.duration),
    job.size && `${(job.size / 1048576).toFixed(1)} MB`,
    job.blob && (job.format === "mp3" ? `${job.quality} kbps` : job.resolution && `${job.resolution}p`),
  ].filter(Boolean).join(" · ");

  const video = job.format === "mp4";
  $("cover").hidden = !job.cover || (video && !!job.blob); // the player shows the picture itself
  if (job.cover && $("cover").getAttribute("src") !== job.cover) $("cover").src = job.cover;

  $("working").hidden = !!job.blob;
  $("ready").hidden = !job.blob;
  if (job.blob) {
    fileUrl = URL.createObjectURL(job.blob);
    $("audio").hidden = video;
    $("video").hidden = !video;
    $(video ? "video" : "audio").src = fileUrl;
    $("download").lastElementChild.textContent = video ? "Download MP4" : "Download MP3";
    $("download").href = fileUrl;
    $("download").download = job.filename;
    return;
  }
  const measured = job.status === "downloading" || job.status === "receiving";
  $("status").textContent = LABELS[job.status].replace("audio", job.part === "video" && video ? "video" : "sound") + (measured ? ` ${job.progress}%` : "");
  if (measured) $("bar").value = job.progress;
  else $("bar").removeAttribute("value");
}

async function convert() {
  controller?.abort();
  const mine = (controller = new AbortController());
  const url = $("url").value.trim();
  $("message").textContent = "";
  for (const player of [$("audio"), $("video")]) {
    player.pause();
    player.removeAttribute("src");
    player.load();
  }
  if (fileUrl) URL.revokeObjectURL(fileUrl);
  fileUrl = undefined;
  $("result").hidden = true;
  if (!url) {
    $("message").textContent = "Paste a link first.";
    $("url").focus();
    return;
  }

  $("convert").disabled = true;
  try {
    let job = {};
    const format = picked("format");
    const quality = Number(picked(format));
    const password = $("password").value || saved.get();
    for await (const update of request({ url, format, quality, password }, mine.signal)) {
      saved.set(password); // the server accepted it
      $("locked").hidden = true;
      job = { ...job, ...update };
      show(job);
    }
  } catch (error) {
    if (mine.signal.aborted) return;
    $("result").hidden = true;
    $("message").textContent = error instanceof Friendly
      ? error.message
      : "Lost the connection to the server. Check your internet and try again.";
    if (error instanceof Locked) {
      saved.set("");
      $("locked").hidden = false;
      $("password").value = "";
      $("password").focus();
    }
  } finally {
    $("convert").disabled = false;
  }
}

// YouTube offers several video sizes; for Instagram the server always picks the best one.
function showQualities() {
  const video = picked("format") === "mp4";
  $("mp3-quality").hidden = video;
  $("mp4-quality").hidden = !video || /instagram\.com/i.test($("url").value);
}
$("form").addEventListener("input", showQualities);
showQualities();

$("form").addEventListener("submit", (event) => { event.preventDefault(); convert(); });

if (navigator.clipboard?.readText) {
  $("paste").hidden = false;
  $("paste").addEventListener("click", async () => {
    try {
      $("url").value = (await navigator.clipboard.readText()).trim();
      showQualities();
    } catch { /* permission refused: the user can still paste by hand */ }
    $("url").focus();
  });
}
