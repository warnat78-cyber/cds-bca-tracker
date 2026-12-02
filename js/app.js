// Main App Controller: UI rendering, event handling, dialogs, PDF print report, aur PWA registration

import {
  DEFAULT_JOSH_LEVEL,
  DEFAULT_STATE,
  PLACEHOLDER_SCRIPT_URL,
  calculateStreaks,
  compileDaySummaryData,
  computeArmyRunGrade,
  createId,
  exportBackupJson,
  flushPendingStateSave,
  getLocalDateKey,
  getPptBenchmarkStatus,
  loadState,
  mergeUsersLists,
  normalizeState,
  parseBackupJson,
  resolvePreferredAuthProfile,
  saveState,
  saveStateDebounced,
  saveSyncQueue,
  shiftLocalDateKey,
} from './storage.js';
import {
  buildBackupSnapshotPayload,
  buildFitnessLogPayload,
  buildJournalLogPayload,
  buildSessionLogPayload,
  clearSyncError,
  enqueueSyncItem,
  getSyncStatusSummary,
  isScriptUrlConfigured,
  processSyncQueue,
  resetSyncSessionGuards,
  restoreFromGoogleSheet,
  runTwoWaySync,
  testScriptConnection,
} from './sync.js';
import {
  TimerEngine,
  formatDurationHMS,
  formatHoursMinutes,
} from './timer.js';
import {
  authenticateUser,
  clearLockSessionFlags,
  clearOfflineAuthProfile,
  findUserByUsername,
  isAppLocked,
  loadActiveUser,
  loadUsersList,
  markSessionLocked,
  markSessionUnlocked,
  persistOfflineAuthProfile,
  registerUserOffline,
  resetUserPasswordWithPin,
  updateSecurityProfile,
} from './auth.js';
import {
  generateDetailedPdfReport,
} from './report.js';
import {
  renderCategoryDonutChart,
  renderWeeklyBarChart,
} from './charts.js';

const VIEW_META = {
  dashboard: { title: 'Mission Dashboard', docTitle: 'Dashboard' },
  cds: { title: 'CDS Written Prep (OTA / IMA)', docTitle: 'CDS Army Prep' },
  pt: { title: 'Army PT (BPET & PPT)', docTitle: 'Army PT' },
  bca: { title: 'BCA 3rd Sem & Coding', docTitle: 'BCA & Coding' },
  journal: { title: 'Personal Diary & Day Summary', docTitle: 'Diary & Summary' },
  settings: { title: 'Settings & Backup', docTitle: 'Settings' },
};

const RING_CIRCUMFERENCE = 2 * Math.PI * 50; // SVG r=50 ke liye

let state = loadState();
const timer = new TimerEngine();
let activeView = 'dashboard';
let deferredInstallPrompt = null;
let listenersReady = false;
let overlayIntentionalOpen = false;
let authDisplayMode = null; // 'login' | 'setup' | 'reset' | null
let bootTimestampMs = Date.now();
let lastOnlineSyncAt = 0;
let lastTickMinuteBucket = -1;
let cachedClockKey = null;
let cachedClockEl = null;
let lastLiveRunGradeText = '';
let lastLiveRunGradeClass = '';
let selectedRunDistKm = 1.6;

// Helper: XSS-safe DOM element builder (innerHTML bilkul use nahi karta)
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val == null || val === false) continue;
    if (key === 'className') {
      node.className = val;
    } else if (key === 'textContent') {
      node.textContent = val;
    } else if (key.startsWith('dataset')) {
      // ignore if misused
    } else {
      node.setAttribute(key, val === true ? '' : String(val));
    }
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatDateNice(dateKey, includeYear = false) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) {
    return String(dateKey || '');
  }
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0);
  if (Number.isNaN(dt.getTime())) return String(dateKey);
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
  }).format(dt);
}

function formatPace(durationMs, distanceKm) {
  if (!distanceKm || distanceKm <= 0 || durationMs <= 0) return '--:-- /km';
  const totalSecPerKm = Math.round(durationMs / 1000 / distanceKm);
  const mins = Math.floor(totalSecPerKm / 60);
  const secs = totalSecPerKm % 60;
  return `${mins}:${String(secs).padStart(2, '0')} /km`;
}

// Helper: Grade pill badge ka text aur color class update karta hai (redundant DOM writes rokta hai)
function applyGradePill(elm, statusObj, textOverride = null) {
  if (!elm || !statusObj) return;
  const nextText = textOverride ?? statusObj.grade;
  const nextClass = `grade-pill grade-${statusObj.code || 'muted'}`;
  if (elm.textContent !== nextText) elm.textContent = nextText;
  if (elm.className !== nextClass) elm.className = nextClass;
}

// Helper: MM:SS ya HH:MM:SS time string ko milliseconds me convert karta hai
function parseRunDurationInput(rawStr) {
  const cleaned = String(rawStr || '').trim();
  const parts = cleaned.split(':').map((p) => Number(p.trim()));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    return null;
  }
  if (parts.some((n, idx) => idx > 0 && n >= 60)) return null;
  const totalSec =
    parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
  return totalSec > 0 ? totalSec * 1000 : null;
}

// Helper: Running stopwatch live grade ya benchmark hint bina lag ke update karta hai
function updateLiveRunGradeUI(isRunActive, elapsedMs, distKm = selectedRunDistKm) {
  const gradeEl = document.getElementById('run-live-grade');
  if (!gradeEl) return;
  const info = computeArmyRunGrade(distKm, isRunActive ? elapsedMs : 0);
  const nextText = isRunActive ? `Live Pace Grade: ${info.grade}` : info.hint;
  const nextClass = isRunActive ? `grade-pill grade-${info.code}` : 'grade-pill grade-muted';
  if (nextText !== lastLiveRunGradeText || nextClass !== lastLiveRunGradeClass) {
    lastLiveRunGradeText = nextText;
    lastLiveRunGradeClass = nextClass;
    gradeEl.textContent = nextText;
    gradeEl.className = nextClass;
  }
}

// Accessible Toast Notifications (popover="manual" + screen-reader live region)
function showToast(message) {
  const srLive = document.getElementById('sr-live');
  if (srLive) {
    srLive.textContent = message;
  }

  // Modal dialog khula ho toh toast suppress karte hain taaki focus/announcement clash na ho
  if (document.querySelector('dialog[open]')) {
    return;
  }

  const region = document.getElementById('toast-region');
  if (!region) return;

  // Purane toasts ko thoda upar shift karein taaki top-layer me overlap na ho
  const existing = [...region.querySelectorAll('.toast-item')];
  existing.forEach((oldToast, idx) => {
    oldToast.style.setProperty('--toast-offset', `${(existing.length - idx) * 60}px`);
  });

  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover');
  const toast = el('div', { className: 'toast-item' });
  if (supportsPopover) {
    toast.setAttribute('popover', 'manual');
  }

  const msgSpan = el('span', { textContent: message });
  const closeBtn = el('button', {
    type: 'button',
    className: 'toast-close',
    'aria-label': 'Dismiss notification',
    textContent: '×',
  });

  const dismiss = () => {
    const wasFocused = toast.contains(document.activeElement);
    if (supportsPopover && toast.matches(':popover-open')) {
      toast.hidePopover();
    }
    toast.remove();
    if (wasFocused) {
      document.getElementById('main-content')?.focus();
    }
  };

  closeBtn.addEventListener('click', dismiss);
  toast.append(msgSpan, closeBtn);
  region.append(toast);

  if (supportsPopover) {
    try {
      toast.showPopover();
    } catch {
      // Fallback agar top-layer call block ho
    }
  }

  const scheduleHide = () => {
    setTimeout(() => {
      if (!toast.isConnected) return;
      if (toast.contains(document.activeElement)) {
        scheduleHide();
        return;
      }
      dismiss();
    }, 3400);
  };
  scheduleHide();
}

