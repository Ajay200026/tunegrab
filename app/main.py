import asyncio
import json
import logging
import os
import shutil
import tempfile
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from yt_dlp.utils import sanitize_filename

from . import converter
from .links import BadLink, Link, parse_link

log = logging.getLogger("tunegrab")

WORKERS = int(os.getenv("WORKERS", "2"))
MAX_WAITING = int(os.getenv("MAX_WAITING", "20"))
RATE_LIMIT = int(os.getenv("RATE_LIMIT_PER_HOUR", "30"))
HEARTBEAT = 10  # seconds of silence before repeating the status, so proxies keep the connection open
STATIC = Path(__file__).parent / "static"

app = FastAPI(title="TuneGrab")
slots = asyncio.Semaphore(WORKERS)
active = 0
recent: dict[str, deque] = defaultdict(deque)


class ConvertRequest(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    bitrate: Literal[128, 192, 320] = 192


def check_rate(ip: str):
    now = time.time()
    for old in [k for k, hits in recent.items() if not hits or hits[-1] < now - 3600]:
        del recent[old]
    hits = recent[ip]
    while hits and hits[0] < now - 3600:
        hits.popleft()
    if len(hits) >= RATE_LIMIT:
        raise HTTPException(429, "You've reached the hourly limit. Try again later.")
    hits.append(now)


def line(**fields) -> bytes:
    return json.dumps(fields).encode() + b"\n"


async def stream(link: Link, bitrate: int):
    """Yield progress as JSON lines, then a "done" line followed by the raw MP3 bytes."""
    global active
    active += 1
    try:
        yield line(status="queued", platform=link.platform, bitrate=bitrate)
        while True:
            try:
                await asyncio.wait_for(slots.acquire(), HEARTBEAT)
                break
            except TimeoutError:
                yield line(status="queued")
        try:
            async for part in run(link, bitrate):
                yield part
        finally:
            slots.release()
    finally:
        active -= 1


async def run(link: Link, bitrate: int):
    loop = asyncio.get_running_loop()
    updates: asyncio.Queue = asyncio.Queue()
    left = threading.Event()
    folder = Path(tempfile.mkdtemp(prefix="tunegrab-"))
    state = {"status": "fetching", "title": None}
    last: dict = {}

    def update(**fields):  # called from the worker thread
        changed = {k: v for k, v in fields.items() if last.get(k) != v}
        if changed:
            last.update(changed)
            loop.call_soon_threadsafe(updates.put_nowait, changed)

    yield line(status="fetching")
    task = loop.run_in_executor(None, converter.convert, link.url, bitrate, folder, update, left.is_set)
    task.add_done_callback(lambda _: updates.put_nowait(None))
    try:
        while True:
            try:
                changed = await asyncio.wait_for(updates.get(), HEARTBEAT)
            except TimeoutError:
                yield line(status=state["status"])
                continue
            if changed is None:
                break
            state.update(changed)
            yield line(**changed)
        try:
            mp3 = task.result()
        except converter.ConversionError as error:
            yield line(status="error", error=str(error))
            return
        except Exception:
            log.exception("unexpected failure converting %s", link.url)
            yield line(status="error", error="Something went wrong on the server. Try again.")
            return

        name = sanitize_filename(state["title"] or link.id)[:120].strip() or link.id
        yield line(status="done", size=mp3.stat().st_size, filename=f"{name}.mp3")
        with mp3.open("rb") as file:
            while chunk := await asyncio.to_thread(file.read, 256 * 1024):
                yield chunk
    finally:
        left.set()
        if task.done():
            shutil.rmtree(folder, ignore_errors=True)
        else:  # the visitor left: clean up once the worker has stopped
            task.add_done_callback(lambda t: (t.exception(), shutil.rmtree(folder, ignore_errors=True)))


@app.post("/api/convert")
async def convert(body: ConvertRequest, request: Request):
    try:
        link = parse_link(body.url)
    except BadLink as error:
        raise HTTPException(400, str(error))
    if active >= WORKERS + MAX_WAITING:
        raise HTTPException(503, "The server is busy. Try again in a minute.")
    check_rate(request.client.host if request.client else "unknown")
    return StreamingResponse(stream(link, body.bitrate), media_type="application/octet-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@app.get("/healthz")
async def health():
    return {"ok": True}


app.mount("/", StaticFiles(directory=STATIC, html=True))
