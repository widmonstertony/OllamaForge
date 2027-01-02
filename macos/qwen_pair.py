"""Opt-in loopback Qwen services for Apple Silicon. Only one engine owns RAM."""

import argparse
import contextlib
import fcntl
import http.client
import json
import os
import platform
import resource
import select
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from splash_backend import CONTEXT_WINDOW, splash_command, wait_splash

HERE = Path(__file__).resolve().parent
HOME = Path.home() / "Library/Application Support/OllamaForge"
STATE = HOME / "qwen-pair"
HOST = "127.0.0.1"
Q4 = "qwen4-35b-a3b-4bit-abliterated"
Q38 = "huihui-qwen3.8-27b-abliterated-mlx-kv4-128k"
SPLASH_ID = "local/qwen4-35b-abliterated"
PORTS = {Q4: 3081, Q38: 3091}
SERVICES = {Q4: "ollamaforge-qwen4", Q38: "ollamaforge-mlx-kv4"}


def absolute(value):
    # A venv's python is usually a symlink. Resolving it would lose the venv.
    return Path(value).expanduser().absolute()


def read_config(path):
    if not path.is_file():
        return {}
    data = json.loads(path.read_text())
    if not isinstance(data, dict):
        raise ValueError(f"Invalid configuration in {path.name}")
    return data


def options(argv, home=HOME):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=absolute, help="Splash release directory")
    parser.add_argument("--weights", type=absolute, help="Qwen4 35B MLX checkpoint")
    parser.add_argument("--draft", type=absolute, help="matching local DFlash2 directory")
    parser.add_argument("--memory-gib", type=int, help="Splash memory ceiling")
    parser.add_argument("--expert-mib", type=int, help="streamed expert memory budget")
    parser.add_argument("--mlx27", type=absolute, help="optional Qwen3.8 27B MLX checkpoint")
    parser.add_argument("--python27", type=absolute, help="interpreter with mlx-lm")
    parser.add_argument("--fallback35", type=absolute, help="optional MLX-VLM fallback checkpoint")
    parser.add_argument("--python35", type=absolute, help="interpreter with mlx-vlm")
    parser.add_argument("--only35", action="store_true", help="leave port 3091 untouched")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="validate paths without binding or loading")
    mode.add_argument("--save", action="store_true", help="save a per-user profile and exit")
    args = parser.parse_args(argv)
    q4, kv = home / "qwen4", home / "mlx-kv4"
    saved = read_config(home / "qwen-pair/settings.json")
    legacy = read_config(q4 / "splash-backend.json") if not saved and not args.runtime else {}
    defaults = dict(runtime=legacy.get("runtime"), draft=legacy.get("draft"),
                    weights=q4 / "Qwen4-35B-A3B-MLX-4bit-Abliterated",
                    python27=kv / "mlx-long-context-venv/bin/python",
                    python35=q4 / "venv/bin/python")
    if not saved and not args.runtime and (kv / "huihui-qwen38/mlx/config.json").is_file():
        defaults["mlx27"] = kv / "huihui-qwen38/mlx"
    for key in ("runtime", "weights", "draft", "mlx27", "python27", "fallback35", "python35"):
        value = getattr(args, key) or saved.get(key, defaults.get(key))
        setattr(args, key, absolute(value) if value else None)
    if args.only35:
        args.mlx27 = None
    for key in ("memory_gib", "expert_mib"):
        if getattr(args, key) is None:
            setattr(args, key, saved.get(key))
    return args


def check_checkpoint(path, name):
    if not path or not (path / "config.json").is_file():
        raise ValueError(f"Missing {name} config.json")
    index = path / "model.safetensors.index.json"
    files = (set(read_config(index).get("weight_map", {}).values())
             if index.is_file() else {"model.safetensors"})
    if not files or any(not (path / part).is_file() for part in files):
        raise ValueError(f"Missing {name} weight files")