// Generic Native <dialog> Confirmation Prompt
function askConfirmation({ title, message, confirmLabel = 'Confirm', isDanger = true }) {
  return new Promise((resolve) => {
    const dialog = document.getElementById('confirm-dialog');
    const titleEl = document.getElementById('confirm-dialog-title');
    const descEl = document.getElementById('confirm-dialog-desc');
    const okBtn = document.getElementById('confirm-dialog-ok');

    titleEl.textContent = title;
    descEl.textContent = message;
    okBtn.textContent = confirmLabel;
    okBtn.className = isDanger ? 'btn btn-danger' : 'btn btn-primary';
    dialog.returnValue = '';

    const onClose = () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      dialog.removeEventListener('close', onClose);
      resolve(confirmed);
    };
    if (dialog.open) dialog.close();
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

// Light-dismiss fallback agar browser closedby="any" support na kare
function installDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

// Active Timer Switch Guard: Ek saath 2 timer chalne se rokta hai
function promptSwitchTimer(nextConfig) {
  return new Promise((resolve) => {
    const snap = timer.getSnapshot();
    if (!snap.active || snap.elapsedMs < 1000) {
      timer.discard();
      timer.start(nextConfig);
      resolve(true);
      return;
    }

    const dialog = document.getElementById('switch-timer-dialog');
    const desc = document.getElementById('switch-dialog-desc');
    desc.textContent = `"${snap.active.subCategory}" (${formatDurationHMS(snap.elapsedMs)}) abhi active hai. Kya aap isse save karke "${nextConfig.subCategory}" start karna chahte hain?`;
    dialog.returnValue = '';

    const onClose = () => {
      const choice = dialog.returnValue;
      dialog.returnValue = '';
      dialog.removeEventListener('close', onClose);

      if (choice === 'save') {
        commitCurrentTimer();
        timer.start(nextConfig);
        resolve(true);
      } else if (choice === 'discard') {
        timer.discard();
        timer.start(nextConfig);
        showToast('Previous timer discarded.');
        resolve(true);
      } else {
        resolve(false);
      }
    };

    if (dialog.open) dialog.close();
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

// Running ya paused timer ko save karke localStorage me log karta hai
function commitCurrentTimer(overrideNote = '', overrideDistanceKm = null) {
  const extracted = timer.finishAndExtractSessions(overrideNote, overrideDistanceKm);
  if (!extracted) return;

  if (extracted.sessions.length === 0 && !extracted.runRecord) {
    showToast('Session 1 second se kam tha, save nahi hua.');
    return;
  }

  for (const s of extracted.sessions) {
    state.sessions.unshift(s);
  }
  if (extracted.runRecord) {
    state.runs.unshift(extracted.runRecord);
  }

  const res = saveState(state);
  if (res.ok) {
    state = res.state;
    // Offline sync queue me exact payload push karein aur online hone par auto-sync trigger karein
    if (extracted.runRecord) {
      const runGrade =
        extracted.runRecord.grade ||
        computeArmyRunGrade(extracted.runRecord.distanceKm, extracted.runRecord.durationMs).grade;
      enqueueSyncItem(
        buildFitnessLogPayload(
          {
            date: extracted.runRecord.date,
            activity: 'Running',
            value: `${extracted.runRecord.distanceKm} km`,
            grade: runGrade,
            runTime: formatDurationHMS(extracted.runRecord.durationMs),
            laps: extracted.runRecord.laps.map((l) => `#${l.lapNumber} ${formatDurationHMS(l.splitMs)}`),
          },
          state
        )
      );
    } else {
      for (const s of extracted.sessions) {
        enqueueSyncItem(buildSessionLogPayload(s, state));
      }
    }
    triggerAutoSync();

    const runGradeText = extracted.runRecord
      ? ` (${extracted.runRecord.grade || computeArmyRunGrade(extracted.runRecord.distanceKm, extracted.runRecord.durationMs).grade})`
      : '';
    const msg = extracted.runRecord
      ? `Run saved: ${extracted.runRecord.distanceKm} km in ${formatDurationHMS(extracted.runRecord.durationMs)}${runGradeText}`
      : `${extracted.snapshot.subCategory} saved (${formatHoursMinutes(extracted.totalMs)})`;
    showToast(msg);
  } else {
    showToast('Storage error: Data save nahi ho saka.');
  }
  renderAll(true);
}

// Timer Start Request handler (same target resume vs switch dialog)
async function handleStartTimerRequest(config) {
  const snap = timer.getSnapshot();
  if (!snap.active) {
    timer.start(config);
    showToast(`${config.subCategory} timer started!`);
    renderAll(true);
    return;
  }

  if (timer.isSameTarget(config.category, config.subCategory)) {
    timer.updateMeta({ tag: config.tag, note: config.note, distanceKm: config.distanceKm });
    if (!snap.active.isRunning) {
      timer.resume();
      showToast(`${config.subCategory} resumed.`);
    }
    return;
  }

  await promptSwitchTimer(config);
  renderAll(true);
}

// Date-wise category totals nikalta hai (saved sessions + live active timer ke sath)
function getDayBreakdown(dateKey, activeSnapshot) {
  let cdsMs = 0;
  let bcaMs = 0;
  let physicalMs = 0;
  let count = 0;

  for (const s of state.sessions) {
    if (s.date !== dateKey) continue;
    count += 1;
    if (s.category === 'cds') cdsMs += s.durationMs;
    else if (s.category === 'bca') bcaMs += s.durationMs;
    else if (s.category === 'physical') physicalMs += s.durationMs;
  }

  if (activeSnapshot?.active && activeSnapshot.elapsedByDate?.[dateKey]) {
    const liveMs = activeSnapshot.elapsedByDate[dateKey];
    if (activeSnapshot.active.category === 'cds') cdsMs += liveMs;
    else if (activeSnapshot.active.category === 'bca') bcaMs += liveMs;
    else if (activeSnapshot.active.category === 'physical') physicalMs += liveMs;
  }

  const totalMs = cdsMs + bcaMs + physicalMs;
  return { cdsMs, bcaMs, physicalMs, totalMs, count };
}

function getTodaySubjectMs(category, subCategory, activeSnapshot) {
  const todayKey = getLocalDateKey();
  let ms = 0;
  for (const s of state.sessions) {
    if (s.date === todayKey && s.category === category && s.subCategory === subCategory) {
      ms += s.durationMs;
    }
  }
  if (
    activeSnapshot?.active &&
    activeSnapshot.active.category === category &&
    activeSnapshot.active.subCategory === subCategory
  ) {
    ms += activeSnapshot.elapsedByDate?.[todayKey] || 0;
  }
  return ms;
}

// Sirf har 1000ms timer clock text node update karta hai (no full DOM re-render, no chart redraw, no localStorage write)
function onTimerTick(tickInfo) {
  if (!tickInfo || !tickInfo.category) return;
  const hms = formatDurationHMS(tickInfo.elapsedMs);

  const gtClockEl = document.getElementById('gt-clock');
  if (gtClockEl && gtClockEl.textContent !== hms) {
    gtClockEl.textContent = hms;
  }

  const targetKey = `${tickInfo.category}:${tickInfo.subCategory}`;
  if (cachedClockKey !== targetKey || !cachedClockEl?.isConnected) {
    cachedClockKey = targetKey;
    cachedClockEl = document.querySelector(`[data-clock-for="${CSS.escape(targetKey)}"]`);
  }
  if (cachedClockEl && cachedClockEl.textContent !== hms) {
    cachedClockEl.textContent = hms;
  }

  const authOverlay = document.getElementById('auth-overlay');
  if (authOverlay && !authOverlay.hidden) {
    const noteEl = document.getElementById('auth-timer-note');
    if (noteEl && !noteEl.hidden) {
      const stateLabel = tickInfo.isRunning ? 'running in background' : 'paused';
      noteEl.textContent = `⏱️ Active timer ${stateLabel}: ${tickInfo.subCategory} (${hms})`;
    }
  }

  if (activeView === 'pt' && tickInfo.category === 'physical' && tickInfo.subCategory === 'Running') {
    updateLiveRunGradeUI(true, tickInfo.elapsedMs, selectedRunDistKm);
  }

  // Dashboard rings aur "today" minute badges sirf minute change hone par update karein
  const minuteBucket = Math.floor(tickInfo.elapsedMs / 60_000);
  if (minuteBucket !== lastTickMinuteBucket) {
    lastTickMinuteBucket = minuteBucket;
    updateTelemetryNumbersOnly(false);
    if (activeView === 'journal') {
      renderDaySummaryCard();
    }
  }
}

// Timer state change, save, switch view ya initial load par poora telemetry/control UI sync karta hai
function updateLiveTimersAndStats(forceCharts = false) {
  const snap = timer.getSnapshot();
  lastTickMinuteBucket = snap.active ? Math.floor(snap.elapsedMs / 60_000) : -1;

  // 1. Global Sticky Timer Strip (aur lock overlay background timer banner)
  updateLockedTimerBanner(snap);
  const bar = document.getElementById('global-timer-bar');
  if (snap.active) {
    bar.hidden = false;
    const catBadge = document.getElementById('gt-cat-badge');
    const catLabels = { cds: 'CDS', bca: 'BCA/Code', physical: 'Physical' };
    catBadge.textContent = catLabels[snap.active.category] || 'Active';
    catBadge.className = `cat-badge cat-${snap.active.category}`;

    document.getElementById('gt-title').textContent = snap.active.subCategory;
    document.getElementById('gt-tag').textContent =
      snap.active.category === 'physical' && snap.active.subCategory === 'Running'
        ? `${snap.active.distanceKm || 1.6} KM Run`
        : snap.active.tag || snap.active.note || 'Active Session';

    document.getElementById('gt-clock').textContent = formatDurationHMS(snap.elapsedMs);
    const dot = document.getElementById('gt-status-dot');
    dot.classList.toggle('is-paused', !snap.active.isRunning);
    document.getElementById('gt-toggle-btn').textContent = snap.active.isRunning ? 'Pause' : 'Resume';
  } else {
    bar.hidden = true;
  }

  // 2. Subject Cards Clocks & Buttons
  document.querySelectorAll('[data-clock-for]').forEach((clockEl) => {
    const key = clockEl.getAttribute('data-clock-for');
    const isMatch = snap.active && `${snap.active.category}:${snap.active.subCategory}` === key;
    if (isMatch) {
      cachedClockKey = key;
      cachedClockEl = clockEl;
    }
    clockEl.textContent = isMatch ? formatDurationHMS(snap.elapsedMs) : '00:00:00';
  });
  if (!snap.active) {
    cachedClockKey = null;
    cachedClockEl = null;
  }

  document.querySelectorAll('.sub-card[data-category]').forEach((card) => {
    const cat = card.getAttribute('data-category');
    const sub = card.getAttribute('data-sub');
    const isMatch = snap.active && snap.active.category === cat && snap.active.subCategory === sub;

    const startBtn = card.querySelector('.js-timer-start');
    const pauseBtn = card.querySelector('.js-timer-pause');
    const saveBtn = card.querySelector('.js-timer-save');

    if (isMatch) {
      startBtn.hidden = snap.active.isRunning;
      startBtn.textContent = 'Resume';
      pauseBtn.hidden = !snap.active.isRunning;
      saveBtn.hidden = false;
    } else {
      startBtn.hidden = false;
      startBtn.textContent = 'Start';
      pauseBtn.hidden = true;
      saveBtn.hidden = true;
    }
  });

  // 3. Running Stopwatch Buttons & Laps
  const isRunActive = snap.active && snap.active.category === 'physical' && snap.active.subCategory === 'Running';
  const runStartBtn = document.getElementById('run-start-btn');
  const runPauseBtn = document.getElementById('run-pause-btn');
  const runLapBtn = document.getElementById('run-lap-btn');
  const runSaveBtn = document.getElementById('run-save-btn');
  const lapsWrap = document.getElementById('run-laps-container');

  if (isRunActive) {
    runStartBtn.hidden = snap.active.isRunning;
    runStartBtn.textContent = 'Resume Run';
    runPauseBtn.hidden = !snap.active.isRunning;
    runLapBtn.hidden = false;
    runSaveBtn.hidden = false;
    renderLapsTable(snap.active.laps || []);
    lapsWrap.hidden = (snap.active.laps || []).length === 0;
    updateLiveRunGradeUI(true, snap.elapsedMs, Number(snap.active.distanceKm) || selectedRunDistKm);
  } else {
    runStartBtn.hidden = false;
    runStartBtn.textContent = 'Start Run';
    runPauseBtn.hidden = true;
    runLapBtn.hidden = true;
    runSaveBtn.hidden = true;
    lapsWrap.hidden = true;
    updateLiveRunGradeUI(false, 0, selectedRunDistKm);
  }

  updateTelemetryNumbersOnly(forceCharts, snap);
}

// Dashboard KPIs, rings, streaks, subject badges aur explicit chart redraws update karta hai
function updateTelemetryNumbersOnly(forceCharts = false, existingSnap = null) {
  const snap = existingSnap || timer.getSnapshot();
  const todayKey = getLocalDateKey();

  const today = getDayBreakdown(todayKey, snap);
  const cdsTargetMs = state.settings.cdsTargetMin * 60_000;
  const bcaTargetMs = state.settings.bcaTargetMin * 60_000;
  const physTargetMs = state.settings.physicalTargetMin * 60_000;
  const totalTargetMs = cdsTargetMs + bcaTargetMs + physTargetMs;

  const overallPct = totalTargetMs > 0 ? Math.round((today.totalMs / totalTargetMs) * 100) : 0;
  document.getElementById('dash-total-actual').textContent = formatHoursMinutes(today.totalMs);
  document.getElementById('dash-total-target').textContent =
    `Target: ${formatHoursMinutes(totalTargetMs)} (${overallPct}%)`;
  document.getElementById('dash-overall-bar').style.width = `${Math.min(100, overallPct)}%`;

  const shareCds = today.totalMs > 0 ? Math.round((today.cdsMs / today.totalMs) * 100) : 0;
  const shareBca = today.totalMs > 0 ? Math.round((today.bcaMs / today.totalMs) * 100) : 0;
  const sharePhys = today.totalMs > 0 ? Math.max(0, 100 - shareCds - shareBca) : 0;

  document.getElementById('dash-split-summary').textContent = `${shareCds}% / ${shareBca}% / ${sharePhys}%`;
  document.getElementById('split-seg-cds').style.width = `${shareCds}%`;
  document.getElementById('split-seg-bca').style.width = `${shareBca}%`;
  document.getElementById('split-seg-phys').style.width = `${sharePhys}%`;

  updateRing('ring-cds', 'ring-cds-pct', 'ring-cds-sub', today.cdsMs, cdsTargetMs);
  updateRing('ring-bca', 'ring-bca-pct', 'ring-bca-sub', today.bcaMs, bcaTargetMs);
  updateRing('ring-physical', 'ring-phys-pct', 'ring-phys-sub', today.physicalMs, physTargetMs);

  const streaks = calculateStreaks(state, snap.elapsedByDate);
  document.getElementById('header-streak-count').textContent = `${streaks.currentStreak}d`;
  document.getElementById('dash-streak-current').textContent =
    `${streaks.currentStreak} ${streaks.currentStreak === 1 ? 'Day' : 'Days'}`;
  document.getElementById('dash-streak-meta').textContent =
    `Best: ${streaks.bestStreak}d • ${streaks.todayDone ? 'Today completed ✓' : 'Log session today to keep streak'}`;

  document.getElementById('cds-today-english').textContent = `${formatHoursMinutes(getTodaySubjectMs('cds', 'English', snap))} today`;
  document.getElementById('cds-today-gk').textContent = `${formatHoursMinutes(getTodaySubjectMs('cds', 'General Knowledge', snap))} today`;
  document.getElementById('cds-today-maths').textContent = `${formatHoursMinutes(getTodaySubjectMs('cds', 'Elementary Maths', snap))} today`;
  document.getElementById('phys-today-running').textContent = `${formatHoursMinutes(getTodaySubjectMs('physical', 'Running', snap))} today`;

  document.getElementById('bca-today-coding').textContent = `${formatHoursMinutes(getTodaySubjectMs('bca', 'Coding Practical', snap))} today`;
  document.getElementById('bca-today-theory').textContent = `${formatHoursMinutes(getTodaySubjectMs('bca', 'BCA Theory', snap))} today`;
  document.getElementById('bca-today-project').textContent = `${formatHoursMinutes(getTodaySubjectMs('bca', 'Project Work', snap))} today`;

  if (activeView === 'dashboard' && forceCharts) {
    renderDashboardCharts(snap, today, shareCds, shareBca, sharePhys);
  }
}

function updateRing(circleId, pctId, subId, actualMs, targetMs) {
  const pct = targetMs > 0 ? Math.round((actualMs / targetMs) * 100) : 0;
  const clamped = Math.min(100, Math.max(0, pct));
  const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);

  const circle = document.getElementById(circleId);
  if (circle) {
    circle.style.strokeDashoffset = String(offset);
  }
  document.getElementById(pctId).textContent = `${pct}%`;
  document.getElementById(subId).textContent = `${formatHoursMinutes(actualMs)} / ${formatHoursMinutes(targetMs)}`;
}

function renderDashboardCharts(snap, todayStats, shareCds, shareBca, sharePhys) {
  const todayKey = getLocalDateKey();
  const daysData = [];
  const tbody = document.getElementById('weekly-table-body');
  const rows = [];

  for (let offset = -6; offset <= 0; offset += 1) {
    const dk = shiftLocalDateKey(todayKey, offset);
    const stats = getDayBreakdown(dk, snap);
    const [y, m, d] = dk.split('-').map(Number);
    const dayObj = new Date(y, m - 1, d, 12, 0, 0);
    const label = offset === 0
      ? 'Today'
      : new Intl.DateTimeFormat('en-IN', { weekday: 'short' }).format(dayObj);

    const cdsHrs = stats.cdsMs / 3_600_000;
    const bcaHrs = stats.bcaMs / 3_600_000;
    const physicalHrs = stats.physicalMs / 3_600_000;

    daysData.push({ dateKey: dk, label, cdsHrs, bcaHrs, physicalHrs, isToday: offset === 0 });

    rows.push(
      el('tr', {},
        el('td', { textContent: formatDateNice(dk) }),
        el('td', { textContent: formatHoursMinutes(stats.cdsMs) }),
        el('td', { textContent: formatHoursMinutes(stats.bcaMs) }),
        el('td', { textContent: formatHoursMinutes(stats.physicalMs) }),
        el('td', { textContent: formatHoursMinutes(stats.totalMs) })
      )
    );
  }

  tbody.replaceChildren(...rows);

  const totalTargetHrs =
    (state.settings.cdsTargetMin + state.settings.bcaTargetMin + state.settings.physicalTargetMin) / 60;

  renderWeeklyBarChart(document.getElementById('weekly-chart'), daysData, totalTargetHrs);
  renderCategoryDonutChart(document.getElementById('donut-chart'), todayStats);

  // Donut Legend
  const legendItems = [
    { label: 'CDS Study', colorClass: 'bg-cds', ms: todayStats.cdsMs, share: shareCds },
    { label: 'BCA & Coding', colorClass: 'bg-bca', ms: todayStats.bcaMs, share: shareBca },
    { label: 'Army Physical', colorClass: 'bg-phys', ms: todayStats.physicalMs, share: sharePhys },
  ].map((item) =>
    el('li', {},
      el('span', {},
        el('i', { className: `legend-dot ${item.colorClass}`, 'aria-hidden': 'true' }),
        ` ${item.label}`
      ),
      el('strong', { textContent: `${formatHoursMinutes(item.ms)} (${item.share}%)` })
    )
  );
  document.getElementById('donut-legend').replaceChildren(...legendItems);
}

function renderLapsTable(laps) {
  const tbody = document.getElementById('run-laps-body');
  const rows = laps.map((lap) =>
    el('tr', {},
      el('td', { textContent: `#${lap.lapNumber}` }),
      el('td', { textContent: formatDurationHMS(lap.splitMs) }),
      el('td', { textContent: formatDurationHMS(lap.totalMs) })
    )
  );
  tbody.replaceChildren(...rows);
}

function renderSessionsList(listId, filterCategory = null, limit = 12) {
  const listEl = document.getElementById(listId);
  const filtered = filterCategory
    ? state.sessions.filter((s) => s.category === filterCategory)
    : state.sessions;

  if (listId === 'recent-sessions-list') {
    const todayKey = getLocalDateKey();
    const todayCount = state.sessions.filter((s) => s.date === todayKey).length;
    document.getElementById('today-sessions-count').textContent = `${todayCount} ${todayCount === 1 ? 'session' : 'sessions'} today`;
  }

  const items = filtered.slice(0, limit);
  if (items.length === 0) {
    listEl.replaceChildren(el('li', { className: 'empty-state', textContent: 'Abhi koi session log nahi hua hai. Timer start karein!' }));
    return;
  }

  const catName = { cds: 'CDS', bca: 'BCA/Code', physical: 'Physical' };
  const nodes = items.map((s) => {
    const delBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-danger-ghost',
      'data-action': 'delete-session',
      'data-id': s.id,
      'aria-label': `Delete ${s.subCategory} session from ${s.date}`,
      textContent: 'Delete',
    });

    return el('li', { className: 'log-item' },
      el('div', { className: 'log-main' },
        el('div', { className: 'log-title-line' },
          el('span', { className: `cat-badge cat-${s.category}`, textContent: catName[s.category] }),
          el('strong', { textContent: s.subCategory }),
          s.tag ? el('span', { className: 'badge-muted', textContent: s.tag }) : null
        ),
        el('span', { className: 'log-meta', textContent: `${formatDateNice(s.date)} • ${formatDurationHMS(s.durationMs)}` }),
        s.note ? el('p', { className: 'log-note', textContent: s.note }) : null
      ),
      el('div', { className: 'log-actions' }, delBtn)
    );
  });

  listEl.replaceChildren(...nodes);
}

function renderRunsList() {
  const listEl = document.getElementById('recent-runs-list');
  const items = state.runs.slice(0, 8);
  if (items.length === 0) {
    listEl.replaceChildren(el('li', { className: 'empty-state', textContent: 'Abhi koi run record nahi hai.' }));
    return;
  }

  const nodes = items.map((run) => {
    const delBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-danger-ghost',
      'data-action': 'delete-run',
      'data-id': run.id,
      'aria-label': `Delete ${run.distanceKm} km run from ${run.date}`,
      textContent: 'Delete',
    });

    const gradeInfo = computeArmyRunGrade(run.distanceKm, run.durationMs);
    const gradeLabel = run.grade || gradeInfo.grade;

    return el('li', { className: 'log-item' },
      el('div', { className: 'log-main' },
        el('div', { className: 'log-title-line' },
          el('span', { className: 'badge-phys', textContent: `${run.distanceKm} KM` }),
          el('strong', { textContent: formatDurationHMS(run.durationMs) }),
          el('span', { className: `grade-pill grade-${gradeInfo.code}`, textContent: gradeLabel }),
          el('span', { className: 'badge-muted', textContent: formatPace(run.durationMs, run.distanceKm) })
        ),
        el('span', {
          className: 'log-meta',
          textContent: `${formatDateNice(run.date)} • ${run.laps?.length || 0} laps`,
        })
      ),
      el('div', { className: 'log-actions' }, delBtn)
    );
  });

  listEl.replaceChildren(...nodes);
}

