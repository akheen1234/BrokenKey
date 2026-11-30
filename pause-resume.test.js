import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

class MockElement extends EventTarget {
  constructor(id = '') {
    super();
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.dataset = {};
    this.classes = new Set();
    this.classList = {
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
      toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); },
      contains: (c) => this.classes.has(c)
    };
    this.style = {};
    this.disabled = false;
    this.readOnly = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  querySelector() { return new MockElement(); }
  querySelectorAll() { return [new MockElement()]; }
  scrollIntoView() {}
  focus() { this.focused = true; }
  getContext() {
    return { clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {}, arc() {}, fill() {} };
  }
}

// Deterministic clock: controls Date.now, setInterval, setTimeout.
function createClock() {
  let now = 1_000_000;
  let nextId = 1;
  const jobs = new Map();
  const saved = {
    now: Date.now, si: globalThis.setInterval, ci: globalThis.clearInterval,
    st: globalThis.setTimeout, ct: globalThis.clearTimeout
  };
  Date.now = () => now;
  globalThis.setInterval = (fn, ms) => { const id = nextId++; jobs.set(id, { fn, ms, at: now + ms, every: true }); return id; };
  globalThis.setTimeout = (fn, ms) => { const id = nextId++; jobs.set(id, { fn, ms, at: now + ms, every: false }); return id; };
  globalThis.clearInterval = (id) => { jobs.delete(id); };
  globalThis.clearTimeout = (id) => { jobs.delete(id); };
  return {
    activeIntervals: () => [...jobs.values()].filter((j) => j.every).length,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let nextId_ = null;
        let nextAt = Infinity;
        for (const [id, j] of jobs) if (j.at <= target && j.at < nextAt) { nextAt = j.at; nextId_ = id; }
        if (nextId_ === null) break;
        const j = jobs.get(nextId_);
        now = j.at;
        if (j.every) j.at += j.ms; else jobs.delete(nextId_);
        j.fn();
      }
      now = target;
    },
    restore() {
      Date.now = saved.now; globalThis.setInterval = saved.si; globalThis.clearInterval = saved.ci;
      globalThis.setTimeout = saved.st; globalThis.clearTimeout = saved.ct;
    }
  };
}

function loadApp() {
  const elements = {};
  const getEl = (id) => (elements[id] ||= new MockElement(id));
  const docHandlers = {};
  const winHandlers = {};
  const doc = {
    getElementById: getEl,
    querySelectorAll: () => [new MockElement()],
    body: new MockElement('body'),
    hidden: false,
    addEventListener: (type, fn) => { (docHandlers[type] ||= []).push(fn); }
  };
  const win = {
    location: { href: '' },
    addEventListener: (type, fn, capture) => { (winHandlers[type] ||= []).push({ fn, capture: Boolean(capture) }); },
    removeEventListener() {}
  };
  const storage = { getItem: () => null, setItem() {} };
  const code = fs.readFileSync(new URL('./script.js', import.meta.url), 'utf8');
  const fn = new Function(
    'document', 'window', 'localStorage', 'KeyboardEvent', 'Event',
    'cancelAnimationFrame', 'requestAnimationFrame', 'performance',
    'module', 'exports', code
  );
  const mod = { exports: {} };
  fn(doc, win, storage, Event, Event, () => {}, () => 0, { now: () => Date.now() }, mod, mod.exports);
  const fire = (handlers, type, event) => {
    // Mirror the browser: capture-phase listeners run before bubble-phase ones.
    const list = (handlers[type] || []).map((h) => (typeof h === 'function' ? { fn: h, capture: false } : h));
    [...list.filter((h) => h.capture), ...list.filter((h) => !h.capture)].forEach((h) => h.fn(event));
  };
  return {
    ...mod.exports, elements, doc,
    hideTab() { doc.hidden = true; fire(docHandlers, 'visibilitychange', {}); },
    showTab() { doc.hidden = false; fire(docHandlers, 'visibilitychange', {}); },
    pressEsc(extra = {}) {
      const ev = { key: 'Escape', repeat: false, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
      fire(winHandlers, 'keydown', ev);
      return ev;
    }
  };
}

// Sets up a running 30s test with `typed` correct characters.
function startRun(app, clock, typed = 'The ') {
  app.setTestPassage('The quick brown fox jumps over the lazy dog.');
  app.resetTest();
  app.setTestPassage('The quick brown fox jumps over the lazy dog.');
  const input = app.elements['typing-input'];
  input.value = typed;
  input.selectionStart = typed.length;
  app.handleInput({ inputType: 'insertText' });
  return input;
}

function withClock(run) {
  const clock = createClock();
  try { run(clock); } finally { clock.restore(); }
}

test('pause only works while running', () => withClock((clock) => {
  const app = loadApp();
  app.setTestTyping(false);
  assert.equal(app.pauseTest(), false, 'cannot pause from READY');
  assert.equal(app.resumeTest(), false, 'cannot resume when not paused');
  assert.equal(app.getTestState().testState, 'READY');
}));

test('pause freezes the countdown and resume continues from where it stopped', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  clock.advance(5000);
  assert.equal(app.getTimeLeft(), 25);
  assert.equal(app.pauseTest(), true);
  assert.equal(app.getTestState().testState, 'PAUSED');
  assert.equal(clock.activeIntervals(), 0, 'interval cleared on pause');
  clock.advance(10_000);
  assert.equal(app.getTimeLeft(), 25, 'no ticks while paused');
  assert.equal(app.resumeTest(), true);
  clock.advance(3000);
  assert.equal(app.getTimeLeft(), 22);
  assert.equal(app.getTestState().testState, 'RUNNING');
}));

