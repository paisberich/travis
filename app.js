/* ============================================================
   TRAVIS SCOTT — shared frontend behavior (app.js)

   Plain global namespace (no bundler, no modules) so the pages
   keep working when opened directly as local files.

   Everything here is presentation logic only. No network calls,
   no wallet connections, no backend of any kind.
============================================================ */

window.TS = (function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * Shared page-level timer UI. A deadline (rather than interval ticks) is persisted so
   * the countdown stays accurate across page navigation, background throttling and reloads.
   */
  function initFloatingTimer() {
    const STORAGE_KEY = 'tryn-floating-timer-v1';
    const MIN_MINUTES = 1;
    const MAX_MINUTES = 60;
    const STEP_MINUTES = 1;
    const DEFAULT_MINUTES = 25;
    const MINUTE_MS = 60 * 1000;

    function make(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    }

    function button(id, className, label, ariaLabel) {
      const node = make('button', className, label);
      node.type = 'button';
      node.id = id;
      if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
      return node;
    }

    function safeRead() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        const saved = JSON.parse(raw);
        const durationMs = Number(saved.durationMs);
        const remainingMs = Number(saved.remainingMs);
        if (!Number.isFinite(durationMs) || durationMs < MINUTE_MS || durationMs > MAX_MINUTES * MINUTE_MS ||
            !Number.isFinite(remainingMs) || remainingMs < 0 || remainingMs > MAX_MINUTES * MINUTE_MS) return null;
        return {
          durationMs,
          remainingMs,
          running: saved.running === true && typeof saved.deadlineMs === 'number' && Number.isFinite(saved.deadlineMs),
          deadlineMs: typeof saved.deadlineMs === 'number' && Number.isFinite(saved.deadlineMs) ? saved.deadlineMs : null
        };
      } catch (err) {
        return null;
      }
    }

    let state = safeRead() || {
      durationMs: DEFAULT_MINUTES * MINUTE_MS,
      remainingMs: DEFAULT_MINUTES * MINUTE_MS,
      running: false,
      deadlineMs: null
    };
    let isOpen = false;
    let editorOpen = false;
    let selectedMinutes = DEFAULT_MINUTES;
    let dragging = false;

    function remainingMs() {
      return state.running ? Math.max(0, state.deadlineMs - Date.now()) : state.remainingMs;
    }

    function persist() {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
          durationMs: state.durationMs,
          remainingMs: remainingMs(),
          running: state.running,
          deadlineMs: state.running ? state.deadlineMs : null
        }));
      } catch (err) {
        // Timer remains usable for this page session when storage is unavailable.
      }
    }

    const dollarControl = button('floating-dollar-control', 'floating-dollar-control', '💲', 'Open timer');
    dollarControl.setAttribute('aria-expanded', 'false');
    const popup = make('section', 'timer-popup');
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-labelledby', 'timer-title');
    popup.setAttribute('aria-hidden', 'true');

    const header = make('header', 'timer-popup-header');
    const title = make('h2', 'timer-popup-title', 'run it up nigga');
    title.id = 'timer-title';
    const closeButton = button('timer-close', 'timer-close', '×', 'Close timer');
    header.append(title, closeButton);
    popup.appendChild(header);

    const timerView = make('div', 'timer-view');
    const timerDisplay = make('p', 'timer-display', '25:00');
    timerDisplay.id = 'timer-display';
    timerDisplay.setAttribute('aria-label', 'Time remaining');
    const timerStatus = make('p', 'timer-status', 'PAUSED');
    timerStatus.id = 'timer-status';
    timerStatus.setAttribute('role', 'status');
    timerStatus.setAttribute('aria-live', 'polite');
    const timerControls = make('div', 'timer-controls');
    const startButton = button('timer-start', 'timer-action timer-action--start', 'Start');
    const pauseButton = button('timer-pause', 'timer-action timer-action--pause', 'Blocca');
    const editButton = button('timer-edit', 'timer-action timer-action--edit', 'Modifica');
    timerControls.append(startButton, pauseButton, editButton);
    timerView.append(timerDisplay, timerStatus, timerControls);
    popup.appendChild(timerView);

    const editorView = make('div', 'timer-editor');
    editorView.id = 'timer-editor';
    editorView.setAttribute('aria-label', 'Circular timer duration editor');
    const editorHint = make('p', 'timer-editor-hint', 'Drag the dial or adjust by 1 minute. Range: 1–60 minutes.');
    const dialWrap = make('div', 'timer-dial-wrap');
    const dial = document.createElementNS(SVG_NS, 'svg');
    dial.id = 'timer-dial';
    dial.setAttribute('class', 'timer-dial');
    dial.setAttribute('viewBox', '0 0 240 240');
    dial.setAttribute('role', 'slider');
    dial.setAttribute('tabindex', '0');
    dial.setAttribute('aria-label', 'Selected timer duration');
    dial.setAttribute('aria-valuemin', String(MIN_MINUTES));
    dial.setAttribute('aria-valuemax', String(MAX_MINUTES));
    dial.setAttribute('aria-valuenow', String(selectedMinutes));
    dial.setAttribute('aria-valuetext', selectedMinutes + ' minutes');
    dial.setAttribute('touch-action', 'none');
    const dialTrack = document.createElementNS(SVG_NS, 'circle');
    dialTrack.setAttribute('class', 'timer-dial-track');
    dialTrack.setAttribute('cx', '120');
    dialTrack.setAttribute('cy', '120');
    dialTrack.setAttribute('r', '95');
    const dialProgress = document.createElementNS(SVG_NS, 'circle');
    dialProgress.setAttribute('class', 'timer-dial-progress');
    dialProgress.setAttribute('cx', '120');
    dialProgress.setAttribute('cy', '120');
    dialProgress.setAttribute('r', '95');
    const dialHandle = document.createElementNS(SVG_NS, 'circle');
    dialHandle.setAttribute('class', 'timer-dial-handle');
    dialHandle.setAttribute('r', '9');
    const dialCenter = make('text', 'timer-dial-center');
    dialCenter.id = 'timer-dial-center';
    dialCenter.setAttribute('x', '120');
    dialCenter.setAttribute('y', '115');
    dialCenter.setAttribute('text-anchor', 'middle');
    dialCenter.setAttribute('dominant-baseline', 'middle');
    const dialUnit = make('text', 'timer-dial-unit', 'MINUTES');
    dialUnit.setAttribute('x', '120');
    dialUnit.setAttribute('y', '145');
    dialUnit.setAttribute('text-anchor', 'middle');
    dial.append(dialTrack, dialProgress, dialHandle, dialCenter, dialUnit);
    dialWrap.appendChild(dial);

    const precisionControls = make('div', 'timer-precision-controls');
    const decreaseButton = button('timer-decrease', 'timer-adjust', '− 1 min', 'Decrease duration by 1 minute');
    const increaseButton = button('timer-increase', 'timer-adjust', '+ 1 min', 'Increase duration by 1 minute');
    precisionControls.append(decreaseButton, increaseButton);
    const editorActions = make('div', 'timer-editor-actions');
    const cancelButton = button('timer-cancel', 'timer-action timer-action--edit', 'Indietro');
    const confirmButton = button('timer-confirm', 'timer-action timer-action--start', 'Conferma');
    editorActions.append(cancelButton, confirmButton);
    editorView.append(editorHint, dialWrap, precisionControls, editorActions);
    popup.appendChild(editorView);

    document.body.append(dollarControl, popup);

    function setView(editing) {
      editorOpen = editing;
      popup.classList.toggle('is-editing', editing);
      timerView.setAttribute('aria-hidden', String(editing));
      editorView.setAttribute('aria-hidden', String(!editing));
      render();
    }

    function formatTime(milliseconds) {
      const totalSeconds = Math.ceil(Math.max(0, milliseconds) / 1000);
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
    }

    function clampMinutes(value) {
      return Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(value)));
    }

    function renderDial() {
      const ratio = (selectedMinutes - MIN_MINUTES) / (MAX_MINUTES - MIN_MINUTES);
      const circumference = 2 * Math.PI * 95;
      // The handle starts at twelve o'clock; the interactive duration arc proceeds clockwise.
      const angle = ratio * Math.PI * 2 - Math.PI / 2;
      dialProgress.setAttribute('stroke-dasharray', String(circumference * ratio) + ' ' + String(circumference));
      dialProgress.setAttribute('stroke-dashoffset', '0');
      dialHandle.setAttribute('cx', String(120 + 95 * Math.cos(angle)));
      dialHandle.setAttribute('cy', String(120 + 95 * Math.sin(angle)));
      dialCenter.textContent = String(selectedMinutes);
      dial.setAttribute('aria-valuenow', String(selectedMinutes));
      dial.setAttribute('aria-valuetext', selectedMinutes + ' minutes');
      decreaseButton.disabled = selectedMinutes <= MIN_MINUTES;
      increaseButton.disabled = selectedMinutes >= MAX_MINUTES;
    }

    function render() {
      const left = remainingMs();
      timerDisplay.textContent = formatTime(left);
      timerStatus.textContent = left <= 0 ? 'COMPLETED' : (state.running ? 'RUNNING' : 'PAUSED');
      timerStatus.classList.toggle('is-completed', left <= 0);
      pauseButton.disabled = !state.running;
      startButton.disabled = state.running || left <= 0;
      dollarControl.setAttribute('aria-expanded', String(isOpen));
      dollarControl.setAttribute('aria-label', isOpen ? 'Close timer' : 'Open timer');
      dollarControl.classList.toggle('is-open', isOpen);
      popup.classList.toggle('is-open', isOpen);
      popup.setAttribute('aria-hidden', String(!isOpen));
      renderDial();
    }

    function refresh() {
      if (state.running && remainingMs() <= 0) {
        state.running = false;
        state.remainingMs = 0;
        state.deadlineMs = null;
        persist();
      }
      render();
    }

    function open() {
      isOpen = true;
      setView(false);
      render();
    }

    function close() {
      isOpen = false;
      render();
    }

    function openEditor() {
      selectedMinutes = clampMinutes(Math.ceil((remainingMs() || state.durationMs) / MINUTE_MS));
      setView(true);
    }

    function cancelEditor() {
      setView(false);
    }

    function confirmEditor() {
      state.durationMs = selectedMinutes * MINUTE_MS;
      state.remainingMs = state.durationMs;
      state.running = false;
      state.deadlineMs = null;
      persist();
      setView(false);
    }

    function setSelected(value) {
      selectedMinutes = clampMinutes(value);
      renderDial();
    }

    function setFromPointer(event) {
      const rect = dial.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ((event.clientX - rect.left) / rect.width) * 240 - 120;
      const y = ((event.clientY - rect.top) / rect.height) * 240 - 120;
      const angle = (Math.atan2(x, -y) + Math.PI * 2) % (Math.PI * 2);
      // Map the pointer's top-origin clockwise angle back to the 1–60 minute range.
      setSelected(MIN_MINUTES + Math.round((angle / (Math.PI * 2)) * (MAX_MINUTES - MIN_MINUTES)));
    }

    dollarControl.addEventListener('click', () => { if (isOpen) close(); else open(); });
    closeButton.addEventListener('click', close);
    startButton.addEventListener('click', () => {
      if (state.running || remainingMs() <= 0) return;
      state.remainingMs = remainingMs();
      state.running = true;
      state.deadlineMs = Date.now() + state.remainingMs;
      persist();
      render();
    });
    pauseButton.addEventListener('click', () => {
      if (!state.running) return;
      state.remainingMs = remainingMs();
      state.running = false;
      state.deadlineMs = null;
      persist();
      render();
    });
    editButton.addEventListener('click', openEditor);
    cancelButton.addEventListener('click', cancelEditor);
    confirmButton.addEventListener('click', confirmEditor);
    decreaseButton.addEventListener('click', () => setSelected(selectedMinutes - STEP_MINUTES));
    increaseButton.addEventListener('click', () => setSelected(selectedMinutes + STEP_MINUTES));
    dial.addEventListener('pointerdown', (event) => {
      dragging = true;
      if (dial.setPointerCapture && event.pointerId != null) dial.setPointerCapture(event.pointerId);
      if (event.preventDefault) event.preventDefault();
      setFromPointer(event);
    });
    dial.addEventListener('pointermove', (event) => { if (dragging) setFromPointer(event); });
    dial.addEventListener('pointerup', () => { dragging = false; });
    dial.addEventListener('pointercancel', () => { dragging = false; });
    dial.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') setSelected(selectedMinutes + STEP_MINUTES);
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') setSelected(selectedMinutes - STEP_MINUTES);
      else if (event.key === 'Home') setSelected(MIN_MINUTES);
      else if (event.key === 'End') setSelected(MAX_MINUTES);
      else return;
      if (event.preventDefault) event.preventDefault();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isOpen) {
        if (editorOpen) cancelEditor();
        else close();
        dollarControl.focus();
      }
    });
    document.addEventListener('visibilitychange', refresh);
    window.setInterval(refresh, 250);

    // Reconcile an expired deadline immediately after reload/navigation.
    refresh();
  }

  initFloatingTimer();

  /**
   * Draws a line chart (with subtle grid + a pulsing cursor dot
   * on the latest point) into an existing <svg> element.
   * Used by live.html, positions.html and wallet.html.
   *
   * @param {SVGSVGElement} svg
   * @param {number[]} series
   * @param {{ width?: number, height?: number, gridLines?: number, cursorDot?: boolean }} [opts]
   */
  function buildLineChart(svg, series, opts) {
    opts = opts || {};
    const w = opts.width || 400;
    const h = opts.height || 120;
    const pad = opts.padding != null ? opts.padding : 6;
    const gridLines = opts.gridLines != null ? opts.gridLines : 3;
    const cursorDot = opts.cursorDot !== false;

    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.setAttribute('preserveAspectRatio', 'none');
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const min = Math.min.apply(null, series);
    const max = Math.max.apply(null, series);
    const range = (max - min) || 1;

    for (let i = 1; i <= gridLines; i++) {
      const y = pad + ((h - pad * 2) / (gridLines + 1)) * i;
      const gridLine = document.createElementNS(SVG_NS, 'line');
      gridLine.setAttribute('x1', 0);
      gridLine.setAttribute('x2', w);
      gridLine.setAttribute('y1', y);
      gridLine.setAttribute('y2', y);
      gridLine.setAttribute('stroke', 'var(--grid-line)');
      gridLine.setAttribute('stroke-width', '1');
      svg.appendChild(gridLine);
    }

    const points = series.map((v, i) => {
      const x = (i / (series.length - 1)) * w;
      const y = h - pad - ((v - min) / range) * (h - pad * 2);
      return [x, y];
    });

    for (let i = 1; i < points.length; i += 1) {
      const segment = document.createElementNS(SVG_NS, 'line');
      segment.setAttribute('x1', points[i - 1][0]);
      segment.setAttribute('y1', points[i - 1][1]);
      segment.setAttribute('x2', points[i][0]);
      segment.setAttribute('y2', points[i][1]);
      segment.setAttribute('class', 'chart-segment ' + (series[i] > series[i - 1]
        ? 'is-positive' : (series[i] < series[i - 1] ? 'is-negative' : 'is-neutral')));
      svg.appendChild(segment);
    }

    if (cursorDot) {
      const last = points[points.length - 1];
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', last[0]);
      dot.setAttribute('cy', last[1]);
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', series.length > 1 && series[series.length - 1] !== series[series.length - 2]
        ? (series[series.length - 1] > series[series.length - 2] ? 'var(--gain)' : 'var(--loss)')
        : 'var(--line)');
      dot.setAttribute('class', 'chart-cursor-dot');
      svg.appendChild(dot);
    }

    return { min, max };
  }

  /**
   * Renders a minimal bar visualization (volume-style) into a
   * container element. Used by live.html.
   */
  function buildBars(container, series, maxHeightPx) {
    container.innerHTML = '';
    const max = Math.max.apply(null, series);
    series.forEach((v) => {
      const bar = document.createElement('div');
      bar.className = 'volume-bar';
      bar.style.height = Math.max(6, (v / max) * maxHeightPx) + 'px';
      container.appendChild(bar);
    });
  }

  /**
   * Builds a labeled row with a monochrome toggle switch.
   * item: { label, value, onText?, offText? }
   * onChange: called after item.value flips, so the caller can re-render.
   */
  function renderToggleRow(item, onChange) {
    const row = document.createElement('div');
    row.className = 'row';

    const label = document.createElement('span');
    label.className = 'row-label';
    label.textContent = item.label;
    row.appendChild(label);

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.alignItems = 'center';
    right.style.gap = '10px';

    if (item.onText) {
      const val = document.createElement('span');
      val.className = 'row-value';
      val.textContent = item.value ? item.onText : item.offText;
      right.appendChild(val);
    }

    const toggle = document.createElement('button');
    toggle.className = 'toggle' + (item.value ? ' is-on' : '');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(item.value));
    toggle.innerHTML = '<span class="toggle-knob"></span>';
    toggle.addEventListener('click', () => {
      item.value = !item.value;
      if (typeof onChange === 'function') onChange();
    });
    right.appendChild(toggle);

    row.appendChild(right);
    return row;
  }

  /**
   * Builds a labeled row with a range slider and a live value readout.
   * item: { label, value, min, max, step, format(value) => string }
   */
  function renderSliderRow(item, onChange) {
    const row = document.createElement('div');
    row.className = 'slider-row';

    const top = document.createElement('div');
    top.className = 'slider-top';
    const label = document.createElement('span');
    label.className = 'row-label';
    label.textContent = item.label;
    const value = document.createElement('span');
    value.className = 'row-value';
    value.textContent = item.format(item.value);
    top.appendChild(label);
    top.appendChild(value);

    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'slider-input';
    input.min = item.min;
    input.max = item.max;
    input.step = item.step;
    input.value = item.value;
    input.addEventListener('input', () => {
      item.value = Number(input.value);
      value.textContent = item.format(item.value);
      if (typeof onChange === 'function') onChange();
    });

    row.appendChild(top);
    row.appendChild(input);
    return row;
  }

  /**
   * Copies text to the clipboard and gives a button brief feedback.
   * Local only — never sends the value anywhere.
   */
  function legacyCopy(text) {
    const temp = document.createElement('textarea');
    temp.value = text;
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(temp);
    if (!ok) throw new Error('legacy copy failed');
  }

  async function copyToClipboard(text, btnEl, labels) {
    labels = labels || { idle: 'COPY', done: 'COPIED', failed: 'FAILED' };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
        } catch (err) {
          // Clipboard API exists but was blocked (permissions/policy) — retry legacy.
          legacyCopy(text);
        }
      } else {
        legacyCopy(text);
      }
      btnEl.textContent = labels.done;
      btnEl.classList.add('is-copied');
      setTimeout(() => {
        btnEl.textContent = labels.idle;
        btnEl.classList.remove('is-copied');
      }, 1600);
    } catch (err) {
      btnEl.textContent = labels.failed;
      setTimeout(() => { btnEl.textContent = labels.idle; }, 1600);
    }
  }

  function timestamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  return {
    buildLineChart,
    buildBars,
    renderToggleRow,
    renderSliderRow,
    copyToClipboard,
    timestamp
  };
})();
