// Live demo on the landing page. Calls /api/breakdown (demo path) and /api/events. Preview of the plan only: the extension is the product.
(function () {
  'use strict';
  var root = document.getElementById('demo-app');
  if (!root) return;
  var KEY = 'stepspark_demo_v1';
  var INSTALL = (document.getElementById('store-link') || {}).href || '#install';
  var MIN = 40, MAX = 6000;
  var busy = '', err = '', pending = false, draft = '', assignOpen = true;
  // The sample assignment as the parent sees it. KEEP IN SYNC with SAMPLE_BRIEF in api/breakdown.js (that one is what the model reads).
  var SAMPLE_TEXT = [
    'Grade 10 Math: Graphing Quadratic Functions (homework)', '',
    'Graph each parabola on its own set of axes (x and y from −5 to 5). For each one, label the vertex and draw the line of symmetry.', '',
    'Part A: Vertex form',
    '1) y = x² − 3', '2) y = (x − 2)² + 1', '3) y = −(x + 3)² + 4', '4) y = 3(x − 1)² − 2', '',
    'Part B: Standard form. Rewrite each equation in vertex form first by completing the square, then graph it.',
    '5) y = x² + 6x + 5', '6) y = −x² + 2x + 3', '7) y = 2x² − 8x + 5', '8) y = −2x² − 4x + 1', '',
    'Show your work for Part B. Due Friday.'
  ].join('\n');

  function newId() {
    var u = window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    return 'demo-' + u;
  }
  var s = (function () {
    try { var v = JSON.parse(localStorage.getItem(KEY) || 'null'); if (v && typeof v.id === 'string') return v; } catch (e) {}
    return { id: newId() };
  })();
  function save() { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} }

  function post(path, body, keep) {
    return fetch(path, { method: 'POST', keepalive: !!keep, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j || {} }; }); });
  }
  function track(name, sample) {
    var b = { anonId: s.id, name: name };
    if (sample) b.variant = 'sample';
    if (name === 'demo_started') { var a = window.attr; var src = a && (a.src || a.utm_source); if (src) b.src = src; }
    try { post('/api/events', b, true).catch(function () {}); } catch (e) {}
  }

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function btn(label, cls, fn) { var b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', fn); return b; }
  function link(label, href, cls, fn, newTab) { var a = el('a', cls, label); a.href = href; if (newTab) { a.target = '_blank'; a.rel = 'noopener'; } if (fn) a.addEventListener('click', fn); return a; }
  function show(nodes) {
    root.textContent = '';
    nodes.forEach(function (n) { if (n) root.appendChild(n); });
    var h = root.querySelector('h3'); if (h) { h.tabIndex = -1; if (pending) h.focus(); }
    pending = false;
  }
  function errNode() { return err ? Object.assign(el('p', 'try-err', err), { role: 'alert' }) : null; }
  function installBtn(label, cls) { return link(label || 'Add StepSpark to Chrome', INSTALL, cls || 'cta', function () { track('demo_cta_install', lastSample()); }, true); }
  // The assignment the student was given, so a parent can compare it with the steps. Open at first, then it stays as the parent left it.
  function assignNode(p) {
    var text = p.sample ? SAMPLE_TEXT : p.brief; if (!text) return null;
    var d = el('details', 'try-assign'); d.open = assignOpen;
    d.appendChild(el('summary', null, p.sample ? 'The assignment (sample)' : 'The assignment'));
    d.appendChild(el('div', 'try-assign-body', text));
    d.addEventListener('toggle', function () { assignOpen = d.open; });
    return d;
  }
  function lastSample() { return !!(s.plan && s.plan.sample); }

  // ---------- views ----------
  function view() {
    if (busy) return show([el('h3', null, busy), el('div', 'try-spin')]);
    if (s.clar) return clarifyView();
    if (s.plan && s.plan.done) return doneView();
    if (s.plan) return stepView();
    return s.used ? limitView() : intakeView();
  }

  function intakeView() {
    var ta = el('textarea'); ta.rows = 7; ta.maxLength = MAX; ta.id = 'demo-text'; ta.setAttribute('aria-label', 'Assignment instructions');
    ta.placeholder = 'Paste the assignment instructions here'; ta.value = draft;
    ta.addEventListener('input', function () { draft = ta.value; if (!s.started) { s.started = 1; save(); track('demo_started'); } });
    var go = btn('Break it down', 'try-primary', function () {
      var t = ta.value.trim(); draft = ta.value;
      if (t.length < MIN) { err = 'Paste at least a few sentences of the assignment.'; return view(); }
      err = ''; track('demo_intake_submitted'); start(t, false);
    });
    var sample = btn('Try a sample: Grade 10 math worksheet', 'try-link', function () {
      if (!s.started) { s.started = 1; save(); track('demo_started'); }
      track('demo_intake_submitted', true); err = ''; start('', true);
    });
    show([el('h3', null, 'Paste an assignment'), ta, errNode(), go, el('p', 'try-or', 'No assignment handy?'), sample]);
  }

  function limitView() {
    // Visitors here have used their free demo plan, so the pass leads and the extension is the secondary option.
    show([el('h3', null, 'That was your free demo plan'),
      el('p', null, 'Unlock unlimited breakdowns with a StepSpark Pass. A pass works in the Chrome extension, where the steps float over Google Classroom or any page your student is working in.'),
      seeLink('Get a StepSpark Pass', 'cta'), installBtn('Or try 3 free breakdowns in Chrome', 'try-link'),
      btn('Or run the sample assignment again', 'try-link', function () { err = ''; start('', true); })]);
  }
  function seeLink(label, cls) { return link(label || 'See passes', '#passes', cls || 'try-link', function () { track('demo_cta_buy', lastSample()); }); }

  function clarifyView() {
    var c = s.clar, picks = {}, texts = {}, nodes = [el('h3', null, 'A couple of quick questions')];
    c.questions.forEach(function (q, i) {
      var box = el('div', 'try-q'); box.appendChild(el('p', 'try-qt', String(q && q.question || q)));
      var opts = (c.options && c.options[i]) || [];
      var chips = el('div', 'try-chips');
      opts.forEach(function (o) {
        var b = btn(String(o), 'try-chip', function () {
          picks[i] = String(o); delete texts[i]; field.value = '';
          [].forEach.call(chips.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        });
        b.setAttribute('aria-pressed', 'false'); chips.appendChild(b);
      });
      var field = el('input'); field.type = 'text'; field.maxLength = 200; field.placeholder = opts.length ? 'Or type your own' : 'Type your answer';
      field.setAttribute('aria-label', String(q && q.question || q));
      field.addEventListener('input', function () {
        texts[i] = field.value; if (field.value) { delete picks[i]; [].forEach.call(chips.children, function (x) { x.setAttribute('aria-pressed', 'false'); }); }
      });
      if (opts.length) box.appendChild(chips); box.appendChild(field); nodes.push(box);
    });
    nodes.push(errNode(), btn('Continue', 'try-primary', function () {
      var a = c.answers.slice();
      c.questions.forEach(function (q, i) { var v = (texts[i] || picks[i] || '').trim(); if (v) a.push({ question: String(q && q.question || q), answer: v }); });
      err = ''; request(c.brief, c.sample, a, c.round);
    }));
    show(nodes);
  }

  function stepView() {
    var p = s.plan, st = p.steps[p.i];
    if (st.kind === 'question') { return expand(); }
    var n = p.steps.length, nodes = [];
    nodes.push(assignNode(p));
    var bar = el('div', 'try-bar'); var fill = el('span'); fill.style.width = Math.round(100 * p.i / n) + '%'; bar.appendChild(fill);
    nodes.push(el('p', 'try-meta', 'Step ' + (p.i + 1) + ' of ' + n + (p.title ? ' · ' + p.title : '')), bar);
    if (st.group) nodes.push(el('p', 'try-group', st.group));
    nodes.push(el('h3', null, st.title));
    if (st.detail) nodes.push(el('p', null, st.detail));
    if (st.kind === 'copy' && st.copy) nodes.push(el('div', 'try-copy', st.copy));
    var next = btn(p.i === n - 1 ? 'Finish' : 'Done, next step', 'try-next', function () {
      track('demo_step_completed', p.sample);
      p.i += 1;
      if (p.i >= p.steps.length) { p.done = true; track('demo_plan_completed', p.sample); }
      save(); pending = true; view();
    });
    var row = el('div', 'try-row'); row.appendChild(next); row.appendChild(installBtn('Add to Chrome', 'cta'));
    nodes.push(errNode(), row);
    show(nodes);
  }

  function doneView() {
    var p = s.plan, nodes = [el('h3', null, 'That is the whole assignment, one step at a time'),
      el('p', null, 'StepSpark never wrote an answer. It only told the student what to do next.'),
      el('p', null, 'Want this floating over Google Classroom or any page your student works in? Install the Chrome extension.'),
      installBtn(), seeLink('Or unlock unlimited breakdowns with a StepSpark Pass')];
    if (p.sample && !s.used) nodes.push(btn('Try it on your own assignment', 'try-link', function () { s.plan = null; save(); err = ''; pending = true; view(); }));
    show(nodes);
  }

  // ---------- requests ----------
  function start(brief, sample) { s.plan = null; request(brief, sample, [], 0); }

  function request(brief, sample, answers, round) {
    var prevClar = s.clar; busy = 'Reading the assignment…'; err = ''; s.clar = null; view();
    var body = { demo: true, userId: s.id, answers: answers, round: round };
    if (sample) body.sample = true; else body.brief = brief;
    post('/api/breakdown', body).then(function (r) {
      busy = ''; var j = r.j; pending = true;
      if (r.ok && j.status === 'demo_limit') { s.used = true; save(); return view(); }
      if (r.ok && j.status === 'needs_info' && Array.isArray(j.questions) && j.questions.length) {
        s.clar = { brief: brief, sample: sample, round: round + 1, answers: answers, questions: j.questions, options: j.options || [] }; save(); return view();
      }
      if (r.ok && j.status === 'ready' && Array.isArray(j.steps) && j.steps.length) {
        s.plan = { sample: sample, brief: sample ? '' : brief, title: String(j.title || ''), i: 0, done: false,
          steps: j.steps.map(function (x) { return { kind: x.kind || 'do', title: String(x.title || ''), detail: String(x.detail || ''), copy: x.kind === 'copy' ? String(x.text || '') : '', ask: x.ask || '' }; }) };
        if (!sample) s.used = true;
        assignOpen = true; save(); track('demo_plan_created', sample); return view();
      }
      err = (r.j && r.j.error) || 'Something went wrong. Try again.';
      s.clar = prevClar; view();
    }).catch(function () { busy = ''; err = 'Could not reach StepSpark. Check your connection and try again.'; s.clar = prevClar; view(); });
  }

  function expand() {
    var p = s.plan, idx = p.i, st = p.steps[idx];
    if (busy) return;
    busy = 'Getting the next steps ready…'; show([el('h3', null, busy), el('div', 'try-spin')]);
    var body = { demo: true, userId: s.id, mode: 'expand', label: st.title, ask: st.ask || '' };
    if (p.sample) body.sample = true; else body.brief = p.brief;
    post('/api/breakdown', body).then(function (r) {
      busy = ''; pending = true;
      if (p !== s.plan || p.steps[idx] !== st) return view();
      if (r.ok && r.j.status === 'ready' && Array.isArray(r.j.steps) && r.j.steps.length) {
        var subs = r.j.steps.map(function (x) { return { kind: 'do', title: String(x.title || ''), detail: String(x.detail || ''), copy: '', ask: st.ask, group: st.title }; });
        p.steps.splice.apply(p.steps, [idx, 1].concat(subs)); save(); err = '';
      } else { err = (r.j && r.j.error) || 'Could not load this part.'; show([el('h3', null, st.title), errNode(), btn('Try again', 'try-primary', function () { err = ''; view(); })]); return; }
      view();
    }).catch(function () { busy = ''; err = 'Could not reach StepSpark.'; show([el('h3', null, st.title), errNode(), btn('Try again', 'try-primary', function () { err = ''; view(); })]); });
  }

  view();
})();
