#!/bin/bash
# Check that Mac app bundles will open without a warning on someone else's Mac:
# signed with a Developer ID, notarized, and carrying Apple's ticket.
# Usage: scripts/check-mac-signing.sh release/mac*/Abject.app
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: $0 <app>..." >&2; exit 2; }
for app in "$@"; do
  echo "== $app"
  codesign --verify --deep --strict --verbose=2 "$app"
  details="$(codesign -dv --verbose=2 "$app" 2>&1)"
  grep -q '^Authority=Developer ID Application' <<<"$details" \
    || { echo "$app is not signed with a Developer ID Application certificate" >&2; exit 1; }
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
done
