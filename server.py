"""
Voicebox Pro — production backend.

FastAPI job queue that batch-generates speech with Chatterbox Turbo.
- Persistent job state (survives server restarts) in jobs.json
- Server-Sent Events for live per-script progress
- Retry (per-script and whole-job)
- Circuit breaker: stops a job after 3 consecutive failures
- Extracts scripts from .txt / .pdf / .docx, splitting multi-hook docs into
  individual scripts (paragraph-based, with a sentence-grouping fallback
  used ONLY for PDFs that lose paragraph breaks on extraction — .txt/.docx,
  including typed input, are never sentence-split)
"""

import os
import re
import json
import shutil
import asyncio
import datetime
import uuid
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE_DIR = Path(__file__).parent
OUTPUT_DIR = BASE_DIR / "output"
UPLOADS_DIR = BASE_DIR / "uploads"
STATE_FILE = BASE_DIR / "jobs.json"
OUTPUT_DIR.mkdir(exist_ok=True)
UPLOADS_DIR.mkdir(exist_ok=True)

# Chatterbox Turbo backend. Point CHATTERBOX_ENDPOINT at your own Colab
# gradio share URL for unlimited free-GPU generation, or leave it pointing
# at the public HF space (subject to that space's ZeroGPU quota).
CHATTERBOX_ENDPOINT = os.environ.get("CHATTERBOX_ENDPOINT", "ResembleAI/chatterbox-turbo-demo")
HF_TOKEN = os.environ.get("HF_TOKEN")

app = FastAPI(title="Voicebox Pro")

# ---------------------------------------------------------------------------
# Chatterbox client (lazy - only connects when a job actually needs it)
# ---------------------------------------------------------------------------

_client = None
_client_lock = asyncio.Lock()


def _connection_label() -> str:
    if IS_CUSTOM_ENDPOINT:
        return f"Custom Colab endpoint ({CHATTERBOX_ENDPOINT})"
    return "Authenticated (your HF quota)" if HF_TOKEN else "Anonymous (shared free queue)"


async def _get_client():
    global _client
    async with _client_lock:
        if _client is None:
            from gradio_client import Client
            loop = asyncio.get_event_loop()
            # Generous timeout: a fresh Colab tunnel / cold GPU can take a
            # while to answer the first request, and default timeouts were
            # cutting that off mid-generation.
            httpx_kwargs = {"timeout": 300}
            if HF_TOKEN and not IS_CUSTOM_ENDPOINT:
                _client = await loop.run_in_executor(
                    None, lambda: Client(CHATTERBOX_ENDPOINT, hf_token=HF_TOKEN, httpx_kwargs=httpx_kwargs)
                )
            else:
                _client = await loop.run_in_executor(
                    None, lambda: Client(CHATTERBOX_ENDPOINT, httpx_kwargs=httpx_kwargs)
                )
    return _client


IS_CUSTOM_ENDPOINT = CHATTERBOX_ENDPOINT != "ResembleAI/chatterbox-turbo-demo"


async def prepare_voice(ref_audio_path: str) -> None:
    """One-time (per ref clip) call to the Colab endpoint's /prepare_voice,
    which extracts the speaker embedding once so every /generate call after
    it skips that work. No-op on the public HF space (it has no such endpoint)."""
    if not IS_CUSTOM_ENDPOINT:
        return
    from gradio_client import handle_file
    client = await _get_client()
    loop = asyncio.get_event_loop()

    def _predict():
        return client.predict(handle_file(ref_audio_path), api_name="/prepare_voice")

    await loop.run_in_executor(None, _predict)


