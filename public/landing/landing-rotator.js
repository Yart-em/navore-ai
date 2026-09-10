/* NAVORE · landing — headline rotator
   "Broker." ⇄ "Charterer." — same mechanic as the bunn.world country chip:
   per-letter spans inside a clipped box; the old word exits upward (-120%),
   the new one enters from below (+100%), spring-ish ease-out, 25 ms stagger
   running from the LAST letter to the first; the box width tweens to the new
   word with a back-out overshoot so the words after it glide sideways. */
(function () {
  var rot = document.getElementById('rot');
  if (!rot) return;
  var word = rot.querySelector('.rot-word');
  var words = (rot.getAttribute('data-words') || 'Broker|Charterer').split('|');
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var PERIOD   = 2800;  // ms per word (bunn: 2200) — the settled word gets ~2 s of reading time
  var STAGGER  = 25;    // ms between letters (bunn: .025 s)
  var LETTER   = 420;   // ms one letter takes to travel (≈ spring 400/30)
  var WIDTH    = 550;   // ms width tween (bunn: .55 s backOut)

  function build(text, startBelow) {
    var frag = document.createDocumentFragment();
    var chars = Array.from(text);
    for (var i = 0; i < chars.length; i++) {
      var s = document.createElement('span');
      s.className = 'rot-ch' + (startBelow ? ' below' : '');
      s.textContent = chars[i];
      // right-to-left cascade: the last letter moves first
      s.style.transitionDelay = ((chars.length - 1 - i) * STAGGER) + 'ms';
      frag.appendChild(s);
    }
    word.textContent = '';
    word.appendChild(frag);
    return chars.length;
  }

  var idx = Math.max(0, words.indexOf(word.textContent.trim()));
  var n = build(words[idx], false);
  rot.setAttribute('aria-label', words[idx]);

  function swap() {
    var next = (idx + 1) % words.length;
    var text = words[next];
    if (reduce) {                       // fade only, no movement
      rot.classList.add('fade');
      setTimeout(function () {
        idx = next; n = build(text, false);
        rot.setAttribute('aria-label', text);
        rot.classList.remove('fade');
      }, 220);
      return;
    }
    // 1. freeze the current width so it can tween later
    rot.style.transition = 'none';
    rot.style.width = word.getBoundingClientRect().width + 'px';
    // 2. old letters exit upward, last letter first
    var chs = word.querySelectorAll('.rot-ch');
    for (var i = 0; i < chs.length; i++) chs[i].classList.add('above');
    // letters are clipped out of sight well before the ease-out tail ends
    var exitDone = (n - 1) * STAGGER + Math.round(LETTER * 0.65);
    setTimeout(function () {
      // 3. mount the new word below the clip line, measure it
      idx = next; n = build(text, true);
      rot.setAttribute('aria-label', text);
      var w = word.getBoundingClientRect().width;
      void rot.offsetWidth;                       // commit the "below" state
      // 4. width tweens (back-out) while the letters rise into place
      rot.style.transition = '';
      rot.style.width = w + 'px';
      var ch2 = word.querySelectorAll('.rot-ch');
      requestAnimationFrame(function () {
        for (var j = 0; j < ch2.length; j++) ch2[j].classList.remove('below');
      });
      // 5. hand the width back to the browser so resize / font-swap stay honest
      setTimeout(function () { rot.style.transition = 'none'; rot.style.width = ''; }, WIDTH + 40);
    }, exitDone);
  }

  var timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(swap, PERIOD);
  }
  // begin once the loader has lifted; fall back regardless after 4 s
  if (document.body.classList.contains('loaded')) start();
  else {
    var mo = new MutationObserver(function () {
      if (document.body.classList.contains('loaded')) { mo.disconnect(); start(); }
    });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    setTimeout(start, 4000);
  }
  // pause the cadence while the tab is hidden so a return never lands mid-swap
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearInterval(timer); timer = null; }
    else start();
  });
})();
