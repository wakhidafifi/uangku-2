import * as db from './db.js';
import * as L from './logic.js';
import { fetchPrices, searchCoins, POPULAR_COINS } from './prices.js';
import { buildXlsx } from './xlsx.js';
import { barList, rankList, seriesBars, monthlyBars, trendLine, installChartHandlers } from './charts.js';

export const APP_VERSION = '1.7.3';
const PRICE_MAX_AGE = 15 * 60 * 1000;

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const state = {
  assets: [],
  transactions: [],
  recurring: [],
  snapshots: [],
  goals: [],
  settings: {},
  month: L.ymOf(L.todayISO()),
  txFilter: 'all',
  spendMonths: 1,
  txSearch: '',
  pricesBusy: false,
};

const premium = () => Number(state.settings.goldPremium) || 0;
const categories = () => state.settings.categories ?? L.DEFAULT_CATEGORIES;
const assetLabel = (a) => (a.type === 'saham' ? `${a.ticker}${a.name ? ` · ${a.name}` : ''}` : a.name);
const byName = (a, b) => assetLabel(a).localeCompare(assetLabel(b));
const tabungan = () => state.assets.filter((a) => a.type === 'tabungan').sort(byName);
const holdings = () => state.assets.filter(L.isHolding).sort(byName);
const assetOf = (id) => (id ? state.assets.find((a) => a.id === id) ?? null : null);
const assetName = (id) => { const a = assetOf(id); return a ? assetLabel(a) : 'aset terhapus'; };
// What an asset is worth today: what a rekening goal counts.
const valueOf = (a) => L.assetValue(a, state.settings.prices, premium());
const userName = () => String(state.settings.userName ?? '').trim();

// ---------- loading ----------

async function loadAll() {
  const all = Object.fromEntries(await Promise.all(db.STORES.map(async (s) => [s, await db.getAll(s)])));
  Object.assign(state, {
    assets: all.assets, transactions: all.transactions, recurring: all.recurring, goals: all.goals,
    snapshots: all.snapshots.sort((a, b) => a.date.localeCompare(b.date)),
  });
  state.settings = Object.fromEntries(all.settings.map((s) => [s.key, s.value]));
  await migrate();
}

// Goals and holdings saved before 1.7 move to their new shape, once.
async function migrate() {
  const assets = state.assets.map(L.migrateHolding);
  const goals = state.goals.map(L.migrateGoal);
  const changedAssets = assets.filter((a, i) => a !== state.assets[i]);
  const changedGoals = goals.filter((g, i) => g !== state.goals[i]);
  if (changedAssets.length) await db.putMany('assets', changedAssets);
  if (changedGoals.length) await db.putMany('goals', changedGoals);
  Object.assign(state, { assets, goals });
}

async function reloadData() {
  const [assets, transactions, recurring, goals] = await Promise.all(['assets', 'transactions', 'recurring', 'goals'].map((s) => db.getAll(s)));
  Object.assign(state, { assets, transactions, recurring, goals });
  await migrate();
}

async function saveSetting(key, value) {
  await db.setSetting(key, value);
  state.settings[key] = value;
}

// ---------- recurring income and expenses ----------

async function runRecurring() {
  const today = L.todayISO();
  let count = 0;
  for (const rule of state.recurring) {
    const due = L.dueOccurrences(rule, today);
    if (!due.length) continue;
    const txs = due.map((date) => ({
      id: newId(), kind: rule.kind, amount: rule.amount, category: rule.category, date,
      note: rule.name, assetId: rule.assetId || null, recurringId: rule.id, createdAt: Date.now(),
    }));
    await db.recordRecurring({ ...rule, lastGenerated: due[due.length - 1] }, txs);
    count += txs.length;
  }
  if (count) {
    await reloadData();
    toast(`${count} transaksi rutin dicatat otomatis`);
  }
  return count;
}

// Records the goals' due auto deposits. Runs after runRecurring, so the
// balances it checks already hold the salary of the day.
async function runGoalAutos() {
  const today = L.todayISO();
  let goals = [...state.goals];
  const changed = [];
  let added = 0;
  let short = 0;
  for (const { id } of state.goals) {
    const g = goals.find((x) => x.id === id);
    const r = L.applyGoalAuto(g, state.assets, goals, today, newId, valueOf);
    if (r.goal === g) continue;
    goals = goals.map((x) => (x.id === id ? r.goal : x));
    changed.push(r.goal);
    added += r.added;
    short += r.short;
  }
  if (!changed.length) return 0;
  await db.putGoals(changed);
  state.goals = goals;
  if (added) toast(`${added} setoran target dicatat otomatis${short ? ', sebagian kurang karena saldo bebas tidak cukup' : ''}`);
  else if (short) toast('Setoran target otomatis dilewati: saldo bebas tabungan tidak cukup');
  return added;
}

// ---------- prices ----------

async function refreshPrices(manual = false) {
  if (state.pricesBusy) return;
  if (!navigator.onLine) {
    if (manual) toast('Tidak ada internet. Harga terakhir tetap dipakai.');
    return;
  }
  const coinIds = [...new Set(state.assets.filter((a) => a.type === 'kripto' && a.coinId).map((a) => a.coinId))];
  state.pricesBusy = true;
  updatePriceStatus();
  try {
    const data = await fetchPrices(coinIds);
    const now = Date.now();
    const old = state.settings.prices ?? {};
    const prices = { gold: old.gold ?? null, crypto: { ...(old.crypto ?? {}) }, fetchedAt: now };
    if (data['tether-gold']?.idr > 0) prices.gold = { idrPerOz: data['tether-gold'].idr, at: now };
    for (const id of coinIds) if (data[id]?.idr != null) prices.crypto[id] = { idr: data[id].idr, at: now };
    await saveSetting('prices', prices);
    if (manual) toast('Harga emas & kripto diperbarui');
    render();
    scheduleSnapshot();
  } catch (e) {
    if (manual) toast(`Gagal mengambil harga: ${e.message}`);
  } finally {
    state.pricesBusy = false;
    updatePriceStatus();
  }
}

function pricesStale() {
  const p = state.settings.prices;
  if (!p?.fetchedAt || Date.now() - p.fetchedAt > PRICE_MAX_AGE) return true;
  if (state.assets.some((a) => a.type === 'emas') && !p.gold) return true;
  return state.assets.some((a) => a.type === 'kripto' && a.coinId && !p.crypto?.[a.coinId]);
}

function updatePriceStatus() {
  const el = $('#net-status');
  if (!el) return;
  if (!navigator.onLine) { el.textContent = 'Offline'; el.dataset.state = 'off'; return; }
  if (state.pricesBusy) { el.textContent = 'Memperbarui…'; el.dataset.state = 'busy'; return; }
  const at = state.settings.prices?.fetchedAt;
  el.textContent = at ? `Harga ${L.fmtAgo(at)}` : 'Online';
  el.dataset.state = 'on';
}

// ---------- net worth snapshots (one per day, for the trend) ----------

let snapTimer;
function scheduleSnapshot() {
  clearTimeout(snapTimer);
  snapTimer = setTimeout(async () => {
    const nw = L.netWorth(state.assets, state.settings.prices, premium());
    if (!state.assets.length && !state.snapshots.length) return;
    const snap = { date: L.todayISO(), total: Math.round(nw.total), byType: Object.fromEntries(nw.byType.map((t) => [t.type, Math.round(t.value)])) };
    await db.put('snapshots', snap);
    const i = state.snapshots.findIndex((s) => s.date === snap.date);
    if (i >= 0) state.snapshots[i] = snap; else state.snapshots.push(snap);
  }, 400);
}

// ---------- views ----------

const VIEWS = {
  beranda: { title: 'Beranda', render: viewHome, fab: true },
  transaksi: { title: 'Transaksi', render: viewTransactions, fab: true },
  rutin: { title: 'Rutin', render: viewRecurring, fab: false },
  target: { title: 'Target', render: viewGoals, fab: false },
  aset: { title: 'Aset', render: viewAssets, fab: false },
  lainnya: { title: 'Lainnya', render: viewMore, fab: false },
};

function currentView() {
  const v = location.hash.slice(1);
  return VIEWS[v] ? v : 'beranda';
}

// ---------- hiding amounts (the eye in the top bar) ----------
// Every Rupiah amount on screen comes from fmtIDR as "Rp 1.234.567", so the
// hidden mode masks them in the HTML just before it is shown: views, sheets,
// tooltips (data-tip) and toasts alike. Form inputs hold bare digits, so they
// stay editable. Charts hide their value axis through the body class.

const PRIVACY_KEY = 'uangku-2-privacy';

let amountsHidden = false;
try { amountsHidden = localStorage.getItem(PRIVACY_KEY) === '1'; } catch { /* storage blocked */ }

const mask = (html) => (amountsHidden ? L.maskAmounts(html) : html);

function updatePrivacyButton() {
  const b = $('#privacy');
  b.setAttribute('aria-pressed', String(amountsHidden));
  b.setAttribute('aria-label', amountsHidden ? 'Tampilkan nominal' : 'Sembunyikan nominal');
  b.title = b.getAttribute('aria-label');
  document.body.classList.toggle('privacy', amountsHidden);
}

function togglePrivacy() {
  amountsHidden = !amountsHidden;
  try { localStorage.setItem(PRIVACY_KEY, amountsHidden ? '1' : '0'); } catch { /* lasts this visit */ }
  updatePrivacyButton();
  render();
}

