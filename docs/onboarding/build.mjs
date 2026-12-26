// Builds index.html from the code, the notes, the chapters and the shell. README.md explains how to use it.
//   node docs/onboarding/build.mjs            stops when explained code changed, otherwise builds
//   node docs/onboarding/build.mjs --accept   records that the notes match the code again, then builds
//   node docs/onboarding/build.mjs --check    checks everything and writes nothing
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const MAX_BLOCK = 45; // lines that are not blank; longer blocks are not explained, only shown
const read = (...path) => readFileSync(join(...path), 'utf8').replaceAll('\r\n', '\n');
const hash = (s) => createHash('sha1').update(s.trim()).digest('hex').slice(0, 10);
const flag = (name) => process.argv.includes(name);
const errors = [];

function stop(title, lines) {
  console.error([title, ...lines.map((l) => `  ${l}`)].join('\n'));
  process.exit(1);
}

/** Split a test file into one block per test. The test names are the explanations. */
function testBlocks(code) {
  const starts = [];
  let group = '';
  let onlyGroup = false;
  code.forEach((line, i) => {
    const m = /^\s*(describe|it)(?:\.each)?\(/.exec(line);
    if (!m) {
      if (line.trim()) onlyGroup = false;
      return;
    }
    let from = i;
    while (from > 0 && /^\s*(\/\/|\/?\*)/.test(code[from - 1])) from--;
    if (m[1] === 'describe') group = /['"`](.+?)['"`],/.exec(line)?.[1] ?? '';
    if (m[1] === 'describe' || !onlyGroup) starts.push({ from, group });
    onlyGroup = m[1] === 'describe';
  });
  const blocks = starts.map(({ from, group: g }, i) => {
    const to = starts[i + 1]?.from ?? code.length;
    const text = code.slice(from, to).join('\n');
    const name = /\bit\(\s*(['"`])(.+?)\1,/.exec(text) ?? /\]\)\(\s*(['"`])(.+?)\1,/.exec(text);
    return { from: from + 1, to, title: name?.[2].replaceAll('`', '') ?? 'A table of cases', text: g ? [`Group: ${g}`] : [], remarks: [] };
  });
  if (blocks[0]?.from > 1) blocks.unshift({ from: 1, to: blocks[0].from - 1, title: 'Setup', text: ['Imports and helpers the tests below share.'], remarks: [] });
  return blocks;
}

function parseNotes(name) {
  const out = {};
  for (const part of read(HERE, 'notes', name).split(/^=== /m).slice(1)) {
    const lines = part.trimEnd().split('\n');
    const path = lines.shift().trim();
    const f = (out[path] = { title: '', summary: '', tests: false, blocks: [], quiz: [] });
    let block, quiz;
    for (const line of lines) {
      const tag = /^(title|summary|why|watch|learn|because): (.+)/.exec(line);
      if (line === 'tests: auto') f.tests = true;
      else if (line.startsWith('@ ')) f.blocks.push((block = { anchor: line.slice(2), title: '', text: [], remarks: [] }));
      else if (line.startsWith('? ')) f.quiz.push((quiz = { q: line.slice(2), options: [], because: '' }));
      else if (quiz && /^[*-] /.test(line)) quiz.options.push({ text: line.slice(2), right: line[0] === '*' });
      else if (tag?.[1] === 'because') quiz.because = tag[2];
      else if (tag && /title|summary/.test(tag[1])) f[tag[1]] = tag[2];
      else if (tag) block[tag[1]] = tag[2];
      else if (line.startsWith('# ')) block.title = line.slice(2);
      else if (line.startsWith('> ')) block.remarks.push(line.slice(2).split(' :: '));
      else if (line.trim()) {
        if (block) block.text.push(line);
        else errors.push(`${name}: ${path}: stray line "${line}"`);
      }
    }
  }
  return out;
}

/** Tie the notes of one file to its lines. */
function place(path, note) {
  const code = read(ROOT, path).trimEnd().split('\n');
  const fail = (m) => errors.push(`${path}: ${m}`);
  if (!note.title || !note.summary) fail('needs a title and a summary');
  let blocks = note.blocks;
  if (note.tests) blocks = testBlocks(code);
  else {
    let at = 0;
    for (const b of blocks) {
      let i = code.findIndex((l, n) => n >= at && l.trim().startsWith(b.anchor));
      if (i < 0) fail(`no line starts with "${b.anchor}" after line ${at}`);
      // An anchor inside a doc comment means the block starts where that comment opens.
      if (b.anchor.startsWith('* ')) while (i > at && !code[i].trim().startsWith('/**')) i--;
      b.from = i + 1;
      at = i + 1;
      if (b.anchor === '/**') fail(`the anchor of "${b.title}" is too vague`);
      if (!b.title || !(b.text.length || b.remarks.length)) fail(`block "${b.anchor}" needs a title and a text`);
    }
    if (errors.length) return { ...note, code };
    if (blocks[0]?.from !== 1) fail('the first block must start at line 1');
    blocks.forEach((b, n) => {
      b.to = (blocks[n + 1]?.from ?? code.length + 1) - 1;
      const body = code.slice(b.from - 1, b.to);
      if (body.filter((l) => l.trim()).length > MAX_BLOCK) fail(`block at line ${b.from} is longer than ${MAX_BLOCK} lines`);
      b.remarks = b.remarks.map(([part, text]) => {
        const i = body.findIndex((l) => l.includes(part));
        if (i < 0 || !text) fail(`block at line ${b.from} has no "${part}"`);
        return { line: b.from + i, text };
      });
    });
  }
  for (const q of note.quiz) if (q.options.filter((o) => o.right).length !== 1 || !q.because) fail(`question "${q.q}" needs one right answer and a reason`);
  const hashes = note.tests ? [hash(code.join('\n'))] : blocks.map((b) => hash(code.slice(b.from - 1, b.to).join('\n')));
  for (const b of blocks) delete b.anchor;
  return { ...note, blocks, code, hashes };
}

// 1. The route and the project must list the same files.
const route = JSON.parse(read(HERE, 'route.json'));
const files = route.courses.flatMap((c) => c.files);
const skip = new Set(route.skip);
const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && !f.startsWith('docs/') && !skip.has(f) && existsSync(join(ROOT, f)));
for (const f of tracked) if (!files.includes(f)) errors.push(`${f}: not in route.json`);
for (const f of files) if (!tracked.includes(f)) errors.push(`${f}: in route.json but not in the project`);
const notes = Object.assign({}, ...readdirSync(join(HERE, 'notes')).sort().map(parseNotes));
for (const f of files) if (!notes[f]) errors.push(`${f}: has no notes`);
for (const f of Object.keys(notes)) if (!files.includes(f)) errors.push(`${f}: has notes but is not in route.json`);
if (errors.length) stop('The route or the notes are out of date:', errors);

// 2. Every note must fit its code, and every chapter link must lead somewhere.
const placed = Object.fromEntries(files.map((f) => [f, place(f, notes[f])]));
const source = read(HERE, 'chapters.html');
const chapters = [...source.matchAll(/<section id="([\w-]+)" data-title="([^"]+)" data-about="([^"]*)">([\s\S]*?)\n<\/section>/g)].map(
  ([, id, title, about, html]) => ({ id, title, html, about: about.split(' ').filter(Boolean) }),
);
for (const c of chapters) {
  const links = [...c.html.matchAll(/#\/f\/([^"@]+)/g)].map((m) => m[1]);
  for (const f of [...links, ...c.about]) if (!files.includes(f)) errors.push(`chapter ${c.id}: no such file ${f}`);
}
if (errors.length) stop('The guide has mistakes:', errors);

// 3. Code that changed since its explanation was accepted must be reread first.
const now = {
  files: Object.fromEntries(files.map((f) => [f, placed[f].hashes])),
  chapters: Object.fromEntries(chapters.map((c) => [c.id, hash(c.about.map((f) => read(ROOT, f)).join('\n'))])),
};
const acceptedFile = join(HERE, 'accepted.json');
const old = existsSync(acceptedFile) ? JSON.parse(read(acceptedFile)) : { files: {}, chapters: {} };
const stale = [];
for (const f of files) {
  now.files[f].forEach((h, i) => {
    if (old.files[f]?.includes(h)) return;
    const b = placed[f].blocks[i];
    stale.push(placed[f].tests ? `${f}: reread its summary` : `${f}:${b.from}-${b.to} "${b.title}"`);
  });
}
for (const c of chapters) if (old.chapters[c.id] !== now.chapters[c.id]) stale.push(`chapter "${c.title}", because of ${c.about.join(', ')}`);
if (stale.length && !flag('--accept')) {
  stop('This code changed since its explanation was last read:', [...stale, '', 'Reread and correct the notes, then build again with --accept.']);
}

// 4. Put the page together.
const uses = (f) => {
  const found = [...read(ROOT, f).matchAll(/from '(\.[^']+)'/g)].map((m) => posix.join(posix.dirname(f), m[1]).replace(/\.js$/, '.ts'));
  return [...new Set(found)].filter((x) => files.includes(x));
};
const used = Object.fromEntries(files.map((f) => [f, uses(f)]));
const data = {
  id: route.id,
  name: route.name,
  courses: route.courses,
  chapters: chapters.filter((c) => c.id !== 'home').map(({ id, title }) => ({ id, title })),
  files: Object.fromEntries(
    files.map((f) => {
      const { title, summary, blocks, quiz, code } = placed[f];
      return [f, { title, summary, blocks, quiz, code: code.join('\n'), uses: used[f], usedBy: files.filter((x) => used[x].includes(f)) }];
    }),
  ),
};
const all = Object.values(placed);
const totals = {
  FILES: files.length,
  LINES: all.reduce((n, f) => n + f.code.length, 0).toLocaleString('en'),
  NOTES: all.reduce((n, f) => n + (f.tests ? 0 : f.blocks.length), 0),
  TESTS: all.reduce((n, f) => n + (f.tests ? f.blocks.length : 0), 0),
};
const fonts = (css) => css.replace(/url\((fonts\/[\w-]+\.woff2)\)/g, (_, p) => `url(data:font/woff2;base64,${readFileSync(join(HERE, 'shell', p)).toString('base64')})`);
const parts = {
  TITLE: route.name,
  BIB: route.bib,
  STYLE: fonts(read(HERE, 'shell', 'style.css')),
  CHAPTERS: chapters.map((c) => `<template id="chapter-${c.id}">${c.html.replace(/\{\{(\w+)\}\}/g, (_, k) => totals[k])}</template>`).join('\n'),
  DATA: JSON.stringify(data).replaceAll('<', '\\u003c'),
  SCRIPT: read(HERE, 'shell', 'app.js'),
};
const page = read(HERE, 'shell', 'page.html').replace(/\{\{(\w+)\}\}/g, (_, k) => parts[k]);
const out = join(HERE, 'index.html');
if (flag('--check')) {
  if (!existsSync(out) || read(out) !== page) stop('index.html is out of date.', ['Build it again.']);
} else {
  if (flag('--accept')) writeFileSync(acceptedFile, `${JSON.stringify(now, null, 1)}\n`);
  writeFileSync(out, page);
}
console.log(`Guide OK: ${totals.FILES} files, ${totals.LINES} lines, ${totals.NOTES} notes, ${totals.TESTS} tests, ${Math.round(page.length / 1024)} KB.`);
