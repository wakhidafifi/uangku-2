// Pure logic: dates, recurring schedules, balances, valuations, summaries and
// formatting. No DOM and no storage here, so Node.js can test all of it.

export const GRAMS_PER_TROY_OUNCE = 31.1034768;

export const ASSET_TYPES = [
  { id: 'tabungan', label: 'Tabungan & Dompet', icon: '🏦' },
  { id: 'emas', label: 'Emas', icon: '🥇' },
  { id: 'saham', label: 'Saham', icon: '📈' },
  { id: 'kripto', label: 'Kripto', icon: '🪙' },
  { id: 'lainnya', label: 'Lainnya', icon: '📦' },
];

export function assetType(id) {
  return ASSET_TYPES.find((t) => t.id === id) ?? ASSET_TYPES[ASSET_TYPES.length - 1];
}

export const DEFAULT_CATEGORIES = {
  expense: [
    'Makan & Minum', 'Transportasi', 'Belanja', 'Tagihan & Utilitas', 'Rumah Tangga',
    'Kesehatan', 'Pendidikan', 'Hiburan', 'Keluarga', 'Sedekah & Zakat', 'Cicilan', 'Biaya Admin Bank', 'Lainnya',
  ],
  income: ['Gaji', 'Bonus', 'Usaha', 'Investasi', 'Hadiah', 'Lainnya'],
};

export const MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

// ---------- dates (always local calendar dates as 'YYYY-MM-DD') ----------

const pad = (n) => String(n).padStart(2, '0');

export function toISODate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function todayISO(now = new Date()) {
  return toISODate(now);
}

export function ymOf(iso) {
  return iso.slice(0, 7);
}

export function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

export function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function clampDate(y, m, day) {
  return `${y}-${pad(m)}-${pad(Math.min(day, daysInMonth(y, m)))}`;
}

export function isISODate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && addDays(s, 0) === s;
}

// ---------- recurring schedules ----------
// rule: { freq: 'monthly' | 'yearly', day: 1..31, month: 1..12 (yearly),
//         startDate, endDate?, active, lastGenerated? }
// A day past the month's end falls on its last day (31 -> 28 Feb).

export function occurrences(rule, afterISO, untilISO, limit = 240) {
  const start = rule.startDate;
  const end = rule.endDate && rule.endDate < untilISO ? rule.endDate : untilISO;
  if (!isISODate(start) || start > end) return [];
  const yearly = rule.freq === 'yearly';
  const step = yearly ? 12 : 1;
  let [y, m] = start.split('-').map(Number);
  if (yearly) m = rule.month;
  const out = [];
  while (out.length < limit) {
    const d = clampDate(y, m, rule.day);
    if (d > end) break;
    if (d >= start && (!afterISO || d > afterISO)) out.push(d);
    m += step;
    while (m > 12) { m -= 12; y += 1; }
  }
  return out;
}

export function nextOccurrence(rule, afterISO) {
  return occurrences(rule, afterISO, '9999-12-31', 1)[0] ?? null;
}

// The dates a rule still has to record, up to and including today.
export function dueOccurrences(rule, today) {
  if (!rule.active) return [];
  return occurrences(rule, rule.lastGenerated ?? null, today);
}

export function scheduleText(rule) {
  if (rule.freq === 'yearly') return `Setiap ${rule.day} ${MONTHS[rule.month - 1]}`;
  return `Setiap tanggal ${rule.day}${rule.day > 28 ? ' (atau akhir bulan)' : ''}`;
}

// ---------- monthly admin fee of a savings account ----------

export const ADMIN_CATEGORY = 'Biaya Admin Bank';

// The recurring rule that takes a savings account's monthly admin fee, or
// null for no fee. It is an ordinary rule (feeFor marks whose fee it is), so
// it shows under Rutin and moves the balance like any other.
// A new fee starts tomorrow: the balance just typed already reflects what the
// bank has taken so far. Moving the day never takes a second fee in a month
// that already had one.
export function adminFeeRule(asset, fee, day, existing, today, id, now) {
  if (!(fee > 0)) return null;
  let startDate = existing?.startDate ?? addDays(today, 1);
  if (existing && existing.day !== day && existing.lastGenerated) {
    const nextMonth = `${addMonths(ymOf(existing.lastGenerated), 1)}-01`;
    if (nextMonth > startDate) startDate = nextMonth;
  }
  return {
    ...(existing ?? { id, createdAt: now, lastGenerated: null, active: true, endDate: null }),
    kind: 'expense',
    name: `Admin ${asset.name}`,
    amount: fee,
    category: existing?.category ?? ADMIN_CATEGORY,
    freq: 'monthly',
    day,
    month: 1,
    startDate,
    assetId: asset.id,
    feeFor: asset.id,
    updatedAt: now,
  };
}

