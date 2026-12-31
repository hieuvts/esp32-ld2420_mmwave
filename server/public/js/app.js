const winSel = document.getElementById('winSel');
const closeInput = document.getElementById('closeInput');
const lingerInput = document.getElementById('lingerInput');
const liveChk = document.getElementById('liveChk');
const clearBtn = document.getElementById('clearBtn');
const resetZoomBtn = document.getElementById('resetZoomBtn');
const modeTimelineBtn = document.getElementById('modeTimelineBtn');
const modeHourlyBtn = document.getElementById('modeHourlyBtn');
const chartTitleEl = document.getElementById('chartTitle');
const bucketBadgeEl = document.getElementById('bucketBadge');
const envCardEl = document.getElementById('envCard');
const envStepBadgeEl = document.getElementById('envStepBadge');
const envStatsLineEl = document.getElementById('envStatsLine');
const resetEnvZoomBtn = document.getElementById('resetEnvZoomBtn');
const modalEl = document.getElementById('confirmModal');
const confirmModal = bootstrap.Modal.getOrCreateInstance(modalEl);

let isModalOpen = false;
modalEl.addEventListener('show.bs.modal', () => { isModalOpen = true; });
modalEl.addEventListener('hidden.bs.modal', () => { isModalOpen = false; });

let chartMode = localStorage.getItem('rg_chart_mode') === 'hourly' ? 'hourly' : 'timeline';