function render() {
  const v = currentView();
  const def = VIEWS[v];
  $('#title').textContent = def.title;
  $('#view').innerHTML = mask(def.render());
  $('#fab').hidden = !def.fab;
  // Prices matter only where assets are valued.
  $('#net-status').hidden = v !== 'aset';
  document.querySelectorAll('.tabbar a').forEach((a) => {
    if (a.dataset.view === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (v === 'transaksi') renderTxList();
  if (v === 'lainnya') showStorageInfo().catch(() => {});
  updatePriceStatus();
}

const signed = (n) => `<span class="${n > 0 ? 'pos' : n < 0 ? 'neg' : ''}">${L.fmtSignedIDR(n)}</span>`;

function emptyState(text, action, label) {
  return `<div class="empty"><p>${text}</p>${action ? `<button class="primary" data-action="${action}">${label}</button>` : ''}</div>`;
}

function monthNav() {
  const isCurrent = state.month >= L.ymOf(L.todayISO());
  return `<div class="monthnav">
      <button data-action="month-prev" aria-label="Bulan sebelumnya">‹</button>
      <strong>${L.fmtMonth(state.month)}</strong>
      <button data-action="month-next" aria-label="Bulan berikutnya" ${isCurrent ? 'disabled' : ''}>›</button>
    </div>`;
}

// The month's money, big: what is left of income after spending, with a cat.
function moneyHero(sum, ym) {
  const mood = L.moneyMood(sum.income, sum.expense, userName());
  const current = ym === L.ymOf(L.todayISO());
  const used = sum.income > 0 ? Math.min(1, sum.expense / sum.income) : (sum.expense > 0 ? 1 : 0);
  const title = current ? mood.title : mood.title.replace(' bulan ini', '');
  return `<section class="money mood-${mood.level}">
      <div class="money-head"><span class="cat" aria-hidden="true">${mood.cat}</span><p class="money-label">${esc(title)}</p></div>
      <p class="money-value ${sum.net < 0 ? 'neg' : ''}">${sum.net < 0 ? '−' : ''}${L.fmtIDR(Math.abs(sum.net))}</p>
      ${current ? `<p class="money-sub">${mood.sub}</p>` : `<p class="money-sub">Sisa uang di ${L.fmtMonth(ym)}</p>`}
      ${sum.income || sum.expense ? `<div class="money-meter" role="img" aria-label="Terpakai ${Math.round(used * 100)}% dari pemasukan"><div style="width:${(used * 100).toFixed(1)}%"></div></div>
      <p class="money-used">${sum.income > 0 ? `Terpakai ${Math.round((sum.expense / sum.income) * 100)}% dari pemasukan` : 'Belum ada pemasukan bulan ini'}</p>` : ''}
      <div class="money-split">
        <div><span>Pemasukan</span><strong class="pos">+${L.fmtIDR(sum.income)}</strong></div>
        <div><span>Pengeluaran</span><strong class="neg">−${L.fmtIDR(sum.expense)}</strong></div>
      </div>
    </section>`;
}

function viewHome() {
  const today = L.todayISO();
  const ym = state.month;
  const sum = L.monthSummary(state.transactions, ym);

  const upcoming = state.recurring.filter((r) => r.active)
    .map((r) => ({ r, next: L.nextOccurrence(r, r.lastGenerated ?? L.addDays(today, -1)) }))
    .filter((u) => u.next).sort((a, b) => a.next.localeCompare(b.next)).slice(0, 3);

  const recent = [...state.transactions].sort(byDateDesc).slice(0, 5);
  const series = L.monthlySeries(state.transactions, L.ymOf(today), 6);

  return `
    ${monthNav()}
    ${moneyHero(sum, ym)}

    ${upcoming.length ? `<section class="card"><h2>Akan datang</h2><ul class="rows">${upcoming.map(({ r, next }) => `
      <li data-action="edit-rule" data-id="${r.id}"><div><strong>${esc(r.name)}</strong><small>${L.fmtDate(next)} · ${esc(L.scheduleText(r))}</small></div>
      <span class="${r.kind === 'income' ? 'pos' : 'neg'}">${r.kind === 'income' ? '+' : '−'}${L.fmtIDR(r.amount)}</span></li>`).join('')}</ul></section>` : ''}

    ${spendCard(ym)}

    <section class="card"><h2>6 bulan terakhir</h2>
      ${state.transactions.length ? monthlyBars(series) : '<p class="muted">Grafik muncul setelah ada transaksi.</p>'}
    </section>

    <section class="card"><h2>Transaksi terakhir</h2>
      ${recent.length ? `<ul class="rows">${recent.map((t) => txRow(t)).join('')}</ul><a class="more" href="#transaksi">Lihat semua</a>` : emptyState('Belum ada transaksi.', 'add-tx', 'Catat pengeluaran')}
    </section>`;
}

const SPEND_RANGES = [[1, '1 bulan'], [3, '3 bulan'], [6, '6 bulan'], [12, '1 tahun']];

function periodText(b) {
  return b.months === 1 ? L.fmtMonth(b.endYm) : `${L.fmtMonthShort(b.startYm)} – ${L.fmtMonthShort(b.endYm)}`;
}

function changeText(now, before, unit) {
  const c = L.changeVs(now, before);
  if (!c) return null;
  if (c.dir === 'same') return { dir: 'same', text: `sama dengan ${unit}` };
  return { dir: c.dir, text: `${c.dir === 'up' ? '▲ naik' : '▼ turun'} ${Math.abs(c.pct)}% dari ${unit}` };
}

// Where the money went: categories ranked by spending over the chosen period
// (ending at the month shown), each against the same-length period before.
function spendCard(ym) {
  const b = L.spendBreakdown(state.transactions, ym, state.spendMonths);
  const unit = b.months === 1 ? 'bulan lalu' : `${b.months} bulan sebelumnya`;
  const top = b.byCategory[0];
  const shown = b.byCategory.slice(0, 7);
  const rest = b.byCategory.slice(7);
  const items = shown.map((c) => ({ key: c.category, label: c.category, value: c.amount, share: c.share, action: 'spend-cat', change: changeText(c.amount, c.prev, unit) }));
  if (rest.length) {
    const v = rest.reduce((x, c) => x + c.amount, 0);
    items.push({ key: '', label: `${rest.length} kategori lainnya`, value: v, share: b.total ? v / b.total : 0 });
  }
  const totalChange = changeText(b.total, b.prevTotal, unit);
  return `<section class="card spend">
      <h2>Ke mana uangmu pergi?</h2>
      <div class="segmented" role="group" aria-label="Periode">
        ${SPEND_RANGES.map(([n, label]) => `<button data-action="spend-range" data-months="${n}" aria-pressed="${state.spendMonths === n}">${label}</button>`).join('')}
      </div>
      ${b.total ? `
        <p class="spend-total"><span>Total pengeluaran ${esc(periodText(b))}</span><strong class="neg">${L.fmtIDR(b.total)}</strong>
          ${totalChange ? `<small class="bl-change ${totalChange.dir}">${totalChange.text}</small>` : ''}</p>
        <p class="spend-top">Paling banyak untuk <strong>${esc(top.category)}</strong>, ${Math.round(top.share * 100)}% dari semua pengeluaran.</p>
        ${rankList(items, '--series-2')}
        <p class="muted small">Ketuk kategori untuk melihat rinciannya.</p>
        ${b.largest.length ? `<h3>Pengeluaran terbesar</h3><ul class="rows">${b.largest.map((t) => txRow(t)).join('')}</ul>` : ''}`
        : `<p class="muted">Belum ada pengeluaran ${b.months === 1 ? `di ${L.fmtMonth(ym)}` : `dalam ${b.months} bulan sampai ${L.fmtMonth(ym)}`}.</p>`}
    </section>`;
}

// One category: its trend over 6 months and its spending in the period.
function spendCategoryDetail(category) {
  const ym = state.month;
  const b = L.spendBreakdown(state.transactions, ym, state.spendMonths);
  const c = b.byCategory.find((x) => x.category === category);
  const start = b.startYm;
  const list = state.transactions.filter((t) => {
    const m = L.ymOf(t.date);
    if (m < start || m > ym) return false;
    if (t.kind === 'expense') return t.category === category;
    return category === L.ADMIN_CATEGORY && t.kind === 'transfer' && t.fee > 0;
  }).sort((x, y) => (y.kind === 'transfer' ? y.fee : y.amount) - (x.kind === 'transfer' ? x.fee : x.amount) || y.date.localeCompare(x.date));
  const months = Math.max(6, b.months);
  const series = L.categorySeries(state.transactions, category, ym, months);
  const avg = series.reduce((x, s) => x + s.value, 0) / series.length;
  const unit = b.months === 1 ? 'bulan lalu' : `${b.months} bulan sebelumnya`;
  const ch = c ? changeText(c.amount, c.prev, unit) : null;
  return `<div class="sheet-pad"><h2>${esc(category)}</h2>
    <p class="spend-total"><span>${esc(periodText(b))}</span><strong class="neg">${L.fmtIDR(c?.amount ?? 0)}</strong>
      ${ch ? `<small class="bl-change ${ch.dir}">${ch.text}</small>` : ''}</p>
    <p class="muted small">${c ? `${Math.round(c.share * 100)}% dari semua pengeluaran · ` : ''}${list.length} transaksi · rata-rata ${L.fmtIDR(Math.round(avg))}/bulan dalam ${months} bulan terakhir</p>
    <h3>Per bulan</h3>
    ${seriesBars(series, '--series-2', category)}
    <h3>Transaksi, terbesar dulu</h3>
    ${list.length ? `<ul class="rows">${list.map((t) => txRow(t)).join('')}</ul>` : '<p class="muted">Tidak ada transaksi.</p>'}
    <div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Tutup</button></div></div>`;
}

function byDateDesc(a, b) {
  return b.date.localeCompare(a.date) || (b.createdAt ?? 0) - (a.createdAt ?? 0);
}

// A transfer's two ends, "BSI → OVO"; outside the app when one is missing.
const transferPath = (t) => `${t.fromId ? assetName(t.fromId) : 'Luar aplikasi'} → ${t.toId ? assetName(t.toId) : 'Luar aplikasi'}`;

function tradeOf(t) {
  const h = assetOf(t.holdingId);
  return h?.trades?.find((x) => x.id === t.tradeId) ?? null;
}

function txTitle(t) {
  if (t.kind !== 'transfer') return t.note || t.category;
  const trade = t.tradeId ? tradeOf(t) : null;
  if (trade) {
    const h = assetOf(t.holdingId);
    return t.note || `${trade.kind === 'buy' ? 'Beli' : 'Jual'} ${L.fmtQty(trade.qty, L.UNITS[h.type].frac)} ${L.UNITS[h.type].qty} ${assetLabel(h)}`;
  }
  return t.note || 'Pindah uang';
}

function txRow(t, showDate = true) {
  if (t.kind === 'transfer') {
    const meta = [showDate ? L.fmtDateShort(t.date) : '', transferPath(t), t.fee ? `biaya ${L.fmtIDR(t.fee)}` : ''].filter(Boolean).join(' · ');
    return `<li data-action="edit-tx" data-id="${t.id}">
      <div><strong>🔁 ${esc(txTitle(t))}</strong><small>${esc(meta)}</small></div>
      <span class="transfer">${L.fmtIDR(t.amount)}</span></li>`;
  }
  const meta = [showDate ? L.fmtDateShort(t.date) : '', t.assetId ? assetName(t.assetId) : '', t.recurringId ? 'rutin' : ''].filter(Boolean).join(' · ');
  return `<li data-action="edit-tx" data-id="${t.id}">
    <div><strong>${esc(t.note || t.category)}</strong><small>${esc(t.note ? `${t.category} · ${meta}` : meta)}</small></div>
    <span class="${t.kind === 'income' ? 'pos' : 'neg'}">${t.kind === 'income' ? '+' : '−'}${L.fmtIDR(t.amount)}</span></li>`;
}

function holdingLine(a) {
  const p = state.settings.prices;
  const u = L.UNITS[a.type];
  const h = L.holding(a);
  const unit = L.unitPrice(a, p, premium());
  const qty = `${L.fmtQty(h.qty, u.frac)} ${a.type === 'kripto' ? esc((a.coinSymbol || '').toUpperCase()) : u.qty}`;
  const avg = h.avgPrice ? ` · rata-rata ${L.fmtIDR(h.avgPrice)}` : '';
  let priceNote = '';
  if (a.type === 'emas') priceNote = !(a.priceMode === 'manual' && a.manualPrice > 0) && p?.gold?.idrPerOz > 0 ? '' : ' (manual)';
  if (a.type === 'saham' && a.priceAt) priceNote = ` (${L.fmtDateShort(a.priceAt)})`;
  return `${qty} × ${unit ? `${L.fmtIDR(unit)}/${u.price}` : 'harga belum ada'}${priceNote}${avg}`;
}

function assetDetail(a) {
  if (L.isHolding(a)) {
    const rek = rekeningGoalOf(a.id);
    return `${holdingLine(a)}${rek ? ` · target ${esc(rek.icon)} ${esc(rek.name)}` : ''}`;
  }
  if (a.type === 'tabungan') {
    const fee = feeRuleOf(a.id);
    const parts = ['Saldo'];
    const rek = rekeningGoalOf(a.id);
    const k = L.kantongTotal(a.id, state.goals);
    if (rek) parts.push(`rekening target ${esc(rek.icon)} ${esc(rek.name)}`);
    else if (k > 0) parts.push(`${L.fmtIDR(k)} untuk target, bebas ${L.fmtIDR((a.balance || 0) - k)}`);
    if (fee?.active) parts.push(`admin ${L.fmtIDR(fee.amount)}/bulan, tgl ${fee.day}`);
    return parts.join(' · ');
  }
  return a.note ? esc(a.note) : 'Nilai';
}

function gainText(a, v) {
  if (a.type === 'kripto' && !(L.unitPrice(a, state.settings.prices) > 0)) return '';
  const cost = L.assetCost(a);
  if (cost == null) return '';
  return `<small>${signed(Math.round(v - cost))} (${(((v - cost) / cost) * 100).toFixed(1).replace('.', ',')}%)</small>`;
}

function viewAssets() {
  const today = L.todayISO();
  const p = state.settings.prices;
  const nw = L.netWorth(state.assets, p, premium());
  const hasMarket = state.assets.some((a) => a.type === 'emas' || a.type === 'kripto');
  const before = [...state.snapshots].reverse().find((s) => s.date <= L.addDays(today, -30)) ?? state.snapshots[0];
  const change = before && before.date !== today ? `<p class="hero-sub">${signed(Math.round(nw.total) - before.total)} sejak ${L.fmtDate(before.date)}</p>` : '';
  const trend = state.snapshots.slice(-180);

  const sections = L.ASSET_TYPES.map((t) => {
    const list = state.assets.filter((a) => a.type === t.id).sort((a, b) => valueOf(b) - valueOf(a));
    if (!list.length) return '';
    const subtotal = list.reduce((s, a) => s + valueOf(a), 0);
    return `<section class="card"><h2>${t.icon} ${t.label} <span class="h-sub">${L.fmtIDR(subtotal)}</span></h2>
      <ul class="rows">${list.map((a) => {
        const v = valueOf(a);
        return `<li data-action="${L.isHolding(a) ? 'holding-detail' : 'edit-asset'}" data-id="${a.id}">
          <div><strong>${esc(assetLabel(a))}</strong><small>${assetDetail(a)}</small></div>
          <span class="num">${L.fmtIDR(v)}${L.isHolding(a) ? gainText(a, v) : ''}</span></li>`;
      }).join('')}</ul></section>`;
  }).join('');

  return `
    <section class="hero"><p class="hero-label">Kekayaan bersih</p><p class="hero-value">${L.fmtIDR(nw.total)}</p>
      ${change}
      ${hasMarket ? `<p class="hero-sub">${p?.fetchedAt ? `Harga emas & kripto: ${L.fmtAgo(p.fetchedAt)}` : 'Harga emas & kripto belum diambil'}</p>` : ''}
    </section>
    <div class="toolbar">
      <button class="primary" data-action="add-asset">+ Tambah</button>
      ${state.assets.length > 1 ? '<button data-action="add-tx" data-kind="transfer">🔁 Pindah uang</button>' : ''}
      ${hasMarket ? `<button data-action="refresh-prices" ${state.pricesBusy ? 'disabled' : ''}>↻ Harga</button>` : ''}
    </div>
    ${sections || emptyState('Catat tabungan, dompet digital (OVO, GoPay, Saqu), uang tunai, emas, saham atau kripto untuk melihat total kekayaan Anda.', '', '')}
    ${nw.byType.length > 1 ? `<section class="card"><h2>Komposisi aset</h2>
      ${barList(nw.byType.map((t) => ({ label: `${L.assetType(t.type).icon} ${t.label}`, value: t.value })), '--series-1')}</section>` : ''}
    ${state.assets.length ? `<section class="card"><h2>Perkembangan kekayaan</h2>
      ${trend.length >= 2 ? trendLine(trend) : '<p class="muted">Grafik muncul setelah aplikasi dipakai beberapa hari. Nilai kekayaan dicatat sekali sehari.</p>'}</section>` : ''}
    ${state.assets.some(L.isHolding) ? '<p class="footnote">Ketuk emas, saham atau kripto untuk mencatat beli/jual dan mengubah harganya. Harga saham diisi manual; harga emas dan kripto dari CoinGecko.</p>' : ''}`;
}

function viewTransactions() {
  const sum = L.monthSummary(state.transactions, state.month);
  return `
    ${monthNav()}
    <section class="tiles">
      <div class="tile"><span>Pemasukan</span><strong class="pos">${L.fmtIDR(sum.income)}</strong></div>
      <div class="tile"><span>Pengeluaran</span><strong class="neg">${L.fmtIDR(sum.expense)}</strong></div>
      <div class="tile wide"><span>Sisa</span><strong>${signed(sum.net)}</strong></div>
    </section>
    <div class="segmented" role="group" aria-label="Saring">
      ${[['all', 'Semua'], ['expense', 'Keluar'], ['income', 'Masuk'], ['transfer', 'Pindah']].map(([k, label]) => `<button data-action="tx-filter" data-filter="${k}" aria-pressed="${state.txFilter === k}">${label}</button>`).join('')}
    </div>
    <input type="search" id="tx-search" class="search" placeholder="Cari catatan, kategori atau akun" value="${esc(state.txSearch)}">
    <div id="tx-list"></div>`;
}

function renderTxList() {
  const el = $('#tx-list');
  if (!el) return;
  const q = state.txSearch.trim().toLowerCase();
  const text = (t) => (t.kind === 'transfer' ? `${txTitle(t)} ${transferPath(t)}` : `${t.note} ${t.category} ${t.assetId ? assetName(t.assetId) : ''}`);
  const list = state.transactions
    .filter((t) => t.date.startsWith(state.month))
    .filter((t) => state.txFilter === 'all' || t.kind === state.txFilter)
    .filter((t) => !q || text(t).toLowerCase().includes(q))
    .sort(byDateDesc);
  if (!list.length) {
    el.innerHTML = `<p class="muted center">${q || state.txFilter !== 'all' ? 'Tidak ada yang cocok.' : 'Belum ada transaksi di bulan ini.'}</p>`;
    return;
  }
  const days = new Map();
  for (const t of list) { if (!days.has(t.date)) days.set(t.date, []); days.get(t.date).push(t); }
  el.innerHTML = mask([...days].map(([date, txs]) => {
    const net = txs.reduce((s, t) => s + L.txEffect(t), 0);
    return `<section class="card day"><h3>${L.fmtDate(date)} <span class="h-sub">${signed(net)}</span></h3>
      <ul class="rows">${txs.map((t) => txRow(t, false)).join('')}</ul></section>`;
  }).join(''));
}

function viewRecurring() {
  const today = L.todayISO();
  const list = [...state.recurring].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return `
    <p class="intro">Penghasilan atau pengeluaran yang berulang, seperti gaji setiap tanggal 1. Saat tanggalnya tiba, transaksinya tercatat otomatis ketika aplikasi dibuka.</p>
    <div class="toolbar"><button class="primary" data-action="add-rule">+ Tambah rutin</button></div>
    ${list.length ? `<section class="card"><ul class="rows">${list.map((r) => {
      const next = r.active ? L.nextOccurrence(r, r.lastGenerated ?? L.addDays(today, -1)) : null;
      return `<li data-action="edit-rule" data-id="${r.id}" class="${r.active ? '' : 'inactive'}">
        <div><strong>${esc(r.name)}</strong>
          <small>${esc(L.scheduleText(r))} · ${esc(r.category)}${r.assetId ? ` · ${esc(assetName(r.assetId))}` : ''}</small>
          <small>${!r.active ? 'Dijeda' : next ? `Berikutnya ${L.fmtDate(next)}` : 'Sudah berakhir'}</small></div>
        <span class="${r.kind === 'income' ? 'pos' : 'neg'}">${r.kind === 'income' ? '+' : '−'}${L.fmtIDR(r.amount)}</span></li>`;
    }).join('')}</ul></section>` : emptyState('Belum ada. Contoh: Gaji, setiap tanggal 1.', '', '')}`;
}

// ---------- savings goals ----------

const goalOf = (id) => state.goals.find((g) => g.id === id);
// The open goal that counts all of an asset, if any.
const rekeningGoalOf = (assetId, exceptId = null) => state.goals.find((g) => !g.done && g.id !== exceptId && g.sources.some((s) => s.mode === 'rekening' && s.assetId === assetId));
const goalsUsing = (assetId) => state.goals.filter((g) => !g.done && g.sources.some((s) => s.assetId === assetId));
const kantongAssets = (g) => L.kantongSources(g).map((s) => assetOf(s.assetId)).filter(Boolean);
const planOf = (g) => L.goalPlan(g, state.assets, L.todayISO(), valueOf);
const assetIcon = (a) => L.assetType(a?.type).icon;

function goalStatus(p) {
  switch (p.status) {
    case 'achieved': return '<span class="pos">🎉 Tercapai</span>';
    case 'overdue': return `<span class="neg">⏰ Lewat tanggal target · kurang ${L.fmtIDR(p.remaining)}</span>`;
    case 'behind': return `<span class="neg">⚠ Tertinggal ${L.fmtIDR(p.behindBy)}</span> · perlu ${L.fmtIDR(p.perMonth)}/bulan`;
    default: return `<span class="pos">✓ Sesuai jadwal</span> · perlu ${L.fmtIDR(p.perMonth)}/bulan`;
  }
}

const partName = (s) => (s.mode === 'kantong' ? `kantong di ${assetName(s.assetId)}` : assetName(s.assetId));

function goalWhere(g) {
  const where = g.sources.length ? g.sources.map((s) => esc(partName(s))).join(' + ') : 'belum ada tempat menyimpan';
  const a = g.auto?.active && g.auto.amount > 0 ? ` · otomatis ${L.fmtIDR(g.auto.amount)} tiap tgl ${g.auto.day}` : '';
  return `${where.charAt(0).toUpperCase()}${where.slice(1)}${a}`;
}

const meter = (pct) => `<div class="meter" role="progressbar" aria-valuenow="${Math.round(pct * 100)}" aria-valuemin="0" aria-valuemax="100"><div style="width:${(pct * 100).toFixed(1)}%"></div></div>`;

function goalCard(g, p) {
  const when = `${L.fmtMonth(L.ymOf(g.targetDate))}${p.monthsLeft ? ` · ${p.monthsLeft} bulan lagi` : ''}`;
  return `<section class="card goal" data-action="goal-detail" data-id="${g.id}">
    <div class="goal-head"><span class="goal-icon">${esc(g.icon)}</span>
      <div><strong>${esc(g.name)}</strong><small>${when}</small></div>
      <span class="goal-pct">${Math.floor(p.pct * 100)}%</span></div>
    ${meter(p.pct)}
    <div class="goal-nums"><strong>${L.fmtIDR(p.saved)}</strong><span class="muted">dari ${L.fmtIDR(g.target)}</span></div>
    <p class="goal-status">${goalStatus(p)}</p>
    <div class="goal-foot"><small class="muted">${goalWhere(g)}</small>
      ${kantongAssets(g).length && p.status !== 'achieved' ? `<button data-action="goal-entry" data-dir="in" data-id="${g.id}">+ Setor</button>` : ''}</div>
  </section>`;
}

function viewGoals() {
  const today = L.todayISO();
  const open = state.goals.filter((g) => !g.done).sort((a, b) => a.targetDate.localeCompare(b.targetDate));
  const done = state.goals.filter((g) => g.done).sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''));
  const plans = open.map(planOf);
  const target = open.reduce((s, g) => s + g.target, 0);
  const saved = open.reduce((s, g, i) => s + Math.min(plans[i].saved, g.target), 0);
  const needAll = plans.reduce((s, p) => s + p.perMonth, 0);
  const surplus = L.avgMonthlySurplus(state.transactions, today);

  const over = tabungan().map((a) => ({ a, k: L.kantongTotal(a.id, state.goals) })).filter(({ a, k }) => k > (a.balance || 0));
  const warnings = over.map(({ a, k }) => `<section class="card warn">⚠ Kantong target di <strong>${esc(a.name)}</strong> (${L.fmtIDR(k)}) melebihi saldonya (${L.fmtIDR(a.balance || 0)}). Tarik sebagian dari target agar sesuai.</section>`).join('');

  let budget = '';
  if (needAll > 0 && surplus != null) {
    const share = surplus > 0 ? Math.round((needAll / surplus) * 100) : null;
    budget = `<p class="hero-sub">Semua target butuh ${L.fmtIDR(needAll)}/bulan${share != null ? `, ${share}% dari rata-rata sisa uang Anda (${L.fmtIDR(surplus)}/bulan)` : ''}.${share != null && share > 100 ? ' <span class="neg">⚠ Lebih besar dari sisa uang bulanan.</span>' : ''}</p>`;
  } else if (needAll > 0) {
    budget = `<p class="hero-sub">Semua target butuh ${L.fmtIDR(needAll)}/bulan.</p>`;
  }

  return `
    ${open.length ? `<section class="hero"><p class="hero-label">Terkumpul untuk target</p>
      <p class="hero-value">${L.fmtIDR(saved)}</p>
      <p class="hero-sub">dari ${L.fmtIDR(target)} · ${target ? Math.floor((saved / target) * 100) : 0}%</p>${budget}</section>` : ''}
    ${warnings}
    <div class="toolbar"><button class="primary" data-action="add-goal">+ Tambah target</button></div>
    ${open.length ? open.map((g, i) => goalCard(g, plans[i])).join('') : emptyState('Buat target tabungan, misalnya menikah, DP rumah, mobil atau motor. Uangnya bisa dari beberapa tempat sekaligus: rekening khusus, tabungan emas, atau kantong di tabungan. Aplikasi menghitung berapa yang perlu disisihkan tiap bulan.', '', '')}
    ${done.length ? `<details class="card done-goals"><summary>Selesai (${done.length})</summary><ul class="rows">${done.map((g) => `
      <li data-action="goal-detail" data-id="${g.id}"><div><strong>${esc(g.icon)} ${esc(g.name)}</strong><small>Selesai ${g.doneAt ? L.fmtDate(g.doneAt) : ''}</small></div>
      <span class="num">${L.fmtIDR(g.target)}</span></li>`).join('')}</ul></details>` : ''}`;
}

function goalDetail(g) {
  const today = L.todayISO();
  const p = planOf(g);
  const surplus = L.avgMonthlySurplus(state.transactions, today);
  const parts = L.goalParts(g, state.assets, valueOf);
  const kantong = kantongAssets(g);
  const rows = [
    ['Target', L.fmtIDR(g.target)],
    ['Tanggal target', L.fmtMonth(L.ymOf(g.targetDate))],
    ['Terkumpul', L.fmtIDR(p.saved)],
    ['Kurang', L.fmtIDR(p.remaining)],
  ];
  if (!g.done && p.status !== 'achieved') {
    rows.push(['Perlu per bulan', p.monthsLeft ? `${L.fmtIDR(p.perMonth)} (${p.monthsLeft} bulan)` : 'tanggal target sudah lewat']);
    if (p.expected > 0) rows.push(['Seharusnya terkumpul hari ini', L.fmtIDR(p.expected)]);
    if (surplus > 0 && p.perMonth) rows.push(['Dari rata-rata sisa uang', `${Math.round((p.perMonth / surplus) * 100)}% (${L.fmtIDR(surplus)}/bulan)`]);
  }
  if (g.auto?.active && g.auto.amount > 0) rows.push(['Setoran otomatis', `${L.fmtIDR(g.auto.amount)} tiap tgl ${g.auto.day} ke kantong di ${esc(assetName(g.auto.assetId))}`]);

  const sources = parts.length ? `<h3 class="sub">Disimpan di</h3><ul class="rows parts">${parts.map((pt) => {
    const free = pt.mode === 'kantong' && pt.asset && !g.done ? ` · saldo bebas ${L.fmtIDR(L.freeBalance(pt.asset, state.goals))}` : '';
    const how = pt.mode === 'kantong' ? 'Kantong: disisihkan dari saldo' : L.isHolding(pt.asset) ? 'Seluruh nilai, dengan harga sekarang' : 'Seluruh saldo';
    return `<li><div><strong>${assetIcon(pt.asset)} ${esc(assetName(pt.assetId))}</strong><small>${how}${free}</small></div><span class="num">${L.fmtIDR(pt.amount)}</span></li>`;
  }).join('')}</ul>` : '';
  const rekHint = parts.some((pt) => pt.mode === 'rekening')
    ? '<p class="muted small">Seluruh saldo atau nilai aset di atas dihitung untuk target ini. Untuk menambahnya, catat pemasukan atau pindah uang ke rekening itu, atau beli emas lagi di menu Aset.</p>' : '';

  const multi = kantong.length > 1;
  const entries = [...(g.entries ?? [])].filter((e) => L.kantongSources(g).some((s) => s.assetId === e.assetId)).sort((a, b) => b.date.localeCompare(a.date));
  const history = kantong.length ? `<h3 class="sub">Riwayat kantong</h3>${entries.length ? `<ul class="rows">${entries.map((e) => `
      <li><div><strong>${esc(e.note || (e.amount > 0 ? 'Setoran' : 'Penarikan'))}</strong><small>${L.fmtDate(e.date)}${multi ? ` · ${esc(assetName(e.assetId))}` : ''}${e.auto ? ' · otomatis' : ''}</small></div>
      <span class="${e.amount > 0 ? 'pos' : 'neg'}">${e.amount > 0 ? '+' : '−'}${L.fmtIDR(Math.abs(e.amount))}
        <button class="icon" data-action="goal-entry-del" data-id="${g.id}" data-entry="${e.id}" aria-label="Hapus catatan ini">×</button></span></li>`).join('')}</ul>` : '<p class="muted small">Belum ada setoran ke kantong.</p>'}` : '';

  return `<div class="sheet-pad">
    <h2>${esc(g.icon)} ${esc(g.name)}</h2>
    ${meter(p.pct)}
    <div class="goal-nums"><strong>${L.fmtIDR(p.saved)}</strong><span class="muted">${Math.floor(p.pct * 100)}% dari ${L.fmtIDR(g.target)}</span></div>
    ${g.done ? `<p class="goal-status">✔ Ditandai selesai ${g.doneAt ? L.fmtDate(g.doneAt) : ''}</p>` : `<p class="goal-status">${goalStatus(p)}</p>`}
    <dl class="facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    ${sources}
    ${rekHint}
    <div class="stack2">
      ${kantong.length && !g.done ? `<button class="primary" data-action="goal-entry" data-dir="in" data-id="${g.id}">+ Setor</button>
        <button data-action="goal-entry" data-dir="out" data-id="${g.id}" ${parts.some((pt) => pt.mode === 'kantong' && pt.amount > 0) ? '' : 'disabled'}>− Tarik</button>` : ''}
      <button data-action="edit-goal" data-id="${g.id}">Ubah</button>
      ${g.done ? `<button data-action="goal-reopen" data-id="${g.id}">Aktifkan lagi</button>` : `<button data-action="goal-done" data-id="${g.id}">Tandai selesai</button>`}
    </div>
    ${history}
    <div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Tutup</button></div>
  </div>`;
}

function needAccountSheet() {
  return `<div class="sheet-pad"><h2>Tambahkan aset dulu</h2>
    <p class="muted">Uang untuk target disimpan di aset Anda: rekening khusus, tabungan emas, atau kantong di tabungan yang ada. Tambahkan dulu di menu Aset.</p>
    <div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Batal</button>
      <button type="button" class="primary" data-action="add-asset">Tambah aset</button></div></div>`;
}

function goalSourceRow(a, s, g) {
  const taken = rekeningGoalOf(a.id, g?.id);
  const hold = L.isHolding(a);
  const mode = hold
    ? '<span class="src-mode muted small">Seluruh nilai</span>'
    : `<select name="mode_${a.id}" class="src-mode" aria-label="Cara menyimpan di ${esc(a.name)}">
        <option value="kantong" ${s?.mode !== 'rekening' ? 'selected' : ''}>Kantong</option>
        <option value="rekening" ${s?.mode === 'rekening' ? 'selected' : ''}>Seluruh saldo</option></select>`;
  return `<div class="src-row ${taken ? 'inactive' : ''}">
    <label class="src-check"><input type="checkbox" name="src" value="${a.id}" ${s ? 'checked' : ''} ${taken ? 'disabled' : ''}>
      <span><strong>${assetIcon(a)} ${esc(assetLabel(a))}</strong><small>${L.fmtIDR(valueOf(a))}${taken ? ` · dipakai ${esc(taken.icon)} ${esc(taken.name)}` : ''}</small></span></label>
    ${mode}
  </div>`;
}

function goalForm(g) {
  const today = L.todayISO();
  const eligible = [...tabungan(), ...holdings()];
  if (!eligible.length) return needAccountSheet();
  const x = g ?? { icon: '💍', name: 'Menikah', target: NaN, targetDate: L.endOfMonth(L.addMonths(L.ymOf(today), 24)), sources: [], auto: null };
  const accounts = tabungan();
  return `<form data-form="goal" data-id="${g?.id ?? ''}">
    <h2>${g ? 'Ubah target' : 'Target baru'}</h2>
    <input type="hidden" name="icon" value="${esc(x.icon)}">
    <div class="iconpick" role="group" aria-label="Ikon">${L.GOAL_PRESETS.map((pr) => `<button type="button" data-action="pick-goal-preset" data-icon="${pr.icon}" data-name="${esc(pr.name)}" aria-pressed="${pr.icon === x.icon}" aria-label="${esc(pr.name || 'Lainnya')}">${pr.icon}</button>`).join('')}</div>
    ${field('Nama target', `<input name="name" maxlength="40" value="${esc(x.name)}" placeholder="mis. Menikah, DP Rumah" required>`)}
    <div class="row2">
      ${field('Jumlah target (Rp)', moneyInput('target', x.target, true))}
      ${field('Tercapai pada', `<input type="month" name="targetMonth" value="${L.ymOf(x.targetDate)}" min="${L.ymOf(today)}" required>`)}
    </div>
    <fieldset class="field"><legend>Disimpan di (boleh lebih dari satu)</legend>
      <div class="src-list">${eligible.map((a) => goalSourceRow(a, x.sources.find((s) => s.assetId === a.id), g)).join('')}</div>
    </fieldset>
    <p class="muted small field-hint"><strong>Seluruh saldo/nilai</strong>: semua isi aset itu dihitung untuk target ini, cocok untuk rekening khusus atau tabungan emas khusus. <strong>Kantong</strong>: uang tetap di tabungan itu, hanya disisihkan dengan setoran; total kantong tidak boleh melebihi saldonya.</p>
    ${accounts.length ? `<details class="auto-box" ${x.auto?.amount > 0 ? 'open' : ''}><summary>Setoran otomatis ke kantong (opsional)</summary>
      <div class="row2">
        ${field('Jumlah/bulan (Rp)', moneyInput('autoAmount', x.auto?.amount ?? NaN))}
        ${field('Tanggal setor', `<input type="number" name="autoDay" min="1" max="31" inputmode="numeric" value="${x.auto?.day ?? 1}">`)}
      </div>
      ${field('Ke kantong di', `<select name="autoAsset">${accounts.map((a) => `<option value="${a.id}" ${a.id === x.auto?.assetId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`,
        'Disisihkan dari saldo bebas tabungan itu setiap bulan, mulai besok, sampai target tercapai. Tabungannya harus dipilih sebagai Kantong di atas.')}
    </details>` : ''}
    ${actions(g ? 'delete-goal' : '', g?.id)}
  </form>`;
}

function goalEntryForm(g, dir) {
  const kantong = kantongAssets(g);
  const held = (a) => L.kantongHeld(g, a.id);
  const info = dir === 'in'
    ? `Kurang ${L.fmtIDR(Math.max(0, g.target - L.goalSaved(g, state.assets, valueOf)))}.`
    : 'Uang yang ditarik kembali menjadi saldo bebas tabungan itu.';
  const option = (a) => (dir === 'in' ? `${esc(a.name)} · bebas ${L.fmtIDR(L.freeBalance(a, state.goals))}` : `${esc(a.name)} · di kantong ${L.fmtIDR(held(a))}`);
  const list = dir === 'in' ? kantong : kantong.filter((a) => held(a) > 0);
  return `<form data-form="goal-entry" data-id="${g.id}" data-dir="${dir}">
    <h2>${dir === 'in' ? 'Setor ke' : 'Tarik dari'} ${esc(g.icon)} ${esc(g.name)}</h2>
    ${field('Jumlah (Rp)', moneyInput('amount', NaN, true), info)}
    ${field(dir === 'in' ? 'Kantong di tabungan' : 'Dari kantong di', `<select name="assetId">${list.map((a) => `<option value="${a.id}">${option(a)}</option>`).join('')}</select>`)}
    ${field('Tanggal', `<input type="date" name="date" value="${L.todayISO()}" required>`)}
    ${field('Catatan (opsional)', `<input name="note" maxlength="60" placeholder="${dir === 'in' ? 'mis. bonus akhir tahun' : 'mis. bayar DP gedung'}">`)}
    ${actions('', '')}
  </form>`;
}

async function submitGoal(form) {
  const v = formValues(form);
  const today = L.todayISO();
  const old = goalOf(form.dataset.id);
  const target = L.parseMoney(v.target);
  if (!v.name.trim()) return toast('Isi nama target');
  if (!(target > 0)) return toast('Isi jumlah target');
  if (!/^\d{4}-\d{2}$/.test(v.targetMonth)) return toast('Pilih bulan target');
  const targetDate = L.endOfMonth(v.targetMonth);
  if (!old && targetDate < today) return toast('Bulan target sudah lewat');

  const sources = new FormData(form).getAll('src').map(assetOf).filter(Boolean).map((a) => ({
    assetId: a.id, mode: L.isHolding(a) || v[`mode_${a.id}`] === 'rekening' ? 'rekening' : 'kantong',
  }));
  if (!sources.length) return toast('Pilih minimal satu tempat menyimpan');
  for (const s of sources) {
    const a = assetOf(s.assetId);
    const rek = rekeningGoalOf(a.id, old?.id);
    if (rek) return toast(`${assetLabel(a)} sudah dipakai seluruhnya oleh target ${rek.name}`);
    if (s.mode === 'rekening' && L.kantongTotal(a.id, state.goals, old?.id) > 0) return toast(`${a.name} sudah berisi kantong target lain. Pakai Kantong, atau pilih rekening lain.`);
  }

  // A kantong left out gives its money back to the account's free balance.
  const kept = new Set(sources.filter((s) => s.mode === 'kantong').map((s) => s.assetId));
  const entries = (old?.entries ?? []).filter((e) => kept.has(e.assetId));
  const released = new Map();
  for (const e of old?.entries ?? []) if (!kept.has(e.assetId)) released.set(e.assetId, (released.get(e.assetId) ?? 0) + e.amount);
  const lost = [...released].filter(([, n]) => n > 0);
  if (lost.length && !confirm(`Kantong ${lost.map(([id, n]) => `di ${assetName(id)} (${L.fmtIDR(n)})`).join(', ')} dilepas dari target ini dan uangnya kembali menjadi saldo bebas. Lanjutkan?`)) return;

  const autoAmount = L.parseMoney(v.autoAmount);
  const autoDay = Number(v.autoDay);
  if (autoAmount > 0) {
    if (!(Number.isInteger(autoDay) && autoDay >= 1 && autoDay <= 31)) return toast('Tanggal setor harus 1 sampai 31');
    if (!kept.has(v.autoAsset)) return toast(`Setoran otomatis ke ${assetName(v.autoAsset)}: pilih tabungan itu sebagai Kantong`);
  }
  const goal = {
    ...(old ?? { id: newId(), startDate: today, done: false, createdAt: Date.now() }),
    name: v.name.trim(), icon: v.icon || '🎯', target, targetDate, sources, entries, updatedAt: Date.now(),
    auto: autoAmount > 0 ? L.goalAutoSettings(old?.auto, autoAmount, autoDay, today, v.autoAsset) : null,
  };
  await db.put('goals', goal);
  state.goals = await db.getAll('goals');
  await runGoalAutos();
  await persistStorage();
  closeSheet();
  toast(old ? 'Target diubah' : kept.size ? 'Target dibuat. Ketuk + Setor untuk mengisi kantongnya.' : 'Target dibuat');
  render();
}

async function submitGoalEntry(form) {
  const g = goalOf(form.dataset.id);
  const v = formValues(form);
  const amount = L.parseMoney(v.amount);
  if (!g) return;
  if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
  if (!L.isISODate(v.date)) return toast('Tanggal tidak valid');
  const asset = assetOf(v.assetId);
  if (!asset || !L.kantongSources(g).some((s) => s.assetId === asset.id)) return toast('Pilih kantongnya');
  const dirIn = form.dataset.dir === 'in';
  if (dirIn) {
    const free = L.freeBalance(asset, state.goals);
    if (amount > free) return toast(`Saldo bebas ${asset.name} hanya ${L.fmtIDR(free)}`);
  } else {
    const held = L.kantongHeld(g, asset.id);
    if (amount > held) return toast(`Kantong di ${asset.name} hanya ${L.fmtIDR(held)}`);
  }
  const entry = { id: newId(), date: v.date, amount: dirIn ? amount : -amount, note: v.note.trim(), assetId: asset.id };
  const goal = { ...g, entries: [...(g.entries ?? []), entry], updatedAt: Date.now() };
  await db.put('goals', goal);
  state.goals = await db.getAll('goals');
  const p = planOf(goal);
  openSheet(goalDetail(goal));
  toast(p.status === 'achieved' && dirIn ? `🎉 Target ${goal.name} tercapai!` : (dirIn ? 'Setoran dicatat' : 'Penarikan dicatat'));
  render();
}

// ---------- colour themes ----------
// The colours themselves live in css/app.css, and every theme follows the
// phone's light or dark mode. Here are the names, the swatch (light and dark
// brand) and the status bar colour (light brand, dark background).
// Netral, the default, is grey in light mode and white in dark mode.

const THEMES = [
  { id: 'netral', label: 'Netral', light: '#464b53', dark: '#f2f3f5', darkBg: '#111214' },
  { id: 'hijau', label: 'Hijau', light: '#0d6b52', dark: '#3fbf93', darkBg: '#101513' },
  { id: 'ungu', label: 'Ungu', light: '#6b3fc8', dark: '#b79cff', darkBg: '#121018' },
  { id: 'biru', label: 'Biru', light: '#1f5fbf', dark: '#7cb1ff', darkBg: '#0e1218' },
  { id: 'emas', label: 'Emas', light: '#9a5a00', dark: '#f2b740', darkBg: '#15120d' },
];
const THEME_KEY = 'uangku-2-theme';

function currentTheme() {
  let id = null;
  try { id = localStorage.getItem(THEME_KEY); } catch { /* storage blocked */ }
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

function applyTheme(theme) {
  if (theme.id === 'netral') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme.id);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    m.setAttribute('content', m.media.includes('dark') ? theme.darkBg : theme.light);
  });
}

function themePicker() {
  const now = currentTheme();
  return `<section class="card"><h2>Tema</h2><div class="themes" role="group" aria-label="Tema warna">
    ${THEMES.map((t) => `<button data-action="set-theme" data-theme="${t.id}" aria-pressed="${t.id === now.id}">
      <span class="swatch" style="background:linear-gradient(135deg, ${t.light} 50%, ${t.dark} 50%)"></span>${t.label}</button>`).join('')}
  </div><p class="muted small">Terang atau gelapnya mengikuti pengaturan HP.</p></section>`;
}

// ---------- the user's name, for the greeting on Beranda ----------

function nameForm(first) {
  return `<form data-form="profile" data-first="${first ? '1' : ''}">
    ${first ? '<p class="welcome-cat" aria-hidden="true">😺</p><h2>Halo, selamat datang!</h2><p class="muted">Siapa namamu? Nama ini dipakai untuk menyapa di Beranda, misalnya "Uang Andy masih tersisa". Bisa diubah kapan saja di menu Lainnya.</p>' : '<h2>Ubah nama</h2>'}
    ${field('Nama panggilan', `<input name="userName" maxlength="20" value="${esc(userName())}" placeholder="mis. Andy" autocomplete="given-name" autocapitalize="words">`)}
    <div class="actions">
      <span class="spacer"></span>
      <button type="button" data-action="${first ? 'skip-name' : 'close-sheet'}">${first ? 'Nanti saja' : 'Batal'}</button>
      <button type="submit" class="primary">Simpan</button></div>
  </form>`;
}

async function submitName(form) {
  const name = form.elements.namedItem('userName').value.trim().replace(/\s+/g, ' ');
  if (form.dataset.first && !name) return toast('Isi namamu, atau ketuk Nanti saja');
  await saveSetting('userName', name);
  await saveSetting('nameAsked', true);
  closeSheet();
  toast(name ? `Hai, ${name}! 👋` : 'Nama dihapus');
  render();
}

function viewMore() {
  const cats = categories();
  const lastBackup = state.settings.lastBackupAt;
  const chips = (kind) => cats[kind].map((c) => `<span class="chip">${esc(c)}<button data-action="del-category" data-kind="${kind}" data-name="${esc(c)}" aria-label="Hapus ${esc(c)}">×</button></span>`).join('');
  return `
    <section class="card"><h2>Profil</h2>
      <div class="profile"><span class="avatar" aria-hidden="true">${userName() ? esc(userName().charAt(0).toUpperCase()) : '😺'}</span>
        <div><strong>${userName() ? esc(userName()) : 'Belum ada nama'}</strong><small class="muted">Dipakai untuk sapaan di Beranda</small></div>
        <button data-action="edit-name">Ubah</button></div>
    </section>

    ${themePicker()}

    <section class="card"><h2>Ekspor & backup</h2>
      <p class="muted">Data hanya tersimpan di HP ini. Simpan backup secara berkala, misalnya ke Google Drive, agar tidak hilang saat ganti HP atau data browser dihapus.</p>
      <div class="stack">
        <button class="primary" data-action="export-xlsx">Ekspor ke Excel (.xlsx)</button>
        <button data-action="backup-json">Backup data (.json)</button>
        <button data-action="restore-json">Pulihkan dari backup</button>
      </div>
      <p class="muted small">${lastBackup ? `Backup terakhir: ${L.fmtDate(L.toISODate(new Date(lastBackup)))}` : 'Belum pernah backup.'}</p>
      <input type="file" id="restore-file" accept="application/json,.json" hidden>
    </section>

    <section class="card"><h2>Harga emas</h2>
      <form data-form="gold" class="inline">
        ${field('Selisih harga emas fisik (%)', `<input name="premium" inputmode="decimal" value="${esc(String(premium()).replace('.', ','))}">`)}
        <button type="submit">Simpan</button>
      </form>
      <p class="muted small">Harga otomatis mengikuti harga emas dunia${state.settings.prices?.gold ? ` (sekarang ${L.fmtIDR(state.settings.prices.gold.idrPerOz / L.GRAMS_PER_TROY_OUNCE)}/gram)` : ''}. Emas batangan seperti Antam biasanya lebih mahal beberapa persen: isi selisihnya di sini, atau pilih harga manual di tiap emas.</p>
    </section>

    <section class="card"><h2>Kategori pengeluaran</h2><div class="chips">${chips('expense')}</div>
      <form data-form="category" data-kind="expense" class="inline"><input name="name" maxlength="40" placeholder="Kategori baru" required><button type="submit">Tambah</button></form>
    </section>
    <section class="card"><h2>Kategori pemasukan</h2><div class="chips">${chips('income')}</div>
      <form data-form="category" data-kind="income" class="inline"><input name="name" maxlength="40" placeholder="Kategori baru" required><button type="submit">Tambah</button></form>
    </section>

    <section class="card"><h2>Penyimpanan</h2>
      <p class="muted" id="storage-info">Memeriksa…</p>
      <button class="danger" data-action="wipe-all">Hapus semua data</button>
    </section>

    <p class="footnote">Uangku 2 ${APP_VERSION} · data tidak dikirim ke mana pun. Hanya nama koin yang dikirim ke CoinGecko untuk mengambil harga.</p>
    <div class="center"><button data-action="check-update">Periksa update</button></div>
    <p class="copyright">Copyright by warclorf</p>`;
}

async function showStorageInfo() {
  const el = $('#storage-info');
  if (!el || !navigator.storage) { if (el) el.textContent = ''; return; }
  const persisted = await navigator.storage.persisted?.();
  const est = await navigator.storage.estimate?.();
  const used = est?.usage ? `${(est.usage / 1024).toFixed(0)} KB terpakai. ` : '';
  el.textContent = `${used}${persisted ? 'Browser tidak akan menghapus data ini otomatis.' : 'Browser bisa menghapus data saat memori penuh. Pasang aplikasi di layar utama dan rutin backup.'}`;
}

// ---------- forms ----------

function field(label, input, hint = '') {
  return `<label class="field"><span>${label}</span>${input}${hint ? `<small>${hint}</small>` : ''}</label>`;
}

function moneyInput(name, value, required = false, placeholder = '0') {
  return `<input name="${name}" class="money" inputmode="numeric" autocomplete="off" value="${Number.isFinite(value) ? L.fmtMoneyInput(Math.round(value)) : ''}" placeholder="${placeholder}" ${required ? 'required' : ''}>`;
}

function qtyInput(name, value, placeholder = '0', required = false) {
  return `<input name="${name}" inputmode="decimal" autocomplete="off" value="${Number.isFinite(value) ? String(value).replace('.', ',') : ''}" placeholder="${placeholder}" ${required ? 'required' : ''}>`;
}

function categoryOptions(kind, selected) {
  const list = [...categories()[kind]];
  if (selected && !list.includes(selected)) list.unshift(selected);
  return list.map((c) => `<option ${c === selected ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

function accountSelect(selected, hint) {
  const list = tabungan();
  if (!list.length) return '';
  return field('Tabungan / dompet', `<select name="assetId"><option value="">Tidak dikaitkan</option>${list.map((a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`, hint);
}

function kindToggle(kind, withTransfer = false) {
  return `<div class="segmented" role="group" aria-label="Jenis">
    <button type="button" data-action="set-kind" data-kind="expense" aria-pressed="${kind === 'expense'}">Pengeluaran</button>
    <button type="button" data-action="set-kind" data-kind="income" aria-pressed="${kind === 'income'}">Pemasukan</button>
    ${withTransfer ? `<button type="button" data-action="set-kind" data-kind="transfer" aria-pressed="${kind === 'transfer'}">Pindah</button>` : ''}
  </div><input type="hidden" name="kind" value="${kind}">`;
}

function actions(deleteAction, id, extra = '') {
  return `<div class="actions">
    ${deleteAction ? `<button type="button" class="danger" data-action="${deleteAction}" data-id="${id}" ${extra}>Hapus</button>` : ''}
    <span class="spacer"></span>
    <button type="button" data-action="close-sheet">Batal</button>
    <button type="submit" class="primary">Simpan</button></div>`;
}

// The places money can move between: savings and wallets, then gold, shares
// and coins. '' is money from or to outside the app (cash not recorded).
function placeSelect(name, selected) {
  const opt = (a) => `<option value="${a.id}" ${a.id === selected ? 'selected' : ''}>${esc(assetLabel(a))}${a.type === 'tabungan' ? ` · ${L.fmtIDR(a.balance || 0)}` : ''}</option>`;
  return `<select name="${name}">
    <option value="" ${!selected ? 'selected' : ''}>Luar aplikasi / belum dicatat</option>
    ${tabungan().length ? `<optgroup label="Tabungan & Dompet">${tabungan().map(opt).join('')}</optgroup>` : ''}
    ${holdings().length ? `<optgroup label="Emas, Saham & Kripto">${holdings().map(opt).join('')}</optgroup>` : ''}
  </select>`;
}

// One form for spending, income and moving money. Moving money into or out
// of gold, shares or coins is a purchase or a sale: it asks for the quantity
// and the price too. preset (new transfers): { fromId, toId, trade, holdingId }.
function txForm(tx, kind = 'expense', preset = {}) {
  const today = L.todayISO();
  const last = state.settings.lastAssetId ?? '';
  const t = tx ?? {
    kind, amount: NaN, category: '', date: today, note: '', assetId: last,
    fromId: preset.fromId ?? '', toId: preset.toId ?? '', fee: NaN,
  };
  const trade = tx?.tradeId ? tradeOf(tx) : preset.trade ?? null;
  if (trade && !tx) {
    Object.assign(t, { amount: trade.total ?? NaN, date: trade.date, note: trade.note ?? '' });
    if (trade.kind === 'buy') t.toId = preset.holdingId; else t.fromId = preset.holdingId;
  }
  const holdingId = tx?.holdingId ?? preset.holdingId ?? '';
  const editing = !!(tx || trade);
  const transfer = t.kind === 'transfer';
  const del = tx ? actions('delete-tx', tx.id) : trade ? actions('delete-trade', holdingId, `data-trade="${trade.id}"`) : actions('', '');
  return `<form data-form="tx" data-id="${tx?.id ?? ''}">
    <h2>${editing ? 'Ubah transaksi' : 'Catat transaksi'}</h2>
    ${trade && !tx ? '<input type="hidden" name="kind" value="transfer">' : kindToggle(t.kind, true)}
    <input type="hidden" name="tradeId" value="${trade?.id ?? ''}">
    <input type="hidden" name="tradeHolding" value="${trade ? holdingId : ''}">
    <div id="tx-transfer" ${transfer ? '' : 'hidden'}>
      <div class="row2">
        ${field('Dari', placeSelect('fromId', t.fromId))}
        ${field('Ke', placeSelect('toId', t.toId))}
      </div>
    </div>
    <div id="tf-trade" hidden>
      <div class="row2">
        ${field('<span id="qty-label">Jumlah</span>', qtyInput('qty', trade?.qty ?? NaN))}
        ${field('<span id="price-label">Harga</span>', moneyInput('price', trade?.price ?? NaN))}
      </div>
    </div>
    ${field('<span id="amount-label">Jumlah (Rp)</span>', moneyInput('amount', t.amount, !transfer))}
    <p class="muted small field-hint" id="trade-calc" hidden></p>
    <div id="tf-fee" hidden>${field('Biaya transfer/admin (Rp, opsional)', moneyInput('fee', t.fee || NaN), 'Mis. BI-FAST Rp2.500. Dipotong dari akun asal dan dicatat sebagai pengeluaran Biaya Admin Bank.')}</div>
    <div id="tx-plain" ${transfer ? 'hidden' : ''}>
      ${field('Kategori', `<select name="category" ${transfer ? '' : 'required'}>${categoryOptions(t.kind === 'income' ? 'income' : 'expense', t.category)}</select>`)}
      ${accountSelect(t.assetId, 'Saldo yang dipilih ikut bertambah atau berkurang.')}
    </div>
    ${field('Tanggal', `<input type="date" name="date" value="${t.date}" required>`)}
    ${field('Catatan', `<input name="note" maxlength="120" value="${esc(t.note)}" placeholder="${transfer ? 'mis. isi saldo OVO' : 'mis. makan siang'}">`)}
    <p class="muted small" id="transfer-hint" ${transfer ? '' : 'hidden'}>Pindah uang tidak dihitung sebagai pemasukan atau pengeluaran, jadi sisa uang bulanan tidak berubah. Memindah ke emas, saham atau kripto tercatat sebagai pembelian.</p>
    ${t.recurringId ? '<p class="muted small">Dicatat otomatis dari transaksi rutin. Mengubahnya di sini tidak mengubah jadwal rutinnya.</p>' : ''}
    ${del}
  </form>`;
}

// Shows the fields the chosen kind and places need.
function syncTxForm(form) {
  const kind = form.elements.namedItem('kind').value;
  const transfer = kind === 'transfer';
  const show = (sel, on) => { const el = $(sel, form); if (el) el.hidden = !on; };
  show('#tx-transfer', transfer);
  show('#tx-plain', !transfer);
  show('#transfer-hint', transfer);
  form.elements.namedItem('category').required = !transfer;
  const from = transfer ? assetOf(form.elements.namedItem('fromId').value) : null;
  const to = transfer ? assetOf(form.elements.namedItem('toId').value) : null;
  const h = L.isHolding(from) ? from : L.isHolding(to) ? to : null;
  show('#tf-trade', !!h);
  show('#trade-calc', !!h);
  show('#tf-fee', from?.type === 'tabungan');
  form.dataset.holdingType = h?.type ?? '';
  const amount = form.elements.namedItem('amount');
  amount.required = !h;
  $('#amount-label', form).textContent = h ? (h === to ? 'Total bayar (Rp)' : 'Total diterima (Rp)') : 'Jumlah (Rp)';
  form.elements.namedItem('note').placeholder = !transfer ? 'mis. makan siang' : h ? (h === to ? 'mis. beli di Pegadaian' : 'mis. jual untuk DP') : 'mis. isi saldo OVO';
  if (!h) amount.placeholder = '0';
  if (h) {
    const u = L.UNITS[h.type];
    $('#qty-label', form).textContent = `Jumlah (${u.qty})`;
    $('#price-label', form).textContent = `Harga per ${u.price} (Rp)`;
    const now = L.unitPrice(h, state.settings.prices, premium());
    form.elements.namedItem('price').placeholder = now > 0 ? L.fmtMoneyInput(Math.round(now)) : '0';
    updateTradeCalc(form);
  }
}

function updateTradeCalc(form) {
  const el = $('#trade-calc', form);
  const type = form.dataset.holdingType;
  if (!el || !type) return;
  const u = L.UNITS[type];
  const s = L.solveTrade(type, L.parseQty(form.elements.namedItem('qty').value), L.parseMoney(form.elements.namedItem('price').value), L.parseMoney(form.elements.namedItem('amount').value));
  const amount = form.elements.namedItem('amount');
  amount.placeholder = s && !amount.value && !amountsHidden ? L.fmtMoneyInput(s.total) : '0';
  el.textContent = s
    ? mask(`${L.fmtQty(s.qty, u.frac)} ${u.qty} × ${L.fmtIDR(s.price)}/${u.price}${type === 'saham' ? ' × 100 lembar' : ''} = ${L.fmtIDR(s.total)}`)
    : `Isi dua dari tiga: jumlah, harga per ${u.price}, atau total. Yang ketiga dihitung otomatis.`;
}

function assetTypePicker() {
  return `<div class="sheet-pad"><h2>Tambah aset</h2><div class="typegrid">
    ${L.ASSET_TYPES.map((t) => `<button type="button" data-action="pick-asset-type" data-type="${t.id}"><span>${t.icon}</span>${t.label}</button>`).join('')}
  </div><p class="muted small">Tabungan & Dompet: rekening bank, dompet digital (OVO, GoPay, DANA, Saqu) dan uang tunai.</p>
  <div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Batal</button></div></div>`;
}

const feeRuleOf = (assetId) => state.recurring.find((r) => r.feeFor === assetId) ?? null;

function adminFeeFields(asset) {
  const rule = asset ? feeRuleOf(asset.id) : null;
  const today = L.todayISO();
  let hint = `Dipotong otomatis dari saldo setiap bulan, tercatat sebagai pengeluaran ${L.ADMIN_CATEGORY}. Isi tanggal 31 untuk akhir bulan. Kosongkan bila tidak ada potongan.`;
  if (rule && !rule.active) hint = 'Potongan ini sedang dijeda di menu Rutin.';
  else if (rule) {
    const next = L.nextOccurrence(rule, rule.lastGenerated ?? L.addDays(today, -1));
    if (next) hint = `Potongan berikutnya ${L.fmtDate(next)}. Kosongkan untuk berhenti memotong; potongan yang sudah tercatat tetap disimpan.`;
  }
  return `<div class="row2">
      ${field('Admin per bulan (Rp)', moneyInput('adminFee', rule?.amount ?? NaN))}
      ${field('Tanggal potong', `<input type="number" name="adminDay" min="1" max="31" inputmode="numeric" value="${rule?.day ?? 1}">`)}
    </div><p class="muted small field-hint">${hint}</p>`;
}

// A new gold, share or coin holding starts with what is held now.
function firstTradeFields(type) {
  const u = L.UNITS[type];
  const accounts = tabungan();
  return `<fieldset class="field box"><legend>Kepemilikan sekarang</legend>
    <div class="row2">
      ${field(`Jumlah (${u.qty})`, qtyInput('qty', NaN, '0', true))}
      ${field(`Harga beli per ${u.price} (Rp)`, moneyInput('buyPrice', NaN))}
    </div>
    ${field('Total harga beli (Rp)', moneyInput('total', NaN), `Isi harga per ${u.price} atau totalnya untuk menghitung harga rata-rata dan untung/rugi. Boleh dikosongkan bila lupa.`)}
    <div class="row2">
      ${field('Tanggal beli', `<input type="date" name="date" value="${L.todayISO()}" required>`)}
      ${accounts.length ? field('Dibayar dari', `<select name="payFrom"><option value="">Sudah dimiliki</option>${accounts.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('')}</select>`) : ''}
    </div>
    <p class="muted small">Pilih "Dibayar dari" bila baru membeli: saldonya ikut berkurang. Pembelian berikutnya dicatat lewat tombol + Beli di aset ini; harga rata-ratanya dihitung ulang otomatis.</p>
  </fieldset>`;
}

function assetForm(a, type) {
  const t = a?.type ?? type;
  const x = a ?? {};
  let fields = '';
  switch (t) {
    case 'tabungan':
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name)}" placeholder="mis. BSI, Mandiri, OVO, Saqu, Tunai" required>`)
        + field('Saldo saat ini (Rp)', moneyInput('balance', x.balance ?? NaN, true), 'Transaksi dan pindah uang yang dikaitkan ke sini akan mengubah saldonya.')
        + adminFeeFields(a);
      break;
    case 'emas':
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="mis. Emas Menikah, Antam" required>`)
        + `<fieldset class="field"><legend>Harga sekarang per gram</legend>
            <label class="radio"><input type="radio" name="priceMode" value="auto" ${x.priceMode !== 'manual' ? 'checked' : ''}> Otomatis (harga emas dunia${premium() ? ` + ${String(premium()).replace('.', ',')}%` : ''})</label>
            <label class="radio"><input type="radio" name="priceMode" value="manual" ${x.priceMode === 'manual' ? 'checked' : ''}> Manual (harga jual/buyback hari ini)</label></fieldset>`
        + field('Harga manual per gram (Rp)', moneyInput('manualPrice', x.manualPrice ?? NaN), 'Dipakai bila memilih Manual, atau bila harga otomatis belum ada. Isi harga jual hari ini agar terlihat nilai riilnya.');
      break;
    case 'saham':
      fields = field('Kode saham', `<input name="ticker" maxlength="8" value="${esc(x.ticker ?? '')}" placeholder="mis. BBCA" autocapitalize="characters" required>`)
        + field('Nama (opsional)', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}">`)
        + field('Harga terakhir per lembar (Rp)', moneyInput('price', x.price ?? NaN),
          `Diisi manual dari aplikasi sekuritas${x.ticker ? `, atau <a href="https://www.google.com/finance/quote/${encodeURIComponent(x.ticker)}:IDX" target="_blank" rel="noopener noreferrer">cek di Google Finance</a>` : ''}.`);
      break;
    case 'kripto':
      fields = `<input type="hidden" name="coinId" value="${esc(x.coinId ?? '')}"><input type="hidden" name="coinSymbol" value="${esc(x.coinSymbol ?? '')}">`
        + field('Koin', `<div class="coinpick"><input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="Cari: bitcoin, eth, sol…" required>
            <button type="button" data-action="coin-search">Cari</button></div>`,
          x.coinId ? `Terpilih: ${esc(x.name)} (${esc((x.coinSymbol || '').toUpperCase())})` : 'Pilih koin agar harganya terambil otomatis.')
        + `<div class="chips" id="coin-results">${POPULAR_COINS.map(coinChip).join('')}</div>`;
      break;
    default:
      fields = field('Nama', `<input name="name" maxlength="60" value="${esc(x.name ?? '')}" placeholder="mis. Piutang, Kendaraan, Reksa dana" required>`)
        + field('Nilai (Rp)', moneyInput('value', x.value ?? NaN, true));
  }
  if (!a && L.isHolding(t)) fields += firstTradeFields(t);
  return `<form data-form="asset" data-id="${a?.id ?? ''}" data-type="${t}">
    <h2>${a ? 'Ubah' : 'Tambah'} ${L.assetType(t).label.toLowerCase()}</h2>
    ${fields}
    ${field('Catatan (opsional)', `<input name="note" maxlength="120" value="${esc(x.note ?? '')}">`)}
    ${actions(a ? 'delete-asset' : '', a?.id)}
  </form>`;
}

// Gold, shares or coins: what is held, its average price and value, and the
// purchases and sales behind them.
function holdingDetail(a) {
  const p = state.settings.prices;
  const u = L.UNITS[a.type];
  const h = L.holding(a);
  const v = valueOf(a);
  const unit = L.unitPrice(a, p, premium());
  const cost = L.assetCost(a);
  let source = '';
  if (a.type === 'emas') source = a.priceMode === 'manual' && a.manualPrice > 0 ? 'manual' : p?.gold?.idrPerOz > 0 ? `otomatis${premium() ? ` +${String(premium()).replace('.', ',')}%` : ''}` : 'manual';
  if (a.type === 'saham') source = a.price ? (a.priceAt ? `diisi ${L.fmtDate(a.priceAt)}` : 'manual') : 'harga rata-rata';
  if (a.type === 'kripto') source = p?.crypto?.[a.coinId] ? `CoinGecko, ${L.fmtAgo(p.crypto[a.coinId].at)}` : 'belum ada';
  const qtyText = `${L.fmtQty(h.qty, u.frac)} ${a.type === 'kripto' ? esc((a.coinSymbol || '').toUpperCase()) : u.qty}${a.type === 'saham' ? ` (${L.fmtQty(h.qty * 100, 0)} lembar)` : ''}`;
  const rows = [
    ['Jumlah', qtyText],
    ['Harga rata-rata beli', h.avgPrice ? `${L.fmtIDR(h.avgPrice)}/${u.price}` : '—'],
    ['Modal', cost != null ? L.fmtIDR(cost) : '—'],
    ['Harga sekarang', unit ? `${L.fmtIDR(unit)}/${u.price} (${source})` : 'belum ada'],
    ['Nilai sekarang', L.fmtIDR(v)],
  ];
  if (cost != null && unit) rows.push(['Untung/rugi', `${signed(Math.round(v - cost))} (${(((v - cost) / cost) * 100).toFixed(1).replace('.', ',')}%)`]);
  if (Math.round(h.realized)) rows.push(['Untung dari penjualan', signed(Math.round(h.realized))]);
  const rek = rekeningGoalOf(a.id);
  if (rek) rows.push(['Untuk target', `${esc(rek.icon)} ${esc(rek.name)}`]);

  const trades = L.sortTrades(a.trades ?? []).reverse();
  const txOf = (tr) => (tr.txId ? state.transactions.find((t) => t.id === tr.txId) : null);
  const other = (tr) => { const t = txOf(tr); if (!t) return ''; const id = tr.kind === 'buy' ? t.fromId : t.toId; return id ? ` · ${tr.kind === 'buy' ? 'dari' : 'ke'} ${esc(assetName(id))}` : ''; };
  return `<div class="sheet-pad">
    <h2>${assetIcon(a)} ${esc(assetLabel(a))}</h2>
    <div class="goal-nums big"><strong>${L.fmtIDR(v)}</strong>${cost != null && unit ? `<span>${signed(Math.round(v - cost))}</span>` : ''}</div>
    <dl class="facts">${rows.map(([k, val]) => `<dt>${k}</dt><dd>${val}</dd>`).join('')}</dl>
    <div class="stack2">
      <button class="primary" data-action="trade-new" data-dir="buy" data-id="${a.id}">+ Beli</button>
      <button data-action="trade-new" data-dir="sell" data-id="${a.id}" ${h.qty > 0 ? '' : 'disabled'}>− Jual</button>
      <button data-action="edit-asset" data-id="${a.id}">${a.type === 'kripto' ? 'Ubah' : 'Ubah harga & nama'}</button>
      ${a.type !== 'saham' ? '<button data-action="refresh-prices">↻ Harga terbaru</button>' : ''}
    </div>
    <h3 class="sub">Riwayat beli & jual</h3>
    ${trades.length ? `<ul class="rows">${trades.map((tr) => `
      <li data-action="edit-trade" data-id="${a.id}" data-trade="${tr.id}"><div><strong>${tr.kind === 'buy' ? 'Beli' : 'Jual'} ${L.fmtQty(tr.qty, u.frac)} ${u.qty}</strong>
        <small>${L.fmtDate(tr.date)}${tr.price ? ` · ${L.fmtIDR(tr.price)}/${u.price}` : ''}${other(tr)}${tr.note ? ` · ${esc(tr.note)}` : ''}</small></div>
        <span class="${tr.kind === 'buy' ? '' : 'pos'}">${tr.total != null ? `${tr.kind === 'buy' ? '' : '+'}${L.fmtIDR(tr.total)}` : '<small>harga tidak dicatat</small>'}</span></li>`).join('')}</ul>` : '<p class="muted small">Belum ada catatan.</p>'}
    <div class="actions"><span class="spacer"></span><button type="button" data-action="close-sheet">Tutup</button></div>
  </div>`;
}

function coinChip(c) {
  return `<button type="button" class="chip pick" data-action="coin-pick" data-id="${esc(c.id)}" data-name="${esc(c.name)}" data-symbol="${esc(c.symbol)}">${esc(c.name)} <small>${esc(c.symbol.toUpperCase())}</small></button>`;
}

function ruleForm(r) {
  const x = r ?? { kind: 'income', name: '', amount: NaN, category: 'Gaji', freq: 'monthly', day: 1, month: 1, startDate: L.todayISO(), endDate: '', assetId: '', active: true };
  return `<form data-form="rule" data-id="${r?.id ?? ''}">
    <h2>${r ? 'Ubah' : 'Tambah'} transaksi rutin</h2>
    ${kindToggle(x.kind)}
    ${field('Nama', `<input name="name" maxlength="60" value="${esc(x.name)}" placeholder="mis. Gaji, Listrik, Kos" required>`)}
    ${field('Jumlah (Rp)', moneyInput('amount', x.amount, true))}
    ${field('Kategori', `<select name="category" required>${categoryOptions(x.kind, x.category)}</select>`)}
    <div class="row2">
      ${field('Berulang', `<select name="freq"><option value="monthly" ${x.freq === 'monthly' ? 'selected' : ''}>Setiap bulan</option><option value="yearly" ${x.freq === 'yearly' ? 'selected' : ''}>Setiap tahun</option></select>`)}
      ${field('Tanggal', `<input type="number" name="day" min="1" max="31" value="${x.day}" required>`)}
    </div>
    <div id="rule-month" ${x.freq === 'yearly' ? '' : 'hidden'}>${field('Bulan', `<select name="month">${L.MONTHS.map((m, i) => `<option value="${i + 1}" ${x.month === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select>`)}</div>
    <div class="row2">
      ${field('Mulai', `<input type="date" name="startDate" value="${x.startDate}" required>`)}
      ${field('Berakhir (opsional)', `<input type="date" name="endDate" value="${x.endDate ?? ''}">`)}
    </div>
    ${accountSelect(x.assetId, 'Saldo tabungan ini ikut berubah setiap kali tercatat.')}
    <label class="radio"><input type="checkbox" name="active" ${x.active ? 'checked' : ''}> Aktif</label>
    <p class="muted small">${x.feeFor ? `Ini potongan admin tabungan ${esc(assetName(x.feeFor))}; jumlah dan tanggalnya juga bisa diubah dari menu Aset.` : 'Bila tanggal mulai sudah lewat, transaksi untuk tanggal-tanggal yang terlewat ikut dicatat.'}</p>
    ${actions(r ? 'delete-rule' : '', r?.id)}
  </form>`;
}

// ---------- sheet (bottom dialog) ----------

const sheet = () => $('#sheet');

function openSheet(html, focusSelector) {
  $('#sheet-body').innerHTML = mask(html);
  const dlg = sheet();
  if (!dlg.open) {
    dlg.showModal();
    history.pushState({ sheet: true }, '');
  }
  $('#sheet-body').scrollTop = 0;
  const txf = $('#sheet-body form[data-form="tx"]');
  if (txf) syncTxForm(txf);
  if (focusSelector) $(focusSelector, dlg)?.focus();
}

function closeSheet() {
  if (sheet().open) sheet().close();
}

// ---------- saving ----------

function formValues(form) {
  return Object.fromEntries(new FormData(form).entries());
}

async function afterSave(message) {
  await reloadData();
  await persistStorage();
  closeSheet();
  toast(message);
  render();
  scheduleSnapshot();
}

async function submitTx(form) {
  const v = formValues(form);
  if (!L.isISODate(v.date)) return toast('Tanggal tidak valid');
  const old = state.transactions.find((t) => t.id === form.dataset.id) ?? null;
  if (v.kind === 'transfer') return submitTransfer(form, v, old);
  const amount = L.parseMoney(v.amount);
  if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
  const base = { ...(old ?? { id: newId(), createdAt: Date.now() }) };
  // An income or expense is no transfer: drop what a transfer had.
  for (const k of ['fromId', 'toId', 'fee', 'tradeId', 'holdingId']) delete base[k];
  const tx = {
    ...base,
    kind: v.kind === 'income' ? 'income' : 'expense', amount, category: v.category, date: v.date,
    note: v.note.trim(), assetId: v.assetId || null, updatedAt: Date.now(),
  };
  if (old?.tradeId) {
    if (!confirm('Transaksi ini adalah pembelian/penjualan aset. Mengubahnya menjadi pemasukan atau pengeluaran akan menghapus catatan beli/jualnya. Lanjutkan?')) return;
    await db.commitTransfer({ dropTrade: { assetId: old.holdingId, tradeId: old.tradeId }, oldTxId: old.id, tx });
  } else {
    await db.saveTransaction(tx);
  }
  if (!old) await saveSetting('lastAssetId', tx.assetId ?? '');
  await afterSave(old ? 'Transaksi diubah' : 'Transaksi dicatat');
}

async function submitTransfer(form, v, old) {
  const from = assetOf(v.fromId);
  const to = assetOf(v.toId);
  const now = Date.now();
  if (v.fromId && v.fromId === v.toId) return toast('Asal dan tujuan tidak boleh sama');
  if (L.isHolding(from) && L.isHolding(to)) return toast('Dari emas/saham/kripto ke aset sejenis: catat penjualan ke rekening dulu, lalu pembeliannya.');
  const h = L.isHolding(from) ? from : L.isHolding(to) ? to : null;
  const prevTradeId = v.tradeId || old?.tradeId || null;
  const prevHolding = v.tradeHolding || old?.holdingId || null;
  const note = v.note.trim();

  if (!h) {
    if (!from || !to) return toast('Pilih asal dan tujuan');
    const amount = L.parseMoney(v.amount);
    if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
    const fee = from.type === 'tabungan' ? L.parseMoney(v.fee) || 0 : 0;
    const tx = {
      id: old?.id ?? newId(), createdAt: old?.createdAt ?? now, updatedAt: now,
      kind: 'transfer', amount, fee, fromId: from.id, toId: to.id, date: v.date, note,
    };
    if (prevTradeId && !confirm('Catatan beli/jual aset dari transaksi ini akan dihapus. Lanjutkan?')) return;
    await db.commitTransfer({ dropTrade: prevTradeId ? { assetId: prevHolding, tradeId: prevTradeId } : null, oldTxId: old?.id ?? null, tx });
    if (fee > 0 && !categories().expense.includes(L.ADMIN_CATEGORY)) {
      const cats = structuredClone(categories());
      cats.expense.splice(Math.max(0, cats.expense.length - 1), 0, L.ADMIN_CATEGORY);
      await saveSetting('categories', cats);
    }
    return afterSave(old ? 'Pindah uang diubah' : `Pindah ${L.fmtIDR(amount)} ke ${assetName(to.id)} dicatat`);
  }

  // A purchase (money into the holding) or a sale (out of it).
  const u = L.UNITS[h.type];
  const kind = h === to ? 'buy' : 'sell';
  const other = kind === 'buy' ? from : to;
  if (other && other.type !== 'tabungan') return toast('Pilih tabungan/dompet, atau Luar aplikasi');
  const s = L.solveTrade(h.type, L.parseQty(v.qty), L.parseMoney(v.price), L.parseMoney(v.amount));
  if (!s) return toast(h.type === 'saham' && L.parseMoney(v.price) > 0 && L.parseMoney(v.amount) > 0 ? 'Total itu bukan kelipatan 1 lot (100 lembar) dengan harga ini' : `Isi dua dari tiga: jumlah, harga per ${u.price}, atau total`);
  if (h.type === 'saham' && !Number.isInteger(s.qty)) return toast('Saham dicatat per lot: isi bilangan bulat');
  const oldTrade = prevTradeId ? assetOf(prevHolding)?.trades?.find((t) => t.id === prevTradeId) : null;
  const tradeId = prevTradeId ?? newId();
  const txId = other ? old?.id ?? oldTrade?.txId ?? newId() : null;
  const trade = {
    ...(oldTrade ?? { createdAt: now }), id: tradeId, date: v.date, kind,
    qty: s.qty, price: s.price, total: s.total, note, txId,
  };
  const after = { ...h, trades: [...(h.trades ?? []).filter((t) => t.id !== tradeId), trade] };
  if (L.holding(after).short) return toast(`${assetLabel(h)} tidak cukup: penjualan melebihi jumlah yang dimiliki pada tanggal itu`);
  const moved = prevHolding && prevHolding !== h.id ? assetOf(prevHolding) : null;
  if (moved && L.holding({ ...moved, trades: moved.trades.filter((t) => t.id !== tradeId) }).short) return toast(`Tidak bisa: penjualan ${assetLabel(moved)} jadi melebihi jumlah yang dimiliki`);
  const fee = kind === 'buy' && other ? L.parseMoney(v.fee) || 0 : 0;
  const tx = other ? {
    id: txId, createdAt: old?.createdAt ?? now, updatedAt: now, kind: 'transfer', amount: s.total, fee,
    fromId: kind === 'buy' ? other.id : h.id, toId: kind === 'buy' ? h.id : other.id,
    date: v.date, note, tradeId, holdingId: h.id,
  } : null;
  await db.commitTransfer({
    putTrade: { assetId: h.id, trade },
    dropTrade: moved ? { assetId: moved.id, tradeId } : null,
    oldTxId: old?.id ?? oldTrade?.txId ?? null,
    tx,
  });
  if (!state.settings.prices && h.type !== 'saham') refreshPrices();
  return afterSave(`${kind === 'buy' ? 'Pembelian' : 'Penjualan'} ${L.fmtQty(s.qty, u.frac)} ${u.qty} ${assetLabel(h)} dicatat`);
}

async function submitAsset(form) {
  const v = formValues(form);
  const type = form.dataset.type;
  const old = state.assets.find((a) => a.id === form.dataset.id);
  const money = (k) => { const n = L.parseMoney(v[k]); return Number.isFinite(n) ? n : null; };
  const a = { ...(old ?? { id: newId(), type, createdAt: Date.now() }), note: (v.note ?? '').trim(), updatedAt: Date.now() };
  switch (type) {
    case 'tabungan':
      a.name = v.name.trim();
      a.balance = money('balance') ?? 0;
      break;
    case 'emas':
      a.name = v.name.trim();
      a.priceMode = v.priceMode === 'manual' ? 'manual' : 'auto';
      a.manualPrice = money('manualPrice');
      if (a.priceMode === 'manual' && !(a.manualPrice > 0)) return toast('Isi harga manual per gram');
      break;
    case 'saham': {
      a.ticker = v.ticker.trim().toUpperCase();
      a.name = v.name.trim();
      if (!a.ticker) return toast('Isi kode saham');
      const price = money('price');
      if (price !== (old?.price ?? null)) a.priceAt = L.todayISO();
      a.price = price;
      break;
    }
    case 'kripto':
      a.name = v.name.trim();
      a.coinId = v.coinId;
      a.coinSymbol = v.coinSymbol;
      if (!a.coinId) return toast('Pilih koinnya dari daftar, agar harganya bisa diambil');
      break;
    default:
      a.name = v.name.trim();
      a.value = money('value') ?? 0;
  }
  if (!a.name && type !== 'saham') return toast('Isi nama aset');

  if (L.isHolding(type) && !old) {
    // What is held now: one purchase, paid from an account or held already.
    const u = L.UNITS[type];
    const qty = L.parseQty(v.qty);
    if (!(qty > 0)) return toast(`Isi jumlah ${u.qty}`);
    if (type === 'saham' && !Number.isInteger(qty)) return toast('Saham dicatat per lot: isi bilangan bulat');
    const s = L.solveTrade(type, qty, L.parseMoney(v.buyPrice), L.parseMoney(v.total));
    const payFrom = assetOf(v.payFrom);
    if (payFrom && !s) return toast(`Isi harga per ${u.price} atau total yang dibayar`);
    if (!L.isISODate(v.date)) return toast('Tanggal tidak valid');
    const txId = payFrom ? newId() : null;
    const trade = { id: newId(), createdAt: Date.now(), date: v.date, kind: 'buy', qty, price: s?.price ?? null, total: s?.total ?? null, note: payFrom ? '' : 'Saldo awal', txId };
    a.trades = [];
    const tx = payFrom ? {
      id: txId, createdAt: Date.now(), kind: 'transfer', amount: s.total, fee: 0, fromId: payFrom.id, toId: a.id,
      date: v.date, note: '', tradeId: trade.id, holdingId: a.id,
    } : null;
    await db.commitTransfer({ asset: a, putTrade: { assetId: a.id, trade }, tx });
  } else if (type === 'tabungan') {
    const fee = L.parseMoney(v.adminFee);
    const day = Number(v.adminDay);
    if (fee > 0 && !(Number.isInteger(day) && day >= 1 && day <= 31)) return toast('Tanggal potong harus 1 sampai 31');
    const oldRule = feeRuleOf(a.id);
    const rule = L.adminFeeRule(a, fee, day, oldRule, L.todayISO(), newId(), Date.now());
    if (rule && !categories().expense.includes(rule.category)) {
      const cats = structuredClone(categories());
      cats.expense.splice(Math.max(0, cats.expense.length - 1), 0, rule.category);
      await saveSetting('categories', cats);
    }
    await db.saveAssetWithFee(a, rule, oldRule?.id);
  } else {
    await db.put('assets', a);
  }
  await reloadData();
  await runRecurring();
  await persistStorage();
  if (old && L.isHolding(a)) openSheet(holdingDetail(assetOf(a.id))); else closeSheet();
  toast(old ? 'Aset diubah' : 'Aset ditambahkan');
  render();
  scheduleSnapshot();
  if (pricesStale()) refreshPrices();
}

async function submitRule(form) {
  const v = formValues(form);
  const amount = L.parseMoney(v.amount);
  const day = Number(v.day);
  if (!v.name.trim()) return toast('Isi nama');
  if (!(amount > 0)) return toast('Isi jumlah lebih dari 0');
  if (!(day >= 1 && day <= 31)) return toast('Tanggal harus 1 sampai 31');
  if (!L.isISODate(v.startDate)) return toast('Tanggal mulai tidak valid');
  if (v.endDate && (!L.isISODate(v.endDate) || v.endDate < v.startDate)) return toast('Tanggal berakhir harus sesudah tanggal mulai');
  const old = state.recurring.find((r) => r.id === form.dataset.id);
  const today = L.todayISO();
  const rule = {
    ...(old ?? { id: newId(), createdAt: Date.now(), lastGenerated: null }),
    kind: v.kind === 'income' ? 'income' : 'expense', name: v.name.trim(), amount, category: v.category,
    freq: v.freq === 'yearly' ? 'yearly' : 'monthly', day, month: Number(v.month) || 1,
    startDate: v.startDate, endDate: v.endDate || null, assetId: v.assetId || null, active: v.active === 'on', updatedAt: Date.now(),
  };
  // Resuming a paused rule does not record what was missed while it was paused.
  if (old && !old.active && rule.active) {
    const yesterday = L.addDays(today, -1);
    if (!rule.lastGenerated || rule.lastGenerated < yesterday) rule.lastGenerated = yesterday;
  }
  const due = L.dueOccurrences(rule, today);
  if (due.length > 1 && !confirm(`Akan mencatat ${due.length} transaksi untuk tanggal yang sudah lewat (${L.fmtDate(due[0])} sampai ${L.fmtDate(due[due.length - 1])}). Lanjutkan?`)) return;
  await db.put('recurring', rule);
  state.recurring = await db.getAll('recurring');
  await runRecurring();
  await persistStorage();
  closeSheet();
  if (!due.length) toast(old ? 'Transaksi rutin diubah' : 'Transaksi rutin ditambahkan');
  render();
  scheduleSnapshot();
}

let persistAsked = false;
async function persistStorage() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  try { await navigator.storage.persist(); } catch { /* not granted */ }
}

// ---------- export and backup ----------

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function workbook() {
  const p = state.settings.prices;
  const today = L.todayISO();
  const nw = L.netWorth(state.assets, p, premium());
  const sum = L.monthSummary(state.transactions, L.ymOf(today));
  const kind = (k) => ({ income: 'Pemasukan', expense: 'Pengeluaran', transfer: 'Pindah' })[k] ?? k;
  const months = L.allMonths(state.transactions);
  const txs = [...state.transactions].sort((a, b) => a.date.localeCompare(b.date) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const units = { emas: 'gram', saham: 'lembar', kripto: 'koin' };

  const perCategory = [];
  for (const ym of months) {
    for (const c of L.monthSummary(state.transactions, ym).byCategory) perCategory.push([L.fmtMonth(ym), c.category, c.amount]);
  }

  return [
    {
      name: 'Ringkasan',
      columns: [{ header: 'Keterangan', width: 34 }, { header: 'Nilai', width: 20, type: 'money' }],
      rows: [
        ['Tanggal ekspor', today],
        ['Kekayaan bersih (Rp)', Math.round(nw.total)],
        ...nw.byType.map((t) => [`  ${t.label} (Rp)`, Math.round(t.value)]),
        [`Pemasukan ${L.fmtMonth(L.ymOf(today))} (Rp)`, sum.income],
        [`Pengeluaran ${L.fmtMonth(L.ymOf(today))} (Rp)`, sum.expense],
        ['Harga emas per gram (Rp)', p?.gold?.idrPerOz ? Math.round((p.gold.idrPerOz / L.GRAMS_PER_TROY_OUNCE) * (1 + premium() / 100)) : null],
      ],
    },
    {
      name: 'Aset',
      columns: [
        { header: 'Jenis', width: 11 }, { header: 'Nama', width: 24 }, { header: 'Kode/Koin', width: 11 },
        { header: 'Jumlah', width: 12, type: 'number' }, { header: 'Satuan', width: 9 },
        { header: 'Harga satuan (Rp)', width: 17, type: 'money' }, { header: 'Nilai (Rp)', width: 17, type: 'money' },
        { header: 'Modal (Rp)', width: 17, type: 'money' }, { header: 'Untung/Rugi (Rp)', width: 17, type: 'money' },
        { header: 'Catatan', width: 24 },
      ],
      rows: state.assets.map((a) => {
        const v = Math.round(L.assetValue(a, p, premium()));
        const cost = L.assetCost(a);
        const up = L.unitPrice(a, p, premium());
        return [
          L.assetType(a.type).label, a.type === 'saham' ? a.name || a.ticker : a.name,
          a.type === 'saham' ? a.ticker : a.type === 'kripto' ? (a.coinSymbol || '').toUpperCase() : '',
          L.quantity(a), units[a.type] ?? '', up == null ? null : Math.round(up), v,
          cost == null ? null : Math.round(cost), cost == null ? null : Math.round(v - cost), a.note,
        ];
      }),
    },
    {
      name: 'Transaksi',
      columns: [
        { header: 'Tanggal', width: 12, type: 'date' }, { header: 'Jenis', width: 13 }, { header: 'Kategori', width: 20 },
        { header: 'Jumlah (Rp)', width: 16, type: 'money' }, { header: 'Akun / Dari', width: 18 }, { header: 'Ke', width: 18 },
        { header: 'Biaya (Rp)', width: 12, type: 'money' }, { header: 'Catatan', width: 30 }, { header: 'Rutin', width: 7 },
      ],
      rows: txs.map((t) => (t.kind === 'transfer'
        ? [t.date, kind(t.kind), t.tradeId ? 'Beli/jual aset' : 'Pindah uang', t.amount, t.fromId ? assetName(t.fromId) : 'Luar aplikasi', t.toId ? assetName(t.toId) : 'Luar aplikasi', t.fee || null, txTitle(t), '']
        : [t.date, kind(t.kind), t.category, t.amount, t.assetId ? assetName(t.assetId) : '', '', null, t.note, t.recurringId ? 'Ya' : ''])),
    },
    {
      name: 'Beli & Jual',
      columns: [
        { header: 'Tanggal', width: 12, type: 'date' }, { header: 'Aset', width: 22 }, { header: 'Jenis', width: 8 },
        { header: 'Jumlah', width: 12, type: 'number' }, { header: 'Satuan', width: 8 }, { header: 'Harga satuan (Rp)', width: 17, type: 'money' },
        { header: 'Total (Rp)', width: 16, type: 'money' }, { header: 'Dari/ke akun', width: 18 }, { header: 'Catatan', width: 24 },
      ],
      rows: holdings().flatMap((a) => L.sortTrades(a.trades ?? []).map((tr) => {
        const t = tr.txId ? state.transactions.find((x) => x.id === tr.txId) : null;
        const acc = t ? (tr.kind === 'buy' ? t.fromId : t.toId) : null;
        return [tr.date, assetLabel(a), tr.kind === 'buy' ? 'Beli' : 'Jual', tr.qty, L.UNITS[a.type].qty, tr.price == null ? null : Math.round(tr.price), tr.total, acc ? assetName(acc) : '', tr.note];
      })).sort((a, b) => a[0].localeCompare(b[0])),
    },
    {
      name: 'Bulanan',
      columns: [{ header: 'Bulan', width: 18 }, { header: 'Pemasukan (Rp)', width: 17, type: 'money' }, { header: 'Pengeluaran (Rp)', width: 17, type: 'money' }, { header: 'Selisih (Rp)', width: 17, type: 'money' }],
      rows: months.map((ym) => { const s = L.monthSummary(state.transactions, ym); return [L.fmtMonth(ym), s.income, s.expense, s.net]; }),
    },
    {
      name: 'Per Kategori',
      columns: [{ header: 'Bulan', width: 18 }, { header: 'Kategori', width: 22 }, { header: 'Pengeluaran (Rp)', width: 17, type: 'money' }],
      rows: perCategory,
    },
    {
      name: 'Rutin',
      columns: [
        { header: 'Nama', width: 20 }, { header: 'Jenis', width: 13 }, { header: 'Jumlah (Rp)', width: 16, type: 'money' },
        { header: 'Kategori', width: 18 }, { header: 'Jadwal', width: 26 }, { header: 'Mulai', width: 12, type: 'date' },
        { header: 'Berakhir', width: 12, type: 'date' }, { header: 'Tabungan', width: 16 }, { header: 'Aktif', width: 7 },
      ],
      rows: state.recurring.map((r) => [r.name, kind(r.kind), r.amount, r.category, L.scheduleText(r), r.startDate, r.endDate, r.assetId ? assetName(r.assetId) : '', r.active ? 'Ya' : 'Tidak']),
    },
    {
      name: 'Target',
      columns: [
        { header: 'Target', width: 22 }, { header: 'Jumlah target (Rp)', width: 18, type: 'money' }, { header: 'Terkumpul (Rp)', width: 16, type: 'money' },
        { header: 'Kurang (Rp)', width: 16, type: 'money' }, { header: 'Persen', width: 8, type: 'number' }, { header: 'Bulan target', width: 15 },
        { header: 'Perlu per bulan (Rp)', width: 18, type: 'money' }, { header: 'Status', width: 16 }, { header: 'Disimpan di', width: 40 },
        { header: 'Setoran otomatis (Rp)', width: 18, type: 'money' }, { header: 'Dibuat', width: 12, type: 'date' },
      ],
      rows: state.goals.map((g) => {
        const p = L.goalPlan(g, state.assets, today, valueOf);
        const status = g.done ? 'Selesai' : { achieved: 'Tercapai', overdue: 'Lewat tanggal', behind: 'Tertinggal', ontrack: 'Sesuai jadwal' }[p.status];
        return [
          `${g.icon} ${g.name}`, g.target, Math.round(p.saved), Math.round(p.remaining), Math.floor(p.pct * 100), L.fmtMonth(L.ymOf(g.targetDate)),
          g.done ? null : p.perMonth, status,
          L.goalParts(g, state.assets, valueOf).map((pt) => `${partName(pt)} (${pt.mode === 'kantong' ? 'kantong' : 'seluruhnya'}): ${L.fmtIDR(pt.amount)}`).join('; '),
          g.auto?.active ? g.auto.amount : null, g.startDate,
        ];
      }),
    },
    {
      name: 'Setoran Target',
      columns: [{ header: 'Tanggal', width: 12, type: 'date' }, { header: 'Target', width: 22 }, { header: 'Kantong di', width: 18 }, { header: 'Jumlah (Rp)', width: 16, type: 'money' }, { header: 'Catatan', width: 26 }, { header: 'Otomatis', width: 9 }],
      rows: state.goals.flatMap((g) => (g.entries ?? []).map((e) => [e.date, `${g.icon} ${g.name}`, assetName(e.assetId), e.amount, e.note, e.auto ? 'Ya' : '']))
        .sort((a, b) => a[0].localeCompare(b[0])),
    },
    {
      name: 'Riwayat Kekayaan',
      columns: [{ header: 'Tanggal', width: 12, type: 'date' }, { header: 'Kekayaan bersih (Rp)', width: 20, type: 'money' }],
      rows: state.snapshots.map((s) => [s.date, s.total]),
    },
  ];
}

function exportXlsx() {
  download(buildXlsx(workbook()), `uangku-2-${L.todayISO()}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  toast('File Excel tersimpan di folder Download');
}

async function backupJson() {
  const data = await db.exportAll();
  const json = JSON.stringify({ app: 'keuangan', format: 1, exportedAt: new Date().toISOString(), data }, null, 1);
  download(new TextEncoder().encode(json), `uangku-2-backup-${L.todayISO()}.json`, 'application/json');
  await saveSetting('lastBackupAt', Date.now());
  render();
  toast('Backup tersimpan di folder Download');
}

async function restoreJson(file) {
  let parsed;
  try { parsed = JSON.parse(await file.text()); } catch { return toast('File ini bukan backup yang valid'); }
  const d = parsed?.data;
  if (parsed?.app !== 'keuangan' || !d || !db.STORES.every((s) => Array.isArray(d[s] ?? []))) return toast('File ini bukan backup aplikasi Uangku');
  const n = (d.transactions ?? []).length;
  if (!confirm(`Pulihkan backup dari ${parsed.exportedAt?.slice(0, 10) ?? '?'}? Isinya ${(d.assets ?? []).length} aset dan ${n} transaksi. Semua data di HP ini sekarang akan diganti.`)) return;
  await db.replaceAll(d);
  await loadAll();
  render();
  toast('Backup dipulihkan');
}

async function wipeAll() {
  const answer = prompt('Semua aset, transaksi dan pengaturan akan dihapus dari HP ini. Ketik HAPUS untuk melanjutkan.');
  if (answer?.trim().toUpperCase() !== 'HAPUS') return;
  await db.replaceAll(null);
  await loadAll();
  await saveSetting('categories', L.DEFAULT_CATEGORIES);
  render();
  toast('Semua data dihapus');
}

// ---------- events ----------

async function onAction(el) {
  const id = el.dataset.id;
  switch (el.dataset.action) {
    case 'add-tx': return openSheet(txForm(null, el.dataset.kind ?? 'expense'), 'input[name=amount]');
    case 'spend-range': state.spendMonths = Number(el.dataset.months) || 1; return render();
    case 'spend-cat': return el.dataset.cat ? openSheet(spendCategoryDetail(el.dataset.cat)) : undefined;
    case 'edit-tx': return openSheet(txForm(state.transactions.find((t) => t.id === id)));
    case 'delete-tx': {
      const t = state.transactions.find((x) => x.id === id);
      if (!confirm(t?.tradeId ? 'Hapus transaksi ini? Catatan beli/jual asetnya ikut terhapus.' : 'Hapus transaksi ini?')) return;
      if (t?.tradeId) {
        const h = assetOf(t.holdingId);
        if (h && L.holding({ ...h, trades: h.trades.filter((x) => x.id !== t.tradeId) }).short) return toast(`Tidak bisa: penjualan ${assetLabel(h)} jadi melebihi jumlah yang dimiliki. Hapus penjualannya dulu.`);
      }
      await db.deleteTransaction(id);
      await reloadData();
      closeSheet(); render(); scheduleSnapshot();
      return toast('Transaksi dihapus');
    }
    case 'holding-detail': return openSheet(holdingDetail(assetOf(id)));
    case 'trade-new': {
      const h = assetOf(id);
      const last = assetOf(state.settings.lastAssetId)?.type === 'tabungan' ? state.settings.lastAssetId : '';
      const preset = el.dataset.dir === 'sell' ? { fromId: h.id, toId: last } : { fromId: last, toId: h.id };
      return openSheet(txForm(null, 'transfer', preset), 'input[name=qty]');
    }
    case 'edit-trade': {
      const h = assetOf(id);
      const trade = h?.trades?.find((t) => t.id === el.dataset.trade);
      if (!trade) return;
      const tx = trade.txId ? state.transactions.find((t) => t.id === trade.txId) : null;
      return openSheet(tx ? txForm(tx) : txForm(null, 'transfer', { trade, holdingId: h.id }));
    }
    case 'delete-trade': {
      const h = assetOf(id);
      const trade = h?.trades?.find((t) => t.id === el.dataset.trade);
      if (!trade) return;
      if (L.holding({ ...h, trades: h.trades.filter((t) => t.id !== trade.id) }).short) return toast('Tidak bisa: penjualan jadi melebihi jumlah yang dimiliki. Hapus penjualannya dulu.');
      if (!confirm(`Hapus catatan ${trade.kind === 'buy' ? 'pembelian' : 'penjualan'} ini?`)) return;
      await db.commitTransfer({ dropTrade: { assetId: h.id, tradeId: trade.id }, oldTxId: trade.txId ?? null, tx: null });
      await reloadData();
      openSheet(holdingDetail(assetOf(h.id))); render(); scheduleSnapshot();
      return toast('Catatan dihapus');
    }
    case 'add-asset': return openSheet(assetTypePicker());
    case 'pick-asset-type': return openSheet(assetForm(null, el.dataset.type));
    case 'edit-asset': return openSheet(assetForm(assetOf(id)));
    case 'delete-asset': {
      const linked = state.transactions.filter((t) => t.assetId === id || t.fromId === id || t.toId === id).length;
      const feeRules = state.recurring.filter((r) => r.feeFor === id).map((r) => r.id);
      const goals = goalsUsing(id).length;
      if (!confirm(`Hapus aset ini?${feeRules.length ? ' Potongan admin bulanannya ikut berhenti.' : ''}${goals ? ` ${goals} target masih memakai aset ini; ubah tempat menyimpannya di menu Target.` : ''}${linked ? ` ${linked} transaksi yang terkait tetap disimpan.` : ''}`)) return;
      await db.deleteAsset(id, feeRules);
      await reloadData();
      closeSheet(); render(); scheduleSnapshot();
      return toast('Aset dihapus');
    }
    case 'add-goal': return openSheet(goalForm(null));
    case 'edit-goal': return openSheet(goalForm(goalOf(id)));
    case 'goal-detail': return openSheet(goalDetail(goalOf(id)));
    case 'goal-entry': return openSheet(goalEntryForm(goalOf(id), el.dataset.dir), 'input[name=amount]');
    case 'pick-goal-preset': {
      const form = el.closest('form');
      const nameInput = form.elements.namedItem('name');
      const presetNames = L.GOAL_PRESETS.map((p) => p.name);
      form.elements.namedItem('icon').value = el.dataset.icon;
      // Swap the name only while it is still a preset's, never over one typed by hand.
      if (!nameInput.value.trim() || presetNames.includes(nameInput.value.trim())) nameInput.value = el.dataset.name;
      form.querySelectorAll('[data-action=pick-goal-preset]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
      if (!el.dataset.name) nameInput.focus();
      return;
    }
    case 'goal-entry-del': {
      const g = goalOf(id);
      const entry = g?.entries?.find((e) => e.id === el.dataset.entry);
      if (!entry) return;
      const next = { ...g, entries: g.entries.filter((e) => e.id !== entry.id) };
      if (entry.amount < 0) {
        const asset = assetOf(entry.assetId);
        if (asset && -entry.amount > L.freeBalance(asset, state.goals)) return toast('Saldo bebas tabungan tidak cukup untuk membatalkan penarikan ini');
      }
      if (!confirm(`Hapus catatan ${entry.amount > 0 ? 'setoran' : 'penarikan'} ${L.fmtIDR(Math.abs(entry.amount))} tanggal ${L.fmtDate(entry.date)}?`)) return;
      await db.put('goals', next);
      state.goals = await db.getAll('goals');
      openSheet(goalDetail(next));
      return render();
    }
    case 'goal-done': {
      const g = goalOf(id);
      const held = L.goalParts(g, state.assets, valueOf).filter((pt) => pt.mode === 'kantong' && pt.amount > 0);
      const msg = held.length
        ? `Tandai ${g.name} selesai? Kantongnya dilepas: ${held.map((pt) => `${L.fmtIDR(pt.amount)} di ${assetName(pt.assetId)}`).join(', ')} kembali menjadi saldo bebas. Kalau dananya sudah dipakai, catat pengeluarannya di Transaksi.`
        : `Tandai ${g.name} selesai?`;
      if (!confirm(msg)) return;
      await db.put('goals', { ...g, done: true, doneAt: L.todayISO(), updatedAt: Date.now() });
      state.goals = await db.getAll('goals');
      closeSheet(); render();
      return toast(`${g.name} ditandai selesai`);
    }
    case 'goal-reopen': {
      const g = goalOf(id);
      for (const s of g.sources) {
        const asset = assetOf(s.assetId);
        if (!asset) continue;
        if (s.mode === 'kantong') {
          const held = L.kantongHeld(g, asset.id);
          if (held > L.freeBalance(asset, state.goals)) return toast(`Saldo bebas ${asset.name} tidak cukup untuk kantong ${L.fmtIDR(held)}. Tarik dulu sebagian, lalu coba lagi.`);
        }
        const rek = rekeningGoalOf(asset.id, g.id);
        if (rek) return toast(`${assetLabel(asset)} sudah dipakai target ${rek.name}`);
        if (s.mode === 'rekening' && L.kantongTotal(asset.id, state.goals, g.id) > 0) return toast(`${asset.name} sudah berisi kantong target lain`);
      }
      const reopened = { ...g, done: false, doneAt: null, updatedAt: Date.now() };
      // Deposits missed while it was finished are not made up.
      if (reopened.auto) reopened.auto = { ...reopened.auto, lastGenerated: L.todayISO() };
      await db.put('goals', reopened);
      state.goals = await db.getAll('goals');
      openSheet(goalDetail(reopened)); render();
      return toast(`${g.name} aktif lagi`);
    }
    case 'delete-goal': {
      const g = goalOf(id);
      if (!confirm(`Hapus target ${g.name} beserta riwayat setorannya?${L.kantongSources(g).length ? ' Uang di kantongnya tetap di tabungan sebagai saldo bebas.' : ''}`)) return;
      await db.remove('goals', id);
      state.goals = await db.getAll('goals');
      closeSheet(); render();
      return toast('Target dihapus');
    }
    case 'edit-name': return openSheet(nameForm(false), 'input[name=userName]');
    case 'skip-name':
      await saveSetting('nameAsked', true);
      closeSheet();
      return render();
    case 'add-rule': return openSheet(ruleForm(null));
    case 'edit-rule': return openSheet(ruleForm(state.recurring.find((r) => r.id === id)));
    case 'delete-rule':
      if (!confirm('Hapus transaksi rutin ini? Transaksi yang sudah tercatat tetap disimpan.')) return;
      await db.remove('recurring', id);
      await reloadData();
      closeSheet(); render();
      return toast('Transaksi rutin dihapus');
    case 'set-kind': {
      const form = el.closest('form');
      const kind = el.dataset.kind;
      form.elements.namedItem('kind').value = kind;
      form.querySelectorAll('[data-action=set-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
      if (kind !== 'transfer') form.elements.namedItem('category').innerHTML = categoryOptions(kind, kind === 'income' && form.dataset.form === 'rule' ? 'Gaji' : '');
      if (form.dataset.form === 'tx') syncTxForm(form);
      return;
    }
    case 'coin-search': {
      const form = el.closest('form');
      const q = form.elements.namedItem('name').value.trim();
      if (!q) return toast('Ketik nama atau simbol koin');
      if (!navigator.onLine) return toast('Mencari koin butuh internet');
      el.disabled = true;
      try {
        const coins = await searchCoins(q);
        $('#coin-results').innerHTML = coins.length ? coins.map(coinChip).join('') : '<p class="muted small">Koin tidak ditemukan.</p>';
      } catch (e) {
        toast(`Gagal mencari: ${e.message}`);
      } finally { el.disabled = false; }
      return;
    }
    case 'coin-pick': {
      const form = el.closest('form');
      form.coinId.value = el.dataset.id;
      form.coinSymbol.value = el.dataset.symbol;
      form.elements.namedItem('name').value = el.dataset.name;
      const hint = form.elements.namedItem('name').closest('.field').querySelector('small');
      if (hint) hint.textContent = `Terpilih: ${el.dataset.name} (${el.dataset.symbol.toUpperCase()})`;
      form.querySelectorAll('.chip.pick').forEach((c) => c.classList.toggle('selected', c === el));
      return;
    }
    case 'close-sheet': return closeSheet();
    case 'refresh-prices': return refreshPrices(true);
    case 'month-prev': state.month = L.addMonths(state.month, -1); return render();
    case 'month-next': state.month = L.addMonths(state.month, 1); return render();
    case 'tx-filter': state.txFilter = el.dataset.filter; return render();
    case 'export-xlsx': return exportXlsx();
    case 'backup-json': return backupJson();
    case 'restore-json': return $('#restore-file').click();
    case 'wipe-all': return wipeAll();
    case 'set-theme': {
      const theme = THEMES.find((t) => t.id === el.dataset.theme) ?? THEMES[0];
      try { localStorage.setItem(THEME_KEY, theme.id); } catch { /* storage blocked: lasts this visit */ }
      applyTheme(theme);
      document.querySelectorAll('[data-action=set-theme]').forEach((b) => b.setAttribute('aria-pressed', String(b === el)));
      return;
    }
    case 'check-update': {
      if (!navigator.onLine) return toast('Memeriksa update butuh internet');
      if (!swRegistration) return toast('Update hanya bisa diperiksa dari aplikasi yang terpasang (HTTPS)');
      el.disabled = true;
      try {
        if (await checkForUpdate()) return toast('Versi baru ditemukan. Ketuk tulisan di bagian atas untuk memakainya.');
        return toast(`Sudah versi terbaru (${APP_VERSION})`);
      } catch (e) {
        return toast(`Gagal memeriksa update: ${e?.message ?? e}`);
      } finally { el.disabled = false; }
    }
    case 'del-category': {
      const cats = structuredClone(categories());
      const kind = el.dataset.kind;
      if (cats[kind].length <= 1) return toast('Sisakan minimal satu kategori');
      cats[kind] = cats[kind].filter((c) => c !== el.dataset.name);
      await saveSetting('categories', cats);
      return render();
    }
    default:
  }
}

async function onSubmit(form) {
  switch (form.dataset.form) {
    case 'tx': return submitTx(form);
    case 'asset': return submitAsset(form);
    case 'rule': return submitRule(form);
    case 'category': {
      const name = form.elements.namedItem('name').value.trim();
      const cats = structuredClone(categories());
      const kind = form.dataset.kind;
      if (!name) return;
      if (cats[kind].some((c) => c.toLowerCase() === name.toLowerCase())) return toast('Kategori itu sudah ada');
      cats[kind].push(name);
      await saveSetting('categories', cats);
      return render();
    }
    case 'goal': return submitGoal(form);
    case 'goal-entry': return submitGoalEntry(form);
    case 'profile': return submitName(form);
    case 'gold': {
      const n = L.parseQty(form.premium.value || '0');
      if (!Number.isFinite(n) || n > 100) return toast('Isi persen antara 0 dan 100');
      await saveSetting('goldPremium', n);
      toast('Disimpan');
      render();
      return scheduleSnapshot();
    }
    default:
  }
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = mask(text);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function reportError(e) {
  console.error(e);
  toast(`Terjadi kesalahan: ${e?.message ?? e}`);
}

function installEvents() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    onAction(el).catch(reportError);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target.closest?.('[role="button"][data-action]');
    if (!el || el.tagName === 'BUTTON') return;
    e.preventDefault();
    onAction(el).catch(reportError);
  });
  document.addEventListener('submit', (e) => {
    e.preventDefault();
    onSubmit(e.target).catch(reportError);
  });
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.matches('input.money')) {
      const n = L.parseMoney(t.value);
      t.value = Number.isFinite(n) ? L.fmtMoneyInput(n) : '';
    } else if (t.id === 'tx-search') {
      state.txSearch = t.value;
      renderTxList();
    }
    if (t.form?.dataset.form === 'tx' && ['qty', 'price', 'amount'].includes(t.name)) updateTradeCalc(t.form);
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'freq' && t.form?.dataset.form === 'rule') $('#rule-month').hidden = t.value !== 'yearly';
    if (t.form?.dataset.form === 'tx' && (t.name === 'fromId' || t.name === 'toId')) syncTxForm(t.form);
    if (t.id === 'restore-file' && t.files[0]) {
      restoreJson(t.files[0]).catch(reportError).finally(() => { t.value = ''; });
    }
  });
  const dlg = sheet();
  dlg.addEventListener('close', () => { if (history.state?.sheet) history.back(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeSheet(); });
  window.addEventListener('popstate', () => { if (dlg.open) dlg.close(); });
  window.addEventListener('hashchange', () => { closeSheet(); render(); window.scrollTo(0, 0); });
  window.addEventListener('online', () => { updatePriceStatus(); if (pricesStale()) refreshPrices(); });
  window.addEventListener('offline', updatePriceStatus);
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    // A new day may have come while the app sat in the background.
    if ((await runRecurring()) + (await runGoalAutos())) render();
    scheduleSnapshot();
    if (pricesStale()) refreshPrices();
    updatePriceStatus();
  });
  installChartHandlers();
  $('#privacy').addEventListener('click', togglePrivacy);
}

