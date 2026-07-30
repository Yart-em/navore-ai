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
    // play button over the stalled element. While it waits (autoplay blocked),
    // a still frame of the video stands in, so the page is never black.
    video.style.opacity = '0';
    video.style.transition = 'opacity .8s ease';

    var still = null;
    function showStill() {
      if (still) return;
      still = document.createElement('img');
      still.className = 'seastill seavideo';
      still.src = '/landing/media/ocean_poster.jpg';
      still.alt = '';
      still.setAttribute('aria-hidden', 'true');
      document.body.prepend(still);
    }
    function dropStill() {
      if (!still) return;
      still.remove();
      still = null;
    }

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
    var autoplayBlocked = false;
    video.addEventListener('playing', function () {
      revealed = true;
      dropStill(); // the still hands over to the moving picture
      video.style.opacity = '1';
    });
    // Degrade on a genuine load hang only. If play() was policy-blocked the
    // hidden element stays alive for the gesture-resume below — killing it on
    // a timer is exactly how the video disappeared on autoplay-blocked Apple.
    var stallTimer = setTimeout(function () {
      if (!revealed && !autoplayBlocked) degrade();
    }, 8000);

    document.body.prepend(video);

    function tryPlay() {
      var p = video.play();
      if (p && p.catch) {
        p.catch(function () {
          if (autoplayBlocked) return;
          autoplayBlocked = true;
          showStill(); // the stand-in frame until the user taps
          // keep a long backstop: a silent load hang must not strand the page
          // on the gradient — gesture-resume still wins if the user taps first
          clearTimeout(stallTimer);
          stallTimer = setTimeout(function () {
            if (!revealed) degrade();
          }, 30000);
          var resume = function () {
            video.play().catch(function () {});
            document.removeEventListener('touchend', resume);
            document.removeEventListener('click', resume);
          };
          document.addEventListener('touchend', resume, { once: true });
          document.addEventListener('click', resume, { once: true });
        });
      }
    }
    // debug: ?videostill forces the autoplay-blocked path (still + tap-to-play)
    if (new URLSearchParams(location.search).has('videostill')) {
      autoplayBlocked = true;
      video.removeAttribute('autoplay');
      showStill();
      clearTimeout(stallTimer);
      var resume0 = function () {
        video.play().catch(function () {});
        document.removeEventListener('touchend', resume0);
        document.removeEventListener('click', resume0);
      };
      document.addEventListener('touchend', resume0, { once: true });
      document.addEventListener('click', resume0, { once: true });
    } else {
      tryPlay();
    }
    // a play() rejected for racing the load often succeeds on canplay
    video.addEventListener('canplay', function () {
      if (!revealed && !autoplayBlocked) tryPlay();
    });

    function onVisibility() {
      if (document.hidden) video.pause();
      else video.play().catch(function () {});
    }
    document.addEventListener('visibilitychange', onVisibility);

    active = {
      stop: function () {
        clearTimeout(stallTimer);
        dropStill();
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