// Restore saved preferences from browser localStorage
const savedWin = localStorage.getItem('rg_win');
if (savedWin && [...winSel.options].some((o) => o.value === savedWin)) {
  winSel.value = savedWin;
}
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
      label: 'Visits in Range',
      val: ins.total_visits,
      sub: `${ins.linger_count} lingered • ${ins.close_count} close • ${ins.passerby_count} passer-by`,
    },
    {
      label: 'Busiest Hour',
      val: bh ? `${bh.hour}:00 – ${bh.hour}:59` : '—',
      sub: bh ? `${bh.visits} visits (${fmtDur(bh.occupied_s)} active)` : 'No visits in range',
    },
    {
      label: 'Passer-by Peak',
      val: ph ? `${ph.hour}:00 – ${ph.hour}:59` : '—',
      sub: ph ? `${ph.passerby} walk-bys (> ${closeCm} cm)` : 'No walk-bys in range',
    },
    {
      label: 'Closest Approach',
      val: cv ? `${cv.min_cm} cm` : '—',
      sub: cv
        ? `at ${fmtDate(cv.start_at, tz).slice(5)}${lv ? ` • max ${fmtDur(lv.duration_s)}` : ''}`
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

let hourlyChart = null;
let activeBuckets = [];
let lastReportData = null;

function syncZoomButton() {
  if (!hourlyChart || typeof hourlyChart.isZoomedOrPanned !== 'function') return;
  resetZoomBtn.classList.toggle('d-none', !hourlyChart.isZoomedOrPanned());
}

function syncModeButtons() {
  modeTimelineBtn.classList.toggle('active', chartMode === 'timeline');
  modeHourlyBtn.classList.toggle('active', chartMode === 'hourly');
}

function renderChart(reportData, { resetZoom = false } = {}) {
  lastReportData = reportData;
  syncModeButtons();

  let labels = [];
  if (chartMode === 'timeline' && reportData.timeline) {
    activeBuckets = reportData.timeline.buckets;
    labels = activeBuckets.map((b) => b.label);
    chartTitleEl.textContent = 'Activity Timeline (Chronological)';
    bucketBadgeEl.textContent = `${reportData.timeline.step_label} bars`;
    bucketBadgeEl.classList.remove('d-none');
  } else {
    activeBuckets = reportData.hours.map((h) => ({
      ...h,
      label: `${h.hour}:00`,
      full_label: `Hour ${h.hour}:00 – ${h.hour}:59 (all days in range)`,
    }));
    labels = activeBuckets.map((b) => b.label);
    chartTitleEl.textContent = '24-Hour Habit Profile (00:00 – 23:00)';
    bucketBadgeEl.classList.add('d-none');
  }

  const lingerData = activeBuckets.map((b) => b.linger);
  const closeData = activeBuckets.map((b) => b.close);
  const passData = activeBuckets.map((b) => b.passerby);

  if (hourlyChart) {
    // Don't yank the user's zoomed viewport during background 5s live refreshes
    if (!resetZoom && typeof hourlyChart.isZoomedOrPanned === 'function' && hourlyChart.isZoomedOrPanned()) {
      return;
    }
    hourlyChart.options.scales.x.ticks.autoSkip = chartMode === 'timeline';
    hourlyChart.data.labels = labels;
    hourlyChart.data.datasets[0].data = lingerData;
    hourlyChart.data.datasets[1].data = closeData;
    hourlyChart.data.datasets[2].data = passData;
    if (resetZoom && typeof hourlyChart.resetZoom === 'function') {
      hourlyChart.resetZoom('none');
    }
    hourlyChart.update('none');
    syncZoomButton();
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
          ticks: {
            color: '#94a3b8',
            maxRotation: 40,
            autoSkip: chartMode === 'timeline',
            maxTicksLimit: 16,
          },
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
            title: (items) => {
              const b = activeBuckets[items[0]?.dataIndex];
              return b?.full_label || items[0]?.label || '';
            },
            afterBody: (items) => {
              const b = activeBuckets[items[0]?.dataIndex];
              if (!b || b.visits === 0) return [];
              const extra = [`Active time: ${fmtDur(b.occupied_s)}`];
              if (b.closest_cm) extra.push(`Closest: ${b.closest_cm} cm`);
              return extra;
            },
          },
        },
        zoom: {
          limits: {
            x: { min: 'original', max: 'original', minRange: 3 },
          },
          pan: {
            enabled: true,
            mode: 'x',
            onPanComplete: syncZoomButton,
          },
          zoom: {
            wheel: { enabled: true },
            pinch: { enabled: true },
            mode: 'x',
            onZoomComplete: syncZoomButton,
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

async function loadPatterns({ resetZoom = false } = {}) {
  if (isModalOpen) return;

  const win = winSel.value;
  const closeCm = Number(closeInput.value) || 110;
  const lingerSec = Number(lingerInput.value) || 15;
  localStorage.setItem('rg_win', win);
  localStorage.setItem('rg_close', String(closeCm));
  localStorage.setItem('rg_linger', String(lingerSec));

  const qs = `window=${encodeURIComponent(win)}&closeCm=${closeCm}&lingerSec=${lingerSec}`;
  const res = await fetch(`/api/patterns?${qs}`, { credentials: 'same-origin' });
  const ct = res.headers.get('content-type') || '';
  if (res.status === 401 || res.status === 403 || !ct.includes('application/json')) {
    if (res.redirected) window.location.reload();
    return;
  }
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
  renderChart(d, { resetZoom });
  renderTables(d.visits, d.recent_raw, tz);
}

function fmtUptime(sec) {
  if (!sec || sec < 60) return `${sec || 0}s`;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

async function loadDeviceHealth({ resetZoom = false } = {}) {
  if (isModalOpen) return;
  try {
    const win = winSel.value;
    const res = await fetch(`/api/heartbeat?window=${encodeURIComponent(win)}`, {
      credentials: 'same-origin',
    });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('application/json')) return;
    const data = await res.json();
    const box = document.getElementById('deviceHealthBox');
    if (!data.devices || data.devices.length === 0) {
      box.className = 'd-none mb-3';
      box.innerHTML = '';
    } else {
      box.className = 'd-flex flex-column gap-2 mb-3';
      box.innerHTML = data.devices
        .map((dev) => {
          const badge = dev.online
            ? '<span class="badge text-bg-success">ONLINE</span>'
            : '<span class="badge text-bg-danger">OFFLINE</span>';
          const envTempPart =
            dev.env_temp_c !== null && typeof dev.env_temp_c === 'number'
              ? `<span>Temp: <strong class="text-body">${dev.env_temp_c.toFixed(2)}&deg;C</strong></span>`
              : '';
          const envPressPart =
            dev.env_pressure_hpa !== null && typeof dev.env_pressure_hpa === 'number'
              ? `<span>Baro: <strong class="text-body">${dev.env_pressure_hpa.toFixed(2)} hPa</strong></span>`
              : '';
          const chipTempPart =
            dev.chip_temp_c !== null && typeof dev.chip_temp_c === 'number'
              ? `<span>MCU: <strong class="text-body">${dev.chip_temp_c}&deg;C</strong></span>`
              : '';
          return (
            `<div class="card border-secondary-subtle"><div class="card-body py-2 px-3 d-flex flex-wrap align-items-center gap-3 small text-secondary">` +
            `<div class="d-flex align-items-center gap-2">${badge}<strong class="text-body">${dev.device_id}</strong></div>` +
            envTempPart +
            envPressPart +
            `<span>CPU: <strong class="text-body">${dev.cpu0_pct}% / ${dev.cpu1_pct}%</strong></span>` +
            `<span>Free RAM: <strong class="text-body">${dev.free_heap_kb} KB</strong> (min ${dev.min_heap_kb} KB)</span>` +
            `<span>Wi-Fi: <strong class="text-body">${dev.rssi_dbm} dBm</strong></span>` +
            `<span>Uptime: <strong class="text-body">${fmtUptime(dev.uptime_s)}</strong></span>` +
            chipTempPart +
            `<span>Reset: <code>${dev.reset_reason || '—'}</code></span>` +
            `<span class="ms-auto">seen ${dev.age_s}s ago</span>` +
            `</div></div>`
          );
        })
        .join('');
    }

    renderEnvChart(data.env_history, { resetZoom });
  } catch {
    // Keep radar pattern UI completely unaffected if telemetry fetch fails
  }
}

let envChart = null;
let activeEnvPoints = [];

function syncEnvZoomButton() {
  if (!envChart || typeof envChart.isZoomedOrPanned !== 'function') return;
  resetEnvZoomBtn.classList.toggle('d-none', !envChart.isZoomedOrPanned());
}

function fmtEnvAxisLabel(ms, tz, sameDay) {
  const full = fmtDate(ms, tz); // "YYYY-MM-DD HH:mm:ss"
  return sameDay ? full.slice(11, 16) : full.slice(5, 16);
}

function renderEnvChart(envHistory, { resetZoom = false } = {}) {
  if (!envHistory || !Array.isArray(envHistory.points) || envHistory.points.length === 0) {
    envCardEl.classList.add('d-none');
    return;
  }

  envCardEl.classList.remove('d-none');
  const { points, stats, step_label: stepLabel, tz } = envHistory;
  activeEnvPoints = points;
  envStepBadgeEl.textContent = stepLabel;

  const statParts = [];
  if (stats && typeof stats.temp_min === 'number' && typeof stats.temp_max === 'number') {
    statParts.push(`Temp: ${stats.temp_min.toFixed(2)}\u2013${stats.temp_max.toFixed(2)} \u00B0C`);
  }
  if (stats && typeof stats.pressure_min === 'number' && typeof stats.pressure_max === 'number') {
    statParts.push(`Baro: ${stats.pressure_min.toFixed(2)}\u2013${stats.pressure_max.toFixed(2)} hPa`);
  }
  envStatsLineEl.textContent = statParts.join(' \u2022 ');

  const firstDay = fmtDate(points[0].ts, tz).slice(0, 10);
  const lastDay = fmtDate(points[points.length - 1].ts, tz).slice(0, 10);
  const sameDay = firstDay === lastDay;

  const labels = points.map((p) => fmtEnvAxisLabel(p.ts, tz, sameDay));
  const tempData = points.map((p) => p.temp_c);
  const pressData = points.map((p) => p.pressure_hpa);

  if (envChart) {
    if (!resetZoom && typeof envChart.isZoomedOrPanned === 'function' && envChart.isZoomedOrPanned()) {
      return;
    }
    envChart.data.labels = labels;
    envChart.data.datasets[0].data = tempData;
    envChart.data.datasets[1].data = pressData;
    if (resetZoom && typeof envChart.resetZoom === 'function') {
      envChart.resetZoom('none');
    }
    envChart.update('none');
    syncEnvZoomButton();
    return;
  }

  const ctx = document.getElementById('envChart');
  envChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Temperature (\u00B0C)',
          data: tempData,
          yAxisID: 'yTemp',
          borderColor: '#fb923c',
          backgroundColor: 'rgba(251, 146, 60, 0.15)',
          borderWidth: 2,
          pointRadius: points.length > 120 ? 0 : 2,
          pointHoverRadius: 4,
          tension: 0.25,
          spanGaps: true,
        },
        {
          label: 'Pressure (hPa)',
          data: pressData,
          yAxisID: 'yPress',
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56, 189, 248, 0.15)',
          borderWidth: 2,
          pointRadius: points.length > 120 ? 0 : 2,
          pointHoverRadius: 4,
          tension: 0.25,
          spanGaps: true,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: {
          grid: { color: 'rgba(148,163,184,0.08)' },
          ticks: {
            color: '#94a3b8',
            maxRotation: 40,
            autoSkip: true,
            maxTicksLimit: 14,
          },
        },
        yTemp: {
          type: 'linear',
          position: 'left',
          grace: '15%',
          grid: { color: 'rgba(148,163,184,0.12)' },
          ticks: {
            color: '#fb923c',
            callback: (v) => `${Number(v).toFixed(2)}\u00B0`,
          },
        },
        yPress: {
          type: 'linear',
          position: 'right',
          grace: '15%',
          grid: { drawOnChartArea: false },
          ticks: {
            color: '#38bdf8',
            callback: (v) => `${Number(v).toFixed(1)}`,
          },
        },
      },
      plugins: {
        legend: { labels: { color: '#cbd5e1', boxWidth: 12 } },
        tooltip: {
          callbacks: {
            title: (items) => {
              const p = activeEnvPoints[items[0]?.dataIndex];
              return p ? fmtDate(p.ts, tz) : items[0]?.label || '';
            },
            label: (item) => {
              if (item.parsed.y === null || item.parsed.y === undefined) return '';
              const unit = item.dataset.yAxisID === 'yTemp' ? '\u00B0C' : 'hPa';
              return `${item.dataset.label.split(' ')[0]}: ${item.parsed.y.toFixed(2)} ${unit}`;
            },
          },
        },
        zoom: {
          limits: {
            x: { min: 'original', max: 'original', minRange: 3 },
          },
          pan: {
            enabled: true,
            mode: 'x',
            onPanComplete: syncEnvZoomButton,
          },
          zoom: {
            wheel: { enabled: true },
            pinch: { enabled: true },
            mode: 'x',
            onZoomComplete: syncEnvZoomButton,
          },
        },
      },
    },
  });
}

