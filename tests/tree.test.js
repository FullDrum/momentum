const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../core.js');

// Acceptance tests for Phase 4a: tree-within-date rendering and set-to-today
// cascade. The app functions run in a vm with stubbed DOM/rendering.

function app() {
  const keyHandlers = [];
  let readyHandler;
  const element = () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {}, classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector() { return null; } });
  const context = vm.createContext({
    MomentumCore: core,
    console: { log() {}, warn() {}, error() {} },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [2026, 8, 19, 12])); }
      static now() { return new Date(2026, 8, 19, 12).getTime(); }
    },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    document: { hidden: false, readyState: 'loading', activeElement: null,
      getElementById() { return null; }, querySelector: element, querySelectorAll() { return []; },
      createElement: element, head: element(), body: element(), documentElement: element(), addEventListener(type, handler) { if (type === 'keydown') keyHandlers.push(handler); if (type === 'DOMContentLoaded') readyHandler = handler; }
    },
    window: { addEventListener() {}, open() {} }, navigator: {},
    setTimeout() {}, clearTimeout() {}, setInterval() {}, requestAnimationFrame() {},
    location: { reload() {} }, alert() {}, prompt() {},
    Event: function(type) { return { type: type, bubbles: false }; }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), context);
  context.renderActual = context.render;
  context.render = () => {};
  context.showStatusBanner = () => {};
  context.updateQueueBanner = () => {};
  context.markLastSync = () => {};
  context.keyHandlers = keyHandlers;
  context.readyHandler = readyHandler;
  return context;
}

function node(id, name, parentId, date) {
  return { id, name, parentId, isSection: false, done: false, date, order: 1 };
}

test('deferred list keeps a task in place across late layout and yields to manual scrolling', () => {
  const c = app(), frames = [], listeners = new Map();
  c.requestAnimationFrame = cb => frames.push(cb);
  c.document.addEventListener = (type, cb) => listeners.set(type, cb);
  c.document.removeEventListener = (type, cb) => {
    if (listeners.get(type) === cb) listeners.delete(type);
  };
  const tree = {scrollTop: 46080, getBoundingClientRect: () => ({top: 120, bottom: 680})};
  let top = 46220;
  const row = {dataset: {id: 'p'}, parentElement: tree, getBoundingClientRect() {
    return {top: 120 + top - tree.scrollTop, bottom: 148 + top - tree.scrollTop};
  }};
  c.document.getElementById = id => id === 'disp_p' ? {closest: () => row} : null;
  const position = c.captureListPosition(tree, 'p');
  top += 540;
  c.restoreListPosition(tree, position);
  assert.equal(row.getBoundingClientRect().top, 260);
  frames.shift()();
  top -= 127;
  frames.shift()();
  assert.equal(row.getBoundingClientRect().top, 260, 'correct late row measurements');
  listeners.get('wheel')();
  tree.scrollTop += 80;
  while (frames.length) frames.shift()();
  assert.equal(row.getBoundingClientRect().top, 180, 'never undo manual scroll');
  assert.equal(listeners.size, 0);
  c.restoreListPosition(tree, position);
  row.parentElement = null;
  top += 100;
  const saved = tree.scrollTop;
  while (frames.length) frames.shift()();
  assert.equal(tree.scrollTop, saved, 'ignore replaced rows');
  assert.equal(listeners.size, 0);
});

test('All Tasks toggles only the same-date branch without replacing measured rows', () => {
  const c = app();
  c.activeTab = 'all';
  c.nodes = [node('p', 'Parent', null, c.TODAY), node('c', 'Child', 'p', c.TODAY),
    node('g', 'Grandchild', 'c', c.TODAY), node('other', 'Other day', 'p', '2026-09-21')];
  const attrs = {}, removed = [], bound = [];
  const tree = { classList: {toggle() {}} };
  const button = {dataset: {toggle:'p'}, closest: () => row, setAttribute(k,v) { attrs[k] = v; }};
  const siblings = [1,2,0].map(depth => ({dataset: {depth: String(depth)},
    remove() { removed.push(depth); siblings.shift(); }}));
  const row = {parentElement:tree, getBoundingClientRect: () => ({top:200}),
    querySelector: () => button, get nextElementSibling() { return siblings[0]; },
    after(fragment) { assert.equal(fragment, template.content); }};
  const template = {content: {}};
  c.document.getElementById = id => id === 'treeEl' ? tree : null;
  c.document.createElement = tag => { assert.equal(tag, 'template'); return template; };
  c.attachEvents = c.attachDragEvents = root => bound.push(root);
  c.render = () => assert.fail('must retain the existing rows');
  c.rowHTML = (n, depth) => n.id + depth;
  c.collapsed = {p:true};
  assert.equal(c.updateAllBranch(button), true);
  assert.deepEqual(removed, [1,2]);
  assert.equal(attrs['aria-expanded'], 'false');
  assert.equal(attrs['aria-label'], 'Expand Parent');
  c.collapsed.p = false;
  assert.equal(c.updateAllBranch(button), true);
  assert.equal(template.innerHTML, 'c1g2');
  assert.deepEqual(bound, [template.content, template.content]);
  assert.equal(attrs['aria-expanded'], 'true');
  c.collapsed.c = true;
  c.updateAllBranch(button);
  assert.equal(template.innerHTML, 'c1', 'nested collapse survives parent toggle');
  c.activeTab = 'today';
  assert.equal(c.updateAllBranch(button), false);
});

