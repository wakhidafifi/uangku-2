import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spendBreakdown, categorySeries, changeVs, ADMIN_CATEGORY } from '../js/logic.js';

const tx = [
  { id: 'a', kind: 'expense', category: 'Makan & Minum', amount: 300000, date: '2026-12-03' },
  { id: 'b', kind: 'expense', category: 'Makan & Minum', amount: 200000, date: '2026-12-20' },
  { id: 'c', kind: 'expense', category: 'Transportasi', amount: 400000, date: '2026-12-10' },
  { id: 'd', kind: 'transfer', amount: 1000000, fee: 6500, date: '2026-12-11', fromId: 'x', toId: 'y' },
  { id: 'e', kind: 'income', category: 'Gaji', amount: 5000000, date: '2026-12-01' },
  { id: 'f', kind: 'expense', category: 'Makan & Minum', amount: 250000, date: '2026-11-15' },
  { id: 'g', kind: 'expense', category: 'Hiburan', amount: 100000, date: '2026-10-15' },
];

test('one month: categories ranked, shares, the month before', () => {
  const b = spendBreakdown(tx, '2026-12', 1);
  assert.equal(b.total, 906500);
  assert.equal(b.prevTotal, 250000);
  assert.deepEqual(b.byCategory.map((c) => c.category), ['Makan & Minum', 'Transportasi', ADMIN_CATEGORY]);
  assert.equal(b.byCategory[0].amount, 500000);
  assert.equal(b.byCategory[0].prev, 250000);
  assert.ok(Math.abs(b.byCategory[0].share - 500000 / 906500) < 1e-9);
  assert.deepEqual(b.largest.map((t) => t.id), ['c', 'a', 'b']);
});

test('three months include earlier months; income never counts', () => {
  const b = spendBreakdown(tx, '2026-12', 3);
  assert.equal(b.startYm, '2026-10');
  assert.equal(b.total, 906500 + 250000 + 100000);
  assert.equal(b.prevTotal, 0);
  assert.ok(!b.byCategory.some((c) => c.category === 'Gaji'));
});

test('empty period', () => {
  const b = spendBreakdown(tx, '2026-06', 1);
  assert.equal(b.total, 0);
  assert.deepEqual(b.byCategory, []);
});

test('one category per month', () => {
  assert.deepEqual(categorySeries(tx, 'Makan & Minum', '2026-12', 3).map((s) => s.value), [0, 250000, 500000]);
});

test('change against an earlier amount', () => {
  assert.deepEqual(changeVs(500000, 250000), { pct: 100, dir: 'up' });
  assert.deepEqual(changeVs(75, 100), { pct: -25, dir: 'down' });
  assert.equal(changeVs(100, 0), null);
});
