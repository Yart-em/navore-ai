/* ============================================================
   NAVORE landing — video midnight sea for the Apple ecosystem
   (classic script, no modules, no dependencies).
   iOS/macOS Safari can't drive the WebGPU ocean, so Apple gets
   an H.264 loop (universally decodable there — the source WebM
   is AV1, which most Apple hardware will not play). Exposes
   window.SeaVideo {start, stop, isApple}. Falls through to
   window.Sea2D if the video can't load or play.
   ============================================================ */
(function () {
  'use strict';

  var active = null;

  // macOS/iOS Safari. Desktop Chrome/Edge/Opera keep the WebGPU path;
  // iOS Chromium (CriOS/EdgiOS/OPiOS/FxiOS) is WKWebView — also Apple.
  var ua = navigator.userAgent || '';
  var isApple = /AppleWebKit/.test(ua) && !/(Chrome|Chromium|Edg|OPR|SamsungBrowser|Android)/.test(ua);
  if (/(CriOS|EdgiOS|OPiOS|FxiOS)/.test(ua)) isApple = true;

  function start() {
    if (active) return;
    var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    // reduced motion: no video at all — a paused <video> paints a big play
    // glyph on iOS. The 2D sea renders one static frame instead.
    if (reduceMotion) {
      if (window.Sea2D) window.Sea2D.start();
      return;
    }

    var video = document.createElement('video');
    video.className = 'seavideo';
    video.setAttribute('aria-hidden', 'true');
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.disablePictureInPicture = true;
    video.preload = 'auto';
    video.poster = '/landing/media/ocean_poster.jpg';
    video.autoplay = true;
    // hidden until genuinely playing — otherwise iOS/macOS Safari paint a
    // play button over the stalled element
    video.style.opacity = '0';
    video.style.transition = 'opacity .8s ease';

    var s720 = document.createElement('source');
    s720.src = '/landing/media/ocean_loop_720.mp4';
    s720.type = 'video/mp4';
    s720.media = '(max-width: 820px)';
    var s1080 = document.createElement('source');
    s1080.src = '/landing/media/ocean_loop_1080.mp4';
    s1080.type = 'video/mp4';
    video.appendChild(s720);
    video.appendChild(s1080);

    function degrade() {
      stop();
      if (window.Sea2D) window.Sea2D.start();
    }
    video.addEventListener('error', degrade);
    s1080.addEventListener('error', degrade); // last source failing = total failure

    var revealed = false;
    video.addEventListener('playing', function () {
      revealed = true;
      video.style.opacity = '1';
    });
    // if autoplay didn't start playback (Low Power Mode etc.), never show the
    // stalled element — degrade to the animated 2D sea instead
    var stallTimer = setTimeout(function () {
      if (!revealed) degrade();
    }, 6000);

    document.body.prepend(video);

    var p = video.play();
    if (p && p.catch) {
      p.catch(function () {
        // autoplay blocked — retry on the first user gesture
        var resume = function () {
          video.play().catch(function () {});
          document.removeEventListener('touchend', resume);
          document.removeEventListener('click', resume);
        };
        document.addEventListener('touchend', resume, { once: true });
        document.addEventListener('click', resume, { once: true });
      });
    }

    function onVisibility() {
      if (document.hidden) video.pause();
      else video.play().catch(function () {});
    }
    document.addEventListener('visibilitychange', onVisibility);

    active = {
      stop: function () {
        clearTimeout(stallTimer);
        document.removeEventListener('visibilitychange', onVisibility);
        video.pause();
        video.removeAttribute('src');
        while (video.firstChild) video.removeChild(video.firstChild);
        video.load();
        video.remove();
        active = null;
      }
    };
  }

  function stop() {
    if (active) active.stop();
  }

  window.SeaVideo = { start: start, stop: stop, isApple: isApple };
})();
