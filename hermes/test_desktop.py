"""Offline tests with fake launch tickets and no access to a real Chrome profile."""
from pathlib import Path
import json
import os
import runpy
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
import sys

HERE = Path(__file__).resolve().parent


class Desktop(unittest.TestCase):
    def test_config_and_reinstall(self):
        yaml = SimpleNamespace(safe_load=json.loads, safe_dump=lambda v, **kw: json.dumps(v))
        with patch.dict(sys.modules, hermes_yaml=yaml), tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            chrome = home / "Chrome.exe"
            chrome.touch()
            config = runpy.run_path(str(HERE / "configure.py"))
            (home / "SOUL.md").write_text("existing", encoding="utf-8")
            (home / "config.yaml").write_text('{"approvals":{"mode":"manual"}}', encoding="utf-8")
            first = config["configure"](home, home, chrome)
            key = (home / "strata.key").read_bytes()
            self.assertEqual(first, config["configure"](home, home, chrome))
            self.assertEqual(key, (home / "strata.key").read_bytes())
            self.assertNotIn(key, (home / "config.yaml").read_bytes())
            self.assertEqual(first["approvals"]["mode"], "manual")
            self.assertEqual((home / "SOUL.md").read_text(), "existing")
            self.assertEqual(first["model"]["context_length"], 131072)
            self.assertEqual(first["model"]["default"], config["FLASH"])
            self.assertEqual(first["providers"]["strata"]["models"], [config["FLASH"], config["COMPACT"]])
            self.assertTrue({"browser", "computer_use", "terminal"} <= set(first["toolsets"]))
            (home / "dist").mkdir()
            (home / "dist/index.html").write_text('<html lang="en"><head></head></html>')
            config["localize"](home / "dist", home / "web-zh")
            index = (home / "web-zh/index.html").read_text(encoding="utf-8")
            self.assertIn("hermes-locale','zh", index)
            self.assertIn("/chat", index)

    def test_chrome_handoff(self):
        for status in (0, 21, 1):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as temp:
                home = Path(temp)
                folder = home / "desktop-login"
                folder.mkdir()
                state = home / "Google/Chrome/User Data/Local State"
                state.parent.mkdir(parents=True)
                state.write_text('{"profile":{"last_used":"Profile 4"}}')
                launcher = SimpleNamespace(_LAUNCH_PAGE='<a href="{url}">Open</a>')
                hr = SimpleNamespace(dial_host=lambda _: "127.0.0.1", probe_owner=lambda _: {"servesSpa": True})

                def attach(record, origin, *args, **kwargs):
                    launcher._open_privately(home, origin + "/webapp/launch#ticket=dummy-test")

                def chrome(argv, **kwargs):
                    self.assertEqual(argv, ["chrome.exe", "--profile-directory=Profile 4",
                                           "--new-tab", (folder / "open.html").as_uri()])
                    self.assertIn("dummy-test", (folder / "open.html").read_text())
                    return SimpleNamespace(poll=lambda: status, returncode=status)

                dashboard = SimpleNamespace(_host_backend_attachment=lambda: SimpleNamespace(port=9126),
                                            _open_attached_dashboard=attach)
                modules = {"gateway": SimpleNamespace(host_rendezvous=hr),
                           "hermes_cli": SimpleNamespace(main_dashboard=dashboard, webapp_launcher=launcher)}
                script = str(HERE / "desktop.py")
                with (patch.dict(os.environ, HERMES_HOME=temp, LOCALAPPDATA=temp),
                      patch.dict(sys.modules, modules), patch.object(sys, "path", sys.path.copy()),
                      patch.object(sys, "argv", [script, str(folder), "chrome.exe"]),
                      patch("time.sleep"), patch("subprocess.Popen", side_effect=chrome) as start):
                    if status == 1:
                        with self.assertRaises(RuntimeError):
                            runpy.run_path(script)
                    else:
                        runpy.run_path(script)
                    start.assert_called_once()
                page = (folder / "open.html").read_text(encoding="utf-8")
                self.assertNotIn("dummy-test", page)
                self.assertIn("hermes-wait", page)


if __name__ == "__main__":
    unittest.main()
