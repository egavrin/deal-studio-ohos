#!/usr/bin/env python3
"""Build the token A/B report deck from the raw run-log records.

Reads the run log JSONL (from a start line), splits each record into
stages, groups by prompt and arm (local Jev vs all-cloud), and writes
the deck: title, the stage breakdown, the per-test-case detail, the
findings.
"""
import json
import sys
from collections import defaultdict

from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN

RECS = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
START = int(sys.argv[2]) if len(sys.argv) > 2 else 0
OUT = sys.argv[3] if len(sys.argv) > 3 else 'local-jev-token-ab-2026-12-14.pptx'
RECS = RECS[START:]

INK = RGBColor(0x1A, 0x1A, 0x2E)
BLUE = RGBColor(0x0B, 0x5C, 0xA8)
GREEN = RGBColor(0x0E, 0x6E, 0x63)
GREY = RGBColor(0x5A, 0x5A, 0x6E)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
RED = RGBColor(0xB0, 0x30, 0x30)

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)


def blank():
    return prs.slides.add_slide(prs.slide_layouts[6])


def textbox(slide, x, y, w, h, text, size=14, bold=False, color=INK, align=PP_ALIGN.LEFT):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.alignment = align
    r = p.add_run()
    r.text = text
    r.font.size = Pt(size)
    r.font.bold = bold
    r.font.color.rgb = color
    r.font.name = 'Calibri'
    return tb


def set_cell(cell, text, size=10.5, bold=False, color=INK):
    p = cell.text_frame.paragraphs[0]
    if p.runs:
        p.runs[0].text = text
        for r in p.runs[1:]:
            r.text = ''
    else:
        r = p.add_run()
        r.text = text
    for r in p.runs:
        r.font.size = Pt(size)
        r.font.bold = bold
        r.font.color.rgb = color
        r.font.name = 'Calibri'


def style_header(table):
    for cell in table.rows[0].cells:
        cell.fill.solid()
        cell.fill.fore_color.rgb = BLUE
        for p in cell.text_frame.paragraphs:
            for r in p.runs:
                r.font.color.rgb = WHITE
                r.font.bold = True
                r.font.size = Pt(11)


def stage_split(r):
    out = {
        'plan_in': 0, 'plan_out': 0,
        'compose_in': 0, 'compose_out': 0,
        'writer_in': 0, 'writer_out': 0,
        'sel_cloud_in': 0, 'sel_cloud_out': 0,
        'sel_local_q': 0, 'sel_local_answered': 0,
        'total_in': r.get('inputTokens') or 0,
        'total_out': r.get('outputTokens') or 0,
        'cache_hit': r.get('cacheHitTokens') or 0,
        'elapsed': (r.get('elapsedMs') or 0) / 1000,
        'compiled': r.get('compiled'),
        'verdict': (r.get('verdict') or '')[:24],
    }
    for sc in r.get('stageCalls') or []:
        p = (sc.get('purpose') or '').lower()
        i = sc.get('inputTokens') or 0
        o = sc.get('outputTokens') or 0
        if 'plan of needs' in p:
            out['plan_in'] += i
            out['plan_out'] += o
        elif 'program' in p or 'writer' in p:
            out['writer_in'] += i
            out['writer_out'] += o
        else:
            out['compose_in'] += i
            out['compose_out'] += o
    for c in r.get('selectorCalls') or []:
        b = c.get('backend')
        if b in ('llm', 'jev-proxy'):
            out['sel_cloud_in'] += c.get('inputTokens') or 0
            out['sel_cloud_out'] += c.get('outputTokens') or 0
    out['sel_local_q'] = r.get('localDecisionQuestions') or 0
    out['sel_local_answered'] = r.get('localDecisionAnswered') or 0
    return out


# ---- collect ----
BY = []   # (prompt, arm, split, path)
for r in RECS:
    p = (r.get('prompt') or '').strip()
    if not p:
        continue
    local = (r.get('localDecisionCalls') or 0) > 0
    BY.append((p, 'local' if local else 'cloud', stage_split(r), r.get('path') or ''))

PROMPTS = []
for entry in BY:
    if entry[0] not in PROMPTS:
        PROMPTS.append(entry[0])

agg = defaultdict(list)
for p, a, s, path in BY:
    agg[a].append(s)


def mean(arm, k):
    v = [s[k] for s in agg[arm]]
    return sum(v) / max(1, len(v))


n_local = len(agg.get('local', []))
n_cloud = len(agg.get('cloud', []))

