"""Convert the verified Compact tier with the pinned Strata Control tools."""
from pathlib import Path
import hashlib
import json
import sys

control, files, cache, output = map(Path, sys.argv[1:5])
sys.path.insert(0, str(control))
import setup
from strata_control import qwen4_family as family

tier = files / "Qwen4-35B-A3B-Compact-abliterated.strata"
ple = files / "Qwen4-35B-A3B-PLE-Q4.gguf"
tokenizer = {name: files / "tokenizer" / name for name in family.HF_DIR_LAYOUT}
for name, source in tokenizer.items():
    if hashlib.sha256(source.read_bytes()).hexdigest() != family.TOKENIZER_FILES[name][1]:
        raise ValueError("Unexpected tokenizer file: " + name)
cache.mkdir(parents=True, exist_ok=True)
key = hashlib.sha256(str(tier.resolve()).encode()).hexdigest()[:16]
paths = family.main_paths(files, "Compact", out_dir=cache, source_id=key)
result = setup.qwen4_main_prepare(paths, tier, ple, tokenizer, build="Compact")
if not result["ok"]:
    raise RuntimeError(result["message"])
args = family.main_engine_args(paths, ple, ctx=131072, kv="int8", build="Compact", backend="cuda")
output.write_text(json.dumps(args), encoding="utf-8")
