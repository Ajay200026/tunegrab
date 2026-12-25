"""End-to-end tests: real yt-dlp and ffmpeg, against media served from this machine."""
import functools
import http.server
import json
import subprocess
import threading

import pytest
from fastapi.testclient import TestClient

from app import converter, main
from app.links import BadLink, Link, parse_link

YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


@pytest.mark.parametrize("text,expected", [
    ("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1&t=3", YT),
    ("https://youtu.be/dQw4w9WgXcQ?si=abc", YT),
    ("youtube.com/shorts/dQw4w9WgXcQ", YT),
    ("https://music.youtube.com/watch?v=dQw4w9WgXcQ", YT),
    ("Look at this https://m.youtube.com/watch?v=dQw4w9WgXcQ wow", YT),
    ("https://www.instagram.com/reel/C1a2B3c4D5e/?igsh=xx", "https://www.instagram.com/reel/C1a2B3c4D5e/"),
    ("https://instagram.com/some.user/reel/C1a2B3c4D5e/", "https://www.instagram.com/reel/C1a2B3c4D5e/"),
    ("https://www.instagram.com/p/C1a2B3c4D5e/", "https://www.instagram.com/p/C1a2B3c4D5e/"),
])
def test_good_links(text, expected):
    assert parse_link(text).url == expected


@pytest.mark.parametrize("text", [
    "", "hello", "https://example.com/x", "http://127.0.0.1/", "http://169.254.169.254/latest",
    "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ", "https://youtube.com@evil.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/@channel", "https://www.youtube.com/watch?v=short", "https://[bad/",
    "https://www.instagram.com/someone/", "https://www.instagram.com/reels/audio/12345/",
])
def test_bad_links(text):
    with pytest.raises(BadLink):
        parse_link(text)


@pytest.fixture(scope="session")
def media(tmp_path_factory):
    folder = tmp_path_factory.mktemp("media")
    ff = functools.partial(subprocess.run, check=True, capture_output=True)
    video = ["-f", "lavfi", "-i", "testsrc=size=320x240:duration=5"]
    ff(["ffmpeg", *video, "-f", "lavfi", "-i", "sine=duration=5", "-shortest", str(folder / "song.mp4")])
    ff(["ffmpeg", *video, str(folder / "silent.mp4")])

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_): pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=folder))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture(scope="session")
def client():
    with TestClient(main.app) as c:
        yield c


@pytest.fixture(autouse=True)
def reset():
    main.recent.clear()


def run(client, monkeypatch, url, quality=192, format="mp3"):
    """Returns (merged updates, file bytes)."""
    monkeypatch.setattr(main, "parse_link", lambda _: Link("youtube", url, url))
    rest = client.post("/api/convert", json={"url": url, "quality": quality, "format": format}).content
    job = {}
    while job.get("status") not in {"done", "error"}:
        line, _, rest = rest.partition(b"\n")
        job.update(json.loads(line))
    return job, rest


def test_convert(client, media, monkeypatch, tmp_path):
    monkeypatch.setattr(main.tempfile, "tempdir", str(tmp_path))
    job, mp3 = run(client, monkeypatch, f"{media}/song.mp4", 320)
    assert job["status"] == "done", job
    assert job["filename"] == "song.mp3" and job["size"] == len(mp3)
    assert not list(tmp_path.iterdir()), "temporary files must be deleted"
    (tmp_path / "out.mp3").write_bytes(mp3)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,bit_rate:format=duration",
                            "-of", "csv=p=0", str(tmp_path / "out.mp3")], capture_output=True, text=True).stdout
    assert "mp3,320000" in probe
    assert float(probe.split()[-1]) == pytest.approx(5, abs=0.3)


def test_silent_and_missing_videos(client, media, monkeypatch):
    assert run(client, monkeypatch, f"{media}/silent.mp4")[0]["error"] .startswith("No audio was found")
    assert "unavailable" in run(client, monkeypatch, f"{media}/nope.mp4")[0]["error"]


def test_stops_when_visitor_leaves(media, tmp_path):
    with pytest.raises(converter.ConversionError):
        converter.convert(f"{media}/song.mp4", "mp3", 192, tmp_path, lambda **_: None, lambda: True)
    assert not (tmp_path / "audio.mp3").exists()


def test_too_long(media, monkeypatch, tmp_path):
    from yt_dlp.extractor.generic import GenericIE
    monkeypatch.setattr(GenericIE, "_real_extract", lambda self, url: {
        "id": "x", "title": "Long", "duration": 99999, "url": url, "ext": "mp4"})
    with pytest.raises(converter.ConversionError, match="30-minute"):
        converter.convert(f"{media}/song.mp4", "mp3", 192, tmp_path, lambda **_: None)
    assert not list(tmp_path.glob("audio.*"))


