"""Prepare a private Strata Terminal tree. Never modify the installed distribution."""
import hashlib
from pathlib import Path
import shutil
import sys
import tempfile


def prepare(source, cache):
    # The CLI starts its managed host and API with cwd set to the Terminal root.
    # Keep the original interpreter, native engines, profiles and model store.
    server = (source / "serve/server.py").read_text(encoding="utf-8")
    telemetry = (source / "serve/telemetry.py").read_text(encoding="utf-8")
    params_path = Path("strata_cli/launch/params.py")
    params = (source / params_path).read_text(encoding="utf-8") if (source / params_path).is_file() else ""
    hook = "            self.telemetry = Telemetry(extra="
    probe = "        if self.gpu.ok():\n            reads = [(i, g.read()) for i, g in self.gpus]"
    if (server.count(hook) != 1 or telemetry.count(probe) != 1
            or "    def loaded(self)" not in server or "    def sample(self)" not in telemetry):
        raise ValueError("unrecognized Strata sampler")

    digest = hashlib.sha256(Path(__file__).read_bytes())
    for value in (str(source), server, telemetry, params):
        digest.update(value.encode())
    target = cache / digest.hexdigest()[:20]
    if target.is_dir():
        return target

    # Only gate the monitor, not VRAM admission, inference or the unload timer.
    # The service state check must not wake the GPU itself.
    # Newer Control uses a fair queue with the same locked() probe.
    if "self.fifo = threading.Lock()" not in server:
        fifo = source / "serve/fifo_lock.py"
        if ("self.fifo = FifoLock()" not in server or "from serve.fifo_lock import FifoLock" not in server
                or not fifo.is_file() or "def locked(self)" not in fifo.read_text(encoding="utf-8")):
            raise ValueError("unrecognized Strata request lock")
    for marker in ("self.status_lock = threading.Lock()",
                   "self.live_reqs", "self.last_request_at"):
        if marker not in server:
            raise ValueError("unrecognized Strata request state")
    server = server.replace(hook, """            class StandbyTelemetry(Telemetry):
                def gpu_active(sampler):
                    with self.status_lock:
                        if self.status.get("busy") or self.status.get("queued") or self.live_reqs:
                            return True
                        last = self.last_request_at
                    # Serial cold starts hold the admission lock before busy is set.
                    if self.fifo.locked() and self.loaded():
                        return True
                    # Catch short requests that finish between two samples.
                    return bool(last and 0 <= time.time() - last < 3 and self.loaded())

            self.telemetry = StandbyTelemetry(extra=""")
    telemetry = telemetry.replace(probe, probe.replace(
        "if self.gpu.ok()", 'if getattr(self, "gpu_active", lambda: True)() and self.gpu.ok()'))
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        stage = Path(temp) / "terminal"
        shutil.copytree(source, stage, ignore=shutil.ignore_patterns(
            "python", ".venv", ".git", "__pycache__", "*.pyc", "models", "*.gguf"))
        # Terminal 0.1.101 drops --set flags omitted from the engine help unless
        # explicitly probed. Ask its own parser about these two flags, keeping
        # the normal rejection path for engines that don't support them.
        probe_call = "return tuning.engine_flag_inventory(Path(engine), wanted=wanted)"
        if params.count(probe_call) == 1:
            patched = params.replace(probe_call,
                'return tuning.engine_flag_inventory(Path(engine), '
                'wanted=set(wanted) | {"--resident-budget-gib", "--ram-keep-gib"})')
            compile(patched, str(params_path), "exec")
            (stage / params_path).write_text(patched, encoding="utf-8")
        for name, code in (("server", server), ("telemetry", telemetry)):
            path = stage / "serve" / (name + ".py")
            compile(code, str(path), "exec")
            path.write_text(code, encoding="utf-8")
        try:
            stage.rename(target)
        except FileExistsError:  # another cold start published the same tree
            if not target.is_dir():
                raise
    return target


if __name__ == "__main__":
    print(prepare(Path(sys.argv[1]), Path(sys.argv[2])).name)
