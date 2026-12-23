#!/usr/bin/env python3
"""The data-consistency sweep: run after ANY change to the decks or the docs.

Greps every stale-baseline marker across the four status decks and the
README. A hit is either a stale number (fix it) or a labeled era mention
(the ALLOWED contexts). The sweep must print ZERO unlabeled hits before
any commit that touches the numbers.

Usage: python tools/local-jev/eval/data-consistency-sweep.py [the stale-baseline file]
Add the new stale markers to MARKERS when the baseline moves again.
"""
import re
import sys
from pathlib import Path
from pptx import Presentation

MARKERS = [
    (r'~?27 ?s\b', 'a bare 27 s'), (r'约 ?27 ?秒', 'a bare 27 秒'),
    (r'1\.4 ?s/q', 'the old 1.4 s/q rate'), (r'1\.4 ?秒/题', 'the old rate'),
    (r'34 ?GFLOPS', 'the old 34 GFLOPS'), (r'\b56 ?s\b', 'the old 56 s E2E'),
    (r'\b67 ?s\b', 'the old 67 s median'), (r'25\.8', 'the old 25.8 s'),
    (r'~?18 ?s\b', 'the old ~18 s'), (r'0\.7 ?s\b', 'the old 0.7 s'),
]
ALLOWED = ('RE-MEASURED', 'earlier build', 'earlier-era', '重测', '早期构建', 'faked the 27', 'the 27 s fake', 'the 27 s baseline fake', 'NEVER 27',
           'does not reproduce', '不复现', 'the earlier era measured', '早期构建实测',
           'n=3', '39.2', '37.6', '23.0', '24.5', 'a different build',
           'n=1, the 2026-12-23 fair pair')
DECKS = ('local-jev-status-2026-12-10.pptx', 'local-jev-status-zh-2026-12-10-new-v2.pptx',
         'local-jev-status-concise-2026-12-10.pptx', 'local-jev-status-concise-zh-2026-12-10.pptx')
DOCS = ('docs/local-jev/README.md',)

def texts_of(path):
    if path.endswith('.pptx'):
        p = Presentation(path)
        for slide in p.slides:
            for shape in slide.shapes:
                if shape.has_text_frame:
                    yield shape.text_frame.text
                if shape.has_table:
                    for row in shape.table.rows:
                        for cell in row.cells:
                            yield cell.text
    else:
        yield Path(path).read_text()

def main():
    total = 0
    for f in list(DECKS) + list(DOCS):
        if not Path(f).exists():
            continue
        hits = []
        for t in texts_of(f):
            for pat, label in MARKERS:
                for m in re.finditer(pat, t):
                    ctx = t[max(0, m.start() - 80):m.end() + 80]
                    if not any(a in ctx for a in ALLOWED):
                        hits.append('%r → %s' % (ctx[:60], label))
        total += len(hits)
        print('%s: %d' % (f, len(hits)))
        for h in hits[:5]:
            print('   %s' % h)
    print('TOTAL: %d  %s' % (total, 'CLEAN' if total == 0 else 'FIX BEFORE COMMITTING'))
    sys.exit(1 if total else 0)

if __name__ == '__main__':
    main()
