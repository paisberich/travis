const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

function makeElement(tagName) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  return {
    tagName,
    id: '',
    className: '',
    textContent: '',
    type: '',
    disabled: false,
    children: [],
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fire(type, properties = {}) {
      const event = { type, preventDefault() { this.defaultPrevented = true; }, ...properties };
      for (const listener of listeners.get(type) || []) listener(event);
      return event;
    },
    setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 240, height: 240 }; },
    focus() { this.focused = true; },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : Boolean(force);
        if (enabled) classes.add(name); else classes.delete(name);
        return enabled;
      }
    }
  };
}

function boot(storage = new Map(), startTime = 1_000_000) {
  let now = startTime;
  const elements = new Map();
  const intervals = [];
  const documentListeners = new Map();
  const document = {
    body: makeElement('body'),
    createElement: (tag) => makeElement(tag),
    createElementNS: (_namespace, tag) => makeElement(tag),
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
    fire(type, event = {}) {
      for (const listener of documentListeners.get(type) || []) listener({ type, ...event });
    }
  };
  const localStorage = {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); }
  };
  class ClockDate extends Date {
    static now() { return now; }
  }
  const sandbox = {
    document,
    console,
    Date: ClockDate,
    localStorage,
    setInterval(fn) { intervals.push(fn); return intervals.length; },
    setTimeout,
    clearTimeout,
    Math,
    JSON
  };
  sandbox.window = sandbox;
  sandbox.localStorage = localStorage;
  vm.createContext(sandbox);
  vm.runInContext(APP, sandbox, { filename: 'app.js' });
  function collect(node) {
    if (node.id) elements.set(node.id, node);
    for (const child of node.children || []) collect(child);
  }
  collect(document.body);
  return {
    storage,
    document,
    element: (id) => elements.get(id),
    advance(ms) { now += ms; for (const refresh of intervals) refresh(); },
    now: () => now
  };
}

test('existing dollar control toggles compact popup with exact title and controls', () => {
  const ui = boot();
  const dollar = ui.element('floating-dollar-control');
  assert.ok(dollar, 'one existing floating dollar button is rendered');
  assert.equal(dollar.textContent, '💲');
  dollar.fire('click');
  const popup = ui.document.body.children.find((node) => node.className === 'timer-popup');
  assert.equal(ui.element('timer-title').textContent, 'run it up nigga');
  assert.equal(popup.getAttribute('role'), 'dialog');
  assert.equal(dollar.getAttribute('aria-expanded'), 'true');
  assert.equal(ui.element('timer-display').textContent, '25:00');
  assert.deepEqual(['timer-start', 'timer-pause', 'timer-edit'].map((id) => ui.element(id).textContent), ['Start', 'Blocca', 'Modifica']);
  dollar.fire('click');
  assert.equal(dollar.getAttribute('aria-expanded'), 'false');
  assert.equal(popup.getAttribute('aria-hidden'), 'true', 'closing hides the same popup');
});

test('start, pause, resume and completion use the wall-clock deadline', () => {
  const ui = boot();
  ui.element('floating-dollar-control').fire('click');
  ui.element('timer-edit').fire('click');
  ui.element('timer-decrease').fire('click');
  ui.element('timer-decrease').fire('click');
  ui.element('timer-decrease').fire('click');
  ui.element('timer-decrease').fire('click');
  ui.element('timer-decrease').fire('click');
  assert.equal(ui.element('timer-dial').getAttribute('aria-valuenow'), '20');
  ui.element('timer-confirm').fire('click');
  assert.equal(ui.element('timer-display').textContent, '20:00');

  ui.element('timer-start').fire('click');
  ui.advance(5 * 60_000);
  assert.equal(ui.element('timer-display').textContent, '15:00');
  ui.element('timer-pause').fire('click');
  ui.advance(90_000);
  assert.equal(ui.element('timer-display').textContent, '15:00', 'paused time does not continue to elapse');
  ui.element('timer-start').fire('click');
  ui.advance(15 * 60_000);
  assert.equal(ui.element('timer-display').textContent, '00:00');
  assert.equal(ui.element('timer-status').textContent, 'COMPLETED');
  assert.equal(ui.element('timer-start').disabled, true);
});

