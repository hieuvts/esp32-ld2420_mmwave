const winSel = document.getElementById('winSel');
const closeInput = document.getElementById('closeInput');
const lingerInput = document.getElementById('lingerInput');
const liveChk = document.getElementById('liveChk');
const dlg = document.getElementById('confirmDialog');
const clearBtn = document.getElementById('clearBtn');

// Restore saved thresholds from browser localStorage
if (localStorage.getItem('rg_win')) winSel.value = localStorage.getItem('rg_win');
if (localStorage.getItem('rg_close')) closeInput.value = localStorage.getItem('rg_close');
if (localStorage.getItem('rg_linger')) lingerInput.value = localStorage.getItem('rg_linger');

function fmtDate(ms, tz) {
  return ms ? new Date(ms).toLocaleString('sv-SE', { timeZone: tz }) : '—';
}

function fmtTime(ms, tz) {
  return ms ? new Date(ms).toLocaleTimeString('sv-SE', { timeZone: tz }) : '—';
}

function fmtDur(sec) {
  if (!sec) return '0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function badgeHtml(kind, ongoing) {
  const live = ongoing ? ' • LIVE' : '';
  if (kind === 'linger') return `<span class="badge b-linger">Lingered${live}</span>`;
  if (kind === 'close') return `<span class="badge b-close">Close Pass${live}</span>`;
  return `<span class="badge b-pass">Passer-by${live}</span>`;
}

function renderCards(ins, tz, closeCm) {
  const bh = ins.busiest_hour;
  const ph = ins.passerby_hour;
  const cv = ins.closest_visit;
  const lv = ins.longest_visit;

  const items = [
    {
      label: 'Total Visits',
      val: ins.total_visits,
      sub: `${ins.linger_count} lingered • ${ins.close_count} close • ${ins.passerby_count} passer-by`,
    },
    {
      label: 'Busiest Hour',
      val: bh ? `${bh.hour}:00 – ${bh.hour}:59` : '—',
      sub: bh ? `${bh.visits} visits (${fmtDur(bh.occupied_s)} active)` : 'No visits yet',
    },
    {
      label: 'Passer-by Peak',
      val: ph ? `${ph.hour}:00 – ${ph.hour}:59` : '—',
      sub: ph ? `${ph.passerby} walk-bys (> ${closeCm} cm)` : 'No walk-bys yet',
    },
    {
      label: 'Closest Approach',
      val: cv ? `${cv.min_cm} cm` : '—',
      sub: cv
        ? `at ${fmtTime(cv.start_at, tz)}${lv ? ` • longest ${fmtDur(lv.duration_s)}` : ''}`
        : 'No distance data',
    },
  ];

  document.getElementById('cardsGrid').innerHTML = items
    .map(
      (c) =>
        `<div class="card"><div class="card-label">${c.label}</div><div class="card-val">${c.val}</div><div class="card-sub">${c.sub}</div></div>`
    )
    .join('');
}

function renderChart(hours) {
  const maxVisits = Math.max(1, ...hours.map((h) => h.visits));
  const maxBarPx = 115;

  document.getElementById('barsGrid').innerHTML = hours
    .map((h) => {
      if (h.visits === 0) {
        return '<div class="bar-col"><div class="bar-stack" style="height:2px;background:#334155"></div></div>';
      }
      const totalPx = Math.max(8, Math.round((h.visits / maxVisits) * maxBarPx));
      const pL = (h.linger / h.visits) * totalPx;
      const pC = (h.close / h.visits) * totalPx;
      const pP = (h.passerby / h.visits) * totalPx;
      const tip =
        `${h.hour}:00 — ${h.visits} visits (${h.linger} lingered, ${h.close} close, ${h.passerby} passer-by), ` +
        `occupied ${fmtDur(h.occupied_s)}${h.closest_cm ? `, closest ${h.closest_cm} cm` : ''}`;

      return (
        `<div class="bar-col" title="${tip}">` +
        `<div class="bar-count">${h.visits}</div>` +
        `<div class="bar-stack" style="height:${totalPx}px">` +
        (h.passerby ? `<div class="seg-pass" style="height:${pP}px"></div>` : '') +
        (h.close ? `<div class="seg-close" style="height:${pC}px"></div>` : '') +
        (h.linger ? `<div class="seg-linger" style="height:${pL}px"></div>` : '') +
        `</div></div>`
      );
    })
    .join('');

  document.getElementById('barLabels').innerHTML = hours
    .map(
      (h) =>
        `<div><div>${h.hour}</div><div class="bar-min">${h.closest_cm ? `${h.closest_cm}cm` : ''}</div></div>`
    )
    .join('');
}

