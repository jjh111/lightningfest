/* LightningFest — an interactive storm of your own making.
 *
 * Web rebuild of the 2016 Kinect + vvvv installation by John Hanacek & Nathan Danskey.
 * The webcam sees your body (MediaPipe Pose, 33 landmarks, in-browser); the storm answers:
 *   move        -> rain, wind, storm intensity rise with your motion
 *   reach up    -> lightning strikes down to your hand
 *   both hands  -> an arc jumps between your palms; hold it -> a strike
 *   idle        -> distant flashes on the horizon
 * No video leaves the device. Audio (thunder) starts after the Enter gesture.
 */

const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

const $ = id => document.getElementById(id);
const canvas = $('stage');
const ctx = canvas.getContext('2d');
const cam = $('cam');
const footage = $('footage');
const preview = $('preview');
const pctx = preview.getContext('2d');

// ---------------------------------------------------------------- state
const S = {
  W: 0, H: 0, dpr: 1,
  running: false,
  mode: null,              // 'camera' | 'file' | 'demo'
  landmarks: null,         // array[33] of {x,y} normalized, or null
  prevLm: null,
  lastSeen: 0,
  energy: 0,               // 0..1 storm intensity (motion driven)
  flash: 0,                // 0..1 white-out
  charge: 0,               // palm-charge while both hands are up
  cooldown: 0,             // strike cooldown (s)
  ambientTimer: 2.5,       // next distant flash
  t: 0,                    // seconds since start
  demo: false,
  camStream: null,
  poseReady: false,
  detectBusy: false,
  lastDetect: 0,
  lightning: [],           // bolts alive
  rain: [],
  skelAlpha: 0,
};

const L = {
  NOSE: 0, L_SHOULDER: 11, R_SHOULDER: 12, L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16, L_INDEX: 19, R_INDEX: 20,
  L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26, L_ANKLE: 27, R_ANKLE: 28,
  L_HEEL: 29, R_HEEL: 30, L_FOOT: 31, R_FOOT: 32,
};

const BONES = [
  [0, 11], [0, 12],                      // nose to shoulders (keeps the head in the figure)
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28],
  [27, 31], [28, 32],
  [15, 19], [16, 20], [15, 17], [16, 18], [17, 19], [18, 20],
];

