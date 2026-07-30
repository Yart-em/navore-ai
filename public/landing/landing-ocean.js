import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import {
  Fn, pass, uniform, float, vec2, vec3, vec4,
  sin, cos, dot, cross, normalize, mix, pow, max, clamp,
  fract, floor, smoothstep, distance, reflect,
  positionLocal, positionWorld, cameraPosition
} from 'three/tsl';

/* ============================================================
   Remix of "Open Sea — Realtime Ocean" for the Navore landing:
   fixed MIDNIGHT palette (moon, not sun), no control panel,
   passive camera drift, loader hand-off to the page.
   ============================================================ */

const loaderEl = document.getElementById('loader');
const loaderTitleEl = document.getElementById('loaderTitle');
const loaderStatusEl = document.getElementById('loaderStatus');
const loaderBarEl = document.getElementById('loaderBar');

/* ============================================================
   Uniforms — shared by ocean and sky so both always agree
   ============================================================ */
const timeUniform = uniform(0);
const seaUniform = uniform(0.25 + 0.45 * 1.5); // sea state 45/100, as the original default
const sunDirUniform = uniform(new THREE.Vector3(0, 1, 0));
const sunColorUniform = uniform(new THREE.Color(1, 1, 1));
const horizonColorUniform = uniform(new THREE.Color(0.52, 0.68, 0.82));
const zenithColorUniform = uniform(new THREE.Color(0.07, 0.2, 0.42));
const deepColorUniform = uniform(new THREE.Color(0.015, 0.09, 0.11));
const shallowColorUniform = uniform(new THREE.Color(0.06, 0.32, 0.36));

/* ============================================================
   Gerstner swell — five directional components, constants
   precomputed on the CPU once
   ============================================================ */
const WAVE_PARAMS = [
  { dir: [1.0, 0.0], wavelength: 60.0, steepness: 0.12 },
  { dir: [0.6, 0.8], wavelength: 31.0, steepness: 0.12 },
  { dir: [-0.7, 0.7], wavelength: 18.0, steepness: 0.09 },
  { dir: [0.3, -0.95], wavelength: 9.5, steepness: 0.07 },
  { dir: [-0.35, -0.94], wavelength: 5.0, steepness: 0.05 }
];

const WAVES = WAVE_PARAMS.map(({ dir, wavelength, steepness }) => {
  const len = Math.hypot(dir[0], dir[1]);
  const k = (2 * Math.PI) / wavelength;
  return {
    dx: dir[0] / len,
    dz: dir[1] / len,
    k,
    c: Math.sqrt(9.8 * k),
    steepness
  };
});

const wavePhase = (w, xz, time) =>
  float(w.k).mul(dot(vec2(w.dx, w.dz), xz).sub(time.mul(w.c)));

const wavePosition = Fn(([xz, time, sea]) => {
  const p = vec3(xz.x, 0.0, xz.y).toVar();
  for (const w of WAVES) {
    const a = float(w.steepness).mul(sea).div(w.k);
    const f = wavePhase(w, xz, time);
    p.x.addAssign(a.mul(w.dx).mul(cos(f)));
    p.y.addAssign(a.mul(sin(f)));
    p.z.addAssign(a.mul(w.dz).mul(cos(f)));
  }
  return p;
});

const waveNormal = Fn(([xz, time, sea]) => {
  const tangent = vec3(1.0, 0.0, 0.0).toVar();
  const binormal = vec3(0.0, 0.0, 1.0).toVar();
  for (const w of WAVES) {
    const q = float(w.steepness).mul(sea);
    const f = wavePhase(w, xz, time);
    const s = sin(f);
    const co = cos(f);
    tangent.x.subAssign(q.mul(w.dx * w.dx).mul(s));
    tangent.y.addAssign(q.mul(w.dx).mul(co));
    tangent.z.subAssign(q.mul(w.dx * w.dz).mul(s));
    binormal.x.subAssign(q.mul(w.dx * w.dz).mul(s));
    binormal.y.addAssign(q.mul(w.dz).mul(co));
    binormal.z.subAssign(q.mul(w.dz * w.dz).mul(s));
  }
  return normalize(cross(binormal, tangent));
});

