"""Attach to the pinned Hermes dashboard using its own one-use browser flow."""
import html
import json
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import time
from urllib.parse import urlsplit

sys.path.insert(0, str(Path.cwd()))
from gateway import host_rendezvous as hr
from hermes_cli import main_dashboard, webapp_launcher

ORIGIN = "http://127.0.0.1:9126"
home = Path(os.environ["HERMES_HOME"]).resolve()
folder = Path(sys.argv[1])
opened = False
landing = folder / "open.html"
waiting = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><title>Hermes + Strata</title>
<style>body{font:18px system-ui;max-width:34em;margin:15vh auto;line-height:1.8;color:#29323a}</style>
<h1>Hermes + Strata</h1><p>双击桌面上的「Hermes + Strata」。此页会在一分钟内自动检测本次登录。</p>
<p>如果等待超过一分钟，请刷新这个标签页。</p>
<script>const k='hermes-wait';const now=Date.now();
if(performance.getEntriesByType('navigation')[0]?.type!=='reload'||!sessionStorage[k])sessionStorage[k]=now;
if(now-Number(sessionStorage[k])<60000)setTimeout(()=>location.reload(),1200);
else sessionStorage.removeItem(k)</script></html>"""


def publish(contents):
    with tempfile.NamedTemporaryFile(mode="w", dir=folder, delete=False,
                                     suffix=".html", encoding="utf-8") as page:
        page.write(contents)
    os.replace(page.name, landing)


def chrome_profile():
    state = Path(os.environ["LOCALAPPDATA"]) / "Google/Chrome/User Data/Local State"
    try:
        name = json.loads(state.read_text(encoding="utf-8"))["profile"]["last_used"]
        if isinstance(name, str) and (name == "Default" or
                                       (name.startswith("Profile ") and name[8:].isdigit())):
            return [f"--profile-directory={name}"]
    except (OSError, KeyError, ValueError, TypeError):
        pass
    return []


def open_private(target, url):
    # Windows verifies the user-only NTFS directory before every launch.
    # Only the file path is passed to the browser. Never log the link.
    global opened
    parts = urlsplit(url)
    if (target.resolve() != home or folder.resolve().parent != home
            or parts.scheme != "http" or parts.netloc != "127.0.0.1:9126"
            or parts.path != "/webapp/launch" or not parts.fragment):
        raise RuntimeError("Unexpected Hermes launch destination")
    publish(webapp_launcher._LAUNCH_PAGE.format(url=html.escape(url, quote=True)))
    try:
        chrome = subprocess.Popen(
            [sys.argv[2], *chrome_profile(), "--new-tab",
            landing.as_uri()], cwd=home, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True)
        time.sleep(2)
        if chrome.poll() == 21:
            print("Chrome profile busy. Open the local desktop-login/open.html in the existing window.")
        elif chrome.returncode not in (None, 0):
            raise RuntimeError(f"Hermes Chrome exited with status {chrome.returncode}")
        opened = True
        time.sleep(23 if chrome.returncode == 21 else 12)
    finally:
        publish(waiting)
    return True


record = main_dashboard._host_backend_attachment()
if not record or record.port != 9126 or hr.dial_host(record) != "127.0.0.1":
    raise RuntimeError("No matching Hermes dashboard")
if not (hr.probe_owner(record) or {}).get("servesSpa"):
    raise RuntimeError("Hermes dashboard owner did not answer")
webapp_launcher._open_privately = open_private
main_dashboard._open_attached_dashboard(record, ORIGIN, ORIGIN, "default", no_open=False)
if not opened:
    raise RuntimeError("Hermes private browser launch unavailable")