// ---------- savings goals ----------
// goal: { id, name, icon, target, targetDate, startDate, done,
//         sources: [{ assetId, mode: 'kantong' | 'rekening' }],
//         entries: [{ id, date, amount, note, auto, assetId }],
//         auto?: { assetId, amount, day, startDate, lastGenerated, active } }
// A goal saves in one or more places at once. A kantong is money earmarked
// inside a savings account: the goal's entries for that account add up to
// what it holds, and the account's balance must cover all its kantong. A
// rekening is a whole asset given to the goal (a savings account's balance,
// or the value of gold, shares or coins): all of it counts.

export const GOAL_PRESETS = [
  { icon: '💍', name: 'Menikah' },
  { icon: '🏠', name: 'DP Rumah' },
  { icon: '🚗', name: 'Mobil' },
  { icon: '🏍️', name: 'Motor' },
  { icon: '🕋', name: 'Umrah' },
  { icon: '🎓', name: 'Pendidikan' },
  { icon: '✈️', name: 'Liburan' },
  { icon: '🛟', name: 'Dana Darurat' },
  { icon: '📱', name: 'Gadget' },
  { icon: '🎯', name: '' },
];

// Goals saved before 1.7 had one place: { mode, assetId }.
export function migrateGoal(g) {
  if (Array.isArray(g.sources)) return g;
  const { mode, assetId, ...rest } = g;
  return {
    ...rest,
    sources: assetId ? [{ assetId, mode: mode === 'rekening' ? 'rekening' : 'kantong' }] : [],
    entries: (g.entries ?? []).map((e) => ({ ...e, assetId: e.assetId ?? assetId })),
    auto: g.auto ? { ...g.auto, assetId: g.auto.assetId ?? assetId } : null,
  };
}

export const kantongSources = (goal) => goal.sources.filter((s) => s.mode === 'kantong');

export function kantongHeld(goal, assetId) {
  return (goal.entries ?? []).filter((e) => e.assetId === assetId).reduce((s, e) => s + e.amount, 0);
}

const monthIndex = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;

// 'YYYY-MM' -> the last day of that month.
export function endOfMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return clampDate(y, m, 31);
}

const balanceOnly = (a) => a.balance || 0;

// What each place holds for the goal. valueOf(asset) is what a rekening is
// worth: a balance, or gold, shares and coins at today's price.
export function goalParts(goal, assets, valueOf = balanceOnly) {
  return goal.sources.map((s) => {
    const asset = assets.find((a) => a.id === s.assetId) ?? null;
    const amount = s.mode === 'rekening' ? (asset ? Math.max(0, valueOf(asset)) : 0) : kantongHeld(goal, s.assetId);
    return { ...s, asset, amount };
  });
}

export function goalSaved(goal, assets, valueOf = balanceOnly) {
  return goalParts(goal, assets, valueOf).reduce((s, p) => s + p.amount, 0);
}

// Monthly deposits still possible before the target month ends (at least 1 while it has not passed).
export function monthsLeft(today, targetDate) {
  if (targetDate < today) return 0;
  return Math.max(1, monthIndex(targetDate) - monthIndex(today));
}

const dayNumber = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};
const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);

export function goalPlan(goal, assets, today, valueOf = balanceOnly) {
  const saved = goalSaved(goal, assets, valueOf);
  const remaining = Math.max(0, goal.target - saved);
  const pct = goal.target > 0 ? Math.min(1, saved / goal.target) : 0;
  const left = monthsLeft(today, goal.targetDate);
  const perMonth = remaining && left ? Math.ceil(remaining / left / 1000) * 1000 : 0;
  // Where a steady saver would be today, counting from the day the goal was set.
  const span = daysBetween(goal.startDate, goal.targetDate);
  const elapsed = Math.min(Math.max(daysBetween(goal.startDate, today), 0), Math.max(span, 0));
  const expected = span > 0 ? Math.round(goal.target * (elapsed / span)) : goal.target;
  let status;
  if (saved >= goal.target) status = 'achieved';
  else if (goal.targetDate < today) status = 'overdue';
  else if (saved + goal.target * 0.01 >= expected) status = 'ontrack';
  else status = 'behind';
  return { saved, remaining, pct, monthsLeft: left, perMonth, expected, behindBy: Math.max(0, expected - saved), status };
}