const waveCrest = Fn(([xz, time, sea]) => {
  const h = float(0.0).toVar();
  for (const w of WAVES) {
    const a = float(w.steepness).mul(sea).div(w.k);
    h.addAssign(a.mul(sin(wavePhase(w, xz, time))));
  }
  return h;
});

/* ============================================================
   Procedural gradient noise + 3-octave FBM
   ============================================================ */
const hash2 = Fn(([p]) => {
  const h = vec2(
    dot(p, vec2(127.1, 311.7)),
    dot(p, vec2(269.5, 183.3))
  );
  return fract(sin(h).mul(43758.5453)).mul(2.0).sub(1.0);
});

const gradNoise = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(f.mul(f.mul(6.0).sub(15.0)).add(10.0));
  const n00 = dot(hash2(i), f);
  const n10 = dot(hash2(i.add(vec2(1.0, 0.0))), f.sub(vec2(1.0, 0.0)));
  const n01 = dot(hash2(i.add(vec2(0.0, 1.0))), f.sub(vec2(0.0, 1.0)));
  const n11 = dot(hash2(i.add(vec2(1.0, 1.0))), f.sub(vec2(1.0, 1.0)));
  return mix(mix(n00, n10, u.x), mix(n01, n11, u.x), u.y);
});

const fbm = Fn(([p]) =>
  gradNoise(p)
    .add(gradNoise(p.mul(2.04).add(vec2(17.3, 9.1))).mul(0.5))
    .add(gradNoise(p.mul(4.11).add(vec2(42.7, 28.6))).mul(0.25))
);

const detailHeight = Fn(([xz, time]) => {
  const driftA = vec2(time.mul(0.55), time.mul(0.32));
  const driftB = vec2(time.mul(-0.4), time.mul(0.5));
  return fbm(xz.mul(0.85).add(driftA)).add(fbm(xz.mul(2.1).add(driftB)).mul(0.45));
});

/* ============================================================
   Shared analytic sky — used by the dome AND water reflection
   ============================================================ */
const skyColor = Fn(([rawDir]) => {
  const dir = normalize(rawDir).toVar();
  const up = clamp(dir.y, -0.15, 1.0);
  const sky = mix(horizonColorUniform, zenithColorUniform, pow(max(up, 0.0), 0.42)).toVar();

  const hazeColor = deepColorUniform.mul(1.4).add(horizonColorUniform.mul(0.25));
  sky.assign(mix(sky, hazeColor, smoothstep(-0.15, 0.0, dir.y).oneMinus()));

  const s = max(dot(dir, sunDirUniform), 0.0);
  sky.addAssign(sunColorUniform.mul(pow(s, 10.0)).mul(0.18));                 // wide halo
  sky.addAssign(sunColorUniform.mul(smoothstep(0.9994, 0.9998, s)).mul(30.0)); // moon disk
  return sky;
});

/* ============================================================
   Ocean material — MeshBasicNodeMaterial, all lighting manual
   ============================================================ */
