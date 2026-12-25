"""Turn whatever the user pasted into a safe, canonical link.

Only YouTube and Instagram video links get through, and the URL handed to the
downloader is rebuilt from the video ID. That stops the server being used to
fetch arbitrary or internal addresses.
"""
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, urlsplit

YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}
INSTAGRAM_HOSTS = {"instagram.com", "www.instagram.com", "m.instagram.com"}
YOUTUBE_ID = re.compile(r"[A-Za-z0-9_-]{11}")
INSTAGRAM_PATH = re.compile(r"/(?:[\w.]+/)?(p|reel|reels|tv)/([A-Za-z0-9_-]{5,64})/?")


class BadLink(ValueError):
    """The message is shown to the user."""


@dataclass(frozen=True)
class Link:
    platform: str
    id: str
    url: str


def parse_link(text: str) -> Link:
    # Phone share sheets often add words around the link.
    match = re.search(r"https?://\S+", text, re.I)
    raw = match.group(0) if match else "https://" + text.strip()
    try:
        parts = urlsplit(raw)
        host = (parts.hostname or "").lower()
    except ValueError:
        raise BadLink("That doesn't look like a link.") from None

    if host == "youtu.be":
        return _youtube(parts.path.strip("/").split("/")[0])
    if host in YOUTUBE_HOSTS:
        segments = [s for s in parts.path.split("/") if s]
        if segments == ["watch"]:
            return _youtube(parse_qs(parts.query).get("v", [""])[0])
        if len(segments) >= 2 and segments[0] in {"shorts", "live", "embed"}:
            return _youtube(segments[1])
        raise BadLink("Open a single YouTube video and copy its link. Channels and playlists aren't supported.")
    if host in INSTAGRAM_HOSTS:
        found = INSTAGRAM_PATH.fullmatch(parts.path)
        if found and found.group(2) != "audio":
            kind = "p" if found.group(1) == "p" else "reel"
            return Link("instagram", found.group(2), f"https://www.instagram.com/{kind}/{found.group(2)}/")
        raise BadLink("Copy the link of a public Instagram reel or video post. Profiles and stories aren't supported.")
    raise BadLink("Paste a YouTube or Instagram link.")


def _youtube(video_id: str) -> Link:
    if not YOUTUBE_ID.fullmatch(video_id):
        raise BadLink("That YouTube link is incomplete. Copy it again from the video.")
    return Link("youtube", video_id, f"https://www.youtube.com/watch?v={video_id}")
