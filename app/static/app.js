const $ = (id) => document.getElementById(id);
const LABELS = {
  queued: "Waiting for a free slot…",
  fetching: "Finding the video…",
  downloading: "Downloading audio",
  converting: "Converting to MP3…",
  receiving: "Getting your MP3 ready",
};
class Friendly extends Error {} // safe to show as is
let controller; // cancels the previous conversion
let fileUrl;

const clock = (s) => {
  s = Math.round(s);
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};

/** Sends the link and yields progress updates, then the MP3 as a Blob.
 *  The response is one JSON object per line; after the "done" line come the raw MP3 bytes. */
async function* request(body, signal) {
  const response = await fetch("/api/convert", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new Friendly(typeof detail === "string" ? detail : "Couldn't convert this link. Try again.");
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
      yield { ...update, blob: new Blob(chunks, { type: "audio/mpeg" }) };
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
    job.blob && `${job.bitrate} kbps`,
  ].filter(Boolean).join(" · ");

  $("cover").hidden = !job.cover;
  if (job.cover && $("cover").getAttribute("src") !== job.cover) $("cover").src = job.cover;

  $("working").hidden = !!job.blob;
  $("ready").hidden = !job.blob;
  if (job.blob) {
    fileUrl = URL.createObjectURL(job.blob);
    $("player").src = fileUrl;
    $("download").href = fileUrl;
    $("download").download = job.filename;
    return;
  }
  const measured = job.status === "downloading" || job.status === "receiving";
  $("status").textContent = LABELS[job.status] + (measured ? ` ${job.progress}%` : "");
  if (measured) $("bar").value = job.progress;
  else $("bar").removeAttribute("value");
}

async function convert() {
  controller?.abort();
  const mine = (controller = new AbortController());
  const url = $("url").value.trim();
  $("message").textContent = "";
  $("player").pause();
  $("player").removeAttribute("src");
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
    const bitrate = Number(document.querySelector("[name=bitrate]:checked").value);
    for await (const update of request({ url, bitrate }, mine.signal)) {
      job = { ...job, ...update };
      show(job);
    }
  } catch (error) {
    if (mine.signal.aborted) return;
    $("result").hidden = true;
    $("message").textContent = error instanceof Friendly
      ? error.message : "Lost the connection to the server. Check your internet and try again.";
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