async def synthesize(text: str, ref_audio_path: str) -> str:
    """Call Chatterbox Turbo, return path to the generated wav (in the client's temp dir).

    The public HF space (ResembleAI/chatterbox-turbo-demo) exposes a 9-arg
    /generate that needs the ref audio on every call. A custom endpoint (your
    own Colab notebook) exposes /prepare_voice (called once, separately) plus
    a 1-arg /generate(text) that reuses the cached voice conditioning.
    """
    from gradio_client import handle_file
    client = await _get_client()
    loop = asyncio.get_event_loop()

    if IS_CUSTOM_ENDPOINT:
        def _predict():
            return client.predict(text.strip(), api_name="/generate")
    else:
        def _predict():
            return client.predict(
                text.strip(),
                handle_file(ref_audio_path),
                0.8,      # temperature
                0,        # seed
                0.0,      # min_p
                1.0,      # top_p
                50,       # top_k
                1.2,      # repetition_penalty
                True,     # normalize loudness
                api_name="/generate",
            )

    return await loop.run_in_executor(None, _predict)


TRANSIENT_ERROR_HINTS = (
    "peer closed connection", "timeout", "timed out", "connection reset",
    "connection aborted", "incomplete", "eof occurred", "connection refused",
    "remote end closed",
)


async def synthesize_with_retry(text: str, ref_audio_path: str, job_id: str, script_id: str, attempts: int = 3) -> str:
    """Wraps synthesize() with automatic retries for transient tunnel/network
    blips (free gradio.live share links occasionally drop mid-transfer).
    Only retries errors that look network-related; anything else (e.g. a real
    model error) fails immediately so it doesn't waste time retrying."""
    last_exc = None
    for attempt in range(attempts):
        try:
            return await synthesize(text, ref_audio_path)
        except Exception as exc:
            last_exc = exc
            transient = any(hint in str(exc).lower() for hint in TRANSIENT_ERROR_HINTS)
            if not transient or attempt == attempts - 1:
                raise
            await store.update_script(
                job_id, script_id,
                stage=f"Connection hiccup — retrying ({attempt + 1}/{attempts - 1})",
            )
            await asyncio.sleep(2.0 * (attempt + 1))
    raise last_exc


# ---------------------------------------------------------------------------
# Script extraction (txt / pdf / docx -> list of individual scripts)
# ---------------------------------------------------------------------------

def _safe_stem(name: str) -> str:
    stem = os.path.splitext(os.path.basename(name))[0]
    return re.sub(r"[^A-Za-z0-9_-]+", "_", stem) or "script"


def read_script_file(file_path: str) -> str:
    ext = os.path.splitext(file_path)[1].lower()
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(file_path)
        text = "\n".join(page.extract_text() or "" for page in reader.pages).strip()
        return re.sub(r"[ \t]{2,}", " ", text)
    if ext == ".docx":
        import docx
        doc = docx.Document(file_path)
        return "\n".join(p.text for p in doc.paragraphs).strip()
    with open(file_path, "r", encoding="utf-8") as f:
        return f.read().strip()


def split_into_scripts(full_text: str, ext: str = "") -> list[str]:
    """Split on blank lines into separate scripts. The sentence-grouping
    fallback below exists ONLY to rescue PDFs whose text extraction collapses
    every paragraph break into one wall of text — it must never fire for
    .txt/.docx (or typed input, which is uploaded internally as .txt), since
    those formats keep real paragraph breaks and one chunk there means the
    person genuinely wrote one script."""
    chunks = re.split(r"\n\s*\n", full_text)
    chunks = [c.strip().replace("\n", " ") for c in chunks if c.strip()]
    avg_len = sum(len(c) for c in chunks) / len(chunks) if chunks else 0
    if len(chunks) > 1 and avg_len >= 60:
        return chunks
    if ext != ".pdf":
        return chunks
    # PDF-only fallback for text that lost its paragraph breaks entirely.
    reflowed = re.sub(r"\s*\n\s*", " ", full_text).strip()
    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s*", reflowed) if s.strip()]
    scripts = []
    for i in range(0, len(sentences), 4):
        group = " ".join(sentences[i:i + 4]).strip()
        if group:
            scripts.append(group)
    return scripts


# ---------------------------------------------------------------------------
# Job state (persisted to disk so a restart doesn't lose history)
# ---------------------------------------------------------------------------