// ---------------------------------------------------------------- sizing
function resize() {
  S.dpr = Math.min(window.devicePixelRatio || 1, 2);
  S.W = window.innerWidth;
  S.H = window.innerHeight;
  canvas.width = Math.round(S.W * S.dpr);
  canvas.height = Math.round(S.H * S.dpr);
  ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// ---------------------------------------------------------------- audio (synth thunder, no assets)
let ac = null, master = null, noiseBuf = null;
function initAudio() {
  if (ac) return;
  try {
    ac = new (window.AudioContext || window.webkitAudioContext)();
    master = ac.createGain();
    master.gain.value = 0.75;
    master.connect(ac.destination);
    const len = ac.sampleRate * 2.5;
    noiseBuf = ac.createBuffer(1, len, ac.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  } catch (e) { /* audio is optional */ }
}

function thunder(power, near) {
  if (!ac || !noiseBuf) return;
  const now = ac.currentTime;

  // crack (near strikes)
  if (near) {
    const cs = ac.createBufferSource(); cs.buffer = noiseBuf;
    const hp = ac.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 900;
    const cg = ac.createGain();
    cg.gain.setValueAtTime(0.28 * power, now);
    cg.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
    cs.connect(hp).connect(cg).connect(master);
    cs.start(now); cs.stop(now + 0.25);
  }
  // rumble
  const src = ac.createBufferSource(); src.buffer = noiseBuf; src.loop = true;
  const lp = ac.createBiquadFilter(); lp.type = 'lowpass';
  lp.frequency.setValueAtTime(near ? 520 : 220, now);
  lp.frequency.exponentialRampToValueAtTime(near ? 70 : 45, now + 1.8 + power * 1.6);
  const g = ac.createGain();
  const peak = (near ? 0.55 : 0.22) * power;
  g.gain.setValueAtTime(0.0001, now);
  g.gain.exponentialRampToValueAtTime(peak, now + 0.04 + (near ? 0 : 0.25));
  g.gain.exponentialRampToValueAtTime(0.0001, now + 2.2 + power * 2.2);
  src.connect(lp).connect(g).connect(master);
  src.start(now); src.stop(now + 4.6 + power * 2);
}

// ---------------------------------------------------------------- lightning geometry
function boltPoints(x1, y1, x2, y2, displace, iterations) {
  let pts = [[x1, y1], [x2, y2]];
  let d = displace;
  for (let it = 0; it < iterations; it++) {
    const next = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const mx = (ax + bx) / 2, my = (ay + by) / 2;
      const dx = bx - ax, dy = by - ay;
      const len = Math.hypot(dx, dy);
      const nx = -dy / (len || 1), ny = dx / (len || 1);
      const off = (Math.random() * 2 - 1) * len * d;
      next.push([ax, ay], [mx + nx * off, my + ny * off]);
    }
    next.push(pts[pts.length - 1]);
    pts = next;
    d *= 0.62;
  }
  return pts;
}

function addBranches(pts, count, lenFactor) {
  const out = [];
  const n = pts.length;
  for (let b = 0; b < count; b++) {
    const i = 1 + Math.floor(Math.random() * (n - 3));
    const [px, py] = pts[i];
    const [qx, qy] = pts[Math.min(i + 1, n - 1)];
    const ang = Math.atan2(qy - py, qx - px) + (Math.random() < 0.5 ? 1 : -1) * (0.35 + Math.random() * 0.55);
    const len = Math.hypot(pts[n - 1][0] - pts[0][0], pts[n - 1][1] - pts[0][1]) * lenFactor * (0.4 + Math.random() * 0.6);
    const ex = px + Math.cos(ang) * len, ey = py + Math.sin(ang) * len;
    out.push(boltPoints(px, py, ex, ey, 0.16, 4));
  }
  return out;
}

// a strike: main bolt from the sky to (tx,ty)
function strike(tx, ty, opts = {}) {
  const { power = 1, near = true, skyY = -20 } = opts;
  const sx = tx + (Math.random() * 2 - 1) * S.W * 0.18;
  const main = boltPoints(sx, skyY, tx, ty, 0.11, 6);
  const branches = addBranches(main, 2 + Math.floor(Math.random() * 3), 0.34);
  S.lightning.push({
    pts: main, branches, born: S.t, life: 0.14 + Math.random() * 0.16,
    width: 1.4 + power * 1.2, power, near,
    rejitterAt: S.t,
  });
  S.flash = Math.max(S.flash, 0.30 * power);
  thunder(power, near);
}

function arcBetween(ax, ay, bx, by, power = 0.35) {
  const pts = boltPoints(ax, ay, bx, by, 0.18, 4);
  S.lightning.push({ pts, branches: [], born: S.t, life: 0.07 + Math.random() * 0.05, width: 1 + power, power, near: false, small: true });
  S.flash = Math.max(S.flash, 0.1 * power);
}

// ---------------------------------------------------------------- storm field
function initRain() {
  S.rain = [];
  for (let i = 0; i < 420; i++) {
    S.rain.push({ x: Math.random(), y: Math.random(), sp: 0.4 + Math.random() * 0.8, len: 0.01 + Math.random() * 0.02, a: Math.random() });
  }
}
initRain();

// ---------------------------------------------------------------- pose (MediaPipe)
let vision = null, poseLandmarker = null, poseLoading = null;

async function loadPose() {
  if (poseLandmarker) return poseLandmarker;
  if (poseLoading) return poseLoading;
  poseLoading = (async () => {
    vision = await import(`${MP_BASE}/vision_bundle.mjs`);
    const files = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: POSE_MODEL, delegate },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    try { poseLandmarker = await vision.PoseLandmarker.createFromOptions(files, opts('GPU')); }
    catch (e) { poseLandmarker = await vision.PoseLandmarker.createFromOptions(files, opts('CPU')); }
    S.poseReady = true;
    return poseLandmarker;
  })();
  return poseLoading;
}

function detectPose() {
  if (!poseLandmarker || S.mode === 'demo') return;
  if (cam.readyState < 2 || cam.videoWidth === 0) return;
  const now = performance.now();
  if (now - S.lastDetect < 33) return;       // ~30 fps cap
  S.lastDetect = now;
  let res;
  try { res = poseLandmarker.detectForVideo(cam, now); } catch (e) { return; }
  if (res && res.landmarks && res.landmarks.length) {
    S.landmarks = res.landmarks[0].map(p => ({ x: p.x, y: p.y }));
    S.lastSeen = S.t;
  }
}