test('bottom offset uses only the missing height and releases it on scroll or expansion', () => {
  const c = app(), listeners = new Map();
  let tail, scroll = 53, natural = 690;
  const tree = {
    clientHeight:637, get scrollHeight() { return natural + (tail ? tail.offsetHeight : 0); },
    get scrollTop() { return scroll; },
    set scrollTop(v) { scroll = Math.min(v, this.scrollHeight - this.clientHeight); },
    appendChild(el) { tail = el; },
    addEventListener(k,f) { listeners.set(k,f); },
    removeEventListener(k) { listeners.delete(k); }
  };
  c.window.addEventListener = tree.addEventListener;
  c.window.removeEventListener = tree.removeEventListener;
  c.document.createElement = () => ({style:{}, setAttribute(){},
    get offsetHeight() { return parseInt(this.style.height, 10); }, remove() { tail = null; }});
  const row = {getBoundingClientRect: () => ({top:333.000015 - scroll})};
  c.keepBranchOffset(tree, row, 196);
  assert.equal(scroll, 137);
  assert.equal(tail.offsetHeight, 84);
  tree.scrollTop -= 30;
  listeners.get('scroll')();
  assert.equal(tail.offsetHeight, 54);
  assert.equal(scroll, 107);
  tree.scrollTop = 40;
  listeners.get('scroll')();
  assert.equal(tail, null);
  assert.equal(listeners.size, 0);
  tree.scrollTop = 53;
  c.keepBranchOffset(tree, row, 196);
  natural += 84;
  c.keepBranchOffset(tree, row, 196);
  assert.equal(scroll, 137);
  assert.equal(tail, null);
  assert.equal(listeners.size, 0);
});

test('mobile truncation measures every row before writing any button classes', () => {
  const c = app(), events = [], states = new Map();
  const displays = Array.from({length: 1800}, (_, i) => ({
    dataset: {disp: String(i)}, classList: {contains() { return i === 2; }},
    get scrollHeight() { events.push('read'); return i % 2 ? 40 : 100; },
    get clientHeight() { events.push('read'); return 40; }
  }));
  const buttons = displays.map(el => ({dataset: {showmore: el.dataset.disp},
    classList: {toggle(name, needed) { events.push('write'); states.set(el.dataset.disp, needed); }}
  }));
  c.updateMobileShowMore({querySelectorAll(selector) { return selector === '[data-showmore]' ? buttons : displays; }});
  const firstWrite = events.indexOf('write');
  assert.equal(firstWrite, 1799 * 2);
  assert.ok(events.slice(firstWrite).every(x => x === 'write'), 'no layout reads after writes');
  assert.equal(states.get('0'), true);
  assert.equal(states.get('1'), false);
  assert.equal(states.has('2'), false, 'expanded text keeps its collapse control');
});

test('attaching handlers never measures hidden editors; activation still sizes the editor', () => {
  const c = app(); let reads = 0;
  const input = {style: {}, addEventListener() {}, classList: {add() {}}, focus() {},
    get scrollHeight() { reads++; return 144; }
  };
  c.document.getElementById = () => ({querySelectorAll(selector) { return selector === '.node-input' ? [input] : []; }});
  c.attachEvents();
  assert.equal(reads, 0);
  c.switchToEdit(input, {style: {}});
  assert.equal(reads, 1);
  assert.equal(input.style.height, '144px');
});

test('large mobile lists measure nearby rows only, refresh on resize and release old observers', () => {
  const c = app(), observers = [], resizes = [], events = [], states = new Map();
  c.window.IntersectionObserver = class {
    constructor(callback, options) { this.callback = callback; this.options = options; this.rows = []; observers.push(this); }
    observe(row) { this.rows.push(row); }
    disconnect() { this.disconnected = true; }
  };
  c.window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; resizes.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  let narrow = true;
  const displays = Array.from({length: 1800}, (_, i) => ({
    dataset: {disp: String(i)}, classList: {contains() { return i === 2; }},
    get scrollHeight() { events.push('read'); return narrow ? 100 : 40; },
    get clientHeight() { events.push('read'); return 40; }
  }));
  const buttons = displays.map(el => ({dataset: {showmore: el.dataset.disp},
    classList: {toggle(name, needed) { events.push('write'); states.set(el.dataset.disp, needed); }}
  }));
  const rows = displays.map(display => ({querySelector() { return display; }}));
  const tree = {classList: {contains() { return true; }}, querySelectorAll(selector) {
    return selector === '[data-showmore]' ? buttons : rows;
  }};
  c.updateMobileShowMore(tree);
  assert.equal(events.length, 0, 'registration cannot force offscreen layout');
  assert.equal(observers[0].rows.length, 1800, 'all rows remain available for scrolling');
  assert.equal(observers[0].options.root, tree);
  observers[0].callback(rows.map((target, i) => ({target, isIntersecting: i < 3})));
  assert.deepEqual(events, ['read', 'read', 'read', 'read', 'write', 'write']);
  assert.equal(states.size, 2, 'expanded row keeps its collapse button');
  events.length = 0; narrow = false;
  resizes[0].callback();
  assert.equal(states.get('0'), false, 'wider viewport removes unnecessary control');
  events.length = 0;
  observers[0].callback([{target: rows[0], isIntersecting: false}, {target: rows[1797], isIntersecting: true}]);
  assert.ok(states.has('1797'), 'scrolling reveals late rows without rebuilding the list');
  assert.equal(events.filter(x => x === 'read').length, 4, 'leaving row is no longer measured');
  c.updateMobileShowMore(tree);
  assert.ok(observers[0].disconnected && resizes[0].disconnected);
  events.length = 0;
  observers[0].callback([{target: rows[10], isIntersecting: true}]);
  resizes[0].callback();
  assert.equal(events.length, 0, 'queued callbacks from previous render cannot touch stale DOM');
  c.stopMobileShowMore();
  assert.ok(observers[1].disconnected && resizes[1].disconnected);
});

