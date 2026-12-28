/* LightningFest — an interactive storm of your own making.
 *
 * Web rebuild of the 2016 Kinect + vvvv installation by John Hanacek & Nathan Danskey.
 *
 * The storm is the REAL footage shot for the piece — no rendered lightning:
 *   assets/ambient.*     calm loop cut from the _D8S1935 master (ping-pong so it loops seamlessly)
 *   assets/strike_NN.*   12 clips cut around real lightning flashes in the masters
 *   assets/rain.mp3      the original Max patch's RAIN.aif
 *   assets/thunder_N.mp3 the thunder heard in the footage's own audio
 *
 * The webcam sees your body (MediaPipe Pose, 33 landmarks, in-browser); the storm answers:
 *   move        -> rain swells, real flashes come more often
 *   reach up    -> a real lightning flash is called up
 *   both hands  -> charge; hold it and the sky answers harder
 *   idle        -> real flashes on their own
 */

const MP_VERSION = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

const N_STRIKES = 12;
const STRIKE_LEN = 2.8;          // seconds per strike clip
const STRIKE_FADE_AT = 2.5;      // start fading the clip out (s)

const $ = id => document.getElementById(id);
const canvas = $('stage');
const ctx = canvas.getContext('2d');
const cam = $('cam');
const ambient = $('ambient');
const strikeEl = $('strike');
const preview = $('preview');
const pctx = preview.getContext('2d');

const canWebm = document.createElement('video').canPlayType('video/webm; codecs="vp9"') !== '';

// ---------------------------------------------------------------- state
const S = {
  W: 0, H: 0, dpr: 1,
  running: false,
  mode: null,              // 'camera' | 'file' | 'demo'
  landmarks: null,
  prevLm: null,
  lastSeen: 0,
  energy: 0,               // 0..1 storm intensity (motion driven)
  charge: 0,               // palm-charge while both hands are up
  cooldown: 0,             // strike cooldown (s)
  ambientTimer: 2.2,
  t: 0,
  rawDt: 0.016,
  camStream: null,
  poseReady: false,
  lastDetect: 0,
  skelAlpha: 0,
  strikeActive: false,
  strikeIdx: 0,
  lastStrikeIdx: 0,
  strikeStarted: 0,
  strikePower: 0,
};

const L = {
  NOSE: 0, L_SHOULDER: 11, R_SHOULDER: 12, L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16, L_INDEX: 19, R_INDEX: 20,
  L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26, L_ANKLE: 27, R_ANKLE: 28,
  L_HEEL: 29, R_HEEL: 30, L_FOOT: 31, R_FOOT: 32,
};

