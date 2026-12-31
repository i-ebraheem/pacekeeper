/* global document, localStorage, matchMedia, location, history, devicePixelRatio, requestAnimationFrame, scrollTo, scrollY, innerHeight, setTimeout, clearTimeout, addEventListener, confirm, IntersectionObserver */
'use strict';
const D = JSON.parse(document.getElementById('data').textContent);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const main = $('#main');
const side = $('#side');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const md = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
const make = (tag, cls, html = '') => Object.assign(document.createElement(tag), { className: cls, innerHTML: html });
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(D.id + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(D.id + k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const pages = [
  ...D.chapters.map((c) => ({ id: 'c/' + c.id, title: c.title, group: 'Warm-up' })),
  ...D.courses.flatMap((c) => c.files.map((f) => ({ id: 'f/' + f, title: f, group: c.title }))),
];
const known = new Set(pages.map((p) => p.id));
const saved = store.get('done', []);
let done = new Set((Array.isArray(saved) ? saved : []).filter((id) => known.has(id)));

// ------------------------------------------------------------ code colours
const WORDS = {
  js: 'as async await break case catch class const constructor continue declare default delete do else export extends finally for from function get if implements import in instanceof interface is keyof let new null of override private readonly return satisfies set static super switch this throw true false try type typeof undefined unknown var void while yield never',
  py: 'and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield',
  other: 'true false null',
};
function colour(path, code) {
  const ext = path.split('.').pop();
  const kind = /^(ts|js|mjs|cjs)$/.test(ext) ? 'js' : ext === 'py' ? 'py' : 'other';
  const words = new Set(WORDS[kind].split(' '));
  const comment = kind === 'js' ? String.raw`\/\*[\s\S]*?\*\/|\/\/[^\n]*` : ext === 'json' ? String.raw`(?!)` : String.raw`#[^\n]*`;
  const string = (kind === 'py' ? String.raw`"""[\s\S]*?"""|` : kind === 'js' ? '`(?:\\\\[\\s\\S]|[^`\\\\])*`|' : '') + String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`;
  const re = new RegExp(`(${comment})|(${string})|(\\b\\d[\\w.]*)|([A-Za-z_$][\\w$]*)(?=(\\s*\\()?)`, 'g');
  let html = '', at = 0;
  const put = (cls, s) => s.split('\n').map((l) => (cls ? `<span class="${cls}">${esc(l)}</span>` : esc(l))).join('\n');
  for (const m of code.matchAll(re)) {
    html += esc(code.slice(at, m.index));
    const cls = m[1] ? 'm' : m[2] ? 's' : m[3] ? 'n' : words.has(m[4]) ? 'k' : m[5] ? 'f' : '';
    html += put(cls, m[0]);
    at = m.index + m[0].length;
  }
  return (html + esc(code.slice(at))).split('\n');
}

// -------------------------------------------------------------- contents
function drawNav(here) {
  const open = new Set($$('details[open]', side).map((d) => d.dataset.group));
  const groups = [...new Set(pages.map((p) => p.group))];
  $('#nav').innerHTML = groups.map((group) => {
    const all = pages.filter((p) => p.group === group);
    const n = all.filter((p) => done.has(p.id)).length;
    const show = open.has(group) || all.some((p) => p.id === here) || (here === '' && group === groups[0]);
    const links = all.map((p) => {
      const cut = p.id.startsWith('f/') ? p.title.lastIndexOf('/') + 1 : 0;
      const dir = p.title.slice(0, cut);
      return `<a href="#/${esc(p.id)}" class="${p.id === here ? 'on ' : ''}${done.has(p.id) ? 'done' : ''}"${p.id === here ? ' aria-current="page"' : ''}><span>${dir ? `<small>${esc(dir)}</small>` : ''}${esc(p.title.slice(cut))}</span>${done.has(p.id) ? '<span class="vh">, done</span>' : ''}</a>`;
    }).join('');
    return `<details data-group="${esc(group)}"${show ? ' open' : ''}><summary><span>${esc(group)}</span><small${n === all.length ? ' class="all"' : ''}>${n}/${all.length}</small></summary>${links}</details>`;
  }).join('');
  const part = done.size / pages.length;
  $('#score').innerHTML = `<i style="--part:${part * 360}deg"></i><span><b>${done.size} of ${pages.length}</b> pages done</span>`;
  // Bring the current page into view without moving the page itself.
  const on = $('a.on', side);
  if (on) {
    const a = on.getBoundingClientRect(), s = side.getBoundingClientRect();
    if (a.top < s.top + 60 || a.bottom > s.bottom - 60) side.scrollTop += a.top - s.top - s.height / 2;
  }
}
function openMenu(open) {
  if (side.classList.contains('open') === open) return;
  side.classList.toggle('open', open);
  $('#scrim').hidden = !open;
  $('#menu').setAttribute('aria-expanded', open);
  (open ? $('.brand') : $('#menu')).focus({ preventScroll: true });
}
function finish(id) { done.add(id); store.set('done', [...done]); }
function nextBar(id) {
  const next = pages[pages.findIndex((p) => p.id === id) + 1];
  const bar = make('div', 'next', `<button class="pri">${done.has(id) ? 'Next' : 'Done, next'}: ${next ? esc(next.title.split('/').pop()) : 'back to the start line'}</button>${id.startsWith('f/') ? '<span><kbd>j</kbd> and <kbd>k</kbd> step through the blocks</span>' : ''}`);
  $('button', bar).onclick = () => { finish(id); location.hash = '#/' + (next ? next.id : ''); };
  return bar;
}

// ----------------------------------------------------------------- pages
function home() {
  main.innerHTML = $('#chapter-home').innerHTML;
  const plan = [
    { title: 'Warm-up', blurb: 'The problem, a live playground, the map and the life of one call. No code needed.', ids: D.chapters.map((c) => 'c/' + c.id) },
    ...D.courses.map((c) => ({ ...c, ids: c.files.map((f) => 'f/' + f) })),
  ];
  const now = plan.find((c) => c.ids.some((i) => !done.has(i)));
  $('.courses', main).innerHTML = plan.map((c) => {
    const n = c.ids.filter((i) => done.has(i)).length;
    const go = c.ids.find((i) => !done.has(i)) ?? c.ids[0];
    const state = n === c.ids.length ? 'finished' : c === now ? 'now' : '';
    return `<a href="#/${esc(go)}" class="${state}"><b>${esc(c.title)}</b><span>${md(c.blurb)}</span><small>${n === c.ids.length ? 'Finished' : `${n} of ${c.ids.length} done`}</small><i class="meter"><i style="width:${(100 * n) / c.ids.length}%"></i></i></a>`;
  }).join('');
  if (done.size > 0 && now) {
    const go = now.ids.find((i) => !done.has(i));
    const a = $('.hero a.pri', main);
    a.href = '#/' + go;
    a.textContent = 'Continue: ' + pages.find((p) => p.id === go).title.split('/').pop();
  }
}
function chapter(id) {
  main.innerHTML = `<div class="page">${$('#chapter-' + id).innerHTML}</div>`;
  $('.page', main).append(nextBar('c/' + id));
}
function file(path, line) {
  const f = D.files[path];
  const lines = (f.html ??= colour(path, f.code));
  const link = (p) => `<a href="#/f/${esc(p)}">${esc(p.split('/').pop())}</a>`;
  let html = `<div class="bar"><span class="path">${esc(path)}</span><span class="jump"><button data-go="-1" aria-label="Previous block">↑</button><select aria-label="Jump to a block">${f.blocks.map((b, i) => `<option value="${i}">${i + 1}. ${esc(b.title.replaceAll('`', ''))}</option>`).join('')}</select><button data-go="1" aria-label="Next block">↓</button></span><i class="read"></i></div>
  <div class="page wide file"><header><h2>${md(f.title)}</h2><p class="lead">${md(f.summary)}</p><p class="links"><span>${lines.length} lines</span>`;
  if (f.uses.length) html += `<span>Uses ${f.uses.map(link).join(' ')}</span>`;
  if (f.usedBy.length) html += `<span>Used by ${f.usedBy.map(link).join(' ')}</span>`;
  html += '</p></header>';
  for (const b of f.blocks) {
    let code = '';
    for (let n = b.from; n <= b.to; n++) {
      code += `<div${n === line ? ' class="here"' : ''}><i>${n}</i><span class="t">${lines[n - 1] || ' '}</span></div>`;
      for (const r of b.remarks) if (r.line === n) code += `<div class="rem">${md(r.text)}</div>`;
    }
    const tag = (k, t) => (b[k] ? `<p class="tag ${k}"><b>${t}</b>${md(b[k])}</p>` : '');
    html += `<section class="block" data-from="${b.from}" data-to="${b.to}"><div class="note"><h3>${md(b.title)}</h3>${b.text.map((p) => `<p>${md(p)}</p>`).join('')}${tag('why', 'Why it is like this')}${tag('watch', 'Watch out')}${tag('learn', 'New idea')}<a class="ln" href="#/f/${esc(path)}@${b.from}">lines ${b.from} to ${b.to}</a></div><div class="code" tabindex="0" role="region" aria-label="Code, lines ${b.from} to ${b.to}">${code}</div></section>`;
  }
  main.innerHTML = html + '</div>';
  const page = $('.page', main);
  if (f.quiz.length) page.append(quizzes(f.quiz));
  page.append(nextBar('f/' + path));
  $$('[data-go]', main).forEach((b) => { b.onclick = () => step(+b.dataset.go); });
  $('select', main).onchange = (e) => $$('.block', main)[+e.target.value].scrollIntoView();
  if (line) {
    const hit = $$('.block', main).find((b) => +b.dataset.from <= line && line <= +b.dataset.to);
    if (hit) { hit.classList.add('hit'); return hit; }
  }
}

/** The block being read: the last one whose top has reached the bar. */
function current(blocks) {
  const at = blocks.findLastIndex((b) => b.getBoundingClientRect().top < 90);
  return Math.max(0, at);
}
function step(by) {
  const blocks = $$('.block', main);
  if (!blocks.length) return;
  const above = blocks[0].getBoundingClientRect().top >= 90; // still in the header
  const to = clamp(above && by > 0 ? 0 : current(blocks) + by, 0, blocks.length - 1);
  blocks[to].scrollIntoView({ behavior: calm ? 'auto' : 'smooth' });
}
function readingBar() {
  const bar = $('.bar', main);
  if (!bar) return;
  const room = document.documentElement.scrollHeight - innerHeight;
  $('.read', bar).style.transform = `scaleX(${room > 0 ? clamp(scrollY / room, 0, 1) : 1})`;
  $('select', bar).value = current($$('.block', main));
}
function quizzes(list) {
  const box = make('section', 'quizzes', '<h2>Check yourself</h2><p class="lead" role="status"></p>');
  let right = 0, first = 0;
  const say = () => { $('.lead', box).textContent = right < list.length ? `${right} of ${list.length} answered` : `All answered, ${first} of ${list.length} on the first try.`; };
  for (const q of list) {
    // A fixed shuffle, so the right answer is not always first.
    const order = q.options.map((o, i) => ({ ...o, key: (o.text.length * 7 + i * 13 + q.q.length) % 11 })).sort((a, b) => a.key - b.key);
    const el = make('div', 'quiz', `<p><b>${md(q.q)}</b></p>${order.map((o) => `<button>${md(o.text)}</button>`).join('')}<p role="status"></p>`);
    let tries = 0;
    $$('button', el).forEach((b, i) => {
      b.onclick = () => {
        tries++;
        b.className = order[i].right ? 'ok' : 'no';
        $('[role=status]', el).innerHTML = order[i].right ? `<b>Right.</b> ${md(q.because)}` : 'Not that one. Look at the code again.';
        if (!order[i].right) { b.disabled = true; return; }
        right++;
        if (tries === 1) first++;
        $$('button', el).forEach((x) => { x.disabled = true; });
        say();
      };
    });
    box.append(el);
  }
  say();
  return box;
}

// -------------------------------------------------------- a model of one lane
// Small, but it follows the same three rules as the real code.
class Model {
  constructor(settings) {
    Object.assign(this, { limit: 3, interval: 2, cap: Infinity, work: 1.5 }, settings);
    Object.assign(this, { t: 0, queue: [], run: [], starts: [], done: 0, pausedUntil: 0, id: 0, paused: false });
    this.log = () => {};
  }
  add(n, vip = false) {
    for (let i = 0; i < n && this.queue.length < 60; i++) {
      const c = { id: ++this.id, vip };
      // Urgent calls go before the others, but keep their own order.
      const at = vip ? this.queue.filter((o) => o.vip).length : this.queue.length;
      this.queue.splice(at, 0, c);
      this.log(`${vip ? 'urgent call' : 'call'} ${c.id} waits`);
    }
    this.pump();
  }
  pause(s) { this.pausedUntil = Math.max(this.pausedUntil, this.t + s); this.paused = true; this.log(`429: paused for ${s} s`); }
  clear() { if (this.queue.length) this.log(`${this.queue.length} calls cleared`); this.queue = []; }
  used() { return this.starts.filter((s) => this.t < s + this.interval).length; }
  /** Why the front of the queue may not start: 'paused', 'busy', 'full' or ''. */
  gate() {
    if (this.pausedUntil > this.t) return 'paused';
    if (this.run.length >= this.cap) return 'busy';
    return this.used() >= this.limit ? 'full' : '';
  }
  pump() {
    while (this.queue.length && !this.gate()) {
      const c = this.queue.shift();
      c.at = this.t;
      c.end = this.t + this.work;
      c.lane = 0;
      while (this.run.some((r) => r.lane === c.lane)) c.lane++;
      this.run.push(c);
      this.starts.push(this.t);
      this.log(`call ${c.id} starts`);
    }
  }
  step(dt) {
    this.t += dt;
    if (this.paused && this.pausedUntil <= this.t) { this.paused = false; this.log('pause over'); }
    for (const c of this.run) if (c.end <= this.t) { this.done++; this.log(`call ${c.id} done`); }
    this.run = this.run.filter((c) => c.end > this.t);
    this.starts = this.starts.filter((s) => s > this.t - 12);
    this.pump();
  }
  get still() { return !this.queue.length && !this.run.length && !this.starts.length && !this.paused; }
}

/**
 * Call `draw(seconds)` for every frame while `el` is on screen and `busy()`.
 * Returns a function that wakes the loop up again after a change.
 */
function animate(el, draw, busy = () => true) {
  let last = 0, running = false, visible = false;
  const frame = (t) => {
    if (!el.isConnected || !visible) { running = false; return; }
    draw(clamp((t - last) / 1000, 0, 0.1));
    last = t;
    if (busy()) requestAnimationFrame(frame);
    else running = false;
  };
  const wake = () => {
    if (running || !visible) return;
    running = true;
    last = performance.now();
    requestAnimationFrame(frame);
  };
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) wake(); }).observe(el);
  addEventListener('resize', () => { if (el.isConnected) wake(); });
  document.fonts?.ready.then(() => { if (el.isConnected) wake(); });
  return wake;
}
/** Fit a canvas to its box and return its context, in CSS pixels. */
function brush(cv) {
  const W = cv.clientWidth, H = cv.clientHeight, r = devicePixelRatio || 1;
  if (cv.width !== Math.round(W * r) || cv.height !== Math.round(H * r)) { cv.width = Math.round(W * r); cv.height = Math.round(H * r); }
  const g = cv.getContext('2d');
  g.setTransform(r, 0, 0, r, 0, 0);
  g.clearRect(0, 0, W, H);
  return [g, W, H];
}
const PAINT = { chalk: '#fff7ec', bib: '#ffd23f', vip: '#8ecbe0', ink: '#26180f', stop: '#ff8d80', go: '#63cf9c' };
/** A runner: a race bib with its number. */
function runner(g, x, y, c, size = 1, angle = -0.06) {
  const w = 27 * size, h = 21 * size;
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.fillStyle = c.vip ? PAINT.vip : PAINT.bib;
  g.beginPath(); g.roundRect(-w / 2, -h / 2, w, h, 4 * size); g.fill();
  g.fillStyle = PAINT.ink;
  g.font = `700 ${15 * size}px Bib`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(c.id, 0, 1);
  g.restore();
}

// --------------------------------------------------------------- widgets
const WIDGETS = {
  /** The track on the start page. Two starts per 1.6 seconds, for ever. */
  hero(cv) {
    const m = new Model({ limit: 2, interval: 1.6, work: 7 });
    m.add(9);
    for (let i = 0; i < 520; i++) { if (m.queue.length < 9) m.add(1); m.step(0.01); }
    const LANES = 4;
    const draw = (dt) => {
      if (!calm) { if (m.queue.length < 9) m.add(1); m.step(dt); }
      const [g, W, H] = brush(cv);
      const lw = W < 900 ? 34 : 44, wide = W >= 1000, inner = 110;
      const bottom = H - 22, cx = wide ? W - inner - LANES * lw - 46 : W + 60, cy = bottom - inner - LANES * lw;
      const radius = (i) => inner + (LANES - 1 - i + 0.5) * lw; // lane 0 is the inside of the bend
      const at = (s, r) => {
        const bend = (r * Math.PI) / 2;
        if (s < cx) return [s, cy + r, 0];
        if (s < cx + bend) { const a = (s - cx) / r; return [cx + r * Math.sin(a), cy + r * Math.cos(a), -a]; }
        return [cx + r, cy - (s - cx - bend), -Math.PI / 2];
      };
      g.lineWidth = 2; g.strokeStyle = PAINT.chalk; g.globalAlpha = 0.38;
      for (let i = 0; i <= LANES; i++) {
        const r = inner + i * lw;
        g.beginPath(); g.moveTo(0, cy + r); g.lineTo(cx, cy + r);
        if (wide) { g.arc(cx, cy, r, Math.PI / 2, 0, true); g.lineTo(cx + r, 0); }
        g.stroke();
      }
      g.globalAlpha = 1;
      const gate = wide ? Math.max(210, W * 0.24) : W * 0.42, top = cy + inner;
      g.fillStyle = m.gate() ? PAINT.stop : PAINT.go;
      g.fillRect(gate, top - 7, 7, LANES * lw + 14);
      for (let i = 0; i < LANES; i++) {
        g.save(); g.globalAlpha = 0.5; g.fillStyle = PAINT.chalk; g.font = `700 ${lw * 0.62}px Bib`; g.textBaseline = 'middle';
        g.fillText(i + 1, gate + 18, cy + radius(i) + 1); g.restore();
      }
      const size = lw / 34;
      m.queue.forEach((c, i) => {
        // The next one stands in the lane it will run in.
        const lane = (c.id - 1) % LANES, col = Math.floor((c.id - 1) / LANES) - Math.floor((m.queue[0].id - 1) / LANES);
        g.globalAlpha = clamp(1 - i * 0.09, 0.15, 1);
        runner(g, gate - 26 * size - col * 40 * size, cy + radius(lane), c, size);
      });
      g.globalAlpha = 1;
      const length = cx + (inner * Math.PI) / 2 + H;
      for (const c of m.run) {
        const [x, y, a] = at(gate + 24 * size + ((m.t - c.at) / m.work) * (length - gate), radius((c.id - 1) % LANES));
        runner(g, x, y, c, size, a - 0.06);
      }
      g.fillStyle = PAINT.chalk; g.font = '600 15px Barlow'; g.textBaseline = 'alphabetic';
      g.fillText(`${m.used()} of ${m.limit} starts used`, gate, top - 18);
    };
    animate(cv, draw, () => !calm);
  },

  /** Drag one second over two timelines and count. */
  window(root) {
    const near = (from) => [0, 0.06, 0.12, 0.18].map((d) => from + d);
    // Count in whole hundredths: 0.82 + 1 is a little less than 1.82 in floating point.
    const inside = (s, from) => { const d = Math.round((s - from) * 100); return d >= 0 && d < 100; };
    const rows = [
      { name: 'Counting per clock second', starts: [...near(0.76), ...near(1.04), ...near(2.04)] },
      { name: 'Rolling window', starts: [...near(0.76), ...near(1.76), ...near(2.76)] },
    ];
    const SPAN = 3.4, W = 1000, X = (t) => 12 + (t / SPAN) * (W - 24);
    const svg = (row, i) => `<div class="count"><b>${row.name}</b><output data-row="${i}"></output></div>
      <svg viewBox="0 0 ${W} 84" preserveAspectRatio="none" aria-hidden="true"><path d="${[0, 1, 2, 3].map((s) => `M${X(s)} 6V78`).join('')}" class="tick"/><rect class="frame" y="4" width="${X(1) - X(0)}" height="76" rx="6"/></svg>
      <div class="dots">${row.starts.map((s) => `<i style="left:${(X(s) / W) * 100}%"></i>`).join('')}</div>`;
    root.innerHTML = rows.map((r, i) => `<div class="row">${svg(r, i)}</div>`).join('')
      + `<div class="scale">${[0, 1, 2, 3].map((s) => `<span style="left:${(X(s) / W) * 100}%">${s} s</span>`).join('')}</div>
      <label>Move the one-second frame<input type="range" min="0" max="${SPAN - 1}" step="0.01" value="0"></label><p class="say" role="status"></p>`;
    const input = $('input', root);
    const show = () => {
      const from = +input.value;
      const n = rows.map((r) => r.starts.filter((s) => inside(s, from)).length);
      $$('.frame', root).forEach((f) => f.setAttribute('x', X(from)));
      $$('output', root).forEach((o, i) => { o.textContent = `${n[i]} starts`; o.className = n[i] > 4 ? 'over' : ''; });
      $$('.row', root).forEach((el, i) => {
        el.classList.toggle('over', n[i] > 4);
        $$('.dots i', el).forEach((dot, k) => dot.classList.toggle('in', inside(rows[i].starts[k], from)));
      });
      const say = n[0] > 4 ? `The first row has ${n[0]} starts in this second. The server refuses.` : 'Both rows are fine here. Move the frame over the line between two clock seconds.';
      if ($('.say', root).textContent !== say) $('.say', root).textContent = say;
    };
    const drag = (e) => {
      const box = $('.row', root).getBoundingClientRect();
      input.value = ((e.clientX - box.left) / box.width) * SPAN - 0.5;
      show();
    };
    $$('.row', root).forEach((el) => {
      el.onpointerdown = (e) => { el.setPointerCapture(e.pointerId); drag(e); };
      el.onpointermove = (e) => { if (el.hasPointerCapture(e.pointerId)) drag(e); };
    });
    input.oninput = show;
    show();
  },

  /** One lane to play with. */
  sim(root) {
    const sliders = [['limit', 'Limit', 1, 6, 3, 1], ['interval', 'Window, seconds', 1, 4, 2, 0.5], ['cap', 'Max running at once', 1, 7, 7, 1], ['work', 'Each call takes, seconds', 0.5, 5, 1.5, 0.5]];
    root.innerHTML = `<canvas role="img" aria-label="Runners waiting at a gate, running down lanes, and a timeline of start times"></canvas>
      <p class="say" role="status"></p>
      <div class="ctl"><button class="pri" data-do="burst">Send 10 calls</button><button data-do="one">Send 1 call</button><button data-do="vip">Send 1 urgent call</button><button data-do="slow">Server says 429, wait 3 s</button><button data-do="clear">Clear the queue</button></div>
      <div class="desk"><div class="knobs">${sliders.map(([k, l, a, b, v, s]) => `<label><span>${l}</span><output id="o-${k}"></output><input type="range" id="i-${k}" min="${a}" max="${b}" step="${s}" value="${v}"></label>`).join('')}
      <div class="time"><span>Time</span><button data-do="play" aria-pressed="false">Freeze</button>${[0.25, 1, 3].map((s) => `<button data-speed="${s}" aria-pressed="${s === 1}">${s}×</button>`).join('')}</div></div>
      <div class="log"><b>What happened</b><ol></ol></div></div>`;
    const cv = $('canvas', root), list = $('ol', root);
    const m = new Model();
    let on = true, speed = 1, rest = 0;
    m.log = (text) => {
      list.prepend(make('li', '', `<i>${m.t.toFixed(1)} s</i>${esc(text)}`));
      while (list.children.length > 60) list.lastChild.remove();
    };
    const read = () => {
      for (const [k] of sliders) m[k] = +$('#i-' + k, root).value;
      if (m.cap === 7) m.cap = Infinity;
      for (const [k] of sliders) $('#o-' + k, root).textContent = m[k] === Infinity ? 'no limit' : m[k];
    };
    const acts = {
      burst: () => m.add(10), one: () => m.add(1), vip: () => m.add(1, true), slow: () => m.pause(3), clear: () => m.clear(),
      play: (b) => { on = !on; b.textContent = on ? 'Freeze' : 'Run'; b.setAttribute('aria-pressed', !on); },
    };
    function why() {
      if (!m.queue.length) return m.run.length ? 'Nothing is waiting. The last calls are running.' : 'The lane is idle. Send some calls.';
      const gate = m.gate();
      if (gate === 'paused') return `Waiting: the key is paused for ${(m.pausedUntil - m.t).toFixed(1)} s more.`;
      if (gate === 'busy') return 'Waiting: the maximum number of calls is already running. The next one starts when one finishes.';
      if (gate === '') return 'The gate is open.';
      const oldest = m.starts.find((s) => m.t < s + m.interval);
      return `Waiting: ${m.used()} of ${m.limit} starts used. The oldest leaves the window in ${(oldest + m.interval - m.t).toFixed(1)} s.`;
    }
    function draw(dt) {
      if (on) { rest += dt * speed; while (rest >= 0.01) { m.step(0.01); rest -= 0.01; } }
      const [g, W] = brush(cv);
      const gate = Math.max(112, W * 0.28), end = W - 22, top = 40, LANES = 7, lh = 27;
      const text = (s, x, y, right) => { g.textAlign = right ? 'right' : 'left'; g.fillText(s, x, y); g.textAlign = 'left'; };
      g.fillStyle = PAINT.chalk; g.font = '600 15px Barlow';
      text(`Waiting ${m.queue.length}`, 16, 25); text(`Running ${m.run.length}`, gate + 12, 25); text(`Done ${m.done}`, end, 25, true);
      g.strokeStyle = PAINT.chalk; g.globalAlpha = 0.3; g.lineWidth = 2;
      g.beginPath(); for (let i = 0; i <= LANES; i++) { g.moveTo(gate, top + i * lh); g.lineTo(end, top + i * lh); } g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = m.gate() ? PAINT.stop : PAINT.go; g.fillRect(gate - 4, top - 5, 7, LANES * lh + 10);
      const per = Math.max(1, Math.floor((gate - 26) / 31));
      const fits = per * LANES;
      m.queue.slice(0, fits).forEach((c, i) => runner(g, gate - 24 - (i % per) * 31, top + 14 + Math.floor(i / per) * lh, c));
      for (const c of m.run) {
        const far = (m.t - c.at) / (c.end - c.at);
        if (c.lane < LANES) runner(g, gate + 20 + (end - gate - 34) * far, top + 14 + c.lane * lh, c);
      }
      // The timeline: ten seconds of starts, with the window over the newest.
      const y = 318, now = W - 52, px = (now - 16) / 10, X = (t) => now - (m.t - t) * px;
      const from = Math.max(8, X(m.t - m.interval)), full = m.used() >= m.limit;
      g.globalAlpha = 0.2; g.fillStyle = full ? PAINT.stop : PAINT.go; g.beginPath(); g.roundRect(from, y - 56, now - from, 76, 6); g.fill(); g.globalAlpha = 1;
      g.fillStyle = PAINT.chalk; g.font = '600 15px Barlow';
      text(`${m.used()} of ${m.limit} starts in this window`, now, y - 64, true);
      g.fillRect(16, y + 20, now - 16, 2);
      g.font = '14px Barlow';
      for (let s = Math.max(0, Math.ceil(m.t - 10)); s <= m.t; s++) { g.fillRect(X(s), y + 20, 2, 7); if (X(s) < now - 26) text(`${s} s`, X(s) - 6, y + 43); }
      g.font = '600 15px Barlow'; text('now', now - 12, y + 43);
      let same = 0, previous = NaN;
      g.fillStyle = PAINT.bib;
      for (const s of m.starts) {
        same = s === previous ? same + 1 : 0;
        previous = s;
        if (X(s) > 12) { g.beginPath(); g.arc(X(s), y + 11 - same * 11, 4.6, 0, 7); g.fill(); }
      }
      const say = $('.say', root), msg = why();
      if (say.textContent !== msg) say.textContent = msg;
    }
    const wake = animate(cv, draw, () => on && !m.still);
    root.addEventListener('input', () => { read(); m.pump(); wake(); });
    root.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.speed) { speed = +b.dataset.speed; $$('[data-speed]', root).forEach((x) => x.setAttribute('aria-pressed', x === b)); }
      else acts[b.dataset.do](b);
      wake();
    });
    read();
    m.add(10);
  },

  /** Point at a file to see what it uses and who uses it. */
  map(root) {
    const chips = $$('.chip', root).map((el) => ({ el, path: el.getAttribute('href').slice(4) }));
    const say = make('p', 'say', '');
    say.setAttribute('role', 'status');
    root.after(say);
    const names = (list) => list.map((p) => p.split('/').pop()).join(', ');
    const show = (path) => {
      root.classList.toggle('lit', !!path);
      const f = path && D.files[path];
      for (const c of chips) c.el.className = 'chip' + (!f ? '' : c.path === path ? ' me' : f.uses.includes(c.path) ? ' uses' : f.usedBy.includes(c.path) ? ' by' : '');
      if (!f) { say.textContent = 'Point at a file to see what it depends on.'; return; }
      const by = f.usedBy.filter((p) => chips.some((c) => c.path === p));
      say.innerHTML = `<b>${esc(path.split('/').pop())}</b> uses ${f.uses.length ? `<u class="uses">${esc(names(f.uses))}</u>` : 'nothing below it'}${by.length ? `, and is used by <u class="by">${esc(names(by))}</u>` : ''}.`;
    };
    for (const c of chips) {
      c.el.addEventListener('pointerenter', () => show(c.path));
      c.el.addEventListener('focus', () => show(c.path));
      c.el.addEventListener('blur', () => show());
    }
    root.addEventListener('pointerleave', () => show());
    show();
  },

  /** The life of a call, station by station. */
  walk(el) {
    const steps = $$('template', el);
    el.innerHTML = `<div class="course"><i class="rail"></i><i class="bib" aria-hidden="true">7</i>${steps.map((s, i) => `<button><b>${i + 1}</b><span>${esc(s.dataset.title)}</span></button>`).join('')}</div>
      <div class="stage" aria-live="polite"></div><div class="ctl"><button data-by="-1">Back</button><button class="pri" data-by="1">Next step</button></div>`;
    const stations = $$('.course button', el);
    let at = 0;
    const show = (i) => {
      at = clamp(i, 0, steps.length - 1);
      $('.stage', el).innerHTML = steps[at].innerHTML;
      stations.forEach((b, j) => { b.classList.toggle('past', j < at); if (j === at) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
      el.style.setProperty('--at', at);
      el.style.setProperty('--n', steps.length);
      $('[data-by="-1"]', el).disabled = at === 0;
      $('[data-by="1"]', el).disabled = at === steps.length - 1;
    };
    stations.forEach((b, i) => { b.onclick = () => show(i); });
    $$('[data-by]', el).forEach((b) => { b.onclick = () => show(at + +b.dataset.by); });
    $('.course', el).onkeydown = (e) => {
      const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (by) { e.preventDefault(); show(at + by); stations[at].focus(); }
    };
    show(0);
  },
};

// ---------------------------------------------------------------- search
const find = $('#find'), q = $('#q'), found = $('#found');
let index, picked = 0;
function search() {
  index ??= [
    ...D.chapters.map((c) => ({ id: 'c/' + c.id, title: c.title, where: 'Warm-up', text: $('#chapter-' + c.id).content.textContent.replace(/\s+/g, ' ') })),
    ...Object.entries(D.files).flatMap(([p, f]) => {
      const code = f.code.split('\n');
      return [{ id: 'f/' + p, title: p, where: f.title, text: f.summary },
        ...f.blocks.map((b) => ({ id: `f/${p}`, title: b.title.replaceAll('`', ''), where: p, from: b.from, text: [...b.text, b.why ?? '', b.watch ?? '', b.learn ?? ''].join(' ').replaceAll('`', ''), code: code.slice(b.from - 1, b.to) }))];
    }),
  ];
  const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
  const all = (s) => words.every((w) => s.toLowerCase().includes(w));
  const mark = (s) => { // mark first, then escape around the marks
    if (!words.length) return esc(s);
    const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
    return s.split(re).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join('');
  };
  const around = (s) => { const i = Math.max(0, s.toLowerCase().indexOf(words[0]) - 40); return (i ? '…' : '') + s.slice(i, i + 130); };
  const hits = [];
  if (words.length && words.join('').length > 1) {
    for (const x of index) {
      const line = x.code?.findIndex(all) ?? -1;
      if (all(x.title)) hits.push({ ...x, rank: x.from ? 1 : 0, show: x.text.slice(0, 130) });
      else if (all(x.text)) hits.push({ ...x, rank: 2, show: around(x.text) });
      else if (line >= 0) hits.push({ ...x, rank: 3, from: x.from + line, show: x.code[line].trim(), mono: true });
    }
  }
  hits.sort((a, b) => a.rank - b.rank);
  found.innerHTML = hits.slice(0, 40).map((h, i) => `<a role="option" id="hit-${i}" tabindex="-1" href="#/${esc(h.id)}${h.from ? '@' + h.from : ''}"><b>${mark(h.title)}</b><small>${esc(h.where)}${h.from ? ':' + h.from : ''}</small><span${h.mono ? ' class="mono"' : ''}>${mark(h.show)}</span></a>`).join('')
    || `<p>${words.join('').length > 1 ? 'Nothing found. Try a shorter word.' : 'Try <b>window</b>, <b>retry</b> or the name of a function.'}</p>`;
  pick(0);
}
function pick(i) {
  const all = $$('a', found);
  picked = all.length ? (i + all.length) % all.length : 0;
  all.forEach((a, j) => a.setAttribute('aria-selected', j === picked));
  if (all.length) { q.setAttribute('aria-activedescendant', 'hit-' + picked); all[picked].scrollIntoView({ block: 'nearest' }); }
  else q.removeAttribute('aria-activedescendant');
}
function openSearch() { if (find.open) return; openMenu(false); find.showModal(); q.select(); search(); }
q.addEventListener('input', search);
find.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pick(picked + (e.key === 'ArrowDown' ? 1 : -1)); }
  if (e.key === 'Enter') { e.preventDefault(); $$('a', found)[picked]?.click(); }
  if (e.key === 'Escape') { e.preventDefault(); find.close(); } // the browser would only empty the box first
});
find.addEventListener('click', (e) => { if (e.target === find || e.target.closest('a')) find.close(); });
$$('.look').forEach((b) => { b.onclick = openSearch; });

// --------------------------------------------------------------- routing
function address() {
  let hash = location.hash.slice(2);
  try { hash = decodeURIComponent(hash); } catch { /* a broken link: use it as it is */ }
  const [id = '', line] = hash.split('@');
  return { id: known.has(id) ? id : '', line: Number(line) || 0 };
}
function route() {
  const { id, line } = address();
  openMenu(false);
  let hit;
  if (id.startsWith('f/')) hit = file(id.slice(2), line);
  else if (id) chapter(id.slice(2));
  else home();
  $$('[data-widget]', main).forEach((el) => WIDGETS[el.dataset.widget](el));
  drawNav(id);
  document.title = (pages.find((p) => p.id === id)?.title ?? 'Start') + ' · ' + D.name;
  // Going back returns to where you were; a new link starts at the top or at its line.
  if (history.state?.y !== undefined) scrollTo(0, history.state.y);
  else if (hit) hit.scrollIntoView();
  else scrollTo(0, 0);
  readingBar();
}
history.scrollRestoration = 'manual';
addEventListener('hashchange', () => {
  route();
  main.focus({ preventScroll: true });
});
let timer;
addEventListener('scroll', () => {
  readingBar();
  clearTimeout(timer);
  const at = location.href;
  timer = setTimeout(() => { if (location.href === at) history.replaceState({ y: scrollY }, ''); }, 120);
}, { passive: true });
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); return; }
  if (e.key === 'Escape') openMenu(false);
  if (find.open || e.ctrlKey || e.metaKey || e.altKey || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if (e.key === '/') { e.preventDefault(); openSearch(); }
  if (e.key === 'j') step(1);
  if (e.key === 'k') step(-1);
});
// Not a real link: the address must keep naming the page.
$('.skip').onclick = (e) => { e.preventDefault(); main.focus(); };
$('#menu').onclick = () => openMenu(!side.classList.contains('open'));
$('#scrim').onclick = () => openMenu(false);
side.addEventListener('click', (e) => { if (e.target.closest('a')) openMenu(false); }); // also for the current page
const root = document.documentElement;
function theme(dark) { root.classList.toggle('dark', dark); $('#theme').textContent = dark ? 'Day' : 'Night'; $('#theme').setAttribute('aria-label', dark ? 'Use the day colours' : 'Use the night colours'); }
$('#theme').onclick = () => { theme(!root.classList.contains('dark')); store.set('dark', root.classList.contains('dark')); };
$('#reset').onclick = () => { if (confirm('Forget which pages you finished?')) { done = new Set(); store.set('done', []); route(); } };
theme(store.get('dark', matchMedia('(prefers-color-scheme: dark)').matches));
route();