def validate(args, ram):
    if not args.runtime or not (args.runtime / "install/launcher.py").is_file():
        raise ValueError("Set --runtime to a Splash release with install/launcher.py")
    interpreters = [args.runtime / "python/bin/python3"]
    check_checkpoint(args.weights, "Qwen4")
    check_checkpoint(args.draft, "DFlash2")
    if args.mlx27:
        check_checkpoint(args.mlx27, "Qwen3.8")
        interpreters.append(args.python27)
    if args.fallback35:
        check_checkpoint(args.fallback35, "Qwen4 MLX fallback")
        interpreters.append(args.python35)
    if any(not p or not p.is_file() or not os.access(p, os.X_OK) for p in interpreters):
        raise ValueError("Missing executable Python in Splash or the selected MLX environment")
    if any(v is not None and type(v) is not int for v in (args.memory_gib, args.expert_mib)):
        raise ValueError("Memory budgets must be whole numbers")
    if args.memory_gib is None:
        args.memory_gib = min(30, max(16, ram - 10))
    if args.expert_mib is None:
        args.expert_mib = min(17200, (args.memory_gib - 12) * 1024)
    if not 16 <= args.memory_gib <= ram - 6:
        raise ValueError("Check --memory-gib and leave at least 6 GiB for macOS")
    if not 0 < args.expert_mib < args.memory_gib * 1024:
        raise ValueError("Check --expert-mib against the Splash memory ceiling")


def save_profile(args, state=STATE):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    fields = ("runtime", "weights", "draft", "mlx27", "python27", "fallback35", "python35",
              "memory_gib", "expert_mib")
    data = {key: getattr(args, key) for key in fields}
    with tempfile.NamedTemporaryFile(mode="w", dir=state, delete=False) as out:
        json.dump(data, out, default=str, indent=2)
    os.replace(out.name, state / "settings.json")


def get_json(port, path):
    connection = http.client.HTTPConnection(HOST, port, timeout=2)
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        return json.load(response) if response.status == 200 else None
    finally:
        connection.close()


def disconnected(peer):
    try:
        return bool(select.select([peer], [], [], 0)[0]) and not peer.recv(1, socket.MSG_PEEK)
    except (ValueError, OSError):
        return True


def free_port(port):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((HOST, port))


