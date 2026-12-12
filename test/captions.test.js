'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { TOUR, tourSeconds, captionsFromStarts, buildDrawtextFilter, buildFfmpegArgs, escapeFilterPath } = require('../scripts/captions');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('demo tour runs between 2:00 and 2:55', () => {
  const s = tourSeconds();
  assert.ok(s >= 120 && s <= 175, `${s} s`);
});

test('every selector in the tour exists in the page', () => {
  for (const step of TOUR) {
    for (const sel of [step.click, step.after, step.scroll, step.fill && step.fill.selector].filter(Boolean)) {
      const id = sel.match(/^#([\w-]+)$/);
      const data = sel.match(/^\[data-sample="(\w+)"\]$/);
      if (id) assert.ok(html.includes(`id="${id[1]}"`), sel);
      else if (data) assert.ok(html.includes(`data-sample="${data[1]}"`), sel);
      else assert.fail(`unsupported selector ${sel}`);
    }
  }
  const shots = TOUR.filter((t) => t.shot).map((t) => t.shot).sort();
  assert.deepEqual(shots, ['docs/01-overview-dark.png', 'docs/02-pretrade-inspector.png', 'docs/03-slippage-rebalance.png', 'docs/04-light-mode.png']);
});

test('captions follow step start times and are free of emoji', () => {
  const caps = captionsFromStarts(TOUR, TOUR.map((_, i) => i * 10), 130);
  assert.equal(caps.length, TOUR.length);
  assert.equal(caps[0].start, 0);
  assert.equal(caps[0].end, 10);
  assert.equal(caps[caps.length - 1].end, 130);
  assert.equal(caps[0].file, 'caption-01.txt');
  for (const c of caps) assert.doesNotMatch(c.text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test('FFmpeg arguments: 1920x1080 H.264, captions from files, capped below 3 minutes', () => {
  const caps = captionsFromStarts(TOUR.slice(0, 2), [0, 5], 9);
  const args = buildFfmpegArgs({ input: 'in.webm', output: 'out.mp4', captions: caps, fontFile: 'C:\\Fonts\\a.ttf', maxSeconds: 175 });
  const vf = args[args.indexOf('-vf') + 1];
  assert.match(vf, /scale=1920:1080/);
  assert.match(vf, /textfile='caption-01\.txt':expansion=none/);
  assert.match(vf, /fontfile='C\\:\/Fonts\/a\.ttf'/);
  assert.match(vf, /enable='between\(t\\,5\.00\\,9\.00\)'/);
  assert.equal(args[args.indexOf('-t') + 1], '175');
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(args[args.indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(args[args.length - 1], 'out.mp4');
  assert.doesNotMatch(buildDrawtextFilter(caps), /fontfile/);
});

test('escapeFilterPath strips quotes and escapes colons', () => {
  assert.equal(escapeFilterPath("D:\\it's\\f.ttf"), 'D\\:/its/f.ttf');
});
