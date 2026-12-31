import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../js/logic.js';

const buy = (date, qty, price, total = qty * price) => ({ id: `b${date}${qty}`, date, kind: 'buy', qty, price, total });
const sell = (date, qty, price, total = qty * price) => ({ id: `s${date}${qty}`, date, kind: 'sell', qty, price, total });

test('buying more gold moves the average price', () => {
  const emas = { type: 'emas', trades: [buy('2026-01-10', 10, 1_000_000), buy('2026-06-10', 5, 1_300_000)] };
  const h = L.holding(emas);
  assert.equal(h.qty, 15);
  assert.equal(h.cost, 16_500_000);
  assert.equal(h.avgPrice, 1_100_000);
  // Today's price, typed by hand, gives the real value and the gain.
  const priced = { ...emas, priceMode: 'manual', manualPrice: 1_400_000 };
  assert.equal(L.assetValue(priced, null), 21_000_000);
  assert.equal(L.assetCost(priced), 16_500_000);
});

test('a sale takes its share of the cost at the average and books the profit', () => {
  const h = L.holding({ type: 'emas', trades: [buy('2026-01-10', 10, 1_000_000), buy('2026-02-10', 10, 1_200_000), sell('2026-03-10', 5, 1_500_000)] });
  assert.equal(h.qty, 15);
  assert.equal(h.cost, 16_500_000, '22 million less 5 grams at the 1.1 million average');
  assert.equal(h.avgPrice, 1_100_000, 'a sale leaves the average as it was');
  assert.equal(h.realized, 2_000_000);
  assert.equal(h.short, false);
  const over = L.holding({ type: 'emas', trades: [buy('2026-01-10', 1, 1), sell('2026-01-11', 2, 1)] });
  assert.equal(over.short, true);
  assert.equal(over.qty, 0);
});

test('trades count in date order, buys before sales on the same day', () => {
  const h = L.holding({ type: 'kripto', trades: [sell('2026-01-10', 1, 100), buy('2026-01-10', 2, 50)] });
  assert.equal(h.short, false);
  assert.equal(h.qty, 1);
});

test('shares: quantity in lots, price per share', () => {
  const bbca = { type: 'saham', price: 9_000, trades: [buy('2026-01-10', 2, 8_000, 1_600_000), buy('2026-02-10', 2, 10_000, 2_000_000)] };
  const h = L.holding(bbca);
  assert.equal(h.qty, 4);
  assert.equal(h.avgPrice, 9_000);
  assert.equal(L.quantity(bbca), 400);
  assert.equal(L.assetValue(bbca, null), 3_600_000);
  assert.equal(L.unitPrice({ ...bbca, price: null }, null), 9_000, 'without a last price, the average');
});

test('an unknown purchase price leaves the cost unknown, until everything is sold', () => {
  const t = { type: 'emas', trades: [buy('2026-01-10', 2, null, null)] };
  assert.equal(L.holding(t).cost, null);
  assert.equal(L.assetCost(t), null);
  const after = L.holding({ type: 'emas', trades: [...t.trades, sell('2026-02-01', 2, 1), buy('2026-03-01', 1, 5)] });
  assert.equal(after.cost, 5);
});

test('holdings typed before 1.7 become one purchase with the old cost', () => {
  const old = { id: 'e1', type: 'emas', name: 'Antam', grams: 10, cost: 12_000_000, priceMode: 'auto', createdAt: Date.UTC(2026, 4, 2, 5) };
  const a = L.migrateHolding(old);
  assert.equal(a.trades.length, 1);
  assert.deepEqual([a.trades[0].kind, a.trades[0].qty, a.trades[0].total, a.trades[0].price], ['buy', 10, 12_000_000, 1_200_000]);
  assert.equal('grams' in a, false);
  assert.equal(L.holding(a).avgPrice, 1_200_000);
  const saham = L.migrateHolding({ id: 's', type: 'saham', ticker: 'BBCA', lots: 3, avgPrice: 8_000, price: 9_000 });
  assert.equal(saham.trades[0].total, 2_400_000);
  assert.equal(L.assetValue(saham, null), 2_700_000);
  const unknown = L.migrateHolding({ id: 'k', type: 'kripto', coinId: 'bitcoin', amount: 0.5 });
  assert.equal(unknown.trades[0].total, null);
  const tab = { id: 't', type: 'tabungan', balance: 1 };
  assert.equal(L.migrateHolding(tab), tab);
  assert.equal(L.migrateHolding(a), a, 'already migrated');
});