// ---------------------------------------------------------------- demo dancer (no camera needed)
function demoLandmarks(t) {
  const P = new Array(33).fill(0).map(() => ({ x: 0.5, y: 0.5 }));
  const set = (i, x, y) => { P[i] = { x, y }; };
  const wig = Math.sin(t * 1.1) * 0.015;
  const cx = 0.5 + Math.sin(t * 1.4) * 0.09 + wig;
  const bounce = Math.abs(Math.sin(t * 3.0)) * 0.02;
  const shY = 0.34 - bounce;
  // arms: raise periodically — quick lift, hold, lower (the "summon")
  const cyc = (t % 5) / 5;
  let raise = 0.08;
  if (cyc >= 0.35 && cyc < 0.50) raise = 0.08 + (cyc - 0.35) / 0.15 * 0.92;   // quick rise
  else if (cyc >= 0.50 && cyc < 0.75) raise = 1.0;                             // hold up
  else if (cyc >= 0.75 && cyc < 1.0) raise = 1.0 - (cyc - 0.75) / 0.25 * 0.92; // lower
  // asymmetrish sway of arms
  const sway = Math.sin(t * 2.6) * 0.2;
  const thL = Math.PI * (0.12 + 0.86 * raise) + sway, thR = Math.PI * (0.12 + 0.86 * raise) - sway;
  // note: angle measured from straight-down; PI = straight up
  const arm = (side, sh, th, bend) => {
    const dir = side === 'L' ? -1 : 1;
    const sx = side === 'L' ? cx - 0.115 : cx + 0.115;
    const ex = sx + dir * Math.sin(th) * 0.085;
    const ey = shY + Math.cos(th) * 0.085;
    const th2 = th + bend;
    const wx = ex + dir * Math.sin(th2) * 0.085;
    const wy = ey + Math.cos(th2) * 0.085;
    if (side === 'L') { set(11, sx, shY); set(13, ex, ey); set(15, wx, wy); set(19, wx, wy - 0.01); }
    else { set(12, sx, shY); set(14, ex, ey); set(16, wx, wy); set(20, wx, wy - 0.01); }
  };
  arm('L', 0, thL, 0.15);
  arm('R', 0, thR, -0.15);
  const hipY = 0.57;
  set(23, cx - 0.06, hipY); set(24, cx + 0.06, hipY);
  const kneeY = 0.75, ankY = 0.92;
  const step = Math.sin(t * 1.7) * 0.02;
  set(25, cx - 0.07 + step, kneeY); set(26, cx + 0.07 - step, kneeY);
  set(27, cx - 0.07 + step * 1.4, ankY); set(28, cx + 0.07 - step * 1.4, ankY);
  set(31, cx - 0.08 + step * 1.4, ankY + 0.02); set(32, cx + 0.08 - step * 1.4, ankY + 0.02);
  set(0, cx, shY - 0.11);
  return P;
}
function demoFrame(t, dt) {
  S.landmarks = demoLandmarks(t);
  S.lastSeen = S.t;
}

