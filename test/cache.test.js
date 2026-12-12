'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCache } = require('../lib/cache');

test('cache entries expire after the TTL', () => {
  let t = 0;
  const c = createCache({ ttlMs: 60000, max: 200, now: () => t });
  c.set('a', 1);
  t = 59999;
  assert.equal(c.get('a'), 1);
  t = 60000;
  assert.equal(c.get('a'), undefined);
  assert.equal(c.size, 0);
});

test('cache never grows past its maximum size and drops the oldest entry first', () => {
  const c = createCache({ ttlMs: 60000, max: 200 });
  for (let i = 0; i < 250; i += 1) c.set(`k${i}`, i);
  assert.equal(c.size, 200);
  assert.equal(c.get('k0'), undefined);
  assert.equal(c.get('k49'), undefined);
  assert.equal(c.get('k50'), 50);
  assert.equal(c.get('k249'), 249);
});
