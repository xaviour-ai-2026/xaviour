#!/bin/bash
# Builds the PUBLIC copy of Xaviour: the files of one commit, without history and without the internal paths listed
# in exclude.txt, then scans the copy for things that must never be published (deny.txt: account ids, network ids,
# personal addresses, names of other projects). It only writes into a NEW folder and publishes nothing: pushing the
# result anywhere is a separate, deliberate step.
#   bash scripts/public-export/export.sh <new-output-folder> [commit]
# Exit 0 = copy made and scan clean. Exit 2 = copy made, scan found something (list printed; do not publish).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$(git -C "$here" rev-parse --show-toplevel)"
out="${1:?give a new output folder}"; commit="${2:-HEAD}"
if [ -e "$out" ]; then echo "refusing: $out already exists (this script never overwrites)"; exit 1; fi
mkdir -p "$out"
# Exclusions as git pathspecs, so excluded files are never written at all.
specs=(.)
while IFS= read -r line; do case "$line" in ''|\#*) ;; *) specs+=(":(exclude)$line");; esac; done < "$here/exclude.txt"
git -C "$root" archive --format=tar "$commit" -- "${specs[@]}" | tar -x -C "$out"
echo "exported $(find "$out" -type f | wc -l | tr -d ' ') files of $(git -C "$root" rev-parse --short "$commit") to $out"
# The scan. deny.txt holds one extended regular expression per line and stays private (it names what it hides).
hits=0
while IFS= read -r pat; do
  case "$pat" in ''|\#*) continue;; esac
  found="$(grep -rIlE -- "$pat" "$out" 2>/dev/null || true)"   # grep exits 1 on "nothing found": that is the good case
  if [ -n "$found" ]; then n=$(printf '%s\n' "$found" | wc -l | tr -d ' '); hits=$((hits + n)); echo "DENY  $n files match: $pat"; printf '%s\n' "$found" | sed "s#^$out/#        #"; fi
done < "$here/deny.txt"
# Pictures and other media. grep -I above skips binary files, so they get their own two checks:
#  1. allow-list: media may only sit in the folders named here (docs/assets = screenshots taken from the demo
#     harness on invented data; apps/web/public/brand = the logo). Anywhere else fails the scan.
#  2. the same deny patterns are run over the readable text inside each file (PNG text chunks, EXIF, XMP).
media="$(cd "$out" && find . -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.gif' -o -iname '*.webp' -o -iname '*.pdf' -o -iname '*.mp4' -o -iname '*.mov' -o -iname '*.heic' \) | sed 's#^\./##' | sort)"
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in docs/assets/*.png|apps/web/public/brand/*) ;; *) hits=$((hits + 1)); echo "DENY  media outside the allowed folders: $f";; esac
  while IFS= read -r pat; do
    case "$pat" in ''|\#*) continue;; esac
    if strings -n 4 "$out/$f" | grep -qE -- "$pat"; then hits=$((hits + 1)); echo "DENY  text inside $f matches: $pat"; fi
  done < "$here/deny.txt"
done <<< "$media"
echo "media checked: $(printf '%s\n' "$media" | grep -c . || true) files (allowed: docs/assets/*.png, apps/web/public/brand/*)"
if [ "$hits" != "0" ]; then echo "SCAN FAILED: $hits file matches. Do not publish this copy."; exit 2; fi
echo "SCAN CLEAN"