class Pair:
    def __init__(self, args):
        self.args = args
        self.slot = threading.Lock()
        self.lease = None
        self.closing = threading.Event()
        self.busy = {model: threading.Lock() for model in PORTS}
        self.admission = threading.BoundedSemaphore(4)
        self.worker = self.model = self.engine = None
        self.progress = {}
        self.last = self.retry_at = 0

    def health(self, model):
        worker = self.worker
        loaded = self.model == model and worker is not None and worker.poll() is None
        return dict(service=SERVICES[model], model=model, context_window=CONTEXT_WINDOW,
                    busy=self.busy[model].locked(), worker_loaded=loaded,
                    engine=self.engine if loaded else None,
                    **(self.progress if self.model == model else {}))

    def publish(self, info):
        self.progress = info

    def stop(self, *, release=True):
        worker = self.worker
        if worker and worker.poll() is None:
            worker.terminate()
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()
        self.worker = self.model = self.engine = None
        self.progress = {}

        if release and self.lease:
            self.lease.close()
            self.lease = None

    def reserve(self, cancelled):
        # Coordinate with existing split services on Macs running only the 35B profile.
        fd = os.open(HOME / ".local-model-ram.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        self.lease = os.fdopen(fd, "r+b")
        deadline = time.monotonic() + 600
        while not cancelled():
            try:
                fcntl.flock(self.lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Another worker still owns unified memory")
                time.sleep(0.25)
        raise ConnectionAbortedError()

    def expire(self):
        if self.slot.acquire(blocking=False):
            try:
                idle = {"splash": 240, "mlx27": 1800}.get(self.engine, 120)
                if not self.worker:
                    return
                if self.worker.poll() is not None or time.monotonic() - self.last >= idle:
                    self.stop()
                elif not self.args.mlx27:
                    # A separately installed 27B adapter can request the same lease.
                    with contextlib.suppress(OSError, ValueError, http.client.HTTPException):
                        peer = get_json(PORTS[Q38], "/health")
                        if isinstance(peer, dict) and peer.get("service") == SERVICES[Q38] and peer.get("busy"):
                            self.stop()
            finally:
                self.slot.release()

    def launch(self, command, env, name):
        free_port(PORTS[self.model] + 1)
        with (STATE / f"{name}.log").open("a") as log:
            self.worker = subprocess.Popen(command, env={**os.environ, **env},
                                           stdout=log, stderr=subprocess.STDOUT)

    def start35(self, cancelled):
        args = self.args
        if not args.fallback35 or time.monotonic() >= self.retry_at:
            command = splash_command(args.runtime, args.weights, args.draft, PORTS[Q4] + 1,
                                     args.memory_gib, args.expert_mib)
            try:
                self.launch(command, {"SPLASH_DATA_DIR": str(STATE / "splash-data")}, "splash")
                wait_splash(self.worker, PORTS[Q4] + 1, cancelled,
                            lambda: get_json(PORTS[Q4] + 1, "/status"), self.publish)
                self.engine = "splash"
                return
            except ConnectionAbortedError:
                raise
            except (OSError, RuntimeError) as error:
                print("Splash startup failed", self.progress, error, file=sys.stderr, flush=True)
                if not args.fallback35:
                    raise
                self.stop(release=False)
                self.model = Q4
                self.retry_at = time.monotonic() + 300
        if cancelled():
            raise ConnectionAbortedError()
        self.start_mlx(cancelled)

    def start_mlx(self, cancelled):
        alt = self.model == Q38
        port = PORTS[self.model] + 1
        self.publish(dict(startup_phase="loading_mlx", splash_fallback=not alt))
        env = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1"}
        if alt:
            command = [str(self.args.python27), "-u", str(HERE.parent / "deepseek-mlx-stream-progress.py"),
                       str(HERE / "mlx-kv4-worker.py"), str(port), str(self.args.mlx27)]
        else:
            command = [str(self.args.python35), "-um", "mlx_vlm.server", "--host", HOST,
                       "--port", str(port), "--model", str(self.args.fallback35),
                       "--max-num-seqs", "1", "--prefill-step-size", "512",
                       "--max-kv-size", str(CONTEXT_WINDOW)]
            env.update(APC_ENABLED="1", APC_DISK_ENABLED="0", APC_MEMORY_MAX_GB="2.25",
                       APC_MEMORY_RESERVE_GB="1", APC_CHECKPOINT_ENTRIES="1",
                       APC_CHECKPOINT_GUARD_TOKENS="512", APC_NUM_BLOCKS="0")
        self.launch(command, env, "mlx27" if alt else "mlx35")
        deadline = time.monotonic() + 180
        while self.worker.poll() is None and time.monotonic() < deadline:
            if cancelled():
                raise ConnectionAbortedError()
            try:
                state = get_json(port, "/health") or {}
                ready = state.get("status") == "ok" if alt else state.get("model_ready")
                if ready:
                    self.engine = "mlx27" if alt else "mlx"
                    self.publish(dict(startup_phase="ready", splash_fallback=not alt))
                    return
            except (OSError, ValueError, http.client.HTTPException):
                pass
            time.sleep(0.5)
        raise RuntimeError("MLX startup failed")

    def ensure(self, model, cancelled):
        if self.model == model and self.worker and self.worker.poll() is None and self.engine:
            return
        self.stop()
        self.model = model
        self.publish(dict(startup_phase="waiting_for_memory"))
        try:
            self.reserve(cancelled)
            deadline = time.monotonic() + 360
            while time.monotonic() < deadline:
                if cancelled():
                    raise ConnectionAbortedError()
                try:
                    ollama = get_json(11434, "/api/ps")
                except ConnectionRefusedError:
                    break
                if isinstance(ollama, dict) and ollama.get("models") == []:
                    break
                time.sleep(2)
            else:
                raise RuntimeError("Ollama still holds unified memory")
            if model == Q4:
                self.start35(cancelled)
            else:
                self.start_mlx(cancelled)
        except BaseException:
            self.stop()
            raise

    @contextlib.contextmanager
    def acquire(self, model, cancelled):
        deadline = time.monotonic() + 600
        with contextlib.ExitStack() as held:
            for lock in (self.busy[model], self.slot):
                while not lock.acquire(timeout=0.25):
                    if cancelled():
                        raise ConnectionAbortedError()
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Local model queue timed out")
                held.callback(lock.release)
            if cancelled():
                raise ConnectionAbortedError()
            self.ensure(model, cancelled)
            try:
                yield
            finally:
                self.last = time.monotonic()


def watch_peer(peer, upstream, done):
    while not done.wait(0.25):
        if disconnected(peer):
            with contextlib.suppress(OSError):
                upstream.shutdown(socket.SHUT_RDWR)
            return


class Handler(BaseHTTPRequestHandler):
    def log_request(self, *args):
        # No prompts, query strings or health polling in the adapter log.
        pass

    def send_json(self, status, body):
        encoded = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        model = self.server.model
        if self.path == "/health":
            self.send_json(200, self.server.pair.health(model))
        elif self.path == "/v1/models":
            modalities = ["text", "image"] if model == Q4 else ["text"]
            self.send_json(200, {"object": "list", "data": [
                dict(id=model, object="model", input_modalities=modalities)]})
        else:
            self.send_json(404, {"error": "Unknown endpoint"})

    def do_POST(self):
        pair, model = self.server.pair, self.server.model
        if self.path != "/v1/chat/completions" and not (model == Q4 and self.path == "/v1/responses"):
            return self.send_json(404, {"error": "Unknown endpoint"})
        if self.headers.get("Origin"):
            return self.send_json(403, {"error": "Local clients only"})
        if not pair.admission.acquire(blocking=False):
            return self.send_json(429, {"error": "Local model queue full"})
        try:
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 4 * 1024**2:
                    raise ValueError("Invalid request size")
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict) or body.get("model") != model:
                    raise ValueError("Unknown local model")
                if self.path == "/v1/responses":
                    if not isinstance(body.get("input"), (list, str)):
                        raise ValueError("Missing input")
                elif not isinstance(body.get("messages"), list):
                    raise ValueError("Missing messages")
                elif model == Q38 and any(
                    isinstance(part, dict) and part.get("type") in ("image_url", "input_image")
                    for msg in body["messages"] if isinstance(msg, dict) and isinstance(msg.get("content"), list)
                    for part in msg["content"]
                ):
                    raise ValueError("Use the Qwen4 model for images")
            except (ValueError, RecursionError):
                return self.send_json(400, {"error": "Check model, input and request size"})
            self.started = False
            try:
                with pair.acquire(model, lambda: pair.closing.is_set() or disconnected(self.connection)):
                    self.forward(body, pair, model)
            except (OSError, RuntimeError, ValueError, http.client.HTTPException) as error:
                if not disconnected(self.connection) and not self.started:
                    print("Inference unavailable", type(error).__name__, file=sys.stderr)
                    self.send_json(503, {"error": "Local inference unavailable. Check the model service log."})
        finally:
            pair.admission.release()

    def forward(self, body, pair, model):
        if model == Q4:
            body["model"] = SPLASH_ID if pair.engine == "splash" else str(pair.args.fallback35)
            if self.path == "/v1/responses":
                body.setdefault("reasoning", {"effort": "none"})
            else:
                body.setdefault("reasoning_effort", "none")
        else:
            body["model"] = "default_model"
        conn = http.client.HTTPConnection(HOST, PORTS[model] + 1, timeout=2400)
        done = threading.Event()
        monitor = None
        try:
            conn.request("POST", self.path, json.dumps(body), {"Content-Type": "application/json"})
            monitor = threading.Thread(target=watch_peer, args=(self.connection, conn.sock, done), daemon=True)
            monitor.start()
            with conn.getresponse() as reply:
                self.started = True
                self.send_response(reply.status)
                self.send_header("Content-Type", reply.getheader("Content-Type", "application/json"))
                self.end_headers()
                while chunk := reply.read1(16384):
                    self.wfile.write(chunk)
                    self.wfile.flush()
        finally:
            done.set()
            if monitor:
                monitor.join()
            conn.close()


def serve(args):
    pair = Pair(args)
    with contextlib.ExitStack() as stack:
        servers = []
        for model in ([Q4, Q38] if args.mlx27 else [Q4]):
            port = PORTS[model]
            free_port(port + 1)
            server = stack.enter_context(ThreadingHTTPServer((HOST, port), Handler))
            server.pair, server.model = pair, model
            servers.append(server)
        for server in servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            stack.callback(server.shutdown)
            print(f"{server.model} on http://{HOST}:{server.server_port}/v1", flush=True)
        try:
            while True:
                time.sleep(0.5)
                pair.expire()
        finally:
            pair.closing.set()
            # Closing the engine also wakes a handler blocked on an upstream read.
            while not pair.slot.acquire(timeout=0.25):
                worker = pair.worker
                if worker and worker.poll() is None:
                    worker.terminate()
            try:
                pair.stop()
            finally:
                pair.slot.release()


def main():
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise SystemExit("Run natively on an Apple Silicon Mac")
    os.umask(0o077)
    args = options(sys.argv[1:])
    ram = int(subprocess.check_output(["/usr/sbin/sysctl", "-n", "hw.memsize"])) // 2**30
    validate(args, ram)
    print(f"Qwen4 128K   Splash {args.memory_gib} GiB   experts {args.expert_mib} MiB"
          f"   27B {'enabled' if args.mlx27 else 'off'}   fallback {'enabled' if args.fallback35 else 'off'}")
    if args.check:
        return
    if args.save:
        save_profile(args)
        print("Saved private settings in Application Support")
        return
    STATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if soft < 1024:
        resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, 1024) if hard != resource.RLIM_INFINITY else 1024, hard))
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    serve(args)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error))
