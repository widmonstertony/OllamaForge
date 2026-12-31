import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from statistics import median
from time import perf_counter
import mlx.core as mx
from mlx_lm.models import base
from harness_qwen_decode import install, make_decode

stock = base.quantized_scaled_dot_product_attention
mx.set_cache_limit(64*1024**2)
mx.random.seed(27)
marker = object()
probe = make_decode(mx, lambda *args: marker)
q = mx.random.normal((1,24,1,256),dtype=mx.bfloat16)
for query,mask,bits in [(q,'causal',4),(q,None,8),(q.astype(mx.float16),None,4),(q[:,:12],None,4)]:
    assert probe(query,(),(),.0625,mask,64,bits) is marker
assert install() and install()
optimized = base.quantized_scaled_dot_product_attention
for n in [8191,8192,16391,49159,99801,109581,131071]:
    def block():
        data = mx.random.normal((1,4,n+15,256),dtype=mx.bfloat16)
        values = mx.quantize(data,group_size=64,bits=4)
        mx.eval(*values)
        return tuple(v[:,:,:n] for v in values)
    k,v = block(),block()
    def run(i):
        # The stock operator scales its input in place.
        result = (stock,optimized)[i](mx.array(q),k,v,.0625,None,64,4)
        mx.eval(result)
        return result
    a,b=run(0),run(1)
    assert a.shape==b.shape==q.shape and a.dtype==b.dtype
    delta=(a.astype(mx.float32)-b.astype(mx.float32))
    err=mx.max(mx.abs(delta)).item()
    relative=mx.sqrt(mx.sum(delta**2)/mx.sum(a.astype(mx.float32)**2)).item()
    assert err<=0.001 and relative<0.01,(n,err,relative)
    if n<8192:
        assert err==0
    tt=[[],[]]
    for j in range(10):
        for i in (j%2,1-j%2):
            t=perf_counter()
            run(i)
            tt[i].append((perf_counter()-t)*1000)
    print(n, 'max_err',round(err,7),'rel_l2',round(relative,5),'median_ms',*[round(median(x),3) for x in tt],flush=True)
