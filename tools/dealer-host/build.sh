#!/usr/bin/env bash
# Builds entry/src/main/cpp/napi_dealer.cpp with the real dealer as a node addon, so the host checks that make model
# requests can run through it instead of tools/vera-harness/fake-dealer.js:
#
#   tools/dealer-host/build.sh /tmp/dealer.node
#   VERA_DEALER_ADDON=/tmp/dealer.node node tools/vera-harness/dealer-check.js
#
# Needs rustup, a C++ compiler and node's own headers (beside its binary). DEALER_DIR defaults to ../dealer.
set -euo pipefail

out="${1:?usage: build.sh OUT.node}"
here="$(cd "$(dirname "$0")/../.." && pwd)"
dealer="${DEALER_DIR:-$here/../dealer}"
headers="$(cd "$(dirname "$(command -v node)")/../include/node" && pwd)"
export PATH="$HOME/.cargo/bin:$PATH"
(cd "$dealer" && cargo build -p dealer-ffi --release --locked)
g++ -std=c++17 -O1 -g -fPIC -shared -Wall -Wextra ${DEALER_HOST_FLAGS:-} \
  -I "$here/tools/dealer-host/shim" -I "$headers" -I "$dealer/crates/dealer-ffi/include" \
  "$here/entry/src/main/cpp/napi_dealer.cpp" "$dealer/target/release/libdealer_ffi.a" \
  -Wl,--exclude-libs,ALL -lpthread -ldl -lm -o "$out"
echo "dealer-host: $(git -C "$dealer" rev-parse --short HEAD) -> $out"