test('a pause in the middle of a second does not lose or add time', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  clock.advance(2400);            // 2 ticks done, 400ms into the third second
  app.pauseTest();
  clock.advance(60_000);
  app.resumeTest();
  clock.advance(599);
  assert.equal(app.getTimeLeft(), 28, 'third tick not due yet');
  clock.advance(1);
  assert.equal(app.getTimeLeft(), 27, 'third tick lands 600ms after resume');
}));

test('active time and WPM exclude paused time', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock, 'The ');
  clock.advance(4000);
  app.pauseTest();
  clock.advance(120_000);
  assert.equal(app.getActiveElapsedMs(), 4000, 'frozen while paused');
  app.resumeTest();
  clock.advance(1000);
  assert.equal(app.getActiveElapsedMs(), 5000);
  assert.equal(app.getTestState().pausedTotalMs, 120_000);
  const expected = Math.round(app.getTestState().totalTyped / 5 / (5 / 60));
  assert.equal(app.calculateWPM(), expected);
}));

test('multiple pause/resume cycles accumulate correctly', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  for (let i = 0; i < 3; i++) {
    clock.advance(2000);
    app.pauseTest();
    clock.advance(7000);
    app.resumeTest();
  }
  clock.advance(1000);
  assert.equal(app.getActiveElapsedMs(), 7000);
  assert.equal(app.getTimeLeft(), 23);
  assert.equal(clock.activeIntervals(), 1, 'exactly one interval running');
}));

test('typing is ignored while paused and text is preserved', () => withClock((clock) => {
  const app = loadApp();
  const input = startRun(app, clock, 'The ');
  app.pauseTest();
  assert.equal(input.readOnly, true);
  const before = app.getTestState();
  input.value = 'The quick';
  app.handleInput({ inputType: 'insertText' });
  app.handleKeyDown({ key: 'q', code: 'KeyQ', ctrlKey: false, metaKey: false, altKey: false });
  const after = app.getTestState();
  assert.equal(after.totalTyped, before.totalTyped);
  assert.equal(after.mistakes, before.mistakes);
  assert.equal(after.charIndex, before.charIndex);
  app.resumeTest();
  assert.equal(input.readOnly, false);
  assert.equal(input.focused, true, 'input refocused on resume');
}));

test('pause button label and body class follow state', () => withClock((clock) => {
  const app = loadApp();
  const btn = app.elements['pause-btn'];
  startRun(app, clock);
  assert.equal(btn.disabled, false);
  assert.match(btn.textContent, /Pause/);
  app.pauseTest();
  assert.match(btn.textContent, /Resume/);
  assert.ok(app.doc.body.classes.has('is-paused'));
  assert.equal(app.elements['status-label'].textContent, 'PAUSED');
  app.resumeTest();
  assert.ok(!app.doc.body.classes.has('is-paused'));
}));

