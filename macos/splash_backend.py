"""Splash launcher and bounded cold start monitoring for local Apple Silicon inference."""

import ctypes
import http.client
import json
import time
from pathlib import Path

CONTEXT_WINDOW = 131072


def splash_command(runtime, weights, draft, port, memory, expert_mib):
    return [
        str(runtime / "python/bin/python3"), "-s", str(runtime / "install/launcher.py"),
        "serve", "--host", "127.0.0.1", "--port", str(port),
        "--model", "local/qwen4-35b-abliterated", "--model-dir", str(weights),
        "--draft-model", str(draft), "--max-context", "128K",
        "--max-memory", f"{memory}G", "--expert-memory", f"{expert_mib}M",
        "--max-concurrent-requests", "1", "--kv-format", "int8",
        "--max-cache-disk", "0", "--idle-release", "4m",
    ]


def engine_reads(pid):
    try:
        proc = ctypes.CDLL('/usr/lib/libproc.dylib')
        children = (ctypes.c_int * 64)()
        count = proc.proc_listchildpids(pid, children, ctypes.sizeof(children))
        total = 0
        # Darwin rusage_info_v2: 16-byte UUID, then 16 uint64 counters
        # followed by diskio_bytesread and diskio_byteswritten.
        for child in [pid] + children[:max(0, count)]:
            stats = (ctypes.c_uint64 * 20)()
            if child > 0 and not proc.proc_pid_rusage(child, 2, ctypes.byref(stats)):
                total += stats[18]
        return total
    except (OSError, AttributeError):
        return 0


class SplashProgress:
    # A slow but moving SSD must not pay for loading a second backend.
    # A stalled child and a hard launch ceiling are still bounded.
    def __init__(self, now):
        self.start = self.last = now
        self.high_water = 0
        self.seen = set()

    def update(self, now, phase, steps, io_bytes):
        stage = (phase, steps)
        if stage not in self.seen or io_bytes >= self.high_water + 16 * 1024**2:
            self.last = now
            self.seen.add(stage)
            self.high_water = max(self.high_water, io_bytes)
        if now - self.start >= 240:
            raise RuntimeError('Splash startup ceiling reached at 240s')
        if now - self.start >= 90 and now - self.last >= 45:
            raise RuntimeError('Splash stopped making progress during ' + phase)


def serve_record(path, pid):
    """Ignore a previous launch or a record in the middle of a rewrite."""
    try:
        record = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) and record.get("pid") == pid else {}


def wait_splash(worker, port, disconnected, get_status, publish):
    path = Path.home() / "Library/Application Support/Splash/runtime" / f"serve-{port}.json"
    start = check_at = sample_at = time.monotonic()
    progress = SplashProgress(start)
    reads = 0
    while worker.poll() is None:
        if disconnected():
            raise ConnectionAbortedError()
        now = time.monotonic()
        record = serve_record(path, worker.pid)
        phase = str(record.get("phase", "starting"))
        warmup = record.get("warmup")
        steps = warmup.get("steps_done", 0) if isinstance(warmup, dict) else 0
        if not isinstance(steps, int):
            steps = 0
        if now >= sample_at:
            reads = engine_reads(worker.pid)
            sample_at = now + 1
        info = dict(startup_phase=phase, startup_seconds=round(now - start, 1),
                    startup_read_mib=reads // 2**20, warmup_steps=steps)
        publish(info)
        if phase in ("failed", "stopped"):
            raise RuntimeError("Splash reported startup failure: " + str(record.get("kind", "unknown")))
        progress.update(now, phase, steps, reads)
        # The launcher can listen before its HTTP endpoint starts accepting requests.
        if phase == "ready" or now >= check_at:
            check_at = now + (8 if record else 1)
            if phase in ("ready", "recovering") or not record or now - start >= 85:
                try:
                    status = get_status()
                except (OSError, http.client.HTTPException, ValueError):
                    status = None
                if isinstance(status, dict) and status.get("ready") is True:
                    capacity = status.get("maximum_context_tokens")
                    if not isinstance(capacity, int) or capacity < CONTEXT_WINDOW:
                        raise RuntimeError("Splash effective context below 128K")
                    publish(dict(info, startup_phase="ready"))
                    return
        time.sleep(0.25)
    raise RuntimeError(f"Splash exited during startup with status {worker.returncode}")