let swRegistration = null;

function offerUpdate(worker) {
  const bar = $('#update');
  bar.hidden = false;
  bar.onclick = () => { bar.textContent = 'Memuat versi baru…'; worker.postMessage('skipWaiting'); };
}

// Asks the server for a newer version. Resolves to true when one is
// downloading or waiting; the banner then offers it.
async function checkForUpdate() {
  if (!swRegistration) return false;
  await swRegistration.update();
  return !!(swRegistration.installing || swRegistration.waiting);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  // On the first visit there is nothing to update from.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    swRegistration = reg;
    // A version found earlier, e.g. while the app sat in the background, waits here.
    if (reg.waiting && hadController) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && hadController) offerUpdate(worker);
      });
    });
    // Coming back from Recents is no page load, so the browser would not look by itself.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate().catch(() => {});
    });
  }).catch((e) => console.warn('service worker', e));
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
}

async function boot() {
  applyTheme(currentTheme());
  updatePrivacyButton();
  installEvents();
  await loadAll();
  if (!state.settings.categories) await saveSetting('categories', L.DEFAULT_CATEGORIES);
  await runRecurring();
  await runGoalAutos();
  render();
  scheduleSnapshot();
  // First run (or the first since 1.7): ask the name for the greeting.
  if (!userName() && !state.settings.nameAsked) openSheet(nameForm(true), 'input[name=userName]');
  if (pricesStale()) refreshPrices();
  registerServiceWorker();
  setInterval(updatePriceStatus, 60000);
}

boot().catch((e) => {
  reportError(e);
  $('#view').innerHTML = `<div class="empty"><p>Aplikasi tidak bisa membuka penyimpanan HP: ${esc(e?.message ?? e)}.</p><p class="muted">Pastikan tidak memakai mode Incognito/Rahasia.</p></div>`;
});
