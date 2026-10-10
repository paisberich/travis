/* ============================================================
   TRAVIS SCOTT — HOME page behavior (home.js)
   Depends on: mock-data.js
============================================================ */

(function () {
  const data = window.TS_MOCK.home;
  let isOn = false;

  const powerBtn = document.getElementById('powerBtn');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const metricBalance = document.getElementById('metricBalance');
  const metricPnl = document.getElementById('metricPnl');
  const metricPositions = document.getElementById('metricPositions');
  const metricWinRate = document.getElementById('metricWinRate');
  const activityMessage = document.getElementById('activityMessage');
  const activityTimestamp = document.getElementById('activityTimestamp');

  function render() {
    const state = isOn ? data.on : data.off;

    powerBtn.textContent = isOn ? 'ON' : 'OFF';
    powerBtn.classList.toggle('is-on', isOn);
    powerBtn.setAttribute('aria-pressed', String(isOn));
    powerBtn.setAttribute('aria-label', isOn ? 'System is on — press to turn off' : 'System is off — press to turn on');

    statusDot.classList.toggle('is-on', isOn);
    statusText.textContent = isOn ? 'ONLINE' : 'OFFLINE';

    metricBalance.textContent = state.balance;
    metricPnl.textContent = state.pnl;
    metricPositions.textContent = state.positions;
    metricWinRate.textContent = state.winRate;

    activityMessage.textContent = state.activityMessage;
    activityTimestamp.textContent = state.activityTimestamp;
  }

  powerBtn.addEventListener('click', () => {
    isOn = !isOn;
    render();
  });

  render();
})();