// ---------------------------------------------------------------- per-frame pose logic
function stormFromPose(dt) {
  const lm = S.landmarks;
  const fresh = lm && (S.t - S.lastSeen) < 0.4;
  S.skelAlpha += ((fresh ? 1 : 0) - S.skelAlpha) * Math.min(1, dt * 4);

  // motion energy
  if (lm && S.prevLm && fresh) {
    const ids = [15, 16, 13, 14, 11, 12, 25, 26, 27, 28, 0];
    let sum = 0, n = 0;
    for (const i of ids) {
      const a = lm[i], b = S.prevLm[i];
      if (!a || !b) continue;
      sum += Math.hypot(a.x - b.x, a.y - b.y);
      n++;
    }
    const speed = n ? sum / n / (S.rawDt || Math.max(dt, 0.001)) : 0;   // normalized units per second
    const target = Math.min(1, speed * 2.0);
    S.energy += (target - S.energy) * Math.min(1, dt * 2.2);
  } else if (!fresh) {
    S.energy += (0.08 - S.energy) * Math.min(1, dt * 0.8);
  }
  S.prevLm = lm ? lm.map(p => ({ x: p.x, y: p.y })) : null;

  S.cooldown = Math.max(0, S.cooldown - dt);

  // gestures
  if (fresh) {
    const wl = lm[15], wr = lm[16], sl = lm[11], sr = lm[12];
    // "reach up": the wrist rises above its own shoulder line
    const upL = wl.y < sl.y - 0.02;
    const upR = wr.y < sr.y - 0.02;
    const both = upL && upR;
    const mid = { x: (wl.x + wr.x) / 2, y: (wl.y + wr.y) / 2 };

    // normalised -> screen coords (mirror-x so you face yourself)
    const sx = x => (1 - x) * S.W;
    const sy = y => y * S.H;

    if (both) {
      S.charge += dt;
      // arc between palms
      if (Math.random() < dt * 14) {
        arcBetween(sx(wl.x), sy(wl.y), sx(wr.x), sy(wr.y), 0.3 + S.charge * 0.4);
      }
      if (S.charge > 0.35 && S.cooldown <= 0) {
        // held both hands: a twin strike to both hands
        const p = Math.min(1, 0.7 + S.charge * 0.4);
        strike(sx(mid.x), sy(mid.y), { power: p });
        if (Math.random() < 0.7) strike(sx(wl.x), sy(wl.y), { power: p * 0.8 });
        if (Math.random() < 0.7) strike(sx(wr.x), sy(wr.y), { power: p * 0.8 });
        S.charge = 0;
        S.cooldown = 0.7;
      }
    } else {
      S.charge = Math.max(0, S.charge - dt * 2);
      const upW = upL ? wl : upR ? wr : null;
      if (upW && S.cooldown <= 0) {
        strike(sx(upW.x), sy(upW.y), { power: 0.75 + Math.random() * 0.25 });
        S.cooldown = 0.85;
      }
    }
  } else if (S.lastSeen < S.t - 0.6 && S.mode !== null) {
    // nobody in view: hint
    if (S.mode !== 'demo') showMsg('stand back — let the storm see you');
  }
}

// ---------------------------------------------------------------- ambient storm
function ambient(dt) {
  S.ambientTimer -= dt;
  const want = 1.6 - S.energy * 1.3;         // more strikes when energy is high
  if (S.ambientTimer <= 0) {
    S.ambientTimer = Math.max(0.35, want) + Math.random() * 1.6;
    if (S.energy > 0.45 && Math.random() < 0.55) {
      // a near strike at a random place in the upper sky
      const tx = S.W * (0.15 + Math.random() * 0.7);
      const ty = S.H * (0.30 + Math.random() * 0.30);
      strike(tx, ty, { power: 0.55 + Math.random() * 0.35 });
    } else {
      // distant flash on the horizon
      const tx = S.W * (0.1 + Math.random() * 0.8);
      const ty = S.H * (0.55 + Math.random() * 0.1);
      strike(tx, ty, { power: 0.35, near: false });
    }
  }
}

// ---------------------------------------------------------------- render
function drawBackground() {
  // footage backdrop, cover-fit
  if (footage.readyState >= 2 && footage.videoWidth > 0) {
    const vw = footage.videoWidth, vh = footage.videoHeight;
    const scale = Math.max(S.W / vw, S.H / vh);
    const dw = vw * scale, dh = vh * scale;
    const dx = (S.W - dw) / 2, dy = (S.H - dh) / 2;
    ctx.drawImage(footage, dx, dy, dw, dh);
    // darken the footage so lightning reads
    ctx.fillStyle = `rgba(2,10,18,${0.5 - S.flash * 0.35})`;
    ctx.fillRect(0, 0, S.W, S.H);
  } else {
    const g = ctx.createLinearGradient(0, 0, 0, S.H);
    g.addColorStop(0, '#04121f');
    g.addColorStop(0.75, '#020a12');
    g.addColorStop(1, '#000508');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S.W, S.H);
  }
  // vignette
  const vg = ctx.createRadialGradient(S.W / 2, S.H * 0.45, S.H * 0.25, S.W / 2, S.H * 0.5, S.H * 0.95);
  vg.addColorStop(0, 'rgba(2,10,18,0)');
  vg.addColorStop(1, 'rgba(2,10,18,0.75)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, S.W, S.H);
}