const BONES = [
  [0, 11], [0, 12],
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

// ---------------------------------------------------------------- sound (all from the original piece)
const AUD = { rain: null, thunders: [], started: false };

function initAudio() {
  if (AUD.started) return;
  AUD.started = true;
  AUD.rain = new Audio('assets/rain.mp3');
  AUD.rain.loop = true; AUD.rain.volume = 0;
  for (let i = 1; i <= 3; i++) {
    const a = new Audio(`assets/thunder_${i}.mp3`);
    a.preload = 'auto';
    AUD.thunders.push(a);
  }
  AUD.rain.play().catch(() => {});
}

function thunderSound(power) {
  if (!AUD.started || !AUD.thunders.length) return;
  const a = AUD.thunders[Math.floor(Math.random() * AUD.thunders.length)];
  try { a.currentTime = 0; a.volume = Math.min(1, 0.35 + power * 0.45); a.play().catch(() => {}); } catch (e) {}
}

function updateRainAudio() {
  if (!AUD.rain) return;
  const target = 0.06 + S.energy * 0.5;
  AUD.rain.volume += (target - AUD.rain.volume) * 0.06;
}

// ---------------------------------------------------------------- real footage strike player
function triggerStrike(power = 1) {
  let idx = 1 + Math.floor(Math.random() * N_STRIKES);
  if (idx === S.lastStrikeIdx) idx = (idx % N_STRIKES) + 1;
  S.lastStrikeIdx = idx;
  S.strikeIdx = idx;

  strikeEl.src = `assets/strike_${String(idx).padStart(2, '0')}.${canWebm ? 'webm' : 'mp4'}`;
  strikeEl.currentTime = 0;
  strikeEl.classList.add('on');
  strikeEl.play().catch(() => {});
  S.strikeActive = true;
  S.strikeStarted = S.t;
  S.strikePower = power;
  thunderSound(power);
}

function strikeTick() {
  if (!S.strikeActive) return;
  const age = S.t - S.strikeStarted;
  if (age > STRIKE_FADE_AT) strikeEl.classList.remove('on');
  if (age > STRIKE_LEN) {
    S.strikeActive = false;
    strikeEl.pause();
    strikeEl.classList.remove('on');
  }
}

// the clip can also end on its own (video time vs sim time can drift)
strikeEl.addEventListener('ended', () => {
  S.strikeActive = false;
  strikeEl.classList.remove('on');
});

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
  if (now - S.lastDetect < 33) return;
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
  if (cyc >= 0.35 && cyc < 0.50) raise = 0.08 + (cyc - 0.35) / 0.15 * 0.92;
  else if (cyc >= 0.50 && cyc < 0.75) raise = 1.0;
  else if (cyc >= 0.75 && cyc < 1.0) raise = 1.0 - (cyc - 0.75) / 0.25 * 0.92;
  const sway = Math.sin(t * 2.6) * 0.2;
  const thL = Math.PI * (0.12 + 0.86 * raise) + sway, thR = Math.PI * (0.12 + 0.86 * raise) - sway;
  const arm = (side, th, bend) => {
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
  arm('L', thL, 0.15);
  arm('R', thR, -0.15);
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

  // motion energy (real elapsed time, so a throttled tab still reads right)
  if (lm && S.prevLm && fresh) {
    const ids = [15, 16, 13, 14, 11, 12, 25, 26, 27, 28, 0];
    let sum = 0, n = 0;
    for (const i of ids) {
      const a = lm[i], b = S.prevLm[i];
      if (!a || !b) continue;
      sum += Math.hypot(a.x - b.x, a.y - b.y);
      n++;
    }
    const speed = n ? sum / n / (S.rawDt || Math.max(dt, 0.001)) : 0;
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
    const upL = wl.y < sl.y - 0.02;
    const upR = wr.y < sr.y - 0.02;
    const both = upL && upR;

    if (both) {
      S.charge += dt;
      if (S.charge > 0.35 && S.cooldown <= 0) {
        triggerStrike(Math.min(1, 0.7 + S.charge * 0.4));
        S.charge = 0;
        S.cooldown = 0.7;
      }
    } else {
      S.charge = Math.max(0, S.charge - dt * 2);
      const upW = upL ? wl : upR ? wr : null;
      if (upW && S.cooldown <= 0) {
        triggerStrike(0.75 + Math.random() * 0.25);
        S.cooldown = 0.85;
      }
    }
  } else if (S.lastSeen < S.t - 0.6 && S.mode !== null && S.mode !== 'demo') {
    showMsg('stand back — let the storm see you');
  }
}

// ---------------------------------------------------------------- ambient storm (real flashes on their own)
function ambientTick(dt) {
  S.ambientTimer -= dt;
  const want = 2.4 - S.energy * 1.9;
  if (S.ambientTimer <= 0) {
    S.ambientTimer = Math.max(0.5, want) + Math.random() * 2.2;
    if (!S.strikeActive) triggerStrike(0.45 + Math.random() * 0.35);
  }
}

// ---------------------------------------------------------------- render (skeleton overlay on the video)
function drawSkeleton() {
  const lm = S.landmarks;
  const fresh = lm && (S.t - S.lastSeen) < 0.4;
  S.skelAlpha += ((fresh ? 1 : 0) - S.skelAlpha) * 0.075;
  ctx.clearRect(0, 0, S.W, S.H);
  if (!lm || S.skelAlpha < 0.01) return;
  const sx = x => (1 - x) * S.W;
  const sy = y => y * S.H;
  const a = S.skelAlpha;

  ctx.save();
  ctx.lineCap = 'round';

  // bones — thin cyan constellation
  ctx.strokeStyle = `rgba(125,216,247,${0.28 * a})`;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  for (const [i, j] of BONES) {
    const A = lm[i], B = lm[j];
    if (!A || !B) continue;
    ctx.moveTo(sx(A.x), sy(A.y));
    ctx.lineTo(sx(B.x), sy(B.y));
  }
  ctx.stroke();

  // joints
  ctx.fillStyle = `rgba(125,216,247,${0.4 * a})`;
  for (const i of [0, 11, 12, 13, 14, 23, 24, 25, 26, 27, 28]) {
    const P = lm[i]; if (!P) continue;
    ctx.beginPath(); ctx.arc(sx(P.x), sy(P.y), 2.2, 0, Math.PI * 2); ctx.fill();
  }

  // hands — gold, the conductors
  ctx.fillStyle = `rgba(212,175,55,${0.85 * a})`;
  for (const i of [15, 16]) {
    const P = lm[i]; if (!P) continue;
    ctx.beginPath();
    ctx.arc(sx(P.x), sy(P.y), 4.5 + S.charge * 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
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
  strikeTick();
  ambientTick(dt);
  drawSkeleton();
  updateRainAudio();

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
  S.ambientTimer = 2.0;
  initAudio();
  ambient.play().catch(() => {});
  showMsg(mode === 'camera' ? 'stand back — let the storm see you' : '');
  setTimeout(() => { if (S.running && !S.strikeActive) triggerStrike(0.55); }, 700);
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
window.LF = { S, strike: triggerStrike, enterStorm, demoLandmarks, detectPose, loadPose, get poseLandmarker() { return poseLandmarker; } };
