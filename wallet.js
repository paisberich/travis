/* ============================================================
   TRAVIS SCOTT — WALLET page behavior (wallet.js)
   Depends on: mock-data.js, app.js
============================================================ */

(function () {
  const data = window.TS_MOCK.wallet;

  // -- Balance + status -----------------------------------------
  document.getElementById('totalBalance').textContent = data.balance.total;
  document.getElementById('availableBalance').textContent = data.balance.available;
  document.getElementById('inPositionsBalance').textContent = data.balance.inPositions;
  document.getElementById('walletStatusText').textContent = data.info.status;
  document.getElementById('walletAddress').textContent = data.info.address;
  document.getElementById('walletNetwork').textContent = data.info.network;
  document.getElementById('walletStatusValue').textContent = data.info.status;

  // -- Performance ------------------------------------------------
  const performancePanel = document.getElementById('performancePanel');
  data.performance.forEach((row) => {
    const el = document.createElement('div');
    el.className = 'performance-row';
    el.innerHTML =
      '<span class="performance-label">' + row.label + '</span>' +
      '<div class="performance-figures">' +
        '<span class="performance-amount">' + row.amount + '</span>' +
        '<span class="performance-pct">' + row.pct + '</span>' +
      '</div>';
    performancePanel.appendChild(el);
  });

  // -- Capital allocation -----------------------------------------
  const allocationPanel = document.getElementById('allocationPanel');
  data.allocation.forEach((row) => {
    const el = document.createElement('div');
    el.className = 'wallet-row';
    el.innerHTML =
      '<span class="wallet-label">' + row.label + '</span>' +
      '<span class="wallet-value">' + row.value + '</span>';
    allocationPanel.appendChild(el);
  });

  // -- Balance chart ------------------------------------------------
  const svg = document.getElementById('balanceChart');
  TS.buildLineChart(svg, data.balanceHistory, { width: 400, height: 110, gridLines: 3 });

  // -- Copy address (local only, no network calls) -------------------
  const copyBtn = document.getElementById('copyBtn');
  copyBtn.addEventListener('click', () => {
    TS.copyToClipboard(data.info.fullAddress, copyBtn);
  });
})();
