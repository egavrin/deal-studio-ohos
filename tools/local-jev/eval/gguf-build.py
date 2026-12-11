#!/usr/bin/env python3
"""Build a distilled student bundle: a 12-layer gguf from the student
safetensors + the teacher's frozen parts.

The layer count changes (22 -> N), so this writes a NEW gguf rather than
splicing in place: the header (magic, version, the KV metadata copied from
the teacher's gguf, the tensor directory for the student's tensors) and the
data section (each tensor encoded per its storage type). The student's
trained layers are Q8_0 (the ft10 precedent for fine-tuned tensors), the
frozen embeddings/projections keep the teacher's exact bytes (copied
through so the quantization is identical), and the config gets
num_hidden_layers=N.

Usage:
  python tools/local-jev/eval/gguf-build.py .local-jev/bundle-ft10 \
      .local-jev/distill-12.safetensors .local-jev/bundle-distill-12
"""
import json
import struct
import sys
from pathlib import Path

import numpy as np
from safetensors import safe_open

# the sibling module (loaded by path so the tools dir need not be a package)
import importlib.util as _iu
_spec = _iu.spec_from_file_location('gguf_splice', str(Path(__file__).with_name('gguf-splice.py')))
_splice = _iu.module_from_spec(_spec)
_spec.loader.exec_module(_splice)
enc_f32, enc_f16, enc_q8_0, read_header = (
    _splice.enc_f32, _splice.enc_f16, _splice.enc_q8_0, _splice.read_header)


GGUF_MAGIC = b'GGUF'
GGUF_VERSION = 2
# the laya gguf carries NO KV metadata (verified: n_kv == 0 — everything
# lives in laya-config.json), so the writer emits an empty KV section


def write_str(s):
    b = s.encode('utf-8')
    return struct.pack('<Q', len(b)) + b


def main():
    teacher_bundle, student_st, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    n_layers = int(sys.argv[4]) if len(sys.argv) > 4 else 12
    tdir = Path(teacher_bundle)
    out = Path(out_dir)
    assert not out.exists(), 'output dir exists'
    out.mkdir(mode=0o700, parents=True)

    # ---- the teacher gguf's directory (names, dims, types, offsets) ----
    kv, tensors, data_start = read_header(str(tdir / 'model.gguf'))
    raw = (tdir / 'model.gguf').read_bytes()
    info = {name: (dims, ttype, offset) for name, dims, ttype, offset in tensors}

    # ---- the student tensors ----
    student = {}
    with safe_open(student_st, framework='numpy') as f:
        for k in f.keys():
            student[k] = f.get_tensor(k).astype(np.float32)
    print('student tensors: %d' % len(student))

    # ---- the output tensor directory ----
    # the frozen parts: copy the teacher's exact (type, bytes). the student's
    # trained layers: Q8_0. the head/norms: their teacher storage type.
    out_tensors = []  # (name, dims, type_id, payload)
    for name in sorted(set(list(info.keys()) + [
            'encoder.layers.%d.%s' % (i, s) for i in range(n_layers)
            for s in ('attn.Wqkv.weight', 'attn.Wo.weight', 'attn_norm.weight',
                      'mlp.Wi.weight', 'mlp.Wo.weight', 'mlp_norm.weight')])):
        if name.startswith('encoder.layers.'):
            li = int(name.split('.')[2])
            if li >= n_layers:
                continue  # the dropped layers
        if name in student:
            # the student's trained tensor: re-encode
            v = student[name]
            if name in info and info[name][1] == 0:
                dims, _, _ = info[name]
                out_tensors.append((name, list(dims), 0, enc_f32(v)))
            elif name in info and info[name][1] == 1:
                dims, _, _ = info[name]
                out_tensors.append((name, list(dims), 1, enc_f16(v)))
            elif name in info and info[name][1] == 8:
                dims, _, _ = info[name]
                out_tensors.append((name, list(dims), 8, enc_q8_0(v)))
            else:
                # the student's layer tensors: Q8_0. the gguf header dims are
                # (ne0=fastest, ...): the REVERSED logical shape (the reader
                # reshapes to reversed(dims)) — a [out, in] array writes
                # header dims [in, out]
                dims = list(v.shape)[::-1]
                out_tensors.append((name, dims, 8, enc_q8_0(v)))
        elif name in info:
            # the frozen tensor: the teacher's exact bytes
            dims, ttype, offset = info[name]
            n = 1
            for d in dims:
                n *= d
            if ttype == 0:
                size = 4 * n
            elif ttype == 1:
                size = 2 * n
            elif ttype == 2:
                size = 18 * (n // 32)
            elif ttype == 8:
                size = 34 * (n // 32)
            else:
                raise ValueError((name, ttype))
            out_tensors.append((name, list(dims), ttype, raw[data_start + offset:data_start + offset + size]))
        # else: a tensor neither in the student nor the teacher — skip

    print('output tensors: %d' % len(out_tensors))

    # ---- write the gguf ----
    with open(out / 'model.gguf', 'wb') as f:
        f.write(GGUF_MAGIC)
        f.write(struct.pack('<I', GGUF_VERSION))
        f.write(struct.pack('<Q', len(out_tensors)))
        f.write(struct.pack('<Q', 0))  # n_kv: the laya gguf has no KV metadata
        # the tensor directory with the running offsets: each tensor's data
        # is 32-byte aligned within the data section (candle's convention,
        # verified against the teacher's offsets)
        offset = 0
        entries = []
        for name, dims, tid, payload in out_tensors:
            entries.append((name, dims, tid, offset, payload))
            offset += len(payload)
            offset += (-offset) % 32  # align the next tensor's offset
        for name, dims, tid, off, payload in entries:
            f.write(write_str(name))
            f.write(struct.pack('<I', len(dims)))
            for d in dims:
                f.write(struct.pack('<Q', d))
            f.write(struct.pack('<I', tid))
            f.write(struct.pack('<Q', off))
        # the data section starts at the next 32-boundary after the directory
        pos = f.tell()
        f.write(b'\0' * ((-pos) % 32))
        for _, _, _, _, payload in entries:
            f.write(payload)
            f.write(b'\0' * ((-len(payload)) % 32))
    print('wrote %s (%d bytes)' % (out / 'model.gguf', (out / 'model.gguf').stat().st_size))

    # ---- the config: num_hidden_layers=N ----
    cfg = json.loads((tdir / 'laya-config.json').read_text())
    cfg['encoder_config']['num_hidden_layers'] = n_layers
    (out / 'laya-config.json').write_text(json.dumps(cfg, indent=2))

    # ---- the tokenizer: copied ----
    import shutil
    shutil.copy2(tdir / 'tokenizer.json', out / 'tokenizer.json')

    # ---- the manifest: the calibration copied, the hashes recomputed ----
    m = json.loads((tdir / 'laya-manifest.json').read_text())
    import hashlib
    def sha(p):
        d = hashlib.sha256()
        with open(p, 'rb') as s:
            for block in iter(lambda: s.read(1 << 20), b''):
                d.update(block)
        return d.hexdigest()
    m['asset_sha256'] = {
        'laya-config.json': sha(out / 'laya-config.json'),
        'tokenizer.json': sha(out / 'tokenizer.json'),
        'model.gguf': sha(out / 'model.gguf'),
    }
    m['training'] = {
        'method': 'distilled to %d layers (KD: KL+CE, T=2, alpha=0.5)' % n_layers,
        'date': '2026-12-11',
    }
    (out / 'laya-manifest.json').write_text(json.dumps(m, indent=2))
    print('bundle written to %s' % out)


if __name__ == '__main__':
    main()
