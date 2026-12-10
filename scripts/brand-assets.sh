#!/usr/bin/env bash
# Regenerates the raster brand files from assets/brand/logo.svg:
#   logo-512.png  the app icon at 512 px
#   tile.png      a 1280x800 TV tile: the logo and "Sofa Market" on charcoal with a lime glow
# Needs rsvg-convert and ImageMagick 7 (`magick`), and `npm install` (for the Mulish font file).
set -euo pipefail
cd "$(dirname "$0")/.."
brand=assets/brand
font=node_modules/@fontsource/mulish/files/mulish-latin-900-normal.woff
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

rsvg-convert -w 512 -h 512 "$brand/logo.svg" -o "$brand/logo-512.png"

# The logo's drawing, without its outer <svg> element, nested into the tile.
logo_inner=$(sed -e '1d' -e '$d' -e '/<title>/d' "$brand/logo.svg")
cat > "$work/tile.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800" width="1280" height="800">
  <defs>
    <radialGradient id="glow" cx="640" cy="330" r="520" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#9dfe0a" stop-opacity="0.34"/>
      <stop offset="0.35" stop-color="#9dfe0a" stop-opacity="0.12"/>
      <stop offset="1" stop-color="#9dfe0a" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="vignette" cx="640" cy="400" r="820" gradientUnits="userSpaceOnUse">
      <stop offset="0.55" stop-color="#0d1013" stop-opacity="0"/>
      <stop offset="1" stop-color="#0d1013" stop-opacity="0.85"/>
    </radialGradient>
  </defs>
  <rect width="1280" height="800" fill="#0f1216"/>
  <rect width="1280" height="800" fill="url(#glow)"/>
  <rect width="1280" height="800" fill="url(#vignette)"/>
  <svg x="490" y="150" width="300" height="300" viewBox="0 0 512 512">
$logo_inner
  </svg>
</svg>
SVG
rsvg-convert -w 1280 -h 800 "$work/tile.svg" -o "$work/tile-bg.png"
# The name in Mulish Black, set by ImageMagick straight from the bundled font file.
magick -background none -fill '#f1f5f8' -font "$font" -pointsize 112 -kerning -2 label:'Sofa Market' "$work/name.png"
magick "$work/tile-bg.png" "$work/name.png" -gravity north -geometry +0+505 -composite -strip "$brand/tile.png"
echo "Wrote $brand/logo-512.png and $brand/tile.png"