// Aaj ke Army PPT reps (Pull-ups, Push-ups, Sit-ups, Squats) aur benchmark badges render karta hai
function renderReps() {
  const todayKey = getLocalDateKey();
  const reps = state.repsByDate[todayKey] || { pushups: 0, pullups: 0, situps: 0, squats: 0 };

  const updateRepRow = (type, value, target) => {
    const valEl = document.getElementById(`rep-${type}-val`);
    const barEl = document.getElementById(`rep-${type}-bar`);
    const gradeEl = document.getElementById(`rep-${type}-grade`);
    if (valEl) valEl.textContent = `${value} / ${target}`;
    const pct = target > 0 ? Math.min(100, Math.round((value / target) * 100)) : 0;
    if (barEl) barEl.style.width = `${pct}%`;
    applyGradePill(gradeEl, getPptBenchmarkStatus(type, value));
  };

  updateRepRow('pullups', reps.pullups || 0, state.settings.pullupTarget);
  updateRepRow('pushups', reps.pushups || 0, state.settings.pushupTarget);
  updateRepRow('situps', reps.situps || 0, state.settings.situpTarget);
  updateRepRow('squats', reps.squats || 0, state.settings.squatTarget);
}

// SSB GTO Obstacle Readiness checkboxes (9ft Ditch, 5m Rope, Cool-down) update karta hai
function renderGtoChecklist() {
  const todayKey = getLocalDateKey();
  const gto = state.gtoByDate?.[todayKey] || { ditchJump: false, ropeClimb: false, cooldown: false };
  const pairs = [
    ['gto-ditch-jump', Boolean(gto.ditchJump)],
    ['gto-rope-climb', Boolean(gto.ropeClimb)],
    ['gto-cooldown', Boolean(gto.cooldown)],
  ];
  let doneCount = 0;
  for (const [id, checked] of pairs) {
    const input = document.getElementById(id);
    if (input) input.checked = checked;
    if (checked) doneCount += 1;
  }
  const badge = document.getElementById('gto-progress-badge');
  if (badge) {
    badge.textContent = `${doneCount} / 3 Done`;
    badge.className = doneCount === 3 ? 'grade-pill grade-excellent' : 'badge-cds';
  }
}

function renderSsbNotes() {
  const listEl = document.getElementById('ssb-notes-list');
  const items = state.ssbNotes.slice(0, 10);
  if (items.length === 0) {
    listEl.replaceChildren(el('li', { className: 'empty-state', textContent: 'Abhi koi SSB note save nahi hua hai.' }));
    return;
  }

  const nodes = items.map((note) => {
    const delBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-danger-ghost',
      'data-action': 'delete-ssb',
      'data-id': note.id,
      'aria-label': `Delete SSB note from ${note.date}`,
      textContent: 'Delete',
    });

    return el('li', { className: 'log-item' },
      el('div', { className: 'log-main' },
        el('div', { className: 'log-title-line' },
          el('span', { className: 'badge-cds', textContent: note.tag }),
          el('span', { className: 'log-meta', textContent: formatDateNice(note.date) })
        ),
        el('p', { className: 'log-note', textContent: note.text })
      ),
      el('div', { className: 'log-actions' }, delBtn)
    );
  });

  listEl.replaceChildren(...nodes);
}

