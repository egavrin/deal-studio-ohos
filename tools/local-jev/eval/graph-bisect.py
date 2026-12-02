#!/usr/bin/env python3
"""Bisect the batched HiAI graph against the numpy reference, op by op.

Runs the executor while capturing the named intermediates of layer 0, computes
the reference's own stages for the same input, and prints the first stage
where the graph diverges. Companion to batched-graph-check.py.
"""
import importlib.util
import json
import sys

import numpy as np

_HERE = 'tools/local-jev/eval'


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


_exec = _load('hiai_exec', 'tools/local-jev/hiai_exec.py')
_ref = _load('laya_numpy_ref', _HERE + '/laya-numpy-ref.py')

from tokenizers import Tokenizer  # noqa: E402


def run_capturing(path, inputs, wanted):
    m = _exec.parse_model(open(path, 'rb').read())
    tensors = {}
    captured = {}
    for oname, otype, ins, attrs, nout in m['ops']:
        _exec._op_exec = None  # keep the module's own loop untouched below
        break
    # Reimplement the executor loop so named tensors can be captured: the op
    # semantics come straight from hiai_exec.run, copied verbatim per type.
    for oname, otype, ins, attrs, nout in m['ops']:
        def get(ref):
            if ':' not in ref:
                ref += ':0'
            return tensors[ref]
        if otype == 'Data':
            tensors[oname + ':0'] = np.asarray(inputs[oname], np.float32)
        elif otype == 'Const':
            dims, raw, dtype = attrs['value']['tensor']
            if dtype == 7:
                arr = np.frombuffer(raw, '<i4')
            elif dtype == 2:
                arr = np.frombuffer(raw, '<f2').astype(np.float32)
            else:
                arr = np.frombuffer(raw, '<f4')
            tensors[oname + ':0'] = arr.reshape(dims)
            attrs['value']['tensor'] = (dims, b'', dtype)
        elif otype == 'MatMul':
            a, b = get(ins[0]), get(ins[1])
            if attrs.get('adj_x1', {}).get('b', False) or attrs.get('adj_x1', {}).get('i', 0):
                a = a.T
            if attrs.get('adj_x2', {}).get('b', False) or attrs.get('adj_x2', {}).get('i', 0):
                b = b.T
            tensors[oname + ':0'] = a @ b
        elif otype == 'Mul':
            tensors[oname + ':0'] = get(ins[0]) * get(ins[1])
        elif otype == 'Add':
            tensors[oname + ':0'] = get(ins[0]) + get(ins[1])
        elif otype == 'LayerNorm':
            x, g, b = get(ins[0]), get(ins[1]), get(ins[2])
            eps = attrs.get('epsilon', {}).get('f', 1e-5)
            mu = x.mean(-1, keepdims=True)
            var = x.var(-1, keepdims=True)
            tensors[oname + ':0'] = (x - mu) / np.sqrt(var + eps) * g + b
        elif otype == 'Softmax':
            x = get(ins[0])
            axis = attrs.get('axis', {}).get('i', -1)
            e = np.exp(x - x.max(axis, keepdims=True))
            tensors[oname + ':0'] = e / e.sum(axis, keepdims=True)
        elif otype == 'SplitD':
            x = get(ins[0])
            axis = attrs.get('split_dim', {}).get('i', 1)
            n = attrs.get('num_split', {}).get('i', 2)
            parts = np.split(x, n, axis)
            for i, p in enumerate(parts):
                tensors['%s:%d' % (oname, i)] = p
        elif otype == 'ConcatD':
            axis = attrs.get('concat_dim', {}).get('i', 1)
            tensors[oname + ':0'] = np.concatenate([get(r) for r in ins], axis)
        elif otype == 'BatchMatMul':
            a, b = get(ins[0]), get(ins[1])
            if attrs.get('adj_x1', {}).get('b', False):
                a = a.swapaxes(-1, -2)
            if attrs.get('adj_x2', {}).get('b', False):
                b = b.swapaxes(-1, -2)
            tensors[oname + ':0'] = a @ b
        elif otype == 'Reshape':
            x = get(ins[0])
            shape_arr = get(ins[1])
            if shape_arr.dtype in (np.float32, np.float16):
                shape = shape_arr.astype(np.int64).ravel().tolist()
            else:
                shape = shape_arr.ravel().tolist()
            tensors[oname + ':0'] = x.reshape(shape)
        elif otype == 'Activation':
            x = get(ins[0])
            mode = attrs.get('mode', {}).get('i', 1)
            if mode == 15:  # GeLU (erf) -- as hiai_exec maps it
                import math
                erf = np.vectorize(math.erf)
                tensors[oname + ':0'] = (0.5 * x * (1 + erf(x / np.sqrt(2)))).astype(np.float32)
            elif mode == 1:
                tensors[oname + ':0'] = 0.5 * x * (1 + np.tanh(0.7978845608 * (x + 0.044715 * x ** 3)))
            else:
                tensors[oname + ':0'] = np.maximum(x, 0)
        else:
            raise SystemExit('unhandled op ' + otype)
        if oname in wanted:
            captured[oname] = np.array(tensors[oname + ':0'] if oname + ':0' in tensors else tensors[oname + ':1'], copy=True)
    return captured


