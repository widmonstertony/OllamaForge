"""Configure only OllamaForge's own Hermes home. Never edit the global agent."""
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import hermes_yaml as yaml

FLASH = "qwen3.8-flash-next-iq3_s"
COMPACT = "qwen4-35b-a3b-compact"


def save(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8",
                                     delete=False, newline="\n") as f:
        f.write(content)
    os.replace(f.name, path)


def configure(home, workspace, chrome):
    if not chrome.is_file() or not workspace.is_dir():
        raise RuntimeError("Chrome or workspace missing")
    key = home / "strata.key"
    if not key.exists():
        save(key, secrets.token_hex(32))
    config_path = home / "config.yaml"
    config = yaml.safe_load(config_path.read_text(encoding="utf-8-sig")) if config_path.exists() else {}
    config = config or {}
    if config_path.exists() and not (home / "config.before-strata.yaml").exists():
        shutil.copyfile(config_path, home / "config.before-strata.yaml")
    config.setdefault("providers", {})["strata"] = {
        "api": "http://127.0.0.1:8096/v1", "transport": "openai_chat",
        "key_env": "OLLAMAFORGE_STRATA_KEY", "discover_models": False,
        "models": [FLASH, COMPACT], "context_length": 131072,
    }
    config["model"] = {"default": FLASH, "provider": "custom:strata",
                       "context_length": 131072, "api_mode": "chat_completions"}
    config.setdefault("display", {})["language"] = "zh"
    config.setdefault("terminal", {}).update(backend="local", cwd=str(workspace))
    config.setdefault("browser", {}).update(executable_path=str(chrome), headed=True)
    config.setdefault("prompt_caching", {})["cache_ttl"] = "off"
    aux = config.setdefault("auxiliary", {})
    aux.setdefault("title_generation", {})["model_upgrade_enabled"] = False
    aux.setdefault("background_review", {})["enabled"] = False
    tools = ["terminal", "file", "computer_use", "browser", "skills", "memory", "vision"]
    config.setdefault("platform_toolsets", {})["cli"] = tools
    config["toolsets"] = tools
    save(config_path, yaml.safe_dump(config, allow_unicode=True, sort_keys=False))
    soul = home / "SOUL.md"
    if not soul.exists() or not soul.read_text(encoding="utf-8-sig").strip():
        save(soul, "默认用简体中文回答。操作 Windows 应用使用 computer_use，网页操作使用 Chrome 浏览器工具，GitHub 操作使用 gh 命令行。执行后核对结果，未执行的操作不得宣称完成。\n")
    return config


def localize(dist, dest):
    # The dashboard's first render reads this key before React mounts.
    if not (dist / "index.html").is_file():
        raise RuntimeError("Hermes dashboard build missing")
    shutil.copytree(dist, dest, dirs_exist_ok=True)
    index = dest / "index.html"
    html = index.read_text(encoding="utf-8-sig")
    if "<head>" not in html:
        raise RuntimeError("Unexpected Hermes dashboard index")
    bootstrap = """<script>try{if(!localStorage.getItem('hermes-locale'))localStorage.setItem('hermes-locale','zh')}catch{}
if(location.pathname==='/' && location.search==='?profile=default')history.replaceState(null,'','/chat'+location.search+location.hash)</script>"""
    html = html.replace('<html lang="en"', '<html lang="zh-CN"', 1)
    save(index, html.replace("<head>", "<head>" + bootstrap, 1))


if __name__ == "__main__":
    home = Path(os.environ["HERMES_HOME"])
    configure(home, Path(sys.argv[1]), Path(sys.argv[2]))
    localize(Path(sys.argv[3]), home / "web-zh")
    print(json.dumps({"models": [FLASH, COMPACT], "locale": "zh", "context": 131072}))
