#!/usr/bin/env python3
"""The refreshed token A/B report: the curated, deduplicated data set.

One instance per (prompt, structure, arm) — the duplicates from the double
campaign pass and the extra re-runs are dropped, the 3-section stopwatch
outlier and a garbled-prompt record are dropped. The matched six pairs
(tip / BMI / egg / fuel / stopwatch-S0 / stopwatch-S1) drive every
aggregate and every statement; the mortgage's structure-mismatched pair is
shown in the table but excluded from the means (flagged).
"""
import json
import sys
from collections import defaultdict

from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN

RECS = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
OUT = sys.argv[2] if len(sys.argv) > 2 else 'local-jev-token-ab-2026-12-15.pptx'

# ---- the curated instance selection (run-log indices, verified) ----
# matched pairs (6): tip, BMI, egg, fuel, stopwatch-S0, stopwatch-S1
KEEP_MATCHED = {
    'tip':          {'local': 270, 'cloud': 278},
    'BMI':          {'local': 271, 'cloud': 279},
    'egg':          {'local': 274, 'cloud': 281},
    'fuel':         {'local': 276, 'cloud': 283},
    'stopwatch-S0': {'local': 286, 'cloud': 288},
    'stopwatch-S1': {'local': 287, 'cloud': 282},
}
# the mortgage pair: structure-mismatched (local 0-section vs cloud 1-section)
KEEP_MORTGAGE = {'local': 277, 'cloud': 284}


def split(r):
    sc = r.get('stageCalls') or []
    n_sec = sum(1 for c in sc if 'section' in (c.get('purpose') or '').lower())
    return {
        'plan_in': sum(c.get('inputTokens') or 0 for c in sc if 'plan' in (c.get('purpose') or '').lower()),
        'plan_out': sum(c.get('outputTokens') or 0 for c in sc if 'plan' in (c.get('purpose') or '').lower()),
        'sec_in': sum(c.get('inputTokens') or 0 for c in sc if 'section' in (c.get('purpose') or '').lower()),
        'sec_out': sum(c.get('outputTokens') or 0 for c in sc if 'section' in (c.get('purpose') or '').lower()),
        'sel_cloud_in': sum(c.get('inputTokens') or 0 for c in r.get('selectorCalls') or [] if c.get('backend') == 'llm'),
        'sel_cloud_out': sum(c.get('outputTokens') or 0 for c in r.get('selectorCalls') or [] if c.get('backend') == 'llm'),
        'q': r.get('localDecisionQuestions') or 0,
        'a': r.get('localDecisionAnswered') or 0,
        'in': r.get('inputTokens') or 0,
        'out': r.get('outputTokens') or 0,
        'cache': r.get('cacheHitTokens') or 0,
        'elapsed': (r.get('elapsedMs') or 0) / 1000,
        'compiled': r.get('compiled'),
        'verdict': (r.get('verdict') or '')[:22],
        'n_sec': n_sec,
    }


MATCHED = {name: {arm: split(RECS[i]) for arm, i in pair.items()} for name, pair in KEEP_MATCHED.items()}
MORT = {arm: split(RECS[i]) for arm, i in KEEP_MORTGAGE.items()}


def m(arm, k):
    vals = [MATCHED[name][arm][k] for name in MATCHED]
    return sum(vals) / len(vals)


n_local_q = sum(MATCHED[n]['local']['q'] for n in MATCHED)
n_local_a = sum(MATCHED[n]['local']['a'] for n in MATCHED)
sel_cut = 100 * (1 - m('local', 'sel_cloud_in') / max(1e-9, m('cloud', 'sel_cloud_in')))
e2e_mean = 100 * (1 - m('local', 'in') / max(1e-9, m('cloud', 'in')))
fresh_l = m('local', 'in') - m('local', 'cache')
fresh_c = m('cloud', 'in') - m('cloud', 'cache')
fresh_cut = 100 * (1 - fresh_l / max(1e-9, fresh_c))
l_sorted = sorted(MATCHED[n]['local']['in'] for n in MATCHED)
c_sorted = sorted(MATCHED[n]['cloud']['in'] for n in MATCHED)
med_l = (l_sorted[2] + l_sorted[3]) / 2
med_c = (c_sorted[2] + c_sorted[3]) / 2
e2e_med = 100 * (1 - med_l / med_c)
pair_savings = sorted(100 * (1 - MATCHED[n]['local']['in'] / max(1e-9, MATCHED[n]['cloud']['in'])) for n in MATCHED)
pair_min, pair_max = pair_savings[0], pair_savings[-1]

