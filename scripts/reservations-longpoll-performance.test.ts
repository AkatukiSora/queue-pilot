import assert from 'node:assert/strict';
import test from 'node:test';
import { passesWarmP95 } from './reservations-longpoll-performance-criteria.ts';

test('accepts the inclusive 25 percent increase boundary', () => {
  assert.equal(passesWarmP95(100, 125), true);
});

test('accepts an increase of exactly 15 ms when the ratio is over 25 percent', () => {
  assert.equal(passesWarmP95(40, 55), true);
});

test('rejects an increase beyond both allowances', () => {
  assert.equal(passesWarmP95(40, 55.001), false);
});

test('rejects a loaded p95 at the strict 500 ms boundary', () => {
  assert.equal(passesWarmP95(400, 500), false);
});

test('accepts a loaded p95 below 500 ms within the relative allowance', () => {
  assert.equal(passesWarmP95(480, 499), true);
});
