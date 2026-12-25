# TuneGrab

Everyday file tools on one site:

- **Video and music:** save a public YouTube or Instagram video as MP3 or MP4.
- **Photos:** shrink to a set size in KB, enhance and add looks, convert between JPG, PNG and WebP, make passport photos and print sheets, clean up signatures for forms.
- **PDF:** photos to PDF, PDF to JPG, merge, split, shrink.

The photo and PDF tools run entirely in the browser (`app/static/tool.js` and the modules it imports), so files are never uploaded. Only the video tool uses the server.

## How the video tool works

1. The browser sends the link to `POST /api/convert`.
2. `app/links.py` accepts only YouTube and Instagram video links and rebuilds a clean URL from the video ID.
3. `app/converter.py` runs **yt-dlp** to download, then **ffmpeg** to make an MP3 (with title, artist and cover) or an MP4 (H.264 up to 1080p where the site offers it).
4. The response streams progress as one JSON object per line. After the `done` line come the file bytes. The browser plays and saves the file from memory.
5. The server deletes its temporary files as soon as the response ends. It keeps no state, so any number of instances can run.

## Run on your computer

Needs Python 3.11+, ffmpeg, and Deno 2+ or Node 22+ (yt-dlp needs a JavaScript runtime for YouTube).

    python3 -m venv .venv
    .venv/bin/pip install -r requirements.txt
    .venv/bin/uvicorn app.main:app --port 8000

On Windows, use `.venv\Scripts\` in place of `.venv/bin/`. Then open http://localhost:8000.

Or with Docker, which includes everything:

    docker build -t tunegrab .
    docker run -p 8000:8000 tunegrab

Tests: `.venv/bin/pip install -r requirements-dev.txt && .venv/bin/python -m pytest`. The photo and PDF tools have browser tests in `tests/browser.cjs` (needs Playwright).

## Hosting

- **Vercel:** runs the `Dockerfile` with its Container runtime (beta). The project needs the framework preset **Container** and the environment variable `PORT=8000`. On the Hobby plan a request can last 300 seconds, which is why the defaults below are modest.
- Any other Docker host (Render, Railway, Fly.io, a VPS) also works.
- YouTube and Instagram often block data-center IP addresses ("not a bot", HTTP 429). It usually works better from a home connection.
- The hourly limit is counted per server instance, so it is approximate when several run.
- The Docker image trusts `X-Forwarded-For`. If you expose it without a proxy in front, set `FORWARDED_ALLOW_IPS=127.0.0.1`.
- Sites change often. If conversions start failing, update first: `pip install -U "yt-dlp[default]"`, or redeploy without the build cache.

| Variable | Default | Meaning |
|---|---|---|
| `MAX_MINUTES` | 30 | Longest video accepted |
| `MAX_DOWNLOAD_MB` | 230 | Largest source download (lower if the disk has less than twice this free) |
| `JOB_TIMEOUT_SECONDS` | 200 | Download time limit |
| `WORKERS` | 2 | MP3 conversions at once per instance (videos run one at a time) |
| `MAX_WAITING` | 20 | Queue length per instance |
| `RATE_LIMIT_PER_HOUR` | 30 | Conversions per visitor |
| `SITE_PASSWORD` | none | If set, visitors must enter this password to use the video tool |
| `COOKIES_FILE` | none | Optional cookies.txt of an account you own. Don't use it on a public site: visitors could convert anything that account can see, and the account may be banned. |

## Legal

Downloading may break YouTube's and Instagram's terms, and converting music you have no rights to may infringe copyright. Get advice before running this as a public service.
