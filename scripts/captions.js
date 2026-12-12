'use strict';
/*
 * Caption and FFmpeg helpers for scripts/record-demo.js. Pure functions so they can be unit tested
 * without a browser. Captions are burned in with the FFmpeg drawtext filter.
 */
const fs = require('node:fs');

// The demo tour. Each step has a caption and what the recorder does. Durations are in seconds.
const TOUR = [
  { id: 'intro', seconds: 8, caption: 'Solana Risk Lens v2: read-only portfolio risk terminal. No wallet connection, no signing.' },
  { id: 'balanced', seconds: 14, caption: 'Sample wallet: Balanced DeFi Trader. Paper value vs realizable exit value (estimate).', click: '[data-sample="balanced"]', shot: 'docs/01-overview-dark.png' },
  { id: 'policy', seconds: 14, caption: 'Treasury and Trader Risk Policy: edit a limit and every rule is re-evaluated in the browser.', fill: { selector: '#pMaxW', value: '25' } },
  { id: 'sol', seconds: 10, caption: 'SOL 7-day trend from CoinGecko market_chart, tiers and Portfolio SOL-Beta Multiplier.', scroll: '#spark' },
  { id: 'degen', seconds: 12, caption: 'Over-Concentrated Memecoin Degen: four policy breaches and a 14% single-exit haircut.', click: '[data-sample="degen"]' },
  { id: 'positions', seconds: 14, caption: 'Positions and Slippage Haircut: constant-product exit model with TWAP slices under 1% impact.', click: '#tab-positions' },
  { id: 'stress', seconds: 16, caption: 'Stress Test and Actionable Rebalance Plan: exact USD and units to sell, then every rule passes.', click: '#tab-stress', shot: 'docs/03-slippage-rebalance.png' },
  { id: 'inspector', seconds: 18, caption: 'Pre-Trade Inspector: Token-2022 transfer fee, permanent delegate and authorities give HIGH RISK.', click: '#tab-inspector', inspect: 'RUGTAX', shot: 'docs/02-pretrade-inspector.png' },
  { id: 'deepx', seconds: 12, caption: 'A liquid mint with renounced mint and freeze authority passes the pre-trade check.', inspect: 'DEEPX' },
  { id: 'light', seconds: 12, caption: 'Light Report theme for printing and sharing. Exports carry the CoinGecko attribution.', click: '#themeToggle' },
  { id: 'dao', seconds: 14, caption: 'DAO Treasury: haircut cap breaches on large JTO and PYTH positions, with a TWAP exit plan.', click: '[data-sample="dao"]', after: '#tab-overview', shot: 'docs/04-light-mode.png' },
  { id: 'outro', seconds: 6, caption: 'Data provided by CoinGecko. Model outputs are estimates, not financial advice.' },
];

function tourSeconds(tour = TOUR) {
  return tour.reduce((s, t) => s + t.seconds, 0);
}

/**
 * Escapes a path for a single-quoted drawtext option value. Caption text itself is read from files
 * (textfile=) with expansion=none, so no caption needs escaping.
 */
function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/'/g, '').replace(/:/g, '\\:');
}

/**
 * Captions with start and end times from step start times (seconds from the video start).
 * file is the caption text file name used by drawtext (relative to the FFmpeg working directory).
 */
function captionsFromStarts(steps, starts, totalSeconds) {
  return steps.map((s, i) => ({
    start: Math.max(0, starts[i]),
    end: i + 1 < starts.length ? starts[i + 1] : totalSeconds,
    text: s.caption,
    file: `caption-${String(i + 1).padStart(2, '0')}.txt`,
  }));
}

/** One drawtext filter per caption, chained with commas, drawn in a bar at the bottom. */
function buildDrawtextFilter(captions, { fontFile, fontSize = 34, width = 1920, height = 1080 } = {}) {
  const font = fontFile ? `fontfile='${escapeFilterPath(fontFile)}':` : '';
  const parts = [`scale=${width}:${height}:force_original_aspect_ratio=decrease`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x0B0F19`];
  for (const c of captions) {
    const en = `between(t\\,${c.start.toFixed(2)}\\,${c.end.toFixed(2)})`;
    parts.push(`drawbox=x=0:y=ih-110:w=iw:h=110:color=0x0B0F19@0.88:t=fill:enable='${en}'`);
    parts.push(`drawtext=${font}textfile='${escapeFilterPath(c.file)}':expansion=none:fontcolor=0xF8FAFC:fontsize=${fontSize}:x=(w-text_w)/2:y=h-72:enable='${en}'`);
  }
  return parts.join(',');
}

/** FFmpeg arguments: input video, burned captions, H.264 MP4, capped under 3 minutes. */
function buildFfmpegArgs({ input, output, captions, fontFile, maxSeconds = 175 }) {
  return [
    '-y', '-i', input,
    '-vf', buildDrawtextFilter(captions, { fontFile }),
    '-t', String(maxSeconds),
    '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an',
    output,
  ];
}

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/Library/Fonts/Arial.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  'C:/Windows/Fonts/arial.ttf',
];
function findFont() {
  return FONT_CANDIDATES.find((f) => fs.existsSync(f)) || null;
}

module.exports = { TOUR, tourSeconds, escapeFilterPath, captionsFromStarts, buildDrawtextFilter, buildFfmpegArgs, findFont };
