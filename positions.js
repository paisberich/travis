/* ============================================================
   TRAVIS SCOTT — POSITIONS page behavior (positions.js)
   Depends on: mock-data.js, app.js
============================================================ */

(function () {
  const data = window.TS_MOCK.positions;

  const positionsList = document.getElementById('positionsList');
  const emptyState = document.getElementById('emptyState');
  const headerCount = document.getElementById('headerCount');

  function metricHTML(label, value) {
    return '<div class="position-metric">' +
      '<p class="position-metric-label">' + label + '</p>' +
      '<p class="position-metric-value">' + value + '</p>' +
    '</div>';
  }

  function buildPositionCard(position, series) {
    const el = document.createElement('article');
    el.className = 'position';

    const top = document.createElement('div');
    top.className = 'position-top';
    top.innerHTML =
      '<span class="position-symbol">' + position.symbol + '</span>' +
      '<span class="position-network">' + position.network + '</span>';
    el.appendChild(top);

    const metrics = document.createElement('div');
    metrics.className = 'position-metrics';
    metrics.innerHTML =
      metricHTML('ENTRY', position.entry) +
      metricHTML('CURRENT', position.current) +
      metricHTML('SIZE', position.size);
    el.appendChild(metrics);

    const pnlRow = document.createElement('div');
    pnlRow.className = 'pnl-row';
    pnlRow.innerHTML =
      '<div class="pnl-block"><span class="pnl-label">P&amp;L</span>' +
        '<span class="pnl-value' + (position.negative ? ' is-negative' : '') + '">' + position.pnl + '</span></div>' +
      '<div class="pnl-block"><span class="pnl-label">P&amp;L %</span>' +
        '<span class="pnl-value' + (position.negative ? ' is-negative' : '') + '">' + position.pnlPct + '</span></div>';
    el.appendChild(pnlRow);

    const chartWrap = document.createElement('div');
    chartWrap.className = 'position-chart-wrap';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Simulated intraday price movement');
    chartWrap.appendChild(svg);
    TS.buildLineChart(svg, series, { width: 400, height: 80, gridLines: 2 });

    const labels = document.createElement('div');
    labels.className = 'position-chart-labels';
    labels.innerHTML = '<span>-1h</span><span>-45m</span><span>-30m</span><span>-15m</span><span>NOW</span>';
    chartWrap.appendChild(labels);
    el.appendChild(chartWrap);

    const statusRow = document.createElement('div');
    statusRow.className = 'position-status-row';
    statusRow.innerHTML =
      '<span class="position-status-label">STATUS</span>' +
      '<span class="position-status-value"><span class="status-dot is-live"></span>' + position.status + '</span>';
    el.appendChild(statusRow);

    return el;
  }

  function render() {
    positionsList.innerHTML = '';

    if (data.list.length === 0) {
      emptyState.classList.add('is-visible');
      headerCount.textContent = '0 ACTIVE';
      return;
    }

    emptyState.classList.remove('is-visible');
    headerCount.textContent = data.list.length + ' ACTIVE';

    data.list.forEach((position, i) => {
      positionsList.appendChild(buildPositionCard(position, data.priceData[i] || data.priceData[0]));
    });
  }

  render();
})();