class JobStore:
    def __init__(self, path: Path):
        self.path = path
        self.jobs: dict[str, dict] = {}
        self._subscribers: dict[str, list[asyncio.Queue]] = {}
        self._lock = asyncio.Lock()
        self._load()

    def _load(self):
        if self.path.exists():
            try:
                self.jobs = json.loads(self.path.read_text())
            except Exception:
                self.jobs = {}
        # Any job/script left "running" from a previous process is now
        # interrupted, not actually running - mark it so the UI offers Resume.
        for job in self.jobs.values():
            if job["status"] == "running":
                job["status"] = "interrupted"
            for s in job["scripts"]:
                if s["status"] == "running":
                    s["status"] = "interrupted"

    def _save(self):
        self.path.write_text(json.dumps(self.jobs, indent=2))

    async def create(self, job: dict):
        async with self._lock:
            self.jobs[job["id"]] = job
            self._save()

    async def update(self, job_id: str, **fields):
        async with self._lock:
            self.jobs[job_id].update(fields)
            self._save()
        await self._broadcast(job_id, {"type": "job_update", "job": self.jobs[job_id]})

    async def update_script(self, job_id: str, script_id: str, **fields):
        async with self._lock:
            job = self.jobs[job_id]
            for s in job["scripts"]:
                if s["id"] == script_id:
                    s.update(fields)
                    break
            self._save()
        await self._broadcast(job_id, {"type": "script_update", "job_id": job_id, "script": s})

    def get(self, job_id: str) -> Optional[dict]:
        return self.jobs.get(job_id)

    def list(self) -> list[dict]:
        return sorted(self.jobs.values(), key=lambda j: j["created_at"], reverse=True)

    def subscribe(self, job_id: str) -> asyncio.Queue:
        q = asyncio.Queue()
        self._subscribers.setdefault(job_id, []).append(q)
        return q

    def unsubscribe(self, job_id: str, q: asyncio.Queue):
        subs = self._subscribers.get(job_id, [])
        if q in subs:
            subs.remove(q)

    async def _broadcast(self, job_id: str, event: dict):
        for q in self._subscribers.get(job_id, []):
            await q.put(event)


store = JobStore(STATE_FILE)
running_tasks: dict[str, asyncio.Task] = {}


# ---------------------------------------------------------------------------
# Job execution
# ---------------------------------------------------------------------------