test('date view uses fresh linear indexes after a move and undo, without repeated task scans', () => {
  const c = app(); c.activeTab = 'all'; c.hideDone = false;
  c.nodes = Array.from({length: 1800}, (_, i) => node(String(i), 'Synthetic task', i % 3 ? String(i - 1) : null, c.TODAY));
  c.nodes.find = () => { throw new Error('repeated full parent scan'); };
  c.children = () => { throw new Error('repeated full child scan'); };
  const original = Array.from(c.visibleList(), r => [r.node.id, r.depth]);
  assert.equal(original.length, 1800);
  assert.deepEqual(original.slice(0, 3), [['0', 0], ['1', 1], ['2', 2]]);
  c.nodes[1].parentId = null;
  assert.deepEqual(Array.from(c.visibleList(), r => r.depth).slice(0, 3), [0, 0, 1]);
  c.nodes[1].parentId = '0';
  assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), original);
});

test('flat row rendering reuses visible-child information without rescanning children', () => {
  const c = app();
  c.activeTab = 'all';
  c.children = () => { throw new Error('unnecessary full task scan'); };
  assert.match(c.rowHTML(node('p', 'Synthetic parent', null, c.TODAY), 0, true, true), /data-toggle="p"/);
});

test('All Tasks nests same-date children under their parent and separates different-date ones', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    node('c1', 'Same day child', 'p', '2026-09-19 12:00:00'),
    node('c2', 'Tomorrow child', 'p', '2026-09-20 10:00:00')
  ];
  const rows = Array.from(c.visibleList(), r => ({ id: r.node.id, depth: r.depth }));
  const ids = rows.map(r => r.id);
  const depth = id => rows.find(r => r.id === id).depth;
  assert.equal(depth('p'), 0);
  assert.equal(depth('c1'), 1, 'child nests under parent');
  assert.equal(depth('c2'), 0, 'different-date child starts its own date block');
  assert.equal(ids.indexOf('c1'), ids.indexOf('p') + 1, 'child is adjacent to parent');
});

test('Today excludes a future child of a today parent', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent today', null, '2026-09-19 10:00:00'),
    node('c1', 'Child today', 'p', '2026-09-19 12:00:00'),
    node('c2', 'Child later', 'p', '2026-09-20 10:00:00')
  ];
  const ids = Array.from(c.visibleList(), r => r.node.id);
  assert.ok(ids.includes('p') && ids.includes('c1'), 'today parent and same-date child appear');
  assert.ok(!ids.includes('c2'), 'future child stays outside Today');
});

for (const view of ['today', 'all']) {
  test(`${view} collapses a task's whole block and reopens it in tree order`, () => {
    const c = app();
    c.activeTab = view;
    c.hideDone = false;
    c.collapsed = {};
    c.nodes = [
      node('p', 'Parent', null, '2026-09-19 10:00:00'),
      node('c', 'Child on same day', 'p', '2026-09-19 10:00:00'),
      node('g', 'Grandchild today', 'c', '2026-09-19 11:00:00')
    ];
    const ids = () => Array.from(c.visibleList(), r => r.node.id);
    assert.deepEqual(ids(), ['p', 'c', 'g']);
    assert.equal(c.visibleList()[0].hasVisibleChildren, true);
    c.collapsed.p = true;
    assert.deepEqual(ids(), ['p'], 'a matched grandchild must not escape a closed ancestor');
    c.collapsed.p = false;
    c.collapsed.c = true;
    assert.deepEqual(ids(), ['p', 'c']);
    c.collapsed.c = false;
    assert.deepEqual(ids(), ['p', 'c', 'g']);
  });
}

test('a watched child stays in its own list when an active parent is collapsed', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.showWatchedToday = true;
  c.collapsed = { p: true };
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    { ...node('w', 'Watched child', 'p', '2026-09-19 10:00:00'), watching: true, done: true }
  ];
  assert.deepEqual(Array.from(c.visibleList(), r => ({ id: r.node.id, depth: r.depth })),
    [{ id: 'p', depth: 0 }, { id: 'w', depth: 0 }]);
});

for (const [parentDay, childDay] of [['2026-09-19', '2026-09-20'], ['2026-09-20', '2026-09-19']]) {
  test(`independent dates: parent ${parentDay}, child ${childDay}, including collapse and reload`, () => {
    const c = app();
    c.nodes = [node('p', 'Synthetic parent', null, parentDay), node('c', 'Synthetic child', 'p', childDay)];
    c.nodes = c.normalizeNodes(c.nodes);
    const saved = JSON.stringify(c.nodes);
    for (const collapsed of [{}, { p: true }]) {
      c.collapsed = collapsed;
      c.activeTab = 'today';
      assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), [[parentDay === '2026-09-19' ? 'p' : 'c', 0]]);
      c.activeTab = 'all';
      assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), [['p', 0], ['c', 0]]);
      assert.equal(c.visibleList()[0].hasVisibleChildren, false);
      assert.equal(JSON.stringify(c.nodes), saved, 'projection must not mutate dates or hierarchy');
      c.nodes = c.normalizeNodes(JSON.parse(saved));
    }
    assert.equal(c.breadcrumb('c'), 'Synthetic parent');
    c.activeTab = 'tree'; c.collapsed = {};
    assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), [['p', 0], ['c', 1]]);
  });
}

