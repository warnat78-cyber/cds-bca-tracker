// Sync module: Offline queue manage karta hai aur internet aate hi Google Apps Script par data auto-sync karta hai

import {
  PLACEHOLDER_SCRIPT_URL,
  createId,
  loadState,
  loadSyncQueue,
  mergeUsersLists,
  normalizeState,
  readActiveUserFromStorage,
  readUsersListFromStorage,
  resolvePreferredAuthProfile,
  saveSyncQueue,
  writeUsersListToStorage,
} from './storage.js';

let syncInProgress = false;
let twoWayLock = false;
let lastSyncError = null;
let cloudAuthBackfillQueued = false;
let startupRestoreDone = false;

export function resetSyncSessionGuards() {
  startupRestoreDone = false;
  cloudAuthBackfillQueued = false;
}

export function clearSyncError() {
  lastSyncError = null;
}

// Check karta hai ki Web App URL valid hai ya abhi placeholder hi hai
export function isScriptUrlConfigured(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed === PLACEHOLDER_SCRIPT_URL) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

// Timeout signal helper (taaki kharab network par fetch hang na kare)
function createTimeoutSignal(timeoutMs = 12_000) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), timeoutMs);
  return controller.signal;
}

// Payload ko offline syncQueue me add karta hai (fullBackup ke andar authProfile bhi shamil hota hai)
export function enqueueSyncItem({ type, data, fullBackup }) {
  const normalizedBackup = normalizeState(fullBackup);
  const queue = loadSyncQueue();
  queue.push({
    queueId: createId('sync'),
    queuedAt: Date.now(),
    payload: {
      type,
      data,
      fullBackup: normalizedBackup,
    },
  });
  saveSyncQueue(queue);
  return queue.length;
}

// Helper: Exact Apps Script schema payloads banata hai
export function buildSessionLogPayload(session, fullState) {
  return {
    type: 'SESSION_LOG',
    data: {
      date: session.date,
      category: session.category,
      subCategory: session.subCategory,
      minutes: Math.max(1, Math.round(session.durationMs / 60_000)),
      notes: [session.tag, session.note].filter(Boolean).join(' — '),
    },
    fullBackup: fullState,
  };
}

export function buildFitnessLogPayload({ date, activity, value, grade = '', runTime = '', laps = [] }, fullState) {
  return {
    type: 'FITNESS_LOG',
    data: {
      date,
      activity,
      value,
      grade,
      runTime,
      laps,
    },
    fullBackup: fullState,
  };
}

export function buildJournalLogPayload({ date, josh = '', summary = '', personalDiary = '', ssbNotes = '' }, fullState) {
  const combinedSummary = [
    josh ? `Josh: ${josh}` : '',
    summary ? `Summary: ${summary}` : '',
    personalDiary ? `Personal Diary: ${personalDiary}` : '',
  ].filter(Boolean).join(' | ');

  return {
    type: 'JOURNAL_LOG',
    data: {
      date,
      josh,
      summary: combinedSummary || summary,
      personalDiary,
      ssbNotes,
    },
    fullBackup: fullState,
  };
}

// Auth profile create/update hone par Full_Backup_Snapshot ko turant cloud me push karne ke liye payload
export function buildBackupSnapshotPayload(fullState, reason = 'AUTH_PROFILE_SYNC') {
  const cleanState = normalizeState(fullState);
  return {
    type: 'BACKUP_SNAPSHOT',
    data: {
      reason,
      updatedAt: Date.now(),
      username: cleanState.authProfile?.username || '',
    },
    fullBackup: cleanState,
  };
}

// Header badge ke liye current sync status text return karta hai
export function getSyncStatusSummary(scriptUrl) {
  const queue = loadSyncQueue();
  const configured = isScriptUrlConfigured(scriptUrl);
  const online = typeof navigator === 'undefined' ? true : navigator.onLine;

  if (!configured) {
    return {
      code: 'setup',
      label: queue.length > 0 ? `Setup URL (${queue.length} Pending)` : 'Setup URL',
      pendingCount: queue.length,
      online,
      configured: false,
    };
  }

  if (!online) {
    return {
      code: 'offline',
      label: `Offline - ${queue.length} Pending`,
      pendingCount: queue.length,
      online: false,
      configured: true,
    };
  }

  if (syncInProgress) {
    return {
      code: 'syncing',
      label: `Syncing (${queue.length})...`,
      pendingCount: queue.length,
      online: true,
      configured: true,
    };
  }

  if (lastSyncError) {
    return {
      code: 'error',
      label: 'Sync Error',
      error: lastSyncError,
      pendingCount: queue.length,
      online: true,
      configured: true,
    };
  }

  if (queue.length > 0) {
    return {
      code: 'pending',
      label: `Offline - ${queue.length} Pending`,
      pendingCount: queue.length,
      online: true,
      configured: true,
    };
  }

  return {
    code: 'synced',
    label: 'Synced ✓',
    pendingCount: 0,
    online: true,
    configured: true,
  };
}

