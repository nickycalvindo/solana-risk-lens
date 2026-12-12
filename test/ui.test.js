'use strict';
// Static checks on the browser files: no external assets, required UI parts, theme and attribution.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const html = read('index.html');
const css = read('style.css');
const js = read('app.js');

test('hidden attribute always wins over component display rules', () => {
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
});

test('dark terminal palette is the default and light report palette exists', () => {
  for (const c of ['#0B0F19', '#111827', '#1E293B', '#F8FAFC', '#94A3B8', '#38BDF8', '#2563EB', '#10B981', '#F59E0B', '#EF4444']) assert.ok(css.includes(c), c);
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.match(css, /html\[data-theme="light"\]/);
  assert.match(css, /tabular-nums/);
  assert.doesNotMatch(css, /gradient\(/);
});

test('four tabs, three sample wallets and the inspector exist', () => {
  assert.equal((html.match(/role="tab"/g) || []).length, 4);
  for (const t of ['Overview &amp; Risk Guardrails', 'Positions &amp; Slippage Haircut', 'Pre-Trade Mint &amp; Pool Inspector', 'Stress Test &amp; Rebalance Plan']) assert.ok(html.includes(t), t);
  for (const s of ['balanced', 'degen', 'dao']) assert.ok(html.includes(`data-sample="${s}"`), s);
  for (const label of ['Balanced DeFi Trader', 'Over-Concentrated Memecoin Degen', 'DAO Treasury', 'Treasury &amp; Trader Risk Policy', 'Actionable Rebalance Plan', 'Pre-Trade Safety Verdict']) assert.ok(html.includes(label), label);
});

test('CoinGecko attribution in header, results, inspector, footer and exports', () => {
  const links = html.match(/<a [^>]*href="https:\/\/www\.coingecko\.com"[^>]*>Data provided by CoinGecko<\/a>/g) || [];
  assert.ok(links.length >= 4, `found ${links.length}`);
  assert.match(js, /ATTRIBUTION_TEXT = 'Data provided by CoinGecko'/);
  assert.match(js, /# \$\{ATTRIBUTION_TEXT\}/); // CSV header
  assert.match(js, /attribution: \{ text: ATTRIBUTION_TEXT, url: ATTRIBUTION_URL \}/); // JSON export
});

test('no external scripts, styles or fonts', () => {
  const srcs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !u.startsWith('https://www.coingecko.com'));
  for (const u of srcs) assert.ok(u.startsWith('/'), u);
  assert.doesNotMatch(css, /@import|url\(http/);
});

test('model outputs are labelled as estimates', () => {
  assert.ok((html.match(/class="est">Estimate</g) || []).length >= 3);
  assert.match(html, /constant-product/);
});

test('UI text is written with DOM text nodes, not innerHTML', () => {
  assert.doesNotMatch(js, /innerHTML/);
});
