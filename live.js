/* ============================================================
   TRAVIS SCOTT — LIVE page behavior (live.js)
   Depends on: mock-data.js, app.js
============================================================ */

(function () {
  const data = window.TS_MOCK.live;

  // -- Scanner (static mock render) --------------------------
  document.getElementById('scannerSymbol').textContent = data.scanner.symbol;
  document.getElementById('scannerNetwork').textContent = data.scanner.network;
  document.getElementById('scannerCap').textContent = data.scanner.marketCap;
  document.getElementById('scannerLiq').textContent = data.scanner.liquidity;
  document.getElementById('scannerAge').textContent = data.scanner.age;

  // -- Price chart --------------------------------------------
  const svg = document.getElementById('priceChart');
  const chartPriceEl = document.getElementById('chartPrice');
  const chartDeltaEl = document.getElementById('chartDelta');
  let series = data.priceSeries.slice();
  const basePrice = series[0];

  function renderPriceChart() {
    TS.buildLineChart(svg, series, { width: 400, height: 120, gridLines: 3 });
    const latest = series[series.length - 1];
    const deltaPct = ((latest - basePrice) / basePrice) * 100;
    chartPriceEl.textContent = '$' + latest.toFixed(6);
    chartDeltaEl.textContent = (deltaPct >= 0 ? '+' : '') + deltaPct.toFixed(2) + '%';
  }

  function tickChart() {
    const last = series[series.length - 1];
    const drift = (Math.random() - 0.48) * (last * 0.006);
    const next = Math.max(0.0000001, last + drift);
    series.push(next);
    if (series.length > 15) series.shift();
    renderPriceChart();
  }

  renderPriceChart();
  setInterval(tickChart, 2600);

  // -- Volume ---------------------------------------------------
  const volumeBarsEl = document.getElementById('volumeBars');
  let volumeSeries = data.volumeSeries.slice();

  function tickVolume() {
    volumeSeries.push(Math.max(4, Math.round(Math.random() * 65)));
    if (volumeSeries.length > 12) volumeSeries.shift();
    TS.buildBars(volumeBarsEl, volumeSeries, 34);
  }

  TS.buildBars(volumeBarsEl, volumeSeries, 34);
  setInterval(tickVolume, 2600);

  // -- Analysis (static mock checklist) ------------------------
  const analysisPanel = document.getElementById('analysisPanel');
  data.analysis.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'analysis-row';
    row.innerHTML =
      '<span class="analysis-name">' + item.name + '</span>' +
      '<span class="analysis-check">' + (item.pass ? '\u2713' : '\u2014') + '</span>';
    analysisPanel.appendChild(row);
  });
  const statusRow = document.createElement('div');
  statusRow.className = 'analysis-status-row';
  statusRow.innerHTML =
    '<span class="analysis-status-label">STATUS</span>' +
    '<span class="analysis-status-value">' + data.analysisStatus + '</span>';
  analysisPanel.appendChild(statusRow);

  // -- Activity log (mock stream, appended slowly) --------------
  const logPanel = document.getElementById('logPanel');
  let feedIndex = 0;

  function appendLogEntry(text) {
    const rows = logPanel.querySelectorAll('.log-row');
    rows.forEach((r) => r.classList.remove('is-latest'));

    const row = document.createElement('div');
    row.className = 'log-row is-latest';
    row.innerHTML =
      '<span class="log-time">' + TS.timestamp() + '</span>' +
      '<span class="log-event">' + text + '</span>';
    logPanel.appendChild(row);
    logPanel.scrollTop = logPanel.scrollHeight;
  }

  data.activityFeed.forEach((entry) => appendLogEntry(entry));

  setInterval(() => {
    const entry = data.activityFeed[feedIndex % data.activityFeed.length];
    feedIndex++;
    appendLogEntry(entry);
  }, 4200);
})();
