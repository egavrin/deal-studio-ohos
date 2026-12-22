#!/usr/bin/env python3
"""Analyze the A/B token campaign: per-prompt, per-stage token usage,
with the local Jev vs the all-cloud selection.

Reads the run log (JSONL), takes the records from the campaign window
(the last N records), groups by prompt, and breaks the tokens down by
stage: planning (the plan of needs), selection (the Jev questions --
local vs cloud), composing (the side calls), code generation (the
writer attempts).
"""
import json
import sys
from collections import defaultdict

recs = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
start = int(sys.argv[2]) if len(sys.argv) > 2 else 0
recs = recs[start:]

# group by prompt (the campaign's 6 prompts, in order)
BY_PROMPT = defaultdict(list)
for r in recs:
    p = (r.get('prompt') or '').strip()
    if p:
        BY_PROMPT[p].append(r)

def stage_split(r):
    """The per-stage token split for one record."""
    out = {
        'plan_in': 0, 'plan_out': 0,
        'compose_in': 0, 'compose_out': 0,
        'writer_in': 0, 'writer_out': 0,
        'sel_cloud_in': 0, 'sel_cloud_out': 0,
        'sel_local_q': 0, 'sel_local_answered': 0,
        'total_in': r.get('inputTokens') or 0,
        'total_out': r.get('outputTokens') or 0,
        'cache_hit': r.get('cacheHitTokens') or 0,
    }
    for sc in r.get('stageCalls') or []:
        p = (sc.get('purpose') or '').lower()
        i = sc.get('inputTokens') or 0
        o = sc.get('outputTokens') or 0
        if 'plan of needs' in p:
            out['plan_in'] += i; out['plan_out'] += o
        elif 'program' in p or 'writer' in p:
            out['writer_in'] += i; out['writer_out'] += o
        else:
            out['compose_in'] += i; out['compose_out'] += o
    for c in r.get('selectorCalls') or []:
        b = c.get('backend')
        if b == 'llm' or b == 'jev-proxy':
            out['sel_cloud_in'] += c.get('inputTokens') or 0
            out['sel_cloud_out'] += c.get('outputTokens') or 0
    out['sel_local_q'] = r.get('localDecisionQuestions') or 0
    out['sel_local_answered'] = r.get('localDecisionAnswered') or 0
    return out

# the per-prompt table
print('=' * 110)
print('PER-PROMPT: the stage-level tokens (in / out)')
print('=' * 110)
for prompt, rs in BY_PROMPT.items():
    for r in rs:
        s = stage_split(r)
        local = (r.get('localDecisionCalls') or 0) > 0
        arm = 'LOCAL ' if local else 'CLOUD '
        print('%s %-52s' % (arm, prompt[:52]))
        print('   plan      %6d / %4d      compose %6d / %4d      writer %6d / %4d' % (
            s['plan_in'], s['plan_out'], s['compose_in'], s['compose_out'],
            s['writer_in'], s['writer_out']))
        print('   selection cloud %6d / %4d      local Jev: %d q / %d answered' % (
            s['sel_cloud_in'], s['sel_cloud_out'], s['sel_local_q'], s['sel_local_answered']))
        print('   TOTAL     %6d / %4d      (cache hit %d)   compiled=%s  %s  %.0f s' % (
            s['total_in'], s['total_out'], s['cache_hit'], r.get('compiled'),
            (r.get('verdict') or '')[:20], (r.get('elapsedMs') or 0) / 1000))
        print()

# the arm-level aggregates
print('=' * 110)
print('ARM AGGREGATES (mean per generation)')
print('=' * 110)
arms = defaultdict(list)
for prompt, rs in BY_PROMPT.items():
    for r in rs:
        local = (r.get('localDecisionCalls') or 0) > 0
        arms['LOCAL' if local else 'CLOUD'].append(stage_split(r))
for arm, ss in sorted(arms.items()):
    n = len(ss)
    def m(k): return sum(s[k] for s in ss) / n
    print('%s arm (%d generations):' % (arm, n))
    print('   plan      in %7.0f   out %6.0f' % (m('plan_in'), m('plan_out')))
    print('   selection in %7.0f   out %6.0f   (cloud Jev)' % (m('sel_cloud_in'), m('sel_cloud_out')))
    print('             local questions %.0f, answered %.0f' % (m('sel_local_q'), m('sel_local_answered')))
    print('   compose   in %7.0f   out %6.0f' % (m('compose_in'), m('compose_out')))
    print('   writer    in %7.0f   out %6.0f' % (m('writer_in'), m('writer_out')))
    print('   TOTAL     in %7.0f   out %6.0f   (cache hit %.0f)' % (m('total_in'), m('total_out'), m('cache_hit')))
    print()

json.dump({p: [stage_split(r) for r in rs] for p, rs in BY_PROMPT.items()},
          open(sys.argv[3] if len(sys.argv) > 3 else '/tmp/ab-analysis.json', 'w'), indent=1)
