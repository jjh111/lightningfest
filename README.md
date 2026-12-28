# LightningFest — web rebuild

An interactive lightning storm of your own making.

**Live: https://jjh111.github.io/lightningfest/**

The 2016 installation by **John Hanacek & Nathan Danskey** used a Kinect and vvvv to let a room
command a storm they'd filmed. This rebuilds the same idea for the web — and the storm it plays
is the **actual footage** shot for the piece: the `_D8S1935` / `_D8S1936` masters, cut around
real lightning flashes, with the original `RAIN.aif` and the thunder from the footage's own audio.
No rendered lightning.

- **Move** — the rain swells and real flashes come more often.
- **Reach up** (a hand above your shoulder line) — a real lightning flash is called up.
- **Both hands up** — charge; hold it and the sky answers harder.
- **Idle** — real flashes on their own.

Pose tracking: MediaPipe Pose Landmarker (33 keypoints, WASM, in-browser; nothing leaves the device).

## Run locally

```bash
python3 -m http.server 8788   # or: npx http-server -p 8788
# open http://localhost:8788
```

Buttons: **Enter the storm** (webcam), **use a video instead** (any video with a person),
**demo** (synthetic dancer, no camera needed). Keys: `D` demo, `O` camera on/off, `Esc` intro.

## Footage (all from the original piece)

- `assets/ambient.{webm,mp4}` — calm loop cut from `_D8S1935.m4v` t=4–16 s (ping-pong)
- `assets/strike_01..12.{webm,mp4}` — 2.8 s clips around real flashes (detected by luminance
  spikes in `_D8S1935.m4v`, `_D8S1936.m4v`, `Big.mp4`, `small.mp4`; 1.0 s lead-in)
- `assets/rain.mp3` — `RAIN.aif` from `LIGHTNINGFEST/`
- `assets/thunder_1..3.mp3` — the rumble in the masters' own audio (delayed after each flash)

Originals: `~/Documents/_Art - Local/2D Art/Video Elements/Lightning/LIGHTNINGFEST/`
(`_D8S1935.m4v`, `_D8S1936.m4v`, `Big.mp4`, `small.mp4`, `RAIN.aif`, Max patches) and
`…/Installation/LIGHTNINGFEST/` (`_D8S1935.MOV`, `_D8S1936.MOV`).
Original 2016 piece: https://vimeo.com/194577325

## Files

- `index.html` — page, intro overlay, HUD, video layers (#ambient, #strike)
- `js/app.js` — pose → gesture logic, strike-clip player, audio, skeleton overlay
- `_test/` — local test clip (gitignored)

## Deploy

GitHub Pages from `master` (repo `jjh111/lightningfest`, public) — push and it rebuilds.
