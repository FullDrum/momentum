// ── Config ───────────────────────────────────────────────────────────────────
var COLLAPSED_KEY = 'momentum_collapsed';
var LAST_SYNC_KEY = 'momentum_last_sync_at';
var TODAY = MomentumCore.localDay(new Date());
var TODAYLABEL = new Date().toLocaleDateString(undefined, { weekday:'long', day:'numeric', month:'long' });

function refreshToday() {
  var now = new Date();
  var day = MomentumCore.localDay(now);
  if (day === TODAY) return false;
  saveActiveInput();
  TODAY = day;
  TODAYLABEL = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  if (currentUser) render(true);
  return true;
}

// ── Diagnostic logger ────────────────────────────────────────────────────────
// Filter console for "MOM" to see only Momentum logs.
function mlog() {
  var args = Array.prototype.slice.call(arguments);
  args.unshift('[MOM ' + new Date().toLocaleTimeString() + ']');
  console.log.apply(console, args);
}
function mwarn() {
  var args = Array.prototype.slice.call(arguments);
  args.unshift('[MOM ' + new Date().toLocaleTimeString() + ']');
  console.warn.apply(console, args);
}
function merror() {
  var args = Array.prototype.slice.call(arguments);
  args.unshift('[MOM ' + new Date().toLocaleTimeString() + ']');
  console.error.apply(console, args);
}
mlog('Script start. document.readyState=', document.readyState, 'GSI loaded?', typeof google !== 'undefined' && !!(google.accounts && google.accounts.oauth2));

var currentUser = '';
var nodes = [];
var collapsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '{}');
var activeTab = 'today';
var focusId = null;

// ── Utilities ────────────────────────────────────────────────────────────────
function newId() { return '_' + Math.random().toString(36).substr(2, 7); }
function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function localDateTime() {
  var d = new Date();
  return d.getFullYear() + '-' +
    String(d.getMonth()+1).padStart(2,'0') + '-' +
    String(d.getDate()).padStart(2,'0') + ' ' +
    String(d.getHours()).padStart(2,'0') + ':' +
    String(d.getMinutes()).padStart(2,'0') + ':' +
    String(d.getSeconds()).padStart(2,'0');
}
function saveCollapsed() { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed)); }
function updateLastSyncLabel() {
  var el = document.getElementById('lastSyncLabel');
  if (!el) return;
  var timestamp = parseInt(localStorage.getItem(LAST_SYNC_KEY) || '0', 10);
  if (!timestamp) { el.textContent = 'Not synced'; return; }
  var date = new Date(timestamp);
  var sameDay = date.toDateString() === new Date().toDateString();
  var label = sameDay
    ? 'Synced ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : 'Synced ' + date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  el.textContent = document.body.classList.contains('is-mobile') ? label.replace('Synced ', '✓ ') : label;
  el.title = 'Last successfully synced ' + date.toLocaleString();
}
function markLastSync() {
  localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
  updateLastSyncLabel();
}

// ═════════════════════════════════════════════════════════════════════════════
// LOCAL-FIRST SYNC ENGINE
// ═════════════════════════════════════════════════════════════════════════════
// Design:
//   - Local state (nodes[]) is the source of truth.
//   - All mutations go into queueState (saves Map + deletes Set), persisted to
//     localStorage on every change. Survives reloads, crashes, re-logins.
//   - Background flush sends one batched HTTP request every ~1500ms.
//   - Only one batch in flight at a time (single-flight). Subsequent mutations
//     queue up and ship in the next batch.
//   - On batch failure: per-item failures are re-queued. Whole-request failures
//     trigger exponential backoff (1.5s → 3s → 6s → 12s, capped at 30s).
//   - nodeTouched[id] = timestamp of last user mutation. Reconcile uses this
//     to refuse server overwrites of recently-edited nodes (5s window).
//   - opGeneration cancels in-flight batches whose results would clobber the
//     state after an undo.
// ═════════════════════════════════════════════════════════════════════════════

var LEGACY_QUEUE_KEY = 'momentum_pending_queue';
var QUEUE_KEY = null;
var queueOwner = null;
var syncAccountReady = false;
var TOUCHED_WINDOW_MS = 5000;       // reconciliation window — local edits younger than this beat server
var FLUSH_DEBOUNCE_MS = 1500;       // wait this long after a mutation before flushing
var BACKOFF_BASE_MS = 1500;         // initial backoff after a failed batch
var BACKOFF_MAX_MS = 30000;         // cap

// State
var queueState = { saves: {}, deletes: {} };  // saves: id → snapshot, deletes: id → true
var nodeTouched = {};                          // id → timestamp ms
var flushTimer = null;
var batchInFlight = false;
var batchBackoffMs = BACKOFF_BASE_MS;
var batchGeneration = 0;                       // bumped on undo/redo to invalidate in-flight batches
var suppressBlur = false;                      // legacy: blocks blur saves during render rebuilds
var recentlySaved = new Set();                 // legacy: kept for code that references it; harmless

// Legacy aliases — many call sites still use these names. They now point at the
// new system so old code keeps working without churn.
var pendingSave = {
  add: function(id) { var n = nodes.find(function(x){return x.id===id;}); if (n) queueSave(n); },
  has: function(id) { return !!queueState.saves[id]; },
  delete: function(id) { delete queueState.saves[id]; persistQueue(); },
  clear: function() { queueState.saves = {}; persistQueue(); },
  forEach: function(cb) { Object.keys(queueState.saves).forEach(cb); },
  get size() { return Object.keys(queueState.saves).length; }
};
var opGeneration = 0;                          // legacy alias kept in sync with batchGeneration
var opQueueDepth = 0;                          // legacy: 0 when no batch in flight, 1 when in flight
var syncTimer = null;                          // legacy: kept null; flushTimer replaces it

function loadQueue(email) {
  var owner = String(email || '').trim().toLowerCase();
  if (!owner) throw new Error('A verified account is required to restore changes');
  var key = LEGACY_QUEUE_KEY + ':' + encodeURIComponent(owner);
  var raw = localStorage.getItem(key);
  var legacy = localStorage.getItem(LEGACY_QUEUE_KEY);
  var legacyOwnerKey = LEGACY_QUEUE_KEY + '_owner';
  var legacyOwner = localStorage.getItem(legacyOwnerKey);
  if (legacy !== null && legacyOwner === null) {
    legacyOwner = (localStorage.getItem('momentum_user_email') || '').trim().toLowerCase() || '__unknown__';
    localStorage.setItem(legacyOwnerKey, legacyOwner);
  }
  // Migrate only a queue attributable to this verified account. Preserve unknown
  // legacy data rather than replaying it into a different account.
  var migrate = raw === null && legacy !== null && legacyOwner === owner;
  var source = migrate ? legacy : raw;
  // Do not overwrite malformed recovery data with an empty queue.
  if (source !== null) {
    var parsed = JSON.parse(source);
    if (!parsed || !parsed.saves || !parsed.deletes ||
        typeof parsed.saves !== 'object' || typeof parsed.deletes !== 'object' ||
        Array.isArray(parsed.saves) || Array.isArray(parsed.deletes)) throw new Error('Stored changes need recovery');
  }
  var restored = MomentumCore.restoreQueue(source);
  if (migrate) {
    localStorage.setItem(key, JSON.stringify(restored));
    localStorage.removeItem(LEGACY_QUEUE_KEY);
    localStorage.removeItem(legacyOwnerKey);
  }
  if (queueOwner !== owner) {
    bumpGeneration();
    nodes = [];
    nodeTouched = {};
    undoStack = [];
    redoStack = [];
  }
  queueOwner = owner;
  QUEUE_KEY = key;
  queueState = restored;
}
function persistQueue() {
  try {
    if (!QUEUE_KEY) throw new Error('No verified account for pending changes');
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queueState));
    return true;
  } catch(e) {
    console.warn('Could not persist queue:', e);
    showStatusBanner('Changes could not be stored on this device. Keep Momentum open and retry saving.', 'error');
    return false;
  }
}
function queueIsEmpty() {
  return Object.keys(queueState.saves).length === 0 &&
         Object.keys(queueState.deletes).length === 0;
}
function queueSize() {
  return Object.keys(queueState.saves).length + Object.keys(queueState.deletes).length;
}

// Update touched timestamp for a node — call this from any keystroke or mutation.
function touchNode(id) { nodeTouched[id] = Date.now(); }

// Schedule a save: store snapshot in queue, mark touched, arm the flush timer.
// Replaces any earlier pending save for the same id (last-write-wins locally).
function queueSave(node) {
  if (!MomentumCore.enqueueSave(queueState, node)) return;
  touchNode(node.id);
  persistQueue();
  armFlush();
}

function queueDelete(id) {
  if (!MomentumCore.enqueueDelete(queueState, id)) return;
  touchNode(id);
  persistQueue();
  armFlush();
}

function armFlush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushBatch, FLUSH_DEBOUNCE_MS);
}

// Public alias matching the old API. Many call sites do scheduleSave(n).
function scheduleSave(node) { queueSave(node); }

// Public alias for deletes. Matches old deleteRemote(id, snapIds) signature.
function deleteRemote(id, snapIds) {
  var ids = snapIds || (id ? [id] : []);
  ids.forEach(function(d) { queueDelete(d); });
}

function setSyncDot(state) {
  var avatar = document.getElementById('userAvatar');
  if (!avatar) return;
  var colors = { syncing: '#f0a500', ok: '#3aaa6e', err: '#e24b4a' };
  avatar.style.background = colors[state] || 'var(--accent)';
  if (state === 'ok') {
    setTimeout(function() {
      var a = document.getElementById('userAvatar');
      if (a) a.style.background = 'var(--accent)';
    }, 2000);
  }
}

// Update the unsaved-changes banner. Shown when queue is non-empty for >5s.
var queueBannerTimer = null;
function showStatusBanner(message, tone, actionLabel, actionFn) {
  var el = document.getElementById('statusBanner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'statusBanner';
    el.setAttribute('aria-live', 'polite');
    el.style.cssText = 'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;max-width:calc(100vw - 24px);padding:9px 14px;border-radius:9px;font-size:12px;z-index:6000;box-shadow:0 3px 14px rgba(0,0,0,.24);';
    document.body.appendChild(el);
  }
  var colors = tone === 'error'
    ? { bg: '#b42318', fg: '#fff' }
    : tone === 'success'
      ? { bg: '#16794a', fg: '#fff' }
      : { bg: '#f0a500', fg: '#111' };
  el.style.background = colors.bg;
  el.style.color = colors.fg;
  el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  el.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  el.innerHTML = '';
  var text = document.createElement('span');
  text.textContent = message;
  el.appendChild(text);
  if (actionLabel && actionFn) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = actionLabel;
    btn.style.cssText = 'border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;padding:3px 8px;cursor:pointer;font:inherit;font-weight:600;white-space:nowrap;';
    btn.onclick = actionFn;
    el.appendChild(btn);
  }
  var dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', 'Dismiss notification');
  dismiss.style.cssText = 'border:0;background:transparent;color:inherit;padding:2px 4px;cursor:pointer;font:inherit;font-size:16px;line-height:1;';
  dismiss.onclick = function() { el.style.display = 'none'; };
  el.appendChild(dismiss);
  el.style.display = 'flex';
  if (tone === 'success' && !actionLabel) {
    setTimeout(function() { if (el.style.display !== 'none') el.style.display = 'none'; }, 5000);
  }
  return el;
}
function updateQueueBanner() {
  // Built lazily on first non-empty queue
  var b = document.getElementById('queueBanner');
  var size = queueSize();
  if (size === 0) {
    if (b) b.style.display = 'none';
    if (queueBannerTimer) { clearTimeout(queueBannerTimer); queueBannerTimer = null; }
    return;
  }
  // Don't flash for normal short flushes — only show after a delay
  if (!queueBannerTimer) {
    queueBannerTimer = setTimeout(function() {
      queueBannerTimer = null;
      var sz = queueSize();
      if (sz === 0) return;
      var el = document.getElementById('queueBanner');
      if (!el) {
        el = document.createElement('div');
        el.id = 'queueBanner';
        el.style.cssText = 'position:fixed;bottom:56px;left:50%;transform:translateX(-50%);background:#f0a500;color:#000;padding:6px 14px;border-radius:8px;font-size:12px;z-index:5000;box-shadow:0 2px 8px rgba(0,0,0,0.2);cursor:pointer;';
        el.title = 'Click to retry now';
        el.onclick = function() { flushBatch(true); };
        document.body.appendChild(el);
      }
      el.textContent = sz + ' unsaved change' + (sz === 1 ? '' : 's') + ' — syncing…';
      el.style.display = 'block';
    }, 5000);
  }
}

function syncFailureMessage(error) {
  var detail = String(error && error.message || '');
  var lead = 'Changes remain on this device and will retry. ';
  if (/failed to fetch|networkerror|network request failed/i.test(detail))
    return lead + 'The app could not reach the sync server. Check your connection.';
  if (/^(unauthorized|not authenticated)$/i.test(detail))
    return lead + 'Your sign-in needs to be renewed.';
  if (error && error.code === 'ACCESS_DENIED')
    return lead + 'The server denied access to at least one change.';
  if (/^HTTP \d{3}$/.test(detail))
    return lead + 'The sync server returned ' + detail + '.';
  if (/acknowledg/i.test(detail))
    return lead + 'The server did not confirm every change.';
  return lead + 'The sync server reported an error. Retry or check the browser console.';
}

// Flush the current queue as one batched request.
// Never run two batches concurrently; ordering is essential for edits and deletes.
function flushBatch(force) {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!syncAccountReady || !queueOwner) return Promise.resolve();
  if (queueIsEmpty()) { mlog('flushBatch: queue empty, nothing to do'); updateQueueBanner(); return Promise.resolve(); }
  if (batchInFlight) { mlog('flushBatch: in-flight, skipping'); return Promise.resolve(); }

  // Keep the durable queue intact until each operation is acknowledged.
  var snapSaves = Object.values(queueState.saves).map(function(n) { return Object.assign({}, n); });
  var snapDeletes = Object.keys(queueState.deletes);
  if (!persistQueue()) return Promise.resolve();
  batchInFlight = true;
  opQueueDepth = 1;
  var thisGen = batchGeneration;
  setSyncDot('syncing');

  return gsr('batchOps', { saves: snapSaves, deletes: snapDeletes })
    .then(function(resp) {
      // Undo/redo leaves a replacement queue; an old response cannot clear it.
      if (thisGen !== batchGeneration) return;
      var resultErrors = MomentumCore.acknowledgeBatch(queueState, snapSaves, snapDeletes, resp);
      persistQueue();
      if (resultErrors) {
        var failedItems = resp.results.saves.concat(resp.results.deletes).filter(function(r) { return r && r.error; });
        var denied = failedItems.some(function(r) { return /permission|access|forbidden/i.test(String(r.error)); });
        var failure = new Error('Some changes were not acknowledged');
        if (denied) failure.code = 'ACCESS_DENIED';
        throw failure;
      }
      batchBackoffMs = BACKOFF_BASE_MS;
      setSyncDot('ok');
      if (queueIsEmpty()) markLastSync();
    })
    .catch(function(e) {
      if (thisGen !== batchGeneration) return;
      // Do not reinsert old snapshots: the durable queue already holds the latest
      // saves/deletes, including edits made while this request was in flight.
      console.error('Batch failed:', e && e.message);
      setSyncDot('err');
      showStatusBanner(syncFailureMessage(e), 'error', 'Retry', function() { flushBatch(true); });
      batchBackoffMs = Math.min(batchBackoffMs * 2, BACKOFF_MAX_MS);
    })
    .finally(function() {
      batchInFlight = false;
      opQueueDepth = 0;
      updateQueueBanner();
      if (!queueIsEmpty() && syncAccountReady) {
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = setTimeout(flushBatch, batchBackoffMs);
      }
    });
}

// Public: flush everything synchronously (well, as fast as possible) — used
// before showing login screen so unsaved work makes it to the server.
// Returns a promise that resolves when queue is empty or after timeoutMs.
function flushNow(timeoutMs) {
  timeoutMs = timeoutMs || 3000;
  return new Promise(function(resolve) {
    var deadline = Date.now() + timeoutMs;
    function tick() {
      if (queueIsEmpty() && !batchInFlight) { resolve(true); return; }
      if (Date.now() >= deadline) { resolve(false); return; }
      if (!batchInFlight) flushBatch();
      setTimeout(tick, 200);
    }
    tick();
  });
}

// Bump generation: cancel any in-flight batch's effect on the queue.
// Call from undo/redo before mutating state.
function bumpGeneration() {
  batchGeneration++;
  opGeneration = batchGeneration; // legacy alias
}

// ═════════════════════════════════════════════════════════════════════════════
// END SYNC ENGINE
// ═════════════════════════════════════════════════════════════════════════════

// Fetch server state and reconcile with local. Does NOT clobber:
//   - Nodes with pending saves or deletes in the queue
//   - Nodes touched (by user input) within the last TOUCHED_WINDOW_MS
//   - The node currently being edited in an active textarea
// initial: true on app boot (we have no local state to protect, so full replace)
async function fetchAll(initial) {
  var fetchingOwner = queueOwner;
  var clientEmail = localStorage.getItem('momentum_user_email') || currentUser || '';
  var data = await gsr('getInitialData', clientEmail || null);
  if (!data || fetchingOwner !== queueOwner) return;
  if (data.user) {
    currentUser = data.user;
    localStorage.setItem('momentum_user_email', data.user);
  }
  var pill = document.getElementById('userPill');
  if (pill) pill.textContent = currentUser || 'unknown';
  var avatar = document.getElementById('userAvatar');
  if (avatar && currentUser) {
    avatar.textContent = currentUser[0].toUpperCase();
    avatar.style.background = 'var(--accent)';
    avatar.title = currentUser + ' — click to sign out';
  }

  var serverNodes = MomentumCore.overlayQueue(normalizeNodes(data.nodes || []), queueState);
  var people = [], members = [];
  function updateAssignees() {
    if (fetchingOwner !== queueOwner) return;
    teamMembers = mergeAssigneeSources(people, members);
    refreshAssigneeBadges();
  }
  gsr('getPeople').then(function(result) {
    if (result && Array.isArray(result.people)) { people = result.people; updateAssignees(); }
  }, function() {});
  gsr('getTeamMembers').then(function(result) {
    if (Array.isArray(result)) { members = result; updateAssignees(); }
  }, function() {});

  if (initial) {
    // Fresh boot — no local state worth preserving. Just load server state.
    nodes = serverNodes;
  } else {
    // Reconcile: merge server state with protected local state.
    var now = Date.now();
    var localById = {};
    nodes.forEach(function(n) { localById[n.id] = n; });
    var serverById = {};
    serverNodes.forEach(function(n) { serverById[n.id] = n; });

    var merged = [];

    // For every server node: decide whether to take server or keep local
    serverNodes.forEach(function(sn) {
      var local = localById[sn.id];
      if (!local) {
        // New on server, not yet known locally — take it (unless it's queued for delete)
        if (!queueState.deletes[sn.id]) merged.push(sn);
        return;
      }
      var protectLocal =
        !!queueState.saves[sn.id] ||
        (nodeTouched[sn.id] && (now - nodeTouched[sn.id]) < TOUCHED_WINDOW_MS) ||
        (document.activeElement && document.activeElement.classList &&
         document.activeElement.classList.contains('node-input') &&
         document.activeElement.dataset && document.activeElement.dataset.id === sn.id);
      if (protectLocal) merged.push(local);
      else merged.push(sn);
    });

    // Also include any local-only nodes that aren't on the server yet
    // (newly-created, not-yet-saved nodes) — unless they're queued for delete
    nodes.forEach(function(ln) {
      if (!serverById[ln.id] && !queueState.deletes[ln.id]) {
        // But NOT if the server just deleted it and enough time has passed
        // (i.e. no recent touch and no pending save). In that case drop it.
        var recentlyTouched = nodeTouched[ln.id] && (now - nodeTouched[ln.id]) < TOUCHED_WINDOW_MS;
        var isPending = !!queueState.saves[ln.id];
        if (recentlyTouched || isPending || ln.id.indexOf('_') === 0) {
          // _-prefix means it's a fresh client-generated id that hasn't been saved yet
          merged.push(ln);
        }
      }
    });

    nodes = merged;
  }

  var hasUnowned = nodes.some(function(n) { return !n.owner || !n.owner.trim(); });
  var claimBtn = document.getElementById('claimBtn');
  if (claimBtn) claimBtn.style.display = (hasUnowned && currentUser) ? 'inline-block' : 'none';
  render(!initial); // preserve scroll on reconciliation fetches
  if (queueIsEmpty() && !batchInFlight) markLastSync();
}

// ── PWA Config — fill these in ───────────────────────────────────────────────
var APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbweX3x7fglJ-R78DROUj4DPfqWfw9SosOqPX4htozEAcIPEvS3o5U52cL8WGGAsSzaH/exec';
var GOOGLE_CLIENT_ID = '913817622885-l3r8vmm1lldqlhlp9d2jaodm0kvs75ko.apps.googleusercontent.com';

// ── Auth state ────────────────────────────────────────────────────────────────
var _googleAccessToken = localStorage.getItem('momentum_access_token') || null;
var _tokenExpiry = parseInt(localStorage.getItem('momentum_token_expiry') || '0');
var _momentumSessionToken = localStorage.getItem('momentum_session_token') || null;

function isTokenValid() {
  return MomentumCore.tokenIsValid(_googleAccessToken, _tokenExpiry, Date.now(), 30000);
}

function signInWithGoogle() {
  if (window.MomentumStaging) return window.MomentumStaging.signIn();
  syncAccountReady = false;
  mlog('signInWithGoogle: invoked. GSI loaded?', typeof google !== 'undefined' && !!(google.accounts && google.accounts.oauth2));
  if (typeof google === 'undefined' || !google.accounts || !google.accounts.oauth2) {
    merror('signInWithGoogle: GSI not loaded yet, retrying in 500ms');
    setTimeout(signInWithGoogle, 500);
    return;
  }
  var client = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: 'email profile',
    callback: function(response) {
      mlog('signInWithGoogle: callback. error=', response.error || 'none', 'has token?', !!response.access_token);
      if (response.error) {
        merror('signInWithGoogle: error', response.error);
        alert('Sign-in error: ' + response.error);
        return;
      }
      _googleAccessToken = response.access_token;
      _tokenExpiry = Date.now() + (response.expires_in * 1000);
      _momentumSessionToken = null;
      localStorage.setItem('momentum_access_token', _googleAccessToken);
      localStorage.setItem('momentum_token_expiry', _tokenExpiry);
      localStorage.removeItem('momentum_session_token');
      mlog('signInWithGoogle: token persisted, calling showApp + bootApp');
      showApp();
      bootApp();
    }
  });
  mlog('signInWithGoogle: requesting access token');
  client.requestAccessToken();
}

function signOut() {
  return switchUser();
}

function showSignIn() {
  var s = document.getElementById('signinScreen');
  var a = document.getElementById('app');
  if (s) s.style.display = 'flex';
  if (a) a.style.visibility = 'hidden';
}

function showApp() {
  var s = document.getElementById('signinScreen');
  var a = document.getElementById('app');
  if (s) s.style.display = 'none';
  if (a) a.style.visibility = '';
}

// ── API call — replaces google.script.run ─────────────────────────────────────
function gsr(fnName, arg) {
  if (window.MomentumStaging) return window.MomentumStaging.rpc(fnName, arg);
  return new Promise(function(resolve, reject) {
    var googleTokenValid = isTokenValid();
    var hasSession = !!_momentumSessionToken;
    mlog('gsr:', fnName, 'googleTokenValid?', googleTokenValid, 'session?', hasSession);
    if (!googleTokenValid && !hasSession) {
      mlog('gsr:', fnName, '→ no valid session; waiting for explicit sign-in');
      handleAuthFailure();
      reject(new Error('Not authenticated'));
      return;
    }
    mlog('gsr:', fnName, '→ POST to', APPS_SCRIPT_URL.slice(-30));
    fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        fn: fnName,
        arg: arg !== undefined ? arg : null,
        // Once Apps Script has issued a durable Momentum session, prefer it and
        // stop sending the short-lived Google token on every request.
        token: hasSession ? '' : _googleAccessToken,
        sessionToken: _momentumSessionToken || '',
        email: currentUser || localStorage.getItem('momentum_user_email') || ''
      })
    })
    .then(function(r) {
      mlog('gsr:', fnName, '→ HTTP', r.status, r.ok ? 'OK' : 'NOT OK');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(function(text) {
      mlog('gsr:', fnName, '→ response body length', text.length, 'preview:', text.slice(0, 80));
      var data;
      try { data = JSON.parse(text); } catch(e) {
        console.error('Non-JSON response:', text.slice(0, 200));
        throw new Error('Server returned non-JSON response');
      }
      if (data && data.error === 'Unauthorized') {
        mwarn('gsr:', fnName, '→ server says Unauthorized; waiting for explicit sign-in');
        _googleAccessToken = null;
        _momentumSessionToken = null;
        localStorage.removeItem('momentum_access_token');
        localStorage.removeItem('momentum_token_expiry');
        localStorage.removeItem('momentum_session_token');
        handleAuthFailure();
        reject(new Error('Unauthorized'));
        return;
      }
      if (data && data.error) { mwarn('gsr:', fnName, '→ server error:', data.error); reject(new Error(data.error)); return; }
      mlog('gsr:', fnName, '→ success');
      resolve(data);
    })
    .catch(function(err) {
      merror('gsr:', fnName, '→ FETCH FAILED:', err && err.message, err);
      reject(err);
    });
  });
}

// Called when auth fails fatally (user action required).
// Try to get pending work to the server before showing login — our batch
// persists across logins in localStorage anyway, but every second of delay
// matters because the user might close the tab.
function handleAuthFailure() {
  syncAccountReady = false;
  var errEl = document.getElementById('signinError');
  if (errEl && queueSize() > 0) {
    errEl.textContent = queueSize() + ' unsaved change' + (queueSize() === 1 ? '' : 's') +
      ' — please sign in to save.';
    errEl.style.display = 'block';
  } else if (errEl) {
    errEl.textContent = 'Your session expired. Sign in again to continue.';
    errEl.style.display = 'block';
  }
  showSignIn();
}





function getDescendantIds(id) {
  return nodes.filter(n => n.parentId === id).flatMap(c => [c.id, ...getDescendantIds(c.id)]);
}

// ── Node helpers ──────────────────────────────────────────────────────────────
function keepEmptyNode(n) { return !!n && !n.isSection && (n.retainEmpty === true || !!window.MomentumStaging); }

function normalizeNodes(raw) {
  return raw
    .filter(n => (n.name && String(n.name).trim() !== '') || keepEmptyNode(n))
    .map(n => {
      if (n.date) {
        var s = String(n.date).trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) { n.date = s; }
        else { n.date = null; }
      }
      // Normalize parentId - undefined/empty string should be null (root level)
      if (!n.parentId) n.parentId = null;
      // Normalize completedDate
      if (!n.completedDate) n.completedDate = null;
      // Normalize watching (done + watch). Sheet may send '', 'TRUE'/'FALSE', bool.
      n.watching = n.watching === true || n.watching === 'true' || n.watching === 'TRUE';
      n.readOnlyContext = n.readOnlyContext === true || n.readOnlyContext === 'true';
      return n;
    });
}

