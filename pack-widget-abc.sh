#!/usr/bin/env bash
# Ensure the HAP carries ets/widgets.abc, the bytecode the ArkTS form renderer
# loads card pages from.
#
# The standard OHOS command-line hvigor (5.14.2) compiles the form pages into
# entry/build/default/intermediates/loader_out/default/ets/widgets.abc, but its
# HAP packaging includes only ets/modules.abc. The launcher's
# com.ohos.formrenderservice then logs "can't find this page
# ets/widget/pages/<Page>.abc" and "GetEntry failed for ets/widgets.abc", and
# every card renders blank.
#
# The entry must be STORED, not deflated: the renderer mmaps it, and a
# compressed entry fails with "Entry is compressed for safe: ets/widgets.abc"
# and "mmap failed, errno[13]".
#
# Usage: pack-widget-abc.sh <unsigned.hap> <widgets.abc>
# Idempotent: leaves an already-stored entry alone; skips a HAP with no widgets.
set -euo pipefail

HAP="${1:?usage: pack-widget-abc.sh <unsigned.hap> <widgets.abc>}"
ABC="${2:?usage: pack-widget-abc.sh <unsigned.hap> <widgets.abc>}"

[[ -f "$HAP" ]] || { echo "ERROR: missing $HAP" >&2; exit 1; }
[[ -f "$ABC" ]] || { echo "ERROR: missing $ABC" >&2; exit 1; }

python3 - "$HAP" "$ABC" <<'PY'
import os, sys, zipfile

hap, abc = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(hap) as z:
    infos = z.infolist()
    current = next((i for i in infos if i.filename == 'ets/widgets.abc'), None)
    if current is not None and current.compress_type == zipfile.ZIP_STORED:
        print('pack-widget-abc: ets/widgets.abc already stored')
        sys.exit(0)
    data = open(abc, 'rb').read()
    tmp = hap + '.widgets.tmp'
    with zipfile.ZipFile(tmp, 'w') as out:
        for info in infos:
            if info.filename == 'ets/widgets.abc':
                continue
            out.writestr(info, z.read(info.filename))
        entry = zipfile.ZipInfo('ets/widgets.abc', date_time=__import__('time').localtime(os.path.getmtime(abc))[:6])
        entry.compress_type = zipfile.ZIP_STORED
        entry.external_attr = 0o644 << 16
        out.writestr(entry, data)
    os.replace(tmp, hap)
print('pack-widget-abc: added ets/widgets.abc (stored, %d bytes)' % len(data))
PY