def test_thumbnail_is_saved_and_embedded(media, monkeypatch, tmp_path):
    from yt_dlp.extractor.generic import GenericIE
    subprocess.run(["ffmpeg", "-f", "lavfi", "-i", "testsrc=size=320x240:duration=1", "-frames:v", "1",
                    str(tmp_path / "t.png")], check=True, capture_output=True)
    monkeypatch.setattr(GenericIE, "_real_extract", lambda self, url: {
        "id": "x", "title": "T", "uploader": "Me", "url": url, "ext": "mp4",
        "thumbnail": (tmp_path / "t.png").as_uri()})
    monkeypatch.setattr(converter.yt_dlp, "YoutubeDL",
                        functools.partial(_with_file_urls, converter.yt_dlp.YoutubeDL))
    seen = {}
    mp3 = converter.convert(f"{media}/song.mp4", "mp3", 192, tmp_path, lambda **f: seen.update(f))
    assert seen["cover"].startswith("data:image/jpeg;base64,/9j/")
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type:format_tags=title,artist",
                          "-of", "default", str(mp3)], capture_output=True, text=True).stdout
    assert "codec_type=video" in out and "TAG:title=T" in out and "TAG:artist=Me" in out


def _with_file_urls(cls, options):
    return cls({**options, "enable_file_urls": True})


def test_rejects_bad_input_and_limits_rate(client, monkeypatch):
    assert client.post("/api/convert", json={"url": "http://127.0.0.1/"}).status_code == 400
    assert client.post("/api/convert", json={"url": YT, "quality": 999}).status_code == 422
    monkeypatch.setattr(main, "RATE_LIMIT", 0)
    assert client.post("/api/convert", json={"url": YT}).status_code == 429


def streams(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,width,height",
                          "-of", "csv=p=0", str(path)], capture_output=True, text=True).stdout
    return sorted(out.split())


@pytest.fixture(scope="session")
def separate(media, tmp_path_factory):
    """A site that offers picture and sound separately, in vertical sizes, like YouTube Shorts."""
    folder = tmp_path_factory.mktemp("separate")
    formats = []
    for short, long, codec, ext in [(360, 640, "libx264", "mp4"), (720, 1280, "libx264", "mp4"),
                                    (1080, 1920, "libx264", "mp4"), (720, 1280, "libvpx-vp9", "webm")]:
        path = folder / f"{short}.{ext}"
        subprocess.run(["ffmpeg", "-f", "lavfi", "-i", f"testsrc=size={short}x{long}:rate=5:duration=2", "-c:v", codec,
                        "-pix_fmt", "yuv420p", str(path)], check=True, capture_output=True)
        formats.append({"format_id": path.name, "url": path.as_uri(), "ext": ext, "width": short, "height": long,
                        "vcodec": "vp9" if ext == "webm" else "avc1.64001f", "acodec": "none"})
    subprocess.run(["ffmpeg", "-f", "lavfi", "-i", "sine=duration=2", str(folder / "s.m4a")], check=True, capture_output=True)
    formats.append({"format_id": "s", "url": (folder / "s.m4a").as_uri(), "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2"})
    return formats


@pytest.mark.parametrize("quality,size", [(360, "h264,360,640"), (720, "h264,720,1280"), (1080, "h264,1080,1920")])
def test_mp4_merges_picture_and_sound(separate, media, monkeypatch, tmp_path, quality, size):
    from yt_dlp.extractor.generic import GenericIE
    monkeypatch.setattr(GenericIE, "_real_extract", lambda self, url: {"id": "x", "title": "T", "formats": separate})
    monkeypatch.setattr(converter.yt_dlp, "YoutubeDL", functools.partial(_with_file_urls, converter.yt_dlp.YoutubeDL))
    seen = {}
    mp4 = converter.convert(f"{media}/song.mp4", "mp4", quality, tmp_path, lambda **f: seen.update(f))
    assert streams(mp4) == ["aac", size] and seen["resolution"] == quality


def test_mp4_of_ready_made_and_silent_videos(client, media, monkeypatch, tmp_path):
    for name, expected in [("song", 2), ("silent", 1)]:
        job, data = run(client, monkeypatch, f"{media}/{name}.mp4", 720, "mp4")
        assert job["status"] == "done" and job["filename"] == f"{name}.mp4", job
        (tmp_path / "out.mp4").write_bytes(data)
        assert len(streams(tmp_path / "out.mp4")) == expected


def test_size_limit(client, media, monkeypatch):
    monkeypatch.setattr(converter, "MAX_DOWNLOAD_MB", 0)
    assert "Choose a lower quality" in run(client, monkeypatch, f"{media}/song.mp4", 720, "mp4")[0]["error"]


def test_password(client, monkeypatch):
    monkeypatch.setattr(main, "SITE_PASSWORD", "sésame")
    ask = lambda **extra: client.post("/api/convert", json={"url": "http://bad/", **extra}).status_code
    assert ask() == 401 and ask(password="nope") == 401
    assert ask(password="sésame") == 400  # accepted, then the bad link is refused
    monkeypatch.setattr(main, "RATE_LIMIT", 1)
    assert ask(password="nope") == 429


def test_size_limit_follows_free_disk_space(client, media, monkeypatch):
    usage = type("Usage", (), {"free": 0})
    monkeypatch.setattr(converter.shutil, "disk_usage", lambda _: usage)
    assert "over the 0 MB limit" in run(client, monkeypatch, f"{media}/song.mp4", 720, "mp4")[0]["error"]
