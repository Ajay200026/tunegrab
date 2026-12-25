const $ = (id) => document.getElementById(id);
const LABELS = {
  queued: "Waiting for a free slot…",
  fetching: "Finding the video…",
  downloading: "Downloading audio",
  converting: "Converting to MP3…",
};
let run = 0; // a newer conversion makes older polling stop

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const clock = (s) => {
  s = Math.round(s);
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};

async function api(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw Object.assign(new Error("Can't reach the server. Check your connection."), { offline: true });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.detail === "string" ? data.detail : "That link couldn't be read. Check it and try again.");
  }
  return data;
}

function show(job) {
  $("result").hidden = false;
  $("title").textContent = job.title || (job.platform === "instagram" ? "Instagram video" : "YouTube video");
  $("meta").textContent = [
    job.author,
    job.duration && clock(job.duration),
    job.size && `${(job.size / 1048576).toFixed(1)} MB`,
    job.status === "done" && `${job.bitrate} kbps`,
  ].filter(Boolean).join(" · ");

  $("cover").hidden = !job.thumbnail;
  if (job.thumbnail && $("cover").getAttribute("src") !== job.thumbnail) $("cover").src = job.thumbnail;

  const done = job.status === "done";
  $("working").hidden = done;
  $("ready").hidden = !done;
  if (done) {
    $("player").src = job.audio;
    $("download").href = job.download;
    $("expiry").textContent = `The file is deleted from the server after ${job.keep_minutes} minutes.`;
    return;
  }
  const downloading = job.status === "downloading";
  $("status").textContent = LABELS[job.status] + (downloading ? ` ${job.progress}%` : "");
  if (downloading) $("bar").value = job.progress;
  else $("bar").removeAttribute("value");
}

async function convert() {
  const mine = ++run;
  const url = $("url").value.trim();
  $("message").textContent = "";
  $("player").pause();
  $("player").removeAttribute("src");
  $("result").hidden = true;
  if (!url) {
    $("message").textContent = "Paste a link first.";
    $("url").focus();
    return;
  }

  $("convert").disabled = true;
  try {
    let job = await api("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, bitrate: Number(document.querySelector("[name=bitrate]:checked").value) }),
    });
    let misses = 0;
    while (mine === run) {
      if (job.status === "error") throw new Error(job.error);
      show(job);
      if (job.status === "done") break;
      await wait(800);
      try {
        job = await api(`/api/jobs/${job.id}`);
        misses = 0;
      } catch (error) {
        if (!error.offline || ++misses > 5) throw error; // ride out short connection drops
      }
    }
  } catch (error) {
    $("result").hidden = true;
    $("message").textContent = error.message;
  } finally {
    $("convert").disabled = false;
  }
}

$("form").addEventListener("submit", (event) => { event.preventDefault(); convert(); });

if (navigator.clipboard?.readText) {
  $("paste").hidden = false;
  $("paste").addEventListener("click", async () => {
    try {
      $("url").value = (await navigator.clipboard.readText()).trim();
    } catch { /* permission refused: the user can still paste by hand */ }
    $("url").focus();
  });
}
