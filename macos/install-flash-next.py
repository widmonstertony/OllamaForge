"""Install the tested Apple Silicon Flash Next pack and local-only model services."""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import socket
import subprocess
import tempfile
import time
import tomllib
import urllib.request

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
HOME = Path.home()
SPEC = json.loads((HERE / 'flash-next.json').read_text())
FLASH = SPEC['selector']
PACK = HOME / '.sushi/models' / SPEC['repo']
RUNTIME = ROOT / '.runtime/flash-next'
SUPPORT = HOME / 'Library/Application Support/OllamaForge'
ENGINE = 'https://github.com/beamivalice/sushi/releases/download/v1.11.2/sushi-bin-macos-arm64.tar.gz'
ARCHIVE_SHA = 'c2ca20192ddb20eb2917ee4469984d9231edc72054732ef9be3ae68cea81b4c5'
PROVIDER = 'ollamaforge_local'
ROUTER = 'http://127.0.0.1:11441'
CATALOG = 'http://127.0.0.1:11440/models'
QWEN4 = 'qwen4-35b-a3b-abliterated-mlx-4bit-128k:latest'
DFLASH = 'qwen3.8-codex-dflash2-128k:latest'


def manifest():
    for line in (HERE / 'flash-next.files').read_text().splitlines():
        digest, size, name = line.split()
        if not re.fullmatch(r'[\w][\w.-]*', name):
            raise ValueError('Invalid model filename')
        yield name, int(size), digest


def verify(file, size, digest):
    if file.is_symlink() or not file.is_file() or file.stat().st_size != size:
        raise ValueError(f'Missing or incomplete file: {file}')
    # HF LFS objects use SHA-256. Small files carry the Git blob object ID.
    h = hashlib.sha256() if len(digest) == 64 else hashlib.sha1(f'blob {size}\0'.encode())
    with file.open('rb') as source:
        for block in iter(lambda: source.read(4 << 20), b''):
            h.update(block)
    if h.hexdigest() != digest:
        raise ValueError(f'Checksum mismatch: {file}. Move the damaged file aside and retry.')


def fetch(file, url, size, digest):
    if file.exists():
        verify(file, size, digest)
        return
    temp = file.with_name(file.name + '.partial')
    if temp.is_symlink():
        raise ValueError(f'Unexpected symlink: {temp}')
    if not temp.exists() or temp.stat().st_size < size:
        subprocess.run(['/usr/bin/curl', '-fsSL', '--retry', '4', '--continue-at', '-',
                        '--proto', '=https', '--output', temp, url], check=True)
    verify(temp, size, digest)
    temp.replace(file)


def weights(check_only):
    files = sorted(manifest(), key=lambda x: -x[1])
    if not check_only:
        PACK.mkdir(parents=True, exist_ok=True)
        remaining = 0
        for name, size, _ in files:
            if not (PACK / name).exists():
                partial = PACK / (name + '.partial')
                remaining += max(0, size - (partial.stat().st_size if partial.exists() else 0))
        if shutil.disk_usage(PACK).free < remaining + 12 * 2**30:
            raise RuntimeError('Insufficient disk for weights, cache and 6 GiB of headroom.')
    url = f"https://huggingface.co/{SPEC['repo']}/resolve/{SPEC['revision']}/"

    def prepare(entry):
        name, size, digest = entry
        if check_only:
            verify(PACK / name, size, digest)
        else:
            fetch(PACK / name, url + name, size, digest)

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as workers:
        for index, task in enumerate(concurrent.futures.as_completed(
                [workers.submit(prepare, entry) for entry in files]), 1):
            task.result()
            if index % 10 == 0:
                print(f'Checked {index}/{len(files)}', flush=True)
    print(f"Verified {len(files)} files at {SPEC['revision']}")