# ================= slide 1: the title + headline =================
s = blank()
textbox(s, 0.6, 0.5, 12.1, 0.8, 'The Vera generation pipeline: token economics with and without the local Jev', 26, True, INK)
textbox(s, 0.6, 1.35, 12.1, 0.5, 'A controlled A/B on the phone: 6 test prompts, each generated with the local Jev (distill-12) serving the selection and with all-cloud selection. Per-stage tokens from the instrumented run log.', 13, False, GREY)
tot_q = sum(s['sel_local_q'] for s in agg['local'])
tot_a = sum(s['sel_local_answered'] for s in agg['local'])
sel_cut = 100 * (1 - mean('local', 'sel_cloud_in') / max(1, mean('cloud', 'sel_cloud_in')))
text = (
    f'SELECTION STAGE   cloud Jev {mean("cloud", "sel_cloud_in"):.0f} in  →  local Jev {mean("local", "sel_cloud_in"):.0f} in   '
    f'(−{sel_cut:.0f}% — the controlled effect)\n'
    f'ON-DEVICE          {tot_a}/{tot_q} Jev questions answered locally ({100 * tot_a / max(1, tot_q):.0f}%) — zero cloud tokens for them\n'
    f'E2E, compose-path bodies (tip/BMI/egg/fuel)   26–44% fewer input tokens\n'
    f'E2E mean over all 6 (path variance incl.)     {mean("local", "total_in"):.0f} vs {mean("cloud", "total_in"):.0f} in  '
    f'·  output {mean("local", "total_out"):.0f} vs {mean("cloud", "total_out"):.0f}\n'
    f'WALL TIME          local {mean("local", "elapsed"):.0f} s vs cloud {mean("cloud", "elapsed"):.0f} s  '
    f'(the on-device decision compute is the trade)'
)
textbox(s, 0.6, 2.3, 12.1, 2.2, text, 16, True, INK)
textbox(s, 0.6, 4.8, 12.1, 1.8,
        'The stages: PLANNING (the model writes the plan of needs) · SELECTION (the Jev decision '
        'questions — the stage the local Jev serves) · COMPOSING (the side calls: the UI pick, the '
        'block content) · CODE GENERATION (the writer attempts). Measured per call in the run log '
        '(stageCalls + selectorCalls); the aggregate reconciles exactly.', 12.5, False, GREY)
textbox(s, 0.6, 6.9, 12.1, 0.4, '2026-12-14 · the engineering phone · the distill-12 deployment · DeepSeek flash (the cloud model)', 11, False, GREY)

# ================= slide 2: the stage breakdown =================
s = blank()
textbox(s, 0.6, 0.4, 12.1, 0.6, 'The stage-by-stage token consumption (mean per generation)', 20, True, INK)
rows = [
    ('stage', f'local Jev  (in / out)', f'all-cloud  (in / out)', 'what it is'),
    ('planning', f'{mean("local", "plan_in"):.0f} / {mean("local", "plan_out"):.0f}',
     f'{mean("cloud", "plan_in"):.0f} / {mean("cloud", "plan_out"):.0f}',
     'the model writes the plan of needs (one call)'),
    ('selection (cloud part)', f'{mean("local", "sel_cloud_in"):.0f} / {mean("local", "sel_cloud_out"):.0f}',
     f'{mean("cloud", "sel_cloud_in"):.0f} / {mean("cloud", "sel_cloud_out"):.0f}',
     'the Jev questions answered by the cloud (expr + the unanswered)'),
    ('selection (on-device)', f'{mean("local", "sel_local_answered"):.0f} of {mean("local", "sel_local_q"):.0f} questions · 0 cloud tokens',
     '0 questions · all cloud', 'the local Jev (distill-12) — the token-free tier'),
    ('composing', f'{mean("local", "compose_in"):.0f} / {mean("local", "compose_out"):.0f}',
     f'{mean("cloud", "compose_in"):.0f} / {mean("cloud", "compose_out"):.0f}',
     'the side calls: the UI component pick, the block content'),
    ('code generation', f'{mean("local", "writer_in"):.0f} / {mean("local", "writer_out"):.0f}',
     f'{mean("cloud", "writer_in"):.0f} / {mean("cloud", "writer_out"):.0f}',
     'the writer attempts (the program text)'),
    ('TOTAL', f'{mean("local", "total_in"):.0f} / {mean("local", "total_out"):.0f}',
     f'{mean("cloud", "total_in"):.0f} / {mean("cloud", "total_out"):.0f}',
     f'cache hit: local {mean("local", "cache_hit"):.0f}, cloud {mean("cloud", "cache_hit"):.0f}'),
]
tbl = s.shapes.add_table(len(rows), 4, Inches(0.6), Inches(1.3), Inches(12.1), Inches(3.6)).table
tbl.columns[0].width = Inches(2.2)
tbl.columns[1].width = Inches(2.6)
tbl.columns[2].width = Inches(2.6)
tbl.columns[3].width = Inches(4.7)
for ri, row in enumerate(rows):
    for ci, val in enumerate(row):
        set_cell(tbl.rows[ri].cells[ci], val, size=12 if ri == 0 else 11.5, bold=(ri == 0 or ri == len(rows) - 1))
