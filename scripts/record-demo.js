#!/usr/bin/env node
'use strict';
/*
 * Records the 1920x1080 demo video and the four README screenshots.
 *
 * Needs a local Chromium through Playwright and FFmpeg on PATH. Nothing here is a project dependency:
 *   npm i --no-save playwright
 *   npx playwright install chromium
 *   npm run demo:record
 *
 * The app runs in sample mode (no API key, no network calls to CoinGecko or Solana), so the recording
 * is reproducible. Output: demo_video.mp4 (about 2:30, captions burned in) and docs/0X-*.png.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createServer } = require('../server');
const { TOUR, tourSeconds, captionsFromStarts, buildFfmpegArgs, findFont } = require('./captions');

const ROOT = path.join(__dirname, '..');
const OUT_VIDEO = path.join(ROOT, process.env.DEMO_OUT || 'demo_video.mp4');
const SIZE = { width: 1920, height: 1080 };

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (e) {
    console.error('Playwright is not installed. Run: npm i --no-save playwright && npx playwright install chromium');
    process.exit(1);
  }
  return null;
}

function hasFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  return r.status === 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runStep(page, step) {
  if (step.click) await page.click(step.click);
  if (step.fill) {
    await page.fill(step.fill.selector, step.fill.value);
    await page.dispatchEvent(step.fill.selector, 'input');
  }
  if (step.scroll) await page.locator(step.scroll).scrollIntoViewIfNeeded();
  if (step.inspect) await page.click(`#sampleMints button:text-is("${step.inspect}")`);
  if (step.after) await page.click(step.after);
  await page.waitForLoadState('networkidle');
}

async function main() {
  const { chromium } = loadPlaywright();
  const ffmpeg = hasFfmpeg();
  if (!ffmpeg) console.warn('FFmpeg not found: the raw WebM will be kept without captions.');

  const server = createServer({ env: {}, fetchImpl: () => Promise.reject(new Error('demo runs offline')) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'srl-demo-'));
  fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });

  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    server.close();
    console.error('Chromium could not start. Run: npx playwright install chromium');
    console.error(String(e.message).split('\n')[0]);
    process.exit(1);
  }
  const context = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 1, recordVideo: { dir: work, size: SIZE }, colorScheme: 'dark' });
  const page = await context.newPage();
  const t0 = Date.now();
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.evaluate(() => { localStorage.setItem('srl-theme', 'dark'); });

  const starts = [];
  for (const step of TOUR) {
    starts.push((Date.now() - t0) / 1000);
    console.log(`step ${step.id}`);
    const stepStart = Date.now();
    await runStep(page, step);
    if (step.shot) {
      await sleep(600);
      await page.screenshot({ path: path.join(ROOT, step.shot) });
      console.log(`  saved ${step.shot}`);
    }
    const left = step.seconds * 1000 - (Date.now() - stepStart);
    if (left > 0) await sleep(left);
  }
  const total = (Date.now() - t0) / 1000;
  const video = page.video();
  await context.close();
  await browser.close();
  server.close();
  const webm = await video.path();

  if (!ffmpeg) {
    const keep = OUT_VIDEO.replace(/\.mp4$/, '.webm');
    fs.copyFileSync(webm, keep);
    console.log(`Saved ${path.relative(ROOT, keep)} (no captions).`);
    return;
  }
  const captions = captionsFromStarts(TOUR, starts, total);
  for (const c of captions) fs.writeFileSync(path.join(work, c.file), c.text);
  const args = buildFfmpegArgs({ input: webm, output: OUT_VIDEO, captions, fontFile: findFont(), maxSeconds: Math.min(175, Math.ceil(total)) });
  const r = spawnSync('ffmpeg', args, { cwd: work, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('FFmpeg failed; the raw recording is at', webm);
    process.exit(1);
  }
  console.log(`Saved ${path.relative(ROOT, OUT_VIDEO)} (${total.toFixed(0)} s, ${tourSeconds()} s planned).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