function children(pid) { return nodes.filter(n => (n.parentId === pid) || (!pid && !n.parentId)); }
// Index of the first node with the given parentId — the top of that sibling block,
// so new tasks can be inserted at the top instead of the bottom.
function topOfSiblingsIndex(pid) {
  var p = pid || null;
  for (var i = 0; i < nodes.length; i++) {
    if ((nodes[i].parentId || null) === p) return i;
  }
  return nodes.length;
}
function descendants(id) { return children(id).flatMap(c => [c.id, ...descendants(c.id)]); }
function ancestors(id) {
  var a = []; var n = nodes.find(x => x.id === id);
  while (n && n.parentId) { n = nodes.find(x => x.id === n.parentId); if (n) a.unshift(n); }
  return a;
}
function breadcrumb(id) { return ancestors(id).map(n => n.name || '…').join(' › '); }
// Set a task and its whole subtree to the same date. Call
// pushUndo() before invoking; the caller renders.
function setTaskBranchDate(n, date) {
  [n.id].concat(descendants(n.id)).forEach(function(id) {
    var x = nodes.find(function(xx) { return xx.id === id; });
    if (x) { x.date = date; scheduleSave(x); }
  });
}
function setTaskToday(n) {
  setTaskBranchDate(n, localDateTime());
}
// Removing Today mirrors scheduling Today: move the selected branch together.
// Call pushUndo() before invoking; the caller renders.
function removeTaskFromToday(n) {
  var yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  setTaskBranchDate(n, MomentumCore.localDay(yesterday) + ' 00:00:00');
}
function flattenVisible(pid, depth) {
  return children(pid).flatMap(n => {
    // In tree view, hide done nodes if hideDone (except done today, and except
    // watched-done nodes which stay visible regardless of Hide Done).
    if (activeTab === 'tree' && hideDone && n.done && !n.watching) {
      // Hide if completed before today (use completedDate if available, fall back to date)
      var completedOn = n.completedDate || (n.date ? n.date.slice(0,10) : null);
      if (completedOn !== TODAY) return [];
    }
    var rows = [{ node: n, depth }];
    if (!collapsed[n.id]) rows.push(...flattenVisible(n.id, depth + 1));
    return rows;
  });
}
function visibleList() {
  if (activeTab === 'tree') {
    if (zoomedId) return flattenVisible(zoomedId, 0);
    return flattenVisible(null, 0);
  }
  var tasks;
  var doneFilter = function(n) {
    // Watched tasks act as completed, but remain visible in All Tasks under
    // their dedicated Watching section even when Hide Done is enabled.
    if (activeTab === 'all' && n.watching) return true;
    if (activeTab === 'today' && showWatchedToday && n.watching) return true;
    if (!hideDone) return true;
    if (!n.done) return true;
    // Show done tasks completed today
    var completedOn = n.completedDate || (n.date ? n.date.slice(0,10) : null);
    return completedOn === TODAY;
  };
  if (activeTab === 'today') tasks = nodes.filter(n =>
    !n.isSection &&
    ((!n.watching && n.date && n.date.slice(0,10) === TODAY) || (showWatchedToday && n.watching)) &&
    (n.name && n.name.trim() || n.id === focusId || keepEmptyNode(n)) &&
    doneFilter(n)
  );
  else if (activeTab === 'all') tasks = nodes.filter(n =>
    !n.isSection &&
    (!n.watching || showWatchedAll) &&
    (n.name && n.name.trim() || n.id === focusId || keepEmptyNode(n)) &&
    doneFilter(n)
  );
  else tasks = nodes.filter(n => !n.isSection && n.assignedTo === currentUser && (n.name && n.name.trim() || n.id === focusId || keepEmptyNode(n)) && doneFilter(n));
  // Today/All Tasks order by tree position (so drag reorder is visible); the
  // date headers still group them in render(). Assigned stays date-sorted.
  if (activeTab === 'today' || activeTab === 'all') {
    var nodeIndex = {};
    nodes.forEach(function(n, i) { nodeIndex[n.id] = i; });
    tasks.sort(function(a, b) { return (nodeIndex[a.id] || 0) - (nodeIndex[b.id] || 0); });
  } else {
    tasks.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }

  // Date views nest matched tasks only within their own date group.
  // A different-date child becomes a view root; its parentId is unchanged.
  var taskSet = new Set(tasks.map(n => n.id));
  var seen = new Set();
  // Build once per view; parent/child lookups must not scan the entire list
  // for every row. These maps never outlive the current nodes snapshot.
  var byId = new Map(), byParent = new Map();
  nodes.forEach(function(n) {
    byId.set(n.id, n);
    var siblings = byParent.get(n.parentId);
    if (!siblings) byParent.set(n.parentId, siblings = []);
    siblings.push(n);
  });

  function visibleChild(c, parent) {
    // Watched rows form a separate list in Today and All Tasks.
    if (activeTab === 'all' || activeTab === 'today') {
      if (!taskSet.has(c.id) || !taskSet.has(parent.id)) return false;
      if (!!c.watching !== !!parent.watching) return false;
      if (!c.watching && (c.date || '').slice(0, 10) !== (parent.date || '').slice(0, 10)) return false;
    }
    return !c.isSection && ((c.name && c.name.trim()) || c.id === focusId || keepEmptyNode(c)) && doneFilter(c);
  }

  function belongsUnderMatchedAncestor(n) {
    var child = n;
    var parent = n.parentId ? byId.get(n.parentId) : null;
    while (parent && visibleChild(child, parent)) {
      if (taskSet.has(parent.id)) return true;
      child = parent;
      parent = parent.parentId ? byId.get(parent.parentId) : null;
    }
    return false;
  }

  function expandNode(n, depth) {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    var visibleChildren = (byParent.get(n.id) || []).filter(function(c) { return visibleChild(c, n); });
    expanded.push({ node: n, depth: depth, flat: true, hasVisibleChildren: visibleChildren.length > 0 });
    if ((activeTab !== 'today' && activeTab !== 'all') || !collapsed[n.id]) {
      visibleChildren.forEach(function(c) {
        expandNode(c, depth + 1);
      });
    }
  }

  var expanded = [];
  tasks.forEach(function(n) {
    if (seen.has(n.id)) return; // already rendered as a child
    // Collapse applies only inside the same visible date/Watching block.
    if (belongsUnderMatchedAncestor(n)) return;
    expandNode(n, 0);
  });
  return expanded;
}
function isOwner(n) { return !n.owner || n.owner === '' || n.owner === currentUser; }
function canEdit(n) { return !n.readOnlyContext && (isOwner(n) || n.assignedTo === currentUser); }

// ── Render ────────────────────────────────────────────────────────────────────
function setDeferredRows(el, count) {
  el.classList.toggle('defer-rows', activeTab === 'all' && count >= 200 &&
    typeof window.IntersectionObserver === 'function' &&
    !!(window.CSS && window.CSS.supports('content-visibility', 'auto')));
}

// A collapsed branch can shorten the scroll range below the current offset.
// Keep only the missing pixels, giving them back as the user scrolls up.
function clearListTail(tree) {
  if (tree && tree.releaseTail) tree.releaseTail();
}

function keepBranchOffset(tree, row, top) {
  clearListTail(tree);
  var delta = row.getBoundingClientRect().top - top;
  if (Math.abs(delta) <= 0.5) return;
  // Subpixel layout can report 84.000015 for an 84px branch. Do not
  // accumulate a full extra pixel on each collapse at fractional zoom.
  var target = tree.scrollTop + delta;
  tree.scrollTop = target;
  var missing = Math.round((row.getBoundingClientRect().top - top) * 100) / 100;
  if (missing <= 0.5) return;

  var tail = document.createElement('div');
  tail.setAttribute('aria-hidden', 'true');
  tail.style.height = missing + 'px';
  tree.appendChild(tail);
  tree.scrollTop = target;
  function trim() {
    var spare = tree.scrollHeight - tree.clientHeight - tree.scrollTop;
    if (spare < 1) return;
    var keep = tail.offsetHeight - Math.floor(spare);
    if (keep > 0) tail.style.height = keep + 'px';
    else release();
  }
  function release() {
    tree.removeEventListener('scroll', trim);
    window.removeEventListener('resize', trim);
    tail.remove();
    delete tree.releaseTail;
  }
  tree.releaseTail = release;
  tree.addEventListener('scroll', trim, { passive: true });
  window.addEventListener('resize', trim);
}

// Keep measured rows above the toggle alive. Replacing them with estimated
// heights even for one frame can move the parent before the next paint.
function updateAllBranch(button) {
  if (activeTab !== 'all' || focusId || (searchOpen && searchQuery)) return false;
  var id = button.dataset.toggle;
  var row = button.closest('.node-row');
  var tree = document.getElementById('treeEl');
  if (!row || row.parentElement !== tree) return false;
  var list = visibleList();
  var index = list.findIndex(function(item) { return item.node.id === id; });
  if (index < 0 || !list[index].hasVisibleChildren) return false;
  var depth = list[index].depth;
  var top = row.getBoundingClientRect().top;
  if (window.MomentumConversations) window.MomentumConversations.beforeRender();
  // Only displayed descendants belong here. A child in another date group
  // remains a root in its own group, even with a collapsed parent.
  var next = row.nextElementSibling;
  while (next && Number(next.dataset.depth) > depth) {
    next.remove();
    next = row.nextElementSibling;
  }
  if (!collapsed[id]) {
    var html = [];
    for (var i = index + 1; i < list.length && list[i].depth > depth; i++) {
      var item = list[i];
      html.push(rowHTML(item.node, item.depth, item.flat, item.hasVisibleChildren));
    }
    var template = document.createElement('template');
    template.innerHTML = html.join('');
    attachEvents(template.content);
    attachDragEvents(template.content);
    row.after(template.content);
  }
  var toggle = row.querySelector('.toggle[data-toggle]');
  toggle.textContent = collapsed[id] ? '▶' : '▼';
  toggle.setAttribute('aria-expanded', String(!collapsed[id]));
  toggle.setAttribute('aria-label', (collapsed[id] ? 'Expand ' : 'Collapse ') + list[index].node.name);
  setDeferredRows(tree, list.length);
  if (selectedIds.size) updateSelectionStyles();
  if (window.MomentumConversations) window.MomentumConversations.afterRender();
  if (isMobile) applyMobileStyles();
  keepBranchOffset(tree, row, top);
  return true;
}

// Rebuilding a deferred list discards the measured heights above the viewport.
// Keep a task at its visual offset instead of trusting the old pixel count.
function captureListPosition(tree, preferredId) {
  var bounds = tree.getBoundingClientRect();
  var rows = tree.children;
  var preferred = preferredId && document.getElementById('disp_' + preferredId);
  var row = preferred && preferred.closest('.node-row');
  if (!row) {
    var lo = 0, hi = rows.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (rows[mid].getBoundingClientRect().bottom <= bounds.top) lo = mid + 1;
      else hi = mid;
    }
    row = rows[lo];
    if (row && !row.dataset.id) row = rows[lo + 1]; // date header
  }
  if (!row || !row.dataset.id) return null;
  var rect = row.getBoundingClientRect();
  if (rect.top >= bounds.bottom || rect.bottom <= bounds.top) return null;
  return { id: row.dataset.id, offset: rect.top - bounds.top };
}

function restoreListPosition(tree, position) {
  var display = document.getElementById('disp_' + position.id);
  var row = display && display.closest('.node-row');
  if (!row || row.parentElement !== tree) return;
  function align() {
    var delta = row.getBoundingClientRect().top - tree.getBoundingClientRect().top - position.offset;
    if (Math.abs(delta) > 0.5) tree.scrollTop += delta;
  }
  // The first frame still uses estimates. Correct again after layout has
  // measured nearby rows, unless the user starts another interaction.
  var cancelled = false;
  function cancel() { cancelled = true; }
  var events = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  events.forEach(function(type) { document.addEventListener(type, cancel, true); });
  var remaining = 4;
  function settle() {
    if (!cancelled && row.parentElement === tree && !focusId) {
      align();
      if (remaining-- > 0) {
        requestAnimationFrame(settle);
        return;
      }
    }
    events.forEach(function(type) { document.removeEventListener(type, cancel, true); });
  }
  settle();
}

function render(preserveScroll, preferredId) {
  cancelMobileGesture();
  // In staging an empty task is a real ID-bearing record, not a disposable editor.
  if (window.MomentumStaging) nodes.forEach(function(n) {
    if (!n.isSection && n.retainEmpty !== true) { n.retainEmpty = true; scheduleSave(n); }
  });
  if (window.MomentumConversations) window.MomentumConversations.beforeRender();
  var el = document.getElementById('treeEl');
  if (!el) return;
  var savedScroll = preserveScroll ? el.scrollTop : 0;
  clearListTail(el);
  var position = savedScroll && !focusId && activeTab === 'all' && el.classList.contains('defer-rows')
    ? captureListPosition(el, preferredId) : null;
  stopMobileShowMore();
  el.setAttribute('aria-busy', 'false');
  var todayOptions = document.getElementById('todayOptions');
  if (todayOptions) todayOptions.style.display = activeTab === 'today' ? 'flex' : 'none';
  var allOptions = document.getElementById('allOptions');
  if (allOptions) allOptions.style.display = activeTab === 'all' ? 'flex' : 'none';
  var watchedToggle = document.getElementById('showWatchedTodayToggle');
  if (watchedToggle) watchedToggle.checked = showWatchedToday;
  var watchedAllToggle = document.getElementById('showWatchedAllToggle');
  if (watchedAllToggle) watchedAllToggle.checked = showWatchedAll;

  // If search is open with a query, show search results instead
  if (searchOpen && searchQuery) {
    renderSearchResults();
    if (window.MomentumConversations) window.MomentumConversations.afterRender();
    return;
  }

  suppressBlur = true; // prevent blur events from re-renders firing saves
  var fid = focusId; // capture once: a blur/focus during the rebuild can mutate the global
  var list = visibleList();
  // Keep all tasks in the DOM for find, focus, selection and drag/drop.
  // Only defer offscreen layout in large All Tasks lists on capable browsers.
  setDeferredRows(el, list.length);

  if (!list.length) {
    if (activeTab === 'tree') el.innerHTML = '<div class="empty" role="status"><strong>No projects yet</strong><br>Create your first section or task.<br><button class="add-root-btn" onclick="addRoot()">+ Add first item</button></div>';
    else if (activeTab === 'today') el.innerHTML = `<div class="section-label">${TODAYLABEL}</div><div class="empty" role="status"><strong>Today is clear</strong><br>No tasks are scheduled for today.<br><button class="add-root-btn" onclick="addTodayTask()">+ Add task</button></div>`;
    else if (activeTab === 'assigned') el.innerHTML = '<div class="empty" role="status"><strong>Nothing assigned to you</strong><br>Assigned tasks will appear here.</div>';
    else el.innerHTML = '<div class="empty" role="status"><strong>No tasks yet</strong><br>Create a task to get started.</div>';
    if (window.MomentumConversations) window.MomentumConversations.afterRender();
    return;
  }

  if (activeTab === 'all' || activeTab === 'assigned') {
    // All Tasks uses each task's own date. Assigned keeps its tree blocks.
    var groups = []; // [{key, items:[{node,depth,flat}]}]
    var keyOrder = [];
    var keyMap = {};
    var currentGroup;
    list.forEach(function(item) {
      if (activeTab === 'all' || item.depth === 0) {
        var k = activeTab === 'all' && item.node.watching
          ? 'watching'
          : item.node.date ? item.node.date.slice(0, 10) : 'undated';
        if (!keyMap[k]) { keyMap[k] = []; keyOrder.push(k); }
        keyMap[k].push(item);
        currentGroup = k;
      } else {
        // Attach to whichever group was last opened
        if (currentGroup) keyMap[currentGroup].push(item);
      }
    });
    keyOrder.sort(function(a, b) {
      if (activeTab !== 'all') return b.localeCompare(a);
      // All Tasks order: Today, Watching, future dates, overdue dates, Undated.
      if (a === b) return 0;
      if (a === TODAY) return -1;
      if (b === TODAY) return 1;
      if (a === 'watching') return -1;
      if (b === 'watching') return 1;
      if (a === 'undated') return 1;
      if (b === 'undated') return -1;
      var aFuture = a > TODAY;
      var bFuture = b > TODAY;
      if (aFuture && bFuture) return a.localeCompare(b);
      if (aFuture) return -1;
      if (bFuture) return 1;
      return b.localeCompare(a);
    });
    el.innerHTML = keyOrder.map(function(k) {
      var lbl = k === TODAY ? TODAYLABEL : k === 'watching' ? 'Watching' : k === 'undated' ? 'Undated'
        : new Date(k + 'T00:00:00').toLocaleDateString(undefined, { weekday:'short', day:'numeric', month:'short' });
      return '<div class="section-label">' + lbl + '</div>' +
        keyMap[k].map(function(item) { return rowHTML(item.node, item.depth, item.flat, item.hasVisibleChildren); }).join('');
    }).join('');
  } else if (activeTab === 'today') {
    var todayItems = list.filter(function(item) { return !item.node.watching; });
    var watchedItems = list.filter(function(item) { return item.node.watching; });
    var html = `<div class="section-label">${TODAYLABEL}</div>`;
    if (todayItems.length) {
      html += todayItems.map(({ node: n, depth, flat, hasVisibleChildren }) => rowHTML(n, depth, flat, hasVisibleChildren)).join('');
    } else {
      html += '<div class="empty" style="padding:18px 16px;">No active tasks for today.</div>';
    }
    html += `<div style="padding:10px 14px;"><button class="add-root-btn" onclick="addTodayTask()" style="font-size:12px;padding:6px 14px;">+ New task</button></div>`;
    if (showWatchedToday && watchedItems.length) {
      html += '<div class="section-label">Watching</div>' +
        watchedItems.map(({ node: n, depth, flat, hasVisibleChildren }) => rowHTML(n, depth, flat, hasVisibleChildren)).join('');
    }
    el.innerHTML = html;
  } else {
    el.innerHTML = list.map(({ node: n, depth, flat, hasVisibleChildren }) => rowHTML(n, depth, flat, hasVisibleChildren)).join('');
  }

  attachEvents();
  attachDragEvents();
  updateZoomCrumb();
  // Restore selection styles after DOM rebuild
  if (selectedIds.size > 0) updateSelectionStyles();
  setTimeout(() => { suppressBlur = false; }, 200); // re-enable blur after render settles
  if (fid) {
    var inp = document.getElementById('inp_' + fid);
    var disp = document.getElementById('disp_' + fid);
    mlog('[MOM] render-focus id=', fid, 'inp=', !!inp, 'disp=', !!disp);
    if (inp) {
      switchToEdit(inp, disp);
      var l = inp.value.length;
      try { inp.setSelectionRange(l, l); } catch(e) {}
    }
  } else if (preserveScroll && savedScroll) {
    el.scrollTop = savedScroll;
  }
  if (window.MomentumConversations) window.MomentumConversations.afterRender();
  // Re-apply mobile styles after DOM rebuild
  if (isMobile) {
    applyMobileStyles();
    var ms = document.getElementById('mobileStyleTag');
    if (ms) ms.removeAttribute('media');

  }
  if (position) restoreListPosition(el, position);
}

// ── Formatting helpers ────────────────────────────────────────────────────────
function renderMarkdown(text) {
  return MomentumCore.renderMarkdown(text);
}

function applyFormat(inp, marker) {
  var start = inp.selectionStart;
  var end = inp.selectionEnd;
  var val = inp.value;
  var sel = val.slice(start, end);

  // Check if already wrapped
  var mlen = marker.length;
  var alreadyWrapped = val.slice(start - mlen, start) === marker && val.slice(end, end + mlen) === marker;
  var selWrapped = sel.startsWith(marker) && sel.endsWith(marker) && sel.length > marker.length * 2;

  if (alreadyWrapped) {
    // Remove markers outside selection
    inp.value = val.slice(0, start - mlen) + sel + val.slice(end + mlen);
    inp.setSelectionRange(start - mlen, end - mlen);
  } else if (selWrapped) {
    // Remove markers inside selection
    var inner = sel.slice(mlen, sel.length - mlen);
    inp.value = val.slice(0, start) + inner + val.slice(end);
    inp.setSelectionRange(start, start + inner.length);
  } else {
    // Wrap selection (or insert empty markers at cursor)
    var replacement = marker + sel + marker;
    inp.value = val.slice(0, start) + replacement + val.slice(end);
    if (sel.length === 0) {
      // Place cursor between markers
      inp.setSelectionRange(start + mlen, start + mlen);
    } else {
      inp.setSelectionRange(start, start + replacement.length);
    }
  }
  // Trigger input event to resize and schedule save
  inp.dispatchEvent(new Event('input', { bubbles: true }));
}

function applyLink(inp) {
  var start = inp.selectionStart, end = inp.selectionEnd;
  var sel = inp.value.slice(start, end);
  if (!sel) { alert('Select the text to link first.'); return; }
  var url = prompt('Link URL (https://…):', 'https://');
  if (url == null) return; // cancelled
  var u = String(url).trim();
  if (!u) return;
  if (!MomentumCore.sanitizeUrl(u)) { alert('Only http, https and mailto links are allowed.'); return; }
  var replacement = '[' + sel + '](' + u + ')';
  inp.value = inp.value.slice(0, start) + replacement + inp.value.slice(end);
  inp.setSelectionRange(start + replacement.length, start + replacement.length);
  inp.dispatchEvent(new Event('input', { bubbles: true }));
}

function removeLinkMenu() {
  var m = document.getElementById('linkMenu');
  if (m) {
    if (m._cleanup) m._cleanup();
    m.remove();
  }
}

function showLinkMenu(inp, x, y) {
  removeLinkMenu();
  var menu = document.createElement('div');
  menu.id = 'linkMenu';
  menu.style.cssText = 'position:fixed;left:' + x + 'px;top:' + y + 'px;z-index:2000;background:var(--bg);border:0.5px solid var(--border2);border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,0.25);padding:4px 0;min-width:140px;';
  menu.innerHTML = '<div class="link-menu-item" style="padding:7px 16px;cursor:pointer;font-size:12px;color:var(--text);">🔗 Make link</div>';
  document.body.appendChild(menu);
  menu.querySelector('.link-menu-item').onclick = function(e) {
    e.stopPropagation();
    removeLinkMenu();
    applyLink(inp);
  };
  var close = function(e) { if (!menu.contains(e.target)) removeLinkMenu(); };
  var escClose = function(e) { if (e.key === 'Escape') removeLinkMenu(); };
  setTimeout(function() { document.addEventListener('mousedown', close); document.addEventListener('keydown', escClose); }, 0);
  menu._cleanup = function() {
    document.removeEventListener('mousedown', close);
    document.removeEventListener('keydown', escClose);
  };
}

function switchToEdit(inp, displayEl) {
  if (!inp || !displayEl) return;
  displayEl.style.display = 'none';
  inp.classList.add('editing');
  inp.style.height = 'auto';
  inp.style.height = inp.scrollHeight + 'px';
  inp.focus();
}

function switchToDisplay(inp, displayEl) {
  if (!inp || !displayEl) return;
  inp.classList.remove('editing');
  displayEl.innerHTML = renderMarkdown(inp.value) || '<span style="color:var(--text3);font-style:italic;">' +
    (inp.placeholder || '') + '</span>';
  displayEl.style.display = '';
}

function rowHTML(n, depth, flat = false, hasVisibleChildren = false) {
  // Date views already calculated their visible children in visibleList().
  var ch = flat ? [] : children(n.id);
  var indentPx = 8 + depth * 22;
  // Build vertical indent guide lines — one per ancestor level
  // Each line sits at the toggle x-position for that depth: 8 + d*22 + 10px (center of toggle)
  var guides = '';
  if (!flat && depth > 0) {
    for (var d = 0; d < depth; d++) {
      var lineX = 8 + d * 22 + 10; // center of toggle at depth d
      guides += '<span class="indent-guide" style="left:' + lineX + 'px;"></span>';
    }
  }
  var leafSpan = flat ? '<span class="toggle leaf">◦</span>' : '<span class="toggle leaf zoomable" data-zoom="' + n.id + '" title="Zoom in">◦</span>';
  var canToggle = flat ? (activeTab === 'today' || activeTab === 'all') && hasVisibleChildren : ch.length > 0;
  var toggleEl = canToggle ? `<span class="toggle" data-toggle="${n.id}" role="button" tabindex="0" aria-label="${collapsed[n.id] ? 'Expand' : 'Collapse'} ${esc(n.name)}" aria-expanded="${!collapsed[n.id]}">${collapsed[n.id] ? '▶' : '▼'}</span>` + (!n.isSection && !flat ? '<span class="zoom-dot zoomable" data-zoom="' + n.id + '" title="Zoom in">◦</span>' : '')
    : leafSpan;
  var markerEl = n.isSection
    ? '<span class="section-icon" data-iconid="' + n.id + '"' + (!flat ? ' data-pickicon="' + n.id + '"' : '') + ' title="Click to change icon">' + renderSectionIcon(n.id, n.name) + '</span>'
    : `<input type="checkbox" class="node-check" data-check="${n.id}" ${n.done ? 'checked' : ''} ${!canEdit(n) ? 'disabled' : ''} />`;
  var cls = ['node-input', !n.isSection && n.done ? 'done' : '', n.isSection ? 'is-section' : '', !canEdit(n) ? '' : ''].filter(Boolean).join(' ');
  var dispCls = ['node-display', !n.isSection && n.done ? 'done' : '', n.isSection ? 'is-section' : '', !canEdit(n) ? 'readonly' : ''].filter(Boolean).join(' ');
  var placeholder = n.isSection ? 'Section / group name...' : keepEmptyNode(n) ? 'New task' : 'Task...';
  var displayContent = n.name && n.name.trim() ? renderMarkdown(n.name) : '<span style="color:var(--text3);font-style:italic;">' + placeholder + '</span>';
  var inputEl = '<div class="' + dispCls + '" id="disp_' + n.id + '" data-disp="' + n.id + '">' + displayContent + '</div>' +
    '<textarea class="' + cls + '" id="inp_' + n.id + '" data-id="' + n.id + '" data-flat="' + flat + '" ' + (!canEdit(n) ? 'readonly' : '') + ' placeholder="' + placeholder + '" rows="1">' + esc(n.name) + '</textarea>' +
    '<button class="mobile-show-more" data-showmore="' + n.id + '" title="Show full text">···</button>';

  var meta = '';
  if (flat) {
    // Show the ancestor path (e.g. "Project › Section") so a task's location is
    // visible even though sections aren't rendered in Today/All Tasks.
    var bc = breadcrumb(n.id);
    if (bc) meta += '<span class="breadcrumb project-link" data-goto="' + n.id + '" title="Go to in Projects">' + esc(bc) + '</span>';
    var nd = n.date ? n.date.slice(0,10) : null;
    var isToday = nd === TODAY;
    if ((n.assigneePersonId || n.assignedTo) && n.assignedTo !== currentUser) meta += memberBadge(n.assigneePersonId || n.assignedTo);
    else if (n.assignedTo === currentUser && n.assignedBy) meta += memberBadge(n.assignedBy, 'from ');
    meta += '<span class="today-badge' + (isToday ? ' is-today' : '') + '" data-settoday="' + n.id + '" title="' + (isToday ? 'Remove from today' : 'Set to today') + '">' + (isToday ? 'today' : nd ? nd.slice(8) + '/' + nd.slice(5,7) : '—') + '</span>';
  } else if (!n.isSection) {
    var nd2 = n.date ? n.date.slice(0,10) : null;
    var isToday2 = nd2 === TODAY;
    if (n.assigneePersonId || n.assignedTo) meta += n.assignedTo === currentUser
      ? '<span class="assignee-badge">mine</span>' : memberBadge(n.assigneePersonId || n.assignedTo);
    meta = '<span class="today-badge' + (isToday2 ? ' is-today' : '') + '" data-settoday="' + n.id + '" title="' + (isToday2 ? 'Remove from today' : 'Set to today') + '">' + (isToday2 ? 'today' : nd2 ? nd2.slice(8) + '/' + nd2.slice(5,7) : '—') + '</span>' + meta;
  }
  if (n.watching) meta = '<span class="watch-badge" title="Done &amp; watching">👁</span>' + meta;

  var acts = '';
  if (canEdit(n)) {
    if (!n.isSection) acts += `<button class="act-btn${n.watching ? ' watching' : ''}" data-watch="${n.id}" title="${n.watching ? 'Stop watching' : 'Done & watch'}">👁</button>`;
    acts += `<button class="act-btn" data-toggletype="${n.id}">${n.isSection ? '→ task' : '→ section'}</button>`;
    if (!n.isSection) acts += `<button class="act-btn" data-promote="${n.id}">↑ today</button>`;
    if (isOwner(n)) {
      acts += `<button class="act-btn" data-share="${n.id}">share</button>`;
      if (!n.isSection) acts += `<button class="act-btn" data-assign="${n.id}">assign</button>`;
      acts += `<button class="act-btn" data-del="${n.id}">✕</button>`;
    }
  }

  var rowClass = ['node-row',
    n.readOnlyContext ? 'context-only' : '',
    n.assignedTo === currentUser && n.assignedBy ? 'assigned-to-me' : '',
    n.assignedBy === currentUser && n.assignedTo !== currentUser ? 'assigned-by-me' : ''
  ].filter(Boolean).join(' ');
  var selState = selectedIds.has(n.id) ? '●' : '○';
  var dragHandle = '<span class="drag-handle" data-drag="' + n.id + '" title="Drag">⠿</span><span class="sel-btn" data-sel="' + n.id + '" title="Select">' + selState + '</span>';
  var mobileZoom = !flat ? '<span class="mobile-zoom-btn" data-zoom="' + n.id + '" title="Zoom in">⊙</span>' : '';
  var voiceButton = conversationButtonHTML(n);
  var mobileMenu = canEdit(n) ? '<button class="mobile-menu-btn" data-mobilemenu="' + n.id + '">⋯</button>' : '';
  return `<div class="${rowClass}" data-id="${n.id}" data-depth="${depth}" style="padding-left:${indentPx}px;">${guides}${dragHandle}${toggleEl}${markerEl}${inputEl}${meta}${voiceButton}${acts}${mobileMenu}${mobileZoom}</div>`;
}