def provider_config(before):
    """Edit only owned URLs, then verify the whole parsed config, including cloud defaults."""
    parsed = tomllib.loads(before)
    providers = parsed.setdefault('model_providers', {})
    urls = dict(base_url=ROUTER + '/v1', model_catalog_url=CATALOG)
    if PROVIDER not in providers:
        fields = dict(name='OllamaForge 本地', **urls, wire_api='responses',
                      requires_openai_auth=False, supports_websockets=False)
        providers[PROVIDER] = fields
        after = before + '\n[model_providers.ollamaforge_local]\n' + ''.join(
            f'{key} = {json.dumps(value, ensure_ascii=False)}\n' for key, value in fields.items())
    else:
        local = providers[PROVIDER]
        if (local.get('base_url') not in ('http://127.0.0.1:11434/v1', urls['base_url'])
                or local.get('model_catalog_url') not in (CATALOG, ROUTER + '/models')
                or local.get('wire_api') != 'responses' or local.get('requires_openai_auth')
                or local.get('supports_websockets')
                or set(local) - {'name', *urls, 'wire_api', 'requires_openai_auth', 'supports_websockets'}):
            raise ValueError('Unrecognized ollamaforge_local provider. Refusing to overwrite it.')
        after = before
        if any(local[key] != value for key, value in urls.items()):
            section = re.search(r'(?ms)^\[model_providers\.ollamaforge_local\].*?(?=^\s*\[|\Z)', before)
            if not section:
                raise ValueError('Cannot safely locate the local provider table')
            block = section[0]
            for key, value in urls.items():
                block = re.sub(rf'(?m)^([ \t]*{key}\s*=\s*)"[^"]*"', lambda m: m[1] + json.dumps(value), block)
            after = before[:section.start()] + block + before[section.end():]
            local.update(urls)
    if tomllib.loads(after) != parsed:
        raise ValueError('Provider migration did not preserve Codex settings')
    return after


def managed_models(tags):
    # Do not evict unrelated Qwen sessions, remote aliases or other providers.
    return {m['name'] for m in tags if not m.get('remote_model') and not m.get('remote_host')
            and (m['name'] == QWEN4 or re.fullmatch(
                r'(?:qwen3\.8-codex(?:-mlx|-dflash2)?-(?:64|128)k|'
                r'huihui-qwen3\.8-27b-abliterated-mlx(?:-dflash2)?-128k(?:-t02)?):latest', m['name']))}


def catalog(installed):
    base = json.loads((ROOT / 'local-qwen-catalog.json').read_text())['models'][0]
    models = []
    for slug, name in [(QWEN4, 'Qwen4 35B Abliterated · MLX INT4 + MTP · 128K'),
                       (DFLASH, 'Qwen 3.8 27B · MLX NVFP4 + DFlash2 · 128K'),
                       (FLASH['id'], FLASH['name'].removesuffix(' · 本地'))]:
        if slug != FLASH['id'] and slug not in installed:
            continue
        models.append(dict(base, slug=slug, display_name='本地 ' + name, description=name,
                           priority=len(models), context_window=131072, max_context_window=131072,
                           auto_compact_token_limit=110000, input_modalities=['text'],
                           supported_reasoning_levels=[dict(effort=e, description=e)
                                                       for e in FLASH['reasoningEfforts'].values()],
                           base_instructions=base['base_instructions'] +
                           ' Use only listed tools. For terminal commands use exec_command when provided, never invent exec.'))
    return {'models': models}


def atomic(file, data):
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if file.exists() and file.read_bytes() == data:
        return
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as temp:
        temp.write(data)
    os.replace(temp.name, file)


def read_local(url):
    # Keep loopback discovery independent of the user's HTTP proxy.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=5) as response:
        return json.load(response)


def agent(label, folder, mode, port):
    domain = f'gui/{os.getuid()}'
    label = 'com.ollamaforge.' + label
    plist = HOME / 'Library/LaunchAgents' / (label + '.plist')
    node = shutil.which('node')
    data = plistlib.dumps(dict(Label=label, RunAtLoad=True, KeepAlive=True, ThrottleInterval=8,
                               ProgramArguments=[node, str(folder / 'flash-next.mjs'), mode],
                               StandardErrorPath=str(folder / 'service.stderr.log'),
                               StandardOutPath=str(folder / 'service.stdout.log')))
    job = domain + '/' + label
    if subprocess.run(['launchctl', 'print', job], capture_output=True).returncode == 0:
        subprocess.run(['launchctl', 'bootout', job], check=True)
    atomic(plist, data)
    # bootout is asynchronous. Wait for the previous service to relinquish the port.
    for _ in range(40):
        with socket.socket() as sock:
            if sock.connect_ex(('127.0.0.1', port)):
                result = subprocess.run(['launchctl', 'bootstrap', domain, plist], capture_output=True)
                if result.returncode == 0:
                    return
        time.sleep(0.5)
    raise RuntimeError(f'Cannot start {label}. Check port {port} and {folder}.')


