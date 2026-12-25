# TuneGrab

Paste a public YouTube or Instagram video link, listen to the audio, and download it as an MP3.

## How it works

1. The browser sends the link to `POST /api/jobs`.
2. `app/links.py` accepts only YouTube and Instagram video links and rebuilds a clean URL from the video ID.
3. A background worker (`app/jobs.py`) runs `app/converter.py`: **yt-dlp** finds and downloads the audio stream, then **ffmpeg** converts it to MP3 and adds the title, artist and cover.
4. The page polls `GET /api/jobs/{id}` for progress, then plays `/audio` or downloads `/audio?download=1`.
5. Files are deleted after 30 minutes.

## Run on your computer

Needs Python 3.11+, ffmpeg, and Deno 2+ or Node 22+ (yt-dlp needs a JavaScript runtime for YouTube).

    python3 -m venv .venv
    .venv/bin/pip install -r requirements.txt
    .venv/bin/uvicorn app.main:app --port 8000

On Windows, use `.venv\Scripts\` in place of `.venv/bin/`. Then open http://localhost:8000.

Or with Docker, which includes everything:

    docker build -t tunegrab .
    docker run -p 8000:8000 tunegrab

Tests: `.venv/bin/pip install -r requirements-dev.txt && .venv/bin/python -m pytest`

## Hosting

- Use a host that runs a Docker container continuously (a VPS, Railway, Render, Fly.io). Serverless hosts such as Vercel don't suit it: jobs run in the background and keep files on disk.
- Run one instance with one worker process; jobs are held in memory.
- YouTube and Instagram often block data-center IP addresses ("not a bot", HTTP 429). It usually works better from a home connection.
- Behind a reverse proxy, set `FORWARDED_ALLOW_IPS` to the proxy's address so the hourly limit counts visitors, not the proxy.
- Sites change often. If conversions start failing, update first: `pip install -U "yt-dlp[default]"`, or rebuild with `docker build --no-cache`.

| Variable | Default | Meaning |
|---|---|---|
| `MAX_MINUTES` | 60 | Longest video accepted |
| `MAX_DOWNLOAD_MB` | 500 | Largest source download |
| `JOB_TIMEOUT_SECONDS` | 900 | Download time limit |
| `WORKERS` | 2 | Conversions at once |
| `MAX_WAITING` | 20 | Queue length |
| `KEEP_MINUTES` | 30 | How long files are kept |
| `RATE_LIMIT_PER_HOUR` | 30 | Conversions per visitor |
| `COOKIES_FILE` | none | Optional cookies.txt of an account you own. Don't use it on a public site: visitors could convert anything that account can see, and the account may be banned. |

## Legal

Downloading may break YouTube's and Instagram's terms, and converting music you have no rights to may infringe copyright. Get advice before running this as a public service.