test('today grandchild escapes a different-date intermediate parent, even when ancestors are collapsed', () => {
  const c = app();
  c.nodes = [node('p', 'Parent', null, '2026-09-19'), node('c', 'Future child', 'p', '2026-09-20'), node('g', 'Today grandchild', 'c', '2026-09-19')];
  c.activeTab = 'today'; c.collapsed = { p: true, c: true };
  assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), [['p', 0], ['g', 0]]);
});

test('All Tasks renders each row in its own group when dates repeat in tree order', () => {
  const c = app();
  c.activeTab = 'all'; c.collapsed = {}; c.hideDone = false;
  c.nodes = [node('p', 'Parent today', null, '2026-09-19'), node('c', 'Future child', 'p', '2026-09-20'), node('q', 'Future parent', null, '2026-09-20'), node('r', 'Today child', 'q', '2026-09-19'), node('s', 'Today grandchild', 'r', '2026-09-19')];
  const tree = { setAttribute() {}, classList: {remove() {}, toggle() {}}, scrollTop: 0, innerHTML: '' };
  c.document.getElementById = id => id === 'treeEl' ? tree : null;
  c.rowHTML = n => `<task id="${n.id}"></task>`;
  c.attachEvents = c.attachDragEvents = c.updateZoomCrumb = () => {};
  c.renderActual();
  const groups = tree.innerHTML.split('<div class="section-label">').slice(1);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(g => Array.from(g.matchAll(/<task id="([^"]+)"/g), m => m[1])), [['p', 'r', 's'], ['c', 'q']]);
});

test('Today on a child moves its descendants, preserving parent and siblings', () => {
  const c = app();
  c.nodes = [node('p', 'Parent', null, '2026-09-20'), node('c', 'Child', 'p', '2026-09-21'), node('g', 'Grandchild', 'c', '2026-09-22'), node('s', 'Sibling', 'p', '2026-09-23')];
  c.setTaskToday(c.nodes[1]);
  assert.deepEqual(c.nodes.map(n => n.date.slice(0, 10)), ['2026-09-20', '2026-09-19', '2026-09-19', '2026-09-23']);
  c.activeTab = 'today';
  assert.deepEqual(Array.from(c.visibleList(), r => [r.node.id, r.depth]), [['c', 0], ['g', 1]]);
});

for (const control of ['desktop collapse', 'mobile collapse', 'zoom']) {
  test(`one Undo restores every branch date after Today and ${control}; view changes preserve Redo`, () => {
    const c = app();
    c.activeTab = 'tree';
    c.nodes = [
      node('p', 'Synthetic parent', null, '2026-09-20 08:00:00'),
      node('c', 'Synthetic child', 'p', '2026-09-21 09:00:00'),
      node('g', 'Synthetic grandchild', 'c', '2026-09-18 10:00:00'),
      node('s', 'Unrelated sibling', null, '2026-09-23 11:00:00')
    ];
    const before = JSON.stringify(c.nodes);
    const button = { dataset: { toggle: 'p' } };
    const tree = { querySelectorAll(selector) {
      if (control === 'desktop collapse' && selector === '[data-toggle]') return [button];
      if (control === 'mobile collapse' && (selector === '[data-toggle]' || selector === '.mobile-toggle')) return [button];
      return [];
    } };
    c.document.getElementById = id => id === 'treeEl' ? tree : null;
    c._origAttachEvents();
    const changeView = () => control === 'zoom' ? c.zoomInto('p') : button.onclick({ stopPropagation() {} });
    c.pushUndo();
    c.setTaskToday(c.nodes[0]);
    const scheduled = JSON.stringify(c.nodes);
    changeView();
    c.undo();
    assert.equal(JSON.stringify(c.nodes), before, 'a single Undo restores original dates, IDs and hierarchy');
    for (const id of ['p', 'c', 'g']) {
      assert.equal(c.queueState.saves[id].date, JSON.parse(before).find(n => n.id === id).date, 'restored date is queued for persistence');
    }
    changeView();
    c.redo();
    assert.equal(JSON.stringify(c.nodes), scheduled, 'view-only actions must not erase Redo');
    c.undo();
    assert.equal(JSON.stringify(c.nodes), before, 'Undo after Redo restores the whole branch again');
  });
}

for (const control of ['badge', 'editing shortcut', 'global shortcut']) {
  test(`remove from Today through ${control} removes the selected branch and supports Undo`, () => {
    const c = app();
    c.activeTab = 'today';
    c.nodes = [
      node('a', 'Ancestor', null, '2026-09-19 07:00:00'),
      node('p', 'Selected parent', 'a', '2026-09-19 08:00:00'),
      node('c', 'Child', 'p', '2026-09-19 09:00:00'),
      node('g', 'Grandchild', 'c', '2026-09-19 10:00:00'),
      node('s', 'Sibling', 'a', '2026-09-19 11:00:00')
    ];
    const before = JSON.stringify(c.nodes);
    if (control === 'badge') {
      const badge = { dataset: { settoday: 'p' }, style: {} };
      const tree = { querySelectorAll: selector => selector === '[data-settoday]' ? [badge] : [] };
      c.document.getElementById = id => id === 'treeEl' ? tree : null;
      c._origAttachEvents();
      badge.onclick({ stopPropagation() {} });
    } else if (control === 'editing shortcut') {
      const event = { key: 'X', ctrlKey: true, shiftKey: true, preventDefault() { this.defaultPrevented = true; } };
      c.focusId = 'p';
      c.handleKey(event,
        { dataset: { id: 'p', flat: 'true' }, value: 'Selected parent' });
      c.keyHandlers.forEach(handler => handler(event));
    } else {
      c.focusId = 'p';
      c.keyHandlers.forEach(handler => handler({ key: 'X', ctrlKey: true, shiftKey: true, preventDefault() {} }));
    }
    for (const id of ['p', 'c', 'g']) {
      const task = c.nodes.find(n => n.id === id);
      assert.equal(task.date, '2026-09-18 00:00:00', 'every selected descendant moves to yesterday');
      assert.equal(c.queueState.saves[id].date, task.date, 'each changed date must be queued');
    }
    assert.equal(c.nodes[0].date, '2026-09-19 07:00:00', 'ancestor stays unchanged');
    assert.equal(c.nodes[4].date, '2026-09-19 11:00:00', 'sibling stays unchanged');
    assert.deepEqual(Array.from(c.visibleList(), r => r.node.id), ['a', 's']);
    const after = JSON.stringify(c.nodes);
    c.undo();
    assert.equal(JSON.stringify(c.nodes), before);
    c.redo();
    assert.equal(JSON.stringify(c.nodes), after);
  });
}

for (const control of ['desktop', 'mobile']) {
  for (const action of ['setTaskToday', 'removeTaskFromToday']) {
    test(`${control} tab navigation does not consume ${action} Undo or clear Redo`, () => {
      const c = app();
      c.checkMobile = () => {};
      const button = { dataset: { tab: 'all' }, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {} };
      c.document.querySelectorAll = selector =>
        (control === 'desktop' && selector === '.tab') ||
        (control === 'mobile' && selector.startsWith('.mobile-nav-btn')) ? [button] : [];
      c.document.getElementById = id => id === 'collapseBtn' ? {} : null;
      c.readyHandler();
      c.activeTab = 'today';
      c.nodes = [node('p', 'Parent', null, '2026-09-19 08:00:00'), node('c', 'Child', 'p', '2026-09-20 09:00:00')];
      const before = JSON.stringify(c.nodes);
      c.pushUndo(); c[action](c.nodes[0]);
      const after = JSON.stringify(c.nodes);
      button.onclick();
      assert.equal(c.activeTab, 'all');
      c.undo();
      assert.equal(JSON.stringify(c.nodes), before, 'one Undo restores branch dates after switching tabs');
      assert.equal(c.navHistory.at(-1).tab, 'today');
      button.onclick();
      c.redo();
      assert.equal(JSON.stringify(c.nodes), after, 'switching tabs preserves Redo');
    });
  }
}

test('setTaskToday cascades today date to the whole subtree', () => {
  const c = app();
  c.nodes = [
    node('p', 'Parent', null, null),
    node('c1', 'Child', 'p', null),
    node('c2', 'Grandchild', 'c1', null)
  ];
  c.setTaskToday(c.nodes.find(n => n.id === 'p'));
  const day = id => c.nodes.find(n => n.id === id).date.slice(0, 10);
  assert.equal(day('p'), '2026-09-19');
  assert.equal(day('c1'), '2026-09-19');
  assert.equal(day('c2'), '2026-09-19');
});

test('structure: set-to-today cascade is wired', () => {
  const src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  assert.match(src, /function setTaskToday/);
  assert.match(src, /setTaskToday\(/);
});

test('structure: Tab indent is enabled without changing the child date', () => {
  const src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  assert.doesNotMatch(src, /inp\.dataset\.flat === 'true'\) return/, 'flat-view Tab guard is removed');
  assert.doesNotMatch(src, /cur\.date = target\.date/, 'indent preserves the child date');
});

test('structure: service worker auto-activates on install', () => {
  const src = fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8');
  assert.match(src, /self\.skipWaiting\(\)/);
});

test('drag: same-date child drop nests in All Tasks', () => {
  const c = app();
  c.activeTab = 'all';
  c.collapsed = {};
  c.nodes = [
    node('a', 'A', null, '2026-09-19 10:00:00'),
    node('b', 'B', null, '2026-09-19 12:00:00')
  ];
  c.performDrop(['b'], 'a', 'child');
  assert.equal(c.nodes.find(n => n.id === 'b').parentId, 'a');
});

test('drag: cross-date child drop nests in All Tasks', () => {
  const c = app();
  c.activeTab = 'all';
  c.collapsed = {};
  c.nodes = [
    node('a', 'A', null, '2026-09-19 10:00:00'),
    node('b', 'B', null, '2026-09-20 10:00:00')
  ];
  c.performDrop(['b'], 'a', 'child');
  assert.equal(c.nodes.find(n => n.id === 'b').parentId, 'a', 'cross-date child drop nests like any other');
});

test('drag: cycle prevention stops a parent being dropped into its own child', () => {
  const c = app();
  c.activeTab = 'tree';
  c.collapsed = {};
  c.nodes = [
    node('a', 'A', null, '2026-09-19 10:00:00'),
    node('b', 'B', 'a', '2026-09-19 12:00:00')
  ];
  c.performDrop(['a'], 'b', 'child');
  assert.equal(c.nodes.find(n => n.id === 'a').parentId, null, 'parent must not move into its own child');
});

test('All Tasks orders same-date top-level tasks by tree position, not date-time', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('b', 'B', null, '2026-09-19 10:00:00'), // tree-first, earlier time
    node('a', 'A', null, '2026-09-19 12:00:00')  // tree-second, later time
  ];
  const ids = Array.from(c.visibleList(), r => r.node.id);
  assert.deepEqual(ids, ['b', 'a'], 'tree order wins over date-time order');
});