// CORS-safe POST request bhejta hai (text/plain use karke preflight OPTIONS se bachta hai)
async function postToAppsScript(scriptUrl, payload) {
  const res = await fetch(scriptUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload),
    signal: createTimeoutSignal(15_000),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const text = await res.text();
  if (text) {
    try {
      const json = JSON.parse(text);
      if (json && json.ok === false) {
        throw new Error(json.error || 'Apps Script returned error');
      }
    } catch (err) {
      // Agar HTML/plain ok mila aur JSON parse error tha toh sirf explicit app error par throw karein
      if (err instanceof Error && err.message === 'Apps Script returned error') {
        throw err;
      }
    }
  }
  return true;
}

// Queue me pade sabhi offline items ko ek-ek karke Google Sheet me sync karta hai
export async function processSyncQueue(scriptUrl, onStatusChange = null) {
  if (syncInProgress) {
    return { ok: false, skipped: true, reason: 'Already syncing' };
  }
  if (!isScriptUrlConfigured(scriptUrl)) {
    return { ok: false, skipped: true, reason: 'Web App URL configure nahi hai' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, skipped: true, reason: 'Device offline hai' };
  }

  const initialQueue = loadSyncQueue();
  if (initialQueue.length === 0) {
    return { ok: true, syncedCount: 0, remaining: 0 };
  }

  syncInProgress = true;
  if (onStatusChange) onStatusChange();

  let syncedCount = 0;
  let lastError = null;

  try {
    // Fresh localStorage queue se ek-ek item uthate hain taaki in-flight enqueue kabhi overwrite na ho
    while (true) {
      const currentQueue = loadSyncQueue();
      if (currentQueue.length === 0) break;

      const entry = currentQueue[0];
      try {
        const bodyPayload = entry.payload || entry;
        await postToAppsScript(scriptUrl, bodyPayload);
        syncedCount += 1;

        // Sirf yahi synced item remove karein, baaki naye/purane items safe rahein
        const updatedQueue = loadSyncQueue().filter((q) => q.queueId !== entry.queueId);
        saveSyncQueue(updatedQueue);
      } catch (err) {
        lastError = err.message || 'Network error';
        break;
      }
    }
  } finally {
    const remaining = loadSyncQueue().length;
    lastSyncError = remaining === 0 ? null : (lastError || 'Sync failed');
    syncInProgress = false;
    if (onStatusChange) onStatusChange();
  }

  const finalRemaining = loadSyncQueue().length;
  return {
    ok: finalRemaining === 0,
    syncedCount,
    remaining: finalRemaining,
    error: lastError,
  };
}

// Google Sheet backend connection test karta hai (GET ?action=restore ya ping check)
export async function testScriptConnection(scriptUrl) {
  if (!isScriptUrlConfigured(scriptUrl)) {
    return { ok: false, error: 'Pehle valid Google Apps Script Web App URL save karein.' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, error: 'Internet off hai. Online hone par test karein.' };
  }

  try {
    const url = new URL(scriptUrl);
    url.searchParams.set('action', 'restore');
    const res = await fetch(url.toString(), {
      method: 'GET',
      signal: createTimeoutSignal(12_000),
    });
    if (!res.ok) {
      return { ok: false, error: `Server HTTP ${res.status} error` };
    }
    return { ok: true, message: 'Google Sheet Web App se connection successful raha!' };
  } catch (err) {
    return { ok: false, error: `Connection failed: ${err.message}` };
  }
}

