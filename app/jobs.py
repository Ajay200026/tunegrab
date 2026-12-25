"""In-memory job queue. Run one server process: jobs aren't shared between processes."""
import logging
import os
import shutil
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

from . import converter
from .links import Link

log = logging.getLogger("tunegrab")

WORKERS = int(os.getenv("WORKERS", "2"))
MAX_WAITING = int(os.getenv("MAX_WAITING", "20"))
KEEP_SECONDS = int(os.getenv("KEEP_MINUTES", "30")) * 60


class QueueFull(Exception):
    pass


@dataclass
class Job:
    link: Link
    bitrate: int
    folder: Path
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    status: str = "queued"  # queued, fetching, downloading, converting, done, error
    progress: int = 0
    title: str | None = None
    author: str | None = None
    duration: float | None = None
    error: str | None = None
    file: Path | None = None
    finished: float | None = None

    @property
    def thumbnail(self) -> Path:
        return self.folder / "audio.jpg"

    def public(self) -> dict:
        base = f"/api/jobs/{self.id}"
        done = self.status == "done"
        return {
            "id": self.id, "platform": self.link.platform, "bitrate": self.bitrate,
            "status": self.status, "progress": self.progress, "title": self.title,
            "author": self.author, "duration": self.duration, "error": self.error,
            "size": self.file.stat().st_size if done and self.file.exists() else None,
            "thumbnail": f"{base}/thumbnail" if self.thumbnail.exists() else None,
            "audio": f"{base}/audio" if done else None,
            "download": f"{base}/audio?download=1" if done else None,
            "keep_minutes": KEEP_SECONDS // 60,
        }


class JobStore:
    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="tunegrab-"))
        self.jobs: dict[str, Job] = {}
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(WORKERS, thread_name_prefix="convert")

    def submit(self, link: Link, bitrate: int) -> Job:
        with self.lock:
            now = time.time()
            for job in self.jobs.values():
                fresh = job.finished is None or now - job.finished < KEEP_SECONDS / 2
                if job.link == link and job.bitrate == bitrate and job.status != "error" and fresh:
                    return job
            if sum(j.finished is None for j in self.jobs.values()) >= WORKERS + MAX_WAITING:
                raise QueueFull
            job = Job(link, bitrate, Path(tempfile.mkdtemp(dir=self.root)))
            self.jobs[job.id] = job
        self.pool.submit(self._run, job)
        return job

    def _run(self, job: Job):
        def update(**fields):
            for name, value in fields.items():
                setattr(job, name, value)

        update(status="fetching")
        try:
            file = converter.convert(job.link.url, job.bitrate, job.folder, update)
            update(file=file, progress=100, status="done")
        except converter.ConversionError as error:
            update(error=str(error), status="error")
        except Exception:
            log.exception("unexpected failure in job %s", job.id)
            update(error="Something went wrong on the server. Try again.", status="error")
        finally:
            job.finished = time.time()

    def cleanup(self):
        cutoff = time.time() - KEEP_SECONDS
        with self.lock:
            old = [j for j in self.jobs.values() if j.finished and j.finished < cutoff]
            for job in old:
                del self.jobs[job.id]
        for job in old:
            shutil.rmtree(job.folder, ignore_errors=True)

    def close(self):
        self.pool.shutdown(wait=False, cancel_futures=True)
        shutil.rmtree(self.root, ignore_errors=True)