function attachEvents(root) {
  var el = root || document.getElementById('treeEl');
  el.querySelectorAll('[data-toggle]').forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      // Expanding a branch changes the view, not the task edit history.
      collapsed[b.dataset.toggle] = !collapsed[b.dataset.toggle];
      saveCollapsed();
      cancelMobileGesture();
      if (updateAllBranch(b)) return;
      // Projects and Today rebuild their rows. Anchor the replacement, even
      // when the browser clamps scrollTop to the new, shorter scroll range.
      var oldRow = isMobile && b.closest('.node-row');
      var y = oldRow && oldRow.getBoundingClientRect().top;
      render(true, b.dataset.toggle);
      if (oldRow) {
        var display = document.getElementById('disp_' + b.dataset.toggle);
        var replacement = display && display.closest('.node-row');
        var tree = document.getElementById('treeEl');
        if (replacement && replacement.parentElement === tree) keepBranchOffset(tree, replacement, y);
      }
    };
    b.onkeydown = e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      b.click();
    };
  });
  el.querySelectorAll('[data-showmore]').forEach(function(btn) {
    btn.onclick = function(e) {
      e.stopPropagation();
      var disp = document.getElementById('disp_' + btn.dataset.showmore);
      if (disp) {
        if (disp.classList.contains('expanded')) {
          disp.classList.remove('expanded');
          btn.textContent = '···';
        } else {
          disp.classList.add('expanded');
          btn.textContent = 'less';
        }
      }
    };
  });
  el.querySelectorAll('[data-check]').forEach(cb => {
    cb.onmousedown = function(e) {
      // Save current focused input before checkbox steals focus
      var active = document.activeElement;
      if (active && active.classList.contains('node-input')) {
        var n = nodes.find(x => x.id === active.dataset.id);
        if (n && active.value.trim()) {
          n.name = active.value.trim();
          scheduleSave(n);
        }
      }
    };
    cb.onchange = () => {
      var n = nodes.find(x => x.id === cb.dataset.check);
      if (n) {
        pushUndo();
        // Apply done state to this node and all its descendants
        var affectedIds = [n.id].concat(descendants(n.id));
        affectedIds.forEach(function(aid) {
          var an = nodes.find(function(x) { return x.id === aid; });
          if (!an || an.isSection) return;
          an.done = cb.checked;
          an.completedDate = an.done ? TODAY : null;
          if (!an.done) an.watching = false; // un-done clears watch (watching implies done)
          scheduleSave(an);
          // Update DOM in-place for each affected row
          var affRow = document.querySelector('.node-row[data-id="' + aid + '"]');
          if (affRow) {
            var affInp = affRow.querySelector('.node-input');
            if (affInp) affInp.classList.toggle('done', an.done);
            var affDisp = affRow.querySelector('.node-display');
            if (affDisp) {
              affDisp.classList.toggle('done', an.done);
              affDisp.innerHTML = renderMarkdown(an.name) || '';
            }
            var affCb = affRow.querySelector('.node-check');
            if (affCb) affCb.checked = an.done;
          }
        });
      }
    };
  });
  el.querySelectorAll('[data-watch]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    var n = nodes.find(x => x.id === b.dataset.watch);
    if (!n || n.isSection) return;
    pushUndo();
    if (n.watching) {
      // Toggle off: stop watching. Leave done state untouched.
      n.watching = false;
    } else {
      // Done & Watch: mark done and watch.
      n.watching = true;
      if (!n.done) { n.done = true; n.completedDate = TODAY; }
    }
    scheduleSave(n);
    render(true);
  });
  el.querySelectorAll('[data-toggletype]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    var n = nodes.find(x => x.id === b.dataset.toggletype);
    if (n) {
      pushUndo();
      var inp = document.getElementById('inp_' + n.id);
      if (inp) n.name = inp.value;
      n.isSection = !n.isSection;
      if (!n.isSection && !n.date) n.date = localDateTime();
      focusId = n.id;
      scheduleSave(n);
      render();
    }
  });
  el.querySelectorAll('[data-zoom]').forEach(b => b.onclick = e => {
    e.stopPropagation(); zoomInto(b.dataset.zoom);
  });
  el.querySelectorAll('[data-mobilemenu]').forEach(function(btn) {
    btn.onclick = function(e) {
      e.stopPropagation();
      showMobileActionSheet(btn.dataset.mobilemenu);
    };
  });
  el.querySelectorAll('[data-goto]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    var nodeId = b.dataset.goto;
    // Switch to Projects tab, zoom to node's parent section
    pushNav();
    activeTab = 'tree';
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    var treeTab = document.querySelector('.tab[data-tab="tree"]');
    if (treeTab) treeTab.classList.add('active');
    // Find the top-level ancestor to zoom into
    var n = nodes.find(x => x.id === nodeId);
    // Zoom to the node's parent so it's visible in context
    zoomedId = null;
    // Make sure the node is visible (uncollapse ancestors)
    var cur = n;
    while (cur && cur.parentId) {
      collapsed[cur.parentId] = false;
      cur = nodes.find(x => x.id === cur.parentId);
    }
    saveCollapsed();
    focusId = nodeId;
    render();
    // Scroll to the node
    setTimeout(function() {
      var row = document.querySelector('[data-id="' + nodeId + '"]');
      if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 100);
  });
  el.querySelectorAll('[data-promote]').forEach(b => b.onclick = e => {
    e.stopPropagation(); var n = nodes.find(x => x.id === b.dataset.promote);
    if (n) { pushUndo(); setTaskToday(n); render(); }
  });
  el.querySelectorAll('[data-settoday]').forEach(function(badge) {
    badge.onclick = function(e) {
      e.stopPropagation();
      var n = nodes.find(function(x){ return x.id === badge.dataset.settoday; });
      if (!n || n.isSection) return;
      pushUndo();
      if (n.date && n.date.slice(0,10) === TODAY) {
        removeTaskFromToday(n);
      } else {
        setTaskToday(n);
      }
      render();
    };
    badge.style.cursor = 'pointer';
  });
  el.querySelectorAll('[data-del]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    var id = b.dataset.del;
    var n = nodes.find(x => x.id === id);
    if (!n) return;
    var childCount = descendants(id).length;
    var msg = childCount > 0
      ? 'Delete "' + (n.name || 'this item') + '" and its ' + childCount + ' child' + (childCount === 1 ? '' : 'ren') + '?'
      : 'Delete "' + (n.name || 'this item') + '"?';
    showDeleteConfirm(msg, function() {
      saveActiveInput();
      pushUndo();
      var snapIds = [id, ...descendants(id)]; // snapshot before modifying
      nodes = nodes.filter(x => snapIds.indexOf(x.id) === -1);
      deleteRemote(null, snapIds);
      render();
    });
  });
  el.querySelectorAll('[data-pickicon]').forEach(function(el2) {
    el2.onclick = function(e) {
      e.stopPropagation();
      showIconPicker(el2.dataset.pickicon, el2);
    };
  });
  el.querySelectorAll('[data-share]').forEach(b => b.onclick = e => { e.stopPropagation(); showShare(b.dataset.share); });
  el.querySelectorAll('[data-assign]').forEach(b => b.onclick = e => { e.stopPropagation(); showAssign(b.dataset.assign); });
  // Wire display divs — click to enter edit mode
  el.querySelectorAll('[data-disp]').forEach(function(disp) {
    var id = disp.dataset.disp;
    disp.onclick = function(e) {
      // In mobile selection mode, taps select nodes not edit them
      if (isMobile && selectionMode) { e.stopPropagation(); return; }
      // Clicking a rendered link opens it instead of entering edit mode
      var link = e.target && e.target.closest ? e.target.closest('a') : null;
      if (link) {
        e.preventDefault();
        e.stopPropagation();
        var href = link.getAttribute('href');
        if (href && MomentumCore.sanitizeUrl(href)) window.open(href, '_blank', 'noopener,noreferrer');
        return;
      }
      if (!canEdit(nodes.find(function(x){return x.id===id;})||{})) return;
      var inp = document.getElementById('inp_' + id);
      switchToEdit(inp, disp);
      var len = inp.value.length;
      try { inp.setSelectionRange(len, len); } catch(ex) {}
    };
  });

  el.querySelectorAll('.node-input').forEach(inp => {
    // Editors are hidden until activated. switchToEdit/onfocus measure the
    // active editor; measuring every hidden textarea forces repeated layouts.
    inp.addEventListener('input', function() {
      inp.style.height = 'auto';
      inp.style.height = inp.scrollHeight + 'px';
      var n = nodes.find(function(x){ return x.id === inp.dataset.id; });
      if (n) {
        n.name = inp.value; // keep in-memory name always current
        touchNode(n.id);    // protect from reconcile clobber
        if (keepEmptyNode(n)) scheduleSave(n); // persist staged edits before blur/reload
      }
      // Smart undo: push undo checkpoint at word boundaries
      var val = inp.value;
      var lastChar = val[val.length - 1];
      if (lastChar === ' ' || lastChar === '.' || lastChar === ',' || lastChar === '!' || lastChar === '?') {
        if (n && val.trim()) pushUndo();
      }
    });
  });
  el.querySelectorAll('.node-input:not([readonly])').forEach(inp => {
    inp.onblur = () => {
      // A render can replace this textarea with a new one for the same node.
      // Ignore a late blur from the detached element so it cannot hide the
      // replacement input or clear its focus tracking after Tab/Shift+Tab.
      if (document.getElementById('inp_' + inp.dataset.id) !== inp) return;
      hideKbBar();
      if (suppressBlur) { return; }
      // Only clear the tracked node if this blur was the node we were editing —
      // a late blur from a render-rebuild (old element) must not clobber the new one.
      if (focusId === inp.dataset.id) focusId = null;
      var n = nodes.find(x => x.id === inp.dataset.id);
      if (!n) return;
      // Always capture the live input value into the node
      var live = inp.value;
      if (live.trim() || keepEmptyNode(n)) n.name = live;
      // Switch back to display mode
      var disp = document.getElementById('disp_' + inp.dataset.id);
      switchToDisplay(inp, disp);
      if (!n.name || !n.name.trim()) {
        if (keepEmptyNode(n)) { scheduleSave(n); return; }
        if (!n.order) {
          nodes = nodes.filter(x => x.id !== n.id);
          render();
        }
        return;
      }
      // Use scheduleSave so it goes through the queue and doesn't race with flushSave
      scheduleSave(n);
    };
    inp.onfocus = () => {
      focusId = inp.dataset.id;
      inp.closest('.node-row').classList.add('focused');
      // Show textarea, hide display div
      var disp = document.getElementById('disp_' + inp.dataset.id);
      if (disp) disp.style.display = 'none';
      inp.classList.add('editing');
      inp.style.height = 'auto';
      inp.style.height = inp.scrollHeight + 'px';
      showKbBar(inp);
      initKbBar();
    };
    inp.onkeydown = e => {
      // ── Formatting shortcuts ────────────────────────────────
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        if (e.key === 'b' || e.key === 'B') { e.preventDefault(); applyFormat(inp, '**'); return; }
        if (e.key === 'i' || e.key === 'I') { e.preventDefault(); applyFormat(inp, '_'); return; }
        if (e.key === 'u' || e.key === 'U') { e.preventDefault(); applyFormat(inp, '__'); return; }
        if (e.key === 'k' || e.key === 'K') { e.preventDefault(); applyLink(inp); return; }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey) {
        if (e.key === 'x' || e.key === 'X') {
          // Ctrl+Shift+X is "promote to today", not strikethrough — skip formatting
        } else if (e.key === '5') { e.preventDefault(); applyFormat(inp, '~~'); return; }
      }
      handleKey(e, inp);
    };
    inp.addEventListener('contextmenu', function(e) {
      // Right-click with a selection → offer "Make link"
      if (inp.selectionStart === inp.selectionEnd) return;
      e.preventDefault();
      showLinkMenu(inp, e.clientX, e.clientY);
    });
  });
}



function handleKey(e, inp) {
  var id = inp.dataset.id;
  var cur = nodes.find(x => x.id === id);
  if (!cur) return;

  var list = visibleList();
  var vi = list.findIndex(x => x.node.id === id);

  // ── Escape ──────────────────────────────────────────────────
  if (e.key === 'Escape') { inp.blur(); return; }

  // ── Enter ────────────────────────────────────────────────────
  // Expanded node with children → new first child (directly below)
  // Collapsed node or leaf → new sibling (after the block)
  // Ctrl+Enter (any view): open section/assignee picker for current node
  if (e.key === 'Enter' && !e.shiftKey && !e.repeat && (e.ctrlKey || e.metaKey) && !e.altKey) {
    e.preventDefault();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) {
      scheduleSave(cur);
    }
    showCombinedPicker(cur);
    return;
  }

  // Ctrl+Shift+Enter: save text and choose assignee only, leaving the project unchanged
  if (e.key === 'Enter' && e.shiftKey && !e.repeat && (e.ctrlKey || e.metaKey) && !e.altKey) {
    e.preventDefault();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) {
      scheduleSave(cur);
    }
    openPeopleChooser({
      title: 'Assign "' + cur.name + '"',
      selected: cur.assigneePersonId || cur.assignedTo || null,
      onConfirm: function(email) { applyAssignment(cur, email); }
    });
    return;
  }

  // Alt+Enter: move current node to General section
  if (e.key === 'Enter' && !e.shiftKey && e.altKey) {
    e.preventDefault();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) scheduleSave(cur);
    // Find or use first section named "General" (case-insensitive)
    var generalSection = nodes.find(function(n) {
      return n.isSection && n.name && n.name.toLowerCase().trim() === 'general';
    });
    if (generalSection) {
      moveTo(cur, generalSection.id);
    } else {
      alert('No section named "General" found. Please create one in Projects first.');
    }
    return;
  }

  // Flat view Enter:
  //   child of a task  → new sibling in the same parent, directly below it
  //   top-level task   → new root task, directly below it
  if (e.key === 'Enter' && !e.shiftKey && !(e.ctrlKey || e.metaKey) && !e.altKey && (inp.dataset.flat === 'true' || inp.dataset.flat === true)) {
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) {
      scheduleSave(cur);
    }
    var parentNode = cur.parentId ? nodes.find(function(x) { return x.id === cur.parentId; }) : null;
    var parentIsTask = parentNode && !parentNode.isSection;
    var newParentId;
    var nn;
    if (parentIsTask) {
      // Sibling in the same parent (a task); align its date to the parent so it
      // stays grouped under that parent even when the current child's date differs.
      newParentId = cur.parentId;
      nn = {
        id: newId(), name: '',
        parentId: newParentId,
        isSection: false, done: false,
        date: parentNode.date || null,
        owner: currentUser
      };
    } else {
      // New top-level task under the current section (or root).
      newParentId = defaultParentForNewTask(cur.parentId);
      nn = {
        id: newId(), name: '',
        parentId: newParentId,
        isSection: false, done: false,
        date: localDateTime(),
        owner: currentUser,
        assignedTo: null,
        assignedBy: null
      };
      if (lastPickedAssignee) applyAssignmentFields(nn, lastPickedAssignee);
    }
    // Insert directly below the current node (after its subtree), so siblings
    // stack downward.
    var si = nodes.findIndex(function(x) { return x.id === id; });
    var ownDesc = descendants(id);
    var insertAt = si + 1;
    for (var di = si + 1; di < nodes.length; di++) {
      if (ownDesc.indexOf(nodes[di].id) > -1) insertAt = di + 1;
      else break;
    }
    nn.order = orderBetween(insertAt - 1, insertAt);
    nodes.splice(insertAt, 0, nn);
    focusId = nn.id;
    render();
    return;
  }

  // ── Shift+Enter: new tree sibling below current node (all views) ─────────
  // Inserts after the current node and all its descendants, preserving parentId.
  if (e.key === 'Enter' && e.shiftKey && !(e.ctrlKey || e.metaKey) && !e.altKey) {
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) {
      scheduleSave(cur);
    }
    var si = nodes.findIndex(x => x.id === id);
    var ownDesc = descendants(id);
    var insertAt = si + 1;
    for (var di = si + 1; di < nodes.length; di++) {
      if (ownDesc.indexOf(nodes[di].id) > -1) insertAt = di + 1;
      else break;
    }
    var nn = {
      id: newId(), name: '',
      parentId: cur.parentId || null,
      isSection: false, done: false,
      date: cur.date || null,
      owner: currentUser,
      order: orderBetween(insertAt - 1, insertAt)
    };
    nodes.splice(insertAt, 0, nn);
    focusId = nn.id;
    render();
    return;
  }

  // ── Tree-mode Enter: new child (if expanded) or sibling (if collapsed/leaf) ─
  if (e.key === 'Enter' && !e.shiftKey && !(e.ctrlKey || e.metaKey) && !e.altKey) {
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) {
      scheduleSave(cur);
    }
    var hasChildren = nodes.some(x => x.parentId === cur.id);
    var isExpanded = hasChildren && !collapsed[cur.id];
    var si = nodes.findIndex(x => x.id === id);
    var insertAt;
    if (isExpanded) {
      // First child: find first existing child in nodes array and insert before it
      var firstChildIdx = -1;
      for (var di = 0; di < nodes.length; di++) {
        if (nodes[di].parentId === cur.id) { firstChildIdx = di; break; }
      }
      insertAt = firstChildIdx > -1 ? firstChildIdx : si + 1;
    } else {
      // Sibling - after all descendants
      var ownDesc = descendants(id);
      insertAt = si + 1;
      for (var di = si + 1; di < nodes.length; di++) {
        if (ownDesc.indexOf(nodes[di].id) > -1) insertAt = di + 1;
        else break;
      }
    }
    var nn = {
      id: newId(), name: '',
      parentId: isExpanded ? cur.id : (cur.parentId || null),
      isSection: false, done: false,
      date: localDateTime(), owner: currentUser,
      order: orderBetween(insertAt - 1, insertAt)
    };
    nodes.splice(insertAt, 0, nn);
    focusId = nn.id;
    render();
    return;
  }

  // ── Backspace on empty: delete node ─────────────────────────
  if (e.key === 'Backspace' && inp.value === '') {
    e.preventDefault();
    if (cur.hasConversation) { showStatusBanner('This task has a conversation. Use Delete to remove it explicitly.', 'error'); return; }
    pushUndo();
    var prevNode = vi > 0 ? list[vi - 1].node : null;
    var snapIds = [id, ...descendants(id)];
    nodes = nodes.filter(x => snapIds.indexOf(x.id) === -1);
    deleteRemote(null, snapIds);
    if (prevNode) focusId = prevNode.id;
    render();
    return;
  }

  // ── Arrow keys: navigate ─────────────────────────────────────
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) scheduleSave(cur);
    if (vi > 0) { focusId = list[vi - 1].node.id; render(); }
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    cur.name = inp.value;
    if (cur.name.trim() || keepEmptyNode(cur)) scheduleSave(cur);
    if (vi < list.length - 1) { focusId = list[vi + 1].node.id; render(); }
    return;
  }

  // ── Tab: indent (make child of node above at same level) ─────
  if (e.key === 'Tab' && !e.shiftKey) {
    if (activeTab === 'assigned') return; // keep Assigned flat
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    // Find previous node in visible list at same depth
    var curDepth = vi >= 0 ? list[vi].depth : 0;
    var target = null;
    for (var i = vi - 1; i >= 0; i--) {
      if (list[i].depth === curDepth) { target = list[i].node; break; }
      if (list[i].depth < curDepth) break;
    }
    // No sibling above (e.g. a task just created above its parent) — indent
    // under the next sibling below instead.
    if (!target) {
      for (var i2 = vi + 1; i2 < list.length; i2++) {
        if (list[i2].depth === curDepth) { target = list[i2].node; break; }
        if (list[i2].depth < curDepth) break;
      }
    }
    if (!target) return;
    // Changing hierarchy preserves the task's own work-list date.
    cur.parentId = target.id;
    mlog('[MOM] tab-indent', id, '->', target.id, 'activeElement=', document.activeElement && document.activeElement.id);
    collapsed[target.id] = false; saveCollapsed();
    // Move node after ALL of target's descendants (true last child position)
    var curIdx = nodes.findIndex(x => x.id === id);
    nodes.splice(curIdx, 1);
    var targetIdx = nodes.findIndex(x => x.id === target.id);
    var targetDesc = descendants(target.id); // all descendant IDs of target
    var insertAfter = targetIdx;
    // Scan ALL remaining nodes to find the last descendant (don't stop early)
    for (var di = targetIdx + 1; di < nodes.length; di++) {
      if (targetDesc.indexOf(nodes[di].id) > -1) insertAfter = di;
    }
    nodes.splice(insertAfter + 1, 0, cur);
    var newIdx = nodes.findIndex(x => x.id === id);
    cur.order = orderBetween(newIdx - 1, newIdx + 1);
    focusId = id; scheduleSave(cur); render();
    return;
  }

  // ── Shift+Tab: outdent ───────────────────────────────────────
  if (e.key === 'Tab' && e.shiftKey) {
    if (activeTab === 'assigned') return;
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    if (!cur.parentId) return;
    var parent = nodes.find(x => x.id === cur.parentId);
    if (!parent) return;
    cur.parentId = parent.parentId || null;
    // Move node after parent's last descendant in array
    var curIdx = nodes.findIndex(x => x.id === id);
    nodes.splice(curIdx, 1);
    var parentIdx = nodes.findIndex(x => x.id === parent.id);
    var parentDesc = descendants(parent.id);
    var insertAfter = parentIdx;
    for (var di = parentIdx + 1; di < nodes.length; di++) {
      if (parentDesc.indexOf(nodes[di].id) > -1) insertAfter = di;
      else break;
    }
    nodes.splice(insertAfter + 1, 0, cur);
    var newIdx2 = nodes.findIndex(x => x.id === id);
    cur.order = orderBetween(newIdx2 - 1, newIdx2 + 1);
    focusId = id; scheduleSave(cur); render();
    return;
  }

  // ── Ctrl+Shift+X: toggle today ───────────────────────────────
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'X' || e.key === 'x')) {
    e.preventDefault();
    if (!cur.isSection) {
      pushUndo();
      cur.name = inp.value.trim() || cur.name;
      if (cur.date && cur.date.slice(0, 10) === TODAY) {
        removeTaskFromToday(cur);
      } else {
        setTaskToday(cur);
      }
      render();
    }
    return;
  }

  // ── Ctrl+Shift+S: toggle section ────────────────────────────
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'S') {
    e.preventDefault();
    pushUndo();
    cur.name = inp.value;
    cur.isSection = !cur.isSection;
    if (!cur.isSection && !cur.date) cur.date = localDateTime();
    focusId = id;
    scheduleSave(cur);
    render();
    return;
  }
}


function addRoot() {
  var n = { id: newId(), name: '', parentId: null, isSection: true, done: false, owner: currentUser };
  nodes.push(n); focusId = n.id; scheduleSave(n); render();
}

function addTodayTask() {
  pushUndo();
  var n = {
    id: newId(), name: '', parentId: defaultParentForNewTask(null),
    isSection: false, done: false,
    date: localDateTime(), owner: currentUser,
    order: Date.now()
  };
  nodes.push(n);
  focusId = n.id;
  render();
}

function mobileAddItem() {
  // Add a new task at the top of today view
  pushUndo();
  var nn = {
    id: newId(), name: '', parentId: null,
    isSection: false, done: false,
    date: localDateTime(), owner: currentUser,
    order: Date.now()
  };
  nodes.unshift(nn);
  // Switch to today tab
  activeTab = 'today';
  document.querySelectorAll('.mobile-nav-btn').forEach(function(x) { x.classList.remove('active'); });
  var todayBtn = document.getElementById('mnav-today');
  if (todayBtn) todayBtn.classList.add('active');
  focusId = nn.id;
  render();
}

