// Charts as HTML/SVG strings, plus one touch handler for their tooltips.
// Colours come from CSS roles (--series-1 income, --series-2 expense).
import { fmtIDR, fmtCompact, fmtMonthShort, fmtMonth, fmtDate } from './logic.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Horizontal bars, one series: each row names its value, so no legend is needed.
export function barList(items, color) {
  const max = Math.max(...items.map((i) => i.value), 1);
  const total = items.reduce((s, i) => s + i.value, 0) || 1;
  return `<ul class="barlist">${items.map((i) => `
    <li>
      <div class="bl-row"><span class="bl-label">${esc(i.label)}</span>
        <span class="bl-value">${fmtIDR(i.value)} <small>${Math.round((i.value / total) * 100)}%</small></span></div>
      <div class="bl-track"><div class="bl-bar" style="width:${Math.max(1, (i.value / max) * 100).toFixed(1)}%;background:var(${color})"></div></div>
    </li>`).join('')}</ul>`;
}

// Ranked horizontal bars that open a detail when tapped. Each row names its
// value and share; `change` is an optional "▲ 12%" against the period before.
export function rankList(items, color) {
  const max = Math.max(...items.map((i) => i.value), 1);
  return `<ul class="barlist rank">${items.map((i, n) => `
    <li${i.action ? ` data-action="${i.action}" data-cat="${esc(i.key)}" role="button" tabindex="0"` : ''}>
      <div class="bl-row"><span class="bl-label"><b class="rank-n">${n + 1}</b>${esc(i.label)}</span>
        <span class="bl-value">${fmtIDR(i.value)} <small>${Math.round(i.share * 100)}%</small></span></div>
      <div class="bl-track"><div class="bl-bar" style="width:${Math.max(1, (i.value / max) * 100).toFixed(1)}%;background:var(${color})"></div></div>
      ${i.change ? `<small class="bl-change ${i.change.dir}">${i.change.text}</small>` : ''}
    </li>`).join('')}</ul>`;
}