test('Enter in a child inserts a new sibling below it in the same parent', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    node('c', 'Child', 'p', '2026-09-19 12:00:00')
  ];
  const inp = { dataset: { id: 'c', flat: 'true' }, value: 'Child' };
  const e = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} };
  c.handleKey(e, inp);
  assert.equal(c.nodes.length, 3);
  assert.equal(c.nodes[0].id, 'p');
  assert.equal(c.nodes[1].id, 'c');
  assert.equal(c.nodes[2].parentId, 'p', 'new task is in the same parent');
  assert.equal(c.focusId, c.nodes[2].id, 'new task is focused');
});

test('Enter on a differently-dated child still creates a sibling in the same parent', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    node('c', 'Older child', 'p', '2026-09-20 10:00:00') // different date -> rendered top-level
  ];
  const inp = { dataset: { id: 'c', flat: 'true' }, value: 'Older child' };
  const e = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} };
  c.handleKey(e, inp);
  const nn = c.nodes.find(n => n.id !== 'p' && n.id !== 'c');
  assert.ok(nn, 'a new node was created');
  assert.equal(nn.parentId, 'p', 'new node is a sibling in the same parent, not a root');
});

test('workflow: type parent, Enter, then Tab nests the new node under the parent', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.lastPickedSection = undefined;
  c.nodes = [ node('p', 'Parent', null, '2026-09-19 10:00:00') ];

  // User is editing 'p' and presses Enter -> new empty sibling appears below it.
  c.handleKey(
    { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} },
    { dataset: { id: 'p', flat: 'true' }, value: 'Parent' }
  );
  const newId = c.focusId;
  assert.ok(newId && newId !== 'p', 'new node created and focused');
  assert.equal(c.nodes[0].id, 'p');
  assert.equal(c.nodes[1].id, newId, 'new node sits below the parent');

  // User types the child's name, then presses Tab -> it nests under the parent.
  c.nodes.find(n => n.id === newId).name = 'Child';
  c.handleKey(
    { key: 'Tab', shiftKey: false, preventDefault() {} },
    { dataset: { id: newId, flat: 'true' }, value: 'Child' }
  );
  assert.equal(c.nodes.find(n => n.id === newId).parentId, 'p', 'Tab nested the node under the parent');
  assert.deepEqual(c.nodes.map(n => n.id), ['p', newId], 'child now sits below the parent');
});