// What the open goals hold as kantong inside one savings account.
export function kantongTotal(assetId, goals, exceptGoalId = null) {
  return goals
    .filter((g) => !g.done && g.id !== exceptGoalId && g.sources.some((s) => s.mode === 'kantong' && s.assetId === assetId))
    .reduce((s, g) => s + kantongHeld(g, assetId), 0);
}

export function freeBalance(asset, goals, exceptGoalId = null) {
  return (asset?.balance ?? 0) - kantongTotal(asset?.id, goals, exceptGoalId);
}

// Auto deposit settings: a new one starts tomorrow, and moving its day never
// deposits twice in a month that already had one (as with the admin fee).
export function goalAutoSettings(old, amount, day, today, assetId) {
  if (!(amount > 0)) return null;
  let startDate = old?.startDate ?? addDays(today, 1);
  if (old && old.day !== day && old.lastGenerated) {
    const nextMonth = `${addMonths(ymOf(old.lastGenerated), 1)}-01`;
    if (nextMonth > startDate) startDate = nextMonth;
  }
  return { assetId, amount, day, startDate, lastGenerated: old?.lastGenerated ?? null, active: old?.active ?? true };
}

// Records a goal's due auto deposits into its kantong, each capped by what the
// goal still needs and by the account's free balance. Returns the updated goal
// and how many deposits were recorded or cut short.
export function applyGoalAuto(goal, assets, goals, today, newId, valueOf = balanceOnly) {
  const a = goal.auto;
  const none = { goal, added: 0, short: 0 };
  if (goal.done || !a?.active || !(a.amount > 0)) return none;
  if (!goal.sources.some((s) => s.mode === 'kantong' && s.assetId === a.assetId)) return none;
  const due = occurrences({ freq: 'monthly', day: a.day, startDate: a.startDate }, a.lastGenerated, today);
  if (!due.length) return none;
  const asset = assets.find((x) => x.id === a.assetId);
  const entries = [...(goal.entries ?? [])];
  let added = 0;
  let short = 0;
  for (const date of due) {
    const g = { ...goal, entries };
    const need = goal.target - goalSaved(g, assets, valueOf);
    const free = asset ? freeBalance(asset, goals.map((x) => (x.id === goal.id ? g : x))) : 0;
    const amount = Math.min(a.amount, need, free);
    if (need <= 0) break;
    if (amount < a.amount) short += 1;
    if (amount > 0) {
      entries.push({ id: newId(), date, amount, note: 'Setoran otomatis', auto: true, assetId: a.assetId });
      added += 1;
    }
  }
  return { goal: { ...goal, entries, auto: { ...a, lastGenerated: due[due.length - 1] } }, added, short };
}

// The average money left over per month across the last n whole months that
// have any transactions, or null without history.
export function avgMonthlySurplus(transactions, today, n = 3) {
  const current = ymOf(today);
  const months = allMonths(transactions).filter((m) => m < current).slice(-n);
  if (!months.length) return null;
  return months.reduce((s, m) => s + monthSummary(transactions, m).net, 0) / months.length;
}

// ---------- transactions and balances ----------
// tx: { id, kind: 'income' | 'expense', amount, category, date, note, assetId }
//  or { id, kind: 'transfer', amount, fee, date, note, fromId, toId, tradeId? }
// A transfer moves money between the user's own places: amount arrives at
// toId, and the source also pays the fee. Only the fee is spending.

export function txDeltas(tx) {
  const out = {};
  const add = (id, d) => { if (id && d) out[id] = (out[id] ?? 0) + d; };
  if (tx.kind === 'transfer') {
    add(tx.fromId, -(tx.amount + (tx.fee || 0)));
    add(tx.toId, tx.amount);
  } else {
    add(tx.assetId, tx.kind === 'income' ? tx.amount : -tx.amount);
  }
  return out;
}

// What a transaction does to the month's money: income adds, spending takes,
// a transfer takes only its fee.
export function txEffect(tx) {
  if (tx.kind === 'transfer') return -(tx.fee || 0);
  return tx.kind === 'income' ? tx.amount : -tx.amount;
}

