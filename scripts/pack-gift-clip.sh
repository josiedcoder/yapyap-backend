#!/usr/bin/env bash
# Turns a big gift's art (a video with transparency: ProRes 4444 .mov, VP9 .webm with
# alpha, or a PNG sequence like art/%04d.png) into the MP4 the app plays: the picture
# on the left half, its transparency as white-on-black on the right half.
#
#   scripts/pack-gift-clip.sh art.mov out/lion.mp4
#
# Then upload the MP4 and add it to the list with PUT /v1/admin/gift-fx, e.g.
#   { "fx": { "lion": { "url": "https://…/lion.mp4", "layout": "side", "version": 1 } } }
# Raise "version" whenever a gift's clip changes, so phones fetch the new one.
set -euo pipefail
in="${1:?source video}"
out="${2:?output .mp4}"
W="${GIFT_W:-720}"
H="${GIFT_H:-1280}"
FFMPEG="${FFMPEG:-$(command -v ffmpeg || echo "$HOME/.local/bin/ffmpeg")}"

dec=()
case "$in" in *.webm) dec=(-c:v libvpx-vp9) ;; esac
rate=()
case "$in" in *%*) rate=(-framerate 30) ;; esac

"$FFMPEG" -hide_banner -loglevel error -y ${dec[@]+"${dec[@]}"} ${rate[@]+"${rate[@]}"} -i "$in" \
  -filter_complex "[0:v]format=rgba,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=30,split[a][b];[a]format=rgba,format=rgb24[c];[b]format=rgba,alphaextract,format=rgb24[m];[c][m]hstack,format=yuv420p[v]" \
  -map "[v]" -map "0:a?" -c:v libx264 -profile:v high -preset slow -crf 20 -movflags +faststart \
  -c:a aac -b:a 128k "$out"
echo "packed $out ($(du -h "$out" | cut -f1))"