test('workflow: Enter -> type Parent -> Enter -> Tab (empty sibling) -> type Child', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.lastPickedSection = undefined;
  c.nodes = [];

  // Enter -> T1 (empty)
  c.addTodayTask();
  const t1 = c.focusId;
  assert.ok(t1, 'first task created');
  // type Parent
  c.nodes.find(n => n.id === t1).name = 'Parent';

  // Enter -> T2 (empty sibling below T1)
  c.handleKey(
    { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} },
    { dataset: { id: t1, flat: 'true' }, value: 'Parent' }
  );
  const t2 = c.focusId;
  assert.ok(t2 && t2 !== t1, 'sibling created below parent');

  // Tab on the empty sibling -> indent it under T1
  c.handleKey(
    { key: 'Tab', shiftKey: false, preventDefault() {} },
    { dataset: { id: t2, flat: 'true' }, value: '' }
  );
  assert.equal(c.nodes.find(n => n.id === t2).parentId, t1, 'empty sibling indented under parent');
  assert.equal(c.focusId, t2, 'cursor stays on the indented sibling');
  assert.deepEqual(Array.from(c.visibleList(), r => ({ id: r.node.id, depth: r.depth })),
    [{ id: t1, depth: 0 }, { id: t2, depth: 1 }], 'focused empty child stays rendered');

  // type Child
  c.nodes.find(n => n.id === t2).name = 'Child';
  assert.equal(c.nodes.find(n => n.id === t2).name, 'Child', 'typed text lands in the indented sibling');
  assert.equal(c.nodes.find(n => n.id === t2).parentId, t1, 'child remains nested');
});

test('a stale blur after Tab cannot dismiss the replacement child editor', () => {
  const c = app();
  const oldInput = { dataset: { id: 'child' }, addEventListener() {} };
  const newInput = { dataset: { id: 'child' } };
  const tree = {
    querySelectorAll(selector) {
      return selector === '.node-input:not([readonly])' ? [oldInput] : [];
    }
  };
  c.document.getElementById = id => id === 'treeEl' ? tree : id === 'inp_child' ? newInput : null;
  c.focusId = 'child';
  c.suppressBlur = false;
  c._origAttachEvents();

  oldInput.onblur();

  assert.equal(c.focusId, 'child', 'the child remains the keyboard target');
});

test('workflow: Tab-indent a task, then Enter creates a sibling in that parent', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    node('x', 'Task', null, '2026-09-19 12:00:00')
  ];

  c.handleKey(
    { key: 'Tab', shiftKey: false, preventDefault() {} },
    { dataset: { id: 'x', flat: 'true' }, value: 'Task' }
  );
  assert.equal(c.nodes.find(n => n.id === 'x').parentId, 'p', 'x became a child of p');

  c.handleKey(
    { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} },
    { dataset: { id: 'x', flat: 'true' }, value: 'Task' }
  );
  const nn = c.nodes.find(n => n.id !== 'p' && n.id !== 'x');
  assert.ok(nn, 'new node created');
  assert.equal(nn.parentId, 'p', 'new node is a sibling under p');
  assert.equal(c.focusId, nn.id, 'new node is focused');
});

