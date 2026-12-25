import asyncio
import os
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from yt_dlp.utils import sanitize_filename

from .jobs import Job, JobStore, QueueFull
from .links import BadLink, parse_link

RATE_LIMIT = int(os.getenv("RATE_LIMIT_PER_HOUR", "30"))
STATIC = Path(__file__).parent / "static"

store = JobStore()
recent: dict[str, deque] = defaultdict(deque)


async def janitor():
    while True:
        await asyncio.sleep(60)
        await asyncio.to_thread(store.cleanup)
        for ip in [ip for ip, hits in recent.items() if not hits or hits[-1] < time.time() - 3600]:
            del recent[ip]


@asynccontextmanager
async def lifespan(_):
    task = asyncio.create_task(janitor())
    yield
    task.cancel()
    store.close()


app = FastAPI(title="TuneGrab", lifespan=lifespan)


class NewJob(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    bitrate: Literal[128, 192, 320] = 192


async def check_rate(request: Request):
    hits = recent[request.client.host if request.client else "unknown"]
    now = time.time()
    while hits and hits[0] < now - 3600:
        hits.popleft()
    if len(hits) >= RATE_LIMIT:
        raise HTTPException(429, "You've reached the hourly limit. Try again later.")
    hits.append(now)


def find(job_id: str) -> Job:
    job = store.jobs.get(job_id)
    if not job:
        raise HTTPException(404, "This file has expired. Convert the link again.")
    return job


@app.post("/api/jobs", status_code=202)
async def create_job(body: NewJob, request: Request):
    try:
        link = parse_link(body.url)
    except BadLink as error:
        raise HTTPException(400, str(error))
    await check_rate(request)
    try:
        return store.submit(link, body.bitrate).public()
    except QueueFull:
        raise HTTPException(503, "The server is busy. Try again in a minute.")


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str):
    return find(job_id).public()


@app.get("/api/jobs/{job_id}/thumbnail")
async def thumbnail(job_id: str):
    job = find(job_id)
    if not job.thumbnail.exists():
        raise HTTPException(404, "No thumbnail.")
    return FileResponse(job.thumbnail, media_type="image/jpeg")


@app.get("/api/jobs/{job_id}/audio")
async def audio(job_id: str, download: bool = False):
    job = find(job_id)
    if job.status != "done" or not job.file.exists():
        raise HTTPException(409, "This file isn't ready yet.")
    name = sanitize_filename(job.title or job.link.id)[:120].strip() or job.link.id
    return FileResponse(job.file, media_type="audio/mpeg", filename=f"{name}.mp3",
                        content_disposition_type="attachment" if download else "inline")


@app.get("/healthz")
async def health():
    return {"ok": True}


app.mount("/", StaticFiles(directory=STATIC, html=True))
