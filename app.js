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

    const pathD = points
      .map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(2) + ',' + p[1].toFixed(2))
      .join(' ');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', pathD);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'var(--line)');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);

    if (cursorDot) {
      const last = points[points.length - 1];
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', last[0]);
      dot.setAttribute('cy', last[1]);
      dot.setAttribute('r', '2.5');
      dot.setAttribute('fill', 'var(--line)');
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
