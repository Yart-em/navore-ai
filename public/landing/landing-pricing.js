/* ============================================================
   NAVORE landing — Pricing popup (classic script, no modules).
   Plans → contact form → success. Leads POST to /api/leads,
   which writes the Supabase `leads` table server-side.
   ============================================================ */
(function () {
  'use strict';

  var PLANS = {
    monthly: { label: 'Monthly', price: '$990', per: 'per month', recap: 'Monthly — $990/month' },
    yearly: { label: 'Yearly', price: '$8,900', per: 'per year', recap: 'Yearly — $8,900/year' }
  };

  // dial codes: shipping hubs pinned on top, then every country A–Z
  var PRIORITY = [
    ['Hong Kong', '+852'], ['Greece', '+30'], ['Turkey', '+90'], ['Ukraine', '+380'],
    ['United Kingdom', '+44'], ['UAE', '+971'], ['Singapore', '+65'], ['Cyprus', '+357'],
    ['Malta', '+356'], ['United States', '+1'], ['Germany', '+49'], ['China', '+86'],
    ['Japan', '+81'], ['Denmark', '+45'], ['Norway', '+47'], ['Netherlands', '+31']
  ];
  var COUNTRIES = [
    ['Afghanistan', '+93'], ['Albania', '+355'], ['Algeria', '+213'], ['American Samoa', '+1'],
    ['Andorra', '+376'], ['Angola', '+244'], ['Anguilla', '+1'], ['Antigua & Barbuda', '+1'],
    ['Argentina', '+54'], ['Armenia', '+374'], ['Aruba', '+297'], ['Australia', '+61'],
    ['Austria', '+43'], ['Azerbaijan', '+994'], ['Bahamas', '+1'], ['Bahrain', '+973'],
    ['Bangladesh', '+880'], ['Barbados', '+1'], ['Belarus', '+375'], ['Belgium', '+32'],
    ['Belize', '+501'], ['Benin', '+229'], ['Bermuda', '+1'], ['Bhutan', '+975'],
    ['Bolivia', '+591'], ['Bosnia & Herzegovina', '+387'], ['Botswana', '+267'], ['Brazil', '+55'],
    ['British Virgin Islands', '+1'], ['Brunei', '+673'], ['Bulgaria', '+359'], ['Burkina Faso', '+226'],
    ['Burundi', '+257'], ['Cabo Verde', '+238'], ['Cambodia', '+855'], ['Cameroon', '+237'],
    ['Canada', '+1'], ['Cayman Islands', '+1'], ['Central African Rep.', '+236'], ['Chad', '+235'],
    ['Chile', '+56'], ['China', '+86'], ['Colombia', '+57'], ['Comoros', '+269'],
    ['Congo (Brazzaville)', '+242'], ['Congo (DRC)', '+243'], ['Cook Islands', '+682'], ['Costa Rica', '+506'],
    ['Croatia', '+385'], ['Cuba', '+53'], ['Curaçao', '+599'], ['Cyprus', '+357'],
    ['Czechia', '+420'], ['Denmark', '+45'], ['Djibouti', '+253'], ['Dominica', '+1'],
    ['Dominican Republic', '+1'], ['Ecuador', '+593'], ['Egypt', '+20'], ['El Salvador', '+503'],
    ['Equatorial Guinea', '+240'], ['Eritrea', '+291'], ['Estonia', '+372'], ['Eswatini', '+268'],
    ['Ethiopia', '+251'], ['Falkland Islands', '+500'], ['Faroe Islands', '+298'], ['Fiji', '+679'],
    ['Finland', '+358'], ['France', '+33'], ['French Guiana', '+594'], ['French Polynesia', '+689'],
    ['Gabon', '+241'], ['Gambia', '+220'], ['Georgia', '+995'], ['Germany', '+49'],
    ['Ghana', '+233'], ['Gibraltar', '+350'], ['Greece', '+30'], ['Greenland', '+299'],
    ['Grenada', '+1'], ['Guadeloupe', '+590'], ['Guam', '+1'], ['Guatemala', '+502'],
    ['Guernsey', '+44'], ['Guinea', '+224'], ['Guinea-Bissau', '+245'], ['Guyana', '+592'],
    ['Haiti', '+509'], ['Honduras', '+504'], ['Hong Kong', '+852'], ['Hungary', '+36'],
    ['Iceland', '+354'], ['India', '+91'], ['Indonesia', '+62'], ['Iran', '+98'],
    ['Iraq', '+964'], ['Ireland', '+353'], ['Isle of Man', '+44'], ['Israel', '+972'],
    ['Italy', '+39'], ['Ivory Coast', '+225'], ['Jamaica', '+1'], ['Japan', '+81'],
    ['Jersey', '+44'], ['Jordan', '+962'], ['Kazakhstan', '+7'], ['Kenya', '+254'],
    ['Kiribati', '+686'], ['Kosovo', '+383'], ['Kuwait', '+965'], ['Kyrgyzstan', '+996'],
    ['Laos', '+856'], ['Latvia', '+371'], ['Lebanon', '+961'], ['Lesotho', '+266'],
    ['Liberia', '+231'], ['Libya', '+218'], ['Liechtenstein', '+423'], ['Lithuania', '+370'],
    ['Luxembourg', '+352'], ['Macau', '+853'], ['Madagascar', '+261'], ['Malawi', '+265'],
    ['Malaysia', '+60'], ['Maldives', '+960'], ['Mali', '+223'], ['Malta', '+356'],
    ['Marshall Islands', '+692'], ['Martinique', '+596'], ['Mauritania', '+222'], ['Mauritius', '+230'],
    ['Mayotte', '+262'], ['Mexico', '+52'], ['Micronesia', '+691'], ['Moldova', '+373'],
    ['Monaco', '+377'], ['Mongolia', '+976'], ['Montenegro', '+382'], ['Montserrat', '+1'],
    ['Morocco', '+212'], ['Mozambique', '+258'], ['Myanmar', '+95'], ['Namibia', '+264'],
    ['Nauru', '+674'], ['Nepal', '+977'], ['Netherlands', '+31'], ['New Caledonia', '+687'],
    ['New Zealand', '+64'], ['Nicaragua', '+505'], ['Niger', '+227'], ['Nigeria', '+234'],
    ['Niue', '+683'], ['North Korea', '+850'], ['North Macedonia', '+389'], ['Northern Mariana Islands', '+1'],
    ['Norway', '+47'], ['Oman', '+968'], ['Pakistan', '+92'], ['Palau', '+680'],
    ['Palestine', '+970'], ['Panama', '+507'], ['Papua New Guinea', '+675'], ['Paraguay', '+595'],
    ['Peru', '+51'], ['Philippines', '+63'], ['Poland', '+48'], ['Portugal', '+351'],
    ['Puerto Rico', '+1'], ['Qatar', '+974'], ['Réunion', '+262'], ['Romania', '+40'],
    ['Russia', '+7'], ['Rwanda', '+250'], ['Saint Kitts & Nevis', '+1'], ['Saint Lucia', '+1'],
    ['Saint Vincent & Grenadines', '+1'], ['Samoa', '+685'], ['San Marino', '+378'], ['São Tomé & Príncipe', '+239'],
    ['Saudi Arabia', '+966'], ['Senegal', '+221'], ['Serbia', '+381'], ['Seychelles', '+248'],
    ['Sierra Leone', '+232'], ['Singapore', '+65'], ['Sint Maarten', '+1'], ['Slovakia', '+421'],
    ['Slovenia', '+386'], ['Solomon Islands', '+677'], ['Somalia', '+252'], ['South Africa', '+27'],
    ['South Korea', '+82'], ['South Sudan', '+211'], ['Spain', '+34'], ['Sri Lanka', '+94'],
    ['Sudan', '+249'], ['Suriname', '+597'], ['Sweden', '+46'], ['Switzerland', '+41'],
    ['Syria', '+963'], ['Taiwan', '+886'], ['Tajikistan', '+992'], ['Tanzania', '+255'],
    ['Thailand', '+66'], ['Timor-Leste', '+670'], ['Togo', '+228'], ['Tonga', '+676'],
    ['Trinidad & Tobago', '+1'], ['Tunisia', '+216'], ['Turkey', '+90'], ['Turkmenistan', '+993'],
    ['Turks & Caicos', '+1'], ['Tuvalu', '+688'], ['Uganda', '+256'], ['Ukraine', '+380'],
    ['UAE', '+971'], ['United Kingdom', '+44'], ['United States', '+1'], ['Uruguay', '+598'],
    ['US Virgin Islands', '+1'], ['Uzbekistan', '+998'], ['Vanuatu', '+678'], ['Vatican City', '+39'],
    ['Venezuela', '+58'], ['Vietnam', '+84'], ['Yemen', '+967'], ['Zambia', '+260'],
    ['Zimbabwe', '+263']
  ];

  var FREEMAIL = ['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com',
    'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
    'proton.me', 'protonmail.com', 'pm.me', 'zoho.com', 'mail.com', 'gmx.com', 'gmx.net',
    'gmx.de', 'fastmail.com', 'tutanota.com', 'yandex.com', 'yandex.ru', 'mail.ru', 'bk.ru',
    'inbox.ru', 'list.ru', 'ukr.net', 'i.ua', 'meta.ua', 'web.de', 't-online.de', 'orange.fr',
    'free.fr', 'libero.it', 'virgilio.it', 'wp.pl', 'o2.pl', 'onet.pl', 'qq.com', 'foxmail.com',
    '163.com', '126.com', 'sina.com', 'naver.com', 'daum.net', 'mailinator.com'];

  function isFreemail(email) {
    var at = email.lastIndexOf('@');
    if (at < 0) return false;
    var d = email.slice(at + 1).toLowerCase();
    return FREEMAIL.some(function (f) { return d === f || d.endsWith('.' + f); });
  }

  var overlay = document.getElementById('pricingOverlay');
  if (!overlay) return;
  var openBtn = document.getElementById('pricingOpen');
  var closeBtn = document.getElementById('pricingClose');
  var views = {
    plans: document.getElementById('pricingPlans'),
    form: document.getElementById('pricingForm'),
    success: document.getElementById('pricingSuccess')
  };
  var form = document.getElementById('leadForm');
  var errEl = document.getElementById('leadError');
  var submitBtn = document.getElementById('leadSubmit');
  var planRecap = document.getElementById('leadPlanRecap');
  var ccSelect = document.getElementById('leadCc');
  var currentPlan = null;

  // build the country-code droplist: pinned hubs, divider, then A–Z (deduped)
  var seen = {};
  PRIORITY.forEach(function (c) {
    seen[c[0]] = true;
    ccSelect.appendChild(new Option(c[0] + ' ' + c[1], c[1]));
  });
  var divider = new Option('──────────', '', false, false);
  divider.disabled = true;
  ccSelect.appendChild(divider);
  COUNTRIES.forEach(function (c) {
    if (seen[c[0]]) return;
    ccSelect.appendChild(new Option(c[0] + ' ' + c[1], c[1]));
  });
  ccSelect.value = '+852';

  function show(name) {
    Object.keys(views).forEach(function (k) { views[k].hidden = k !== name; });
  }
  function open() {
    show('plans');
    errEl.hidden = true;
    overlay.classList.add('open');
    overlay.removeAttribute('hidden');
    closeBtn.focus();
  }
  function close() {
    overlay.classList.remove('open');
    overlay.setAttribute('hidden', '');
    openBtn.focus();
  }

  openBtn.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && overlay.classList.contains('open')) close();
  });

  overlay.querySelectorAll('[data-plan]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      currentPlan = btn.getAttribute('data-plan');
      planRecap.textContent = PLANS[currentPlan].recap;
      show('form');
      document.getElementById('leadName').focus();
    });
  });
  document.getElementById('leadBack').addEventListener('click', function () { show('plans'); });

  function fail(msg) {
    errEl.textContent = msg;
    errEl.hidden = false;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    errEl.hidden = true;

    var name = form.elements.name.value.trim();
    var company = form.elements.company.value.trim();
    var cc = ccSelect.value;
    var national = form.elements.phone.value.replace(/[^\d]/g, ''); // trunk 0 stays: Italian landlines keep it (+39 06…)
    var email = form.elements.email.value.trim();

    if (!name || name.length < 2) return fail('Your name, please.');
    if (!company || company.length < 2) return fail('Company name, please.');
    if (national.length < 5 || national.length > 14) return fail('Phone number looks off — national number without the country code.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return fail('That email address does not look right.');
    if (isFreemail(email)) {
      return fail('Please use your corporate email — we onboard desks, so we need a work address, not a personal inbox.');
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending…';

    fetch('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan: currentPlan,
        name: name,
        company: company,
        phone: cc + national,
        email: email,
        website: form.elements.ref_code.value // honeypot (non-semantic name so autofill ignores it)
      })
    })
      .then(function (res) {
        return res.json()
          .catch(function () { return {}; }) // a non-JSON 500 page must not masquerade as a network failure
          .then(function (body) { return { ok: res.ok, body: body }; });
      })
      .then(function (r) {
        if (r.ok) {
          show('success');
        } else {
          fail(r.body && r.body.error ? r.body.error : 'Something went wrong on our side — please try again in a moment.');
        }
      })
      .catch(function () {
        fail('Network error — check your connection and try again.');
      })
      .finally(function () {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Request a call';
      });
  });
})();
