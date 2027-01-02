"""Exercise the private launcher against a minimal, instrumented Terminal."""
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock

prepare = runpy.run_path(str(Path(__file__).parents[1] / "windows" / "strata-standby.py"))["prepare"]

SERVER = """import time
import threading

class Service:
    def __init__(self):
        self.status_lock = threading.Lock()
        self.fifo = threading.Lock()
        self.live_reqs = {}
        self.status = {}
        self.last_request_at = None

    def loaded(self):
        return self.running

    def start_telemetry(self):
        if not hasattr(self, 'telemetry'):
            self.telemetry = Telemetry(extra=None)
"""
TELEMETRY = """class Telemetry:
    def __init__(self, extra):
        pass

    def sample(self):
        reads = []
        if self.gpu.ok():
            reads = [(i, g.read()) for i, g in self.gpus]
        return reads
"""


class StandbyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.source, self.cache = root / "Terminal 版本", root / "cache"
        self.serve = self.source / "serve"
        self.serve.mkdir(parents=True)
        (self.serve / "server.py").write_text(SERVER, encoding="utf-8")
        (self.serve / "telemetry.py").write_text(TELEMETRY, encoding="utf-8")

    def test_active_standby_reload(self):
        (self.source / "python").mkdir()
        (self.source / "weights.gguf").touch()
        dest = prepare(self.source, self.cache)
        self.assertEqual(dest, prepare(self.source, self.cache))
        self.assertFalse((dest / "python").exists())
        self.assertFalse((dest / "weights.gguf").exists())
        self.assertEqual((self.serve / "server.py").read_text(), SERVER)
        self.assertEqual((self.serve / "telemetry.py").read_text(), TELEMETRY)
        module = runpy.run_path(str(dest / "serve/telemetry.py"))
        service = runpy.run_path(str(dest / "serve/server.py"), init_globals=module)["Service"]()
        service.start_telemetry()
        sampler = service.telemetry
        primary, other = Mock(), Mock()
        sampler.gpu, sampler.gpus = primary, [(0, primary), (1, other)]
        def check(active):
            primary.reset_mock()
            other.reset_mock()
            self.assertEqual(len(sampler.sample()), 2 if active else 0)
            self.assertEqual(primary.ok.call_count, int(active))
            for gpu in (primary, other):
                self.assertEqual(gpu.read.call_count, int(active))

        service.running = True
        check(False)  # resident but idle
        for state in ({"busy": True}, {"queued": 1}):
            service.status = state
            check(True)
        service.status = {}
        service.live_reqs[1] = True
        check(True)
        service.live_reqs.clear()
        with service.fifo:
            check(True)
        service.last_request_at = 1
        check(False)
        service.running = False
        check(False)
        service.running = True
        service.status = {"busy": True}
        check(True)

    def test_budget_probe_uses_engine_inventory_and_keeps_unknown_flags_out(self):
        relative = Path("strata_cli/launch/params.py")
        src = self.source / relative
        src.parent.mkdir(parents=True)
        original = """from pathlib import Path
def flag_list(engine):
    wanted = {"--existing"}
    return tuning.engine_flag_inventory(Path(engine), wanted=wanted)
"""
        src.write_text(original, encoding="utf-8")
        dest = prepare(self.source, self.cache)
        tuning = Mock()
        tuning.engine_flag_inventory.return_value = ["--existing", "--resident-budget-gib"]
        module = runpy.run_path(str(dest / relative), init_globals={"tuning": tuning})
        self.assertEqual(module["flag_list"]("engine"), ["--existing", "--resident-budget-gib"])
        tuning.engine_flag_inventory.assert_called_once_with(
            Path("engine"), wanted={"--existing", "--resident-budget-gib", "--ram-keep-gib"})
        self.assertEqual(src.read_text(encoding="utf-8"), original)
        src.write_text("# different upstream parser\n", encoding="utf-8")
        updated = prepare(self.source, self.cache)
        self.assertNotEqual(updated, dest)
        self.assertEqual((updated / relative).read_bytes(), src.read_bytes())

    def test_fair_queue_requires_locked_probe(self):
        file = self.serve / "server.py"
        file.write_text("from serve.fifo_lock import FifoLock\n" + SERVER.replace(
            "self.fifo = threading.Lock()", "self.fifo = FifoLock()"), encoding="utf-8")
        lock = self.serve / "fifo_lock.py"
        lock.write_text("class FifoLock:\n    pass\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "request lock"):
            prepare(self.source, self.cache)
        lock.write_text("class FifoLock:\n    def locked(self): return False\n", encoding="utf-8")
        dest = prepare(self.source, self.cache)
        self.assertIn("StandbyTelemetry", (dest / "serve/server.py").read_text(encoding="utf-8"))

    def test_version_change_and_unrecognized_source(self):
        first = prepare(self.source, self.cache)
        file = self.serve / "server.py"
        file.write_text(SERVER + "\n# upstream change", encoding="utf-8")
        self.assertNotEqual(prepare(self.source, self.cache), first)
        file.write_text("class Service: pass", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "unrecognized"):
            prepare(self.source, self.cache)
        self.assertEqual(file.read_text(), "class Service: pass")


if __name__ == "__main__":
    unittest.main()