function makeModalAccessible(bg, initialFocus) {
  var previousFocus = document.activeElement;
  var dialog = bg.querySelector('[role="dialog"], .modal');
  if (dialog && !dialog.hasAttribute('role')) dialog.setAttribute('role', 'dialog');
  if (dialog) { dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('tabindex', '-1'); }
  function close() {
    document.removeEventListener('keydown', onKeydown, true);
    bg.remove();
    if (previousFocus && previousFocus.focus) previousFocus.focus();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    var focusable = Array.from(bg.querySelectorAll('button, input, textarea, select, [href], [tabindex]:not([tabindex="-1"])'))
      .filter(function(el) { return !el.disabled && el.offsetParent !== null; });
    if (!focusable.length) { e.preventDefault(); if (dialog) dialog.focus(); return; }
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  bg.addEventListener('mousedown', function(e) { if (e.target === bg) close(); });
  document.addEventListener('keydown', onKeydown, true);
  bg._closeAccessibleModal = close;
  setTimeout(function() {
    var target = initialFocus || bg.querySelector('input, textarea, button');
    if (target && target.focus) target.focus();
    else if (dialog) dialog.focus();
  }, 0);
  return close;
}

function closeAccessibleModal(bg) {
  if (bg && bg._closeAccessibleModal) bg._closeAccessibleModal();
  else if (bg) bg.remove();
}

function modal(html, onOk) {
  var bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}<div class="modal-btns"><button class="cancel-btn">Cancel</button><button class="ok-btn primary">Save</button></div></div>`;
  document.body.appendChild(bg);
  var firstField = bg.querySelector('input, textarea');
  makeModalAccessible(bg, firstField);
  bg.querySelector('.cancel-btn').onclick = () => closeAccessibleModal(bg);
  bg.querySelector('.ok-btn').onclick = () => { onOk(bg); closeAccessibleModal(bg); };
}

// ── Backup, export, and recovery ─────────────────────────────────────────────
function safeBackupFilename(extension) {
  var stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return 'momentum-backup-' + stamp + '.' + extension;
}

function downloadTextFile(filename, content, mimeType) {
  var blob = new Blob([content], { type: mimeType + ';charset=utf-8' });
  var url = URL.createObjectURL(blob);
  var link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
}

function exportBackupJSON() {
  var backup = {
    format: 'momentum-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    user: currentUser || localStorage.getItem('momentum_user_email') || null,
    nodes: nodes.map(function(n) { return Object.assign({}, n); })
  };
  downloadTextFile(safeBackupFilename('json'), JSON.stringify(backup, null, 2), 'application/json');
  showStatusBanner('JSON backup downloaded (' + nodes.length + ' items).', 'success');
}

function csvValue(value) {
  var text = value == null ? '' : Array.isArray(value) ? value.join(', ') : String(value);
  // Prevent spreadsheet programs from interpreting task text as a formula.
  if (/^[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportBackupCSV() {
  var fields = ['id', 'name', 'parentId', 'isSection', 'done', 'watching', 'date', 'completedDate', 'owner', 'assignedTo', 'assigneePersonId', 'sharedWith', 'order'];
  var rows = [fields.map(csvValue).join(',')];
  nodes.forEach(function(node) {
    rows.push(fields.map(function(field) { return csvValue(node[field]); }).join(','));
  });
  downloadTextFile(safeBackupFilename('csv'), '\uFEFF' + rows.join('\r\n'), 'text/csv');
  showStatusBanner('CSV export downloaded (' + nodes.length + ' items).', 'success');
}

function showDataTools() {
  var bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="dataToolsTitle">' +
    '<h3 id="dataToolsTitle">Backup and recovery</h3>' +
    '<p>JSON preserves the complete task structure and can be restored. CSV is convenient for viewing in a spreadsheet.</p>' +
    '<div style="display:grid;gap:8px;margin-top:14px;">' +
      '<button type="button" class="primary" data-backup-json style="padding:9px;cursor:pointer;">Download JSON backup</button>' +
      '<button type="button" data-backup-csv style="padding:9px;cursor:pointer;">Download CSV</button>' +
      '<button type="button" data-restore-json style="padding:9px;cursor:pointer;">Restore from JSON…</button>' +
    '</div>' +
    '<p style="margin-top:12px;">Current backup contains ' + nodes.length + ' item' + (nodes.length === 1 ? '' : 's') + '.</p>' +
    '<div class="modal-btns"><button type="button" class="cancel-btn">Close</button></div>' +
  '</div>';
  document.body.appendChild(bg);
  var firstAction = bg.querySelector('[data-backup-json]');
  makeModalAccessible(bg, firstAction);
  bg.querySelector('[data-backup-json]').onclick = function() { exportBackupJSON(); closeAccessibleModal(bg); };
  bg.querySelector('[data-backup-csv]').onclick = function() { exportBackupCSV(); closeAccessibleModal(bg); };
  bg.querySelector('[data-restore-json]').onclick = function() { closeAccessibleModal(bg); chooseBackupFile(); };
  bg.querySelector('.cancel-btn').onclick = function() { closeAccessibleModal(bg); };
}

function chooseBackupFile() {
  var input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = function() {
    var file = input.files && input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      showStatusBanner('That backup is larger than 5 MB and was not opened.', 'error');
      return;
    }
    var reader = new FileReader();
    reader.onload = function() {
      try { previewBackupRestore(JSON.parse(String(reader.result || ''))); }
      catch(e) { showStatusBanner('That file is not a valid Momentum JSON backup.', 'error'); }
    };
    reader.onerror = function() { showStatusBanner('Momentum could not read that backup file.', 'error'); };
    reader.readAsText(file);
  };
  input.click();
}

function validateBackup(data) {
  return MomentumCore.validateBackup(data, currentUser);
}

function previewBackupRestore(data) {
  var restored;
  try { restored = validateBackup(data); }
  catch(e) {
    showStatusBanner('This backup cannot be restored: ' + e.message + '.', 'error');
    return;
  }
  var existingIds = {};
  nodes.forEach(function(n) { existingIds[n.id] = true; });
  var replacements = restored.filter(function(n) { return existingIds[n.id]; }).length;
  var additions = restored.length - replacements;
  var bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="restoreTitle">' +
    '<h3 id="restoreTitle">Restore Momentum backup?</h3>' +
    '<p>This will add ' + additions + ' item' + (additions === 1 ? '' : 's') + ' and update ' + replacements +
      ' matching item' + (replacements === 1 ? '' : 's') + '. Items absent from the backup will not be deleted.</p>' +
    '<p>The restored changes will sync to your account.</p>' +
    '<div class="modal-btns"><button type="button" class="cancel-btn">Cancel</button><button type="button" class="ok-btn primary">Restore</button></div>' +
  '</div>';
  document.body.appendChild(bg);
  var cancelBtn = bg.querySelector('.cancel-btn');
  makeModalAccessible(bg, cancelBtn);
  cancelBtn.onclick = function() { closeAccessibleModal(bg); };
  bg.querySelector('.ok-btn').onclick = function() { closeAccessibleModal(bg); restoreBackupNodes(restored); };
}

function restoreBackupNodes(restored) {
  pushUndo();
  var byId = {};
  nodes.forEach(function(n) { byId[n.id] = n; });
  restored.forEach(function(node) {
    var current = byId[node.id];
    if (current) Object.assign(current, node);
    else { nodes.push(node); byId[node.id] = node; }
    scheduleSave(byId[node.id]);
  });
  render();
  showStatusBanner('Restoring ' + restored.length + ' items…', 'success');
  flushBatch(true);
}

function showShare(id) {
  var n = nodes.find(x => x.id === id); if (!n) return;
  modal(`<h3>Share "${esc(n.name)}"</h3>
    <p>Sharing gives access to all children too. Comma-separated emails.</p>
    <label>Share with</label>
    <textarea id="mEmails">${esc(n.sharedWith || '')}</textarea>`, bg => {
    pushUndo();
    n.sharedWith = bg.querySelector('#mEmails').value.trim(); scheduleSave(n); render();
  });
}

function showAssign(id) {
  var n = nodes.find(function(x) { return x.id === id; }); if (!n) return;
  openPeopleChooser({
    title: 'Assign "' + n.name + '"',
    selected: n.assigneePersonId || n.assignedTo || null,
    onConfirm: function(email) { applyAssignment(n, email); }
  });
}

function collapseAll() {
  var anyOpen = nodes.some(n => children(n.id).length && !collapsed[n.id]);
  nodes.forEach(n => { if (children(n.id).length) collapsed[n.id] = anyOpen; });
  saveCollapsed(); render(true);
}

// ── Bulk actions (multi-select) ───────────────────────────────────────────────
function bulkAssign() {
  if (!selectedIds.size) return;
  var ids = [...selectedIds];
  openPeopleChooser({
    title: 'Assign ' + ids.length + ' item' + (ids.length > 1 ? 's' : '') + ' to…',
    onConfirm: function(email) {
      pushUndo();
      ids.forEach(function(id) {
        var n = nodes.find(function(x) { return x.id === id; });
        if (!n || !canEdit(n)) return;
        if (!applyAssignmentFields(n, email)) return;
        scheduleSave(n);
      });
      clearSelection();
      render();
    }
  });
}

// ── People chooser (single reusable searchable assignee picker) ───────────────
var ADD_NEW_SENTINEL = '__add_new__';

function openPeopleChooser(opts) {
  opts = opts || {};
  var selected = opts.selected || null; // person ID or legacy email
  var query = '';
  var hi = selected; // highlighted email (''/null = no assignee), or ADD_NEW_SENTINEL

  var overlay = document.createElement('div');
  overlay.className = 'people-chooser-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.3);display:flex;align-items:center;justify-content:center;z-index:1000;';
  overlay.innerHTML =
    '<div style="background:var(--bg);border-radius:12px;border:0.5px solid var(--border2);width:360px;max-height:70vh;display:flex;flex-direction:column;box-shadow:0 4px 24px rgba(0,0,0,0.15);">' +
      '<div style="padding:14px 16px 10px;font-size:13px;font-weight:500;">' + esc(opts.title || 'Assign to…') + '</div>' +
      '<div style="padding:0 12px 6px;"><input id="pcSearch" type="text" placeholder="Search people…" autocomplete="off" spellcheck="false" style="width:100%;padding:7px 10px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);font-size:12px;box-sizing:border-box;"></div>' +
      '<div id="pcList" style="overflow-y:auto;flex:1;padding:4px 0;min-height:80px;"></div>' +
      '<div style="padding:10px 16px;border-top:0.5px solid var(--border);display:flex;justify-content:flex-end;gap:8px;">' +
        '<button id="pcCancel" style="padding:6px 14px;font-size:12px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);cursor:pointer;">Cancel</button>' +
        '<button id="pcOk" style="padding:6px 14px;font-size:12px;border:none;border-radius:6px;background:var(--accent);color:var(--bg);cursor:pointer;font-weight:500;">Assign</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(overlay);

  function filtered() {
    var users = getSortedAssignees();
    if (!query) return users;
    var q = query.toLowerCase();
    return users.filter(function(u) {
      var email = String(u.email || '').toLowerCase();
      var name = (u.name || '').toLowerCase();
      return email.indexOf(q) > -1 || name.indexOf(q) > -1;
    });
  }

  function buildList() {
    var users = filtered();
    var html = '<div class="pc-row" data-email="" style="padding:6px 16px;cursor:pointer;font-size:13px;color:var(--text3);' +
      (hi === null ? 'background:var(--accent);color:var(--bg);' : '') + '">No assignee</div>';
    users.forEach(function(u) {
      var email = u.email || '';
      var key = u.key;
      var name = u.name;
      var isHi = (hi || '').toLowerCase() === key.toLowerCase();
      var isMe = email.toLowerCase() === (currentUser || '').toLowerCase();
      var star = MomentumCore.favouriteCount(assigneeFavourites[key.toLowerCase()] || assigneeFavourites[email.toLowerCase()]) > 0 ? '★ ' : '';
      var bg = isHi ? 'background:var(--accent);color:var(--bg);' : '';
      var dim = isHi ? 'color:rgba(255,255,255,0.6);' : 'color:var(--text3);';
      html += '<div class="pc-row" data-email="' + esc(key) + '" style="padding:6px 16px;cursor:pointer;font-size:13px;' + bg + '">' +
        '<span style="font-size:9px;color:' + (isHi ? 'var(--bg)' : 'var(--accent)') + ';">' + star + '</span>' +
        esc(name) + (isMe ? ' <span style="font-size:10px;opacity:0.5">(me)</span>' : '') +
        ' <span style="font-size:10px;' + dim + '">' + esc(email || 'email not linked') + '</span>' +
        (!email && u.personId ? ' <button type="button" class="pc-link-email" data-person="' + esc(key) + '">Add email</button>' : '') + '</div>';
    });
    html += '<div class="pc-new" style="padding:6px 16px;cursor:pointer;font-size:13px;color:var(--accent);' +
      (hi === ADD_NEW_SENTINEL ? 'background:var(--accent);color:var(--bg);' : '') +
      'border-top:0.5px solid var(--border);margin-top:4px;">+ Add new person</div>';
    return html;
  }

  function renderList() {
    var list = document.getElementById('pcList');
    if (list) list.innerHTML = buildList();
    overlay.querySelectorAll('.pc-row').forEach(function(row) {
      row.onclick = function() {
        hi = row.dataset.email || null;
        renderList();
      };
    });
    overlay.querySelectorAll('.pc-link-email').forEach(function(button) {
      button.onclick = function(e) {
        e.stopPropagation();
        var person = teamMembers.find(function(m) { return m.personId === button.dataset.person; });
        if (person) showAddMemberForm(overlay, function(saved) {
          updateLinkedPerson(saved);
          renderList();
        }, person);
      };
    });
    var newBtn = overlay.querySelector('.pc-new');
    if (newBtn) newBtn.onclick = function() {
      showAddMemberForm(overlay, function(person) {
        teamMembers.push(person);
        hi = assigneeKey(person);
        renderList();
      });
    };
    var hiEl = hi === null ? overlay.querySelector('[data-email=""]') :
      (hi === ADD_NEW_SENTINEL ? overlay.querySelector('.pc-new') : (hi ? overlay.querySelector('[data-email="' + hi + '"]') : null));
    if (hiEl) hiEl.scrollIntoView({ block: 'nearest' });
  }

  renderList();
  var search = overlay.querySelector('#pcSearch');
  if (search) search.focus();

  function confirm() {
    cleanup();
    if (hi) recordFavourite('assignee', hi.toLowerCase());
    if (opts.onConfirm) opts.onConfirm(hi);
  }
  function cleanup() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  }

  var onKey = function(e) {
    if (e.key === 'Escape') { e.preventDefault(); cleanup(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (hi === ADD_NEW_SENTINEL) { var nb = overlay.querySelector('.pc-new'); if (nb) nb.click(); return; }
      confirm();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      var items = ['']; // '' = no assignee
      filtered().forEach(function(u) { items.push(u.key); });
      items.push(ADD_NEW_SENTINEL);
      var idx = items.indexOf(hi === null ? '' : hi);
      var next = e.key === 'ArrowDown' ? Math.min(items.length - 1, idx + 1) : Math.max(0, idx - 1);
      hi = items[next] === '' ? null : items[next];
      renderList();
    }
  };

  if (search) {
    // Only filter on typing. Arrow/Enter/Escape are handled by the single
    // document-level keydown listener below — a second listener here would fire
    // twice per keypress (search + document bubble) and skip one item per press.
    search.addEventListener('input', function(e) { query = e.target.value; renderList(); });
  }
  overlay.querySelector('#pcCancel').onclick = cleanup;
  overlay.querySelector('#pcOk').onclick = confirm;
  overlay.addEventListener('click', function(e) { if (e.target === overlay) cleanup(); });
  setTimeout(function() { document.addEventListener('keydown', onKey); }, 100);
}

function bulkShare() {
  if (!selectedIds.size) return;
  var ids = [...selectedIds];
  // Collect existing sharedWith union
  var existing = new Set();
  ids.forEach(function(id) {
    var n = nodes.find(function(x){ return x.id===id; });
    if (n && n.sharedWith) n.sharedWith.split(',').forEach(function(e){ if(e.trim()) existing.add(e.trim()); });
  });

  modal('<h3>Share ' + ids.length + ' item' + (ids.length>1?'s':'') + '</h3>' +
    '<p>Comma-separated emails. These will be added to each selected item.</p>' +
    '<label>Share with</label>' +
    '<textarea id="mEmails">' + esc([...existing].join(', ')) + '</textarea>', function(bg) {
    var emails = bg.querySelector('#mEmails').value.trim();
    pushUndo();
    ids.forEach(function(id) {
      var n = nodes.find(function(x){ return x.id===id; });
      if (!n || !isOwner(n)) return;
      var merged = [...new Set((n.sharedWith||'').split(',').concat(emails.split(',')).map(function(s){return s.trim();}).filter(Boolean))].join(',');
      n.sharedWith = merged;
      scheduleSave(n);
    });
    clearSelection();
    render();
  });
}

function bulkMove() {
  if (!selectedIds.size) return;
  var ids = [...selectedIds];

  // Minimal section-only picker
  var overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.3);display:flex;align-items:center;justify-content:center;z-index:1000;';

  var pickerExpanded = {};
  var hiSection = null;

  function getVisibleSecs() {
    var result = [];
    function walk(parentId, depth) {
      var ch = nodes.filter(function(n){ return n.parentId===(parentId||null) && n.isSection && n.name && n.name.trim(); });
      ch.sort(function(a,b){ return a.name.localeCompare(b.name); });
      ch.forEach(function(n){
        result.push({ node:n, depth:depth });
        if (pickerExpanded[n.id]) walk(n.id, depth+1);
      });
    }
    walk(null, 0);
    return result;
  }

  function buildSecList() {
    var visible = getVisibleSecs();
    if (!visible.length) return '<div style="padding:16px;font-size:12px;color:var(--text3);">No sections found.</div>';
    return visible.map(function(item) {
      var n = item.node;
      var hasChildren = nodes.some(function(c){ return c.parentId===n.id && c.isSection; });
      var isHi = n.id === hiSection;
      var arrow = hasChildren ? (pickerExpanded[n.id] ? '▼ ' : '▶ ') : '· ';
      return '<div class="bsec-row" data-id="' + n.id + '" style="padding:6px 12px 6px ' + (8+item.depth*16) + 'px;cursor:pointer;font-size:13px;' +
        (isHi ? 'background:var(--accent);color:var(--bg);' : '') + '">' +
        '<span style="font-size:9px;opacity:0.5;">' + arrow + '</span>' + esc(n.name) + '</div>';
    }).join('');
  }

  overlay.innerHTML =
    '<div style="background:var(--bg);border-radius:12px;border:0.5px solid var(--border2);width:320px;max-height:60vh;display:flex;flex-direction:column;box-shadow:0 4px 24px rgba(0,0,0,0.15);">' +
      '<div style="padding:14px 16px 10px;font-size:13px;font-weight:500;border-bottom:0.5px solid var(--border);">Move ' + ids.length + ' item' + (ids.length>1?'s':'') + ' to section…</div>' +
      '<div id="bsecList" style="overflow-y:auto;flex:1;padding:4px 0;"></div>' +
      '<div style="padding:10px 16px;border-top:0.5px solid var(--border);display:flex;justify-content:flex-end;gap:8px;">' +
        '<button id="bsecCancel" style="padding:6px 14px;font-size:12px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);cursor:pointer;">Cancel</button>' +
        '<button id="bsecOk" style="padding:6px 14px;font-size:12px;border:none;border-radius:6px;background:var(--accent);color:var(--bg);cursor:pointer;font-weight:500;">Move here</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(overlay);

  function renderSecList() {
    var list = document.getElementById('bsecList');
    if (list) list.innerHTML = buildSecList();
    overlay.querySelectorAll('.bsec-row').forEach(function(row) {
      row.onclick = function() {
        var id = row.dataset.id;
        var hasChildren = nodes.some(function(c){ return c.parentId===id && c.isSection; });
        if (hasChildren) { pickerExpanded[id] = !pickerExpanded[id]; }
        hiSection = id;
        renderSecList();
      };
    });
    var hiEl = hiSection ? overlay.querySelector('[data-id="'+hiSection+'"]') : null;
    if (hiEl) hiEl.scrollIntoView({ block: 'nearest' });
  }
  renderSecList();

  function applyBulkMove(sectionId) {
    pushUndo();
    ids.forEach(function(id) {
      var n = nodes.find(function(x){ return x.id===id; });
      if (!n || !canEdit(n)) return;
      n.parentId = sectionId;
      if (!n.date) n.date = localDateTime();
      collapsed[sectionId] = false;
      scheduleSave(n);
    });
    saveCollapsed();
    overlay.remove();
    document.removeEventListener('keydown', kh);
    clearSelection();
    render();
  }

  overlay.querySelector('#bsecCancel').onclick = function() { overlay.remove(); document.removeEventListener('keydown', kh); };
  overlay.querySelector('#bsecOk').onclick = function() { if (hiSection) applyBulkMove(hiSection); };
  overlay.addEventListener('click', function(e) { if (e.target===overlay) { overlay.remove(); document.removeEventListener('keydown', kh); } });

  var kh = function(e) {
    var visible = getVisibleSecs();
    var secIds = visible.map(function(x){ return x.node.id; });
    var idx = secIds.indexOf(hiSection);
    if (e.key === 'ArrowDown') { e.preventDefault(); if(idx<secIds.length-1) hiSection=secIds[idx+1]; renderSecList(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if(idx>0) hiSection=secIds[idx-1]; renderSecList(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); if(hiSection && nodes.some(function(c){return c.parentId===hiSection&&c.isSection;})) { pickerExpanded[hiSection]=true; renderSecList(); } }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if(hiSection && pickerExpanded[hiSection]) { delete pickerExpanded[hiSection]; renderSecList(); } }
    else if (e.key === 'Enter') { e.preventDefault(); if(hiSection) applyBulkMove(hiSection); }
    else if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', kh); }
  };
  setTimeout(function(){ document.addEventListener('keydown', kh); }, 100);
}


// ── Drag and Drop (mouse-based, works in Apps Script iframe) ─────────────────
var dragId = null;
var dragOverId = null;
var dropMode = null;
var selectedIds = new Set();
var lastSelectedId = null; // anchor for shift-click / shift-tap range selection
var isDragging = false;
var dragGhost = null;
var opGeneration = 0; // incremented on undo to cancel in-flight ops
var selectionMode = false; // true when mobile selection mode is active
var zoomedId = null; // node currently zoomed into
var lastPickedSection = undefined; // undefined=never picked, null=explicit "No project", else section id
var teamMembers = []; // cached from sheet: [{email, name}]
var lastPickedAssignee = null; // last used person ID, or legacy email
var sectionFavourites = JSON.parse(localStorage.getItem('momentum_sec_favs') || '{}');
var assigneeFavourites = JSON.parse(localStorage.getItem('momentum_asg_favs') || '{}');
var navHistory = []; // stack of {tab, zoomedId} states
var navIgnoreNext = false; // prevent history push on back navigation // hide completed tasks
var hideDone = localStorage.getItem('momentum_hide_done') === 'true';
var showWatchedToday = localStorage.getItem('momentum_show_watched_today') === 'true';
var showWatchedAll = localStorage.getItem('momentum_show_watched_all') !== 'false';
var navHistory = []; // stack of {tab, zoomedId} states
var navIgnoreNext = false; // prevent history push on back navigation // hide completed tasks
var dragStartY = 0;
var dragStartX = 0;

// ── Search ────────────────────────────────────────────────────────────────────
var searchQuery = '';
var searchResultIds = [];
var searchActiveIdx = -1;
var searchOpen = false;

// ── Section Icons (Lucide SVG) ────────────────────────────────────────────────
var ICON_FORMAT_VERSION = 'lucide-v1'; // bump this to force-clear icon cache
var sectionIcons = (function() {
  // Force-clear if stored format is old (emoji era)
  if (localStorage.getItem('momentum_icon_fmt') !== ICON_FORMAT_VERSION) {
    localStorage.removeItem('momentum_icons');
    localStorage.setItem('momentum_icon_fmt', ICON_FORMAT_VERSION);
    return {};
  }
  return JSON.parse(localStorage.getItem('momentum_icons') || '{}');
})();

// Lucide icon SVG paths — name → [paths array, category, search tags]
// Format: [svgInnerHTML, category, tags]
var LUCIDE_ICONS = {
  // ── General ───────────────────────────────────────────────────────────────
  'folder':         ['<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>', 'general', 'folder files project'],
  'folder-open':    ['<path d="M6 14l1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2"/>', 'general', 'folder open files'],
  'inbox':          ['<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v3a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>', 'general', 'inbox mail tray'],
  'archive':        ['<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>', 'general', 'archive storage box'],
  'bookmark':       ['<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>', 'general', 'bookmark save'],
  'tag':            ['<path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/>', 'general', 'tag label'],
  'layers':         ['<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>', 'general', 'layers stack'],
  'grid':           ['<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>', 'general', 'grid dashboard layout'],
  'list':           ['<line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/>', 'general', 'list tasks todo'],
  'clipboard':      ['<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>', 'general', 'clipboard notes tasks'],
  'check-square':   ['<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>', 'general', 'checklist done complete'],
  'star':           ['<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>', 'general', 'star favourite priority'],
  'flag':           ['<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>', 'general', 'flag milestone goal'],
  'target':         ['<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>', 'general', 'target goal aim focus'],
  'compass':        ['<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>', 'general', 'compass navigate direction'],
  'home':           ['<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>', 'general', 'home personal life'],
  'box':            ['<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/>', 'general', 'box package product'],
  'map':            ['<polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" x2="9" y1="3" y2="18"/><line x1="15" x2="15" y1="6" y2="21"/>', 'general', 'map location geography'],
  'layout':         ['<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><line x1="3" x2="21" y1="9" y2="9"/><line x1="9" x2="9" y1="21" y2="9"/>', 'general', 'layout dashboard structure'],

  // ── Work & Planning ───────────────────────────────────────────────────────
  'briefcase':      ['<rect width="20" height="14" x="2" y="7" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>', 'work', 'work business job client'],
  'calendar':       ['<rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/>', 'work', 'calendar schedule planning date'],
  'clock':          ['<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>', 'work', 'clock time schedule deadline'],
  'trending-up':    ['<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>', 'work', 'growth trend increase kpi metrics'],
  'bar-chart':      ['<line x1="12" x2="12" y1="20" y2="10"/><line x1="18" x2="18" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="16"/>', 'work', 'chart analytics data reporting'],
  'bar-chart-2':    ['<line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/>', 'work', 'bar chart stats metrics'],
  'pie-chart':      ['<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>', 'work', 'pie chart analytics data'],
  'activity':       ['<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>', 'work', 'activity monitor health metrics'],
  'users':          ['<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>', 'work', 'team people users hr'],
  'user':           ['<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>', 'work', 'user person profile'],
  'award':          ['<circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/>', 'work', 'award achievement win success'],
  'zap':            ['<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>', 'work', 'urgent fast quick priority now'],
  'alert-circle':   ['<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>', 'work', 'alert warning urgent issue'],
  'bell':           ['<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>', 'work', 'notifications alerts bell'],
  'dollar-sign':    ['<line x1="12" x2="12" y1="1" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>', 'work', 'finance budget money revenue sales'],
  'credit-card':    ['<rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/>', 'work', 'payment finance billing'],
  'shopping-cart':  ['<circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/>', 'work', 'ecommerce shop sales retail'],
  'mail':           ['<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>', 'work', 'email mail communication outreach'],
  'message-square': ['<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>', 'work', 'chat message support feedback'],
  'phone':          ['<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.15 13a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 3 2.18h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L7.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 21 16.92z"/>', 'work', 'phone call contact'],
  'send':           ['<line x1="22" x2="11" y1="2" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>', 'work', 'send outreach campaign'],
  'globe':          ['<circle cx="12" cy="12" r="10"/><line x1="2" x2="22" y1="12" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>', 'work', 'global international web world'],
  'presentation':   ['<path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/>', 'work', 'presentation slides deck'],

  // ── Tech & Engineering ────────────────────────────────────────────────────
  'code':           ['<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>', 'tech', 'code software development programming'],
  'code-2':         ['<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>', 'tech', 'code dev programming'],
  'terminal':       ['<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>', 'tech', 'terminal cli command shell'],
  'cpu':            ['<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>', 'tech', 'cpu processor hardware chip'],
  'server':         ['<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>', 'tech', 'server infrastructure backend cloud'],
  'database':       ['<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>', 'tech', 'database sql data storage'],
  'hard-drive':     ['<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>', 'tech', 'storage disk hardware drive'],
  'cloud':          ['<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>', 'tech', 'cloud hosting infrastructure aws azure'],
  'cloud-upload':   ['<polyline points="16 16 12 12 8 16"/><line x1="12" x2="12" y1="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/>', 'tech', 'deploy upload cloud devops'],
  'git-branch':     ['<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>', 'tech', 'git branch version control'],
  'git-merge':      ['<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>', 'tech', 'git merge pull request'],
  'git-commit':     ['<circle cx="12" cy="12" r="4"/><line x1="1.05" x2="7" y1="12" y2="12"/><line x1="17.01" x2="22.96" y1="12" y2="12"/>', 'tech', 'git commit version release'],
  'github':         ['<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>', 'tech', 'github code repository'],
  'monitor':        ['<rect width="20" height="14" x="2" y="3" rx="2" ry="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>', 'tech', 'monitor screen display frontend'],
  'smartphone':     ['<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><line x1="12" x2="12.01" y1="18" y2="18"/>', 'tech', 'mobile app smartphone ios android'],
  'wifi':           ['<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" x2="12.01" y1="20" y2="20"/>', 'tech', 'wifi network connectivity'],
  'bluetooth':      ['<polyline points="6.5 6.5 17.5 17.5 12 23 12 1 17.5 6.5 6.5 17.5"/>', 'tech', 'bluetooth wireless'],
  'lock':           ['<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>', 'tech', 'security lock auth compliance'],
  'shield':         ['<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>', 'tech', 'security shield protection privacy'],
  'key':            ['<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>', 'tech', 'key auth password access'],
  'eye':            ['<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>', 'tech', 'monitor visibility observe'],
  'bug':            ['<rect width="8" height="14" x="8" y="6" rx="4"/><path d="m19 7-3 2"/><path d="m5 7 3 2"/><path d="m19 19-3-2"/><path d="m5 19 3-2"/><path d="M20 13h-4"/><path d="M4 13h4"/><path d="m10 4 1 2"/><path d="m14 4-1 2"/>', 'tech', 'bug fix debugging qa testing'],
  'wrench':         ['<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>', 'tech', 'fix tool maintenance engineering'],
  'settings':       ['<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>', 'tech', 'settings config system ops'],
  'sliders':        ['<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="6" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="4" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="8" y2="3"/><line x1="1" x2="7" y1="14" y2="14"/><line x1="9" x2="15" y1="12" y2="12"/><line x1="17" x2="23" y1="16" y2="16"/>', 'tech', 'config controls settings'],
  'tool':           ['<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>', 'tech', 'tool build engineering dev'],
  'package':        ['<line x1="16.5" x2="7.5" y1="9.4" y2="4.21"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/>', 'tech', 'package deploy release product'],
  'upload':         ['<polyline points="16 16 12 12 8 16"/><line x1="12" x2="12" y1="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/>', 'tech', 'deploy ship upload release'],
  'download':       ['<polyline points="8 17 12 21 16 17"/><line x1="12" x2="12" y1="12" y2="21"/><path d="M20.88 18.09A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.29"/>', 'tech', 'download install pull'],
  'refresh-cw':     ['<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>', 'tech', 'refresh sync update cycle'],
  'link':           ['<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>', 'tech', 'link url integration api'],
  'api':            ['<path d="M18 20V6a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v14"/><path d="M2 20h20"/><path d="M14 12v.01"/>', 'tech', 'api endpoint integration'],
  'zap-off':        ['<polyline points="12.41 6.75 13 2 10.57 4.92"/><polyline points="18.57 12.91 21 10 15.66 10"/><polyline points="8 8 3 14 12 14 11 22 16 16"/><line x1="2" x2="22" y1="2" y2="22"/>', 'tech', 'disabled off error'],
  'network':        ['<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>', 'tech', 'network infrastructure topology'],
  'workflow':       ['<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>', 'tech', 'workflow automation process pipeline'],

  // ── Design & Creative ─────────────────────────────────────────────────────
  'pen-tool':       ['<path d="m12 19 7-7 3 3-7 7-3-3z"/><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"/><path d="m2 2 7.586 7.586"/><circle cx="11" cy="11" r="2"/>', 'design', 'design illustration vector'],
  'figma':          ['<path d="M5 5.5A3.5 3.5 0 0 1 8.5 2H12v7H8.5A3.5 3.5 0 0 1 5 5.5z"/><path d="M12 2h3.5a3.5 3.5 0 1 1 0 7H12V2z"/><path d="M12 12.5a3.5 3.5 0 1 1 7 0 3.5 3.5 0 1 1-7 0z"/><path d="M5 19.5A3.5 3.5 0 0 1 8.5 16H12v3.5a3.5 3.5 0 1 1-7 0z"/><path d="M5 12.5A3.5 3.5 0 0 1 8.5 9H12v7H8.5A3.5 3.5 0 0 1 5 12.5z"/>', 'design', 'figma design ui ux'],
  'image':          ['<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>', 'design', 'image photo media visual'],
  'film':           ['<rect width="20" height="20" x="2" y="2" rx="2.18" ry="2.18"/><line x1="7" x2="7" y1="2" y2="22"/><line x1="17" x2="17" y1="2" y2="22"/><line x1="2" x2="22" y1="12" y2="12"/><line x1="2" x2="7" y1="7" y2="7"/><line x1="2" x2="7" y1="17" y2="17"/><line x1="17" x2="22" y1="17" y2="17"/><line x1="17" x2="22" y1="7" y2="7"/>', 'design', 'video film media content'],
  'music':          ['<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>', 'design', 'music audio media'],
  'type':           ['<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" x2="15" y1="20" y2="20"/><line x1="12" x2="12" y1="4" y2="20"/>', 'design', 'typography font text content'],
  'layout-template':['<rect width="18" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/>', 'design', 'template layout ui design'],
  'framer':         ['<path d="M5 16V9h14V2H5l14 7v7H5l14 7H5v-7z"/>', 'design', 'framer motion animation'],
  'smile':          ['<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" x2="9.01" y1="9" y2="9"/><line x1="15" x2="15.01" y1="9" y2="9"/>', 'design', 'ux user experience'],

  // ── Science & Research ────────────────────────────────────────────────────
  'flask':          ['<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>', 'science', 'experiment research testing lab'],
  'microscope':     ['<path d="M6 18h8"/><path d="M3 22h18"/><path d="M14 22a7 7 0 1 0 0-14h-1"/><path d="M9 14h2"/><path d="M9 12a2 2 0 0 1-2-2V6h6v4a2 2 0 0 1-2 2Z"/><path d="M12 6V3a1 1 0 0 0-1-1H9a1 1 0 0 0-1 1v3"/>', 'science', 'research analysis science lab'],
  'atom':           ['<circle cx="12" cy="12" r="1"/><path d="M20.2 20.2c2.04-2.03.02-7.36-4.5-11.9-4.54-4.52-9.87-6.54-11.9-4.5-2.04 2.03-.02 7.36 4.5 11.9 4.54 4.52 9.87 6.54 11.9 4.5Z"/><path d="M15.7 15.7c4.52-4.54 6.54-9.87 4.5-11.9-2.03-2.04-7.36-.02-11.9 4.5-4.52 4.54-6.54 9.87-4.5 11.9 2.03 2.04 7.36.02 11.9-4.5Z"/>', 'science', 'science research atom physics'],
  'brain':          ['<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.967 17.484A4 4 0 0 1 18 18"/>', 'science', 'ai ml intelligence research'],
  'test-tube':      ['<path d="M14.5 2 20 7.5l-7.5 7.5-5.5-5.5L14.5 2Z"/><path d="m14.5 2-.5 14a2 2 0 0 1-4 0L9.5 2"/><path d="M3 22h18"/>', 'science', 'test experiment qa'],
  'binary':         ['<rect x="14" y="14" width="4" height="6" rx="2"/><rect x="6" y="4" width="4" height="6" rx="2"/><path d="M6 20h4"/><path d="M14 10h4"/><path d="M6 14h2v6"/><path d="M14 4h2v6"/>', 'science', 'binary code data technical'],

  // ── People & Life ─────────────────────────────────────────────────────────
  'heart':          ['<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>', 'life', 'health wellness care love'],
  'activity':       ['<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>', 'life', 'health fitness activity monitor'],
  'sun':            ['<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>', 'life', 'today morning daily routine'],
  'moon':           ['<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>', 'life', 'night evening personal'],
  'coffee':         ['<path d="M17 8h1a4 4 0 1 1 0 8h-1"/><path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"/><line x1="6" x2="6" y1="2" y2="4"/><line x1="10" x2="10" y1="2" y2="4"/><line x1="14" x2="14" y1="2" y2="4"/>', 'life', 'coffee break morning routine'],
  'book':           ['<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>', 'life', 'book learning reading education'],
  'graduation-cap': ['<path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/>', 'life', 'education training learning study'],
  'plane':          ['<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>', 'life', 'travel international trip'],
  'map-pin':        ['<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>', 'life', 'location place travel office'],
  'gift':           ['<polyline points="20 12 20 22 4 22 4 12"/><rect width="20" height="5" x="2" y="7" rx="1"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/>', 'life', 'gift event celebration'],
  'party-popper':   ['<path d="M5.8 11.3 2 22l10.7-3.79"/><path d="M4 3h.01"/><path d="M22 8h.01"/><path d="M15 2h.01"/><path d="M22 20h.01"/><path d="m22 2-2.24.75a2.9 2.9 0 0 0-1.96 3.12v0c.1.86-.57 1.63-1.45 1.63h-.38c-.86 0-1.6.6-1.76 1.44L14 10"/><path d="m22 13-.82-.33c-.86-.34-1.82.2-1.98 1.11v0c-.11.7-.72 1.22-1.43 1.22H17"/><path d="m11 2 .33.82c.34.86-.2 1.82-1.11 1.98v0C9.52 4.9 9 5.52 9 6.23V7"/><path d="M11 13c1.93 1.93 2.83 4.17 2 5-.83.83-3.07-.07-5-2-1.93-1.93-2.83-4.17-2-5 .83-.83 3.07.07 5 2Z"/>', 'life', 'celebrate event milestone party'],
  'dumbbell':       ['<path d="M14.4 14.4 9.6 9.6"/><path d="M18.657 21.485a2 2 0 1 1-2.829-2.828l-1.767 1.768a2 2 0 1 1-2.829-2.829l6.364-6.364a2 2 0 1 1 2.829 2.829l-1.768 1.767a2 2 0 1 1 2.828 2.829z"/><path d="m21.5 21.5-1.4-1.4"/><path d="M3.9 3.9 2.5 2.5"/><path d="M6.404 12.768a2 2 0 1 1-2.829-2.829l1.768-1.767a2 2 0 1 1-2.828-2.829l2.828-2.828a2 2 0 1 1 2.829 2.828l1.767-1.768a2 2 0 1 1 2.829 2.829z"/>', 'life', 'fitness health exercise gym'],

  // ── Operations & Infrastructure ───────────────────────────────────────────
  'truck':          ['<path d="M5 17H3a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11v12H5z"/><rect width="5" height="7" x="14" y="10" rx="1"/><circle cx="7.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>', 'ops', 'delivery logistics operations'],
  'factory':        ['<path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M17 18h1"/><path d="M12 18h1"/><path d="M7 18h1"/>', 'ops', 'manufacturing production factory ops'],
  'building':       ['<rect width="16" height="20" x="4" y="2" rx="2" ry="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/>', 'ops', 'office building company org'],
  'navigation':     ['<polygon points="3 11 22 2 13 21 11 13 3 11"/>', 'ops', 'navigation direction roadmap'],
  'clipboard-list': ['<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><line x1="12" x2="16" y1="11" y2="11"/><line x1="12" x2="16" y1="16" y2="16"/><line x1="8" x2="8.01" y1="11" y2="11"/><line x1="8" x2="8.01" y1="16" y2="16"/>', 'ops', 'checklist process operations tasks'],
  'repeat':         ['<path d="m17 2 4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>', 'ops', 'repeat cycle process automation'],
  'shuffle':        ['<path d="M16 3h5v5"/><path d="m21 3-7.536 7.536"/><path d="M3 21l7.536-7.536"/><path d="M21 21h-5v-5"/><path d="m3 3 18 18"/>', 'ops', 'shuffle random variation'],
  'life-buoy':      ['<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="4.93" x2="7.76" y1="4.93" y2="7.76"/><line x1="16.24" x2="19.07" y1="16.24" y2="19.07"/><line x1="4.93" x2="7.76" y1="19.07" y2="16.24"/><line x1="16.24" x2="19.07" y1="7.76" y2="4.93"/>', 'ops', 'support help customer success'],
  'headphones':     ['<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>', 'ops', 'support customer service helpdesk'],
  'clipboard-check':['<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>', 'ops', 'done approved complete review'],
  'scan':           ['<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" x2="7" y1="12" y2="12.01"/><path d="M11 12h4"/><line x1="17" x2="17" y1="12" y2="12.01"/>', 'ops', 'scan review audit compliance'],

  // ── Data & Analytics ──────────────────────────────────────────────────────
  'table':          ['<path d="M9 3H5a2 2 0 0 0-2 2v4m6-6h10a2 2 0 0 1 2 2v4M9 3v18m0 0h10a2 2 0 0 0 2-2V9M9 21H5a2 2 0 0 1-2-2V9m0 0h18"/>', 'data', 'table data spreadsheet sql'],
  'sigma':          ['<path d="M18 7V4H6l6 8-6 8h12v-3"/>', 'data', 'math formula aggregate data'],
  'function-square':['<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><path d="M9 17c2 0 2.8-1 2.8-2.8V10c0-2 1-3.3 3.2-3"/><path d="M9 11.2h5.7"/>', 'data', 'function formula code math'],
  'line-chart':     ['<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>', 'data', 'trend chart data analytics metrics'],
  'search':         ['<circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>', 'data', 'search find research discover'],
  'filter':         ['<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>', 'data', 'filter sort data analytics'],
};

var ICON_CATEGORIES = [
  {id: 'all',    label: 'All'},
  {id: 'general',label: 'General'},
  {id: 'work',   label: 'Work'},
  {id: 'tech',   label: 'Tech'},
  {id: 'design', label: 'Design'},
  {id: 'science',label: 'Science'},
  {id: 'data',   label: 'Data'},
  {id: 'ops',    label: 'Ops'},
  {id: 'life',   label: 'Life'},
];

function lucideSVG(paths) {
  return '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' + paths + '</svg>';
}

function suggestIcon(name) {
  if (!name) return 'folder';
  var lower = name.toLowerCase();
  var best = 'folder', bestScore = 0;
  Object.keys(LUCIDE_ICONS).forEach(function(key) {
    var tags = LUCIDE_ICONS[key][2];
    var score = 0;
    tags.split(' ').forEach(function(tag) {
      if (lower.includes(tag)) score += tag.length;
    });
    if (score > bestScore) { bestScore = score; best = key; }
  });
  return best;
}

function getSectionIcon(nodeId, name) {
  return sectionIcons[nodeId] || suggestIcon(name);
}

function setSectionIcon(nodeId, iconKey) {
  sectionIcons[nodeId] = iconKey;
  localStorage.setItem('momentum_icons', JSON.stringify(sectionIcons));
}

function renderSectionIcon(nodeId, name) {
  var key = getSectionIcon(nodeId, name);
  var icon = LUCIDE_ICONS[key] || LUCIDE_ICONS['folder'];
  return lucideSVG(icon[0]);
}

function showIconPicker(nodeId, anchorEl) {
  var existing = document.getElementById('iconPickerEl');
  if (existing) { existing.remove(); if (existing.dataset.nodeId === nodeId) return; }

  var currentKey = getSectionIcon(nodeId, (nodes.find(function(n){return n.id===nodeId;})||{}).name||'');
  var activeCategory = 'all';
  var searchVal = '';

  var picker = document.createElement('div');
  picker.id = 'iconPickerEl';
  picker.className = 'icon-picker';
  picker.dataset.nodeId = nodeId;
  document.body.appendChild(picker);

  function getFiltered() {
    return Object.keys(LUCIDE_ICONS).filter(function(key) {
      var icon = LUCIDE_ICONS[key];
      var matchesCat = activeCategory === 'all' || icon[1] === activeCategory;
      var matchesSearch = !searchVal || key.includes(searchVal) || icon[2].includes(searchVal);
      return matchesCat && matchesSearch;
    });
  }

  function renderPicker() {
    var filtered = getFiltered();
    var catsHTML = ICON_CATEGORIES.map(function(c) {
      return '<button class="icon-picker-cat' + (c.id === activeCategory ? ' active' : '') + '" data-cat="' + c.id + '">' + c.label + '</button>';
    }).join('');
    var gridHTML = filtered.length
      ? filtered.map(function(key) {
          var icon = LUCIDE_ICONS[key];
          return '<div class="icon-picker-item' + (key === currentKey ? ' active' : '') + '" data-icon="' + key + '" title="' + key.replace(/-/g,' ') + '">' + lucideSVG(icon[0]) + '</div>';
        }).join('')
      : '<div class="icon-picker-none">No icons found</div>';
    picker.innerHTML =
      '<input class="icon-picker-search" placeholder="Search icons…" value="' + searchVal + '" />' +
      '<div class="icon-picker-cats">' + catsHTML + '</div>' +
      '<div class="icon-picker-grid">' + gridHTML + '</div>';

    // Wire search
    var searchEl = picker.querySelector('.icon-picker-search');
    searchEl.focus();
    searchEl.addEventListener('input', function() {
      searchVal = searchEl.value.trim().toLowerCase();
      renderPicker();
    });
    searchEl.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { picker.remove(); document.removeEventListener('click', outsideClick); }
    });
    // Wire category buttons
    picker.querySelectorAll('.icon-picker-cat').forEach(function(btn) {
      btn.onclick = function(e) { e.stopPropagation(); activeCategory = btn.dataset.cat; renderPicker(); };
    });
    // Wire icon items
    picker.querySelectorAll('.icon-picker-item').forEach(function(item) {
      item.onclick = function(e) {
        e.stopPropagation();
        setSectionIcon(nodeId, item.dataset.icon);
        picker.remove();
        document.removeEventListener('click', outsideClick);
        // Update icon in DOM
        var iconEl = document.querySelector('.section-icon[data-iconid="' + nodeId + '"]');
        if (iconEl) iconEl.innerHTML = lucideSVG(LUCIDE_ICONS[item.dataset.icon][0]);
      };
    });
  }

  renderPicker();

  // Position
  var rect = anchorEl.getBoundingClientRect();
  var top = rect.bottom + 4;
  var left = rect.left;
  if (left + 320 > window.innerWidth) left = window.innerWidth - 328;
  if (top + 340 > window.innerHeight) top = rect.top - 344;
  picker.style.top = top + 'px';
  picker.style.left = left + 'px';

  function outsideClick(e) {
    if (!picker.contains(e.target)) { picker.remove(); document.removeEventListener('click', outsideClick); }
  }
  setTimeout(function() { document.addEventListener('click', outsideClick); }, 50);
}

function toggleSearch() {
  searchOpen = !searchOpen;
  var bar = document.getElementById('searchBar');
  if (bar) bar.classList.toggle('hidden', !searchOpen);
  if (searchOpen) {
    var inp = document.getElementById('searchInput');
    if (inp) { inp.focus(); inp.select(); }
  } else {
    clearSearch();
  }
}

function openSearch() {
  searchOpen = true;
  var bar = document.getElementById('searchBar');
  if (bar) bar.classList.remove('hidden');
  var inp = document.getElementById('searchInput');
  if (inp) { inp.focus(); inp.select(); }
}

function clearSearch() {
  searchQuery = '';
  searchResultIds = [];
  searchActiveIdx = -1;
  var inp = document.getElementById('searchInput');
  if (inp) inp.value = '';
  updateSearchCount();
  // Remove search highlights from DOM
  document.querySelectorAll('.search-active-row').forEach(function(r) { r.classList.remove('search-active-row'); });
  if (searchOpen) {
    // Keep bar open but clear results — just re-render normally
    render();
  }
}

function runSearch(q) {
  searchQuery = q.trim().toLowerCase();
  searchActiveIdx = -1;
  if (!searchQuery) {
    searchResultIds = [];
    updateSearchCount();
    render();
    return;
  }
  // Match nodes whose name contains the query as a substring (case-insensitive)
  // Also match against breadcrumb path
  searchResultIds = nodes.filter(function(n) {
    if (!n.name) return false;
    var name = n.name.toLowerCase();
    if (name.includes(searchQuery)) return true;
    // Also search breadcrumb path
    var bc = breadcrumb(n.id).toLowerCase();
    return bc.includes(searchQuery);
  }).map(function(n) { return n.id; });

  updateSearchCount();
  renderSearchResults();
  // Auto-highlight first result
  if (searchResultIds.length > 0) {
    searchActiveIdx = 0;
    highlightSearchActive();
  }
}

function updateSearchCount() {
  var countEl = document.getElementById('searchCount');
  if (!countEl) return;
  if (!searchQuery) { countEl.textContent = ''; return; }
  var total = searchResultIds.length;
  if (total === 0) { countEl.textContent = 'No results'; return; }
  var cur = searchActiveIdx >= 0 ? (searchActiveIdx + 1) : '?';
  countEl.textContent = cur + ' / ' + total;
}

function renderSearchResults() {
  cancelMobileGesture();
  stopMobileShowMore();
  var searchTree = document.getElementById('treeEl');
  clearListTail(searchTree);
  if (searchTree) searchTree.classList.remove('defer-rows');
  var el = document.getElementById('treeEl');
  if (!el) return;
  suppressBlur = true;

  if (!searchResultIds.length) {
    el.innerHTML = '<div class="empty" style="padding:40px 24px;">No results for <strong>' + esc(searchQuery) + '</strong></div>';
    setTimeout(function() { suppressBlur = false; }, 200);
    return;
  }

  var html = '<div class="section-label" style="padding:10px 14px 4px;">' +
    searchResultIds.length + ' result' + (searchResultIds.length === 1 ? '' : 's') + ' for "' + esc(searchQuery) + '"</div>';

  html += searchResultIds.map(function(id) {
    var n = nodes.find(function(x) { return x.id === id; });
    if (!n) return '';
    return searchRowHTML(n);
  }).join('');

  el.innerHTML = html;
  attachSearchEvents();
  setTimeout(function() { suppressBlur = false; }, 200);
}

function highlightSearchActive() {
  // Remove previous active highlight
  document.querySelectorAll('.search-active-row').forEach(function(r) { r.classList.remove('search-active-row'); });
  if (searchActiveIdx < 0 || searchActiveIdx >= searchResultIds.length) { updateSearchCount(); return; }
  var id = searchResultIds[searchActiveIdx];
  var row = document.querySelector('[data-id="' + id + '"]');
  if (row) {
    row.classList.add('search-active-row');
    row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  updateSearchCount();
}

function searchNext() {
  if (!searchResultIds.length) return;
  searchActiveIdx = (searchActiveIdx + 1) % searchResultIds.length;
  highlightSearchActive();
}

function searchPrev() {
  if (!searchResultIds.length) return;
  searchActiveIdx = (searchActiveIdx - 1 + searchResultIds.length) % searchResultIds.length;
  highlightSearchActive();
}

function highlightText(text, query) {
  if (!query) return esc(text);
  var safe = esc(text);
  var safeQ = esc(query);
  // Case-insensitive replace, preserving original case
  var result = '';
  var lower = text.toLowerCase();
  var lq = query.toLowerCase();
  var i = 0;
  while (i < text.length) {
    var idx = lower.indexOf(lq, i);
    if (idx === -1) { result += esc(text.slice(i)); break; }
    result += esc(text.slice(i, idx));
    result += '<mark>' + esc(text.slice(idx, idx + query.length)) + '</mark>';
    i = idx + query.length;
  }
  return result;
}

function conversationButtonHTML(n) {
  return !n.isSection ? '<button type="button" class="task-chat-btn" data-task-chat="' + esc(n.id) + '" title="Task conversation" aria-label="Conversation for ' + esc(n.name && n.name.trim() ? n.name : 'New task') + '" aria-expanded="false">🎤</button>' : '';
}

function searchRowHTML(n) {
  var bc = breadcrumb(n.id);
  var nd = n.date ? n.date.slice(0,10) : null;
  var markerEl = n.isSection
    ? '<span class="section-icon" data-iconid="' + n.id + '">' + renderSectionIcon(n.id, n.name) + '</span>'
    : '<input type="checkbox" class="node-check" data-check="' + n.id + '" ' + (n.done ? 'checked' : '') + ' ' + (!canEdit(n) ? 'disabled' : '') + ' />';
  var nameHtml = highlightText(n.name || '', searchQuery);
  var bcHtml = bc ? highlightText(bc, searchQuery) : '';
  var cls = ['node-input', !n.isSection && n.done ? 'done' : '', n.isSection ? 'is-section' : ''].filter(Boolean).join(' ');

  var rowClass = ['node-row', 'search-result-row',
    n.assignedTo === currentUser && n.assignedBy ? 'assigned-to-me' : '',
    n.assignedBy === currentUser && n.assignedTo !== currentUser ? 'assigned-by-me' : ''
  ].filter(Boolean).join(' ');

  var meta = '';
  if (bc) meta += '<span class="breadcrumb project-link" data-goto="' + n.id + '" title="Go to in Projects">' + bcHtml + '</span>';
  if ((n.assigneePersonId || n.assignedTo) && n.assignedTo !== currentUser) meta += '<span class="assignee-badge">' + esc(getMemberName(n.assigneePersonId || n.assignedTo)) + '</span>';
  meta += '<span class="today-badge' + (nd === TODAY ? ' is-today' : '') + '">' + (nd === TODAY ? 'today' : nd ? nd.slice(8) + '/' + nd.slice(5,7) : '—') + '</span>';

  var acts = '';
  if (canEdit(n)) {
    if (!n.isSection) acts += '<button class="act-btn" data-promote="' + n.id + '">↑ today</button>';
    if (isOwner(n)) acts += '<button class="act-btn" data-del="' + n.id + '">✕</button>';
  }

  // Use a div for the name display (not editable textarea in search results — read-only display)
  var nameEl = '<div class="' + cls + '" id="inp_' + n.id + '" data-id="' + n.id + '" data-flat="true" style="pointer-events:none;user-select:text;">' + nameHtml + '</div>';

  return '<div class="' + rowClass + '" data-id="' + n.id + '" style="padding-left:8px;">' +
    markerEl + nameEl + meta + conversationButtonHTML(n) + acts + '</div>';
}

function attachSearchEvents() {
  var el = document.getElementById('treeEl');
  if (!el) return;
  el.querySelectorAll('[data-check]').forEach(function(cb) {
    cb.onchange = function() {
      var n = nodes.find(function(x) { return x.id === cb.dataset.check; });
      if (n) {
        pushUndo();
        n.done = cb.checked;
        n.completedDate = n.done ? TODAY : null;
        scheduleSave(n);
        var row = cb.closest('.node-row');
        if (row) {
          var nameEl = row.querySelector('.node-input');
          if (nameEl) nameEl.classList.toggle('done', n.done);
          var dispEl = row.querySelector('.node-display');
          if (dispEl) {
            dispEl.classList.toggle('done', n.done);
            dispEl.innerHTML = renderMarkdown(n.name) || '';
          }
        }
      }
    };
  });
  el.querySelectorAll('[data-goto]').forEach(function(b) {
    b.onclick = function(e) {
      e.stopPropagation();
      var nodeId = b.dataset.goto;
      // Switch to Projects tab and navigate to this node
      pushNav();
      activeTab = 'tree';
      document.querySelectorAll('.tab').forEach(function(x) { x.classList.remove('active'); });
      var treeTab = document.querySelector('.tab[data-tab="tree"]');
      if (treeTab) treeTab.classList.add('active');
      zoomedId = null;
      // Uncollapse ancestors
      var cur = nodes.find(function(x) { return x.id === nodeId; });
      while (cur && cur.parentId) {
        collapsed[cur.parentId] = false;
        cur = nodes.find(function(x) { return x.id === cur.parentId; });
      }
      saveCollapsed();
      // Close search
      searchOpen = false;
      var bar = document.getElementById('searchBar');
      if (bar) bar.classList.add('hidden');
      clearSearch();
      focusId = nodeId;
      render();
      setTimeout(function() {
        var row = document.querySelector('[data-id="' + nodeId + '"]');
        if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 100);
    };
  });
  el.querySelectorAll('[data-promote]').forEach(function(b) {
    b.onclick = function(e) {
      e.stopPropagation();
      var n = nodes.find(function(x) { return x.id === b.dataset.promote; });
      if (n) { pushUndo(); setTaskToday(n); renderSearchResults(); }
    };
  });
  el.querySelectorAll('[data-del]').forEach(function(b) {
    b.onclick = function(e) {
      e.stopPropagation();
      var id = b.dataset.del;
      var n = nodes.find(function(x) { return x.id === id; });
      if (!n) return;
      var childCount = descendants(id).length;
      var msg = childCount > 0
        ? 'Delete "' + (n.name || 'this item') + '" and its ' + childCount + ' child' + (childCount === 1 ? '' : 'ren') + '?'
        : 'Delete "' + (n.name || 'this item') + '"?';
      showDeleteConfirm(msg, function() {
        pushUndo();
        var snapIds = [id].concat(descendants(id));
        nodes = nodes.filter(function(x) { return snapIds.indexOf(x.id) === -1; });
        searchResultIds = searchResultIds.filter(function(x) { return snapIds.indexOf(x) === -1; });
        deleteRemote(null, snapIds);
        renderSearchResults();
      });
    };
  });
  // Click on a search result row navigates to it
  el.querySelectorAll('.search-result-row').forEach(function(row) {
    row.onclick = function(e) {
      if (e.target.closest('input, button, .breadcrumb')) return;
      var id = row.dataset.id;
      var idx = searchResultIds.indexOf(id);
      if (idx > -1) {
        searchActiveIdx = idx;
        highlightSearchActive();
      }
    };
  });
}

function initDragAndDrop() {
  var el = document.getElementById('treeEl');
  if (!el || el._dragInited) return;
  el._dragInited = true;

  // ── Mouse drag selection ─────────────────────────────────────────────────
  var dragSelectStart = null;
  var dragSelecting = false;

  var longPressTimer = null;
  var longPressId = null;

  el.addEventListener('mousedown', function(e) {
    if (e.button !== 0) return;
    if (e.target.closest('input[type=checkbox], button, .toggle, .drag-handle, .sel-btn, a')) return;
    var row = e.target.closest('.node-row');
    if (!row) return;
    dragSelectStart = row.dataset.id;
    dragSelecting = false;

    // Long press: enter selection mode after 500ms if mouse doesn't move
    longPressId = row.dataset.id;
    longPressTimer = setTimeout(function() {
      if (!dragSelecting && longPressId) {
        if (document.activeElement && document.activeElement.classList.contains('node-input')) {
          document.activeElement.blur();
        }
        selectedIds.clear();
        selectedIds.add(longPressId);
        selectionMode = true;
        justLongPressed = true;
        lastSelectedId = longPressId;
        updateSelectionStyles();
        dragSelectStart = null;
      }
    }, 500);
  });

  el.addEventListener('mousemove', function(e) {
    if (!dragSelectStart) return;
    // Cancel long press if mouse moves
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    var row = e.target.closest('.node-row');
    if (!row) return;
    var endId = row.dataset.id;
    if (endId === dragSelectStart && !dragSelecting) return;
    if (!dragSelecting) {
      // Just started dragging - blur any focused input to prevent cursor issues
      if (document.activeElement && document.activeElement.classList.contains('node-input')) {
        document.activeElement.blur();
      }
    }
    dragSelecting = true;
    e.preventDefault();
    // Select all rows between start and current
    var rows = [...el.querySelectorAll('.node-row')];
    var startIdx = rows.findIndex(function(r) { return r.dataset.id === dragSelectStart; });
    var endIdx = rows.findIndex(function(r) { return r.dataset.id === endId; });
    if (startIdx === -1 || endIdx === -1) return;
    var min = Math.min(startIdx, endIdx);
    var max = Math.max(startIdx, endIdx);
    selectedIds.clear();
    for (var i = min; i <= max; i++) {
      if (rows[i].dataset.id) selectedIds.add(rows[i].dataset.id);
    }
    updateSelectionStyles();
  });

  document.addEventListener('mouseup', function() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    longPressId = null;
    dragSelectStart = null;
    dragSelecting = false;
  });

  // Click to select
  var justLongPressed = false;

  el.addEventListener('click', function(e) {
    // If selection mode was just entered by a long press, eat this click
    if (justLongPressed) { justLongPressed = false; return; }

    var selBtn = e.target.closest('.sel-btn');
    if (selBtn) return; // handled by inline onclick

    var row = e.target.closest('.node-row');
    if (!row || e.target.closest('input, button, .toggle, .drag-handle')) return;

    var id = row.dataset.id;
    if (!id) return;

    if (selectionMode) {
      if (e.shiftKey && lastSelectedId) {
        // Shift+click: select range between lastSelectedId and this row
        var rows = [...el.querySelectorAll('.node-row')];
        var anchorIdx = rows.findIndex(function(r) { return r.dataset.id === lastSelectedId; });
        var curIdx = rows.findIndex(function(r) { return r.dataset.id === id; });
        if (anchorIdx !== -1 && curIdx !== -1) {
          var min = Math.min(anchorIdx, curIdx);
          var max = Math.max(anchorIdx, curIdx);
          for (var i = min; i <= max; i++) {
            if (rows[i].dataset.id) selectedIds.add(rows[i].dataset.id);
          }
          updateSelectionStyles();
        }
      } else if (e.ctrlKey || e.metaKey) {
        // Ctrl/Cmd+click: toggle individual node
        if (selectedIds.has(id)) {
          selectedIds.delete(id);
          if (selectedIds.size === 0) { selectionMode = false; lastSelectedId = null; }
        } else {
          selectedIds.add(id);
        }
        lastSelectedId = id;
        updateSelectionStyles();
      } else {
        // Plain click in selection mode: clear and exit
        selectedIds.clear();
        selectionMode = false;
        lastSelectedId = null;
        updateSelectionStyles();
      }
    } else {
      // Not in selection mode: plain click does nothing for selection
      if (selectedIds.size > 0) {
        selectedIds.clear();
        updateSelectionStyles();
      }
    }
  });
}

function attachDragEvents(root) {
  initDragAndDrop();
  var el = root || document.getElementById('treeEl');
  if (!el) return;
  el.querySelectorAll('.drag-handle').forEach(function(handle) {
    handle.onmousedown = function(e) { startDrag(e, handle.dataset.drag); };
  });
  el.querySelectorAll('.sel-btn').forEach(function(btn) {
    btn.onclick = function(e) { e.stopPropagation(); toggleSelect(btn.dataset.sel); };
  });
}

function claimOwnership() {
  if (!currentUser) { alert('Please set your email first.'); return; }
  if (!confirm('This will set you (' + currentUser + ') as the owner of all nodes that have no owner. Continue?')) return;
  gsr('claimOwnerlessNodes', currentUser).then(function(r) {
    alert('Claimed ' + (r.claimed || 0) + ' nodes. Refreshing...');
    fetchAll();
  }).catch(function(e) { alert('Error: ' + e); });
}

function zoomInto(id) {
  pushNav();
  zoomedId = id;
  updateZoomCrumb();
  render();
}

function zoomOut(toId) {
  pushNav();
  zoomedId = toId || null;
  updateZoomCrumb();
  render();
}

function updateZoomCrumb() {
  var crumb = document.getElementById('zoomCrumb');
  if (!crumb) return;
  if (!zoomedId || activeTab !== 'tree') {
    crumb.style.display = 'none';
    return;
  }
  // Build breadcrumb path
  var path = ancestors(zoomedId).concat([nodes.find(function(n){ return n.id === zoomedId; })]).filter(Boolean);
    var html = '<span style="cursor:pointer;color:var(--text3);" data-zoomout="root">⌂ All</span>';
  path.forEach(function(n, i) {
    html += ' <span style="color:var(--text3);">›</span> ';
    if (i < path.length - 1) {
      html += '<span style="cursor:pointer;" data-zoomout="' + n.id + '">' + esc(n.name) + '</span>';
    } else {
      html += '<strong>' + esc(n.name) + '</strong>';
    }
  });
  crumb.innerHTML = html;
  crumb.style.display = 'block';
  // Wire up breadcrumb clicks
  crumb.querySelectorAll('[data-zoomout]').forEach(function(el) {
    el.onclick = function() {
      var val = el.dataset.zoomout;
      zoomOut(val === 'root' ? null : val);
    };
  });
}

function showDeleteConfirm(message, onConfirm) {
  var overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.25);display:flex;align-items:center;justify-content:center;z-index:1000;';
  overlay.innerHTML = '<div style="background:var(--bg);border-radius:12px;border:0.5px solid var(--border2);padding:24px;width:320px;box-shadow:0 4px 24px rgba(0,0,0,0.15);">' +
    '<p style="font-size:13px;line-height:1.5;margin-bottom:20px;color:var(--text);">' + message + '</p>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button id="delCancel" style="padding:7px 16px;font-size:13px;border-radius:8px;cursor:pointer;border:0.5px solid var(--border2);background:var(--bg);color:var(--text);">Cancel</button>' +
    '<button id="delConfirm" style="padding:7px 16px;font-size:13px;border-radius:8px;cursor:pointer;border:none;background:#e24b4a;color:#fff;font-weight:500;">Delete</button>' +
    '</div></div>';
  document.body.appendChild(overlay);
  overlay.querySelector('#delCancel').onclick = function() { overlay.remove(); };
  overlay.querySelector('#delConfirm').onclick = function() { overlay.remove(); onConfirm(); };
  // Close on backdrop click
  overlay.onclick = function(e) { if (e.target === overlay) overlay.remove(); };
  // Close on Escape
  var escHandler = function(e) { if (e.key === 'Escape') { overlay.remove(); document.removeEventListener('keydown', escHandler); } };
  document.addEventListener('keydown', escHandler);
  overlay.querySelector('#delConfirm').focus();
}

function getMemberName(reference) {
  if (!reference) return '';
  var key = String(reference).toLowerCase();
  var member = teamMembers.find(function(m) {
    return String(m.personId || '').toLowerCase() === key || String(m.email || '').toLowerCase() === key;
  });
  return member && member.name ? member.name : (key.includes('@') ? key.split('@')[0] : 'Assigned person');
}

function memberBadge(reference, prefix) {
  prefix = prefix || '';
  return '<span class="assignee-badge" data-person-ref="' + esc(reference) + '" data-person-prefix="' + esc(prefix) + '">' +
    esc(prefix + getMemberName(reference)) + '</span>';
}

function refreshAssigneeBadges() {
  document.querySelectorAll('.assignee-badge[data-person-ref]').forEach(function(badge) {
    badge.textContent = (badge.dataset.personPrefix || '') + getMemberName(badge.dataset.personRef);
  });
}

function orderBetween(beforeIdx, afterIdx) {
  // Returns an order value that sorts between nodes at beforeIdx and afterIdx in the nodes array
  var before = beforeIdx >= 0 ? (nodes[beforeIdx] ? Number(nodes[beforeIdx].order) || 0 : 0) : 0;
  var after = afterIdx < nodes.length ? (nodes[afterIdx] ? Number(nodes[afterIdx].order) || 0 : 0) : 0;
  if (after === 0 || after <= before) {
    return before + 1000; // append after
  }
  return Math.floor((before + after) / 2) || (before + 1000);
}

function pushNav() {
  if (navIgnoreNext) { navIgnoreNext = false; return; }
  navHistory.push({ tab: activeTab, zoomedId: zoomedId });
  if (navHistory.length > 50) navHistory.shift();
  var btn = document.getElementById('backBtn');
  if (btn) btn.style.display = navHistory.length > 0 ? 'inline-block' : 'none';
}

function navBack() {
  if (!navHistory.length) return;
  var prev = navHistory.pop();
  navIgnoreNext = true;
  // Restore tab
  if (prev.tab !== activeTab) {
    activeTab = prev.tab;
    document.querySelectorAll('.tab').forEach(function(t) {
      t.classList.toggle('active', t.dataset.tab === activeTab);
    });
  }
  // Restore zoom
  zoomedId = prev.zoomedId || null;
  updateZoomCrumb();
  render();
  var btn = document.getElementById('backBtn');
  if (btn) btn.style.display = navHistory.length > 0 ? 'inline-block' : 'none';
}

function toggleHideDone() {
  hideDone = !hideDone;
  localStorage.setItem('momentum_hide_done', hideDone);
  var btn = document.getElementById('hideDoneBtn');
  if (btn) {
    btn.textContent = hideDone ? 'Show done' : 'Hide done';
    btn.setAttribute('aria-pressed', hideDone ? 'true' : 'false');
  }
  render(true);
}

function toggleShowWatchedToday(checked) {
  showWatchedToday = !!checked;
  localStorage.setItem('momentum_show_watched_today', showWatchedToday);
  render(true);
}

function toggleShowWatchedAll(checked) {
  showWatchedAll = !!checked;
  localStorage.setItem('momentum_show_watched_all', showWatchedAll);
  render(true);
}

function pushNav() {
  if (navIgnoreNext) { navIgnoreNext = false; return; }
  navHistory.push({ tab: activeTab, zoomedId: zoomedId });
  if (navHistory.length > 50) navHistory.shift();
  var btn = document.getElementById('backBtn');
  if (btn) btn.style.display = navHistory.length > 0 ? 'inline-block' : 'none';
}

function navBack() {
  if (!navHistory.length) return;
  var prev = navHistory.pop();
  navIgnoreNext = true;
  // Restore tab
  if (prev.tab !== activeTab) {
    activeTab = prev.tab;
    document.querySelectorAll('.tab').forEach(function(t) {
      t.classList.toggle('active', t.dataset.tab === activeTab);
    });
  }
  // Restore zoom
  zoomedId = prev.zoomedId || null;
  updateZoomCrumb();
  render();
  var btn = document.getElementById('backBtn');
  if (btn) btn.style.display = navHistory.length > 0 ? 'inline-block' : 'none';
}

function recordFavourite(type, id) {
  var isAssignee = type === 'assignee';
  var favs = isAssignee ? assigneeFavourites : sectionFavourites;
  var count = MomentumCore.favouriteCount(favs[id]) + 1;
  // Assignees keep recency + frequency; sections keep their legacy bare count.
  favs[id] = isAssignee ? { n: count, t: Date.now() } : count;
  localStorage.setItem(isAssignee ? 'momentum_asg_favs' : 'momentum_sec_favs', JSON.stringify(favs));
}

// Default parent for a brand-new task. undefined = never picked (use fallback);
// null = explicit "No project"; otherwise the last picked section id.
function defaultParentForNewTask(fallbackParent) {
  return lastPickedSection === undefined ? (fallbackParent || null) : lastPickedSection;
}

function getSortedSections(parentId, depth) {
  var result = [];
  var children = nodes.filter(function(n) {
    return n.parentId === (parentId || null) && n.isSection && n.name && n.name.trim();
  });
  // Sort: favourites first, then alphabetical
  children.sort(function(a, b) {
    var fa = sectionFavourites[a.id] || 0;
    var fb = sectionFavourites[b.id] || 0;
    if (fa !== fb) return fb - fa;
    return a.name.localeCompare(b.name);
  });
  children.forEach(function(n) {
    result.push({ node: n, depth: depth });
  });
  return result;
}

function mergeAssigneeSources(people, members) {
  var byEmail = {};
  var result = [];
  (people || []).forEach(function(p) {
    if (!p.personId || !p.name) return;
    var person = { personId: String(p.personId), name: String(p.name), email: String(p.email || '') };
    result.push(person);
    if (person.email) byEmail[person.email.toLowerCase()] = true;
  });
  (members || []).forEach(function(m) {
    var email = String(m.email || '').trim().toLowerCase();
    if (!email || byEmail[email]) return;
    byEmail[email] = true;
    result.push({ email: email, name: m.name || email.split('@')[0] });
  });
  return result;
}

function assigneeKey(person) {
  return person.personId || person.email;
}

function getSortedAssignees() {
  var userSet = {};
  var seenEmail = {};
  teamMembers.forEach(function(m) {
    var email = String(m.email || '').trim().toLowerCase();
    var key = String(assigneeKey(m) || '').trim();
    if (!key) return;
    userSet[key.toLowerCase()] = { key: key, personId: m.personId || null,
      email: email, name: m.name || (email ? email.split('@')[0] : 'Unnamed person') };
    if (email) seenEmail[email] = true;
  });
  nodes.forEach(function(n) {
    [n.owner, n.assignedTo].forEach(function(raw) {
      var email = String(raw || '').trim().toLowerCase();
      if (!email || seenEmail[email]) return;
      seenEmail[email] = true;
      userSet[email] = { key: email, personId: null, email: email, name: email.split('@')[0] };
    });
  });
  var users = Object.values(userSet);
  var now = Date.now();
  users.sort(function(a, b) {
    var sa = MomentumCore.assigneeScore(assigneeFavourites[a.key.toLowerCase()] || assigneeFavourites[a.email], now);
    var sb = MomentumCore.assigneeScore(assigneeFavourites[b.key.toLowerCase()] || assigneeFavourites[b.email], now);
    if (sa !== sb) return sb - sa;
    return a.name.localeCompare(b.name);
  });
  return users;
}

function showCombinedPicker(sourceNode) {
  if (document.getElementById('combinedPickerOverlay')) return;

  // State
  var pickerExpanded = {};
  // Expand current branch
  var p = sourceNode.parentId;
  while (p) {
    pickerExpanded[p] = true;
    var pn = nodes.find(function(n) { return n.id === p; });
    p = pn ? pn.parentId : null;
  }

  var NO_SECTION = '__no_section__';
  var selectedSection = lastPickedSection === undefined ? (sourceNode.parentId || null) : lastPickedSection;
  var selectedAssignee = lastPickedAssignee || sourceNode.assigneePersonId || sourceNode.assignedTo || null;
  var focusCol = 'section'; // 'section' or 'assignee'
  var hiSection = selectedSection === null ? NO_SECTION : selectedSection;
  var hiAssignee = selectedAssignee;
  var asgQuery = '';

  var overlay = document.createElement('div');
  overlay.id = 'combinedPickerOverlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.3);display:flex;align-items:center;justify-content:center;z-index:1000;';

  overlay.innerHTML =
    '<div style="background:var(--bg);border-radius:12px;border:0.5px solid var(--border2);width:600px;max-height:70vh;display:flex;flex-direction:column;box-shadow:0 4px 24px rgba(0,0,0,0.15);">' +
      '<div style="display:flex;border-bottom:0.5px solid var(--border);padding:8px 16px;font-size:11px;color:var(--text3);">↑↓ navigate &nbsp;·&nbsp; Tab switch column &nbsp;·&nbsp; Enter confirm section / done &nbsp;·&nbsp; Esc cancel</div>' +
      '<div style="display:flex;flex:1;min-height:0;">' +
        '<div style="flex:1;border-right:0.5px solid var(--border);display:flex;flex-direction:column;">' +
          '<div id="secColHeader" style="padding:8px 12px;font-size:11px;font-weight:600;color:var(--text2);">SECTION</div>' +
          '<div id="secList" style="overflow-y:auto;flex:1;padding-bottom:8px;"></div>' +
        '</div>' +
        '<div style="flex:1;display:flex;flex-direction:column;">' +
          '<div id="asgColHeader" style="padding:8px 12px;font-size:11px;font-weight:600;color:var(--text2);">ASSIGN TO</div>' +
          '<div style="padding:0 10px 6px;"><input id="asgSearch" type="text" placeholder="Search people…" autocomplete="off" spellcheck="false" style="width:100%;padding:6px 9px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);font-size:12px;box-sizing:border-box;"></div>' +
          '<div id="asgList" style="overflow-y:auto;flex:1;padding-bottom:8px;"></div>' +
        '</div>' +
      '</div>' +
      '<div style="padding:8px 16px;border-top:0.5px solid var(--border);font-size:12px;color:var(--text2);display:flex;align-items:center;justify-content:space-between;">' +
        '<span id="pickerStatus" style="font-size:11px;"></span>' +
        '<button id="pickerDoneBtn" style="padding:6px 20px;font-size:12px;font-weight:500;border:none;border-radius:6px;background:var(--accent);color:var(--bg);cursor:pointer;">Done</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(overlay);

  function getVisibleSections() {
    var result = [{ node: { id: NO_SECTION, name: 'No project' }, depth: 0, isNone: true }];
    function walk(parentId, depth) {
      var ch = nodes.filter(function(n) {
        return n.parentId === (parentId || null) && n.isSection && n.name && n.name.trim();
      });
      ch.sort(function(a, b) {
        var fa = sectionFavourites[a.id] || 0, fb = sectionFavourites[b.id] || 0;
        if (fa !== fb) return fb - fa;
        return a.name.localeCompare(b.name);
      });
      ch.forEach(function(n) {
        result.push({ node: n, depth: depth });
        if (pickerExpanded[n.id]) walk(n.id, depth + 1);
      });
    }
    walk(null, 0);
    return result;
  }

  function renderSections() {
    var visible = getVisibleSections();
    var list = document.getElementById('secList');
    if (!list) return;
    var hdr = document.getElementById('secColHeader');
    if (hdr) hdr.style.background = focusCol === 'section' ? 'var(--accent)' : '';
    if (hdr) hdr.style.color = focusCol === 'section' ? 'var(--bg)' : 'var(--text2)';

    list.innerHTML = visible.map(function(item) {
      var n = item.node;
      var isNone = item.isNone === true;
      var hasChildren = !isNone && nodes.some(function(c) { return c.parentId === n.id && c.isSection; });
      var isExp = pickerExpanded[n.id];
      var isHi = n.id === hiSection && focusCol === 'section';
      var isSel = isNone ? selectedSection === null : n.id === selectedSection;
      var arrow = isNone ? '· ' : (hasChildren ? (isExp ? '▼ ' : '▶ ') : '· ');
      var fav = isNone ? '' : (sectionFavourites[n.id] > 0 ? '★ ' : '');
      var bg = isHi ? 'var(--accent)' : isSel ? 'var(--bg3)' : '';
      var col = isHi ? 'var(--bg)' : '';
      var label = isNone ? 'No project' : n.name;
      return '<div class="spick" data-id="' + n.id + '" style="padding:5px 12px 5px ' + (8 + item.depth * 16) + 'px;cursor:pointer;font-size:12px;background:' + bg + ';color:' + col + ';">' +
        '<span style="font-size:8px;opacity:0.5;">' + arrow + '</span>' +
        '<span style="font-size:9px;color:' + (isHi ? 'var(--bg)' : 'var(--accent)') + ';">' + fav + '</span>' +
        esc(label) + '</div>';
    }).join('');

    var hi = list.querySelector('[data-id="' + hiSection + '"]');
    if (hi) hi.scrollIntoView({ block: 'nearest' });
  }

  function filteredAssignees() {
    var users = getSortedAssignees();
    if (!asgQuery) return users;
    var q = asgQuery.toLowerCase();
    return users.filter(function(u) {
      var email = String(u.email || '').toLowerCase();
      var name = (u.name || '').toLowerCase();
      return email.indexOf(q) > -1 || name.indexOf(q) > -1;
    });
  }

  function renderAssignees() {
    var users = filteredAssignees();
    var list = document.getElementById('asgList');
    if (!list) return;
    var hdr = document.getElementById('asgColHeader');
    if (hdr) hdr.style.background = focusCol === 'assignee' ? 'var(--accent)' : '';
    if (hdr) hdr.style.color = focusCol === 'assignee' ? 'var(--bg)' : 'var(--text2)';

    var noAssign = hiAssignee === null && focusCol === 'assignee';
    list.innerHTML = '<div class="apick" data-email="" style="padding:5px 12px;cursor:pointer;font-size:12px;background:' + (noAssign ? 'var(--accent)' : '') + ';color:' + (noAssign ? 'var(--bg)' : 'var(--text3)') + ';">No assignee</div>' +
      users.map(function(u) {
        var email = u.email || '';
        var key = u.key;
        var name = u.name;
        var isHi = key.toLowerCase() === (hiAssignee || '').toLowerCase() && focusCol === 'assignee';
        var isSel = key.toLowerCase() === (selectedAssignee || '').toLowerCase();
        var isMe = email.toLowerCase() === (currentUser || '').toLowerCase();
        var fav = MomentumCore.favouriteCount(assigneeFavourites[key.toLowerCase()] || assigneeFavourites[email.toLowerCase()]) > 0 ? '★ ' : '';
        var bg = isHi ? 'var(--accent)' : isSel ? 'var(--bg3)' : '';
        var col = isHi ? 'var(--bg)' : '';
        return '<div class="apick" data-email="' + esc(key) + '" style="padding:5px 12px;cursor:pointer;font-size:12px;background:' + bg + ';color:' + col + ';">' +
          '<span style="font-size:9px;color:' + (isHi ? 'var(--bg)' : 'var(--accent)') + ';">' + fav + '</span>' +
          esc(name) + (isMe ? ' <span style="font-size:9px;opacity:0.6">(me)</span>' : '') +
          '<span style="font-size:9px;color:' + (isHi ? 'rgba(255,255,255,0.6)' : 'var(--text3)') + ';margin-left:4px;">' + esc(email || 'email not linked') + '</span>' +
          (!email && u.personId ? ' <button type="button" class="apick-link-email" data-person="' + esc(key) + '">Add email</button>' : '') + '</div>';
      }).join('') +
      (function() {
        var isHiNew = hiAssignee === '__add_new__' && focusCol === 'assignee';
        return '<div class="apick-new" style="padding:5px 12px;cursor:pointer;font-size:12px;color:' + (isHiNew ? 'var(--bg)' : 'var(--accent)') + ';background:' + (isHiNew ? 'var(--accent)' : '') + ';border-top:0.5px solid var(--border);margin-top:4px;">+ Add new member</div>';
      })();

    var hiEl;
    if (hiAssignee === '__add_new__') {
      hiEl = list.querySelector('.apick-new');
    } else {
      hiEl = hiAssignee ? list.querySelector('[data-email="' + hiAssignee + '"]') : list.querySelector('[data-email=""]');
    }
    if (hiEl) hiEl.scrollIntoView({ block: 'nearest' });
  }

  function updateStatus() {
    var s = document.getElementById('pickerStatus');
    if (!s) return;
    var secName = selectedSection ? (nodes.find(function(n){return n.id===selectedSection;})||{}).name || '' : 'No project';
    var asgName = selectedAssignee ? getMemberName(selectedAssignee) : 'No assignee';
    s.textContent = 'Section: ' + secName + '  ·  Assign: ' + asgName;
  }

  function render() { renderSections(); renderAssignees(); updateStatus(); }
  render();

  function cleanup() {
    overlay.remove();
    document.removeEventListener('keydown', escH);
  }

  function confirm() {
    cleanup();
    // Record favourites
    if (selectedSection) recordFavourite('section', selectedSection);
    if (selectedAssignee) recordFavourite('assignee', selectedAssignee.toLowerCase());
    lastPickedSection = selectedSection;
    lastPickedAssignee = selectedAssignee;
    // Apply to node
    applyPicker(sourceNode, selectedSection, selectedAssignee);
  }

  var escH = function(e) {
    // While typing in the search field, Tab keeps its browser meaning; arrow
    // keys and Enter still drive the (filtered) assignee list below.
    if (document.activeElement && document.activeElement.id === 'asgSearch' && e.key === 'Tab') return;
    var visibleSecs = getVisibleSections();
    var secIds = visibleSecs.map(function(x) { return x.node.id; });
    var ADD_NEW_SENTINEL = '__add_new__';

    if (focusCol === 'section') {
      var idx = secIds.indexOf(hiSection);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (idx < secIds.length - 1) hiSection = secIds[idx + 1];
        render();
      }
      else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (idx > 0) hiSection = secIds[idx - 1];
        render();
      }
      else if (e.key === 'ArrowRight') {
        // Only expand/collapse tree — never jump to assignee column
        e.preventDefault();
        var hasChildren = nodes.some(function(c){ return c.parentId === hiSection && c.isSection; });
        if (hasChildren) { pickerExpanded[hiSection] = true; render(); }
      }
      else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (pickerExpanded[hiSection]) { delete pickerExpanded[hiSection]; render(); }
        else { var cur = nodes.find(function(n){ return n.id === hiSection; }); if (cur && cur.parentId) hiSection = cur.parentId; render(); }
      }
      else if (e.key === 'Enter') {
        // Enter on section: lock in this section and confirm immediately (keep current assignee)
        e.preventDefault();
        selectedSection = (hiSection === NO_SECTION) ? null : hiSection;
        selectedAssignee = hiAssignee || null;
        confirm();
      }
      else if (e.key === 'Tab') {
        // Tab: move to assignee column
        e.preventDefault();
        selectedSection = (hiSection === NO_SECTION) ? null : hiSection;
        focusCol = 'assignee';
        render();
      }
      else if (e.key === 'Escape') { cleanup(); }
    } else {
      // Assignee column — person IDs, legacy emails, and the add-new option.
      var asgFullList = [''].concat(filteredAssignees().map(function(u) { return u.key; })).concat([ADD_NEW_SENTINEL]);
      var aIdx = asgFullList.indexOf(hiAssignee || '');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        var next = aIdx + 1;
        if (next < asgFullList.length) hiAssignee = asgFullList[next];
        render();
      }
      else if (e.key === 'ArrowUp') {
        e.preventDefault();
        var prev = aIdx - 1;
        if (prev >= 0) hiAssignee = asgFullList[prev];
        render();
      }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (hiAssignee === ADD_NEW_SENTINEL) {
          // Open add member form
          showAddMemberForm(overlay, function(person) {
            teamMembers.push(person);
            hiAssignee = assigneeKey(person);
            selectedAssignee = hiAssignee;
            render();
          });
        } else {
          // Enter on assignee: confirm both and close
          selectedAssignee = hiAssignee || null;
          confirm();
        }
      }
      else if (e.key === 'Tab') {
        // Tab: cycle back to section column
        e.preventDefault();
        if (hiAssignee !== ADD_NEW_SENTINEL) selectedAssignee = hiAssignee || null;
        focusCol = 'section';
        render();
      }
      else if (e.key === 'Escape') { cleanup(); }
    }
  };

  // Click handlers
  overlay.querySelector('#secList').addEventListener('click', function(e) {
    var item = e.target.closest('.spick');
    if (!item) return;
    var id = item.dataset.id;
    var hasChildren = id !== NO_SECTION && nodes.some(function(c){ return c.parentId===id && c.isSection; });
    if (hasChildren) {
      pickerExpanded[id] = !pickerExpanded[id];
    }
    hiSection = id;
    selectedSection = (id === NO_SECTION) ? null : id;
    render();
  });

  overlay.querySelector('#asgList').addEventListener('click', function(e) {
    var linkButton = e.target.closest('.apick-link-email');
    if (linkButton) {
      var person = teamMembers.find(function(m) { return m.personId === linkButton.dataset.person; });
      if (person) showAddMemberForm(overlay, function(saved) {
        updateLinkedPerson(saved);
        renderAssignees();
      }, person);
      return;
    }
    // Handle "Add new member" button
    if (e.target.closest('.apick-new')) {
      showAddMemberForm(overlay, function(person) {
        teamMembers.push(person);
        hiAssignee = assigneeKey(person);
        selectedAssignee = hiAssignee;
        renderAssignees();
      });
      return;
    }
    var item = e.target.closest('.apick');
    if (!item) return;
    hiAssignee = item.dataset.email || null;
    selectedAssignee = hiAssignee;
    render();
  });

  // Search in the assignee column
  var asgSearchEl = document.getElementById('asgSearch');
  if (asgSearchEl) {
    asgSearchEl.addEventListener('input', function(e) { asgQuery = e.target.value; render(); });
    asgSearchEl.addEventListener('focus', function() { focusCol = 'assignee'; render(); });
  }

  // Done button
  var doneBtn = document.getElementById('pickerDoneBtn');
  if (doneBtn) {
    doneBtn.onclick = function(e) {
      e.stopPropagation();
      selectedSection = (hiSection === NO_SECTION) ? null : (hiSection || selectedSection);
      selectedAssignee = hiAssignee || null;
      confirm();
    };
  }

  overlay.addEventListener('click', function(e) { if (e.target===overlay) cleanup(); });
  setTimeout(function() { document.addEventListener('keydown', escH); }, 100);
}

function updateLinkedPerson(person) {
  var index = teamMembers.findIndex(function(m) { return m.personId === person.personId; });
  if (index >= 0) teamMembers[index] = person;
  fetchAll(false).catch(function() {
    showStatusBanner('Email linked, but tasks could not refresh. Please reload.', 'error');
  });
}

function showAddMemberForm(parentOverlay, onSave, existingPerson) {
  var form = document.createElement('div');
  form.style.cssText = 'position:absolute;inset:0;background:rgba(0,0,0,0.3);display:flex;align-items:center;justify-content:center;z-index:10;border-radius:12px;';
  form.innerHTML = '<div style="background:var(--bg);border-radius:10px;padding:20px;width:280px;box-shadow:0 4px 16px rgba(0,0,0,0.2);">' +
    '<div style="font-size:13px;font-weight:500;margin-bottom:12px;">' + (existingPerson ? 'Add email to person' : 'Add person') + '</div>' +
    '<input id="newMemberName" type="text" placeholder="Name" value="' + esc(existingPerson && existingPerson.name || '') + '" style="width:100%;padding:7px 10px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);font-size:12px;margin-bottom:8px;box-sizing:border-box;">' +
    '<input id="newMemberEmail" type="email" placeholder="Email (optional)" style="width:100%;padding:7px 10px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);color:var(--text);font-size:12px;margin-bottom:12px;box-sizing:border-box;">' +
    '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
    '<button class="cancel-member-btn" style="padding:6px 14px;font-size:12px;border:0.5px solid var(--border2);border-radius:6px;background:var(--bg);cursor:pointer;">Cancel</button>' +
    '<button id="saveMemberBtn" style="padding:6px 14px;font-size:12px;border:none;border-radius:6px;background:var(--accent);color:var(--bg);cursor:pointer;font-weight:500;">Add</button>' +
    '</div></div>';
  parentOverlay.querySelector('div').style.position = 'relative';
  parentOverlay.querySelector('div').appendChild(form);
  form.querySelector('#newMemberName').focus();
  form.querySelector('.cancel-member-btn').onclick = function() { form.remove(); };
  // Tab toggles between name and email fields
  form.querySelector('#newMemberName').addEventListener('keydown', function(e) {
    if (e.key === 'Tab') { e.preventDefault(); form.querySelector('#newMemberEmail').focus(); }
    if (e.key === 'Enter') { e.preventDefault(); form.querySelector('#saveMemberBtn').click(); }
    if (e.key === 'Escape') { form.remove(); }
  });
  form.querySelector('#newMemberEmail').addEventListener('keydown', function(e) {
    if (e.key === 'Tab') { e.preventDefault(); form.querySelector('#newMemberName').focus(); }
    if (e.key === 'Enter') { e.preventDefault(); form.querySelector('#saveMemberBtn').click(); }
    if (e.key === 'Escape') { form.remove(); }
  });
  form.querySelector('#saveMemberBtn').onclick = function() {
    var name = form.querySelector('#newMemberName').value.trim();
    var email = form.querySelector('#newMemberEmail').value.trim().toLowerCase();
    if (!name) { form.querySelector('#newMemberName').style.borderColor = 'var(--accent)'; form.querySelector('#newMemberName').focus(); return; }
    if ((existingPerson && !email) || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      form.querySelector('#newMemberEmail').style.borderColor = 'var(--accent)'; form.querySelector('#newMemberEmail').focus(); return;
    }
    var button = form.querySelector('#saveMemberBtn');
    button.disabled = true;
    gsr('savePerson', { personId: existingPerson && existingPerson.personId || null, email: email, name: name }).catch(function(error) {
      // A still-running older backend can add an email member, but cannot save
      // a name-only person. Do not silently store a provisional person locally.
      if (!existingPerson && email && /Unknown function/.test(String(error && error.message || '')))
        return gsr('saveTeamMember', { email: email, name: name })
          .then(function(saved) { return { ok: saved && saved.ok, person: { email: email, name: name } }; });
      throw error;
    }).then(function(result) {
      if (!result || result.ok !== true || !result.person) throw new Error('Person was not saved');
      form.remove();
      onSave(result.person);
    }).catch(function(error) {
      button.disabled = false;
      var denied = /permission denied|unauthorized/i.test(String(error && error.message || ''));
      showStatusBanner(denied ? 'Only the app owner can add people.' : 'Could not add person. Please retry.', 'error');
    });
  };
}

function applyAssignmentFields(node, choice) {
  var key = String(choice || '').toLowerCase();
  var person = teamMembers.find(function(m) {
    return String(m.personId || '').toLowerCase() === key || String(m.email || '').toLowerCase() === key;
  });
  if (choice && !person && key.indexOf('@') === -1) {
    showStatusBanner('The people list has not loaded yet. Please retry.', 'error');
    return false;
  }
  var previous = node.assignedTo;
  var email = person ? String(person.email || '').toLowerCase() : key;
  node.assignedTo = email || null;
  node.assigneePersonId = person && person.personId ? person.personId : null;
  node.assignedBy = choice ? (currentUser || '') : null;
  node.sharedWith = MomentumCore.replaceAssignmentShare(node.sharedWith, previous, email);
  return true;
}

function applyAssignment(node, choice) {
  pushUndo();
  if (!applyAssignmentFields(node, choice)) return;
  scheduleSave(node);
  render();
}

function applyPicker(node, sectionId, assigneeChoice) {
  pushUndo();
  if (!applyAssignmentFields(node, assigneeChoice)) return;
  var targetParent = sectionId || null;
  node.parentId = targetParent;
  node.date = node.date || localDateTime();
  // Reposition in tree (under the chosen section, or at the end of root level)
  var curIdx = nodes.findIndex(function(x) { return x.id === node.id; });
  if (curIdx >= 0) nodes.splice(curIdx, 1);
  var insertAfter;
  if (targetParent) {
    var parentIdx = nodes.findIndex(function(x) { return x.id === targetParent; });
    var parentDesc = parentIdx >= 0 ? descendants(targetParent) : [];
    insertAfter = parentIdx;
    for (var di = parentIdx + 1; di < nodes.length; di++) {
      if (parentDesc.indexOf(nodes[di].id) > -1) insertAfter = di;
      else break;
    }
  } else {
    insertAfter = nodes.length - 1; // append at the end (bottom of root level)
  }
  node.order = orderBetween(insertAfter, insertAfter + 1);
  nodes.splice(insertAfter + 1, 0, node);
  if (sectionId) { collapsed[sectionId] = false; saveCollapsed(); }
  scheduleSave(node);
  focusId = node.id;
  render();
}

function moveTo(node, parentId) {
  applyPicker(node, parentId, node.assigneePersonId || node.assignedTo || null);
}

function assignTo(node, email) {
  applyAssignment(node, email);
}

function saveActiveInput() {
  // Save whatever the user is currently typing before any disruptive operation
  var inp = document.activeElement;
  if (inp && inp.classList.contains('node-input') && (inp.value.trim() || window.MomentumStaging)) {
    var n = nodes.find(function(x) { return x.id === inp.dataset.id; });
    if (n) {
      n.name = inp.value.trim();
      scheduleSave(n);
    }
  }
}

function clearSelection() {
  selectedIds.clear();
  updateSelectionStyles();
  // Reset mobile selection mode
  if (typeof selectionMode !== 'undefined') selectionMode = false;
}

function toggleSelect(id) {
  if (selectedIds.has(id)) {
    selectedIds.delete(id);
    if (selectedIds.size === 0) selectionMode = false;
  } else {
    selectedIds.add(id);
    selectionMode = true;
    lastSelectedId = id;
  }
  updateSelectionStyles();
}

function updateSelectionStyles() {
  document.querySelectorAll('.node-row').forEach(function(r) {
    var sel = selectedIds.has(r.dataset.id);
    r.classList.toggle('selected', sel);
    var btn = r.querySelector('.sel-btn');
    if (btn) btn.textContent = sel ? '●' : '○';
  });
  var bar = document.getElementById('selectBar');
  var hint = document.getElementById('hintBar');
  var count = document.getElementById('selectCount');
  var hasSelection = selectedIds.size > 0;
  if (bar) bar.style.display = hasSelection ? 'inline-flex' : 'none';
  if (hint) hint.style.display = hasSelection ? 'none' : '';
  if (count) count.textContent = selectedIds.size + ' selected';
}

function clearDropStyles() {
  document.querySelectorAll('.drop-above, .drop-below, .drop-child').forEach(function(el) {
    el.classList.remove('drop-above', 'drop-below', 'drop-child');
  });
}

function startDrag(e, id) {
  e.preventDefault();
  var el = document.getElementById('treeEl');
  var dragId = id;
  var dragOverId = null;
  var dropMode = null;
  var isDragging = false;
  var dragGhost = null;
  var dragStartX = e.clientX;
  var dragStartY = e.clientY;
  var autoScrollRAF = null;
  var lastMv = null;
  var SCROLL_ZONE = 60; // px from edge to start scrolling
  var SCROLL_SPEED = 12; // px per frame

  if (!selectedIds.has(dragId)) {
    selectedIds.clear();
    selectedIds.add(dragId);
    updateSelectionStyles();
  }

  function autoScroll() {
    if (!isDragging || !lastMv || !el) { autoScrollRAF = null; return; }
    var rect = el.getBoundingClientRect();
    var y = lastMv.clientY;
    var scrolled = false;
    if (y > rect.bottom - SCROLL_ZONE) {
      // Near bottom — scroll down
      var intensity = Math.min(1, (y - (rect.bottom - SCROLL_ZONE)) / SCROLL_ZONE);
      el.scrollTop += Math.ceil(SCROLL_SPEED * intensity);
      scrolled = true;
    } else if (y < rect.top + SCROLL_ZONE) {
      // Near top — scroll up
      var intensity = Math.min(1, ((rect.top + SCROLL_ZONE) - y) / SCROLL_ZONE);
      el.scrollTop -= Math.ceil(SCROLL_SPEED * intensity);
      scrolled = true;
    }
    if (scrolled) {
      // Re-evaluate drop target after scroll
      updateDropTarget(lastMv);
    }
    autoScrollRAF = requestAnimationFrame(autoScroll);
  }

  function updateDropTarget(mv) {
    if (!dragGhost) return;
    dragGhost.style.display = 'none';
    var target = document.elementFromPoint(mv.clientX, mv.clientY);
    dragGhost.style.display = '';
    var targetRow = target ? target.closest('.node-row') : null;
    clearDropStyles();
    if (targetRow && !selectedIds.has(targetRow.dataset.id)) {
      dragOverId = targetRow.dataset.id;
      var rect = targetRow.getBoundingClientRect();
      var y = mv.clientY - rect.top;
      var h = rect.height;
      dropMode = y < h * 0.28 ? 'above' : y > h * 0.72 ? 'below' : 'child';
      targetRow.classList.add('drop-' + dropMode);
    } else {
      dragOverId = null; dropMode = null;
    }
  }

  function onMouseMove(mv) {
    var dx = mv.clientX - dragStartX;
    var dy = mv.clientY - dragStartY;
    if (!isDragging && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      isDragging = true;
      dragGhost = document.createElement('div');
      dragGhost.style.cssText = 'position:fixed;pointer-events:none;background:var(--bg);border:1px solid var(--accent);border-radius:4px;padding:4px 10px;font-size:12px;color:var(--text);opacity:0.9;z-index:9999;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.15);';
      var names = [...selectedIds].map(function(sid) {
        var n = nodes.find(function(x) { return x.id === sid; });
        return n ? n.name : sid;
      }).join(', ');
      dragGhost.textContent = (selectedIds.size > 1 ? selectedIds.size + ' items: ' : '') + names.slice(0, 40) + (names.length > 40 ? '…' : '');
      document.body.appendChild(dragGhost);
      selectedIds.forEach(function(sid) {
        var r = el ? el.querySelector('[data-id="' + sid + '"]') : null;
        if (r) r.classList.add('dragging');
      });
      // Start auto-scroll loop
      autoScrollRAF = requestAnimationFrame(autoScroll);
    }
    if (!isDragging) return;
    lastMv = mv;
    dragGhost.style.left = (mv.clientX + 12) + 'px';
    dragGhost.style.top = (mv.clientY - 10) + 'px';
    updateDropTarget(mv);
  }

  function onMouseUp() {
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
    if (autoScrollRAF) { cancelAnimationFrame(autoScrollRAF); autoScrollRAF = null; }
    if (dragGhost) { dragGhost.remove(); dragGhost = null; }
    if (el) el.querySelectorAll('.dragging').forEach(function(r) { r.classList.remove('dragging'); });
    clearDropStyles();
    if (isDragging && dragId && dragOverId) {
      performDrop([...selectedIds], dragOverId, dropMode);
    }
    isDragging = false;
  }

  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
}

function performDrop(srcIds, tgtId, mode) {
  if (!Array.isArray(srcIds)) srcIds = [srcIds];

  var descOfSelected = new Set();
  srcIds.forEach(function(id) {
    descendants(id).forEach(function(d) {
      if (srcIds.indexOf(d) > -1) descOfSelected.add(d);
    });
  });

  // Cycle prevention: never drop a node into itself or one of its descendants.
  srcIds = srcIds.filter(function(id) {
    if (id === tgtId) return false;
    if (descendants(id).indexOf(tgtId) > -1) return false;
    if (descOfSelected.has(id)) return false;
    return true;
  });
  if (!srcIds.length) return;

  // Permission guard: only move nodes the current user can edit.
  srcIds = srcIds.filter(function(id) {
    var n = nodes.find(function(x) { return x.id === id; });
    return n && canEdit(n);
  });
  if (!srcIds.length) return;

  var tgt = nodes.find(function(n) { return n.id === tgtId; });
  if (!tgt) return;

  // Resolve the effective drop mode before mutating anything, so a rejected drop
  // leaves the data untouched.
  var isAssigned = (activeTab === 'assigned');
  if (mode === 'child' && isAssigned) mode = 'below';
  if (mode === 'child' && !canEdit(tgt)) return; // cannot nest under a read-only node

  pushUndo();

  var allMoveIds = new Set();
  srcIds.forEach(function(id) {
    allMoveIds.add(id);
    descendants(id).forEach(function(d) { allMoveIds.add(d); });
  });
  var moveNodes = nodes.filter(function(n) { return allMoveIds.has(n.id); });
  nodes = nodes.filter(function(n) { return !allMoveIds.has(n.id); });

  var tgtIdx = nodes.findIndex(function(n) { return n.id === tgtId; });
  var newParentId, insertAt;

  if (mode === 'child') {
    newParentId = tgtId;
    insertAt = tgtIdx + descendants(tgtId).length + 1;
    collapsed[tgtId] = false;
    saveCollapsed();
  } else if (mode === 'above') {
    newParentId = tgt.parentId;
    insertAt = tgtIdx;
  } else { // below
    newParentId = tgt.parentId;
    insertAt = tgtIdx + descendants(tgtId).length + 1;
  }

  srcIds.forEach(function(id) {
    var n = moveNodes.find(function(x) { return x.id === id; });
    // Assigned-to-me is reorder-only; Today/All Tasks and Projects reparent.
    if (n && !isAssigned) n.parentId = newParentId;
  });

  nodes.splice.apply(nodes, [insertAt, 0].concat(moveNodes));

  srcIds.forEach(function(id) {
    var n = nodes.find(function(x) { return x.id === id; });
    if (n) {
      var idx = nodes.findIndex(function(x) { return x.id === id; });
      n.order = orderBetween(idx - 1, idx + 1);
      scheduleSave(n);
    }
  });

  render(activeTab === 'all');
  // Keep selection visible after move — user clears manually via × button
  updateSelectionStyles();
}

// ── Undo ──────────────────────────────────────────────────────────────────────
var undoStack = []; // each entry: {nodes: [...], collapsed: {...}}
var redoStack = [];
var MAX_UNDO = 30;

function pushUndo() {
  undoStack.push(MomentumCore.snapshotState(nodes, collapsed, activeTab, zoomedId));
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
}

function restoreHistoryState(target) {
  var keepListPosition = activeTab === 'all' && target.tab === 'all';
  bumpGeneration();
  queueState = MomentumCore.queueForRestore(queueState, nodes, target.nodes);
  nodes = target.nodes;
  collapsed = target.collapsed;
  Object.keys(queueState.saves).concat(Object.keys(queueState.deletes)).forEach(touchNode);
  persistQueue();
  if (target.tab && target.tab !== activeTab) {
    activeTab = target.tab;
    document.querySelectorAll('.tab').forEach(function(t) { t.classList.toggle('active', t.dataset.tab === activeTab); });
    document.querySelectorAll('.mobile-nav-btn').forEach(function(t) { t.classList.toggle('active', t.dataset.tab === activeTab); });
  }
  if (target.zoomedId !== undefined) { zoomedId = target.zoomedId; updateZoomCrumb(); }
  saveCollapsed();
  if (!queueIsEmpty()) armFlush();
  render(keepListPosition);
}

function undo() {
  if (!undoStack.length) return;
  redoStack.push(MomentumCore.snapshotState(nodes, collapsed, activeTab, zoomedId));
  if (redoStack.length > MAX_UNDO) redoStack.shift();
  restoreHistoryState(undoStack.pop());
}

function redo() {
  if (!redoStack.length) return;
  undoStack.push(MomentumCore.snapshotState(nodes, collapsed, activeTab, zoomedId));
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  restoreHistoryState(redoStack.pop());
}

// ── Mobile helpers ─────────────────────────────────────────────────────────
// Inject viewport meta directly into this document (Apps Script iframe)
(function() {
  // Viewport meta — inject multiple ways to ensure it takes effect in the iframe
  var vpContent = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
  if (!document.querySelector('meta[name="viewport"]')) {
    var m = document.createElement('meta');
    m.name = 'viewport'; m.content = vpContent;
    document.head.appendChild(m);
  } else {
    document.querySelector('meta[name="viewport"]').content = vpContent;
  }
  // Force html/body to not overflow
  var s = document.createElement('style');
  s.textContent = 'html,body{max-width:100%!important;overflow-x:hidden!important;}';
  document.head.appendChild(s);

  // Pre-inject mobile styles — will be activated by adding class to <style> id
  // We inject immediately so they're ready before any render
  var ms = document.getElementById('mobileStyleTag');
  if (!ms) {
    ms = document.createElement('style');
    ms.id = 'mobileStyleTag';
    ms.setAttribute('media', 'not all'); // disabled by default
    document.head.appendChild(ms);
  }
  ms.textContent = '.node-display{font-size:17px!important;padding:9px 4px!important;line-height:1.6!important}' +
    '.node-display.is-section{font-size:18px!important;font-weight:600!important}' +
    '.node-input{font-size:17px!important;padding:9px 4px!important;line-height:1.6!important}' +
    '.node-row{min-height:44px!important;align-items:center!important}' +
    '.node-check{width:22px!important;height:22px!important;margin-top:0!important;margin-right:10px!important;flex-shrink:0!important;align-self:center!important}' +
    '.mobile-zoom-btn{display:flex!important;align-items:center!important;font-size:16px!important;padding:6px 8px!important;color:var(--text3)!important;align-self:center!important}' +
    '.today-badge,.assignee-badge{font-size:13px!important;padding:3px 8px!important;align-self:center!important}' +
    '.section-icon{width:26px!important;height:26px!important;margin-right:8px!important;align-self:center!important}' + '.section-icon svg{width:26px!important;height:26px!important}' + '.mobile-nav{display:block!important;height:130px!important}' +
    '.mobile-nav-inner{display:flex!important;height:130px!important}' +
    '.mobile-nav-btn{font-size:22px!important;flex:1!important;display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;gap:8px!important}' +
    '.mobile-nav-btn svg{width:24px!important;height:24px!important}' +
    '.tabs{display:none!important}' +
    '.drag-handle{display:none!important}' +
    '.sel-btn{display:none!important}' +
    '.act-btn{display:none!important}' +
    'body{padding:0!important}' + '.toolbar{height:70px!important;font-size:22px!important}' + '.toolbar button{font-size:22px!important;padding:8px 16px!important}' + '.user-pill{font-size:20px!important;padding:6px 14px!important}' +
    '.app{max-width:100%!important;height:100dvh!important;border-radius:0!important;border:none!important;box-shadow:none!important}' +
    '.hint-bar{display:none!important}' +
    '#collapseBtn{display:none!important}';

  // Favicon — inline SVG as data URI, works as tab icon + home screen icon
  var svgIcon = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
      '<rect width="64" height="64" rx="14" fill="#1a1a1a"/>',
      '<text x="32" y="46" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif"',
        ' font-size="38" font-weight="700" fill="white" text-anchor="middle">M</text>',
    '</svg>'
  ].join('');
  var svgDataUri = 'data:image/svg+xml,' + encodeURIComponent(svgIcon);

  // Standard favicon
  if (!document.querySelector('link[rel="icon"]')) {
    var link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/svg+xml';
    link.href = svgDataUri;
    document.head.appendChild(link);
  }

  // Apple touch icon (home screen on iOS)
  if (!document.querySelector('link[rel="apple-touch-icon"]')) {
    // For iOS we need a PNG — use a canvas to convert SVG → PNG
    var img = new Image();
    img.onload = function() {
      var canvas = document.createElement('canvas');
      canvas.width = 180; canvas.height = 180;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 180, 180);
      var pngUri = canvas.toDataURL('image/png');
      var appleLink = document.createElement('link');
      appleLink.rel = 'apple-touch-icon';
      appleLink.href = pngUri;
      document.head.appendChild(appleLink);
    };
    img.src = svgDataUri;
  }

  // PWA meta tags for standalone mode
  var metas = [
    { name: 'apple-mobile-web-app-capable', content: 'yes' },
    { name: 'apple-mobile-web-app-title', content: 'Momentum' },
    { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
    { name: 'theme-color', content: '#1a1a1a' },
  ];
  metas.forEach(function(def) {
    if (!document.querySelector('meta[name="' + def.name + '"]')) {
      var m = document.createElement('meta');
      m.name = def.name; m.content = def.content;
      document.head.appendChild(m);
    }
  });
})();

// Mobile detection and layout — applied directly via inline styles to bypass iframe CSS issues
var isMobile = false;

var mobileShowMoreObserver = null;
var mobileShowMoreResizeObserver = null;
function stopMobileShowMore() {
  if (mobileShowMoreObserver) mobileShowMoreObserver.disconnect();
  if (mobileShowMoreResizeObserver) mobileShowMoreResizeObserver.disconnect();
  mobileShowMoreObserver = mobileShowMoreResizeObserver = null;
}

function measureMobileShowMore(displays, buttons) {
  var updates = [];
  displays.forEach(function(el) {
    var btn = buttons.get(el.dataset.disp);
    if (btn && !el.classList.contains('expanded')) {
      updates.push({ button: btn, needed: el.scrollHeight > el.clientHeight + 2 });
    }
  });
  updates.forEach(function(update) {
    update.button.classList.toggle('needed', update.needed);
  });
}

function updateMobileShowMore(treeEl) {
  stopMobileShowMore();
  var buttons = new Map();
  treeEl.querySelectorAll('[data-showmore]').forEach(function(btn) {
    buttons.set(btn.dataset.showmore, btn);
  });
  if (treeEl.classList && treeEl.classList.contains('defer-rows')) {
    var nearby = new Set();
    var observer = new window.IntersectionObserver(function(entries) {
      if (mobileShowMoreObserver !== observer) return; // superseded render
      entries.forEach(function(entry) {
        var display = entry.target.querySelector('.node-display');
        if (!display) return;
        if (entry.isIntersecting) nearby.add(display); else nearby.delete(display);
      });
      measureMobileShowMore(nearby, buttons);
    }, { root: treeEl, rootMargin: '300px 0px' });
    mobileShowMoreObserver = observer;
    treeEl.querySelectorAll('.node-row').forEach(function(row) { observer.observe(row); });
    if (typeof window.ResizeObserver === 'function') {
      mobileShowMoreResizeObserver = new window.ResizeObserver(function() {
        if (mobileShowMoreObserver === observer) measureMobileShowMore(nearby, buttons);
      });
      mobileShowMoreResizeObserver.observe(treeEl);
    }
  } else {
    // Batch reads before writes, including the fallback for older browsers.
    var displays = treeEl.querySelectorAll('.node-display');
    measureMobileShowMore(displays, buttons);
    if (typeof window.ResizeObserver === 'function') {
      var resize = new window.ResizeObserver(function() {
        if (mobileShowMoreResizeObserver === resize) measureMobileShowMore(displays, buttons);
      });
      mobileShowMoreResizeObserver = resize;
      resize.observe(treeEl);
    }
  }
}

function applyMobileStyles() {
  // Apply is-mobile class for CSS rules
  [document.documentElement, document.body].forEach(function(el) {
    if (el) el.classList.toggle('is-mobile', isMobile);
  });

  var app = document.getElementById('app');
  var nav = document.getElementById('mobileNav');
  var fab = document.getElementById('mobileFab');
  var treeEl = document.getElementById('treeEl');
  var toolbar = document.querySelector('.toolbar');
  var tabs = document.querySelector('.tabs');
  var hintBar = document.getElementById('hintBar');
  var collapseBtn = document.getElementById('collapseBtn');
  var body = document.body;

  if (isMobile) {
    // Body and app — full screen, no padding/card
    if (body) { body.style.padding = '0'; body.style.background = 'var(--bg)'; body.style.alignItems = 'stretch'; }
    if (app) { app.style.maxWidth = '100%'; app.style.height = '100dvh'; app.style.borderRadius = '0'; app.style.border = 'none'; app.style.boxShadow = 'none'; app.style.margin = '0'; }
    // Toolbar
    if (toolbar) { toolbar.style.height = '48px'; toolbar.style.padding = '0 10px'; toolbar.style.fontSize = '14px'; }
    if (hintBar) hintBar.style.display = 'none';
    if (collapseBtn) collapseBtn.style.display = 'none';
    // Make toolbar buttons and pills bigger on mobile
    document.querySelectorAll('.toolbar button').forEach(function(b) {
      b.style.fontSize = '14px'; b.style.padding = '5px 12px';
    });
    var searchBtn = document.getElementById('searchBtn');
    if (searchBtn) searchBtn.style.display = 'none';
    // Make undo/redo prominent in mobile toolbar
    var undoBtn = document.getElementById('undoBtn');
    var redoBtn = document.getElementById('redoBtn');
    if (undoBtn) { undoBtn.style.fontSize = '18px'; undoBtn.style.padding = '5px 10px'; }
    if (redoBtn) { redoBtn.style.fontSize = '18px'; redoBtn.style.padding = '5px 10px'; }
    // Avatar is already set — just resize for mobile
    var avatar = document.getElementById('userAvatar');
    if (avatar) { avatar.style.width = '34px'; avatar.style.height = '34px'; avatar.style.fontSize = '15px'; }
    var syncDot = document.getElementById('syncDot');
    if (syncDot) { syncDot.style.width = '14px'; syncDot.style.height = '14px'; }
    // Hide top tabs, show bottom nav
    if (tabs) tabs.style.display = 'none';
    if (nav) { nav.style.display = 'block'; nav.style.height = '60px'; nav.style.flexShrink = '0'; nav.style.width = '100%'; nav.style.borderTop = '1px solid var(--border2)'; nav.style.background = 'var(--bg)'; }
    // Nav inner
    var navInner = nav ? nav.querySelector('.mobile-nav-inner') : null;
    if (navInner) { navInner.style.display = 'flex'; navInner.style.height = '60px'; navInner.style.width = '100%'; }
    // Nav buttons
    if (nav) nav.querySelectorAll('.mobile-nav-btn').forEach(function(btn) {
      btn.style.flex = '1'; btn.style.display = 'flex'; btn.style.flexDirection = 'column';
      btn.style.alignItems = 'center'; btn.style.justifyContent = 'center';
      btn.style.gap = '4px'; btn.style.fontSize = '11px'; btn.style.fontWeight = '500';
      btn.style.border = 'none'; btn.style.background = 'none'; btn.style.padding = '8px 4px';
    });
    // Nav SVGs
    if (nav) nav.querySelectorAll('.mobile-nav-btn svg').forEach(function(svg) {
      svg.style.width = '24px'; svg.style.height = '24px';
    });
    // FAB
    if (fab) { fab.style.display = 'flex'; fab.style.position = 'absolute'; fab.style.bottom = '120px'; fab.style.right = '16px'; fab.style.width = '52px'; fab.style.height = '52px'; fab.style.fontSize = '26px'; fab.style.borderRadius = '50%'; fab.style.background = 'var(--accent)'; fab.style.color = 'var(--bg)'; fab.style.border = 'none'; fab.style.alignItems = 'center'; fab.style.justifyContent = 'center'; fab.style.zIndex = '51'; fab.style.boxShadow = '0 4px 20px rgba(0,0,0,0.3)'; fab.style.cursor = 'pointer'; }
    // Tree
    if (treeEl) treeEl.style.paddingBottom = '16px';
    // Activate mobile stylesheet
    var mst = document.getElementById('mobileStyleTag');
    if (mst) mst.removeAttribute('media');
    // Apply font sizes directly to all node text elements
    // (CSS class may lose specificity battle inside Apps Script iframe)
    if (treeEl) {
      treeEl.querySelectorAll('.node-row').forEach(function(el) {
        el.style.alignItems = 'center'; el.style.minHeight = '44px';
      });
      treeEl.querySelectorAll('.node-display').forEach(function(el) {
        el.style.fontSize = el.classList.contains('is-section') ? '18px' : '17px';
        el.style.padding = '9px 4px'; el.style.lineHeight = '1.6'; el.style.alignSelf = 'center';
      });
      treeEl.querySelectorAll('.node-input').forEach(function(el) {
        el.style.fontSize = el.classList.contains('is-section') ? '18px' : '17px';
        el.style.padding = '9px 4px'; el.style.lineHeight = '1.6';
      });
      treeEl.querySelectorAll('.node-check').forEach(function(el) {
        el.style.width = '22px'; el.style.height = '22px';
        el.style.marginTop = '0'; el.style.marginRight = '10px';
        el.style.flexShrink = '0'; el.style.alignSelf = 'center';
      });
      treeEl.querySelectorAll('.mobile-zoom-btn').forEach(function(el) {
        el.style.display = 'flex'; el.style.alignItems = 'center';
        el.style.fontSize = '16px'; el.style.padding = '6px 8px';
        el.style.alignSelf = 'center';
      });
      treeEl.querySelectorAll('.section-icon').forEach(function(el) {
        el.style.marginTop = '0'; el.style.width = '26px'; el.style.height = '26px';
        el.style.marginRight = '8px'; el.style.alignSelf = 'center';
        var svg = el.querySelector('svg'); if (svg) { svg.style.width = '26px'; svg.style.height = '26px'; }
      });
      treeEl.querySelectorAll('.today-badge, .assignee-badge').forEach(function(el) {
        el.style.fontSize = '13px'; el.style.padding = '3px 8px';
        el.style.marginTop = '0'; el.style.alignSelf = 'center';
      });
      // Measure using the final text, checkbox and badge sizes, then write.
      updateMobileShowMore(treeEl);
    }
  } else {
    // Reset to desktop
    stopMobileShowMore();
    if (body) { body.style.padding = ''; body.style.background = ''; body.style.alignItems = ''; }
    if (app) { app.style.maxWidth = ''; app.style.height = ''; app.style.borderRadius = ''; app.style.border = ''; app.style.boxShadow = ''; app.style.margin = ''; }
    if (toolbar) { toolbar.style.height = ''; toolbar.style.padding = ''; toolbar.style.fontSize = ''; }
    if (hintBar) hintBar.style.display = '';
    if (collapseBtn) collapseBtn.style.display = '';
    if (tabs) tabs.style.display = '';
    if (nav) nav.style.display = '';
    if (fab) fab.style.display = '';
    if (treeEl) treeEl.style.paddingBottom = '';
    // Deactivate mobile style tag
    var mst = document.getElementById('mobileStyleTag');
    if (mst) mst.setAttribute('media', 'not all');
    // Reset toolbar buttons
    document.querySelectorAll('.toolbar button').forEach(function(b) {
      b.style.fontSize = ''; b.style.padding = '';
    });
    var avatar = document.getElementById('userAvatar');
    if (avatar) { avatar.style.width = '28px'; avatar.style.height = '28px'; avatar.style.fontSize = '13px'; }
  }
}

// Mobile keyboard accessory bar — show/hide above the keyboard while editing.
// On desktop these are no-ops because the bar is hidden via CSS (.is-mobile gate).
function showKbBar(inp) {
  if (!isMobile) return;
  var bar = document.getElementById('kbBar');
  if (bar) bar.classList.add('active');
}
function hideKbBar() {
  var bar = document.getElementById('kbBar');
  if (bar) bar.classList.remove('active');
}
// Wire the bar's buttons once. Idempotent — re-runs are safe.
var _kbBarInited = false;
function initKbBar() {
  if (_kbBarInited) return;
  _kbBarInited = true;
  var get = function(id) { return document.getElementById(id); };
  var activeInput = function() {
    var el = document.activeElement;
    return el && el.classList && el.classList.contains('node-input') ? el : null;
  };
  // Use mousedown to fire BEFORE blur so we can synthesise the right keystroke
  var fire = function(key, opts) {
    var inp = activeInput();
    if (!inp) return;
    var ev = new KeyboardEvent('keydown', Object.assign({ key: key, bubbles: true, cancelable: true }, opts || {}));
    inp.dispatchEvent(ev);
  };
  var btn;
  if ((btn = get('kbIndent')))  btn.onmousedown = function(e) { e.preventDefault(); fire('Tab'); };
  if ((btn = get('kbOutdent'))) btn.onmousedown = function(e) { e.preventDefault(); fire('Tab', { shiftKey: true }); };
  if ((btn = get('kbUp')))      btn.onmousedown = function(e) { e.preventDefault(); fire('ArrowUp'); };
  if ((btn = get('kbDown')))    btn.onmousedown = function(e) { e.preventDefault(); fire('ArrowDown'); };
  if ((btn = get('kbToday')))   btn.onmousedown = function(e) {
    e.preventDefault();
    var inp = activeInput();
    if (!inp) return;
    var n = nodes.find(function(x){ return x.id === inp.dataset.id; });
    if (n && !n.isSection) { pushUndo(); setTaskToday(n); render(); }
  };
  if ((btn = get('kbDone'))) btn.onmousedown = function(e) {
    e.preventDefault();
    var inp = activeInput();
    if (inp) inp.blur();
  };
}

function checkMobile() {
  var ua = navigator.userAgent || navigator.vendor || window.opera || '';
  var uaMobile = /android|webos|iphone|ipad|ipod|blackberry|iemobile|opera mini|mobile/i.test(ua);
  var hasTouch = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0);
  var narrowWindow = window.innerWidth > 0 && window.innerWidth <= 900;
  // Mobile = phone UA, OR (touch device AND narrow screen)
  // Do NOT use hasTouch alone — touch-screen laptops/PCs would trigger mobile mode
  isMobile = uaMobile || (hasTouch && narrowWindow) || (narrowWindow && !hasTouch && window.innerWidth <= 640);
  applyMobileStyles();
}

// Run after DOM is ready
// A rebuild can detach the original touch target, so touchend may never
// reach the list. Cancel before replacing any row, even during a long press.
var cancelMobileGesture = function() {};
function attachMobileSwipe() {
  if (!isMobile) return;
  var treeEl = document.getElementById('treeEl');
  if (!treeEl || treeEl._swipeInited) return;
  treeEl._swipeInited = true;

  // ── Constants ──────────────────────────────────────────────────────────────
  var LONG_PRESS_MS  = 650;   // hold duration to trigger select or drag (longer than browser's ~500ms native menu)
  var MOVE_CANCEL_PX = 20;    // movement that cancels a long press
  var TAP_MAX_PX = 35;         // max movement to still count as a tap
  var SWIPE_MIN_PX   = 60;    // horizontal swipe threshold for action sheet

  // ── State ──────────────────────────────────────────────────────────────────
  // Gesture phases:
  //   'idle'           — no touch active
  //   'pressing'       — finger down, waiting (long press not yet fired)
  //   'range-select'   — long press fired in select mode, finger dragging to range-select
  //   'drag'           — long press fired in selection mode (2nd press), dragging items
  //   'swipe'          — horizontal left swipe for action sheet
  var phase = 'idle';
  var startX = 0, startY = 0;
  var activeRow = null;
  var longTimer = null;
  var dragGhostEl = null;
  var dropRow = null, dropMode = null;
  var dragIds = []; // snapshot of selected IDs at drag start

  function vibrate() { try { navigator.vibrate && navigator.vibrate(45); } catch(e){} }


  function cancelTimer() {
    if (longTimer) { clearTimeout(longTimer); longTimer = null; }
  }

  // ── Ghost for drag ─────────────────────────────────────────────────────────
  function createGhost(x, y) {
    dragGhostEl = document.createElement('div');
    var ids = dragIds.length ? dragIds : [...selectedIds];
    var names = ids.map(function(sid) {
      var n = nodes.find(function(x){ return x.id === sid; });
      return n ? (n.name || '…') : sid;
    }).join(', ');
    dragGhostEl.textContent = (ids.length > 1 ? ids.length + ' items' : names.slice(0, 50));
    dragGhostEl.style.cssText = 'position:fixed;pointer-events:none;background:var(--bg);border:2.5px solid var(--accent);border-radius:10px;padding:10px 18px;font-size:22px;color:var(--text);opacity:0.93;z-index:9999;white-space:nowrap;box-shadow:0 6px 24px rgba(0,0,0,0.25);max-width:75vw;overflow:hidden;text-overflow:ellipsis;';
    dragGhostEl.style.left = (x + 20) + 'px';
    dragGhostEl.style.top  = (y - 30) + 'px';
    document.body.appendChild(dragGhostEl);
    var idsToMark = dragIds.length ? dragIds : [...selectedIds];
    idsToMark.forEach(function(sid) {
      var r = treeEl.querySelector('[data-id="' + sid + '"]');
      if (r) r.classList.add('dragging');
    });
  }

  function destroyGhost() {
    if (dragGhostEl) { dragGhostEl.remove(); dragGhostEl = null; }
    treeEl.querySelectorAll('.dragging').forEach(function(r) { r.classList.remove('dragging'); });
    clearDropStyles();
    dragIds = [];
  }

  var scrollFrame = null, pointerX, pointerY, lastFrame = null;
  function stopEdgeScroll() {
    if (scrollFrame !== null) window.cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
    lastFrame = null;
  }
  function edgeSpeed(bounds, y) {
    var zone = Math.min(90, bounds.height / 3);
    if (!zone) return 0;
    var past = y - Math.max(bounds.top + zone, Math.min(bounds.bottom - zone, y));
    return 840 * Math.max(-1, Math.min(1, past / zone));
  }
  function scrollAtEdge(now) {
    scrollFrame = null;
    if (phase !== 'drag' || !activeRow || !treeEl.contains(activeRow)) {
      cancelMobileGesture();
      return;
    }
    var speed = edgeSpeed(treeEl.getBoundingClientRect(), pointerY);
    if (!speed) return;
    var before = treeEl.scrollTop;
    var elapsed = lastFrame === null ? 16 : Math.min(40, now - lastFrame);
    lastFrame = now;
    treeEl.scrollTop += Math.sign(speed) * Math.max(1, Math.abs(speed) * elapsed / 1000);
    updateDrop(pointerX, pointerY);
    if (treeEl.scrollTop !== before) scrollFrame = requestAnimationFrame(scrollAtEdge);
    else stopEdgeScroll();
  }
  function moveDrag(x, y) {
    pointerX = x;
    pointerY = y;
    updateDrop(x, y);
    if (!edgeSpeed(treeEl.getBoundingClientRect(), y)) stopEdgeScroll();
    else if (scrollFrame === null) scrollFrame = requestAnimationFrame(scrollAtEdge);
  }

  function updateDrop(cx, cy) {
    if (dragGhostEl) {
      dragGhostEl.style.left = (cx + 20) + 'px';
      dragGhostEl.style.top  = (cy - 30) + 'px';
    }
    // The ghost has pointer-events:none. Hit-test after each scroll step.
    var el = document.elementFromPoint(cx, cy);
    var tRow = el ? el.closest('.node-row') : null;
    if (dropRow) dropRow.classList.remove('drop-' + dropMode);
    if (tRow && treeEl.contains(tRow) && !selectedIds.has(tRow.dataset.id)) {
      dropRow = tRow;
      var rect = tRow.getBoundingClientRect();
      var relY = cy - rect.top;
      dropMode = relY < rect.height * 0.28 ? 'above' : relY > rect.height * 0.72 ? 'below' : 'child';
      tRow.classList.add('drop-' + dropMode);
    } else {
      dropRow = null; dropMode = null;
    }
  }

  // ── TOUCHSTART ─────────────────────────────────────────────────────────────
  treeEl.addEventListener('touchstart', function(e) {
    // Safety: if a ghost is stuck on screen, clean it up first
    if (dragGhostEl) { cleanupDrag(); phase = 'idle'; }
    if (e.touches.length !== 1) { cancelTimer(); phase = 'idle'; return; }
    var t = e.touches[0];
    startX = t.clientX; startY = t.clientY;
    // Don't intercept actual buttons and controls
    if (e.target.closest('button,.toggle,[data-showmore],.kb-bar,input[type=checkbox]')) return;
    activeRow = e.target.closest('.node-row');
    if (!activeRow) return;

    phase = 'pressing';

    longTimer = setTimeout(function() {
      longTimer = null;
      vibrate();
      var nodeId = activeRow ? activeRow.dataset.id : null;
      if (!nodeId) return;
      // If a textarea is open, close it first (discard focus, keep content)
      if (document.activeElement && document.activeElement.tagName === 'TEXTAREA') {
        suppressBlur = true;
        document.activeElement.blur();
        setTimeout(function() { suppressBlur = false; }, 100);
      }
      if (selectionMode) {
        // ── Second long press while in selection mode → START DRAG ──────────
        // Ensure the pressed item is included in the drag
        if (!selectedIds.has(nodeId)) {
          selectedIds.add(nodeId);
        }
        // Snapshot all selected IDs so taps during drag don't change the set
        dragIds = [...selectedIds];
        phase = 'drag';
        createGhost(startX, startY);
      } else {
        // ── First long press → enter selection mode ─────────────────────────
        selectedIds.clear();
        selectedIds.add(nodeId);
        updateSelectionStyles();
        selectionMode = true;
        phase = 'range-select';
      }
    }, LONG_PRESS_MS);

  }, { passive: true });

  // ── TOUCHMOVE ──────────────────────────────────────────────────────────────
  treeEl.addEventListener('touchmove', function(e) {
    if (e.touches.length !== 1) return;
    var t = e.touches[0];
    var dx = t.clientX - startX;
    var dy = t.clientY - startY;
    var dist = Math.sqrt(dx*dx + dy*dy);

    if (phase === 'drag') {
      e.preventDefault();
      moveDrag(t.clientX, t.clientY);
      return;
    }

    if (phase === 'range-select') {
      e.preventDefault();
      // Extend selection to all rows between anchor and current finger
      var el = document.elementFromPoint(t.clientX, t.clientY);
      var tRow = el ? el.closest('.node-row') : null;
      if (tRow && activeRow) {
        var rows = [...treeEl.querySelectorAll('.node-row')];
        var si = rows.indexOf(activeRow), ei = rows.indexOf(tRow);
        if (si >= 0 && ei >= 0) {
          var lo = Math.min(si, ei), hi = Math.max(si, ei);
          selectedIds.clear();
          for (var i = lo; i <= hi; i++) {
            if (rows[i].dataset.id) selectedIds.add(rows[i].dataset.id);
          }
          updateSelectionStyles();
        }
      }
      return;
    }

    if (phase === 'pressing') {
      // Only cancel long press on horizontal movement (swipe gesture)
      // Vertical movement = user might be scrolling, still allow long press to fire
      var isHorizontalSwipe = Math.abs(dx) > MOVE_CANCEL_PX && Math.abs(dx) > Math.abs(dy) * 1.5;
      var isLargeMove = dist > 40; // very large movement = definitely not a hold
      if (isHorizontalSwipe || isLargeMove) {
        cancelTimer();
        if (!selectionMode && isHorizontalSwipe && dx < 0) {
          phase = 'swipe';
        } else {
          phase = 'idle';
        }
      }
    }

    if (phase === 'swipe' && activeRow) {
      if (dx < 0 && dx > -150) {
        activeRow.style.transform = 'translateX(' + dx + 'px)';
      }
    }

  }, { passive: false });

  // ── TOUCHEND ───────────────────────────────────────────────────────────────
  function cleanupDrag() {
    stopEdgeScroll();
    destroyGhost();
    dragIds = [];
    dropRow = null; dropMode = null;
  }

  treeEl.addEventListener('touchend', function(e) {
    cancelTimer();
    var t = e.changedTouches[0];
    var dx = t ? t.clientX - startX : 0;
    var dy = t ? t.clientY - startY : 0;
    var dist = Math.sqrt(dx*dx + dy*dy);
    var endPhase = phase;
    phase = 'idle';
    // Prevent click from firing after selection tap
    if (selectionMode && endPhase === 'pressing' && dist < TAP_MAX_PX) {
      e.preventDefault();
    }

    if (endPhase === 'drag') {
      var idsToMove = dragIds.length ? dragIds : [...selectedIds];
      // Ignore a stale target if layout changed since the last frame.
      if (t && dropRow) updateDrop(t.clientX, t.clientY);
      var dropTarget = dropRow, dropModeSnap = dropMode;
      cleanupDrag();
      if (dropTarget && dropModeSnap) {
        performDrop(idsToMove, dropTarget.dataset.id, dropModeSnap);
      }
      return;
    }

    if (endPhase === 'swipe' && activeRow) {
      activeRow.style.transform = '';
      activeRow.style.transition = 'transform 0.22s';
      setTimeout(function() { if (activeRow) activeRow.style.transition = ''; }, 250);
      if (dx < -SWIPE_MIN_PX) showMobileActionSheet(activeRow.dataset.id);
      activeRow = null;
      return;
    }

    if (endPhase === 'range-select') {
      // Long press just fired and finger lifted — stay in selection mode
      activeRow = null;
      return;
    }

    if ((endPhase === 'pressing') && dist < TAP_MAX_PX && activeRow) {
      if (selectionMode) {
        // In selection mode: tap toggles this node in/out of selection
        var nodeId = activeRow.dataset.id;
        if (selectedIds.has(nodeId)) selectedIds.delete(nodeId);
        else selectedIds.add(nodeId);
        updateSelectionStyles();
        if (selectedIds.size === 0) selectionMode = false;
        // Prevent the tap from also triggering click/focus on the row
        e.preventDefault && e.preventDefault();
      }
      // If not in selection mode, normal tap — let click bubble
    }

    activeRow = null;
  }, { passive: false });

  // touchcancel — system interrupted (notification, call, etc) — always clean up
  cancelMobileGesture = function() {
    cancelTimer();
    if (phase === 'drag' || dragGhostEl || scrollFrame !== null) cleanupDrag();
    if (activeRow && phase === 'swipe') activeRow.style.transform = '';
    phase = 'idle';
    activeRow = null;
  };
  treeEl.addEventListener('touchcancel', cancelMobileGesture);
  window.addEventListener('blur', cancelMobileGesture);
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) cancelMobileGesture();
  });
  document.addEventListener('touchstart', function(e) {
    if (e.touches.length > 1) cancelMobileGesture();
  }, { passive: true });

  // Tap outside tree clears selection
  document.addEventListener('touchstart', function(e) {
    if (!selectionMode) return;
    if (!e.target.closest('#treeEl, #selectBar, .mobile-nav, #kbBar')) {
      clearSelection();
      selectionMode = false;
    }
  }, { passive: true });
}

// Re-attach swipe after each render
var _origAttachEvents = attachEvents;
attachEvents = function(root) {
  _origAttachEvents(root);
  attachMobileSwipe();
};


document.addEventListener('keydown', function(e) {
  var inInput = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
  // Enter (not editing a task): create a new task and focus it
  if (e.key === 'Enter' && !inInput && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    addTodayTask();
    return;
  }
  // Ctrl+Shift+F or / (not in input): open search
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    openSearch();
    return;
  }
  if (e.key === '/' && !inInput) {
    e.preventDefault();
    openSearch();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
    e.preventDefault();
    undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
    e.preventDefault();
    redo();
    return;
  }
  // Alt+Left: back navigation
  if (e.altKey && e.key === 'ArrowLeft') {
    e.preventDefault();
    navBack();
    return;
  }

  // Ctrl+Shift+X: toggle today on focused node
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'X' || e.key === 'x')) {
    if (e.defaultPrevented) return; // The task editor already handled this shortcut.
    e.preventDefault();
    var focusedNode = nodes.find(function(n) { return n.id === focusId; });
    if (focusedNode && !focusedNode.isSection) {
      pushUndo();
      var inp2 = focusId ? document.getElementById('inp_' + focusId) : null;
      if (inp2 && inp2.value.trim()) focusedNode.name = inp2.value.trim();
      if (focusedNode.date && focusedNode.date.slice(0, 10) === TODAY) {
        removeTaskFromToday(focusedNode);
      } else {
        setTaskToday(focusedNode);
      }
      render();
    }
    return;
  }

  // Ctrl+Shift+C: collapse/expand focused node or all
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
    e.preventDefault();
    if (focusId) {
      // Toggle collapse of focused node
      if (children(focusId).length > 0) {
        collapsed[focusId] = !collapsed[focusId];
        saveCollapsed();
        render();
      }
    } else {
      collapseAll();
    }
    return;
  }

  // Ctrl+Shift+S: toggle section/task for all selected nodes (works even in textarea)
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'S' || e.key === 's') && selectedIds.size > 0) {
    e.preventDefault();
    pushUndo();
    selectedIds.forEach(function(id) {
      var n = nodes.find(function(x) { return x.id === id; });
      if (!n) return;
      n.isSection = !n.isSection;
      if (!n.isSection && !n.date) n.date = localDateTime();
      scheduleSave(n);
    });
    render();
    return;
  }
  // Delete/Backspace with selected nodes (not in input)
  if ((e.key === 'Delete' || e.key === 'Backspace') && !inInput && selectedIds.size > 0) {
    e.preventDefault();
    var names = [...selectedIds].map(function(id) {
      var n = nodes.find(x => x.id === id);
      return n ? '"' + (n.name || 'unnamed') + '"' : id;
    }).join(', ');
    var totalChildren = [...selectedIds].reduce(function(acc, id) {
      return acc + descendants(id).length;
    }, 0);
    var msg = 'Delete ' + selectedIds.size + ' item' + (selectedIds.size > 1 ? 's' : '') +
      (totalChildren > 0 ? ' and ' + totalChildren + ' child item' + (totalChildren === 1 ? '' : 's') : '') + '?';
    showDeleteConfirm(msg, function() {
      saveActiveInput();
      pushUndo();
      var toDelete = new Set();
      selectedIds.forEach(function(id) {
        toDelete.add(id);
        descendants(id).forEach(function(d) { toDelete.add(d); });
      });
      var snapToDelete = [...toDelete]; // capture before modifying nodes
      nodes = nodes.filter(function(n) { return !toDelete.has(n.id); });
      deleteRemote(null, snapToDelete);
      selectedIds.clear();
      updateSelectionStyles();
      render();
    });
  }
});

function showMobileActionSheet(nodeId) {
  var n = nodes.find(function(x) { return x.id === nodeId; });
  if (!n) return;
  var existing = document.getElementById('mobileSheet');
  if (existing) existing.remove();
  // Snapshot selected IDs at open time — they may get cleared before action fires
  var snapshotIds = (selectionMode && selectedIds.size > 0) ? [...selectedIds] : [nodeId];
  // Make sure the tapped node is included
  if (snapshotIds.indexOf(nodeId) === -1) snapshotIds.push(nodeId);

  var sheet = document.createElement('div');
  sheet.id = 'mobileSheet';
  sheet.style.cssText = 'position:fixed;inset:0;z-index:200;display:flex;flex-direction:column;justify-content:flex-end;';
  sheet.innerHTML =
    '<div style="flex:1;background:rgba(0,0,0,0.3);" id="sheetBackdrop"></div>' +
    '<div style="background:var(--bg);border-radius:16px 16px 0 0;padding:8px 0 32px;max-height:60vh;overflow-y:auto;">' +
      '<div style="width:36px;height:4px;background:var(--border2);border-radius:2px;margin:8px auto 16px;"></div>' +
      '<div style="padding:0 8px;font-size:12px;color:var(--text3);margin-bottom:4px;padding-left:20px;">' + esc(n.name||'').slice(0,40) + '</div>' +
      (canEdit(n) ? [
        !n.done ? '<button class="msa-btn" data-action="done">✓ Mark done</button>' : '<button class="msa-btn" data-action="undone">↩ Mark not done</button>',
        !n.isSection ? (n.watching ? '<button class="msa-btn" data-action="unwatch">👁 Stop watching</button>' : '<button class="msa-btn" data-action="watch">👁 Done &amp; watch</button>') : '',
        !n.isSection ? '<button class="msa-btn" data-action="today">📅 Schedule today</button>' : '',
        '<button class="msa-btn" data-action="section">' + (n.isSection ? '→ Convert to task' : '→ Convert to section') + '</button>',
        '<button class="msa-btn" data-action="move">↗ Move to section</button>',
        !n.isSection ? '<button class="msa-btn" data-action="assign">👤 Assign</button>' : '',
        isOwner(n) ? '<button class="msa-btn" data-action="share">🔗 Share</button>' : '',
        isOwner(n) ? '<button class="msa-btn" style="color:#e24b4a;" data-action="delete">✕ Delete</button>' : ''
      ].join('') : '<div style="padding:16px 20px;color:var(--text3);font-size:13px;">Read-only</div>') +
    '</div>';

  sheet.style.cssText += '';
  document.body.appendChild(sheet);

  // Add action button styles
  sheet.querySelectorAll('.msa-btn').forEach(function(btn) {
    btn.style.cssText = 'display:block;width:100%;padding:14px 20px;border:none;background:none;text-align:left;font-size:15px;font-family:inherit;color:var(--text);cursor:pointer;border-bottom:0.5px solid var(--border);';
    btn.onmousedown = function() { btn.style.background = 'var(--bg2)'; };
    btn.onmouseup = btn.onmouseleave = function() { btn.style.background = ''; };
  });

  sheet.querySelector('#sheetBackdrop').onclick = function() { sheet.remove(); };

  sheet.querySelectorAll('[data-action]').forEach(function(btn) {
    btn.onclick = function() {
      sheet.remove();
      var action = btn.dataset.action;
      if (action === 'section') {
        pushUndo();
        n.isSection = !n.isSection;
        if (!n.isSection && !n.date) n.date = localDateTime();
        scheduleSave(n);
        render();
      } else if (action === 'share') {
        showShare(nodeId);
      } else if (action === 'watch' || action === 'unwatch') {
        pushUndo();
        if (action === 'watch') {
          n.watching = true;
          if (!n.done) { n.done = true; n.completedDate = TODAY; }
        } else {
          n.watching = false;
        }
        scheduleSave(n);
        render(true);
      } else if (action === 'done' || action === 'undone') {
        pushUndo();
        var isDone = (action === 'done');
        // Apply to all selected nodes if in selection mode, otherwise just this node
        var targetIds = snapshotIds.length > 1 ? snapshotIds : [n.id];
        targetIds.forEach(function(tid) {
          var tn = nodes.find(function(x){ return x.id === tid; });
          if (!tn || tn.isSection) return;
          tn.done = isDone;
          tn.completedDate = isDone ? TODAY : null;
          if (!isDone) tn.watching = false; // un-done clears watch
          scheduleSave(tn);
          // Also mark descendants
          descendants(tid).forEach(function(did) {
            var dn = nodes.find(function(x){ return x.id === did; });
            if (dn && !dn.isSection) { dn.done = isDone; dn.completedDate = tn.completedDate; dn.watching = isDone ? dn.watching : false; scheduleSave(dn); }
          });
        });
        selectionMode = false;
        selectedIds.clear();
        render();
      } else if (action === 'today') {
        pushUndo();
        snapshotIds.forEach(function(tid) {
          var tn = nodes.find(function(x){ return x.id === tid; });
          if (tn && !tn.isSection) { setTaskToday(tn); }
        });
        render();
      } else if (action === 'move') {
        selectedIds.clear(); selectedIds.add(n.id); bulkMove();
      } else if (action === 'assign') {
        selectedIds.clear(); selectedIds.add(n.id); bulkAssign();
      } else if (action === 'delete') {
        var childCount = descendants(n.id).length;
        var msg = childCount ? 'Delete "' + (n.name||'item') + '" and ' + childCount + ' children?' : 'Delete "' + (n.name||'item') + '"?';
        showDeleteConfirm(msg, function() {
          var snapIds = [n.id].concat(descendants(n.id));
          nodes = nodes.filter(function(x){ return snapIds.indexOf(x.id) === -1; });
          deleteRemote(null, snapIds);
          render();
        });
      }
    };
  });
}

function switchUser() {
  if (window.MomentumStaging) return window.MomentumStaging.signOut();
  saveActiveInput();
  var done = function() {
    localStorage.removeItem('momentum_user_email');
    localStorage.removeItem('momentum_access_token');
    localStorage.removeItem('momentum_token_expiry');
    localStorage.removeItem('momentum_session_token');
    // Also clear the persistent queue — this user's queue should not carry over
    // to a different user account
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (QUEUE_KEY) localStorage.removeItem(QUEUE_KEY);
    QUEUE_KEY = null;
    queueOwner = null;
    syncAccountReady = false;
    queueState.saves = {};
    queueState.deletes = {};
    nodeTouched = {};
    currentUser = '';
    nodes = [];
    teamMembers = [];
    selectedIds.clear();
    lastPickedSection = undefined;
    lastPickedAssignee = null;
    if (typeof google !== 'undefined' && google.accounts && _googleAccessToken) {
      google.accounts.oauth2.revoke(_googleAccessToken, function() {});
    }
    _googleAccessToken = null;
    _momentumSessionToken = null;
    showSignIn();
  };
  // Flush before switching so the current user's work makes it to the sheet
  if (queueIsEmpty() && !batchInFlight) { done(); return Promise.resolve(true); }
  return flushNow(3000).then(function(saved) {
    if (saved) { done(); return true; }
    showStatusBanner('Could not switch accounts because changes are still saving. Your work is retained. Retry when connected.', 'error', 'Retry sync', function() { flushBatch(true); });
    return false;
  });
}

// Boot sequence:
//   1. Restore the persistent save queue (unsaved work from previous session / crash)
//   2. Verify auth via whoAmI
//   3. Fetch initial data (full replace if queue is empty; merge otherwise)
//   4. Flush the restored queue (runs in background, doesn't block app)
// No polling interval — we rely on visibilitychange for passive refresh.
function bootApp() {
  mlog('bootApp: invoked. token valid?', isTokenValid());
  // Restore only after whoAmI identifies the account that owns the queue.
  gsr('whoAmI').then(function(r) {
    mlog('bootApp: whoAmI result=', r);
    if (r && r.email) {
      loadQueue(r.email);
      syncAccountReady = true;
      currentUser = r.email;
      localStorage.setItem('momentum_user_email', r.email);
      if (r.sessionToken) {
        _momentumSessionToken = r.sessionToken;
        localStorage.setItem('momentum_session_token', r.sessionToken);
      }
      var pill = document.getElementById('userPill');
      if (pill) pill.textContent = currentUser;
      mlog('bootApp: about to fetchAll(initial=', queueIsEmpty(), ')');
      fetchAll(queueIsEmpty()).then(function() {
        mlog('bootApp: fetchAll completed. queueSize=', queueSize());
        if (!queueIsEmpty()) armFlush();
      }).catch(function(e) {
        merror('bootApp: fetchAll failed:', e && e.message);
      });
    } else {
      mwarn('bootApp: whoAmI returned no email');
    }
  }).catch(function(e) {
    merror('bootApp: whoAmI failed:', e && e.message);
    var msg = (e && e.message) || 'Unknown error';
    if (msg === 'Not authenticated' || msg === 'Unauthorized') {
      mlog('bootApp: authentication required; waiting for explicit sign-in');
      localStorage.removeItem('momentum_access_token');
      localStorage.removeItem('momentum_token_expiry');
      localStorage.removeItem('momentum_session_token');
      _googleAccessToken = null;
      _momentumSessionToken = null;
      handleAuthFailure();
    } else {
      mwarn('bootApp: showing connection error UI for:', msg);
      var tree = document.getElementById('treeEl');
      if (tree) {
        tree.innerHTML =
          '<div class="empty" role="alert" style="padding:32px;"><strong>Momentum could not connect</strong><br>' + esc(msg) +
          '<br><br><button onclick="bootApp()" style="padding:8px 20px;border:none;border-radius:8px;background:var(--accent);color:var(--bg);cursor:pointer;font-size:14px;">Retry</button></div>';
      }
      showApp();
    }
  });
}

// Register service worker for PWA
if ('serviceWorker' in navigator && !window.MomentumStaging) {
  var refreshingForUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', function() {
    if (refreshingForUpdate) return;
    refreshingForUpdate = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js').then(function(reg) {
    function offerUpdate(worker) {
      showStatusBanner('A new version of Momentum is ready.', 'success', 'Update now', function() {
        worker.postMessage({ type: 'SKIP_WAITING' });
      });
    }
    if (reg.waiting) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', function() {
      var worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', function() {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });
    reg.update();
  }).catch(function(e) {
    console.log('SW registration failed:', e);
  });
}

document.addEventListener('DOMContentLoaded', function() {
  checkMobile();
  updateLastSyncLabel();
  refreshToday();
  setInterval(function() { if (!document.hidden) refreshToday(); }, 30000);
  setTimeout(function() { checkMobile(); updateLastSyncLabel(); }, 300);
  setTimeout(function() { checkMobile(); updateLastSyncLabel(); }, 1000);
  var initialHideDoneBtn = document.getElementById('hideDoneBtn');
  if (initialHideDoneBtn) {
    initialHideDoneBtn.textContent = hideDone ? 'Show done' : 'Hide done';
    initialHideDoneBtn.setAttribute('aria-pressed', hideDone ? 'true' : 'false');
  }
  document.querySelectorAll('.tab').forEach(function(t) {
    t.onclick = function() {
      pushNav();
      activeTab = t.dataset.tab;
      if (activeTab !== 'tree') zoomedId = null;
      document.querySelectorAll('.tab').forEach(function(x) { x.classList.remove('active'); x.setAttribute('aria-selected', 'false'); });
      t.classList.add('active');
      t.setAttribute('aria-selected', 'true');
      updateZoomCrumb();
      render();
    };
  });

  // Wire mobile nav buttons
  document.querySelectorAll('.mobile-nav-btn[data-tab]').forEach(function(btn) {
    btn.onclick = function() {
      pushNav();
      activeTab = btn.dataset.tab;
      if (activeTab !== 'tree') zoomedId = null;
      document.querySelectorAll('.mobile-nav-btn').forEach(function(x) { x.classList.remove('active'); });
      btn.classList.add('active');
      updateZoomCrumb();
      render();
    };
  });
  document.getElementById('collapseBtn').onclick = collapseAll;

  // Wire search bar
  var searchInp = document.getElementById('searchInput');
  if (searchInp) {
    searchInp.addEventListener('input', function() { runSearch(searchInp.value); });
    searchInp.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { clearSearch(); searchInp.blur(); }
      if (e.key === 'Enter') { e.shiftKey ? searchPrev() : searchNext(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); searchNext(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); searchPrev(); }
    });
  }
  var btnNext = document.getElementById('searchNext');
  if (btnNext) btnNext.onclick = function() { searchNext(); };
  var btnPrev = document.getElementById('searchPrev');
  if (btnPrev) btnPrev.onclick = function() { searchPrev(); };
  var btnClear = document.getElementById('searchClear');
  if (btnClear) btnClear.onclick = function() { clearSearch(); if (searchInp) searchInp.focus(); };
  // Refresh whenever the window/tab is re-activated (PC alt-tab fires `focus`;
  // mobile tab-switch and PC tab-switch fire `visibilitychange`). A small 2s
  // cooldown guards against the two events firing back-to-back on the same
  // activation, but is short enough to feel "every time" to the user.
  var lastVisibleFetch = Date.now(); // boot fetch counts as the first
  function onWindowActivated(source) {
    if (document.hidden) return;
    refreshToday();
    if (!queueOwner) return;
    // If we have queued work, flush it rather than fetching
    if (!queueIsEmpty()) { flushBatch(); return; }
    // Tiny cooldown to coalesce simultaneous focus + visibilitychange
    if (Date.now() - lastVisibleFetch < 2000) return;
    lastVisibleFetch = Date.now();
    mlog('refresh on', source);
    fetchAll(false); // reconcile mode — protects in-progress edits
  }
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
      // Tab losing focus — flush queue synchronously if there's work to do.
      if (!queueIsEmpty() && !batchInFlight) flushBatch();
      return;
    }
    onWindowActivated('visibilitychange');
  });
  window.addEventListener('focus', function() { onWindowActivated('focus'); });
  // Best-effort flush on page close. Queue is persisted to localStorage so
  // worst case we retry on next boot — this just speeds things up.
  window.addEventListener('beforeunload', function() {
    if (!queueIsEmpty() && !batchInFlight) flushBatch();
  });
  window.addEventListener('pagehide', function() {
    if (!queueIsEmpty() && !batchInFlight) flushBatch();
  });
  // Boot with a valid saved token. If it expired, wait for the user to click
  // Sign in so Google never opens an unexpected background popup.
  function gsiReady() {
    return typeof google !== 'undefined' && google.accounts && google.accounts.oauth2;
  }
  function bootDecision() {
    var v = isTokenValid();
    var hasSession = !!_momentumSessionToken;
    var stored = !!_googleAccessToken;
    var expiry = _tokenExpiry ? new Date(_tokenExpiry).toLocaleTimeString() : 'none';
    mlog('bootDecision: tokenValid=', v, 'session=', hasSession, 'storedToken=', stored, 'expiry=', expiry, 'GSI ready=', gsiReady());
    if (v || hasSession) {
      mlog('bootDecision: authentication available, going straight to bootApp');
      showApp();
      bootApp();
    } else {
      mlog('bootDecision: no valid token; waiting for explicit sign-in');
      localStorage.removeItem('momentum_access_token');
      localStorage.removeItem('momentum_token_expiry');
      localStorage.removeItem('momentum_session_token');
      _googleAccessToken = null;
      _momentumSessionToken = null;
      showSignIn();
    }
  }
  // Wait up to 3 seconds for GSI to load before booting
  var waited = 0;
  function waitForGSI() {
    if (gsiReady()) { mlog('GSI loaded after', waited, 'ms'); bootDecision(); return; }
    if (waited > 3000) { mwarn('GSI did not load within 3s, booting anyway'); bootDecision(); return; }
    waited += 100;
    setTimeout(waitForGSI, 100);
  }
  if (window.MomentumStaging) { showApp(); bootApp(); } else waitForGSI();
});