async def run_job(job_id: str, script_ids: Optional[list[str]] = None):
    """Process a job's scripts sequentially. If script_ids is given, only
    (re)run those (used for retry); otherwise run every pending script."""
    job = store.get(job_id)
    if not job:
        return

    run_dir = Path(job["run_dir"])
    run_dir.mkdir(parents=True, exist_ok=True)

    targets = [s for s in job["scripts"] if script_ids is None or s["id"] in script_ids]
    if script_ids is None:
        targets = [s for s in targets if s["status"] not in ("done",)]

    # Preserve the original started_at across stop/resume so the header
    # timer reflects the real total run duration, not just this segment.
    update_fields = {"status": "running", "stop_reason": None, "finished_at": None}
    if not job.get("started_at"):
        update_fields["started_at"] = now_iso()
    await store.update(job_id, **update_fields)
    consecutive_failures = 0

    try:
        if IS_CUSTOM_ENDPOINT and not job.get("voice_prepared"):
            await store._broadcast(job_id, {"type": "stage", "message": "Listening to sample voice", "at": now_iso()})
            await asyncio.sleep(0.3)
            await store._broadcast(job_id, {"type": "stage", "message": "Processing voice sample", "at": now_iso()})
            await asyncio.sleep(0.3)
            await store._broadcast(job_id, {"type": "stage", "message": "Preparing clone", "at": now_iso()})
            try:
                await prepare_voice(job["ref_audio_path"])
                await store.update(job_id, voice_prepared=True)
                await store._broadcast(job_id, {"type": "stage", "message": "Voice clone ready", "at": now_iso()})
            except Exception as exc:
                await store._broadcast(job_id, {"type": "stage", "message": f"Voice prep failed: {exc}", "at": now_iso()})
                await store.update(
                    job_id, status="stopped",
                    stop_reason=f"Voice preparation failed: {exc}",
                    finished_at=now_iso(),
                )
                return

        for script in targets:
            t0 = now_iso()
            await store.update_script(
                job_id, script["id"],
                status="running", stage="Synthesizing audio", started_at=t0, error=None, duration_seconds=None,
            )
            try:
                result_path = await synthesize_with_retry(script["text"], job["ref_audio_path"], job_id, script["id"])
                await store.update_script(job_id, script["id"], stage="Finalizing")
                out_path = run_dir / f"{script['index']}_{script['source_stem']}.wav"
                shutil.copy(result_path, out_path)
                t1 = now_iso()
                duration = (parse_iso(t1) - parse_iso(t0)).total_seconds()
                await store.update_script(
                    job_id, script["id"],
                    status="done", stage="Download complete", output_path=str(out_path), finished_at=t1, error=None,
                    duration_seconds=round(duration, 1),
                )
                consecutive_failures = 0
            except Exception as exc:
                consecutive_failures += 1
                t1 = now_iso()
                duration = (parse_iso(t1) - parse_iso(t0)).total_seconds()
                await store.update_script(
                    job_id, script["id"],
                    status="failed", stage=None, error=str(exc), finished_at=t1,
                    duration_seconds=round(duration, 1),
                )
                if consecutive_failures >= 3:
                    await store.update(
                        job_id, status="stopped",
                        stop_reason=f"Stopped after {consecutive_failures} failures in a row: {exc}",
                        finished_at=now_iso(),
                    )
                    return

        job = store.get(job_id)
        remaining = [s for s in job["scripts"] if s["status"] not in ("done",)]
        final_status = "completed" if not remaining else "partial"
        await store.update(job_id, status=final_status, finished_at=now_iso(), stop_reason=None)
    finally:
        running_tasks.pop(job_id, None)


def now_iso() -> str:
    return datetime.datetime.utcnow().isoformat() + "Z"


def parse_iso(s: str) -> datetime.datetime:
    return datetime.datetime.fromisoformat(s.rstrip("Z"))


def next_run_number() -> int:
    existing = [int(p.name) for p in OUTPUT_DIR.iterdir() if p.is_dir() and p.name.isdigit()]
    return max(existing, default=0) + 1


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------

@app.get("/api/status")
async def api_status():
    return {"endpoint": CHATTERBOX_ENDPOINT, "connection": _connection_label()}


@app.post("/api/jobs")
async def create_job(
    ref_audio: UploadFile = File(...),
    scripts: list[UploadFile] = File(...),
):
    job_id = str(uuid.uuid4())
    job_upload_dir = UPLOADS_DIR / job_id
    job_upload_dir.mkdir(parents=True, exist_ok=True)

    ref_path = job_upload_dir / ref_audio.filename
    with open(ref_path, "wb") as f:
        f.write(await ref_audio.read())

    all_scripts = []
    files_summary = []
    for upload in scripts:
        file_path = job_upload_dir / upload.filename
        with open(file_path, "wb") as f:
            f.write(await upload.read())

        stem = _safe_stem(upload.filename)
        ext = os.path.splitext(upload.filename)[1].lower()
        try:
            text = read_script_file(str(file_path))
            pieces = split_into_scripts(text, ext=ext)
        except Exception as exc:
            files_summary.append({"filename": upload.filename, "error": str(exc), "count": 0})
            continue

        files_summary.append({"filename": upload.filename, "count": len(pieces)})
        for piece in pieces:
            all_scripts.append({
                "id": str(uuid.uuid4()),
                "index": len(all_scripts) + 1,
                "source_file": upload.filename,
                "source_stem": stem,
                "text": piece,
                "status": "pending",
                "stage": None,
                "output_path": None,
                "error": None,
                "started_at": None,
                "finished_at": None,
                "duration_seconds": None,
            })

    if not all_scripts:
        raise HTTPException(400, "No usable text extracted from the uploaded files.")

    run_number = next_run_number()
    job = {
        "id": job_id,
        "created_at": now_iso(),
        "started_at": None,
        "finished_at": None,
        "status": "queued",
        "stop_reason": None,
        "voice_prepared": False,
        "ref_audio_path": str(ref_path),
        "run_dir": str(OUTPUT_DIR / str(run_number)),
        "run_number": run_number,
        "files_summary": files_summary,
        "scripts": all_scripts,
    }
    await store.create(job)

    task = asyncio.create_task(run_job(job_id))
    running_tasks[job_id] = task
    return job