test('Tab indents an empty node while preserving its date', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = 'e'; // the empty node is focused/being edited
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    { id: 'e', name: '', parentId: null, isSection: false, done: false, date: '2026-09-20 10:00:00', order: 1 }
  ];
  c.handleKey(
    { key: 'Tab', shiftKey: false, preventDefault() {} },
    { dataset: { id: 'e', flat: 'true' }, value: '' }
  );
  const e = c.nodes.find(n => n.id === 'e');
  assert.equal(e.parentId, 'p', 'empty node indented under the parent');
  assert.equal(e.date.slice(0, 10), '2026-09-20', 'child date is preserved');
});

test('Enter on an older child aligns the new sibling to the parent date', () => {
  const c = app();
  c.activeTab = 'all';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.nodes = [
    node('p', 'Parent', null, '2026-09-19 10:00:00'),
    node('c', 'Older child', 'p', '2026-09-18 10:00:00') // different date from parent
  ];
  c.handleKey(
    { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, preventDefault() {} },
    { dataset: { id: 'c', flat: 'true' }, value: 'Older child' }
  );
  const nn = c.nodes.find(n => n.id !== 'p' && n.id !== 'c');
  assert.ok(nn, 'new node created');
  assert.equal(nn.parentId, 'p', 'new node is a sibling under the parent');
  assert.equal(nn.date.slice(0, 10), '2026-09-19', 'sibling date aligned to the parent date');
});

test('addTodayTask creates a new empty task at the bottom and focuses it', () => {
  const c = app();
  c.activeTab = 'today';
  c.hideDone = false;
  c.collapsed = {};
  c.focusId = null;
  c.lastPickedSection = undefined;
  c.nodes = [ node('p', 'Parent', null, '2026-09-19 10:00:00') ];
  c.addTodayTask();
  assert.equal(c.nodes.length, 2);
  const nn = c.nodes.find(n => n.id !== 'p');
  assert.ok(nn, 'new node created');
  assert.equal(c.nodes[1].id, nn.id, 'new node is at the bottom');
  assert.equal(nn.date.slice(0, 10), '2026-09-19', 'new node is dated today');
  assert.equal(c.focusId, nn.id, 'new node is focused');
});

test('structure: global Enter creates a new task when not editing', () => {
  const src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
  assert.match(src, /e\.key === 'Enter' && !inInput/, 'global Enter handler exists');
});

test('mobile date views share a single accessible disclosure and never expose cross-date children', () => {
  const c = app();
  c.isMobile = true;
  c.nodes = [node('p','Parent',null,c.TODAY), node('c','Child','p',c.TODAY), node('f','Tomorrow','c','2026-09-20')];
  for (const tab of ['today','all']) {
    c.activeTab = tab;
    c.collapsed = {};
    const list = c.visibleList();
    const html = list.map(t => c.rowHTML(t.node,t.depth,t.flat,t.hasVisibleChildren)).join('');
    assert.equal((html.match(/data-toggle=/g)||[]).length,1);
    assert.match(html, /data-toggle="p"[^>]*aria-expanded="true"/);
    c.collapsed.p = true;
    assert.deepEqual(Array.from(c.visibleList(), t=>t.node.id),tab==='today'?['p']:['p','f']);
  }
});

test('Projects and Today anchor the replacement parent after mobile collapse', () => {
  for (const tab of ['tree','today']) {
    const c = app();
    c.activeTab = tab;
    c.isMobile = true;
    const tree = {querySelectorAll: s=>s==='[data-toggle]'?[button]:[]};
    const row = {parentElement:tree};
    const button = {dataset:{toggle:'p'},closest:()=>({getBoundingClientRect:()=>({top:562})})};
    c.document.getElementById = id=>id==='treeEl'?tree:id==='disp_p'?{closest:()=>row}:null;
    let anchored;
    c.keepBranchOffset = (...args)=>{anchored=args};
    c._origAttachEvents();
    button.onclick({stopPropagation(){}});
    assert.deepEqual(anchored,[tree,row,562]);
  }
});

test('short mobile lists remeasure text after rotation and ignore superseded callbacks', () => {
  const c=app();
  let resize,needed,closed=false;
  c.window.ResizeObserver=class {constructor(fn){resize=fn} observe(){} disconnect(){closed=true}};
  const button={dataset:{showmore:'t'},classList:{toggle(k,v){needed=v}}};
  const el={dataset:{disp:'t'},clientHeight:100,scrollHeight:126,classList:{contains:()=>false}};
  c.updateMobileShowMore({querySelectorAll:s=>s==='[data-showmore]'?[button]:[el]});
  assert.equal(needed,true);
  el.scrollHeight=72;
  resize();
  assert.equal(needed,false);
  c.stopMobileShowMore();
  el.scrollHeight=126;
  resize();
  assert.equal(closed,true);
  assert.equal(needed,false);
});