test('solveTrade: any two of quantity, price and total', () => {
  assert.deepEqual(L.solveTrade('emas', 2, 1_500_000, NaN), { qty: 2, price: 1_500_000, total: 3_000_000 });
  assert.deepEqual(L.solveTrade('emas', 2, NaN, 3_100_000), { qty: 2, price: 1_550_000, total: 3_100_000 });
  assert.deepEqual(L.solveTrade('emas', NaN, 1_600_000, 500_000), { qty: 0.3125, price: 1_600_000, total: 500_000 });
  assert.deepEqual(L.solveTrade('saham', 3, 9_000, NaN), { qty: 3, price: 9_000, total: 2_700_000 });
  assert.deepEqual(L.solveTrade('saham', NaN, 9_000, 2_700_000), { qty: 3, price: 9_000, total: 2_700_000 });
  assert.equal(L.solveTrade('saham', NaN, 9_000, 1_000_000), null, 'shares come in whole lots');
  assert.deepEqual(L.solveTrade('emas', 1, 1_500_000, 1_520_000), { qty: 1, price: 1_500_000, total: 1_520_000 }, 'all three as typed');
  assert.equal(L.solveTrade('emas', 1, NaN, NaN), null);
});

test('a transfer moves balances and only its fee is spending', () => {
  const t = { kind: 'transfer', amount: 1_000_000, fee: 2_500, fromId: 'bsi', toId: 'ovo', date: '2026-12-05' };
  assert.deepEqual(L.txDeltas(t), { bsi: -1_002_500, ovo: 1_000_000 });
  assert.deepEqual(L.balanceChanges(null, t), { bsi: -1_002_500, ovo: 1_000_000 });
  assert.deepEqual(L.balanceChanges(t, null), { bsi: 1_002_500, ovo: -1_000_000 });
  assert.deepEqual(L.balanceChanges(t, { ...t, toId: 'cash' }), { ovo: -1_000_000, cash: 1_000_000 });
  // A change of kind: an expense from BSI becomes a transfer.
  const e = { kind: 'expense', amount: 50_000, assetId: 'bsi', date: '2026-12-05', category: 'Makan & Minum' };
  assert.deepEqual(L.balanceChanges(e, { ...t, fee: 0 }), { bsi: -950_000, ovo: 1_000_000 });
  assert.equal(L.txEffect(t), -2_500);
  const s = L.monthSummary([t, e, { kind: 'income', amount: 9_000_000, date: '2026-12-01', category: 'Gaji' }], '2026-12');
  assert.equal(s.income, 9_000_000);
  assert.equal(s.expense, 52_500);
  assert.deepEqual(s.byCategory, [{ category: 'Makan & Minum', amount: 50_000 }, { category: L.ADMIN_CATEGORY, amount: 2_500 }]);
  assert.equal(L.monthSummary([{ ...t, fee: 0 }], '2026-12').expense, 0);
});

test('the cat smiles while plenty is left and panics near the end', () => {
  assert.equal(L.moneyMood(0, 0, 'Andy').cat, '🐱');
  assert.equal(L.moneyMood(0, 0, 'Andy').title, 'Uang Andy bulan ini');
  assert.equal(L.moneyMood(10_000_000, 2_000_000, 'Andy').cat, '😸');
  assert.equal(L.moneyMood(10_000_000, 2_000_000, 'Andy').title, 'Asyik, uang Andy masih tersisa');
  assert.equal(L.moneyMood(10_000_000, 6_000_000, 'Andy').cat, '😺');
  assert.equal(L.moneyMood(10_000_000, 8_000_000, 'Andy').cat, '🙀');
  assert.equal(L.moneyMood(10_000_000, 10_000_000, 'Andy').level, 'low');
  assert.equal(L.moneyMood(10_000_000, 11_000_000, 'Andy').cat, '😿');
  assert.equal(L.moneyMood(0, 1, '').title, 'Yah, uangku sudah minus');
  assert.equal(L.moneyMood(5, 0, '').title, 'Asyik, uangku masih tersisa');
});
