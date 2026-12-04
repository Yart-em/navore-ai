/* NAVORE · landing: paired rotator
   Every element with class "rot" and a data-words list rotates on ONE shared
   clock, so the headline role and the subtitle noun always stay paired:
     Broker.    / years of brokerage experience
     Charterer. / years of chartering experience
     Shipper.   / years of shipping experience
     Trader.    / years of trading experience
   Mechanic (bunn.world country chip): per-letter spans in a clipped box; the
   old word exits upward (-120%), the new one rises from below (+100%), 25 ms
   stagger running from the LAST letter to the first; the box width tweens
   with a back-out overshoot so the surrounding words glide.
   The subtitle slot starts a beat after the headline, so the eye reads the
   change top to bottom. */
(function () {
  var els = document.querySelectorAll('.rot[data-words]');
  if (!els.length) return;
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var PERIOD   = 2800;  // ms per pair; the settled pair gets ~2 s of reading time
  var STAGGER  = 25;    // ms between letters
  var LETTER   = 420;   // ms one letter takes to travel
  var WIDTH    = 550;   // ms width tween
  var FOLLOW   = 90;    // ms the subtitle slot trails the headline

  function Slot(el, order) {
    this.el = el;
    this.word = el.querySelector('.rot-word');
    this.words = el.getAttribute('data-words').split('|');
    this.lag = order * FOLLOW;
    this.n = this.build(this.word.textContent.trim(), false);
  }
  Slot.prototype.build = function (text, startBelow) {
    var frag = document.createDocumentFragment();
    var chars = Array.from(text);
    for (var i = 0; i < chars.length; i++) {
      var s = document.createElement('span');
      s.className = 'rot-ch' + (startBelow ? ' below' : '');
      s.textContent = chars[i];
      s.style.transitionDelay = ((chars.length - 1 - i) * STAGGER) + 'ms';
      frag.appendChild(s);
    }
    this.word.textContent = '';
    this.word.appendChild(frag);
    return chars.length;
  };
  Slot.prototype.swapTo = function (i) {
    var self = this, el = this.el, text = this.words[i % this.words.length];
    if (reduce) {                       // crossfade only, no movement
      el.classList.add('fade');
      setTimeout(function () { self.n = self.build(text, false); el.classList.remove('fade'); }, 220);
      return;
    }
    el.style.transition = 'none';
    el.style.width = self.word.getBoundingClientRect().width + 'px';
    var chs = self.word.querySelectorAll('.rot-ch');
    for (var k = 0; k < chs.length; k++) chs[k].classList.add('above');
    setTimeout(function () {
      self.n = self.build(text, true);
      var w = self.word.getBoundingClientRect().width;
      void el.offsetWidth;
      el.style.transition = '';
      el.style.width = w + 'px';
      var ch2 = self.word.querySelectorAll('.rot-ch');
      requestAnimationFrame(function () {
        for (var j = 0; j < ch2.length; j++) ch2[j].classList.remove('below');
      });
      setTimeout(function () { el.style.transition = 'none'; el.style.width = ''; }, WIDTH + 40);
    }, (self.n - 1) * STAGGER + Math.round(LETTER * 0.65));
  };

  // headline first, then the subtitle, in document order
  var slots = [];
  for (var s = 0; s < els.length; s++) slots.push(new Slot(els[s], s));
  var idx = Math.max(0, slots[0].words.indexOf(slots[0].word.textContent.trim()));

  function tick() {
    idx = (idx + 1) % slots[0].words.length;
    slots.forEach(function (slot) {
      setTimeout(function () { slot.swapTo(idx); }, slot.lag);
    });
  }

  var timer = null;
  function start() { if (!timer) timer = setInterval(tick, PERIOD); }
  if (document.body.classList.contains('loaded')) start();
  else {
    var mo = new MutationObserver(function () {
      if (document.body.classList.contains('loaded')) { mo.disconnect(); start(); }
    });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    setTimeout(start, 4000);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { clearInterval(timer); timer = null; }
    else start();
  });
})();