test('hidden tab auto-pauses and never auto-resumes', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  clock.advance(3000);
  app.hideTab();
  assert.equal(app.getTestState().testState, 'PAUSED');
  app.showTab();
  assert.equal(app.getTestState().testState, 'PAUSED', 'stays paused when tab returns');
}));

test('hidden tab does nothing when no test is running', () => withClock((clock) => {
  const app = loadApp();
  app.hideTab();
  assert.equal(app.getTestState().testState, 'READY');
}));

test('Esc toggles pause, ignores key repeat, and is ignored when idle', () => withClock((clock) => {
  const app = loadApp();
  app.pressEsc();
  assert.equal(app.getTestState().testState, 'READY', 'no effect before the test starts');
  startRun(app, clock);
  const ev = app.pressEsc();
  assert.equal(app.getTestState().testState, 'PAUSED');
  assert.equal(ev.prevented, true);
  app.pressEsc({ repeat: true });
  assert.equal(app.getTestState().testState, 'PAUSED', 'held key does not flicker');
  app.pressEsc();
  assert.equal(app.getTestState().testState, 'RUNNING');
}));

test('Esc is ignored while a modal is open', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  const modal = app.elements['replay-modal'];
  modal.classList.remove('hidden');
  modal.classes.clear();           // no "hidden" class = open
  app.pressEsc();
  assert.equal(app.getTestState().testState, 'RUNNING');
}));

test('reset while paused returns to a clean READY state', () => withClock((clock) => {
  const app = loadApp();
  const input = startRun(app, clock);
  clock.advance(4000);
  app.pauseTest();
  app.resetTest();
  const s = app.getTestState();
  assert.equal(s.testState, 'READY');
  assert.equal(s.pausedTotalMs, 0);
  assert.equal(input.readOnly, false);
  assert.equal(app.getTimeLeft(), app.getTimeLimit());
  assert.equal(clock.activeIntervals(), 0);
  assert.ok(!app.doc.body.classes.has('is-paused'));
  assert.equal(app.elements['pause-btn'].disabled, true);
}));

test('test still expires after resume and completes exactly once', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  clock.advance(10_000);
  app.pauseTest();
  clock.advance(30_000);
  app.resumeTest();
  clock.advance(19_999);
  assert.equal(app.getTestState().testState, 'RUNNING');
  clock.advance(1);
  clock.advance(200);               // finish timeout
  assert.equal(app.getTestState().testState, 'COMPLETED');
  assert.equal(clock.activeIntervals(), 0);
  assert.equal(app.pauseTest(), false, 'cannot pause a finished test');
  assert.equal(app.elements['pause-btn'].disabled, true);
}));

test('finishing while paused completes cleanly with active-time stats', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  clock.advance(6000);
  app.pauseTest();
  clock.advance(50_000);
  app.finishTest();
  assert.equal(app.getTestState().testState, 'COMPLETED');
  assert.equal(app.getActiveElapsedMs(), 6000);
  assert.equal(clock.activeIntervals(), 0);
}));

test('free run: pause freezes the count-up timer', () => withClock((clock) => {
  const app = loadApp();
  app.setTimeLimit(0);
  startRun(app, clock);
  clock.advance(3000);
  assert.equal(app.getTimeLeft(), 3);
  app.pauseTest();
  clock.advance(20_000);
  assert.equal(app.getTimeLeft(), 3);
  app.resumeTest();
  clock.advance(2000);
  assert.equal(app.getTimeLeft(), 5);
  assert.equal(app.getTestState().testState, 'RUNNING', 'free run never expires');
}));

test('learn mode sessions cannot be paused', () => withClock((clock) => {
  const app = loadApp();
  app.elements['typing-input'].value = '';
  const ok = app.startLearningSession('abc def', () => {});
  if (ok) assert.equal(app.pauseTest(), false);
}));

test('rapid pause/resume toggling never creates duplicate timers', () => withClock((clock) => {
  const app = loadApp();
  startRun(app, clock);
  for (let i = 0; i < 20; i++) { app.togglePause(); }
  if (app.getTestState().testState === 'PAUSED') app.togglePause();
  clock.advance(1000);
  assert.equal(clock.activeIntervals(), 1);
  assert.equal(app.getTimeLeft(), 29);
}));