function renderTables(visits, recentRaw, tz) {
  document.getElementById('visitsBody').innerHTML = visits.length
    ? visits
        .map(
          (v) =>
            `<tr>` +
            `<td>#${v.visit_no}</td>` +
            `<td>${fmtDate(v.start_at, tz)}</td>` +
            `<td>${badgeHtml(v.kind, v.ongoing)}</td>` +
            `<td>${fmtDur(v.duration_s)}</td>` +
            `<td><b>${v.min_cm ? `${v.min_cm} cm` : '—'}</b></td>` +
            `<td class="path">${v.path.length ? v.path.join(' &rarr; ') : '—'}</td>` +
            `</tr>`
        )
        .join('')
    : '<tr><td colspan="6">No visits recorded in this time window.</td></tr>';

  document.getElementById('rawBody').innerHTML = recentRaw.length
    ? recentRaw
        .map(
          (r) =>
            `<tr>` +
            `<td>${r.id}</td>` +
            `<td>${fmtDate(r.received_at, tz)}</td>` +
            `<td class="${r.presence ? 'state-on' : 'state-off'}">${r.presence ? 'ON' : 'OFF'}</td>` +
            `<td>${r.distance_cm} cm</td>` +
            `<td>${r.mode}</td>` +
            `<td class="ip-cell">${r.source_ip || '—'}</td>` +
            `</tr>`
        )
        .join('')
    : '<tr><td colspan="6">Waiting for ESP32 POSTs to /api/radar...</td></tr>';
}

async function loadPatterns() {
  if (dlg.open) return; // pause live updates while the confirmation dialog is open

  const win = winSel.value;
  const closeCm = Number(closeInput.value) || 110;
  const lingerSec = Number(lingerInput.value) || 15;
  localStorage.setItem('rg_win', win);
  localStorage.setItem('rg_close', String(closeCm));
  localStorage.setItem('rg_linger', String(lingerSec));

  const qs = `window=${encodeURIComponent(win)}&closeCm=${closeCm}&lingerSec=${lingerSec}`;
  const res = await fetch(`/api/patterns?${qs}`);
  const d = await res.json();
  const tz = d.tz;

  const totalRows = d.summary?.total || 0;
  clearBtn.disabled = totalRows === 0;
  document.getElementById('delCount').textContent = totalRows;

  document.getElementById('metaLine').innerHTML =
    `Raw rows: <b>${totalRows}</b> &bull; First: <b>${fmtDate(d.summary?.first_at, tz)}</b> &bull; ` +
    `Last: <b>${fmtDate(d.summary?.last_at, tz)}</b> &bull; TZ: <code>${tz}</code> &bull; ` +
    `<a href="/api/patterns?${qs}">Patterns JSON</a> &bull; <a href="/api/events?limit=500">Raw JSON</a>`;

  renderCards(d.insights, tz, closeCm);
  renderChart(d.hours);
  renderTables(d.visits, d.recent_raw, tz);
}

[winSel, closeInput, lingerInput].forEach((el) => el.addEventListener('change', loadPatterns));
loadPatterns();
setInterval(() => {
  if (liveChk.checked) loadPatterns();
}, 5000);

// Clear Database confirmation modal
clearBtn.addEventListener('click', () => dlg.showModal());
document.getElementById('cancelClearBtn').addEventListener('click', () => dlg.close());
document.getElementById('confirmClearBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Deleting...';
  try {
    const res = await fetch('/api/events', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'CLEAR' }),
    });
    if (!res.ok) throw new Error(`Delete failed: ${res.status}`);
    dlg.close();
    await loadPatterns();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Yes, Delete All Data';
  }
});
