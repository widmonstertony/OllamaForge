"""Qwen 27B, single-stream KV4 decode only. No model or cache format changes."""
from importlib.metadata import version
import logging
import os


def make_decode(mx, original):
    reported = False
    def decode(queries, q_keys, q_values, scale, mask, group_size=64, bits=8):
        nonlocal reported
        # Keep the native implementation for every other shape, all prefill,
        # explicit masks and non-affine cache formats.
        if (bits != 4 or group_size != 64 or mask is not None or
                queries.shape != (1, 24, 1, 256) or queries.dtype != mx.bfloat16 or
                len(q_keys) != 3 or len(q_values) != 3 or
                q_keys[0].ndim != 4 or q_keys[0].shape[:2] != (1, 4) or
                q_keys[0].shape != q_values[0].shape or
                q_keys[0].shape[3] != 32 or q_keys[0].shape[2] < 8192):
            return original(queries, q_keys, q_values, scale, mask, group_size, bits)

        # All six query heads in a GQA group share the same key matrix.
        # Map these heads onto rows of the QK multiplication, so the device
        # can reuse the quantized weights. Keep the native value reduction.
        if not reported:
            logging.info("Qwen grouped query active: kv_tokens=%d", q_keys[0].shape[2])
            reported = True
        grouped = (queries * scale).reshape(1, 4, 6, 256)
        scores = mx.quantized_matmul(grouped, *q_keys, transpose=True, group_size=64, bits=4)
        weights = mx.softmax(scores, axis=-1, precise=True).reshape(1, 4, 6, 1, -1)
        values = tuple(mx.expand_dims(v, axis=-3) for v in q_values)
        output = mx.quantized_matmul(weights, *values, transpose=False, group_size=64, bits=4)
        return output.reshape(queries.shape)
    return decode


def install():
    if os.environ.get('OLLAMAFORGE_QWEN_GROUPED_DECODE', '1') != '1':
        return False
    if version('mlx-lm') != '0.32.2' or version('mlx') != '0.32.4':
        return False
    import mlx.core as mx
    from mlx_lm.models import base
    if getattr(base.quantized_scaled_dot_product_attention, '_qwen_grouped', False):
        return True
    fn = make_decode(mx, base.quantized_scaled_dot_product_attention)
    fn._qwen_grouped = True
    base.quantized_scaled_dot_product_attention = fn
    return True
