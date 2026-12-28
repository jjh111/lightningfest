# LightningFest — web rebuild

An interactive lightning storm of your own making.

The 2016 installation by **John Hanacek & Nathan Danskey** used a Kinect and vvvv to let a room
command a storm we'd filmed. This rebuilds the same idea for the web: your webcam sees your
body, and the storm answers.

- **Move** — rain, wind and lightning intensity rise with your motion.
- **Reach up** (a hand above your shoulder line) — lightning strikes down to that hand.
- **Both hands up** — an arc jumps between your palms; hold it and the sky answers with a
  twin strike.
- **Idle** — distant flashes along the horizon.

Pose tracking: MediaPipe Pose Landmarker (33 keypoints, WASM, in-browser; nothing leaves the device).
Storm: procedural lightning (midpoint-displacement bolts with branches) over the original storm
footage, plus synthesized thunder (Web Audio, no audio files).

## Run locally

```bash
python3 -m http.server 8788   # or: npx http-server -p 8788
# open http://localhost:8788
```

Buttons: **Enter the storm** (webcam), **use a video instead** (any video file with a person),
**demo** (synthetic dancer, no camera needed). Keys: `D` demo, `O` camera on/off, `Esc` back to intro.

## Lineage

- 2015 — *God-ish* — Leap Motion + lightning video (GU MediaFest)
- 2016 — *LightningFest* / *God Like* — Kinect + vvvv, collaboration with Nathan Danskey
  — https://vimeo.com/194577325
- 2026 — this rebuild — webcam pose, canvas storm

## Files

- `index.html` — page, intro overlay, HUD
- `js/app.js` — engine: pose pipeline, gesture logic, lightning, rain, skeleton, thunder synth
- `assets/storm.webm` / `assets/storm.mp4` — the storm footage (loop, 1280w), from the original shoot
- `_test/` — local test clip (gitignored)

## Possible next steps

- deploy (Cloudflare Pages / johnhanacek.com page)
- sound on/off control, reduced-motion mode
- multi-person storm (numPoses > 1)
- record a storm clip to share