function renderBcaSubjects() {
  const select = document.getElementById('bca-subject-select');
  const currentVal = select.value;
  const options = state.bcaSubjects.map((sub) => el('option', { value: sub, textContent: sub }));
  select.replaceChildren(...options);
  if (state.bcaSubjects.includes(currentVal)) {
    select.value = currentVal;
  }

  const listEl = document.getElementById('bca-subjects-list');
  const items = state.bcaSubjects.map((sub) => {
    const delBtn = el('button', {
      type: 'button',
      className: 'chip-del-btn',
      'data-action': 'remove-subject',
      'data-sub': sub,
      'aria-label': `Remove subject ${sub}`,
      textContent: '×',
    });

    return el('li', { className: 'chip-manage-item' },
      el('span', { textContent: sub }),
      delBtn
    );
  });
  listEl.replaceChildren(...items);
}

// Selected date ke liye Study, Coding aur Army PT ka auto-compiled Aaj Ki Summary card update karta hai
function renderDaySummaryCard(dateKeyOverride = null) {
  const dateEl = document.getElementById('journal-date-input');
  const dateKey = dateKeyOverride || dateEl?.value || getLocalDateKey();
  const compiled = compileDaySummaryData(state, dateKey, timer.getSnapshot().elapsedByDate);

  const labelEl = document.getElementById('summary-date-label');
  const badgeEl = document.getElementById('summary-target-badge');
  const studyEl = document.getElementById('summary-study-text');
  const ptEl = document.getElementById('summary-pt-text');
  const targetEl = document.getElementById('summary-target-text');

  if (labelEl) labelEl.textContent = `${formatDateNice(dateKey, true)} — Auto-Compiled Telemetry`;
  if (badgeEl) {
    badgeEl.textContent = `${compiled.targetPct}% Goal`;
    badgeEl.className = compiled.targetPct >= 100 ? 'grade-pill grade-excellent' : 'badge-cds';
  }
  if (studyEl) studyEl.textContent = compiled.studyLine;
  if (ptEl) ptEl.textContent = compiled.ptLine;
  if (targetEl) targetEl.textContent = compiled.targetLine;
}

function loadJournalFormForDate(dateKey) {
  const entry = state.journalByDate[dateKey] || {
    josh: DEFAULT_JOSH_LEVEL,
    summary: '',
    personalDiary: '',
  };
  const joshSelect = document.getElementById('journal-josh-select');
  const wantedJosh = entry.josh || DEFAULT_JOSH_LEVEL;
  if (joshSelect) {
    const hasOpt = [...joshSelect.options].some((opt) => opt.value === wantedJosh);
    joshSelect.value = hasOpt ? wantedJosh : DEFAULT_JOSH_LEVEL;
  }
  document.getElementById('journal-summary').value = entry.summary || '';
  document.getElementById('journal-diary').value = entry.personalDiary || '';
  document.getElementById('journal-save-status').textContent =
    state.journalByDate[dateKey] ? 'Saved ✓' : 'New Entry';
  renderDaySummaryCard(dateKey);
}

// Chronological Personal Diary feed ko expandable <details> accordion cards me render karta hai
function renderJournalHistory() {
  const listEl = document.getElementById('journal-history-list');
  const entries = Object.entries(state.journalByDate)
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 15);

  if (entries.length === 0) {
    listEl.replaceChildren(
      el('p', { className: 'empty-state', textContent: 'Abhi koi personal diary entry save nahi hui hai.' })
    );
    return;
  }

  const nodes = entries.map(([dateKey, entry], idx) => {
    const openBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-secondary',
      'data-action': 'edit-journal',
      'data-date': dateKey,
      textContent: 'Load & Edit',
    });

    const delBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-danger-ghost',
      'data-action': 'delete-journal',
      'data-date': dateKey,
      'aria-label': `Delete diary entry for ${dateKey}`,
      textContent: 'Delete',
    });

    const joshText = entry.josh || DEFAULT_JOSH_LEVEL;
    const previewRaw = (entry.personalDiary || entry.summary || 'Saved diary entry').replace(/\s+/g, ' ').trim();
    const previewText = previewRaw.length > 72 ? `${previewRaw.slice(0, 72)}...` : previewRaw;

    const summaryEl = el('summary', { className: 'diary-summary' },
      el('span', { className: 'diary-summary-label' },
        el('strong', { textContent: formatDateNice(dateKey, true) }),
        el('span', { className: 'badge-cds', textContent: joshText })
      ),
      el('span', { className: 'muted-copy', textContent: previewText })
    );

    const bodyEl = el('div', { className: 'diary-body' },
      entry.summary
        ? el('div', {},
            el('strong', { textContent: 'Aaj Ki Din Ki Summary' }),
            el('p', { className: 'diary-pre', textContent: entry.summary })
          )
        : null,
      entry.personalDiary
        ? el('div', {},
            el('strong', { textContent: 'Meri Personal Diary' }),
            el('p', { className: 'diary-pre', textContent: entry.personalDiary })
          )
        : null,
      el('div', { className: 'btn-row' }, openBtn, delBtn)
    );

    return el('details', { className: 'diary-item', open: idx === 0 }, summaryEl, bodyEl);
  });

  listEl.replaceChildren(...nodes);
}

function renderSettingsForm() {
  document.getElementById('set-cds-hrs').value = (state.settings.cdsTargetMin / 60).toFixed(1);
  document.getElementById('set-bca-hrs').value = (state.settings.bcaTargetMin / 60).toFixed(1);
  document.getElementById('set-phys-hrs').value = (state.settings.physicalTargetMin / 60).toFixed(2).replace(/\.00$/, '');
  document.getElementById('set-streak-rule').value = state.settings.streakRule;
  document.getElementById('set-streak-min').value = state.settings.streakMinMinutes;
  document.getElementById('streak-min-wrap').hidden = state.settings.streakRule !== 'min_minutes';

  document.getElementById('set-pushup-target').value = state.settings.pushupTarget;
  document.getElementById('set-pullup-target').value = state.settings.pullupTarget;
  document.getElementById('set-situp-target').value = state.settings.situpTarget;
  document.getElementById('set-squat-target').value = state.settings.squatTarget;
  document.getElementById('set-script-url').value = state.settings.scriptUrl || PLACEHOLDER_SCRIPT_URL;
  renderAccountSecuritySettings();
}

function renderAccountSecuritySettings() {
  const usersList = mergeUsersLists(loadUsersList(), state.usersList || []);
  state.usersList = usersList;
  const profile = resolvePreferredAuthProfile(loadActiveUser(), state.authProfile);
  if (profile) {
    state.authProfile = profile;
  }

  const badge = document.getElementById('sec-profile-badge');
  const summary = document.getElementById('sec-profile-summary');
  const autoLockCb = document.getElementById('set-auto-lock');
  const nameInput = document.getElementById('sec-display-name');
  const userInput = document.getElementById('sec-username');
  const lockHeaderBtn = document.getElementById('header-lock-btn');
  const headerUserBadge = document.getElementById('header-user-badge');
  const headerUserName = document.getElementById('header-user-name');
  const switchSelect = document.getElementById('sec-switch-user-select');

  if (lockHeaderBtn) {
    lockHeaderBtn.hidden = usersList.length === 0 && !profile;
  }

  if (headerUserBadge && headerUserName) {
    if (profile) {
      headerUserBadge.hidden = false;
      headerUserName.textContent =
        profile.displayName && profile.displayName.toLowerCase() !== profile.username.toLowerCase()
          ? `${profile.displayName} (@${profile.username})`
          : `@${profile.username}`;
    } else {
      headerUserBadge.hidden = true;
      headerUserName.textContent = '';
    }
  }

  if (switchSelect) {
    if (usersList.length === 0) {
      switchSelect.replaceChildren(el('option', { value: '', textContent: 'No saved users yet' }));
      switchSelect.disabled = true;
    } else {
      switchSelect.disabled = false;
      const opts = usersList.map((u) =>
        el('option', { value: u.username, textContent: `${u.displayName} (@${u.username})` })
      );
      switchSelect.replaceChildren(...opts);
      if (profile && findUserByUsername(usersList, profile.username)) {
        switchSelect.value = findUserByUsername(usersList, profile.username).username;
      }
    }
  }

  if (!profile) {
    if (badge) badge.textContent = usersList.length > 0 ? `${usersList.length} Saved` : 'No Profile';
    if (summary) {
      summary.textContent = usersList.length > 0
        ? `${usersList.length} offline accounts saved hain. Switch User ya Lock screen se sign in karein.`
        : 'Lock screen par apna offline account create karein.';
    }
    if (autoLockCb) autoLockCb.checked = true;
    return;
  }

  if (badge) badge.textContent = `${profile.displayName} (@${profile.username})`;
  if (summary) {
    summary.textContent = `Logged in as ${profile.displayName} (@${profile.username}) • ${usersList.length} saved ${usersList.length === 1 ? 'account' : 'accounts'} on device`;
  }
  if (autoLockCb) autoLockCb.checked = profile.autoLock !== false && profile.autoLockOnOpen !== false;
  if (nameInput && document.activeElement !== nameInput) nameInput.value = profile.displayName || '';
  if (userInput && document.activeElement !== userInput) userInput.value = profile.username || '';
}

// Multi-User Offline Auth Lock Screen UI ko sync karta hai (Login vs Create New User toggle ke saath)
function syncAuthUI(forcedSubMode = null) {
  const usersList = mergeUsersLists(loadUsersList(), state.usersList || []);
  state.usersList = usersList;
  const effectiveProfile = resolvePreferredAuthProfile(loadActiveUser(), state.authProfile);
  if (effectiveProfile) {
    state.authProfile = effectiveProfile;
  }

  const overlay = document.getElementById('auth-overlay');
  const appShell = document.getElementById('app-shell');
  const setupForm = document.getElementById('auth-setup-form');
  const loginForm = document.getElementById('auth-login-form');
  const resetForm = document.getElementById('auth-reset-form');
  const modeTabs = document.getElementById('auth-mode-tabs');
  const tabLogin = document.getElementById('auth-tab-login');
  const tabSignup = document.getElementById('auth-tab-signup');
  const savedUserWrap = document.getElementById('auth-saved-user-wrap');
  const userSelect = document.getElementById('auth-user-select');
  const loginCancelBtn = document.getElementById('auth-login-cancel-btn');
  const setupCancelBtn = document.getElementById('auth-setup-cancel-btn');
  const heading = document.getElementById('auth-heading');
  const subtitle = document.getElementById('auth-subtitle');

  renderAccountSecuritySettings();

  const locked = isAppLocked(state.authProfile, usersList);
  if (!locked && !overlayIntentionalOpen) {
    authDisplayMode = null;
    overlay.hidden = true;
    appShell.removeAttribute('inert');
    return;
  }

  overlay.hidden = false;
  appShell.setAttribute('inert', '');

  document.getElementById('auth-setup-error').hidden = true;
  document.getElementById('auth-login-error').hidden = true;
  document.getElementById('auth-reset-error').hidden = true;

  if (forcedSubMode) {
    authDisplayMode = forcedSubMode;
  } else if (!authDisplayMode) {
    authDisplayMode = usersList.length === 0 ? 'setup' : 'login';
  }

  const canCancel = overlayIntentionalOpen && !locked;
  if (loginCancelBtn) loginCancelBtn.hidden = !canCancel;
  if (setupCancelBtn) setupCancelBtn.hidden = !canCancel;

  // Saved users dropdown ko populate karein
  if (savedUserWrap && userSelect) {
    if (usersList.length > 0) {
      savedUserWrap.hidden = false;
      const options = usersList.map((u) =>
        el('option', { value: u.username, textContent: `${u.displayName} (@${u.username})` })
      );
      const prevVal = userSelect.value;
      userSelect.replaceChildren(...options);
      const preferred =
        (prevVal && findUserByUsername(usersList, prevVal)?.username) ||
        (state.authProfile && findUserByUsername(usersList, state.authProfile.username)?.username) ||
        usersList[0].username;
      userSelect.value = preferred;
    } else {
      savedUserWrap.hidden = true;
      userSelect.replaceChildren();
    }
  }

  const isReset = authDisplayMode === 'reset';
  const isSetup = authDisplayMode === 'setup';
  if (modeTabs) modeTabs.hidden = isReset;
  if (tabLogin) tabLogin.setAttribute('aria-pressed', !isSetup && !isReset ? 'true' : 'false');
  if (tabSignup) tabSignup.setAttribute('aria-pressed', isSetup ? 'true' : 'false');

  if (isReset) {
    heading.textContent = 'Recover Offline Password';
    subtitle.textContent = 'Saved account ke liye Username aur 4-Digit Recovery PIN enter karein';
    setupForm.hidden = true;
    loginForm.hidden = true;
    resetForm.hidden = false;
    return;
  }

  if (isSetup) {
    heading.textContent = usersList.length === 0 ? 'Create Offline Profile' : 'Create New User';
    subtitle.textContent = '100% offline multi-user SHA-256 lock (internet ke bina bhi chalega)';
    setupForm.hidden = false;
    loginForm.hidden = true;
    resetForm.hidden = true;
    return;
  }

  const loginUserInput = document.getElementById('auth-login-username');
  if (loginUserInput) {
    if (!loginUserInput.value.trim() && usersList.length > 0) {
      loginUserInput.value = userSelect?.value || state.authProfile?.username || usersList[0].username;
    }
  }
  const selectedUser = findUserByUsername(usersList, loginUserInput?.value) || state.authProfile;

  heading.textContent = 'Command Center Login';
  subtitle.textContent = selectedUser
    ? `Sign in as ${selectedUser.displayName} (@${selectedUser.username}) ya doosra user chunein.`
    : usersList.length === 0
      ? 'Abhi koi user saved nahi hai. Pehle "Create New User" par profile banayein.'
      : 'Continue karne ke liye apna username aur password enter karein.';
  setupForm.hidden = true;
  loginForm.hidden = false;
  resetForm.hidden = true;
}

