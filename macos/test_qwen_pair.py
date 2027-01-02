import json
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import Mock, patch

import qwen_pair as q
import splash_backend as splash


class StartupTest(unittest.TestCase):
    def test_slow_io_then_warmup(self):
        progress = splash.SplashProgress(0)
        for sec in range(0, 140, 5):
            progress.update(sec, "loading", 0, sec * 25 * 1024**2)
        for sec in range(140, 189):
            progress.update(sec, "warming", sec - 140, 0)
        progress.update(189, "ready", 0, 0)

    def test_repeated_states_do_not_mask_stall(self):
        progress = splash.SplashProgress(0)
        progress.update(0, "loading", 0, 0)
        progress.update(66, "warming", 0, 17 * 1024**2)
        progress.update(90, "loading", 0, 0)
        with self.assertRaisesRegex(RuntimeError, "stopped"):
            progress.update(112, "warming", 0, 17 * 1024**2)

    def test_hard_deadline(self):
        with self.assertRaisesRegex(RuntimeError, "240s"):
            splash.SplashProgress(0).update(240, "warming", 100, 0)

    def test_record_must_belong_to_worker(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "serve.json"
            for content in ("{", "null", '{"pid": 7,"phase":"failed"}'):
                path.write_text(content)
                self.assertEqual(splash.serve_record(path, 11), {})
            self.assertEqual(splash.serve_record(path, 7)["phase"], "failed")

    @patch.object(splash, "engine_reads", return_value=0)
    @patch.object(splash, "serve_record", return_value={})
    def test_disconnect_exit_and_context(self, read, io):
        worker = Mock(pid=9876, returncode=1)
        worker.poll.return_value = None
        publish = Mock()
        status = Mock(return_value={"ready": True, "maximum_context_tokens": 32768})
        with self.assertRaises(ConnectionAbortedError):
            splash.wait_splash(worker, 1234, lambda: True, status, publish)
        status.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, "below 128K"):
            splash.wait_splash(worker, 1234, lambda: False, status, publish)
        status.return_value["maximum_context_tokens"] = 131072
        splash.wait_splash(worker, 1234, lambda: False, status, publish)
        self.assertEqual(publish.call_args.args[0]["startup_phase"], "ready")
        worker.poll.return_value = 1
        with self.assertRaisesRegex(RuntimeError, "exited"):
            splash.wait_splash(worker, 1234, lambda: False, status, publish)


class PortableTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="Other Mac ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        home = patch.object(q, "HOME", self.home)
        home.start()
        self.addCleanup(home.stop)
        self.root = self.home / "New SSD 测试"
        for name in ("base", "draft", "small"):
            path = self.root / name
            path.mkdir(parents=True)
            (path / "config.json").write_text("{}")
            (path / "model.safetensors").touch()
        for name in ("install/launcher.py", "python/bin/python3", "venv/bin/python"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch(mode=0o700)
        self.argv = ["--runtime", str(self.root), "--weights", str(self.root / "base"),
                     "--draft", str(self.root / "draft"), "--mlx27", str(self.root / "small"),
                     "--python27", str(self.root / "venv/bin/python")]
        self.args = q.options(self.argv, self.home)

    def test_profile_and_command(self):
        q.validate(self.args, 48)
        self.assertEqual((self.args.memory_gib, self.args.expert_mib), (30, 17200))
        q.save_profile(self.args, self.home / "qwen-pair")
        settings = self.home / "qwen-pair/settings.json"
        self.assertEqual(settings.stat().st_mode & 0o777, 0o600)
        args = q.options([], self.home)
        self.assertEqual(args.mlx27, self.root / "small")
        self.assertEqual(args.python27, self.root / "venv/bin/python")
        cmd = splash.splash_command(args.runtime, args.weights, args.draft, 1234,
                                    args.memory_gib, args.expert_mib)
        for name, value in [("--host", "127.0.0.1"), ("--expert-memory", "17200M"),
                            ("--max-context", "128K"), ("--model-dir", str(self.root / "base")),
                            ("--draft-model", str(self.root / "draft"))]:
            self.assertEqual(cmd[cmd.index(name) + 1], value)
        self.assertIsNone(q.options(["--only35"], self.home).mlx27)

    def test_other_ram_and_missing_shard(self):
        q.validate(self.args, 32)
        self.assertLess(self.args.expert_mib, 17200)
        with self.assertRaises(ValueError):
            q.validate(self.args, 24)
        (self.args.weights / "model.safetensors.index.json").write_text(
            json.dumps({"weight_map": {"x": "missing.safetensors"}}))
        with self.assertRaisesRegex(ValueError, "weight"):
            q.validate(self.args, 48)

    def test_busy_switch_waits_and_releases(self):
        pair = q.Pair(self.args)
        previous = pair.worker = Mock()
        previous.poll.return_value = None
        pair.model, pair.engine = q.Q4, "splash"
        started = threading.Event()

        def start27(cancelled):
            previous.wait.assert_called_once()
            started.set()

        def switch():
            with pair.acquire(q.Q38, lambda: False):
                pass

        with patch.object(q, "get_json", return_value={"models": []}), \
                patch.object(pair, "start_mlx", side_effect=start27), ThreadPoolExecutor(1) as pool:
            with pair.acquire(q.Q4, lambda: False):
                pending = pool.submit(switch)
                self.assertFalse(started.wait(.2))
                previous.terminate.assert_not_called()
                self.assertTrue(pair.health(q.Q4)["busy"])
            pending.result(timeout=3)
        previous.terminate.assert_called_once()
        self.assertTrue(started.is_set())
        pair.stop()

    def test_cross_service_lease_and_abort(self):
        owner, guest = q.Pair(self.args), q.Pair(self.args)
        self.addCleanup(owner.stop)
        self.addCleanup(guest.stop)
        owner.reserve(lambda: False)
        with self.assertRaises(ConnectionAbortedError):
            guest.ensure(q.Q4, Mock(side_effect=[False, True]))
        self.assertIsNone(guest.lease)
        owner.stop()
        guest.reserve(lambda: False)
        self.assertIsNotNone(guest.lease)

    def test_no_fallback_on_cancel_or_without_opt_in(self):
        pair = q.Pair(self.args)
        with patch.object(pair, "launch"), patch.object(pair, "start_mlx") as mlx, \
                patch.object(q, "wait_splash", side_effect=RuntimeError("test")):
            with self.assertRaises(RuntimeError):
                pair.start35(lambda: False)
            mlx.assert_not_called()
            pair.args.fallback35 = self.root / "base"
            with patch.object(q, "wait_splash", side_effect=ConnectionAbortedError):
                with self.assertRaises(ConnectionAbortedError):
                    pair.start35(lambda: True)
            mlx.assert_not_called()
            pair.start35(lambda: False)
            mlx.assert_called_once()

    def test_standalone_35_releases_only_to_recognized_peer(self):
        self.args.mlx27 = None
        pair = q.Pair(self.args)
        pair.last = time.monotonic()
        pair.worker = Mock()
        pair.worker.poll.return_value = None
        with patch.object(q, "get_json", return_value=dict(service="unrelated", busy=True)) as query:
            pair.expire()
            pair.worker.terminate.assert_not_called()
            query.return_value = dict(service=q.SERVICES[q.Q38], busy=True)
            pair.expire()
            self.assertIsNone(pair.worker)

    def test_streaming_http_for_both_models(self):
        calls = []

        class Engine(q.BaseHTTPRequestHandler):
            def do_POST(self):
                calls.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(b": prefill 1024\n\ndata: [DONE]\n\n")

            def log_message(self, *args):
                pass

        pair = q.Pair(self.args)
        with q.ThreadingHTTPServer((q.HOST, 0), Engine) as backend, \
                q.ThreadingHTTPServer((q.HOST, 0), q.Handler) as server:
            server.pair = pair
            for httpd in (backend, server):
                threading.Thread(target=httpd.serve_forever, daemon=True).start()
            try:
                for model, engine in [(q.Q4, "splash"), (q.Q38, "mlx27")]:
                    server.model = pair.model = model
                    pair.engine = engine
                    pair.worker = Mock()
                    pair.worker.poll.return_value = None
                    with patch.dict(q.PORTS, {model: backend.server_port - 1}):
                        conn = HTTPConnection(q.HOST, server.server_port, timeout=4)
                        conn.request("POST", "/v1/chat/completions", json.dumps(dict(
                            model=model, messages=[dict(role="user", content="test")], stream=True)))
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, 200)
                            self.assertEqual(response.read(), b": prefill 1024\n\ndata: [DONE]\n\n")
                        conn.close()
                self.assertEqual([item["model"] for item in calls], [q.SPLASH_ID, "default_model"])
            finally:
                backend.shutdown()
                server.shutdown()

    def test_loopback_model_and_origin(self):
        pair = q.Pair(self.args)
        with q.ThreadingHTTPServer((q.HOST, 0), q.Handler) as server:
            server.pair, server.model = pair, q.Q4
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                health = q.get_json(server.server_port, "/health")
                self.assertEqual(health["model"], q.Q4)
                self.assertFalse(health["worker_loaded"])
                self.assertEqual(q.get_json(server.server_port, "/v1/models")["data"][0]["id"], q.Q4)
                for headers, expected in [({"Origin": "https://example.test"}, 403), ({}, 400)]:
                    conn = HTTPConnection(q.HOST, server.server_port, timeout=3)
                    conn.request("POST", "/v1/chat/completions",
                                 json.dumps(dict(model=q.Q38, messages=[])), headers)
                    with conn.getresponse() as response:
                        self.assertEqual(response.status, expected)
                    conn.close()
                self.assertIsNone(pair.worker)
            finally:
                server.shutdown()


if __name__ == "__main__":
    unittest.main()