const oceanMaterial = new THREE.MeshBasicNodeMaterial();
oceanMaterial.positionNode = wavePosition(positionLocal.xz, timeUniform, seaUniform);
oceanMaterial.colorNode = Fn(() => {
  const P = positionWorld.toVar();
  const xz = P.xz;

  const n0 = waveNormal(xz, timeUniform, seaUniform);
  const h0 = detailHeight(xz, timeUniform);
  const hx = detailHeight(xz.add(vec2(0.1, 0.0)), timeUniform);
  const hz = detailHeight(xz.add(vec2(0.0, 0.1)), timeUniform);
  const detail = vec3(h0.sub(hx), 0.0, h0.sub(hz))
    .mul(float(1.5).mul(seaUniform.mul(0.6).add(0.4)));
  const N = normalize(n0.add(detail)).toVar();

  const V = normalize(cameraPosition.sub(P)).toVar();
  const crest = waveCrest(xz, timeUniform, seaUniform).toVar();

  const body = mix(
    deepColorUniform,
    shallowColorUniform,
    clamp(crest.mul(0.35).add(0.45), 0.0, 1.0)
  ).toVar();
  const sss = pow(max(dot(V, sunDirUniform), 0.0), 3.0).mul(max(crest, 0.0)).mul(0.18);
  body.addAssign(mix(shallowColorUniform, sunColorUniform, 0.5).mul(sss));

  const R = reflect(V.negate(), N).toVar();
  R.y.assign(max(R.y, 0.04));
  R.assign(normalize(R));

  const fresnel = float(0.02).add(
    float(0.98).mul(pow(max(dot(N, V), 0.0).oneMinus(), 5.0))
  );
  const color = mix(body, skyColor(R), fresnel).toVar();

  // moonlight specular: tight noise-broken glitter + broad sheen
  const H = normalize(sunDirUniform.add(V));
  const glitterNoise = fbm(xz.mul(2.1).add(vec2(timeUniform.mul(-0.4), timeUniform.mul(0.5))))
    .mul(0.5).add(0.5);
  const glitter = pow(max(dot(N, H), 0.0), 500.0).mul(mix(0.4, 3.4, glitterNoise));
  const sheen = pow(max(dot(N, H), 0.0), 48.0).mul(0.12);
  color.addAssign(sunColorUniform.mul(glitter.add(sheen)));

  const foamNoise = fbm(xz.mul(1.1).add(vec2(timeUniform.mul(0.22), timeUniform.mul(0.14))))
    .mul(0.5).add(0.5);
  const foam = smoothstep(0.5, 0.95, foamNoise).mul(smoothstep(1.0, 2.0, crest));
  color.assign(mix(color, vec3(0.82, 0.88, 0.9), clamp(foam.mul(0.85), 0.0, 1.0)));

  const camDist = distance(cameraPosition, P);
  color.assign(mix(color, horizonColorUniform, smoothstep(150.0, 290.0, camDist)));

  return vec4(color, 1.0);
})();

/* ============================================================
   Sky dome — same sky function + a thin moonlit cloud band,
   clouds dimmed hard for night
   ============================================================ */
const skyMaterial = new THREE.MeshBasicNodeMaterial();
skyMaterial.side = THREE.BackSide;
skyMaterial.depthWrite = false;
skyMaterial.colorNode = Fn(() => {
  const dir = normalize(positionWorld).toVar();
  const color = skyColor(dir).toVar();

  const band = smoothstep(0.03, 0.16, dir.y)
    .mul(smoothstep(0.22, 0.6, dir.y).oneMinus());
  const cloudUV = dir.xz.div(dir.y.add(0.18)).mul(0.55);
  const cloudDrift = vec2(timeUniform.mul(0.006), timeUniform.mul(0.003));
  const cloudNoise = fbm(cloudUV.add(cloudDrift)).mul(0.5).add(0.5);
  const clouds = smoothstep(0.62, 0.95, cloudNoise).mul(band);
  const cloudColor = mix(vec3(0.92, 0.9, 0.87), sunColorUniform, 0.25).mul(0.12); // night-dimmed
  color.assign(mix(color, cloudColor, clamp(clouds.mul(0.6), 0.0, 1.0)));

  return vec4(color, 1.0);
})();

/* ============================================================
   Midnight palette — moon high and slightly off-axis so the
   glitter path falls across the lower frame, behind the type.
   Tuned against the Slash tokens: zenith ≈ onyx #040406.
   ============================================================ */
function applyMidnight() {
  const elevation = 0.52;
  const azimuth = 0.32;
  const ce = Math.cos(elevation);
  sunDirUniform.value.set(
    ce * Math.sin(azimuth),
    Math.sin(elevation),
    -ce * Math.cos(azimuth)
  );

  zenithColorUniform.value.setRGB(0.004, 0.006, 0.016);   // near-onyx sky
  horizonColorUniform.value.setRGB(0.045, 0.062, 0.105);  // faint cold horizon glow
  deepColorUniform.value.setRGB(0.004, 0.009, 0.016);     // black-blue water
  shallowColorUniform.value.setRGB(0.014, 0.04, 0.068);   // crest lift
  const mi = 1.15;                                        // moon intensity
  sunColorUniform.value.setRGB(0.62 * mi, 0.72 * mi, 0.92 * mi); // cold moonlight
}

/* ============================================================
   Scene setup
   ============================================================ */
let renderer, scene, camera, controls, postProcessing;
let revealed = false;
let prevTime = 0;

function status(msg) {
  console.log('[landing]', msg);
  if (loaderStatusEl && loaderStatusEl.isConnected) loaderStatusEl.textContent = msg;
}