function updateLockedTimerBanner(snap) {
  const noteEl = document.getElementById('auth-timer-note');
  if (!noteEl) return;
  if (!snap?.active) {
    noteEl.hidden = true;
    return;
  }
  noteEl.hidden = false;
  const stateLabel = snap.active.isRunning ? 'running in background' : 'paused';
  noteEl.textContent = `⏱️ Active timer ${stateLabel}: ${snap.active.subCategory} (${formatDurationHMS(snap.elapsedMs)})`;
}

function switchView(viewName) {
  if (!VIEW_META[viewName]) return;
  activeView = viewName;

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const isTarget = btn.getAttribute('data-view') === viewName;
    if (isTarget) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  document.querySelectorAll('.view-panel').forEach((panel) => {
    panel.hidden = panel.id !== `view-${viewName}`;
  });

  document.getElementById('view-heading').textContent = VIEW_META[viewName].title;
  document.title = `${VIEW_META[viewName].docTitle} | CDS & BCA Command Center`;

  renderAll(true);
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function renderAll(forceCharts = false) {
  document.getElementById('view-date-sub').textContent = formatDateNice(getLocalDateKey(), true);
  updateLiveTimersAndStats(forceCharts);
  updateSyncStatusUI();
  renderSessionsList('recent-sessions-list', null, 12);
  renderSessionsList('cds-sessions-list', 'cds', 10);
  renderSessionsList('bca-sessions-list', 'bca', 10);
  renderRunsList();
  renderReps();
  renderGtoChecklist();
  renderSsbNotes();
  renderBcaSubjects();
  renderDaySummaryCard();
  renderJournalHistory();
}

function updateSyncStatusUI() {
  const status = getSyncStatusSummary(state.settings.scriptUrl);
  const pill = document.getElementById('sync-status-pill');
  const label = document.getElementById('sync-status-label');
  if (pill && label) {
    pill.classList.remove('is-offline', 'is-pending', 'is-setup', 'is-syncing', 'is-error');
    if (status.code === 'offline') pill.classList.add('is-offline');
    else if (status.code === 'pending') pill.classList.add('is-pending');
    else if (status.code === 'setup') pill.classList.add('is-setup');
    else if (status.code === 'syncing') pill.classList.add('is-syncing');
    else if (status.code === 'error') pill.classList.add('is-error');
    label.textContent = status.label;
  }

  const settingsBadge = document.getElementById('settings-sync-badge');
  const queueInfo = document.getElementById('sync-queue-info');
  if (settingsBadge) settingsBadge.textContent = status.label;
  if (queueInfo) {
    queueInfo.textContent = status.error
      ? `Pending sync queue: ${status.pendingCount} (Last error: ${status.error})`
      : `Pending sync queue: ${status.pendingCount} ${status.pendingCount === 1 ? 'item' : 'items'}`;
  }
}

async function triggerAutoSync(showFeedback = false) {
  updateSyncStatusUI();
  const result = await processSyncQueue(state.settings.scriptUrl, updateSyncStatusUI);
  updateSyncStatusUI();
  if (showFeedback) {
    if (result.skipped) {
      showToast(result.reason);
    } else if (result.ok) {
      showToast(result.syncedCount > 0 ? `${result.syncedCount} pending logs Google Sheet me sync ho gaye!` : 'Sabhi logs pehle se synced hain.');
    } else {
      showToast(`Sync partial: ${result.syncedCount} synced, ${result.remaining} pending (${result.error}).`);
    }
  }
}

// Startup aur internet reconnect par non-looping 2-way background sync chalata hai
async function performTwoWayBackgroundSync(
  showFeedback = false,
  { autoRestoreOnce = false, forceRestore = false } = {}
) {
  updateSyncStatusUI();
  if (!navigator.onLine || !isScriptUrlConfigured(state.settings.scriptUrl)) {
    return;
  }

  // Pehle pending syncQueue flush karega; autoRestoreOnce par ?action=restore page load me sirf 1 baar chalega
  const result = await runTwoWaySync(state.settings.scriptUrl, updateSyncStatusUI, {
    autoRestoreOnce,
    forceRestore,
  });

  if (result.ok && result.restored && result.state) {
    // Cloud restore ke dauran local cds_bca_users_list aur active user ko kabhi wipe na hone dein
    const localUsers = mergeUsersLists(loadUsersList(), state.usersList || []);
    const mergedUsers = mergeUsersLists(localUsers, result.state.usersList || []);
    const localAuth = resolvePreferredAuthProfile(loadActiveUser(), state.authProfile);
    const preferredActive = resolvePreferredAuthProfile(localAuth, result.state.authProfile);

    const candidateMerged = normalizeState({
      ...result.state,
      usersList: mergedUsers,
      authProfile: preferredActive,
    });
    const canonicalCurrent = normalizeState(state);

    if (JSON.stringify(candidateMerged) !== JSON.stringify(canonicalCurrent)) {
      const saved = saveState(candidateMerged);
      if (saved.ok) {
        state = saved.state;
      }

      if (document.activeElement?.id !== 'set-script-url') {
        renderSettingsForm();
      }
      const diaryStatus = document.getElementById('journal-save-status')?.textContent;
      if (diaryStatus !== 'Unsaved changes') {
        const jDate = document.getElementById('journal-date-input')?.value || getLocalDateKey();
        loadJournalFormForDate(jDate);
      }

      renderAll(true);
      syncAuthUI();
    }
  }

  updateSyncStatusUI();

  if (showFeedback && !result.skipped) {
    if (result.ok) {
      if (result.syncedCount > 0 || result.restored) {
        showToast('2-Way Cloud Sync complete ✓');
      } else {
        showToast('Synced ✓ — Sabhi data up-to-date hai.');
      }
    } else if (result.error) {
      showToast(`Sync error: ${result.error}`);
    }
  }
}

// Date ke hisaab se Journal summary, personal diary aur SSB notes combine karke sync queue me daalta hai
function queueJournalAndSsbSync(dateKey) {
  const j = state.journalByDate[dateKey];
  const ssbForDate = state.ssbNotes
    .filter((n) => n.date === dateKey)
    .map((n) => `[${n.tag}] ${n.text}`)
    .join(' | ');

  enqueueSyncItem(
    buildJournalLogPayload(
      {
        date: dateKey,
        josh: j?.josh || DEFAULT_JOSH_LEVEL,
        summary: j?.summary || '',
        personalDiary: j?.personalDiary || '',
        ssbNotes: ssbForDate,
      },
      state
    )
  );
  triggerAutoSync();
}

function registerServiceWorker() {
  const statusText = document.getElementById('sw-status-text');
  if (!('serviceWorker' in navigator)) {
    statusText.textContent = 'Service Worker is browser me supported nahi hai.';
    return;
  }

  let refreshing = false;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      reg.update().catch(() => {});
      statusText.textContent = reg.active
        ? 'Offline Ready ✓ — Sabhi files locally cached hain (bina internet bhi chalega).'
        : 'Offline cache initialize ho raha hai...';
    })
    .catch((err) => {
      statusText.textContent = `Offline cache warning: ${err.message}`;
    });
}