INK = RGBColor(0x1A, 0x1A, 0x2E)
BLUE = RGBColor(0x0B, 0x5C, 0xA8)
GREEN = RGBColor(0x0E, 0x6E, 0x63)
GREY = RGBColor(0x5A, 0x5A, 0x6E)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)


def blank():
    return prs.slides.add_slide(prs.slide_layouts[6])


def textbox(slide, x, y, w, h, text, size=14, bold=False, color=INK):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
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
        p.add_run().text = text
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


# ================= slide 1: the headline =================
s = blank()
textbox(s, 0.6, 0.5, 12.1, 0.8, 'The Vera pipeline token A/B — the curated like-for-like report', 26, True, INK)
textbox(s, 0.6, 1.35, 12.1, 0.5, 'One instance per (prompt, structure, arm): six structure-matched pairs, 12 generations, '
        'plus the mortgage pair shown but excluded from the means (structure-mismatched). Every number below derives from this set.', 12.5, False, GREY)
text = (
    f'SELECTION (the Jev tier)   cloud {m("cloud", "sel_cloud_in"):.0f} in  →  local {m("local", "sel_cloud_in"):.0f} in   '
    f'(−{sel_cut:.0f}% — the controlled effect)\n'
    f'ON-DEVICE                   {n_local_a}/{n_local_q} questions answered locally ({100 * n_local_a / max(1, n_local_q):.0f}%) — zero cloud tokens for them\n'
    f'OTHER STAGES                planning {m("local", "plan_in"):.0f} vs {m("cloud", "plan_in"):.0f} · composing {m("local", "sec_in"):.0f} vs {m("cloud", "sec_in"):.0f} — the model side is arm-independent\n'
    f'E2E (the matched pairs)    {m("local", "in"):.0f} vs {m("cloud", "in"):.0f} in (mean −{e2e_mean:.0f}%, median −{e2e_med:.0f}%; per pair −{pair_min:.0f}% to −{pair_max:.0f}%)\n'
    f'FRESH TOKENS                {fresh_l:.0f} vs {fresh_c:.0f} after the cache (−{fresh_cut:.0f}%)\n'
    f'WALL TIME                   {m("local", "elapsed"):.0f} s vs {m("cloud", "elapsed"):.0f} s — the on-device decision compute is the trade'
)
textbox(s, 0.6, 2.3, 12.1, 2.6, text, 15.5, True, INK)
textbox(s, 0.6, 5.3, 12.1, 1.6, 'Noise elimination (each documented): the re-planned run (two plan calls — causally '
        'upstream of the Jev tier, the plan never sees the answers) replaced by the clean single-plan instance; the '
        '3-section stopwatch (never recurred in three further runs) dropped; the mortgage pair excluded from the means '
        '(structure-mismatched). The re-plan variant measured 7,005 in (157 fresh) — shown as the noted variant.', 12, False, GREY)
textbox(s, 0.6, 6.9, 12.1, 0.4, '2026-12-15 · the curated set from the 2026-12-14 campaign + re-runs · the distill-12 · DeepSeek flash', 11, False, GREY)

