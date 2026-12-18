// Live demo on the landing page. Calls /api/breakdown (demo path) and /api/events. Preview of the plan only: the extension is the product.
(function () {
  'use strict';
  var root = document.getElementById('demo-app');
  if (!root) return;
  var coach = document.getElementById('demo-coach'); // the avatar and its speech bubble, outside the demo box; shown while a plan is in progress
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
    if (coach) coach.hidden = !(s.plan && !s.plan.done);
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

  // Mirrors planPosition() in the extension's content.js: items (questions or numbered tasks) are counted, never the
  // micro-steps inside them. The setup step and final review are named, not numbered. KEEP IN SYNC with content.js.
  function position(p) {
    var steps = p.steps, i = p.i, cur = steps[i], itemTotal = 0, itemIndex = -1, seenItem = false;
    steps.forEach(function (x, k) {
      if (x.kind !== 'question') return;
      if (k === i) itemIndex = itemTotal;
      if (k < i) seenItem = true;
      itemTotal += 1;
    });
    var pos = { mode: itemTotal ? (p.numbering === 'sequential' ? 'sequential' : 'question') : 'none', role: 'flat',
      index: i, total: steps.length, itemIndex: itemIndex, itemTotal: itemTotal };
    if (!itemTotal) {
      if (steps.length >= 3) { // never count the setup step (first) or the final review (last)
        pos.total = steps.length - 2;
        if (i === 0) pos.role = 'start'; else if (i === steps.length - 1) pos.role = 'end'; else pos.index = i - 1;
      }
      return pos;
    }
    pos.role = cur.kind === 'question' ? 'item' : (seenItem ? 'end' : 'start');
    return pos;
  }
  function progressLabel(pos, j, m) {
    if (pos.role === 'start') return 'Get setup';
    if (pos.role === 'end') return 'Final review';
    if (pos.role === 'flat') return 'Step ' + (pos.index + 1) + ' of ' + pos.total;
    var seq = pos.mode === 'sequential', head = (seq ? 'Step ' : 'Question ') + (pos.itemIndex + 1) + ' of ' + pos.itemTotal;
    return m > 1 ? head + ' · ' + (seq ? 'part ' : 'step ') + (j + 1) + ' of ' + m : head;
  }

  // Mirrors progressFraction(), groupProgressFraction() and progressBarHtml() in content.js: the big bar counts outline items
  // (never micro-steps), the small bar counts micro-steps inside the current question. KEEP IN SYNC with content.js.
  function progressFraction(p, within) { return p.steps.length ? Math.min(1, (p.i + within) / p.steps.length) : 0; }
  function progressRow(label, fraction, mini) {
    var pct = Math.round(fraction * 100), row = el('div', mini ? 'try-progress try-progress-mini' : 'try-progress');
    var track = el('div', 'try-bar'), fill = el('span');
    track.setAttribute('role', 'progressbar'); track.setAttribute('aria-label', label);
    track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100'); track.setAttribute('aria-valuenow', String(pct));
    fill.style.width = pct + '%'; track.appendChild(fill);
    row.appendChild(track); row.appendChild(el('span', 'try-pct', pct + '%'));
    return row;
  }
  // "Question 4 of 10 · step 1 of 4" plus a small bar for that question's own completion (group: 0..1, or null when there is none).
  function stepLine(label, group) {
    var line = el('div', 'try-stepline'); line.appendChild(el('span', null, label));
    if (group != null) line.appendChild(progressRow('Question progress', group, true));
    return line;
  }

  // p.steps is the outline: its length never changes after the plan is shown. A 'question' item holds its micro-steps in
  // st.subs (loaded in the background, see prefetchNext); p.j is the position inside them.
  function stepView() {
    var p = s.plan, st = p.steps[p.i];
    if (st.kind === 'question' && !(st.subs && st.subs.length)) { return expand(); }
    var n = p.steps.length, j = p.j || 0, subs = st.subs && st.subs.length ? st.subs : null;
    if (subs && j >= subs.length) j = p.j = 0;
    var cur = subs ? subs[j] : st, pos = position(p), nodes = [];
    nodes.push(assignNode(p));
    if (p.title) nodes.push(el('p', 'try-meta', 'Current assignment: ' + p.title));
    var m = subs ? subs.length : 1, within = m > 1 ? j / m : 0;
    nodes.push(stepLine(progressLabel(pos, j, m), m > 1 ? within : null), progressRow('Assignment progress', progressFraction(p, within), false));
    if (subs) nodes.push(el('p', 'try-group', st.title));
    nodes.push(el('h3', null, cur.title));
    if (cur.detail) nodes.push(el('p', null, cur.detail));
    if (cur.kind === 'copy' && cur.copy) nodes.push(el('div', 'try-copy', cur.copy));
    var lastOfItem = !subs || j === subs.length - 1;
    var next = btn(p.i === n - 1 && lastOfItem ? 'Finish' : 'Done, next step', 'try-next', function () {
      track('demo_step_completed', p.sample);
      if (!lastOfItem) { p.j = j + 1; }
      else {
        p.i += 1; p.j = 0;
        if (p.i >= n) { p.done = true; track('demo_plan_completed', p.sample); }
      }
      save(); pending = true; view();
    });
    var row = el('div', 'try-row'); row.appendChild(next);
    nodes.push(errNode(), row);
    show(nodes);
    prefetchNext(p);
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
        s.plan = { sample: sample, brief: sample ? '' : brief, title: String(j.title || ''), numbering: j.numbering === 'sequential' ? 'sequential' : 'question', i: 0, j: 0, done: false,
          steps: j.steps.map(function (x) { return { kind: x.kind || 'do', title: String(x.title || ''), detail: String(x.detail || ''), copy: x.kind === 'copy' ? String(x.text || '') : '', ask: x.ask || '' }; }) };
        if (!sample) s.used = true;
        assignOpen = true; save(); track('demo_plan_created', sample); return view();
      }
      err = (r.j && r.j.error) || 'Something went wrong. Try again.';
      s.clar = prevClar; view();
    }).catch(function () { busy = ''; err = 'Could not reach StepSpark. Check your connection and try again.'; s.clar = prevClar; view(); });
  }

  // Loads one question's micro-steps into st.subs. Shared by expand() (the student is waiting) and prefetchNext()
  // (background), so a request already in flight is reused and never sent twice. Resolves { ok, error, stale }.
  var inflight = [];
  function loadSubs(p, idx) {
    var st = p.steps[idx];
    for (var k = 0; k < inflight.length; k++) if (inflight[k].p === p && inflight[k].idx === idx) return inflight[k].promise;
    var body = { demo: true, userId: s.id, mode: 'expand', label: st.title, ask: st.ask || '' };
    if (p.sample) body.sample = true; else body.brief = p.brief;
    var f = { p: p, idx: idx };
    function done(res) { var at = inflight.indexOf(f); if (at >= 0) inflight.splice(at, 1); return res; }
    f.promise = post('/api/breakdown', body).then(function (r) {
      if (p !== s.plan || p.steps[idx] !== st) return done({ stale: true });
      if (r.ok && r.j.status === 'ready' && Array.isArray(r.j.steps) && r.j.steps.length) {
        st.subs = r.j.steps.map(function (x) { return { kind: 'do', title: String(x.title || ''), detail: String(x.detail || '') }; });
        save(); return done({ ok: true });
      }
      return done({ ok: false, error: (r.j && r.j.error) || 'Could not load this part.' });
    }).catch(function () { return done({ ok: false, error: 'Could not reach StepSpark.' }); });
    inflight.push(f);
    return f.promise;
  }

  // Start loading the nearest unexpanded question after the current step, one ahead only, so it is ready on arrival.
  // Failures are silent here: expand() retries when the student reaches the question.
  function prefetchNext(p) {
    for (var k = p.i + 1; k < p.steps.length; k++) {
      var x = p.steps[k];
      if (x.kind !== 'question') continue;
      if (!(x.subs && x.subs.length)) loadSubs(p, k);
      return;
    }
  }

  // The student has reached a question whose steps are not loaded yet (prefetch still running, failed, or never started).
  function expand() {
    var p = s.plan, idx = p.i, st = p.steps[idx];
    if (busy) return;
    busy = 'Getting the next steps ready…'; show([el('h3', null, busy), el('div', 'try-spin')]);
    loadSubs(p, idx).then(function (res) {
      busy = ''; pending = true;
      if (res.stale) return view();
      if (!res.ok) { err = res.error; show([el('h3', null, st.title), errNode(), btn('Try again', 'try-primary', function () { err = ''; view(); })]); return; }
      err = ''; view();
    });
  }

  var coachBody = coach && coach.querySelector('.try-coach-body');
  if (coachBody) coachBody.appendChild(installBtn('Add to Chrome', 'cta')); // under the bubble; still tracked as demo_cta_install
  var passLink = coach && coach.querySelector('a[href="#passes-title"]'); // the bubble's pass link counts as a buy click, like seeLink()
  if (passLink) passLink.addEventListener('click', function () { track('demo_cta_buy', lastSample()); });
  view();
})();