function setupEventListeners() {
  if (listenersReady) return;
  listenersReady = true;

  installDialogLightDismissFallback();

  // Navigation buttons
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView(btn.getAttribute('data-view'));
    });
  });

  // Quick PDF button in header
  document.getElementById('quick-pdf-btn').addEventListener('click', () => {
    generateDetailedPdfReport({
      state,
      activeElapsedByDate: timer.getSnapshot().elapsedByDate,
      rangeType: '7',
    });
  });

  // List event delegation (re-render par duplicate listeners avoid karne ke liye)
  const handleSessionDeleteClick = async (e) => {
    const btn = e.target.closest('button[data-action="delete-session"]');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    const sessionObj = state.sessions.find((item) => item.id === id);
    if (!sessionObj) return;
    const ok = await askConfirmation({
      title: 'Delete Session?',
      message: `${sessionObj.subCategory} (${formatHoursMinutes(sessionObj.durationMs)}) on ${formatDateNice(sessionObj.date)} delete karein?`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    state.sessions = state.sessions.filter((item) => item.id !== id);
    const res = saveState(state);
    if (res.ok) state = res.state;
    showToast('Session deleted.');
    renderAll(true);
  };
  document.getElementById('recent-sessions-list').addEventListener('click', handleSessionDeleteClick);
  document.getElementById('cds-sessions-list').addEventListener('click', handleSessionDeleteClick);
  document.getElementById('bca-sessions-list').addEventListener('click', handleSessionDeleteClick);

  document.getElementById('recent-runs-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action="delete-run"]');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    const run = state.runs.find((r) => r.id === id);
    if (!run) return;
    const ok = await askConfirmation({
      title: 'Delete Run Record?',
      message: `${run.distanceKm} km (${formatDurationHMS(run.durationMs)}) record delete karein?`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    state.runs = state.runs.filter((r) => r.id !== id);
    const res = saveState(state);
    if (res.ok) state = res.state;
    showToast('Run deleted.');
    renderAll(true);
  });

  document.getElementById('ssb-notes-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action="delete-ssb"]');
    if (!btn) return;
    const id = btn.getAttribute('data-id');
    const ok = await askConfirmation({
      title: 'Delete SSB Note?',
      message: 'Kya aap ye SSB note delete karna chahte hain?',
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    state.ssbNotes = state.ssbNotes.filter((n) => n.id !== id);
    const res = saveState(state);
    if (res.ok) state = res.state;
    showToast('SSB note deleted.');
    renderSsbNotes();
  });

  document.getElementById('bca-subjects-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="remove-subject"]');
    if (!btn) return;
    const sub = btn.getAttribute('data-sub');
    if (!sub) return;
    if (state.bcaSubjects.length <= 1) {
      showToast('Kam se kam 1 subject hona zaroori hai.');
      return;
    }
    state.bcaSubjects = state.bcaSubjects.filter((s) => s !== sub);
    const res = saveState(state);
    if (res.ok) state = res.state;
    renderBcaSubjects();
    showToast(`${sub} removed.`);
  });

  document.getElementById('journal-history-list').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-action="edit-journal"]');
    if (editBtn) {
      const dateKey = editBtn.getAttribute('data-date');
      if (!dateKey) return;
      document.getElementById('journal-date-input').value = dateKey;
      loadJournalFormForDate(dateKey);
      document.getElementById('journal-summary').focus();
      return;
    }
    const delBtn = e.target.closest('button[data-action="delete-journal"]');
    if (!delBtn) return;
    const dateKey = delBtn.getAttribute('data-date');
    if (!dateKey) return;
    const ok = await askConfirmation({
      title: 'Delete Diary Entry?',
      message: `${formatDateNice(dateKey, true)} ka journal entry delete karein?`,
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    delete state.journalByDate[dateKey];
    const res = saveState(state);
    if (res.ok) state = res.state;
    if (document.getElementById('journal-date-input').value === dateKey) {
      loadJournalFormForDate(dateKey);
    }
    renderJournalHistory();
    showToast('Diary entry deleted.');
  });

  // Show/Hide Password Toggle Buttons
  document.querySelectorAll('.pw-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-toggle-pw');
      const input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.textContent = showing ? 'Show' : 'Hide';
      btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    });
  });

  // Lock Button in Header & Settings
  const triggerLock = () => {
    if (!state.authProfile && state.usersList.length === 0) return;
    overlayIntentionalOpen = false;
    authDisplayMode = 'login';
    markSessionLocked();
    syncAuthUI('login');
    document.getElementById('auth-login-password').value = '';
    document.getElementById('auth-login-password').focus();
  };
  document.getElementById('header-lock-btn').addEventListener('click', triggerLock);
  document.getElementById('settings-lock-now-btn').addEventListener('click', triggerLock);

  // Switch User & Add New User buttons inside Settings
  document.getElementById('sec-switch-user-btn').addEventListener('click', () => {
    const chosenUsername = document.getElementById('sec-switch-user-select')?.value;
    overlayIntentionalOpen = true;
    authDisplayMode = 'login';
    document.getElementById('auth-login-username').value = chosenUsername || state.authProfile?.username || '';
    document.getElementById('auth-login-password').value = '';
    syncAuthUI('login');
    document.getElementById('auth-login-password').focus();
  });

  document.getElementById('sec-add-user-btn').addEventListener('click', () => {
    overlayIntentionalOpen = true;
    authDisplayMode = 'setup';
    syncAuthUI('setup');
    document.getElementById('auth-setup-name').focus();
  });

  // Lock/Login Overlay Mode Switch Tabs & Cancel Controls
  document.getElementById('auth-tab-login').addEventListener('click', () => {
    authDisplayMode = 'login';
    syncAuthUI('login');
    document.getElementById('auth-login-password').focus();
  });

  document.getElementById('auth-tab-signup').addEventListener('click', () => {
    authDisplayMode = 'setup';
    syncAuthUI('setup');
    document.getElementById('auth-setup-name').focus();
  });

  const closeOptionalOverlay = () => {
    overlayIntentionalOpen = false;
    authDisplayMode = null;
    syncAuthUI();
  };
  document.getElementById('auth-login-cancel-btn').addEventListener('click', closeOptionalOverlay);
  document.getElementById('auth-setup-cancel-btn').addEventListener('click', closeOptionalOverlay);

  // Saved Users Quick-Select Dropdown on Login Screen
  document.getElementById('auth-user-select').addEventListener('change', (e) => {
    const selectedUsername = e.target.value;
    document.getElementById('auth-login-username').value = selectedUsername;
    document.getElementById('auth-login-password').value = '';
    document.getElementById('auth-login-error').hidden = true;
    syncAuthUI('login');
    document.getElementById('auth-login-password').focus();
  });

  // Offline Multi-User Registration Form
  const setupFormEl = document.getElementById('auth-setup-form');
  let setupInProgress = false;
  setupFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (setupInProgress) return;
    const errEl = document.getElementById('auth-setup-error');
    const submitBtn = setupFormEl.querySelector('button[type="submit"]');
    errEl.hidden = true;

    const displayName = document.getElementById('auth-setup-name').value;
    const username = document.getElementById('auth-setup-username').value;
    const password = document.getElementById('auth-setup-password').value;
    const confirm = document.getElementById('auth-setup-confirm').value;
    const recoveryPin = document.getElementById('auth-setup-pin').value;

    if (password !== confirm) {
      errEl.textContent = 'Password aur Confirm Password match nahi kar rahe.';
      errEl.hidden = false;
      return;
    }

    setupInProgress = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const { user, usersList } = await registerUserOffline({
        displayName,
        username,
        password,
        recoveryPin,
        autoLock: true,
      });
      state.usersList = usersList;
      state.authProfile = user;
      const res = saveState(state);
      if (res.ok) state = res.state;
      overlayIntentionalOpen = false;
      authDisplayMode = null;
      markSessionUnlocked(user.autoLock !== false);
      e.target.reset();
      syncAuthUI();

      // Naye multi-user snapshot ko Google Sheet Full_Backup_Snapshot me push karein
      enqueueSyncItem(buildBackupSnapshotPayload(state, 'USER_REGISTERED'));
      triggerAutoSync(false);

      showToast(`User created! Welcome, ${user.displayName} (@${user.username})`);
    } catch (err) {
      errEl.textContent = err.message || 'User account create nahi ho saka.';
      errEl.hidden = false;
    } finally {
      setupInProgress = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Offline Multi-User Login Form
  const loginFormEl = document.getElementById('auth-login-form');
  let loginInProgress = false;
  loginFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (loginInProgress) return;
    const errEl = document.getElementById('auth-login-error');
    const submitBtn = loginFormEl.querySelector('button[type="submit"]');
    errEl.hidden = true;

    const username = document.getElementById('auth-login-username').value;
    const password = document.getElementById('auth-login-password').value;

    loginInProgress = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await authenticateUser(state.usersList, username, password);
      if (!res.ok) {
        errEl.textContent = res.error || 'Username ya Password galat hai.';
        errEl.hidden = false;
        return;
      }

      state.authProfile = res.user;
      state.usersList = loadUsersList();
      const saved = saveState(state);
      if (saved.ok) state = saved.state;
      overlayIntentionalOpen = false;
      authDisplayMode = null;
      markSessionUnlocked(res.user.autoLock !== false && res.user.autoLockOnOpen !== false);
      document.getElementById('auth-login-password').value = '';
      syncAuthUI();
      showToast(`Unlocked — Jai Hind, ${res.user.displayName} (@${res.user.username})!`);
    } finally {
      loginInProgress = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Forgot Password / PIN Reset Navigation & Submit
  document.getElementById('auth-forgot-btn').addEventListener('click', () => {
    const typedUser = document.getElementById('auth-login-username').value.trim();
    document.getElementById('auth-reset-username').value = typedUser || state.authProfile?.username || '';
    authDisplayMode = 'reset';
    syncAuthUI('reset');
    document.getElementById('auth-reset-pin').focus();
  });

  document.getElementById('auth-back-login-btn').addEventListener('click', () => {
    authDisplayMode = 'login';
    syncAuthUI('login');
    document.getElementById('auth-login-password').focus();
  });

  document.getElementById('auth-reset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('auth-reset-error');
    errEl.hidden = true;

    const resetUser = document.getElementById('auth-reset-username').value;
    const pin = document.getElementById('auth-reset-pin').value;
    const newPassword = document.getElementById('auth-reset-password').value;
    const confirm = document.getElementById('auth-reset-confirm').value;

    if (newPassword !== confirm) {
      errEl.textContent = 'New Password aur Confirm Password match nahi kar rahe.';
      errEl.hidden = false;
      return;
    }

    const res = await resetUserPasswordWithPin(state.usersList, resetUser, pin, newPassword);
    if (!res.ok) {
      errEl.textContent = res.error;
      errEl.hidden = false;
      return;
    }

    state.usersList = res.usersList;
    if (state.authProfile && state.authProfile.username.toLowerCase() === res.profile.username.toLowerCase()) {
      state.authProfile = res.profile;
    }
    const saved = saveState(state);
    if (saved.ok) state = saved.state;
    enqueueSyncItem(buildBackupSnapshotPayload(state, 'PASSWORD_RESET'));
    triggerAutoSync(false);
    e.target.reset();
    authDisplayMode = 'login';
    syncAuthUI('login');
    document.getElementById('auth-login-username').value = res.profile.username;
    showToast(`Password reset successful for @${res.profile.username}! Naye password se sign in karein.`);
  });

  // Settings: Auto-Lock Toggle & Update Username/Password Form
  document.getElementById('set-auto-lock').addEventListener('change', (e) => {
    if (!state.authProfile) return;
    const enabled = Boolean(e.target.checked);
    state.authProfile.autoLock = enabled;
    state.authProfile.autoLockOnOpen = enabled;
    state.authProfile.updatedAt = Date.now();
    state.authProfile = persistOfflineAuthProfile(state.authProfile);
    state.usersList = loadUsersList();
    const res = saveState(state);
    if (res.ok) state = res.state;
    markSessionUnlocked(enabled);
    enqueueSyncItem(buildBackupSnapshotPayload(state, 'AUTO_LOCK_UPDATED'));
    triggerAutoSync(false);
    showToast(`Auto-Lock on App Open ${enabled ? 'ON' : 'OFF'}`);
  });

  document.getElementById('account-security-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.authProfile) {
      showToast('Pehle lock screen se user account create karein.');
      return;
    }

    const displayName = document.getElementById('sec-display-name').value;
    const username = document.getElementById('sec-username').value;
    const currentPassword = document.getElementById('sec-current-password').value;
    const newPassword = document.getElementById('sec-new-password').value;

    const res = await updateSecurityProfile(state.authProfile, {
      displayName,
      username,
      currentPassword,
      newPassword,
    });
    if (!res.ok) {
      showToast(res.error);
      return;
    }

    state.authProfile = res.profile;
    state.usersList = res.usersList || loadUsersList();
    const saved = saveState(state);
    if (saved.ok) state = saved.state;
    enqueueSyncItem(buildBackupSnapshotPayload(state, 'SECURITY_PROFILE_UPDATED'));
    triggerAutoSync(false);
    document.getElementById('sec-current-password').value = '';
    document.getElementById('sec-new-password').value = '';
    renderAccountSecuritySettings();
    showToast(`Updated profile: ${state.authProfile.displayName} (@${state.authProfile.username})`);
  });

  // Global Sticky Timer Controls
  document.getElementById('gt-toggle-btn').addEventListener('click', () => {
    const snap = timer.getSnapshot();
    if (!snap.active) return;
    if (snap.active.isRunning) timer.pause();
    else timer.resume();
  });

  document.getElementById('gt-save-btn').addEventListener('click', () => {
    commitCurrentTimer();
  });

  document.getElementById('gt-discard-btn').addEventListener('click', async () => {
    const snap = timer.getSnapshot();
    if (!snap.active) return;
    if (snap.elapsedMs >= 5000) {
      const ok = await askConfirmation({
        title: 'Discard Active Timer?',
        message: `${snap.active.subCategory} (${formatDurationHMS(snap.elapsedMs)}) bina save kiye discard karein?`,
        confirmLabel: 'Discard',
      });
      if (!ok) return;
    }
    timer.discard();
    showToast('Active timer discarded.');
    renderAll(true);
  });

  // Tag chip selection inside CDS & BCA cards
  document.querySelectorAll('.tag-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      const chip = e.target.closest('.tag-chip');
      if (!chip) return;
      row.querySelectorAll('.tag-chip').forEach((c) => c.classList.remove('is-selected'));
      chip.classList.add('is-selected');

      const card = row.closest('.sub-card');
      if (card) {
        const cat = card.getAttribute('data-category');
        const sub = card.getAttribute('data-sub');
        if (timer.isSameTarget(cat, sub)) {
          timer.updateMeta({ tag: chip.getAttribute('data-tag') || '' });
        }
      }
    });
  });

  // Subject Card Start / Pause / Save
  document.querySelectorAll('.js-timer-start').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.sub-card');
      const category = btn.getAttribute('data-category');
      const subCategory = btn.getAttribute('data-sub');

      let tag = card.querySelector('.tag-chip.is-selected')?.getAttribute('data-tag') || '';
      let note = '';

      if (category === 'bca' && subCategory === 'Coding Practical') {
        note = document.getElementById('coding-topic-input').value.trim();
      } else if (category === 'bca' && subCategory === 'BCA Theory') {
        tag = document.getElementById('bca-subject-select').value;
      } else if (category === 'bca' && subCategory === 'Project Work') {
        tag = document.getElementById('project-name-input').value.trim() || 'Project';
      }

      handleStartTimerRequest({ category, subCategory, tag, note });
    });
  });

  document.querySelectorAll('.js-timer-pause').forEach((btn) => {
    btn.addEventListener('click', () => {
      timer.pause();
    });
  });

  document.querySelectorAll('.js-timer-save').forEach((btn) => {
    btn.addEventListener('click', () => {
      const subCategory = btn.getAttribute('data-sub');
      let note = '';
      if (subCategory === 'Coding Practical') {
        note = document.getElementById('coding-topic-input').value.trim();
        document.getElementById('coding-topic-input').value = '';
      }
      commitCurrentTimer(note);
    });
  });

  // Army PT: Running Stopwatch, Grade Preview & Manual Finished-Run Logger
  const distPicker = document.querySelector('.distance-picker');
  const customDistWrap = document.getElementById('custom-dist-wrap');
  const distInput = document.getElementById('run-distance-input');
  const targetLabel = document.getElementById('run-target-label');
  const manualRunForm = document.getElementById('manual-run-form');
  const manualRunDist = document.getElementById('manual-run-dist');
  const manualRunTime = document.getElementById('manual-run-time');
  const manualRunGradeBadge = document.getElementById('manual-run-grade-badge');

  const getSelectedDistance = () => {
    const val = Number(distInput.value);
    return Number.isFinite(val) && val > 0 ? Math.min(200, Math.max(0.1, Number(val.toFixed(2)))) : 1.6;
  };
  selectedRunDistKm = getSelectedDistance();

  const updateManualRunPreview = () => {
    const km = Number(manualRunDist.value) || 1.6;
    const ms = parseRunDurationInput(manualRunTime.value);
    if (!ms) {
      applyGradePill(manualRunGradeBadge, { grade: 'INVALID TIME', code: 'muted' });
      return;
    }
    applyGradePill(manualRunGradeBadge, computeArmyRunGrade(km, ms));
  };
  updateManualRunPreview();

  const syncSelectedDistanceUI = (km) => {
    selectedRunDistKm = km;
    targetLabel.textContent = `Target: ${km} KM`;
    const isRunActive = timer.isSameTarget('physical', 'Running');
    if (isRunActive) {
      timer.updateMeta({ distanceKm: km });
    }
    updateLiveRunGradeUI(isRunActive, isRunActive ? timer.getSnapshot().elapsedMs : 0, km);
    const matchingOpt = [...manualRunDist.options].find((o) => Math.abs(Number(o.value) - km) < 0.02);
    if (matchingOpt) {
      manualRunDist.value = matchingOpt.value;
      updateManualRunPreview();
    }
  };

  distPicker.addEventListener('click', (e) => {
    const chip = e.target.closest('.tag-chip');
    if (!chip) return;
    distPicker.querySelectorAll('.tag-chip').forEach((c) => c.classList.remove('is-selected'));
    chip.classList.add('is-selected');
    const dist = chip.getAttribute('data-dist');
    if (dist === 'custom') {
      customDistWrap.hidden = false;
      distInput.focus();
    } else {
      customDistWrap.hidden = true;
      distInput.value = dist;
    }
    syncSelectedDistanceUI(getSelectedDistance());
  });

  distInput.addEventListener('input', () => {
    syncSelectedDistanceUI(getSelectedDistance());
  });

  document.getElementById('run-start-btn').addEventListener('click', () => {
    const km = getSelectedDistance();
    selectedRunDistKm = km;
    handleStartTimerRequest({
      category: 'physical',
      subCategory: 'Running',
      tag: `${km} KM`,
      distanceKm: km,
    });
  });

  document.getElementById('run-pause-btn').addEventListener('click', () => timer.pause());
  document.getElementById('run-lap-btn').addEventListener('click', () => {
    const lap = timer.recordLap();
    if (lap) showToast(`Lap #${lap.lapNumber}: ${formatDurationHMS(lap.splitMs)}`);
  });
  document.getElementById('run-save-btn').addEventListener('click', () => {
    commitCurrentTimer('', getSelectedDistance());
  });

  manualRunDist.addEventListener('change', updateManualRunPreview);
  manualRunTime.addEventListener('input', updateManualRunPreview);

  manualRunForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const distanceKm = Number(manualRunDist.value) || 1.6;
    const rawTime = manualRunTime.value.trim();
    const durationMs = parseRunDurationInput(rawTime);
    if (!durationMs) {
      showToast('Valid finish time MM:SS format me likhein (e.g., 05:25).');
      manualRunTime.focus();
      return;
    }

    const todayKey = getLocalDateKey();
    const gradeInfo = computeArmyRunGrade(distanceKm, durationMs);
    const runRecord = {
      id: createId('run'),
      date: todayKey,
      distanceKm,
      durationMs,
      grade: gradeInfo.grade,
      laps: [],
      createdAt: Date.now(),
    };
    const sessionRecord = {
      id: createId('sess'),
      date: todayKey,
      category: 'physical',
      subCategory: 'Running',
      tag: `${distanceKm} KM [${gradeInfo.grade}]`,
      durationMs,
      note: `Logged ground run (${rawTime})`,
      createdAt: Date.now(),
    };

    state.runs.unshift(runRecord);
    state.sessions.unshift(sessionRecord);
    const res = saveState(state);
    if (res.ok) {
      state = res.state;
      enqueueSyncItem(
        buildFitnessLogPayload(
          {
            date: todayKey,
            activity: 'Running',
            value: `${distanceKm} km`,
            grade: gradeInfo.grade,
            runTime: formatDurationHMS(durationMs),
            laps: [],
          },
          state
        )
      );
      triggerAutoSync();
      renderAll(true);
      showToast(`Run logged: ${distanceKm} KM in ${rawTime} — ${gradeInfo.grade}`);
    } else {
      showToast('Storage error: Run save nahi ho saka.');
    }
  });

  // Physical PPT Reps Counter (debounced localStorage write, includes Squats)
  document.querySelectorAll('.js-rep-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-type');
      const delta = Number(btn.getAttribute('data-delta'));
      const todayKey = getLocalDateKey();
      const curr = state.repsByDate[todayKey] || { pushups: 0, pullups: 0, situps: 0, squats: 0 };
      curr[type] = Math.max(0, (curr[type] || 0) + delta);
      state.repsByDate[todayKey] = curr;
      renderReps();
      renderDaySummaryCard();
      saveStateDebounced(state, 250);
    });
  });

  document.getElementById('save-reps-btn').addEventListener('click', () => {
    flushPendingStateSave();
    const todayKey = getLocalDateKey();
    const reps = state.repsByDate[todayKey] || { pushups: 0, pullups: 0, situps: 0, squats: 0 };
    const gto = state.gtoByDate?.[todayKey] || {};
    const gtoDone = [gto.ditchJump, gto.ropeClimb, gto.cooldown].filter(Boolean).length;
    const res = saveState(state);
    if (res.ok) state = res.state;
    enqueueSyncItem(
      buildFitnessLogPayload(
        {
          date: todayKey,
          activity: 'Physical Reps & GTO',
          value: `Pull-ups: ${reps.pullups || 0}, Push-ups: ${reps.pushups || 0}, Sit-ups: ${reps.situps || 0}, Squats: ${reps.squats || 0} | GTO: ${gtoDone}/3`,
          runTime: '-',
          laps: [],
        },
        state
      )
    );
    triggerAutoSync();
    renderAll(false);
    showToast(`PT saved (${reps.pullups || 0} pull-ups, ${reps.pushups || 0} push-ups, ${reps.situps || 0} sit-ups, ${reps.squats || 0} squats)`);
  });

  // SSB GTO Obstacle Readiness Checkboxes (debounced save + live Day Summary update)
  document.getElementById('gto-checklist-card').addEventListener('change', (e) => {
    const input = e.target.closest('input[data-gto]');
    if (!input) return;
    const field = input.getAttribute('data-gto');
    if (!field) return;
    const todayKey = getLocalDateKey();
    const curr = state.gtoByDate[todayKey] || { ditchJump: false, ropeClimb: false, cooldown: false };
    curr[field] = Boolean(input.checked);
    state.gtoByDate[todayKey] = curr;
    renderGtoChecklist();
    renderDaySummaryCard();
    saveStateDebounced(state, 250);
    if (curr.ditchJump && curr.ropeClimb && curr.cooldown) {
      showToast('All 3 SSB GTO drills completed today!');
    }
  });

  // SSB Notes Form
  document.getElementById('ssb-note-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const tag = document.getElementById('ssb-tag-select').value;
    const textEl = document.getElementById('ssb-note-text');
    const text = textEl.value.trim();
    if (!text) return;

    const todayKey = getLocalDateKey();
    state.ssbNotes.unshift({
      id: createId('ssb'),
      date: todayKey,
      tag,
      text,
      createdAt: Date.now(),
    });
    const res = saveState(state);
    if (res.ok) state = res.state;
    textEl.value = '';
    renderSsbNotes();
    queueJournalAndSsbSync(todayKey);
    showToast('SSB note saved!');
  });

  // Manage BCA Subjects
  document.getElementById('add-subject-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('new-subject-input');
    const name = input.value.trim();
    if (!name) return;
    if (state.bcaSubjects.some((s) => s.toLowerCase() === name.toLowerCase())) {
      showToast('Ye subject pehle se list me hai.');
      return;
    }
    state.bcaSubjects.push(name);
    const res = saveState(state);
    if (res.ok) state = res.state;
    input.value = '';
    renderBcaSubjects();
    document.getElementById('bca-subject-select').value = name;
    showToast(`Added subject: ${name}`);
  });

  // Personal Diary, Auto-Summary & Date Selector
  const jDateInput = document.getElementById('journal-date-input');
  jDateInput.value = getLocalDateKey();
  loadJournalFormForDate(jDateInput.value);

  jDateInput.addEventListener('change', () => {
    if (jDateInput.value) loadJournalFormForDate(jDateInput.value);
  });

  document.getElementById('autofill-summary-btn').addEventListener('click', () => {
    const dateKey = jDateInput.value || getLocalDateKey();
    const compiled = compileDaySummaryData(state, dateKey, timer.getSnapshot().elapsedByDate);
    const summaryEl = document.getElementById('journal-summary');
    summaryEl.value = compiled.summaryText;
    document.getElementById('journal-save-status').textContent = 'Unsaved changes';
    summaryEl.focus();
    showToast('Aaj Ki Summary auto-fill ho gayi! Save Personal Diary dabayein.');
  });

  document.getElementById('journal-form').addEventListener('input', () => {
    document.getElementById('journal-save-status').textContent = 'Unsaved changes';
  });

  document.getElementById('journal-form').addEventListener('change', (e) => {
    if (e.target?.id === 'journal-josh-select') {
      document.getElementById('journal-save-status').textContent = 'Unsaved changes';
    }
  });

  document.getElementById('journal-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const dateKey = jDateInput.value || getLocalDateKey();
    state.journalByDate[dateKey] = {
      josh: document.getElementById('journal-josh-select').value || DEFAULT_JOSH_LEVEL,
      summary: document.getElementById('journal-summary').value.trim(),
      personalDiary: document.getElementById('journal-diary').value.trim(),
      updatedAt: Date.now(),
    };
    const res = saveState(state);
    if (res.ok) state = res.state;
    document.getElementById('journal-save-status').textContent = 'Saved ✓';
    renderJournalHistory();
    queueJournalAndSsbSync(dateKey);
    showToast(`Personal diary saved for ${formatDateNice(dateKey)}`);
  });

  // PDF Report Form
  const todayKey = getLocalDateKey();
  document.getElementById('report-start-date').value = shiftLocalDateKey(todayKey, -6);
  document.getElementById('report-end-date').value = todayKey;

  document.querySelectorAll('input[name="reportRange"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      document.getElementById('custom-report-dates').hidden = radio.value !== 'custom';
    });
  });

  document.getElementById('pdf-report-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const selected = document.querySelector('input[name="reportRange"]:checked')?.value || '7';
    const customStart = document.getElementById('report-start-date').value;
    const customEnd = document.getElementById('report-end-date').value;
    generateDetailedPdfReport({
      state,
      activeElapsedByDate: timer.getSnapshot().elapsedByDate,
      rangeType: selected,
      customStart,
      customEnd,
    });
  });

  // Settings Form
  renderSettingsForm();
  document.getElementById('set-streak-rule').addEventListener('change', (e) => {
    document.getElementById('streak-min-wrap').hidden = e.target.value !== 'min_minutes';
  });

  document.getElementById('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    state.settings.cdsTargetMin = Math.round(Number(document.getElementById('set-cds-hrs').value || 0) * 60);
    state.settings.bcaTargetMin = Math.round(Number(document.getElementById('set-bca-hrs').value || 0) * 60);
    state.settings.physicalTargetMin = Math.round(Number(document.getElementById('set-phys-hrs').value || 0) * 60);
    state.settings.streakRule = document.getElementById('set-streak-rule').value;
    state.settings.streakMinMinutes = Math.max(5, Number(document.getElementById('set-streak-min').value || 30));
    state.settings.pushupTarget = Math.max(1, Number(document.getElementById('set-pushup-target').value || 40));
    state.settings.pullupTarget = Math.max(1, Number(document.getElementById('set-pullup-target').value || 10));
    state.settings.situpTarget = Math.max(1, Number(document.getElementById('set-situp-target').value || 40));
    state.settings.squatTarget = Math.max(1, Number(document.getElementById('set-squat-target').value || 50));

    const res = saveState(state);
    if (res.ok) state = res.state;
    renderAll(true);
    showToast('Settings updated!');
  });

  // Google Sheets Web App URL, Test Connection, Sync Now & Cloud Restore
  document.getElementById('script-url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const urlVal = document.getElementById('set-script-url').value.trim();
    state.settings.scriptUrl = urlVal || PLACEHOLDER_SCRIPT_URL;
    clearSyncError();
    const res = saveState(state);
    if (res.ok) state = res.state;
    renderSettingsForm();
    updateSyncStatusUI();
    showToast('Web App URL saved!');
    if (navigator.onLine) {
      triggerAutoSync(false);
    }
  });

  const testBtn = document.getElementById('test-sync-btn');
  testBtn.addEventListener('click', async () => {
    const urlVal = document.getElementById('set-script-url').value.trim();
    testBtn.disabled = true;
    showToast('Testing Google Sheet connection...');
    try {
      const res = await testScriptConnection(urlVal);
      showToast(res.ok ? res.message : res.error);
    } finally {
      testBtn.disabled = false;
    }
  });

  const syncNowBtn = document.getElementById('sync-now-btn');
  syncNowBtn.addEventListener('click', async () => {
    syncNowBtn.disabled = true;
    try {
      await performTwoWayBackgroundSync(true, { autoRestoreOnce: false, forceRestore: true });
    } finally {
      syncNowBtn.disabled = false;
    }
  });

  const cloudRestoreBtn = document.getElementById('cloud-restore-btn');
  cloudRestoreBtn.addEventListener('click', async () => {
    const urlVal = document.getElementById('set-script-url').value.trim();
    cloudRestoreBtn.disabled = true;
    showToast('Fetching backup from Google Sheet...');
    try {
      const result = await restoreFromGoogleSheet(urlVal);
      if (!result.ok) {
        showToast(result.error);
        return;
      }
      if (result.empty || !result.state) {
        showToast('Google Sheet me abhi koi backup saved nahi hai.');
        return;
      }

      const { sessions, runs, ssbNotes, journals } = result.summary;
      const ok = await askConfirmation({
        title: 'Restore from Google Sheet?',
        message: `Cloud backup me ${sessions} sessions, ${runs} runs, ${ssbNotes} SSB notes aur ${journals} diary entries mile. Local device data replace karein?`,
        confirmLabel: 'Restore Cloud Data',
        isDanger: false,
      });
      if (!ok) return;

      const localUsers = mergeUsersLists(loadUsersList(), state.usersList || []);
      const prevAuth = resolvePreferredAuthProfile(loadActiveUser(), state.authProfile);
      state = result.state;
      state.usersList = mergeUsersLists(localUsers, state.usersList || []);
      state.authProfile = resolvePreferredAuthProfile(prevAuth, state.authProfile);
      const saved = saveState(state);
      if (saved.ok) state = saved.state;
      renderSettingsForm();
      loadJournalFormForDate(document.getElementById('journal-date-input').value);
      renderAll(true);
      updateSyncStatusUI();
      syncAuthUI();
      showToast('Google Sheet backup restored!');
    } finally {
      cloudRestoreBtn.disabled = false;
    }
  });

  // Export Backup (JSON)
  document.getElementById('export-backup-btn').addEventListener('click', () => {
    flushPendingStateSave();
    const jsonStr = exportBackupJson(state);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cds-bca-backup-${getLocalDateKey()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Backup JSON downloaded!');
  });

  // Import Backup (JSON)
  const importInput = document.getElementById('import-backup-input');
  importInput.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = parseBackupJson(text);
      if (!parsed.ok) {
        showToast(parsed.error);
        return;
      }
      const { sessions, runs, ssbNotes, journals } = parsed.summary;
      const ok = await askConfirmation({
        title: 'Restore Backup?',
        message: `Backup me ${sessions} sessions, ${runs} runs, ${ssbNotes} SSB notes aur ${journals} diary entries hain. Current data replace karein?`,
        confirmLabel: 'Restore Backup',
        isDanger: false,
      });
      if (!ok) return;

      const localUsers = mergeUsersLists(loadUsersList(), state.usersList || []);
      const prevAuth = resolvePreferredAuthProfile(loadActiveUser(), state.authProfile);
      state = parsed.state;
      state.usersList = mergeUsersLists(localUsers, state.usersList || []);
      state.authProfile = resolvePreferredAuthProfile(prevAuth, state.authProfile);
      const res = saveState(state);
      if (res.ok) state = res.state;
      renderSettingsForm();
      loadJournalFormForDate(document.getElementById('journal-date-input').value);
      renderAll(true);
      syncAuthUI();
      showToast('Backup successfully restored!');
    } catch (err) {
      showToast(`Import failed: ${err.message}`);
    }
  });

  // Reset All Data
  document.getElementById('reset-all-btn').addEventListener('click', async () => {
    const ok = await askConfirmation({
      title: 'Reset Everything?',
      message: 'Isse saara local data aur sabhi saved users hamesha ke liye delete ho jayenge. Pehle JSON backup export karna na bhoolein!',
      confirmLabel: 'Yes, Reset All',
    });
    if (!ok) return;

    timer.discard();
    clearLockSessionFlags();
    clearOfflineAuthProfile();
    resetSyncSessionGuards();
    overlayIntentionalOpen = false;
    authDisplayMode = 'setup';
    state = structuredClone(DEFAULT_STATE);
    saveState(state, { allowClearAuth: true });
    saveSyncQueue([]);
    document.getElementById('auth-login-username').value = '';
    document.getElementById('auth-login-password').value = '';
    document.getElementById('auth-reset-username').value = '';
    document.getElementById('sec-display-name').value = '';
    document.getElementById('sec-username').value = '';
    renderSettingsForm();
    loadJournalFormForDate(getLocalDateKey());
    renderAll(true);
    syncAuthUI('setup');
    showToast('All local data cleared.');
  });

  // PWA Install Prompt
  const installBtn = document.getElementById('install-pwa-btn');
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBtn.hidden = false;
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      installBtn.hidden = true;
      showToast('App installed on home screen!');
    }
    deferredInstallPrompt = null;
  });

  // Visibility / Resume / Online / Resize listeners (non-looping, debounced)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingStateSave();
      return;
    }
    if (document.visibilityState === 'visible') {
      const rolledOver = timer.rolloverMidnightIfNeeded();
      updateLiveTimersAndStats(rolledOver);
    }
  });

  window.addEventListener('pagehide', () => {
    flushPendingStateSave();
  });

  window.addEventListener('focus', () => {
    if (timer.rolloverMidnightIfNeeded()) {
      updateLiveTimersAndStats(true);
    }
  });

  window.addEventListener('online', () => {
    updateSyncStatusUI();
    const now = Date.now();
    // Initial boot ke 2.5s ke andar duplicate online event aur rapid reconnect loops ignore karein
    if (now - bootTimestampMs < 2500 || now - lastOnlineSyncAt < 3000) {
      return;
    }
    lastOnlineSyncAt = now;
    performTwoWayBackgroundSync(true, { autoRestoreOnce: true });
  });
  window.addEventListener('offline', updateSyncStatusUI);

  let resizeTimerId = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimerId);
    resizeTimerId = setTimeout(() => {
      if (activeView === 'dashboard') updateTelemetryNumbersOnly(true);
    }, 150);
  });
}

// App Boot: DOMContentLoaded par local UI render karke ek baar 2-way background sync chalata hai
function initApp() {
  bootTimestampMs = Date.now();
  timer.subscribeTick(onTimerTick);
  timer.subscribeState(() => {
    updateLiveTimersAndStats(activeView === 'dashboard');
  });

  updateSyncStatusUI();
  registerServiceWorker();
  setupEventListeners();
  renderAll(true);
  syncAuthUI();
  performTwoWayBackgroundSync(false, { autoRestoreOnce: true });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