// How saving newTx in place of oldTx changes the balances of the places it
// names: { assetId: delta }. Either side may be null (create / delete).
export function balanceChanges(oldTx, newTx) {
  const out = {};
  for (const [k, v] of Object.entries(oldTx ? txDeltas(oldTx) : {})) out[k] = (out[k] ?? 0) - v;
  for (const [k, v] of Object.entries(newTx ? txDeltas(newTx) : {})) out[k] = (out[k] ?? 0) + v;
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}

// ---------- gold, shares and coins: bought and sold over time ----------
// asset.trades: [{ id, date, kind: 'buy' | 'sell', qty, price, total, note, txId }]
// qty is in the asset's unit (grams, lots, coins), price per gram, per share
// or per coin, total the Rupiah paid or received (null when not known).

export const HOLDING_TYPES = ['emas', 'saham', 'kripto'];
export const isHolding = (a) => HOLDING_TYPES.includes(typeof a === 'string' ? a : a?.type);
export const UNITS = {
  emas: { qty: 'gram', price: 'gram', mult: 1, frac: 4 },
  saham: { qty: 'lot', price: 'lembar', mult: 100, frac: 0 },
  kripto: { qty: 'koin', price: 'koin', mult: 1, frac: 8 },
};
export const unitMult = (type) => UNITS[type]?.mult ?? 1;
const round8 = (n) => Math.round(n * 1e8) / 1e8;

// Holdings saved before 1.7 had a quantity and a cost: they become one purchase.
export function migrateHolding(a) {
  if (!isHolding(a) || Array.isArray(a.trades)) return a;
  const qty = a.type === 'emas' ? a.grams : a.type === 'saham' ? a.lots : a.amount;
  const m = unitMult(a.type);
  let total = null;
  if (a.type === 'saham') total = a.avgPrice > 0 && qty > 0 ? Math.round(a.avgPrice * qty * m) : null;
  else if (a.cost > 0) total = a.cost;
  const { grams, lots, amount, cost, avgPrice, ...rest } = a;
  const trades = qty > 0 ? [{
    id: `${a.id}-awal`, date: toISODate(new Date(a.createdAt ?? Date.now())), kind: 'buy', qty,
    price: total != null ? total / (qty * m) : null, total, note: 'Saldo awal', txId: null,
  }] : [];
  return { ...rest, trades };
}