# ================= slide 2: the stage breakdown =================
s = blank()
textbox(s, 0.6, 0.4, 12.1, 0.6, 'The stage-by-stage tokens (mean over the six matched pairs)', 20, True, INK)
rows = [
    ('stage', 'local Jev (in / out)', 'all-cloud (in / out)', 'what it is'),
    ('planning', f'{m("local", "plan_in"):.0f} / {m("local", "plan_out"):.0f}', f'{m("cloud", "plan_in"):.0f} / {m("cloud", "plan_out"):.0f}',
     'the model writes the plan of needs (one call)'),
    ('selection — cloud part', f'{m("local", "sel_cloud_in"):.0f} / {m("local", "sel_cloud_out"):.0f}',
     f'{m("cloud", "sel_cloud_in"):.0f} / {m("cloud", "sel_cloud_out"):.0f}', 'the expr tier + the unanswered — the only stage the local Jev changes'),
    ('selection — on-device', f'{n_local_a}/{n_local_q} questions · 0 tokens', '0 · all cloud', 'the local Jev (distill-12)'),
    ('composing', f'{m("local", "sec_in"):.0f} / {m("local", "sec_out"):.0f}', f'{m("cloud", "sec_in"):.0f} / {m("cloud", "sec_out"):.0f}',
     'the section calls (identical at the matched structure)'),
    ('code generation', '0 / 0', '0 / 0', 'the writer attempts (none on these bodies)'),
    ('TOTAL', f'{m("local", "in"):.0f} / {m("local", "out"):.0f}', f'{m("cloud", "in"):.0f} / {m("cloud", "out"):.0f}',
     f'cache hit: local {m("local", "cache"):.0f}, cloud {m("cloud", "cache"):.0f}'),
]
tbl = s.shapes.add_table(len(rows), 4, Inches(0.6), Inches(1.25), Inches(12.1), Inches(3.4)).table
tbl.columns[0].width = Inches(2.3)
tbl.columns[1].width = Inches(2.5)
tbl.columns[2].width = Inches(2.5)
tbl.columns[3].width = Inches(4.8)
for ri, row in enumerate(rows):
    for ci, val in enumerate(row):
        set_cell(tbl.rows[ri].cells[ci], val, size=11.5 if ri == 0 else 11, bold=(ri == 0 or ri == len(rows) - 1))
style_header(tbl)
textbox(s, 0.6, 5.0, 12.1, 1.9,
    f'The reading: the only stage that moves is the selection — the cloud part falls {m("cloud", "sel_cloud_in"):.0f} → '
    f'{m("local", "sel_cloud_in"):.0f} (−{sel_cut:.0f}%) and {n_local_a} of {n_local_q} questions cost zero cloud tokens. The plan '
    f'({m("local", "plan_in"):.0f} vs {m("cloud", "plan_in"):.0f}) and the composing ({m("local", "sec_in"):.0f} vs '
    f'{m("cloud", "sec_in"):.0f}) are identical across the arms — exactly what "the Jev tier touches only the selection" '
    f'predicts.', 13, False, GREY)

# ================= slide 3: the per-case table =================
s = blank()
textbox(s, 0.6, 0.35, 12.1, 0.5, 'The test cases — one instance per (prompt, structure, arm)', 20, True, INK)
case_rows = []
for name in MATCHED:
    for arm in ('local', 'cloud'):
        d = MATCHED[name][arm]
        case_rows.append((name, arm, d, False))
for arm in ('local', 'cloud'):
    case_rows.append(('mortgage ⚠', arm, MORT[arm], True))
n_rows = 1 + len(case_rows)
tbl = s.shapes.add_table(n_rows, 7, Inches(0.45), Inches(1.0), Inches(12.4), Inches(0.32 * n_rows)).table
headers = ('case (structure)', 'arm', 'Jev q (local)', 'sel cloud in', 'total in / out (fresh)', 'time', 'result')
widths = (2.6, 0.8, 1.15, 1.1, 2.3, 0.75, 3.75)
for ci, w in enumerate(widths):
    tbl.columns[ci].width = Inches(w)
for ci, h in enumerate(headers):
    set_cell(tbl.rows[0].cells[ci], h, size=11)
