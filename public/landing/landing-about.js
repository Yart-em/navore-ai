/* NAVORE · about page behaviour
   - scroll reveals (once), count-up stats (once)
   - Lottie illustrations: loaded lazily, play only while on screen,
     rest frame under prefers-reduced-motion
   - the engine matrix lights the card whose quadrant the animation is in
   - pauses the WebGPU sea once the hero has scrolled away ('navore:sea') */
(function () {
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var hasIO = 'IntersectionObserver' in window;

  /* ---- sea pause ---- */
  var hero = document.querySelector('.stage');
  if (hero && hasIO) {
    new IntersectionObserver(function (entries) {
      var visible = entries[0].isIntersecting;
      window.dispatchEvent(new CustomEvent('navore:sea', { detail: { visible: visible } }));
      var v = document.querySelector('video.seavideo');
      if (v) { if (visible) v.play().catch(function () {}); else v.pause(); }
    }, { rootMargin: '0px 0px -2% 0px' }).observe(hero);
  }

  /* ---- reveals ---- */
  var reveals = document.querySelectorAll('.reveal');
  if (!hasIO) {
    reveals.forEach(function (el) { el.classList.add('in'); });
  } else {
    var ro = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add('in');
        ro.unobserve(e.target);
      });
    }, { rootMargin: '0px 0px -10% 0px', threshold: 0.12 });
    reveals.forEach(function (el) { ro.observe(el); });
  }

  /* ---- count-up ---- */
  function fmt(n, dec) {
    return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function countUp(el) {
    var to = parseFloat(el.getAttribute('data-count'));
    var dec = parseInt(el.getAttribute('data-dec') || '0', 10);
    var pre = el.getAttribute('data-pre') || '', suf = el.getAttribute('data-suf') || '';
    var final = pre + fmt(to, dec) + suf;
    if (reduce) { el.textContent = final; return; }
    var dur = 1100, t0 = performance.now();
    el.style.minWidth = el.offsetWidth + 'px';        // no jitter while digits change
    function step(now) {
      var p = Math.min(1, (now - t0) / dur);
      var e = 1 - Math.pow(1 - p, 4);                  // ease-out quart
      el.textContent = p < 1 ? pre + fmt(to * e, dec) + suf : final;
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
  var nums = document.querySelectorAll('[data-count]');
  if (hasIO) {
    var co = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        co.unobserve(e.target);
        countUp(e.target);
      });
    }, { threshold: 0.6 });
    nums.forEach(function (el) { co.observe(el); });
  }

  /* ---- Lottie ---- */
  var holders = document.querySelectorAll('[data-lottie]');
  if (!window.lottie || !holders.length) {
    holders.forEach(function (h) { var f = h.closest('figure,.hub'); if (f) f.classList.add('lottie-missing'); });
    return;
  }
  function boot(h) {
    var anim = window.lottie.loadAnimation({
      container: h, renderer: 'svg', loop: true, autoplay: false,
      path: h.getAttribute('data-lottie'),
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: true }
    });
    h._anim = anim;
    anim.addEventListener('DOMLoaded', function () {
      if (reduce) { anim.goToAndStop(parseInt(h.getAttribute('data-rest') || '0', 10), true); return; }
      if (h._onscreen) anim.play();
    });
    var sync = h.getAttribute('data-sync');
    if (sync && !reduce) {
      var cards = document.querySelectorAll(sync);
      var phase = parseInt(h.getAttribute('data-phase') || '45', 10);
      var cur = -1;
      anim.addEventListener('enterFrame', function () {
        // the spark leaves the star at k*phase and lands ~22 frames later
        var q = Math.floor(((anim.currentFrame - 20 + 180) % 180) / phase) % 4;
        if (q === cur) return;
        cur = q;
        cards.forEach(function (c) { c.classList.toggle('live', +c.getAttribute('data-q') === q); });
      });
    }
  }
  if (!hasIO) { holders.forEach(function (h) { h._onscreen = true; boot(h); }); return; }
  var near = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (!e.isIntersecting) return;
      near.unobserve(e.target);
      boot(e.target);
    });
  }, { rootMargin: '600px 0px' });
  var seen = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      var h = e.target;
      h._onscreen = e.isIntersecting;
      if (!h._anim || reduce || !h._anim.isLoaded) return;
      if (e.isIntersecting) h._anim.play(); else h._anim.pause();
    });
  }, { threshold: 0.05 });
  holders.forEach(function (h) { near.observe(h); seen.observe(h); });
})();
