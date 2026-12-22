import importlib.util, json, glob, ast
import numpy as np
from tokenizers import Tokenizer

spec = importlib.util.spec_from_file_location('ref', 'tools/local-jev/eval/laya-numpy-ref.py')
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

def rope_tables_offset(seq, theta, offset):
    inv = 1.0 / theta ** (np.arange(0, 64, 2, dtype=np.float32) / 64)
    t = (np.arange(seq, dtype=np.float32)[:, None] + offset) * inv[None, :]
    return np.cos(t), np.sin(t)

def encode_prefix(model, state_ids):
    t = model.t; seq = len(state_ids)
    x = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(state_ids)]
    x = ref.ln(x, t['encoder.embeddings.norm.weight'])
    cache = []
    for i in range(model.nlayers):
        local = (i % model.global_every) != 0
        theta = model.theta_local if local else model.theta_global
        cos, sin = ref.rope_tables(seq, theta)
        res = x
        an = 'encoder.layers.%d.attn_norm.weight' % i
        try: anw = t[an]
        except KeyError: h = x
        else: h = ref.ln(x, anw)
        qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
        qkv = qkv.reshape(seq, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        q = ref.apply_rope(q, cos, sin); k = ref.apply_rope(k, cos, sin)
        cache.append((k.copy(), v.copy()))
        scores = q @ k.transpose(0, 2, 1)
        if local:
            pos = np.arange(seq); dist = np.abs(pos[:, None] - pos[None, :])
            scores = np.where(dist > 64, -np.inf, scores)
        a = ref.softmax(scores, -1) @ v
        a = a.transpose(1, 0, 2).reshape(seq, 768)
        a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
        x = res + a
        res = x
        h = ref.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
        wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
        gate, up = wi[..., :1152], wi[..., 1152:]
        m = (ref.gelu_erf(gate) * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
        x = res + m
    return cache, ref.ln(x, t['encoder.final_norm.weight'])

def forward_with_prefix(model, question_ids, cache):
    t = model.t
    q_len = len(question_ids); prefix_len = cache[0][0].shape[1]; total_len = prefix_len + q_len
    x = t['encoder.embeddings.tok_embeddings.weight'][np.asarray(question_ids)]
    x = ref.ln(x, t['encoder.embeddings.norm.weight'])
    for i in range(model.nlayers):
        local = (i % model.global_every) != 0
        theta = model.theta_local if local else model.theta_global
        cos, sin = rope_tables_offset(q_len, theta, prefix_len)
        res = x
        an = 'encoder.layers.%d.attn_norm.weight' % i
        try: anw = t[an]
        except KeyError: h = x
        else: h = ref.ln(x, anw)
        qkv = h @ t['encoder.layers.%d.attn.Wqkv.weight' % i].T
        qkv = qkv.reshape(q_len, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        q = ref.apply_rope(q, cos, sin); k = ref.apply_rope(k, cos, sin)
        k_full = np.concatenate([cache[i][0], k], axis=1)
        v_full = np.concatenate([cache[i][1], v], axis=1)
        scores = q @ k_full.transpose(0, 2, 1)
        if local:
            pos_q = np.arange(prefix_len, prefix_len + q_len)
            pos_all = np.arange(total_len)
            dist = np.abs(pos_q[:, None] - pos_all[None, :])
            scores = np.where(dist > 64, -np.inf, scores)
        a = ref.softmax(scores, -1) @ v_full
        a = a.transpose(1, 0, 2).reshape(q_len, 768)
        a = a @ t['encoder.layers.%d.attn.Wo.weight' % i].T
        x = res + a
        res = x
        h = ref.ln(x, t['encoder.layers.%d.mlp_norm.weight' % i])
        wi = h @ t['encoder.layers.%d.mlp.Wi.weight' % i].T
        gate, up = wi[..., :1152], wi[..., 1152:]
        m = (ref.gelu_erf(gate) * up) @ t['encoder.layers.%d.mlp.Wo.weight' % i].T
        x = res + m
    return ref.ln(x, t['encoder.final_norm.weight'])

def run_head(model, x):
    t = model.t
    x = x + t['type_emb.weight'][0][None, :]
    for hl in range(2):
        p = 'head.layers.%d.' % hl
        seq = x.shape[0]; res = x
        h = ref.ln(x, t[p + 'norm1.weight'], t[p + 'norm1.bias'])
        qkv = h @ t[p + 'self_attn.in_proj_weight'].T + t[p + 'self_attn.in_proj_bias']
        qkv = qkv.reshape(seq, 3, 12, 64)
        q, k, v = qkv[:, 0], qkv[:, 1], qkv[:, 2]
        q, k, v = (a.transpose(1, 0, 2) for a in (q, k, v))
        q = q / 8.0
        a = ref.softmax(q @ k.transpose(0, 2, 1), -1) @ v
        a = a.transpose(1, 0, 2).reshape(seq, 768)
        a = a @ t[p + 'self_attn.out_proj.weight'].T + t[p + 'self_attn.out_proj.bias']
        x = res + a; res = x
        h = ref.ln(x, t[p + 'norm2.weight'], t[p + 'norm2.bias'])
        ff = np.maximum(h @ t[p + 'linear1.weight'].T + t[p + 'linear1.bias'], 0)
        ff = ff @ t[p + 'linear2.weight'].T + t[p + 'linear2.bias']
        x = res + ff
    return x

model = ref.Model('.local-jev/bundle-ft11-prefix')
tok = Tokenizer.from_file('.local-jev/bundle-ft11-prefix/tokenizer.json')

def softmax_t(logits, T=2.2):
    ks = list(logits)
    scaled = {k: v / T for k, v in logits.items()}
    top = max(scaled.values())
    e = {k: pow(2.718281828, v - top) for k, v in scaled.items()}
    z = sum(e.values())
    return {k: v / z for k, v in e.items()}

spec2 = importlib.util.spec_from_file_location('hf', 'tools/local-jev/eval/head-finetune.py')
hf = importlib.util.module_from_spec(spec2); spec2.loader.exec_module(hf)
cfg = hf.SeqConfig('.local-jev/laya-base/tokenizer')

tier = json.load(open('.local-jev/bundle-ft11-prefix/laya-manifest.json'))['calibration']['types']

results = {}
for bf in sorted(glob.glob('/tmp/eval/bodies/*.json')):
    body = json.load(open(bf))
    cloud_path = bf.replace('/bodies/', '/cloud/')
    import os
    if not os.path.exists(cloud_path): continue
    cloud_answers = (json.load(open(cloud_path)).get('answers') or {})
    state = body.get('state', '')
    if not state: continue
    state_tokens = tok.encode(state, add_special_tokens=False).ids
    prefix_ids = [cfg.cls] + state_tokens + [cfg.sep]
    cache, prefix_hidden = encode_prefix(model, prefix_ids)
    prefix_len = len(prefix_ids)
    bname = bf.split('/')[-1].replace('.json', '')
    results[bname] = {}
    for key, q in body.get('questions', {}).items():
        ans = cloud_answers.get(key)
        if not isinstance(ans, dict) or 'choice' not in ans: continue
        expected = ans['choice']
        crit = q.get('criteria') or {}
        if isinstance(crit, str): crit = ast.literal_eval(crit)
        opts = sorted(crit.items()) if q.get('type') != 'noul' else [('false', crit.get('false','')), ('true', crit.get('true',''))]
        def toks(text):
            return tok.encode(text.replace(cfg.mask_str, ' '), add_special_tokens=False).ids
        instr = toks('%s question: %s' % (q.get('type', 'choice'), q.get('instructions', '')))
        q_ids = [cfg.cls] + instr + [cfg.sep]; q_m = []
        for oid, desc in opts:
            ot = toks(' %s: %s' % (oid, desc))
            q_m.append(len(q_ids)); q_ids.append(cfg.mask); q_ids.extend(ot)
        q_ids.append(cfg.sep)
        q_h = forward_with_prefix(model, q_ids, cache)
        x = np.concatenate([prefix_hidden, q_h], axis=0)
        x_head = run_head(model, x)
        logits = model.marker_logits(x_head, [m + prefix_len for m in q_m])
        p = softmax_t(dict(zip([o[0] for o in opts], logits)))
        pick = max(p, key=p.get)
        conf = p[pick]
        results[bname][key] = {
            'type': key.split('.')[0], 'cloud': expected, 'local_pick': pick,
            'local_conf': float(conf), 'agree': expected == pick,
        }

print('=== ft11-prefix (prefix layout, the engine path) vs the expected answers')
print('   fixture bodies, T=2.2 + the ft10 per-type gates')
by_type = {}
for b, qs in results.items():
    for k, r in qs.items():
        by_type.setdefault(r['type'], []).append(r)
total_served = total_ok = total_all = total_agree = 0
for t in sorted(by_type):
    rs = by_type[t]
    gate = tier.get(t, 0.71)
    served = [r for r in rs if r['local_conf'] >= gate]
    ok = [r for r in served if r['agree']]
    agree_all = sum(1 for r in rs if r['agree'])
    total_served += len(served); total_ok += len(ok); total_all += len(rs); total_agree += agree_all
    print('  %-10s all %2d/%2d (%3.0f%%)   served(>=%.2f) %2d/%2d (%3.0f%%)' % (
        t, agree_all, len(rs), 100*agree_all/len(rs), gate,
        len(ok), len(served), 100*len(ok)/max(1, len(served))))
print('  %-10s all %d/%d (%3.0f%%)   served %d/%d (%3.0f%%)' % (
    'TOTAL', total_agree, total_all, 100*total_agree/total_all,
    total_ok, total_served, 100*total_ok/max(1, total_served)))
json.dump(results, open('/tmp/ft11-prefix-parity.json', 'w'), indent=1)