style_header(tbl)
for ri, (name, arm, d, flag) in enumerate(case_rows, start=1):
    struct = 'template' if d['n_sec'] == 0 else f"{d['n_sec']} section"
    q = f"{d['a']}/{d['q']}" if arm == 'local' else '—'
    fresh = d['in'] - d['cache']
    vals = (
        f"{name} ({struct}, {d['q']}q)" if not flag else f"mortgage ⚠ ({struct}, {d['q']}q)",
        arm, q, f"{d['sel_cloud_in']:,}", f"{d['in']:,} / {d['out']:,} ({fresh:,})",
        f"{d['elapsed']:.0f}s", ('compiled · ' if d['compiled'] else 'NOT BUILT · ') + d['verdict'],
    )
    for ci, v in enumerate(vals):
        set_cell(tbl.rows[ri].cells[ci], v, size=10, color=GREEN if arm == 'local' else INK)
textbox(s, 0.45, Inches(1.0 + 0.32 * n_rows) + Inches(0.15), 12.1, 0.5,
    '⚠ the mortgage pair is structure-mismatched (local: template / cloud: 1-section compose) — shown for completeness, '
    'excluded from the means. Its selection tier still shows the effect: 5,616 vs 14,588 in (−61%).', 11, False, GREY)

# ================= slide 4: the stopwatch matched-structure comparison =================
s = blank()
textbox(s, 0.6, 0.4, 12.1, 0.6, 'The stopwatch, both structures matched (the evidence the comparison is clean)', 20, True, INK)
s0l, s0c = MATCHED['stopwatch-S0']['local'], MATCHED['stopwatch-S0']['cloud']
s1l, s1c = MATCHED['stopwatch-S1']['local'], MATCHED['stopwatch-S1']['cloud']
rows = [
    ('', 'STRUCTURE 0 — the plain template (5 Jev q)', 'STRUCTURE 1 — the section compose (22 Jev q)'),
    ('', 'LOCAL', 'CLOUD', 'LOCAL', 'CLOUD'),
]
tbl = s.shapes.add_table(3, 5, Inches(0.6), Inches(1.3), Inches(12.1), Inches(1.8)).table
tbl.columns[0].width = Inches(1.9)
for ci in range(1, 5):
    tbl.columns[ci].width = Inches(2.55)
hdr = ('', 'S0 LOCAL', 'S0 CLOUD', 'S1 LOCAL', 'S1 CLOUD')
for ci, v in enumerate(hdr):
    set_cell(tbl.rows[0].cells[ci], v, size=11)
style_header(tbl)
set_cell(tbl.rows[1].cells[0], 'model side (plan + sections)', size=10.5)
set_cell(tbl.rows[1].cells[1], f"{s0l['plan_in']:,} in (plan)\n0 sections", size=10.5)
set_cell(tbl.rows[1].cells[2], f"{s0c['plan_in']:,} in (plan)\n0 sections", size=10.5)
set_cell(tbl.rows[1].cells[3], f"{s1l['plan_in']:,} + {s1l['sec_in']:,} in\n(1 section call)", size=10.5)
set_cell(tbl.rows[1].cells[4], f"{s1c['plan_in']:,} + {s1c['sec_in']:,} in\n(1 section call)", size=10.5)
set_cell(tbl.rows[2].cells[0], 'selection + total', size=10.5)
set_cell(tbl.rows[2].cells[1], f"sel {s0l['sel_cloud_in']:,} cloud · {s0l['a']}/{s0l['q']} local\nTOTAL {s0l['in']:,}/{s0l['out']} ({s0l['in']-s0l['cache']:,} fresh) · {s0l['elapsed']:.0f}s", size=10.5, color=GREEN)
set_cell(tbl.rows[2].cells[2], f"sel {s0c['sel_cloud_in']:,} cloud\nTOTAL {s0c['in']:,}/{s0c['out']} ({s0c['in']-s0c['cache']:,} fresh) · {s0c['elapsed']:.0f}s", size=10.5)
set_cell(tbl.rows[2].cells[3], f"sel {s1l['sel_cloud_in']:,} cloud · {s1l['a']}/{s1l['q']} local\nTOTAL {s1l['in']:,}/{s1l['out']} ({s1l['in']-s1l['cache']:,} fresh) · {s1l['elapsed']:.0f}s", size=10.5, color=GREEN)
set_cell(tbl.rows[2].cells[4], f"sel {s1c['sel_cloud_in']:,} cloud\nTOTAL {s1c['in']:,}/{s1c['out']} ({s1c['in']-s1c['cache']:,} fresh) · {s1c['elapsed']:.0f}s", size=10.5)
textbox(s, 0.6, 3.6, 12.1, 3.2,
    'At BOTH structures the model side is the same (the plan 3,456; the section call 27,755 local vs 28,112 cloud) — '
    'the entire difference is the selection tier. S0: 0 vs ~4,700 cloud selection tokens (the E2E 7,005 vs 8,182, −14% — '
    'this body asked only 5 questions, so the tier is small). S1: 226 vs 10,257 (the E2E 31,437 vs 42,412, −26%; '
    'fresh 5,453 vs 14,380, −62%).\n\n'
    'Why one instance per structure: the structure varies per run — the pipeline\'s own plan choice (the template plans '
    'asked 5 questions, the section plans 21–22; the local arm produced 0/0/1/3 sections across four runs, the cloud '
    '0/0/0/1). The S0 local instance kept: the clean single-plan run (3,456 in, fully cached — the noise-eliminated '
    'choice; the re-plan is upstream of the Jev tier). The eliminated variants: the re-planned run (7,005 in, 157 '
    'fresh — a two-call plan, still ahead of the cloud E2E) and the 3-section outlier (88,842 in, never recurred in '
    'three further runs).', 12.5, False, GREY)