test('editor reflows on VisualViewport resize, stays above accessory bar and follows the end caret',()=>{
  const handlers={},frames=[];
  const input={matches:()=>true,closest:()=>null,classList:{contains:k=>k==='node-input'},
    style:{},scrollHeight:290,selectionEnd:4,value:'long',scrollTop:0,
    getBoundingClientRect(){return {top:390,bottom:390+parseFloat(this.style.height)}}};
  const tree={contains:()=>true,scrollTop:0,getBoundingClientRect:()=>({top:95,bottom:315,height:220})};
  const doc={activeElement:input,body:{classList:{contains:()=>true,toggle(){}}},documentElement:{style:{setProperty(){}}},
    getElementById:id=>id==='app'?{}:id==='treeEl'?tree:null,querySelector:()=>null,addEventListener(){}};
  const window={innerHeight:844,addEventListener(){},visualViewport:{height:500,offsetTop:0,addEventListener(k,fn){handlers[k]=fn}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mobile-viewport.js'),'utf8'),
    {window,document:doc,requestAnimationFrame:fn=>frames.push(fn)});
  handlers.resize();frames.shift()();
  assert.equal(input.style.height,'202px');
  assert.equal(input.scrollTop,290);
  assert.equal(tree.scrollTop,287);
  input.scrollHeight=127;
  handlers.resize();frames.shift()();
  assert.equal(input.style.height,'127px');
});

for (const dir of [1,-1]) test('stationary touch autoscroll '+dir+' retargets, stops and cancels safely',()=>{
  const c=app(), handlers={},frames=new Map(),marks=new Set();
  let timer,seq=0,removed=false,drops=0,hits=0;
  const cls={add:k=>marks.add(k),remove:k=>marks.delete(k)};
  const row={dataset:{id:'p'},classList:cls,style:{}};
  const dest={dataset:{id:'q'},getBoundingClientRect:()=>({height:40,top:0}),classList:cls};
  const tree={scrollTop:500,getBoundingClientRect:()=>({top:0,bottom:500,height:500}),
    querySelector:()=>row,querySelectorAll:()=>[row],contains:()=>true,
    addEventListener:(k,fn)=>{handlers[k]=fn}};
  c.document.getElementById=id=>id==='treeEl'?tree:null;
  c.document.elementFromPoint=()=>({closest(){hits++;return dest}});
  c.document.createElement=()=>({style:{},remove(){removed=true}});
  c.requestAnimationFrame=fn=>{frames.set(++seq,fn);return seq};
  c.window.cancelAnimationFrame=id=>frames.delete(id);
  c.setTimeout=fn=>{timer=fn};c.performDrop=()=>drops++;
  c.isMobile=c.selectionMode=true;
  c.selectedIds=new Set(['p']);
  c.nodes=[node('p','Parent',null,c.TODAY)];
  c.attachMobileSwipe();
  const event=y=>({target:{closest:s=>s==='.node-row'?row:null},touches:[{clientX:50,clientY:y}],preventDefault(){}});
  const edge=()=>handlers.touchmove(event(dir>0?490:10));
  function step(t){const [key,fn]=frames.entries().next().value;frames.delete(key);fn(t)}
  handlers.touchstart(event(200));timer();edge();edge();
  assert.equal(frames.size,1);
  step(100);step(116);step(132);
  assert.ok((tree.scrollTop-500)*dir>24);
  assert.ok(hits>=5);
  handlers.touchmove(event(250));assert.equal(frames.size,0);
  edge();
  if(dir>0)c.cancelMobileGesture();else handlers.touchcancel();
  assert.equal(frames.size,0);
  assert.equal(removed,true);
  assert.equal(marks.has('dragging'),false);
  assert.equal(drops,0);
});

test('production mobile controls are wired and the complete outliner can be precached', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  const html = read('index.html');
  const scripts = Array.from(html.matchAll(/<script src="(\.\/[^"]+)"/g), match => match[1]);
  assert.ok(scripts.includes('./app.js'));
  assert.ok(scripts.indexOf('./mobile-viewport.js') > scripts.indexOf('./app.js'));
  assert.match(html, /id="kbNew"/);
  let install, assets;
  vm.runInNewContext(read('sw.js'), {
    self: {addEventListener(type, cb) { if (type === 'install') install = cb; }, skipWaiting() {}},
    caches: {open() { return {then(fn) { fn({addAll(files) { assets = files; }}); }}; }}
  });
  install({waitUntil() {}});
  for (const file of ['./index.html','./styles.css', ...scripts]) assert.ok(assets.includes(file), file);
  for (const file of assets) assert.ok(fs.existsSync(path.join(__dirname, '..', file)), file);
});

test('mobile editor refits without VisualViewport when the list settles after a rotation', () => {
  const frames = [], events = {};
  let refit;
  const editor = {matches:()=>true, classList:{contains:()=>true}, value:'name', selectionEnd:2,
    style:{}, scrollHeight:380, scrollTop:42, getBoundingClientRect:()=>({top:30,bottom:280})};
  let height = 200;
  const tree = {scrollTop:0,contains:el=>el===editor,getBoundingClientRect:()=>({top:10,bottom:10+height,height})};
  const document = {activeElement:editor, body:{classList:{contains:()=>true,toggle(){}}},
    documentElement:{style:{setProperty(){}}}, getElementById:id=>id==='treeEl'?tree:null,
    addEventListener(k,fn){events[k]=fn;}};
  const window = {innerHeight:390,addEventListener(k,fn){events[k]=fn;},
    ResizeObserver: class {constructor(fn){refit=fn;} observe(el){assert.equal(el,tree);}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../mobile-viewport.js'),'utf8'),
    {window,document,requestAnimationFrame:fn=>frames.push(fn)});
  events.DOMContentLoaded();
  assert.equal(editor.style.height,'182px');
  assert.equal(editor.scrollTop,42);
  window.innerHeight=844;
  events.orientationchange();
  events.resize();
  assert.equal(frames.length,1);
  frames.shift()();
  height=590;
  refit();
  frames.shift()();
  assert.equal(editor.style.height,'380px');
  assert.equal(editor.selectionEnd,2);
});