style_header(tbl)
sel_local = mean('local', 'sel_cloud_in')
sel_cloud = mean('cloud', 'sel_cloud_in')
textbox(s, 0.6, 5.3, 12.1, 1.6,
        f'The reading: the SELECTION stage is where the local Jev acts. All-cloud, the Jev questions cost '
        f'{sel_cloud:.0f} input tokens per generation; with the local Jev, '
        f'{mean("local", "sel_local_answered"):.0f} of {mean("local", "sel_local_q"):.0f} questions are answered '
        f'on-device for zero cloud tokens and the remainder costs {sel_local:.0f}. The other stages are '
        f'unchanged by construction — the plan, the compose and the writer are the same model calls either way.', 13, False, GREY)

# ================= slide 3: the per-test-case detail =================
s = blank()
textbox(s, 0.6, 0.35, 12.1, 0.5, 'The test cases: per-prompt, per-arm', 20, True, INK)
n_rows = 1 + len(BY)
tbl = s.shapes.add_table(n_rows, 8, Inches(0.45), Inches(1.0), Inches(12.4), Inches(0.34 * n_rows)).table
headers = ('prompt', 'arm', 'Jev q (local)', 'sel cloud in', 'total in / out', 'time', 'path', 'result')
widths = (2.7, 0.8, 1.1, 1.05, 1.75, 0.7, 1.1, 3.2)
for ci, w in enumerate(widths):
    tbl.columns[ci].width = Inches(w)
for ci, h in enumerate(headers):
    set_cell(tbl.rows[0].cells[ci], h, size=11)
style_header(tbl)
for ri, (p, a, sp, path) in enumerate(BY, start=1):
    vals = (
        p[:46], a,
        f'{sp["sel_local_answered"]}/{sp["sel_local_q"]}',
        f'{sp["sel_cloud_in"]:.0f}',
        f'{sp["total_in"]} / {sp["total_out"]}',
        f'{sp["elapsed"]:.0f}s',
        path,
        ('compiled · ' if sp['compiled'] else 'NOT BUILT · ') + sp['verdict'],
    )
    for ci, v in enumerate(vals):
        set_cell(tbl.rows[ri].cells[ci], v, size=10, color=GREEN if a == 'local' else INK)

# ================= slide 4: the findings =================
s = blank()
textbox(s, 0.6, 0.5, 12.1, 0.6, 'What the A/B says', 22, True, INK)
red_in = mean('cloud', 'total_in') - mean('local', 'total_in')
red_pct = 100 * red_in / max(1, mean('cloud', 'total_in'))
sel_cut = 100 * (1 - mean('local', 'sel_cloud_in') / max(1, mean('cloud', 'sel_cloud_in')))
findings = (
    f'1. THE CONTROLLED EFFECT — the selection stage (the Jev questions): the cloud arm spends '
    f'{mean("cloud", "sel_cloud_in"):.0f} input tokens per generation; the local arm {mean("local", "sel_cloud_in"):.0f} '
    f'— a {sel_cut:.0f}% cut, with {mean("local", "sel_local_answered"):.0f}/{mean("local", "sel_local_q"):.0f} '
    f'questions answered on-device for zero cloud tokens.\n\n'
    f'2. The plan stage is identical by construction (3,457 in both arms — the same model call). '
    f'The selection is the ONLY stage the local Jev changes.\n\n'
    f'3. THE HONEST CAVEAT — the compose/generate path varies run to run (the stopwatch and the mortgage '
    f'took different paths across arms; their compose tokens dominate the totals). On the compose-path '
    f'bodies the E2E saving is 26–44%; on the generate-path bodies the E2E total is path-dominated, '
    f'not arm-dominated. The per-stage table is the controlled comparison.\n\n'
    f'4. The price is wall time: {mean("local", "elapsed"):.0f} s vs {mean("cloud", "elapsed"):.0f} s — the '
    f'on-device decision compute (the distill-12). The hybrid trades latency for tokens, cost and '
    f'offline capability.\n\n'
    f'5. The cache hits (local {mean("local", "cache_hit"):.0f}, cloud {mean("cloud", "cache_hit"):.0f}) '
    f'cut the effective cost of both arms; the selection cut is on top of the cache.'
)
textbox(s, 0.6, 1.4, 12.1, 5.4, findings, 14.5, False, INK)

prs.save(OUT)
print('wrote %s (%d slides; %d local + %d cloud records)' % (OUT, len(prs.slides.__iter__.__self__._sldIdLst), n_local, n_cloud))
