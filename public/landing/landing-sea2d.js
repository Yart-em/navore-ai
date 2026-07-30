/* ============================================================
   NAVORE landing — 2D-canvas midnight sea (classic script, no
   modules, no dependencies). This is the always-works renderer:
   it backs the no-WebGPU path (iOS/macOS Safari), module-load
   failures, and the watchdog. Exposes window.Sea2D {start, stop}.
   Moon glow at the horizon, glitter path, slow swell lines.
   ============================================================ */
(function () {
  'use strict';

  var active = null;

  function start() {
    if (active) return;
    var canvas = document.createElement('canvas');
    canvas.className = 'sea2d';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.prepend(canvas);
    var ctx = canvas.getContext('2d');
    if (!ctx) { canvas.remove(); return; }
    var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var HORIZON = 0.59;   // fraction of height
    var MOON_X = 0.62;    // fraction of width — matches the WebGPU scene
    var W, H, dpr, sparks;

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + 'px';
      canvas.style.height = H + 'px';
      // glitter particles, clustered around the moon path
      var n = Math.min(520, Math.round((W * H) / 2600));
      sparks = [];
      for (var i = 0; i < n; i++) {
        var gx = (Math.random() + Math.random() + Math.random()) / 3; // gaussian-ish
        var depth = Math.pow(Math.random(), 0.75);                    // denser near horizon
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
      var horizonY = HORIZON * H;

      // sky
      var sky = ctx.createLinearGradient(0, 0, 0, horizonY);
      sky.addColorStop(0, '#040406');
      sky.addColorStop(0.75, '#05070e');
      sky.addColorStop(1, '#0a1424');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, W, horizonY + 1);

      // sea body
      var sea = ctx.createLinearGradient(0, horizonY, 0, H);
      sea.addColorStop(0, '#0a1322');
      sea.addColorStop(0.35, '#060b14');
      sea.addColorStop(1, '#04060b');
      ctx.fillStyle = sea;
      ctx.fillRect(0, horizonY, W, H - horizonY);

      // moon glow at the horizon
      var glow = ctx.createRadialGradient(MOON_X * W, horizonY, 0, MOON_X * W, horizonY, H * 0.34);
      glow.addColorStop(0, 'rgba(200,215,240,0.20)');
      glow.addColorStop(0.35, 'rgba(170,190,225,0.08)');
      glow.addColorStop(1, 'rgba(170,190,225,0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, W, H);

      // slow swell lines just under the horizon
      ctx.lineWidth = 1;
      for (var band = 0; band < 3; band++) {
        var yBase = horizonY + H * (0.015 + band * 0.035);
        var amp = 1.2 + band * 1.4;
        ctx.strokeStyle = 'rgba(158,178,216,' + (0.10 - band * 0.028).toFixed(3) + ')';
        ctx.beginPath();
        for (var x = 0; x <= W; x += 6) {
          var y = yBase + Math.sin(x * 0.011 + t * (0.35 + band * 0.14) + band * 2.1) * amp;
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }

      // glitter path
      for (var i = 0; i < sparks.length; i++) {
        var s = sparks[i];
        var tw = 0.30 + 0.70 * Math.abs(Math.sin(t * s.speed + s.phase));
        var a = s.glow * tw;
        if (a < 0.03) continue;
        ctx.fillStyle = 'rgba(205,220,245,' + a.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(s.x, s.y + Math.sin(t * 0.6 + s.phase) * 1.2, s.r, 0, 6.2832);
        ctx.fill();
      }
    }

    var raf = 0;
    var running = false;
    var t0 = performance.now();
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
    function onResize() { resize(); if (!running) paint(0); }
    function onVisibility() { setRunning(!document.hidden); }

    resize();
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibility);
    if (reduceMotion) paint(0);
    else setRunning(true);

    active = {
      stop: function () {
        setRunning(false);
        window.removeEventListener('resize', onResize);
        document.removeEventListener('visibilitychange', onVisibility);
        canvas.remove();
        active = null;
      }
    };
  }

  function stop() {
    if (active) active.stop();
  }

  window.Sea2D = { start: start, stop: stop };
})();