@app.get("/api/jobs")
async def list_jobs():
    return store.list()


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


@app.post("/api/jobs/{job_id}/resume")
async def resume_job(job_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    if job_id in running_tasks:
        raise HTTPException(409, "Job already running")
    task = asyncio.create_task(run_job(job_id))
    running_tasks[job_id] = task
    return {"ok": True}


@app.post("/api/jobs/{job_id}/retry")
async def retry_job(job_id: str, script_id: Optional[str] = Form(None)):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    if job_id in running_tasks:
        raise HTTPException(409, "Job already running")
    script_ids = [script_id] if script_id else [s["id"] for s in job["scripts"] if s["status"] == "failed"]
    if not script_ids:
        raise HTTPException(400, "Nothing to retry")
    task = asyncio.create_task(run_job(job_id, script_ids=script_ids))
    running_tasks[job_id] = task
    return {"ok": True}


@app.post("/api/jobs/{job_id}/stop")
async def stop_job(job_id: str):
    task = running_tasks.get(job_id)
    if task:
        task.cancel()
        running_tasks.pop(job_id, None)
    job = store.get(job_id)
    if job:
        for s in job["scripts"]:
            if s["status"] == "running":
                await store.update_script(
                    job_id, s["id"],
                    status="interrupted", stage=None, finished_at=now_iso(), duration_seconds=None,
                )
    await store.update(job_id, status="stopped", stop_reason="Stopped by user", finished_at=now_iso())
    return {"ok": True}


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str):
    async def event_stream():
        q = store.subscribe(job_id)
        try:
            job = store.get(job_id)
            if job:
                yield f"data: {json.dumps({'type': 'job_update', 'job': job})}\n\n"
            while True:
                event = await q.get()
                yield f"data: {json.dumps(event)}\n\n"
        finally:
            store.unsubscribe(job_id, q)

    return StreamingResponse(event_stream(), media_type="text/event-stream")


@app.get("/api/jobs/{job_id}/audio/{script_id}")
async def stream_script_audio(job_id: str, script_id: str):
    """Serve a script's audio inline (no attachment header) for <audio> playback."""
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    for s in job["scripts"]:
        if s["id"] == script_id and s["output_path"]:
            return FileResponse(s["output_path"], media_type="audio/wav")
    raise HTTPException(404, "Output not found")


@app.get("/api/jobs/{job_id}/download/{script_id}")
async def download_script(job_id: str, script_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    for s in job["scripts"]:
        if s["id"] == script_id and s["output_path"]:
            return FileResponse(s["output_path"], filename=os.path.basename(s["output_path"]))
    raise HTTPException(404, "Output not found")


@app.get("/api/jobs/{job_id}/download-all")
async def download_all(job_id: str):
    job = store.get(job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    run_dir = Path(job["run_dir"])
    if not run_dir.exists():
        raise HTTPException(404, "No output yet")
    zip_path = shutil.make_archive(str(run_dir), "zip", run_dir)
    return FileResponse(zip_path, filename=f"run_{job['run_number']}.zip")


app.mount("/", StaticFiles(directory=str(BASE_DIR / "static"), html=True), name="static")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)