winSel.addEventListener('change', () => {
  loadPatterns({ resetZoom: true });
  loadDeviceHealth({ resetZoom: true });
});

[closeInput, lingerInput].forEach((el) =>
  el.addEventListener('change', () => loadPatterns({ resetZoom: true }))
);

modeTimelineBtn.addEventListener('click', () => {
  chartMode = 'timeline';
  localStorage.setItem('rg_chart_mode', chartMode);
  if (lastReportData) renderChart(lastReportData, { resetZoom: true });
});

modeHourlyBtn.addEventListener('click', () => {
  chartMode = 'hourly';
  localStorage.setItem('rg_chart_mode', chartMode);
  if (lastReportData) renderChart(lastReportData, { resetZoom: true });
});

resetZoomBtn.addEventListener('click', () => {
  if (hourlyChart && typeof hourlyChart.resetZoom === 'function') {
    hourlyChart.resetZoom();
    syncZoomButton();
    if (lastReportData) renderChart(lastReportData, { resetZoom: true });
  }
});

resetEnvZoomBtn.addEventListener('click', () => {
  if (envChart && typeof envChart.resetZoom === 'function') {
    envChart.resetZoom();
    syncEnvZoomButton();
  }
});

loadPatterns({ resetZoom: true });
loadDeviceHealth({ resetZoom: true });
setInterval(() => {
  if (liveChk.checked && !document.hidden) {
    loadPatterns({ resetZoom: false });
    loadDeviceHealth({ resetZoom: false });
  }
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
    await loadPatterns({ resetZoom: true });
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Yes, Delete All Data';
  }
});