test('circular pointer dragging, precise controls, confirmation and cancel are functional', () => {
  const ui = boot();
  ui.element('floating-dollar-control').fire('click');
  ui.element('timer-edit').fire('click');
  const dial = ui.element('timer-dial');
  assert.equal(ui.element('timer-editor').getAttribute('aria-label'), 'Circular timer duration editor');
  dial.fire('pointerdown', { clientX: 215, clientY: 120, pointerId: 2, pointerType: 'touch' });
  dial.fire('pointermove', { clientX: 215, clientY: 120, pointerId: 2, pointerType: 'touch' });
  dial.fire('pointerup', { pointerId: 2, pointerType: 'touch' });
  const draggedValue = Number(dial.getAttribute('aria-valuenow'));
  assert.ok(draggedValue > 1 && draggedValue < 60, `drag updated value to ${draggedValue}`);
  assert.equal(ui.element('timer-dial-center').textContent, String(draggedValue));
  ui.element('timer-increase').fire('click');
  assert.equal(Number(dial.getAttribute('aria-valuenow')), draggedValue + 1);
  ui.element('timer-cancel').fire('click');
  assert.equal(ui.element('timer-display').textContent, '25:00', 'cancel discards unconfirmed duration changes');

  ui.element('timer-edit').fire('click');
  dial.fire('pointerdown', { clientX: 120, clientY: 25, pointerId: 3, pointerType: 'touch' });
  dial.fire('pointerup', { pointerId: 3, pointerType: 'touch' });
  ui.element('timer-confirm').fire('click');
  assert.equal(ui.element('timer-display').textContent, '01:00');
});

test('dial drag maps multiple angles, clamps duration limits, and accepts touch and mouse pointers', () => {
  const ui = boot();
  ui.element('floating-dollar-control').fire('click');
  ui.element('timer-edit').fire('click');
  const dial = ui.element('timer-dial');
  const drag = (clientX, clientY, pointerType) => {
    dial.fire('pointerdown', { clientX, clientY, pointerId: 4, pointerType });
    dial.fire('pointermove', { clientX, clientY, pointerId: 4, pointerType });
    dial.fire('pointerup', { pointerId: 4, pointerType });
    return Number(dial.getAttribute('aria-valuenow'));
  };
  assert.equal(drag(120, 25, 'touch'), 1, 'top maps to the minimum');
  assert.equal(ui.element('timer-decrease').disabled, true, 'minimum is clamped');
  assert.equal(drag(215, 120, 'mouse'), 16, 'right-hand angle maps clockwise');
  assert.equal(drag(120, 215, 'touch'), 31, 'bottom-hand angle maps clockwise');
  assert.equal(drag(25, 120, 'mouse'), 45, 'left-hand angle maps clockwise');
  for (let i = 0; i < 59; i += 1) ui.element('timer-increase').fire('click');
  assert.equal(dial.getAttribute('aria-valuenow'), '60');
  assert.equal(ui.element('timer-increase').disabled, true, 'maximum is clamped');
  ui.element('timer-confirm').fire('click');
  assert.equal(ui.element('timer-display').textContent, '60:00');
});

test('timer remains accurate and running across popup collapse, reload and page navigation', () => {
  const storage = new Map();
  const firstPage = boot(storage, 2_000_000);
  firstPage.element('floating-dollar-control').fire('click');
  firstPage.element('timer-edit').fire('click');
  for (let i = 0; i < 24; i += 1) firstPage.element('timer-decrease').fire('click');
  firstPage.element('timer-confirm').fire('click');
  firstPage.element('timer-start').fire('click');
  firstPage.element('floating-dollar-control').fire('click');
  firstPage.advance(30_000);
  assert.equal(firstPage.element('timer-display').textContent, '00:30');

  const nextPage = boot(storage, firstPage.now() + 15_000);
  assert.equal(nextPage.element('timer-display').textContent, '00:15');
  assert.equal(nextPage.element('timer-status').textContent, 'RUNNING');
  nextPage.advance(15_000);
  assert.equal(nextPage.element('timer-display').textContent, '00:00');
  assert.equal(nextPage.element('timer-status').textContent, 'COMPLETED');
});
