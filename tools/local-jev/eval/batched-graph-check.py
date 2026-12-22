#!/usr/bin/env python3
"""Offline validation of the BATCHED HiAI serving graph (multi-input).

The author's executor path only covered the single-question graph; this drives
`hiai_exec.run` with the batched graph's three inputs (emb, pmask, tadd),
compares the returned hidden states against the numpy reference forward for the
same rows, and reports the divergence. That isolates the NPU numerics bug:
the reference matches candle to ~0.03-0.1, so any larger delta here is the
graph's.

Usage:
  python tools/local-jev/eval/batched-graph-check.py <bundle> <body.json> \
      [--graph /tmp/hiai/hiai-graph-192.pb] [--layers 2]
"""
import argparse
import importlib.util
import json
import os
import sys

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.abspath(os.path.join(_HERE, '..', '..'))


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_exec = _load('hiai_exec', os.path.join(_HERE, '..', 'hiai_exec.py'))
_ref = _load('laya_numpy_ref', os.path.join(_HERE, 'laya-numpy-ref.py'))
Model, build_sequence = _ref.Model, _ref.build_sequence


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('bundle')
    ap.add_argument('body')
    ap.add_argument('--graph', default='/tmp/hiai/hiai-graph-192.pb')
    ap.add_argument('--layers', type=int, default=22)
    ap.add_argument('--question', default=None)
    args = ap.parse_args()

    from tokenizers import Tokenizer
    model = Model(args.bundle)
    model.nlayers = args.layers
    tok = Tokenizer.from_file(args.bundle + '/tokenizer.json')
    body = json.load(open(args.body))
    key = args.question or sorted(body['questions'])[0]
    q = body['questions'][key]

    ids_all, markers, opts = build_sequence(model, tok, body, key, q)
    # The bucket's fixed shape: B slots of S rows each. The engine's
    # npu_group_forward puts one question in slot 0 -- rows longer than S
    # truncate, shorter pad with zeros, and the mask allows the real rows only.
    S, dim, batch = 192, 768, 8
    ids = ids_all[:S]
    n = len(ids)
    kind_idx = 0 if q.get('type', 'choice') == 'choice' else 2

    emb = np.zeros((batch * S, dim), np.float32)
    tadd = np.zeros((batch * S, dim), np.float32)
    pmask = np.full((batch, S, S), -1e4, np.float32)
    rows = model.t['encoder.embeddings.tok_embeddings.weight'][np.asarray(ids)]
    emb[:n] = rows
    tadd[:n] = model.t['type_emb.weight'][kind_idx][None, :]
    for i in range(n):
        pmask[0, i, :n] = 0.0

    out = _exec.run(args.graph, {'emb': emb, 'pmask': pmask, 'tadd': tadd})
    graph_h = list(out.values())[0] if not isinstance(out, dict) else out
    if isinstance(graph_h, dict):
        graph_h = list(graph_h.values())[0]
    graph_h = np.asarray(graph_h).reshape(batch * S, dim)

    ref_h = model.forward(ids, q.get('type', 'choice'))
    g = graph_h[:n]
    r = np.asarray(ref_h, np.float32)[:n]
    print('question %s: n=%d (of %d raw tokens)' % (key, n, len(ids_all)))
    print('hidden shape: graph %s ref %s' % (g.shape, r.shape))
    print('max|delta|    %.4f' % np.abs(g - r).max())
    print('mean|delta|   %.4f' % np.abs(g - r).mean())
    print('row norms: graph[0]=%.3f ref[0]=%.3f graph[-1]=%.3f ref[-1]=%.3f' % (
        np.linalg.norm(g[0]), np.linalg.norm(r[0]),
        np.linalg.norm(g[-1]), np.linalg.norm(r[-1])))
    print('per-token |delta| (first 8):', np.round(np.abs(g - r).max(axis=1)[:8], 4))
    # The marker scorer on both, so the delta lands in decision space.
    gl = model.marker_logits(ref_h, markers)
    print('ref marker logits:', np.round(gl, 3))


if __name__ == '__main__':
    main()