def install():
    if platform.system() != 'Darwin' or platform.machine() != 'arm64' or not shutil.which('node'):
        raise RuntimeError('Use Apple Silicon macOS and a supported Node.js installation.')
    if int(subprocess.check_output(['sysctl', '-n', 'hw.memsize'])) < 64 * 2**30:
        raise RuntimeError('The resident Flash Next serving profile targets Macs with at least 64 GiB.')
    config = Path(os.environ.get('CODEX_HOME') or HOME / '.codex') / 'config.toml'
    original = config.read_bytes() if config.exists() else b''
    updated = provider_config(original.decode()).encode()
    installed = managed_models(read_local('http://127.0.0.1:11434/api/tags')['models'])
    if not installed:
        raise RuntimeError('Set up the local Ollama Harness first.')
    RUNTIME.mkdir(mode=0o700, parents=True, exist_ok=True)
    archive = RUNTIME / 'sushi-1.11.2.tar.gz'
    fetch(archive, ENGINE, 142400243, ARCHIVE_SHA)
    weights(False)
    router = SUPPORT / 'flash-next'
    directory = SUPPORT / 'codex-ollama-provider'
    try:
        status = read_local(ROUTER + '/health')
    except OSError as error:
        if not isinstance(getattr(error, 'reason', None), ConnectionRefusedError):
            raise
    else:
        if status.get('service') != 'ollamaforge-local' or status.get('active') != 0:
            raise RuntimeError('Router busy or port 11441 is owned by another service.')
    if (config.read_bytes() if config.exists() else b'') != original:
        raise RuntimeError('Codex config changed during installation. Retry to reuse verified files.')
    router.mkdir(mode=0o700, parents=True, exist_ok=True)
    subprocess.run(['/usr/bin/tar', '-xzf', archive, '-C', router], check=True)
    subprocess.run([router / 'sushi-macos-arm64/sushi', '--version'], check=True)
    for folder in [directory, router]:
        for name in ['flash-next.mjs', 'flash-next.json', 'harness-worker.mjs', 'router-watchdog.mjs', 'router-monitor.mjs', 'tcp-listener.mjs']:
            atomic(folder / name, (HERE / name).read_bytes())
    models = catalog(installed)
    previous = directory / 'models.json'
    encoded = json.dumps(models, ensure_ascii=False, indent=2).encode()
    if previous.exists() and previous.read_bytes() != encoded:
        atomic(directory / f'models.before-flash-{time.time_ns()}.json', previous.read_bytes())
    atomic(previous, encoded)
    atomic(router / 'ollama.json', json.dumps(sorted(installed)).encode())
    agent('codex-local-catalog', directory, 'catalog', 11440)
    agent('flash-next', router, 'router', 11441)
    for _ in range(30):
        try:
            status = read_local(ROUTER + '/health')
            if (status.get('flash') == FLASH['id'] and status.get('context') == FLASH['contextWindow']
                    and read_local(CATALOG + '?client_version=check') == models):
                break
        except OSError:
            pass
        time.sleep(0.5)
    else:
        raise RuntimeError('Local service verification failed')
    if updated != original:
        if original:
            atomic(router / f'config.before-flash-{time.time_ns()}.toml', original)
        if (config.read_bytes() if config.exists() else b'') != original:
            raise RuntimeError('Codex settings changed. Retry.')
        atomic(config, updated)
    atomic(RUNTIME / 'active-selector.json', json.dumps(FLASH, ensure_ascii=False).encode())
    print('Installed Flash Next. Run npm run launch:macos-harness to refresh DeepSeek.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--verify', action='store_true', help='Offline verification only')
    args = parser.parse_args()
    if args.verify:
        weights(True)
    else:
        install()
