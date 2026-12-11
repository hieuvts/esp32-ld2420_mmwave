const winSel = document.getElementById('winSel');
const closeInput = document.getElementById('closeInput');
const lingerInput = document.getElementById('lingerInput');
const liveChk = document.getElementById('liveChk');
const clearBtn = document.getElementById('clearBtn');
const modalEl = document.getElementById('confirmModal');
const confirmModal = bootstrap.Modal.getOrCreateInstance(modalEl);

let isModalOpen = false;
modalEl.addEventListener('show.bs.modal', () => { isModalOpen = true; });
modalEl.addEventListener('hidden.bs.modal', () => { isModalOpen = false; });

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
  if (kind === 'linger') return `<span class="badge text-bg-warning">Lingered${live}</span>`;
  if (kind === 'close') return `<span class="badge text-bg-info">Close Pass${live}</span>`;
  return `<span class="badge badge-passerby">Passer-by${live}</span>`;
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
        `<div class="col-12 col-sm-6 col-lg-3">` +
        `<div class="card border-secondary-subtle h-100"><div class="card-body py-2 px-3">` +
        `<div class="text-secondary text-uppercase" style="font-size:0.72rem;letter-spacing:.04em">${c.label}</div>` +
        `<div class="fs-5 fw-bold my-1">${c.val}</div>` +
        `<div class="text-secondary" style="font-size:0.78rem">${c.sub}</div>` +
        `</div></div></div>`
    )
    .join('');
}

// Persistent Chart.js instance (updated in-place without jarring re-animation on 5s poll)
let hourlyChart = null;
let latestHours = [];

function renderChart(hours) {
  latestHours = hours;
  const labels = hours.map((h) => `${h.hour}:00`);
  const lingerData = hours.map((h) => h.linger);
  const closeData = hours.map((h) => h.close);
  const passData = hours.map((h) => h.passerby);

  if (hourlyChart) {
    hourlyChart.data.labels = labels;
    hourlyChart.data.datasets[0].data = lingerData;
    hourlyChart.data.datasets[1].data = closeData;
    hourlyChart.data.datasets[2].data = passData;
    hourlyChart.update('none');
    return;
  }

  const ctx = document.getElementById('hourlyChart');
  hourlyChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Lingered', data: lingerData, backgroundColor: '#f59e0b', borderRadius: 2 },
        { label: 'Close Pass', data: closeData, backgroundColor: '#38bdf8', borderRadius: 2 },
        { label: 'Passer-by', data: passData, backgroundColor: '#a78bfa', borderRadius: 2 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          stacked: true,
          grid: { color: 'rgba(148,163,184,0.08)' },
          ticks: { color: '#94a3b8', maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
        },
        y: {
          stacked: true,
          beginAtZero: true,
          grid: { color: 'rgba(148,163,184,0.12)' },
          ticks: { color: '#94a3b8', precision: 0 },
        },
      },
      plugins: {
        legend: { labels: { color: '#cbd5e1', boxWidth: 12 } },
        tooltip: {
          callbacks: {
            afterBody: (items) => {
              const h = latestHours[items[0]?.dataIndex];
              if (!h || h.visits === 0) return [];
              const extra = [`Active time: ${fmtDur(h.occupied_s)}`];
              if (h.closest_cm) extra.push(`Closest: ${h.closest_cm} cm`);
              return extra;
            },
          },
        },
      },
    },
  });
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
            `<td><strong>${v.min_cm ? `${v.min_cm} cm` : '—'}</strong></td>` +
            `<td class="path-cell text-secondary">${v.path.length ? v.path.join(' &rarr; ') : '—'}</td>` +
            `</tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="text-secondary">No visits recorded in this time window.</td></tr>';

  document.getElementById('rawBody').innerHTML = recentRaw.length
    ? recentRaw
        .map(
          (r) =>
            `<tr>` +
            `<td>${r.id}</td>` +
            `<td>${fmtDate(r.received_at, tz)}</td>` +
            `<td class="${r.presence ? 'text-success fw-semibold' : 'text-secondary'}">${r.presence ? 'ON' : 'OFF'}</td>` +
            `<td>${r.distance_cm} cm</td>` +
            `<td>${r.mode}</td>` +
            `<td class="text-secondary">${r.source_ip || '—'}</td>` +
            `</tr>`
        )
        .join('')
    : '<tr><td colspan="6" class="text-secondary">Waiting for ESP32 POSTs to /api/radar...</td></tr>';
}

async function loadPatterns() {
  if (isModalOpen) return;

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
    `Raw rows: <strong class="text-body">${totalRows}</strong> &bull; ` +
    `First: <strong class="text-body">${fmtDate(d.summary?.first_at, tz)}</strong> &bull; ` +
    `Last: <strong class="text-body">${fmtDate(d.summary?.last_at, tz)}</strong> &bull; ` +
    `TZ: <code>${tz}</code> &bull; ` +
    `<a href="/api/patterns?${qs}">Patterns JSON</a> &bull; ` +
    `<a href="/api/events?limit=500">Raw JSON</a>`;

  renderCards(d.insights, tz, closeCm);
  renderChart(d.hours);
  renderTables(d.visits, d.recent_raw, tz);
}

[winSel, closeInput, lingerInput].forEach((el) => el.addEventListener('change', loadPatterns));
loadPatterns();
setInterval(() => {
  if (liveChk.checked) loadPatterns();
}, 5000);

// Clear Database confirmation action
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
    confirmModal.hide();
    await loadPatterns();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Yes, Delete All Data';
  }
});
