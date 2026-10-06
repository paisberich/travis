/* ============================================================
   TRAVIS SCOTT — SETTINGS page behavior (settings.js)
   Depends on: mock-data.js, app.js
============================================================ */

(function () {
  const settings = window.TS_MOCK.settings;

  // Snapshot of default primitive values, captured once at load,
  // used by RESET DEMO DATA. Kept separate from the settings
  // objects themselves so the format() functions are never lost.
  const defaults = {
    system: {
      status: settings.system.status.value,
      automation: settings.system.automation.value
    },
    risk: Object.fromEntries(Object.entries(settings.risk).map(([k, v]) => [k, v.value])),
    params: Object.fromEntries(Object.entries(settings.params).map(([k, v]) => [k, v.value])),
    notifications: Object.fromEntries(Object.entries(settings.notifications).map(([k, v]) => [k, v.value]))
  };

  function renderValueRow(item) {
    const row = document.createElement('div');
    row.className = 'row';
    row.innerHTML =
      '<span class="row-label">' + item.label + '</span>' +
      '<span class="row-value">' + item.value + '</span>';
    return row;
  }

  function renderSystem() {
    const panel = document.getElementById('systemPanel');
    panel.innerHTML = '';
    panel.appendChild(TS.renderToggleRow(settings.system.status, renderSystem));
    panel.appendChild(TS.renderToggleRow(settings.system.automation, renderSystem));
    panel.appendChild(renderValueRow(settings.system.market));
    panel.appendChild(renderValueRow(settings.system.mode));
  }

  function renderRisk() {
    const panel = document.getElementById('riskPanel');
    panel.innerHTML = '';
    Object.values(settings.risk).forEach((item) => {
      panel.appendChild(TS.renderSliderRow(item));
    });
  }

  function renderParams() {
    const panel = document.getElementById('paramsPanel');
    panel.innerHTML = '';
    Object.values(settings.params).forEach((item) => {
      panel.appendChild(TS.renderSliderRow(item));
    });
  }

  function renderNotifications() {
    const panel = document.getElementById('notificationsPanel');
    panel.innerHTML = '';
    Object.values(settings.notifications).forEach((item) => {
      panel.appendChild(TS.renderToggleRow(item, renderNotifications));
    });
  }

  function renderAll() {
    renderSystem();
    renderRisk();
    renderParams();
    renderNotifications();
  }

  renderAll();

  // -- Reset (frontend only — restores values captured in `defaults`) --
  const resetBtn = document.getElementById('resetBtn');
  resetBtn.addEventListener('click', () => {
    settings.system.status.value = defaults.system.status;
    settings.system.automation.value = defaults.system.automation;
    Object.keys(settings.risk).forEach((k) => { settings.risk[k].value = defaults.risk[k]; });
    Object.keys(settings.params).forEach((k) => { settings.params[k].value = defaults.params[k]; });
    Object.keys(settings.notifications).forEach((k) => { settings.notifications[k].value = defaults.notifications[k]; });

    renderAll();

    resetBtn.textContent = 'RESET';
    resetBtn.classList.add('is-done');
    setTimeout(() => {
      resetBtn.textContent = 'RESET DEMO DATA';
      resetBtn.classList.remove('is-done');
    }, 1400);
  });
})();