async function init() {
  status('creating renderer…');
  renderer = new THREE.WebGPURenderer({
    antialias: true,
    powerPreference: 'high-performance'
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  document.body.prepend(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color('#040406');

  camera = new THREE.PerspectiveCamera(
    55,
    window.innerWidth / window.innerHeight,
    0.5,
    8000
  );
  camera.position.set(0, 5.5, 17);

  const oceanGeometry = new THREE.PlaneGeometry(420, 420, 440, 440);
  oceanGeometry.rotateX(-Math.PI / 2);
  const ocean = new THREE.Mesh(oceanGeometry, oceanMaterial);
  ocean.frustumCulled = false;
  scene.add(ocean);

  const sky = new THREE.Mesh(new THREE.SphereGeometry(4000, 48, 24), skyMaterial);
  sky.renderOrder = -1;
  sky.frustumCulled = false;
  scene.add(sky);

  // passive drift only — the canvas sits behind the page and takes no input
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enabled = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.target.set(0, 1.5, 0);
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.22;

  status('requesting WebGPU device…');
  await Promise.race([
    renderer.init(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('WebGPU device request timed out')), 20000))
  ]);

  status('compiling shaders…');
  postProcessing = new THREE.PostProcessing(renderer);
  const scenePass = pass(scene, camera);
  const sceneColor = scenePass.getTextureNode('output');
  postProcessing.outputNode = sceneColor.add(bloom(sceneColor, 0.35, 0.3, 0.9));

  // precompile pipelines here — if a driver hangs on compile it hangs with a
  // visible status, and a timeout lets the first frame retry instead of dying
  try {
    await Promise.race([
      renderer.compileAsync(scene, camera),
      new Promise((res) => setTimeout(res, 25000))
    ]);
  } catch (e) {
    console.warn('[landing] compileAsync failed, first frame will compile instead', e);
  }

  applyMidnight();

  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', onVisibilityChange);

  // GPU reset/driver crash after everything is live → drop to the static
  // gradient. Registered after the listeners so teardown removes real ones;
  // a loss before this point is caught by the init catch / watchdog instead.
  const gpuDevice = renderer.device || (renderer.backend && renderer.backend.device);
  if (gpuDevice && gpuDevice.lost) {
    gpuDevice.lost.then(() => {
      renderer.setAnimationLoop(null);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('resize', onResize);
      renderer.domElement.remove();
      fallback('GPU device lost');
    });
  }

  status('first frame…');
  prevTime = performance.now();
  renderer.setAnimationLoop(frame);
}

/* ============================================================
   Animation loop + lifecycle
   ============================================================ */
function frame(nowMs) {
  const dt = Math.min((nowMs - prevTime) / 1000, 0.1);
  prevTime = nowMs;

  timeUniform.value += dt;
  controls.update();
  postProcessing.render();

  if (!revealed) {
    revealed = true;
    if (sea2d) sea2d.stop(); // WebGPU came through after a watchdog fallback
    document.body.classList.remove('fallback');
    if (loaderEl.isConnected) loaderEl.classList.add('hidden');
    document.body.classList.add('loaded');
  }
}

function onVisibilityChange() {
  if (document.hidden) {
    renderer.setAnimationLoop(null);
  } else {
    prevTime = performance.now();
    renderer.setAnimationLoop(frame);
  }
}

function onResize() {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
}

/* ============================================================
   Boot + failure states
   ============================================================ */
function showError(title, message) {
  loaderTitleEl.textContent = title;
  loaderTitleEl.classList.add('error');
  loaderBarEl.style.display = 'none';
  loaderStatusEl.textContent = message;
}

/* ============================================================
   2D-canvas midnight sea — the no-WebGPU path (iOS Safari etc).
   Moon glow at the horizon, glitter path, slow swell lines.
   ============================================================ */
let sea2d = null;

function startFallbackSea() {
  if (sea2d) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'sea2d';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.prepend(canvas);
  const ctx = canvas.getContext('2d');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const HORIZON = 0.59;   // fraction of height
  const MOON_X = 0.62;    // fraction of width — matches the WebGPU scene
  let W, H, dpr, sparks;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    // glitter particles, clustered around the moon path
    const n = Math.min(520, Math.round((W * H) / 2600));
    sparks = [];
    for (let i = 0; i < n; i++) {
      const gx = (Math.random() + Math.random() + Math.random()) / 3; // gaussian-ish
      const depth = Math.pow(Math.random(), 0.75);                    // denser near horizon
      sparks.push({
        x: (MOON_X + (gx - 0.5) * 0.85) * W,
        y: (HORIZON + 0.015 + depth * (1 - HORIZON - 0.02)) * H,
        r: (0.5 + Math.random() * 1.1) * (0.55 + depth * 0.75),
        phase: Math.random() * Math.PI * 2,
        speed: 0.5 + Math.random() * 1.4,
        glow: 0.25 + (1 - Math.abs(gx - 0.5) * 2) * 0.55
      });
    }
  }

  function paint(t) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const horizonY = HORIZON * H;

    // sky
    const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
    sky.addColorStop(0, '#040406');
    sky.addColorStop(0.75, '#05070e');
    sky.addColorStop(1, '#0a1424');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, horizonY + 1);

    // sea body
    const sea = ctx.createLinearGradient(0, horizonY, 0, H);
    sea.addColorStop(0, '#0a1322');
    sea.addColorStop(0.35, '#060b14');
    sea.addColorStop(1, '#04060b');
    ctx.fillStyle = sea;
    ctx.fillRect(0, horizonY, W, H - horizonY);

    // moon glow at the horizon
    const glow = ctx.createRadialGradient(MOON_X * W, horizonY, 0, MOON_X * W, horizonY, H * 0.34);
    glow.addColorStop(0, 'rgba(200,215,240,0.20)');
    glow.addColorStop(0.35, 'rgba(170,190,225,0.08)');
    glow.addColorStop(1, 'rgba(170,190,225,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);

    // slow swell lines just under the horizon
    ctx.lineWidth = 1;
    for (let band = 0; band < 3; band++) {
      const yBase = horizonY + H * (0.015 + band * 0.035);
      const amp = 1.2 + band * 1.4;
      ctx.strokeStyle = `rgba(158,178,216,${0.10 - band * 0.028})`;
      ctx.beginPath();
      for (let x = 0; x <= W; x += 6) {
        const y = yBase + Math.sin(x * 0.011 + t * (0.35 + band * 0.14) + band * 2.1) * amp;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // glitter path
    for (const s of sparks) {
      const tw = 0.30 + 0.70 * Math.abs(Math.sin(t * s.speed + s.phase));
      const a = s.glow * tw;
      if (a < 0.03) continue;
      ctx.fillStyle = `rgba(205,220,245,${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(s.x, s.y + Math.sin(t * 0.6 + s.phase) * 1.2, s.r, 0, 6.2832);
      ctx.fill();
    }
  }

  let raf = 0;
  let running = false;
  const t0 = performance.now();
  function loop(now) {
    paint((now - t0) / 1000);
    if (running) raf = requestAnimationFrame(loop);
  }
  function setRunning(on) {
    if (on === running) return;
    running = on;
    if (on) raf = requestAnimationFrame(loop);
    else cancelAnimationFrame(raf);
  }

  resize();
  window.addEventListener('resize', () => { resize(); if (!running) paint(0); });
  document.addEventListener('visibilitychange', () => setRunning(!document.hidden));
  if (reduceMotion) paint(0);
  else setRunning(true);

  sea2d = {
    stop() {
      setRunning(false);
      window.removeEventListener('resize', resize);
      canvas.remove();
      sea2d = null;
    }
  };
}

/* graceful degradation: static midnight gradient, content always wins */
function fallback(reason) {
  console.warn('[landing] static fallback:', reason);
  document.body.classList.add('fallback', 'loaded');
  if (loaderEl.isConnected) loaderEl.classList.add('hidden');
  startFallbackSea();
}

const qs = new URLSearchParams(location.search);
if (qs.has('still')) {
  // debug/verification mode: no loader gate, no entrance animation
  loaderEl.remove();
  document.body.classList.add('loaded', 'noanim');
}

if (qs.has('fallback')) {
  // debug mode: force the static seascape
  fallback('forced via ?fallback');
} else if (!navigator.gpu) {
  fallback('WebGPU unavailable');
} else {
  // failsafe: never trap the content behind the loader
  setTimeout(() => {
    if (!revealed) fallback('watchdog timeout');
  }, 12000);
  init().catch((err) => {
    console.error(err);
    fallback(err && err.message ? err.message : err);
  });
}
