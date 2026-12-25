"""Download one video with yt-dlp and turn it into an MP3 or MP4 with ffmpeg."""
import base64
import logging
import os
import shutil
import time
from pathlib import Path
from typing import Callable

import yt_dlp

log = logging.getLogger("tunegrab")

MAX_MINUTES = int(os.getenv("MAX_MINUTES", "30"))
MAX_DOWNLOAD_MB = int(os.getenv("MAX_DOWNLOAD_MB", "230"))
JOB_TIMEOUT = int(os.getenv("JOB_TIMEOUT_SECONDS", "200"))
COOKIES_FILE = os.getenv("COOKIES_FILE")

FRIENDLY_ERRORS = [
    (("no space left",), "The server ran out of space. Try again in a minute, or choose a lower quality."),
    (("not a bot", "http error 429", "rate-limit"),
     "The site is blocking this server right now. Try again later."),
    (("private",), "This video is private."),
    (("confirm your age", "age-restricted"), "This video is age-restricted, so it can't be converted."),
    (("login", "log in", "sign in", "empty media response"),
     "This post needs a login to view. Only public videos can be converted."),
    (("unable to obtain file audio codec", "requested format is not available", "no video in this post",
      "no video formats"),
     "No audio was found in this post. You can still save it as a video."),
    (("unavailable", "removed", "404", "not exist"), "This video is unavailable or was removed."),
]


class ConversionError(Exception):
    """The message is shown to the user."""


def friendly(error: Exception) -> str:
    text = str(error).lower()
    for needles, message in FRIENDLY_ERRORS:
        if any(n in text for n in needles):
            return message
    return "Couldn't convert this video. Try again, or try another link."


def convert(url: str, kind: str, quality: int, folder: Path, update: Callable[..., None],
            cancelled: Callable[[], bool] = lambda: False) -> Path:
    """Save `url` in `folder` as "mp3" or "mp4", reporting through `update(**fields)`.

    `quality` is kbps for MP3 and the largest resolution (such as 720) for MP4.
    """
    deadline = time.monotonic() + JOB_TIMEOUT
    rejected: list[str] = []
    # Joining picture and sound needs room for a second copy of the file.
    limit_mb = min(MAX_DOWNLOAD_MB, shutil.disk_usage(folder).free // 2**20 * 48 // 100)
    sizes: dict[str, int] = {}  # bytes per downloaded file: MP4s often come as picture + sound

    def inspect(info, *, incomplete=False):
        """Called by yt-dlp once details are known, before the download starts."""
        if info.get("_type") in {"playlist", "multi_video"}:
            return None
        if info.get("is_live") or info.get("live_status") in {"is_live", "is_upcoming"}:
            rejected.append("Live streams can't be converted until they end.")
        elif (info.get("duration") or 0) > MAX_MINUTES * 60:
            rejected.append(f"This video is longer than the {MAX_MINUTES}-minute limit.")
        if rejected:
            return rejected[0]
        update(title=info.get("title"), author=info.get("uploader") or info.get("channel"),
               duration=info.get("duration"))
        return None

    def on_download(event):
        if cancelled():
            raise yt_dlp.utils.DownloadCancelled("the visitor left")
        if time.monotonic() > deadline:
            rejected.append("This took too long. Try a shorter video.")
            raise yt_dlp.utils.DownloadCancelled("deadline")
        sizes[event["filename"]] = max(event.get("total_bytes") or 0, event.get("downloaded_bytes") or 0)
        if sum(sizes.values()) > limit_mb * 2**20:
            hint = "Choose a lower quality or MP3." if kind == "mp4" else "Try a shorter video."
            rejected.append(f"This file is over the {limit_mb} MB limit. {hint}")
            raise yt_dlp.utils.DownloadCancelled("too big")
        total = event.get("total_bytes") or event.get("total_bytes_estimate")
        if event["status"] == "downloading" and total:
            sound = event.get("info_dict", {}).get("vcodec") == "none"
            update(status="downloading", part="sound" if sound else "video", progress=min(99, int(event["downloaded_bytes"] * 100 / total)))

    def on_postprocess(event):
        if event["status"] == "started" and event["postprocessor"] in {"ExtractAudio", "Merger", "VideoRemuxer"}:
            update(status="converting", progress=100)
        elif event["status"] == "finished" and event["postprocessor"] == "ThumbnailsConvertor":
            cover = folder / "media.jpg"
            if cover.exists():
                update(cover="data:image/jpeg;base64," + base64.b64encode(cover.read_bytes()).decode())

    options = {
        "outtmpl": str(folder / "media.%(ext)s"),
        "noplaylist": True,
        "playlist_items": "1",  # Instagram carousels: use the first video
        "match_filter": inspect,
        "progress_hooks": [on_download],
        "postprocessor_hooks": [on_postprocess],
        "socket_timeout": 20,
        "retries": 3,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "logger": log,
        "cachedir": str(folder / "cache"),
        "js_runtimes": {"deno": {}, "node": {}},  # YouTube needs a JavaScript runtime
        "writethumbnail": True,
    }
    cover = {"key": "FFmpegThumbnailsConvertor", "format": "jpg", "when": "before_dl"}
    if kind == "mp3":
        options["format"] = "bestaudio/best"
        options["postprocessors"] = [
            cover,
            {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": str(quality)},
            {"key": "FFmpegMetadata"},
            {"key": "EmbedThumbnail", "already_have_thumbnail": True},
        ]
    else:
        options["format"] = "bv*+ba/b/bv*"  # the last choice covers silent videos
        # H.264 + AAC plays on every phone. "res" is the shorter side, so vertical videos work too.
        options["format_sort"] = ["vcodec:h264", f"res:{quality}", "acodec:aac"]
        options["merge_output_format"] = "mp4"
        options["postprocessors"] = [cover, {"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}]
    if COOKIES_FILE:
        # yt-dlp rewrites its cookie file, so give each job a copy.
        options["cookiefile"] = shutil.copy(COOKIES_FILE, folder / "cookies.txt")

    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            info = ydl.extract_info(url)
    except (yt_dlp.utils.YoutubeDLError, OSError) as error:
        log.warning("conversion of %s failed: %s", url, error)
        raise ConversionError(rejected[0] if rejected else friendly(error)) from error
    finally:
        (folder / "cookies.txt").unlink(missing_ok=True)

    if rejected:
        raise ConversionError(rejected[0])
    result = folder / f"media.{kind}"
    if not result.exists():
        raise ConversionError("Nothing could be downloaded from this link.")
    if kind == "mp4":
        entry = next(iter(info.get("entries") or []), info)
        sides = [entry.get("width"), entry.get("height")]
        if all(sides):
            update(resolution=min(sides))
    return result