// One series per month (e.g. one category's spending), bars on a baseline.
export function seriesBars(series, color, label) {
  const W = 340; const H = 150; const L = 44; const R = 4; const T = 10; const B = 22;
  const pw = W - L - R; const ph = H - T - B;
  const max = niceMax(Math.max(...series.map((s) => s.value), 0));
  const y = (v) => T + ph - (v / max) * ph;
  const gw = pw / series.length;
  const bw = Math.min(22, gw - 10);
  const grid = [0, max / 2, max].map((v) => `
    <line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid${v === 0 ? ' base' : ''}"/>
    <text x="${L - 6}" y="${y(v) + 4}" class="tick ytick" text-anchor="end">${fmtCompact(v)}</text>`).join('');
  const bars = series.map((s, i) => {
    const cx = L + gw * i + gw / 2;
    return `
      <path d="${barPath(cx - bw / 2, y(s.value), bw, T + ph - y(s.value))}" fill="var(${color})"/>
      <text x="${cx}" y="${H - 6}" class="tick" text-anchor="middle">${fmtMonthShort(s.ym)}</text>
      <rect x="${L + gw * i}" y="${T}" width="${gw}" height="${ph + B}" class="hit" data-tip="${esc(`${fmtMonth(s.ym)}\n${fmtIDR(s.value)}`)}" data-x="${cx}"/>`;
  }).join('');
  const table = `<details class="tableview"><summary>Lihat tabel</summary><table>
    <thead><tr><th>Bulan</th><th>${esc(label)}</th></tr></thead>
    <tbody>${series.map((s) => `<tr><td>${fmtMonth(s.ym)}</td><td>${fmtIDR(s.value)}</td></tr>`).join('')}</tbody></table></details>`;
  return `
    <div class="chart" data-chart="bars">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} ${series.length} bulan terakhir">
        ${grid}${bars}<line class="cross" x1="0" x2="0" y1="${T}" y2="${T + ph}" visibility="hidden"/>
      </svg><div class="tip" hidden></div>
    </div>${table}`;
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

// A bar with 4px rounded top corners standing on the baseline.
function barPath(x, y, w, h) {
  if (h <= 0) return '';
  const r = Math.min(4, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// Income and expense per month, side by side.
export function monthlyBars(series) {
  const W = 340; const H = 180; const L = 44; const R = 4; const T = 10; const B = 22;
  const pw = W - L - R; const ph = H - T - B;
  const max = niceMax(Math.max(...series.flatMap((s) => [s.income, s.expense]), 0));
  const y = (v) => T + ph - (v / max) * ph;
  const gw = pw / series.length;
  const bw = Math.min(16, (gw - 14) / 2);
  const grid = [0, max / 2, max].map((v) => `
    <line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid${v === 0 ? ' base' : ''}"/>
    <text x="${L - 6}" y="${y(v) + 4}" class="tick ytick" text-anchor="end">${fmtCompact(v)}</text>`).join('');
  const groups = series.map((s, i) => {
    const cx = L + gw * i + gw / 2;
    const tip = `${fmtMonth(s.ym)}\nPemasukan: ${fmtIDR(s.income)}\nPengeluaran: ${fmtIDR(s.expense)}\nSelisih: ${fmtIDR(s.income - s.expense)}`;
    return `
      <path d="${barPath(cx - bw - 1, y(s.income), bw, T + ph - y(s.income))}" fill="var(--series-1)"/>
      <path d="${barPath(cx + 1, y(s.expense), bw, T + ph - y(s.expense))}" fill="var(--series-2)"/>
      <text x="${cx}" y="${H - 6}" class="tick" text-anchor="middle">${fmtMonthShort(s.ym)}</text>
      <rect x="${L + gw * i}" y="${T}" width="${gw}" height="${ph + B}" class="hit" data-tip="${esc(tip)}" data-x="${cx}"/>`;
  }).join('');
  const table = `<details class="tableview"><summary>Lihat tabel</summary><table>
    <thead><tr><th>Bulan</th><th>Pemasukan</th><th>Pengeluaran</th></tr></thead>
    <tbody>${series.map((s) => `<tr><td>${fmtMonth(s.ym)}</td><td>${fmtIDR(s.income)}</td><td>${fmtIDR(s.expense)}</td></tr>`).join('')}</tbody></table></details>`;
  return `
    <div class="legend"><span><i style="background:var(--series-1)"></i>Pemasukan</span><span><i style="background:var(--series-2)"></i>Pengeluaran</span></div>
    <div class="chart" data-chart="bars">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Pemasukan dan pengeluaran ${series.length} bulan terakhir">
        ${grid}${groups}<line class="cross" x1="0" x2="0" y1="${T}" y2="${T + ph}" visibility="hidden"/>
      </svg><div class="tip" hidden></div>
    </div>${table}`;
}

// Net worth over time, one line.
export function trendLine(points) {
  const W = 340; const H = 160; const L = 44; const R = 8; const T = 10; const B = 22;
  const pw = W - L - R; const ph = H - T - B;
  const vals = points.map((p) => p.total);
  let lo = Math.min(...vals); let hi = Math.max(...vals);
  if (hi === lo) { lo -= Math.abs(lo) * 0.05 || 1; hi += Math.abs(hi) * 0.05 || 1; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const x = (i) => L + (points.length === 1 ? pw / 2 : (i / (points.length - 1)) * pw);
  const y = (v) => T + ph - ((v - lo) / (hi - lo)) * ph;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.total).toFixed(1)}`).join('');
  const grid = [lo + pad, (lo + hi) / 2, hi - pad].map((v) => `
    <line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/>
    <text x="${L - 6}" y="${y(v) + 4}" class="tick ytick" text-anchor="end">${fmtCompact(v)}</text>`).join('');
  const data = esc(JSON.stringify(points.map((p, i) => [x(i), y(p.total), `${fmtDate(p.date)}\n${fmtIDR(p.total)}`])));
  const first = points[0]; const last = points[points.length - 1];
  return `
    <div class="chart" data-chart="line" data-points="${data}">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Kekayaan bersih dari ${fmtDate(first.date)} sampai ${fmtDate(last.date)}">
        ${grid}
        <path d="${d}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        <text x="${L}" y="${H - 6}" class="tick">${fmtDate(first.date)}</text>
        <text x="${W - R}" y="${H - 6}" class="tick" text-anchor="end">${fmtDate(last.date)}</text>
        <line class="cross" x1="0" x2="0" y1="${T}" y2="${T + ph}" visibility="hidden"/>
        <circle class="dot" r="4" cx="0" cy="0" visibility="hidden"/>
        <rect x="${L}" y="${T}" width="${pw}" height="${ph}" class="hit"/>
      </svg><div class="tip" hidden></div>
    </div>`;
}

function showTip(chart, svg, text, sx, sy) {
  const tip = chart.querySelector('.tip');
  tip.textContent = '';
  text.split('\n').forEach((line, i) => {
    const el = document.createElement(i ? 'div' : 'strong');
    el.textContent = line;
    tip.appendChild(el);
  });
  tip.hidden = false;
  const box = svg.getBoundingClientRect();
  const scale = box.width / svg.viewBox.baseVal.width;
  const left = sx * scale;
  const w = tip.offsetWidth;
  tip.style.left = `${Math.min(Math.max(0, left - w / 2), box.width - w)}px`;
  tip.style.top = `${Math.max(0, sy * scale - tip.offsetHeight - 12)}px`;
}

function hideAll() {
  document.querySelectorAll('.chart .tip').forEach((t) => { t.hidden = true; });
  document.querySelectorAll('.chart .cross, .chart .dot').forEach((el) => el.setAttribute('visibility', 'hidden'));
}

function onPointer(e) {
  const chart = e.target.closest?.('.chart');
  if (!chart) { if (e.type === 'pointerdown') hideAll(); return; }
  const svg = chart.querySelector('svg');
  const cross = chart.querySelector('.cross');
  if (chart.dataset.chart === 'bars') {
    const hit = e.target.closest('.hit');
    if (!hit) return;
    const cx = Number(hit.dataset.x);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    showTip(chart, svg, hit.dataset.tip, cx, 30);
  } else {
    const pts = JSON.parse(chart.dataset.points);
    const box = svg.getBoundingClientRect();
    const vx = ((e.clientX - box.left) / box.width) * svg.viewBox.baseVal.width;
    let best = pts[0];
    for (const p of pts) if (Math.abs(p[0] - vx) < Math.abs(best[0] - vx)) best = p;
    cross.setAttribute('x1', best[0]); cross.setAttribute('x2', best[0]); cross.setAttribute('visibility', 'visible');
    const dot = chart.querySelector('.dot');
    dot.setAttribute('cx', best[0]); dot.setAttribute('cy', best[1]); dot.setAttribute('visibility', 'visible');
    showTip(chart, svg, best[2], best[0], best[1]);
  }
}

export function installChartHandlers() {
  document.addEventListener('pointerdown', onPointer);
  document.addEventListener('pointermove', (e) => { if (e.target.closest?.('.chart')) onPointer(e); });
  document.addEventListener('pointerleave', hideAll);
}