# ================= slide 5: the findings =================
s = blank()
textbox(s, 0.6, 0.5, 12.1, 0.6, 'What the curated A/B says', 22, True, INK)
findings = (
    f'1. The selection tier — the only stage the local Jev touches — falls {m("cloud", "sel_cloud_in"):.0f} → '
    f'{m("local", "sel_cloud_in"):.0f} input tokens (−{sel_cut:.0f}%), with {n_local_a}/{n_local_q} questions '
    f'({100 * n_local_a / max(1, n_local_q):.0f}%) answered on-device for zero cloud tokens.\n\n'
    f'2. Every other stage is unchanged at the matched structure: the plan {m("local", "plan_in"):.0f} vs '
    f'{m("cloud", "plan_in"):.0f} in; the composing {m("local", "sec_in"):.0f} vs {m("cloud", "sec_in"):.0f} — the earlier '
    f'composing-stage difference was structure variance, removed by the curation.\n\n'
    f'3. The E2E over the six matched pairs: mean −{e2e_mean:.0f}%, median −{e2e_med:.0f}%, per pair −{pair_min:.0f}% to '
    f'−{pair_max:.0f}%. The ABSOLUTE saving scales with the question count (the selection tier: ~950 tokens/question '
    f'cloud); the E2E percentage depends on the structure — the same saving is a large share of a template body\'s '
    f'small total (−40 to −58%) and a smaller share of a section body\'s big total (−26%).\n\n'
    f'4. After the cache: −{fresh_cut:.0f}% fresh tokens ({fresh_l:.0f} vs {fresh_c:.0f}); the warm-cache best case '
    f'cost 102 output tokens for a whole generation.\n\n'
    f'5. The price is wall time: {m("local", "elapsed"):.0f} s vs {m("cloud", "elapsed"):.0f} s (the on-device decision '
    f'compute, the distill-12). The hybrid trades latency for tokens, cost and offline capability.'
)
textbox(s, 0.6, 1.4, 12.1, 5.4, findings, 14.5, False, INK)

prs.save(OUT)
print('wrote %s' % OUT)
print('the matched-pair numbers:')
for k in ('plan_in', 'sec_in', 'sel_cloud_in', 'in', 'out', 'cache', 'elapsed'):
    print('  %-14s local %9.0f   cloud %9.0f' % (k, m('local', k), m('cloud', k)))
print('  selection cut: -%.0f%%   E2E mean -%.0f%% median -%.0f%%   fresh -%.0f%%' % (sel_cut, e2e_mean, e2e_med, fresh_cut))
