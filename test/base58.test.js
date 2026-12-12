'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeBase58, isSolanaAddress } = require('../lib/base58');
const sources = require('../lib/sources');
const inspector = require('../lib/inspector');

const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

test('program IDs are the canonical 32-byte public keys', () => {
  assert.equal(sources.TOKEN_PROGRAM, SPL_TOKEN);
  assert.equal(inspector.TOKEN_PROGRAM, SPL_TOKEN);
  assert.equal(sources.TOKEN_2022_PROGRAM, TOKEN_2022);
  assert.equal(decodeBase58(SPL_TOKEN).length, 32);
  assert.equal(decodeBase58(TOKEN_2022).length, 32);
  assert.equal(isSolanaAddress(SPL_TOKEN), true);
});

test('the v1 Token program constant is rejected because it decodes to 33 bytes', () => {
  const v1 = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9AH9i8ZaRjDBR';
  assert.equal(decodeBase58(v1).length, 33);
  assert.equal(isSolanaAddress(v1), false);
});

test('base58 decoding handles leading ones and rejects invalid characters', () => {
  assert.deepEqual([...decodeBase58('11111111111111111111111111111111')], new Array(32).fill(0));
  assert.equal(decodeBase58('0OIl'), null);
  assert.equal(decodeBase58(''), null);
  assert.equal(isSolanaAddress('So11111111111111111111111111111111111111112'), true);
});

test('isSolanaAddress accepts real keys and rejects malformed input', () => {
  for (const a of [
    'vines1vzrYbzLMRdu58ou5XTby4qAqVRLmqo36NKPTg',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
    'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  ]) assert.equal(isSolanaAddress(a), true, a);
  for (const a of ['0xabc', 'ThinMint1111111111111111111111111111111111', 'a'.repeat(45), null, 42, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1O']) {
    assert.equal(isSolanaAddress(a), false, String(a));
  }
});