// Google Sheet se ?action=restore ke zariye poora backup wapas laata hai
export async function restoreFromGoogleSheet(scriptUrl) {
  if (!isScriptUrlConfigured(scriptUrl)) {
    return { ok: false, error: 'Valid Google Apps Script Web App URL configure karein.' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, error: 'Cloud restore ke liye internet zaroori hai.' };
  }

  try {
    const url = new URL(scriptUrl);
    url.searchParams.set('action', 'restore');
    const res = await fetch(url.toString(), {
      method: 'GET',
      signal: createTimeoutSignal(15_000),
    });

    if (!res.ok) {
      return { ok: false, error: `Restore failed (HTTP ${res.status})` };
    }

    const payload = await res.json();
    if (!payload || typeof payload !== 'object' || payload.empty === true) {
      return { ok: true, empty: true, state: null };
    }
    if (payload.ok === false) {
      return { ok: false, error: payload.error || 'Apps Script restore error' };
    }

    const rawCandidate = payload.fullBackup || payload.data || payload;
    const hasKnownKeys =
      rawCandidate &&
      typeof rawCandidate === 'object' &&
      ['authProfile', 'usersList', 'settings', 'sessions', 'runs', 'repsByDate', 'gtoByDate', 'ssbNotes', 'journalByDate', 'bcaSubjects'].some(
        (k) => k in rawCandidate
      );

    if (!hasKnownKeys) {
      return { ok: true, empty: true, state: null };
    }

    if (payload.authProfile && !rawCandidate.authProfile) {
      rawCandidate.authProfile = payload.authProfile;
    }
    if (Array.isArray(payload.usersList) && !Array.isArray(rawCandidate.usersList)) {
      rawCandidate.usersList = payload.usersList;
    }

    const restoredState = normalizeState(rawCandidate);
    const cloudHadAuthProfile = Boolean(restoredState.authProfile || restoredState.usersList.length > 0);

    // Local device ke cds_bca_users_list aur active user ko cloud restore par kabhi delete/overwrite na hone dein
    const localUsers = readUsersListFromStorage();
    const localStateFallback = loadState();
    restoredState.usersList = mergeUsersLists(
      mergeUsersLists(localUsers, localStateFallback.usersList),
      restoredState.usersList
    );

    const localAuth = readActiveUserFromStorage() || localStateFallback.authProfile;
    const resolvedAuth = resolvePreferredAuthProfile(localAuth, restoredState.authProfile);
    if (resolvedAuth) {
      restoredState.usersList = mergeUsersLists(restoredState.usersList, [resolvedAuth]);
      const freshMatch = restoredState.usersList.find(
        (u) => u.username.toLowerCase() === resolvedAuth.username.toLowerCase()
      );
      restoredState.authProfile = freshMatch || resolvedAuth;
    }
    if (restoredState.usersList.length > 0) {
      writeUsersListToStorage(restoredState.usersList);
    }

    // User ka active scriptUrl preserve rakhein agar cloud backup me placeholder ho
    if (!isScriptUrlConfigured(restoredState.settings.scriptUrl)) {
      restoredState.settings.scriptUrl = scriptUrl.trim();
    }

    return {
      ok: true,
      empty: false,
      cloudHadAuthProfile,
      state: restoredState,
      summary: {
        sessions: restoredState.sessions.length,
        runs: restoredState.runs.length,
        ssbNotes: restoredState.ssbNotes.length,
        journals: Object.keys(restoredState.journalByDate).length,
      },
    };
  } catch (err) {
    return { ok: false, error: `Cloud restore error: ${err.message}` };
  }
}

// 2-Way Background Sync: Pehle offline syncQueue flush karta hai, phir page load par ek hi baar cloud state pull karta hai
export async function runTwoWaySync(
  scriptUrl,
  onStatusChange = null,
  { autoRestoreOnce = false, forceRestore = false } = {}
) {
  if (twoWayLock || syncInProgress) {
    return { ok: false, skipped: true, reason: 'Sync already in progress' };
  }
  if (!isScriptUrlConfigured(scriptUrl)) {
    return { ok: false, skipped: true, reason: 'Web App URL configure nahi hai' };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: false, skipped: true, reason: 'Device offline hai' };
  }

  twoWayLock = true;
  try {
    // Step 1: Pehle pending offline items ko Google Sheet me push karein
    const pushRes = await processSyncQueue(scriptUrl, onStatusChange);
    if ((!pushRes.ok && !pushRes.skipped) || loadSyncQueue().length > 0) {
      return {
        ok: false,
        stage: 'push',
        syncedCount: pushRes.syncedCount || 0,
        remaining: loadSyncQueue().length,
        error: pushRes.error || 'Pending queue flush nahi ho saki',
      };
    }

    // Startup/online par ?action=restore page load ke dauran sirf ek baar chale (loops avoid karne ke liye)
    if (autoRestoreOnce && startupRestoreDone && !forceRestore) {
      return {
        ok: true,
        syncedCount: pushRes.syncedCount || 0,
        restored: false,
        skippedRestore: true,
        empty: false,
        state: null,
      };
    }

    // Step 2: Queue empty hone ke baad silently latest cloud backup fetch karein
    syncInProgress = true;
    if (onStatusChange) onStatusChange();

    const pullRes = await restoreFromGoogleSheet(scriptUrl);
    if (!pullRes.ok) {
      lastSyncError = pullRes.error || 'Cloud pull failed';
      return {
        ok: false,
        stage: 'pull',
        syncedCount: pushRes.syncedCount || 0,
        error: lastSyncError,
      };
    }

    startupRestoreDone = true;
    lastSyncError = null;
    if (!pullRes.empty && pullRes.state?.authProfile && !pullRes.cloudHadAuthProfile && !cloudAuthBackfillQueued) {
      cloudAuthBackfillQueued = true;
      enqueueSyncItem(buildBackupSnapshotPayload(pullRes.state, 'AUTH_PROFILE_BACKFILL'));
    }

    return {
      ok: true,
      syncedCount: pushRes.syncedCount || 0,
      restored: !pullRes.empty && Boolean(pullRes.state),
      cloudHadAuthProfile: Boolean(pullRes.cloudHadAuthProfile),
      empty: Boolean(pullRes.empty),
      state: pullRes.state || null,
    };
  } finally {
    syncInProgress = false;
    twoWayLock = false;
    if (onStatusChange) onStatusChange();
    if (loadSyncQueue().length > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
      // Pull ke dauran ya backfill me naya item queue hua ho toh ek baar push karein
      setTimeout(() => {
        processSyncQueue(scriptUrl, onStatusChange).catch(() => {});
      }, 0);
    }
  }
}