export function sortTrades(trades) {
  return [...trades].sort((a, b) => a.date.localeCompare(b.date) || (a.kind === b.kind ? 0 : a.kind === 'buy' ? -1 : 1) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

// Walks the trades in date order: what is held, what it cost (average cost:
// a sale takes its share of the cost along), the profit taken by sales, and
// whether a sale ever sold more than was held.
export function holding(a) {
  const trades = Array.isArray(a.trades) ? a.trades : migrateHolding({ id: 'x', ...a }).trades ?? [];
  const m = unitMult(a.type);
  let qty = 0;
  let cost = 0;
  let known = true;
  let realized = 0;
  let short = false;
  for (const t of sortTrades(trades)) {
    if (t.kind === 'buy') {
      qty = round8(qty + t.qty);
      if (t.total == null) known = false; else cost += t.total;
    } else {
      if (t.qty > qty + 1e-9) short = true;
      const part = Math.min(t.qty, qty);
      const avg = qty > 0 ? cost / qty : 0;
      if (known && t.total != null) realized += t.total - avg * part;
      cost -= avg * part;
      qty = round8(qty - part);
    }
    if (qty <= 0) { qty = 0; cost = 0; known = true; }
  }
  return { qty, cost: known ? cost : null, avgPrice: known && qty > 0 ? cost / (qty * m) : null, realized, short, count: trades.length };
}

// Two of quantity, unit price and total are enough: the third follows.
// Shares come in whole lots. Returns null when it cannot be worked out.
export function solveTrade(type, qty, price, total) {
  const m = unitMult(type);
  const ok = (n) => Number.isFinite(n) && n > 0;
  if (ok(qty) && ok(price) && ok(total)) return { qty, price, total };
  if (ok(qty) && ok(price)) return { qty, price, total: Math.round(qty * m * price) };
  if (ok(qty) && ok(total)) return { qty, price: total / (qty * m), total };
  if (ok(price) && ok(total)) {
    const raw = total / (m * price);
    if (type === 'saham' && Math.abs(raw - Math.round(raw)) > 1e-9) return null;
    const q = Number(raw.toFixed(UNITS[type]?.frac ?? 8));
    if (!(q > 0)) return null;
    return { qty: q, price, total };
  }
  return null;
}

// ---------- valuation ----------
// prices: { gold: { idrPerOz, at }, crypto: { [coinId]: { idr, at } }, fetchedAt }

export function goldPerGram(asset, prices, premiumPct = 0) {
  if (asset.priceMode === 'manual' && asset.manualPrice > 0) return asset.manualPrice;
  const oz = prices?.gold?.idrPerOz;
  if (oz > 0) return (oz / GRAMS_PER_TROY_OUNCE) * (1 + (premiumPct || 0) / 100);
  return asset.manualPrice || 0;
}

export function unitPrice(asset, prices, premiumPct = 0) {
  switch (asset.type) {
    case 'emas': return goldPerGram(asset, prices, premiumPct);
    case 'saham': return asset.price || holding(asset).avgPrice || 0;
    case 'kripto': return prices?.crypto?.[asset.coinId]?.idr ?? asset.lastPrice ?? 0;
    default: return null;
  }
}

// Grams, shares (not lots) or coins held.
export function quantity(asset) {
  return isHolding(asset) ? holding(asset).qty * unitMult(asset.type) : null;
}

export function assetValue(asset, prices, premiumPct = 0) {
  if (asset.type === 'tabungan') return asset.balance || 0;
  if (isHolding(asset)) return quantity(asset) * unitPrice(asset, prices, premiumPct);
  return asset.value || 0;
}

// What the holding still held cost, when known.
export function assetCost(asset) {
  if (!isHolding(asset)) return null;
  const h = holding(asset);
  return h.qty > 0 && h.cost != null && h.cost > 0 ? h.cost : null;
}

export function netWorth(assets, prices, premiumPct = 0) {
  let total = 0;
  const sums = new Map();
  for (const a of assets) {
    const v = assetValue(a, prices, premiumPct);
    total += v;
    sums.set(a.type, (sums.get(a.type) ?? 0) + v);
  }
  const byType = ASSET_TYPES.filter((t) => sums.has(t.id)).map((t) => ({ type: t.id, label: t.label, value: sums.get(t.id) }));
  return { total, byType };
}

// ---------- summaries ----------
// Transfers are not income or spending; their fees are spending.

export function monthSummary(transactions, ym) {
  let income = 0;
  let expense = 0;
  const cats = new Map();
  const spend = (category, amount) => {
    expense += amount;
    cats.set(category, (cats.get(category) ?? 0) + amount);
  };
  for (const t of transactions) {
    if (!t.date.startsWith(ym)) continue;
    if (t.kind === 'income') income += t.amount;
    else if (t.kind === 'transfer') { if (t.fee > 0) spend(ADMIN_CATEGORY, t.fee); }
    else spend(t.category, t.amount);
  }
  const byCategory = [...cats].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  return { income, expense, net: income - expense, byCategory };
}

// The greeting over the month's money, with a cat that smiles while plenty is
// left and panics as spending nears income.
export function moneyMood(income, expense, name = '') {
  const who = name ? `uang ${name}` : 'uangku';
  const Who = who[0].toUpperCase() + who.slice(1);
  const net = income - expense;
  if (!income && !expense) return { level: 'empty', cat: '🐱', title: `${Who} bulan ini`, sub: 'Belum ada catatan. Yuk mulai catat pemasukan dan pengeluaran!' };
  if (net < 0) return { level: 'minus', cat: '😿', title: `Yah, ${who} sudah minus`, sub: 'Pengeluaran sudah melebihi pemasukan. Rem dulu belanjanya, ya.' };
  const left = income ? net / income : 0;
  if (left < 0.25) return { level: 'low', cat: '🙀', title: `Awas, ${who} tinggal`, sub: 'Pengeluaran hampir menyamai pemasukan. Hemat dulu sampai gajian!' };
  if (left < 0.5) return { level: 'ok', cat: '😺', title: `${Who} tersisa`, sub: 'Masih aman. Tetap bijak belanja, ya.' };
  return { level: 'good', cat: '😸', title: `Asyik, ${who} masih tersisa`, sub: 'Mantap, pengeluaran masih terkendali!' };
}

export function monthlySeries(transactions, endYm, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const ym = addMonths(endYm, -i);
    const s = monthSummary(transactions, ym);
    out.push({ ym, income: s.income, expense: s.expense });
  }
  return out;
}

// Where the money went over the `months` months ending at endYm: each
// category's total, its share, and the same-length period just before it.
// The largest single expenses come too. A transfer's fee counts as spending.
export function spendBreakdown(transactions, endYm, months = 1) {
  const startYm = addMonths(endYm, -(months - 1));
  const prevStart = addMonths(startYm, -months);
  const prevEnd = addMonths(startYm, -1);
  const cur = new Map();
  const prev = new Map();
  const items = [];
  let total = 0;
  let prevTotal = 0;
  const add = (map, cat, amt) => map.set(cat, (map.get(cat) ?? 0) + amt);
  for (const t of transactions) {
    let cat; let amt;
    if (t.kind === 'expense') { cat = t.category; amt = t.amount; }
    else if (t.kind === 'transfer' && t.fee > 0) { cat = ADMIN_CATEGORY; amt = t.fee; }
    else continue;
    const ym = ymOf(t.date);
    if (ym >= startYm && ym <= endYm) {
      total += amt; add(cur, cat, amt);
      if (t.kind === 'expense') items.push(t);
    } else if (ym >= prevStart && ym <= prevEnd) {
      prevTotal += amt; add(prev, cat, amt);
    }
  }
  const byCategory = [...cur].map(([category, amount]) => ({
    category, amount, share: total ? amount / total : 0, prev: prev.get(category) ?? 0,
  })).sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category));
  const largest = items.sort((a, b) => b.amount - a.amount || b.date.localeCompare(a.date)).slice(0, 5);
  return { startYm, endYm, months, total, prevTotal, byCategory, largest };
}