def main():
    bundle, body_path, graph = sys.argv[1], sys.argv[2], sys.argv[3]
    layers = int(sys.argv[4]) if len(sys.argv) > 4 else 2
    model = _ref.Model(bundle)
    model.nlayers = layers
    tok = Tokenizer.from_file(bundle + '/tokenizer.json')
    body = json.load(open(body_path))
    key = sorted(body['questions'])[0]
    q = body['questions'][key]
    ids, markers, opts = _ref.build_sequence(model, tok, body, key, q)
    ids = ids[:192]
    n, S, dim, B, H, HD = len(ids), 192, 768, 8, 12, 64
    t = model.t
    emb = np.zeros((B * S, dim), np.float32)
    emb[:n] = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(ids)]
    tadd = np.zeros((B * S, dim), np.float32)
    tadd[:n] = t['type_emb.weight'][0][None, :]
    pmask = np.full((B, S, S), -1e4, np.float32)
    for i in range(n):
        pmask[0, i, :n] = 0.0

    wanted = ['embnorm', 'l0_qkv', 'l0_rq', 'l0_rk', 'l1_qkv', 'l1_rq', 'l1_rk', 'l1_sc_0', 'l1_wo',
              'l0_sc0', 'l0_pm0', 'l0_p3_0', 'l0_of0', 'l0_cat', 'l0_wo', 'l0_ra',
              'l0_mn', 'l0_wi', 'l0_gs', 'l0_g', 'l0_gm', 'l0_mo', 'l0_rm',
              'l1_rm', 'final', 'type', 'h0_n1', 'h0_ip', 'h0_ra', 'h0_rf', 'h1_rf']
    cap = run_capturing(graph, {'emb': emb, 'pmask': pmask, 'tadd': tadd}, wanted)

    # reference stages for the same rows
    x = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(ids)]
    ref_ln = _ref.ln(x, t['encoder.embeddings.norm.weight'])
    qkv = ref_ln @ t['encoder.layers.0.attn.Wqkv.weight'].T
    q_r = qkv.reshape(n, 3, H, HD)[:, 0].transpose(1, 0, 2)  # [h, n, d]
    k_r = qkv.reshape(n, 3, H, HD)[:, 1].transpose(1, 0, 2)
    cos, sin = _ref.rope_tables(n, model.theta_local)
    q_ref = _ref.apply_rope(q_r / 8.0, cos, sin).transpose(1, 0, 2).reshape(n, dim)
    k_ref = _ref.apply_rope(k_r, cos, sin).transpose(1, 0, 2).reshape(n, dim)

    def cmp(name, graph, ref, rows=n, tol=0.05):
        g = np.asarray(graph, np.float32)
        r = np.asarray(ref, np.float32)
        if g.ndim == 3 and g.shape[0] == B:
            g = g[0]
        if r.ndim == 3:
            r = r[0]
        g, r = g[:rows], r[:rows] if r.shape[0] >= rows else r
        if g.shape != r.shape:
            print('%-10s SHAPE graph %s vs ref %s' % (name, g.shape, r.shape))
            return False
        d = np.abs(g - r).max()
        print('%-10s max|delta| %.6f   (norms g=%.2f r=%.2f)' % (name, d, np.linalg.norm(g), np.linalg.norm(r)))
        return d < tol

    # reference attention for head 0 of layer 0
    sc = (q_r[0] @ k_r[0].T)  # [n, n] head 0
    pos = np.arange(n)
    dist = np.abs(pos[:, None] - pos[None, :])
    sc_local = np.where(dist > _ref.LOCAL_WINDOW, -np.inf, sc)
    a0 = _ref.softmax(sc_local, -1) @ v_r0 if False else None
    v_r = qkv.reshape(n, 3, 12, 64)[:, 2].transpose(1, 0, 2)
    att0 = _ref.softmax(sc_local, -1) @ v_r[0]  # [n, 64] head 0
    from laya_numpy_ref import ln as _ln  # noqa -- already loaded as module
    # layer 0 full reference
    res = ref_ln
    q_ = qkv.reshape(n, 3, 12, 64)[:, 0].transpose(1, 0, 2)
    k_ = qkv.reshape(n, 3, 12, 64)[:, 1].transpose(1, 0, 2)
    qr_ = _ref.apply_rope(q_ / 8.0, cos, sin)
    kr_ = _ref.apply_rope(k_, cos, sin)
    scores = qr_ @ kr_.transpose(0, 2, 1)
    scores = np.where(dist > _ref.LOCAL_WINDOW, -np.inf, scores)
    attn = _ref.softmax(scores, -1) @ v_r
    a = attn.transpose(1, 0, 2).reshape(n, dim)
    a = a @ t['encoder.layers.0.attn.Wo.weight'].T
    x1 = res + a
    h = _ref.ln(x1, t['encoder.layers.0.mlp_norm.weight'])
    wi = h @ t['encoder.layers.0.mlp.Wi.weight'].T
    gate, up = wi[..., :1152], wi[..., 1152:]
    m = (_ref.gelu_erf(gate) * up) @ t['encoder.layers.0.mlp.Wo.weight'].T
    x2 = x1 + m

    ok = cmp('embnorm', cap['embnorm'], ref_ln)
    ok = cmp('l0_qkv', cap['l0_qkv'], qkv)
    ok = cmp('l0_rq', cap['l0_rq'], q_ref)
    ok = cmp('l0_rk', cap['l0_rk'], k_ref)
    ok = cmp('l0_sc0', cap['l0_sc0'], sc_local, tol=0.05)
    ok = cmp('l0_pm0', cap['l0_pm0'], sc_local, tol=0.05)
    ok = cmp('l0_p3_0', cap['l0_p3_0'], _ref.softmax(sc_local, -1), tol=0.05)
    ok = cmp('l0_of0', cap['l0_of0'], att0, tol=0.05)
    ok = cmp('l0_wo', cap['l0_wo'], a, tol=0.05)
    ok = cmp('l0_ra', cap['l0_ra'], x1, tol=0.05)
    ok = cmp('l0_wi', cap['l0_wi'], wi, tol=0.05)
    ok = cmp('l0_gs', cap['l0_gs'], gate, tol=0.05)
    if 'l0_g' in cap:
        ok = cmp('l0_g', cap['l0_g'], _ref.gelu_erf(gate), tol=0.05)
    if 'l0_gm' in cap:
        ok = cmp('l0_gm', cap['l0_gm'], _ref.gelu_erf(gate) * up, tol=0.05)
    ok = cmp('l0_rm', cap['l0_rm'], x2, tol=0.05)

    # layer 1's early stages, before the full-layer reference below
    if 'l1_qkv' in cap:
        an1 = 'encoder.layers.1.attn_norm.weight'
        try:
            h1 = _ref.ln(x2, t[an1])
        except KeyError:
            h1 = x2
        qkv1 = h1 @ t['encoder.layers.1.attn.Wqkv.weight'].T
        ok = cmp('l1_qkv', cap['l1_qkv'], qkv1, tol=0.05)
        q1_ = qkv1.reshape(n, 3, 12, 64)[:, 0].transpose(1, 0, 2)
        k1_ = qkv1.reshape(n, 3, 12, 64)[:, 1].transpose(1, 0, 2)
        cos1, sin1 = _ref.rope_tables(n, 160000.0)
        q1r = _ref.apply_rope(q1_ / 8.0, cos1, sin1).transpose(1, 0, 2).reshape(n, dim)
        k1r = _ref.apply_rope(k1_, cos1, sin1).transpose(1, 0, 2).reshape(n, dim)
        ok = cmp('l1_rq', cap['l1_rq'], q1r, tol=0.05)
        ok = cmp('l1_rk', cap['l1_rk'], k1r, tol=0.05)
        if 'l1_sc_0' in cap:
            gsc = np.asarray(cap['l1_sc_0'], np.float32).reshape(B, 192, 192)[0, :n, :n]
            rsc = q1r.reshape(n, 12, 64)[:, 0] @ k1r.reshape(n, 12, 64)[:, 0].T / 8.0 if False else None
            heads_sc = _ref.apply_rope(q1_ / 8.0, cos1, sin1)[0] @ _ref.apply_rope(k1_, cos1, sin1)[0].T
            print('l1_sc_0   max|delta| %.6f (real block)' % np.abs(gsc - heads_sc).max())
        if 'l1_wo' in cap:
            v1_ = qkv1.reshape(n, 3, 12, 64)[:, 2].transpose(1, 0, 2)
            sc1 = _ref.apply_rope(q1_ / 8.0, cos1, sin1) @ _ref.apply_rope(k1_, cos1, sin1).transpose(0, 2, 1)
            sc1 = np.where(dist > _ref.LOCAL_WINDOW, -np.inf, sc1)
            att1 = _ref.softmax(sc1, -1) @ v1_
            a1 = att1.transpose(1, 0, 2).reshape(n, dim) @ t['encoder.layers.1.attn.Wo.weight'].T
            ok = cmp('l1_wo', cap['l1_wo'], a1, tol=0.05)

    # layer 1 and on, mirroring the reference forward
    def ref_layer(i, xin):
        res = xin
        try:
            anw = t['encoder.layers.%d.attn_norm.weight' % i]
        except KeyError:
            h = xin
        else:
            h = _ref.ln(xin, anw)
        qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
        q_, k_ = qkv.reshape(n, 3, 12, 64)[:, 0].transpose(1, 0, 2), qkv.reshape(n, 3, 12, 64)[:, 1].transpose(1, 0, 2)
        v_ = qkv.reshape(n, 3, 12, 64)[:, 2].transpose(1, 0, 2)
        cos_, sin_ = _ref.rope_tables(n, 160000.0)
        qr_, kr_ = _ref.apply_rope(q_ / 8.0, cos_, sin_), _ref.apply_rope(k_, cos_, sin_)
        scores = qr_ @ kr_.transpose(0, 2, 1)
        scores = np.where(dist > _ref.LOCAL_WINDOW, -np.inf, scores)
        attn = _ref.softmax(scores, -1) @ v_
        a = attn.transpose(1, 0, 2).reshape(n, dim) @ t['encoder.layers.%d.attn.Wo.weight' % i].T
        x1 = res + a
        hh = _ref.ln(x1, t['encoder.layers.%d.mlp_norm.weight' % i])
        wi = hh @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
        gate, up = wi[..., :1152], wi[..., 1152:]
        m = (_ref.gelu_erf(gate) * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
        return x1 + m

    x = x2
    for i in range(1, layers):
        x = ref_layer(i, x)
        if 'l%d_rm' % i in cap:
            ok = cmp('l%d_rm' % i, cap['l%d_rm' % i], x, tol=0.05)
    xf = _ref.ln(x, t['encoder.final_norm.weight'])
    if 'final' in cap:
        ok = cmp('final', cap['final'], xf, tol=0.05)
    xt = xf + t['type_emb.weight'][0][None, :]
    if 'type' in cap:
        ok = cmp('type', cap['type'], xt, tol=0.05)

    def ref_head(hl, xin):
        pth = 'head.layers.%d.' % hl
        res = xin
        h = _ref.ln(xin, t[pth + 'norm1.weight'], t[pth + 'norm1.bias'])
        qkv = h @ t[pth + 'self_attn.in_proj_weight'].T + t[pth + 'self_attn.in_proj_bias']
        q_, k_, v_ = (qkv.reshape(n, 3, 12, 64)[:, i].transpose(1, 0, 2) for i in range(3))
        a = _ref.softmax(q_ / 8.0 @ k_.transpose(0, 2, 1), -1) @ v_
        a = a.transpose(1, 0, 2).reshape(n, dim) @ t[pth + 'self_attn.out_proj.weight'].T + t[pth + 'self_attn.out_proj.bias']
        x1 = res + a
        h = _ref.ln(x1, t[pth + 'norm2.weight'], t[pth + 'norm2.bias'])
        ff = np.maximum(h @ t[pth + 'linear1.weight'].T + t[pth + 'linear1.bias'], 0)
        ff = ff @ t[pth + 'linear2.weight'].T + t[pth + 'linear2.bias']
        return x1 + ff

    xh = xt
    for hl in range(2):
        xh = ref_head(hl, xh)
        if 'h%d_n1' % hl in cap:
            ok = cmp('h%d_n1' % hl, cap['h%d_n1' % hl], _ref.ln(xt if hl == 0 else xh_prev, t['head.layers.%d.norm1.weight' % hl], t['head.layers.%d.norm1.bias' % hl]), tol=0.05)
        if 'h%d_ip' % hl in cap:
            ok = cmp('h%d_ip' % hl, cap['h%d_ip' % hl], None, tol=0.05) if False else None
        if 'h%d_ra' % hl in cap:
            ok = cmp('h%d_ra' % hl, cap['h%d_ra' % hl], (xh if False else None), tol=0.05) if False else None
        if 'h%d_rf' % hl in cap:
            ok = cmp('h%d_rf' % hl, cap['h%d_rf' % hl], xh, tol=0.05)
        xh_prev = xh
    print('stages', 'consistent' if ok else 'DIVERGE above')


if __name__ == '__main__':
    main()
