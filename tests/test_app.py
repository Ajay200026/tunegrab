"""End-to-end tests: real yt-dlp and ffmpeg, against media served from this machine."""
import functools
import http.server
import subprocess
import threading
import time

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


def run(client, monkeypatch, url, bitrate=192):
    monkeypatch.setattr(main, "parse_link", lambda _: Link("youtube", url, url))
    job = client.post("/api/jobs", json={"url": url, "bitrate": bitrate}).json()
    for _ in range(150):
        job = client.get(f"/api/jobs/{job['id']}").json()
        if job["status"] in {"done", "error"}:
            return job
        time.sleep(0.1)
    raise AssertionError(job)


def test_convert_preview_download(client, media, monkeypatch, tmp_path):
    job = run(client, monkeypatch, f"{media}/song.mp4", 320)
    assert job["status"] == "done", job
    preview = client.get(job["audio"], headers={"Range": "bytes=0-99"})  # needed for seeking
    assert preview.status_code == 206 and len(preview.content) == 100
    assert preview.headers["content-disposition"].startswith("inline")
    download = client.get(job["download"])
    assert download.headers["content-disposition"] == 'attachment; filename="song.mp3"'
    (tmp_path / "out.mp3").write_bytes(download.content)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,bit_rate:format=duration",
                            "-of", "csv=p=0", str(tmp_path / "out.mp3")], capture_output=True, text=True).stdout
    assert "mp3,320000" in probe
    assert float(probe.split()[-1]) == pytest.approx(5, abs=0.3)
    # the same request reuses the finished file
    assert client.post("/api/jobs", json={"url": "x", "bitrate": 320}).json()["id"] == job["id"]


def test_silent_and_missing_videos(client, media, monkeypatch):
    assert run(client, monkeypatch, f"{media}/silent.mp4")["error"] == "No audio was found in this post."
    assert "unavailable" in run(client, monkeypatch, f"{media}/nope.mp4")["error"]


def test_too_long(media, monkeypatch, tmp_path):
    from yt_dlp.extractor.generic import GenericIE
    monkeypatch.setattr(GenericIE, "_real_extract", lambda self, url: {
        "id": "x", "title": "Long", "duration": 99999, "url": url, "ext": "mp4"})
    with pytest.raises(converter.ConversionError, match="60-minute"):
        converter.convert(f"{media}/song.mp4", 192, tmp_path, lambda **_: None)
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
    mp3 = converter.convert(f"{media}/song.mp4", 192, tmp_path, lambda **_: None)
    assert (tmp_path / "audio.jpg").exists()
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type:format_tags=title,artist",
                          "-of", "default", str(mp3)], capture_output=True, text=True).stdout
    assert "codec_type=video" in out and "TAG:title=T" in out and "TAG:artist=Me" in out


def _with_file_urls(cls, options):
    return cls({**options, "enable_file_urls": True})


def test_rejects_bad_input_and_limits_rate(client, monkeypatch):
    assert client.post("/api/jobs", json={"url": "http://127.0.0.1/"}).status_code == 400
    assert client.post("/api/jobs", json={"url": YT, "bitrate": 999}).status_code == 422
    assert client.get("/api/jobs/unknown").status_code == 404
    monkeypatch.setattr(main, "RATE_LIMIT", 0)
    assert client.post("/api/jobs", json={"url": YT}).status_code == 429


def test_expired_files_are_deleted(client, media, monkeypatch):
    job = run(client, monkeypatch, f"{media}/song.mp4", 128)
    stored = main.store.jobs[job["id"]]
    stored.finished = 1
    main.store.cleanup()
    assert client.get(job["audio"]).status_code == 404 and not stored.folder.exists()