// One category's spending per month, for its trend.
export function categorySeries(transactions, category, endYm, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const ym = addMonths(endYm, -i);
    const c = monthSummary(transactions, ym).byCategory.find((x) => x.category === category);
    out.push({ ym, value: c ? c.amount : 0 });
  }
  return out;
}

// "naik 12%" / "turun 8%" against an earlier amount; null when there is none.
export function changeVs(now, before) {
  if (!before) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return { pct, dir: pct > 0 ? 'up' : pct < 0 ? 'down' : 'same' };
}

export function allMonths(transactions) {
  return [...new Set(transactions.map((t) => ymOf(t.date)))].sort();
}

// ---------- parsing user input ----------

// Rupiah amounts: whole numbers; dots and other separators are ignored.
export function parseMoney(str) {
  const digits = String(str ?? '').replace(/\D/g, '');
  return digits ? Number(digits) : NaN;
}

// Quantities (grams, coins, lots): "1,5", "1.5" and "1.234,5" all work.
export function parseQty(str) {
  let s = String(str ?? '').trim().replace(/\s/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d*\.?\d+$/.test(s) && !/^\d+\.$/.test(s)) return NaN;
  return Number(s);
}

// ---------- formatting ----------

// "Rp 1.234.567" -> "Rp •••••" for the hidden-amounts mode. A sign stays: it tells
// income from expense in a list without telling how much.
export function maskAmounts(text) {
  return String(text).replace(/([+\-−]?)Rp\s?\d[\d.]*(?:,\d+)?/g, '$1Rp •••••');
}

const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const idrCompact = new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 });

export function fmtIDR(n) {
  return idr.format(Math.round(n || 0)).replace(/\u00a0/g, ' ');
}

export function fmtCompact(n) {
  return idrCompact.format(n || 0).replace(/\u00a0/g, ' ');
}

export function fmtSignedIDR(n) {
  if (!n) return fmtIDR(0);
  return (n > 0 ? '+' : '−') + fmtIDR(Math.abs(n));
}

export function fmtQty(n, maxFrac = 8) {
  return new Intl.NumberFormat('id-ID', { maximumFractionDigits: maxFrac }).format(n || 0);
}

export function fmtMoneyInput(n) {
  return Number.isFinite(n) && n !== '' ? new Intl.NumberFormat('id-ID').format(n) : '';
}

export function fmtDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

export function fmtDateShort(iso) {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]}`;
}

export function fmtMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

export function fmtMonthShort(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS_SHORT[m - 1]} ${String(y).slice(2)}`;
}

export function fmtAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}