function drawLightning(dt) {
  const alive = [];
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';
  for (const b of S.lightning) {
    const age = S.t - b.born;
    if (age > b.life) continue;
    alive.push(b);
    const k = 1 - age / b.life;
    // flicker: re-randomize the path a few times during its life
    if (age > 0.03 && Math.random() < 0.25) {
      const first = b.pts[0], last = b.pts[b.pts.length - 1];
      b.pts = boltPoints(first[0], first[1], last[0], last[1], 0.11, b.small ? 4 : 6);
      b.branches = b.branches.length ? addBranches(b.pts, b.branches.length, 0.34) : [];
    }
    const a = Math.min(1, k * 1.6);
    const stroke = (pts, w, alpha, color) => {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.lineWidth = w;
      ctx.strokeStyle = color.replace('A', alpha.toFixed(3));
      ctx.stroke();
    };
    // glow, mid, core
    stroke(b.pts, b.width * 7, 0.08 * a, 'rgba(125,216,247,A)');
    stroke(b.pts, b.width * 3.0, 0.26 * a, 'rgba(160,225,255,A)');
    stroke(b.pts, b.width, 0.95 * a, 'rgba(235,248,255,A)');
    for (const br of b.branches) {
      stroke(br, Math.max(0.7, b.width * 0.6), 0.6 * a, 'rgba(200,235,255,A)');
    }
  }
  ctx.restore();
  S.lightning = alive;
}

function drawRain(dt) {
  const count = Math.floor(40 + S.energy * 380);
  ctx.save();
  ctx.strokeStyle = 'rgba(125,216,247,0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  const wind = Math.sin(S.t * 0.4) * 0.02 + S.energy * 0.015;
  for (let i = 0; i < count; i++) {
    const r = S.rain[i % S.rain.length];
    r.y += dt * r.sp * (0.6 + S.energy * 1.8);
    r.x += dt * wind * r.sp;
    if (r.y > 1.05) { r.y = -0.05; r.x = Math.random(); }
    if (r.x > 1.05) r.x -= 1.1;
    if (r.x < -0.05) r.x += 1.1;
    const X = r.x * S.W, Y = r.y * S.H;
    ctx.moveTo(X, Y);
    ctx.lineTo(X - wind * S.W * 2, Y + r.len * S.H * (1 + S.energy));
  }
  ctx.stroke();
  ctx.restore();
}

function drawSkeleton() {
  const lm = S.landmarks;
  if (!lm || S.skelAlpha < 0.01) return;
  const sx = x => (1 - x) * S.W;
  const sy = y => y * S.H;
  ctx.save();
  const a = S.skelAlpha;
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineCap = 'round';

  // bones
  ctx.strokeStyle = `rgba(125,216,247,${0.32 * a})`;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [i, j] of BONES) {
    const A = lm[i], B = lm[j];
    if (!A || !B) continue;
    ctx.moveTo(sx(A.x), sy(A.y));
    ctx.lineTo(sx(B.x), sy(B.y));
  }
  ctx.stroke();

  // joints
  const jointIds = [0, 11, 12, 13, 14, 23, 24, 25, 26, 27, 28];
  ctx.fillStyle = `rgba(125,216,247,${0.5 * a})`;
  for (const i of jointIds) {
    const P = lm[i]; if (!P) continue;
    ctx.beginPath(); ctx.arc(sx(P.x), sy(P.y), 2.4, 0, Math.PI * 2); ctx.fill();
  }
  // hands: gold, the conductors
  ctx.fillStyle = `rgba(212,175,55,${0.85 * a})`;
  for (const i of [15, 16]) {
    const P = lm[i]; if (!P) continue;
    ctx.beginPath(); ctx.arc(sx(P.x), sy(P.y), 5 + S.charge * 4, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();

  // skin arcs while the storm is high
  if (S.energy > 0.35 && Math.random() < 0.35) {
    const pairs = [[13, 15], [14, 16], [11, 13], [12, 14], [15, 19], [16, 20]];
    const [i, j] = pairs[Math.floor(Math.random() * pairs.length)];
    const A = lm[i], B = lm[j];
    if (A && B) arcBetween(sx(A.x), sy(A.y), sx(B.x), sy(B.y), 0.12 + S.energy * 0.15);
  }
}

function drawFlash(dt) {
  if (S.flash > 0.003) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    // a sky flash: brighter at the top, fading
    const g = ctx.createLinearGradient(0, 0, 0, S.H);
    g.addColorStop(0, `rgba(190,225,255,${(S.flash * 0.42).toFixed(3)})`);
    g.addColorStop(0.7, `rgba(150,200,255,${(S.flash * 0.12).toFixed(3)})`);
    g.addColorStop(1, `rgba(120,170,255,0)`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S.W, S.H);
    ctx.restore();
    S.flash *= Math.exp(-dt * 9.5);
  } else S.flash = 0;
}

