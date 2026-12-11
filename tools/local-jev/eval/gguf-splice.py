#!/usr/bin/env python3
"""Splice the fine-tuned safetensors into a copy of the base Q4 bundle's gguf.

Each tensor keeps the gguf's storage type: F32 stays F32, F16 tensors get the
f32->f16 round, the last-4 encoder matmuls get Q8_0 (amax/127 per 32-value
block, d stored f16, qs quantized against the f16-rounded d). Sizes are checked
exact before any write. Also sets prefix_state in laya-config.json when asked.
"""
import json, shutil, struct, sys
from pathlib import Path
import numpy as np
from safetensors import safe_open


def read_header(path):
    with open(path, 'rb') as f:
        f.read(4)
        f.read(4)
        n_tensors = struct.unpack('<Q', f.read(8))[0]
        n_kv = struct.unpack('<Q', f.read(8))[0]
        def rd_str():
            n = struct.unpack('<Q', f.read(8))[0]
            return f.read(n).decode()
        kv = {}
        for _ in range(n_kv):
            k = rd_str()
            t = struct.unpack('<I', f.read(4))[0]
            if t == 8:
                ln = struct.unpack('<Q', f.read(8))[0]
                kv[k] = f.read(ln).decode()
            elif t == 4: kv[k] = struct.unpack('<I', f.read(4))[0]
            elif t == 5: kv[k] = struct.unpack('<Q', f.read(8))[0]
            elif t == 7: kv[k] = struct.unpack('<f', f.read(4))[0]
            elif t in (0, 1, 6): kv[k] = f.read(1)
            elif t in (2, 10): kv[k] = f.read(2)
            elif t == 9: kv[k] = f.read(16)
            else: raise ValueError((k, t))
        tensors = []
        for _ in range(n_tensors):
            name = rd_str()
            n_dims = struct.unpack('<I', f.read(4))[0]
            dims = [struct.unpack('<Q', f.read(8))[0] for _ in range(n_dims)]
            ttype = struct.unpack('<I', f.read(4))[0]
            offset = struct.unpack('<Q', f.read(8))[0]
            tensors.append((name, dims, ttype, offset))
        data_start = (f.tell() + 31) & ~31
        return kv, tensors, data_start


def enc_f32(v):
    return v.astype('<f4').tobytes()


def enc_f16(v):
    return v.astype('<f2').tobytes()


def enc_q8_0(v):
    """blocks {f16 d; i8 qs[32]}: d = amax/127 rounded to f16, qs = round(v/d)."""
    flat = v.astype(np.float32).reshape(-1)
    n = flat.size
    assert n % 32 == 0
    nb = n // 32
    blocks = flat.reshape(nb, 32)
    amax = np.abs(blocks).max(axis=1)
    d32 = amax / 127.0
    d16 = d32.astype('<f2').astype(np.float32)
    q = np.rint(blocks / np.where(d16 == 0, 1.0, d16)[None, :])
    q = np.clip(q, -127, 127).astype(np.int8)
    out = np.zeros((nb, 34), dtype=np.uint8)
    out[:, :2] = d16.astype('<f2').view(np.uint8).reshape(nb, 2)
    out[:, 2:] = q.view(np.uint8).reshape(nb, 32)
    return out.tobytes()


def enc_q4_0(v):
    """blocks {f16 d; u8 qs[16]} = 32 values: v = (nibble - 8) * d,
    LOW nibbles fill values 0..15, HIGH nibbles values 16..31 (candle's layout).
    d = amax / 7 stored f16, nibbles = round(v/d) + 8 clipped to [0, 15]."""
    flat = v.astype(np.float32).reshape(-1)
    n = flat.size
    assert n % 32 == 0
    nb = n // 32
    blocks = flat.reshape(nb, 32)
    amax = np.abs(blocks).max(axis=1)
    d32 = amax / 7.0
    d16 = d32.astype('<f2').astype(np.float32)
    safe = np.where(d16 == 0, 1.0, d16)  # [nb]
    q = np.rint(blocks / safe[:, None]) + 8.0
    q = np.clip(q, 0, 15).astype(np.uint8)
    out = np.zeros((nb, 18), dtype=np.uint8)
    out[:, :2] = d16.astype('<f2').view(np.uint8).reshape(nb, 2)
    # low nibble = values 0..15, high nibble = values 16..31
    out[:, 2:] = (q[:, :16] | (q[:, 16:] << 4)).astype(np.uint8)
    return out.tobytes()


def main():
    src_bundle, ft_path, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    prefix_state = '--prefix-state' in sys.argv
    src = Path(src_bundle)
    out = Path(out_dir)
    assert not out.exists(), 'output dir exists'
    out.mkdir(mode=0o700, parents=True)
    for f in src.iterdir():
        if f.name != 'model.gguf':
            shutil.copy2(f, out / f.name)

    kv, tensors, data_start = read_header(str(src / 'model.gguf'))
    gguf = bytearray((src / 'model.gguf').read_bytes())
    info = {name: (dims, ttype, offset) for name, dims, ttype, offset in tensors}

    spliced = skipped = 0
    with safe_open(ft_path, framework='numpy') as f:
        for key in f.keys():
            v = f.get_tensor(key)  # f32 numpy (from the f16 file), shape as stored
            if key not in info:
                print('SKIP (not in gguf): %s' % key)
                skipped += 1
                continue
            dims, ttype, offset = info[key]
            n = 1
            for d in dims:
                n *= d
            assert list(v.shape) == list(dims) or v.size == n, (key, v.shape, dims)
            if ttype == 0:
                enc = enc_f32(v); expect = 4 * n
            elif ttype == 1:
                enc = enc_f16(v); expect = 2 * n
            elif ttype == 8:
                enc = enc_q8_0(v); expect = 34 * (n // 32)
            elif ttype == 2:
                enc = enc_q4_0(v); expect = 18 * (n // 32)
            else:
                raise ValueError((key, ttype))
            assert len(enc) == expect, (key, len(enc), expect)
            pos = data_start + offset
            gguf[pos:pos + len(enc)] = enc
            spliced += 1
    (out / 'model.gguf').write_bytes(bytes(gguf))
    print('spliced %d tensors (%d skipped) into %s' % (spliced, skipped, out))

    # the config: set prefix_state when asked
    cfg_path = out / 'laya-config.json'
    cfg = json.loads(cfg_path.read_text())
    if prefix_state:
        cfg['prefix_state'] = True
        cfg_path.write_text(json.dumps(cfg, indent=2))
        print('laya-config.json: prefix_state = true')
    else:
        print('laya-config.json: prefix_state unchanged (%s)' % cfg.get('prefix_state'))


if __name__ == '__main__':
    main()