// ---------------------------------------------------------------- message helper
let msgTimer = 0;
function showMsg(text) {
  const el = $('msg');
  if (el.dataset.on === text) return;
  el.dataset.on = text;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------------------------------------------------------------- main loop
let lastT = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  if (!S.running) return;
  const rawDt = (now - lastT) / 1000;
  const dt = Math.min(0.05, rawDt);
  lastT = now;
  S.t += dt;
  S.rawDt = Math.min(0.5, Math.max(0.001, rawDt));

  if (S.mode === 'demo') demoFrame(S.t, dt);
  else detectPose();

  stormFromPose(dt);
  ambient(dt);

  drawBackground();
  drawFlash(dt);
  drawLightning(dt);
  drawRain(dt);
  drawSkeleton();

  // mirrored preview thumbnail
  if (S.mode === 'camera' && cam.readyState >= 2) {
    pctx.save();
    pctx.scale(-1, 1);
    pctx.drawImage(cam, -preview.width, 0, preview.width, preview.height);
    pctx.restore();
  } else {
    pctx.clearRect(0, 0, preview.width, preview.height);
    if (S.mode === 'demo') {
      pctx.fillStyle = '#04121f'; pctx.fillRect(0, 0, preview.width, preview.height);
      pctx.fillStyle = '#35566b'; pctx.font = '11px JetBrains Mono'; pctx.fillText('DEMO', 8, 18);
    }
  }
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- control: enter / camera / file / demo
function enterStorm(mode) {
  $('intro').classList.add('hidden');
  $('hud').classList.add('on');
  S.running = true;
  S.mode = mode;
  S.t = 0;
  S.lastSeen = S.t;
  initAudio();
  footage.play().catch(() => {});
  showMsg(mode === 'camera' ? 'stand back — let the storm see you' : '');
  // a first distant flash as the curtain opens
  setTimeout(() => { if (S.running) strike(S.W * (0.3 + Math.random() * 0.4), S.H * 0.62, { power: 0.45, near: false }); }, 600);
}

async function startCamera() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    S.camStream = stream;
    cam.srcObject = stream;
    await cam.play();
    $('cam-state').textContent = 'camera on';
    $('cam-toggle').textContent = 'turn camera off';
    loadPose().catch(err => console.warn('pose load failed', err));
  } catch (e) {
    console.warn('camera failed', e);
    showMsg('no camera — try demo, or a video file');
  }
}

function stopCamera() {
  if (S.camStream) { S.camStream.getTracks().forEach(t => t.stop()); S.camStream = null; }
  cam.srcObject = null;
  $('cam-state').textContent = 'camera off';
  $('cam-toggle').textContent = 'turn camera on';
}

$('enter-btn').addEventListener('click', async () => {
  enterStorm('camera');
  startCamera();
});
$('demo-btn').addEventListener('click', () => enterStorm('demo'));
$('file-btn').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (ev) => {
  const f = ev.target.files[0];
  if (!f) return;
  const url = URL.createObjectURL(f);
  cam.loop = true;
  cam.srcObject = null;
  cam.src = url;
  cam.play().catch(() => {});
  enterStorm('file');
  $('cam-state').textContent = 'video file';
  loadPose().catch(err => console.warn('pose load failed', err));
});
$('cam-toggle').addEventListener('click', () => {
  if (S.camStream) stopCamera(); else startCamera();
});

window.addEventListener('keydown', (ev) => {
  if (!S.running) return;
  if (ev.key === 'd' || ev.key === 'D') {
    if (S.mode === 'demo') { S.mode = S.camStream ? 'camera' : null; }
    else { S.mode = 'demo'; showMsg('demo dancer — the storm sees'); }
  }
  if (ev.key === 'o' || ev.key === 'O') { if (S.camStream) stopCamera(); else startCamera(); }
  if (ev.key === 'Escape') $('intro').classList.remove('hidden');
});

// expose a seam for tests
window.LF = { S, strike, arcBetween, enterStorm, demoLandmarks, detectPose, loadPose, get poseLandmarker() { return poseLandmarker; } };
