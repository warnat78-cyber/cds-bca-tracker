// Storage module: LocalStorage data manage karta hai bina kisi server ke, crash-safe JSON schema ke saath

export const STORAGE_KEY = 'cds_bca_command_center_v1';
export const AUTH_PROFILE_KEY = 'cds_bca_auth_profile';
export const ACTIVE_TIMER_KEY = 'cds_bca_active_timer_v1';
export const SYNC_QUEUE_KEY = 'cds_bca_sync_queue_v1';
export const PLACEHOLDER_SCRIPT_URL = 'PASTE_YOUR_WEB_APP_URL_HERE';
export const DEFAULT_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbxN1js7WBJP1yp_NWUNQF_4kC4naTD0FZsHO5nwtkTM_peBp23gWErL0FKkpjcKSOXCkA/exec';

export const DEFAULT_BCA_SUBJECTS = [
  'Operating Systems',
  'DBMS',
  'Computer Networks',
];

export const DEFAULT_STATE = {
  version: 1,
  authProfile: null,
  settings: {
    cdsTargetMin: 180,      // 3.0 hrs default
    bcaTargetMin: 210,      // 3.5 hrs default
    physicalTargetMin: 90,  // 1.5 hrs default
    streakRule: 'any_session', // 'any_session' ya 'min_minutes'
    streakMinMinutes: 30,
    pushupTarget: 50,
    pullupTarget: 15,
    situpTarget: 50,
    scriptUrl: DEFAULT_SCRIPT_URL,
  },
  bcaSubjects: [...DEFAULT_BCA_SUBJECTS],
  sessions: [],
  runs: [],
  repsByDate: {},
  ssbNotes: [],
  journalByDate: {},
};

// Local date key (YYYY-MM-DD) nikalta hai taaki IST subah UTC shift bug na aaye
export function getLocalDateKey(inputMs = Date.now()) {
  const d = new Date(Number.isFinite(inputMs) ? inputMs : Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Date key ko +/- din shift karta hai (noon use karke DST bugs se bachta hai)
export function shiftLocalDateKey(dateKey, deltaDays) {
  const parts = String(dateKey).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    return getLocalDateKey();
  }
  const [y, m, d] = parts;
  const dt = new Date(y, m - 1, d + deltaDays, 12, 0, 0, 0);
  return getLocalDateKey(dt.getTime());
}

// Local midnight boundary ke hisaab se [startMs, endMs] ko alag-alag dinon me todta hai
export function splitIntervalByLocalMidnight(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return [];
  }
  const slices = [];
  let cursor = startMs;
  // Guard loop: max 365 din tak split karega taaki infinite loop kabhi na ho
  for (let i = 0; i < 365 && cursor < endMs; i += 1) {
    const d = new Date(cursor);
    const nextMidnight = new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate() + 1,
      0, 0, 0, 0
    ).getTime();

    const sliceEnd = Math.min(endMs, nextMidnight);
    const ms = sliceEnd - cursor;
    if (ms > 0) {
      slices.push({
        dateKey: getLocalDateKey(cursor),
        ms,
        startMs: cursor,
        endMs: sliceEnd,
      });
    }
    cursor = sliceEnd;
  }
  return slices;
}

// Unique ID generator (offline-safe)
export function createId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function isValidDateKey(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

// Auth profile object ko clean validate aur normalize karta hai (autoLock aur autoLockOnOpen dono sync rakhta hai)
export function normalizeAuthProfile(rawProfile) {
  if (!rawProfile || typeof rawProfile !== 'object') return null;
  const username = typeof rawProfile.username === 'string'
    ? rawProfile.username.trim().slice(0, 40)
    : String(rawProfile.username || '').trim().slice(0, 40);
  const passwordHash = typeof rawProfile.passwordHash === 'string'
    ? rawProfile.passwordHash.trim().slice(0, 128)
    : '';
  if (!username || !passwordHash) return null;

  const autoLockFlag = rawProfile.autoLockOnOpen !== false && rawProfile.autoLock !== false;
  const createdAt = Number.isFinite(Number(rawProfile.createdAt)) ? Number(rawProfile.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(rawProfile.updatedAt)) ? Number(rawProfile.updatedAt) : createdAt;

  return {
    displayName: typeof rawProfile.displayName === 'string'
      ? rawProfile.displayName.trim().slice(0, 60) || 'Cadet'
      : 'Cadet',
    username,
    salt: typeof rawProfile.salt === 'string' ? rawProfile.salt.slice(0, 80) : '',
    passwordHash,
    pinHash: typeof rawProfile.pinHash === 'string' ? rawProfile.pinHash.slice(0, 128) : '',
    autoLock: autoLockFlag,
    autoLockOnOpen: autoLockFlag,
    createdAt,
    updatedAt,
  };
}

// Dedicated localStorage key se authProfile safely read karta hai
export function readAuthProfileFromStorage() {
  try {
    const rawText = localStorage.getItem(AUTH_PROFILE_KEY);
    if (!rawText) return null;
    return normalizeAuthProfile(JSON.parse(rawText));
  } catch (err) {
    console.warn('Auth profile storage read failed:', err);
    return null;
  }
}

// Dedicated localStorage key me authProfile likh kar valid JSON save verify karta hai
export function writeAuthProfileToStorage(profile) {
  const clean = normalizeAuthProfile(profile);
  if (!clean) {
    return { ok: false, error: 'Invalid auth profile data.' };
  }
  try {
    localStorage.setItem(AUTH_PROFILE_KEY, JSON.stringify(clean));
    const verifiedRaw = localStorage.getItem(AUTH_PROFILE_KEY);
    if (!verifiedRaw) {
      return { ok: false, error: 'Profile localStorage me verify nahi ho saki.' };
    }
    const verifiedParsed = normalizeAuthProfile(JSON.parse(verifiedRaw));
    if (!verifiedParsed || verifiedParsed.username !== clean.username || verifiedParsed.passwordHash !== clean.passwordHash) {
      return { ok: false, error: 'Saved auth profile JSON verification fail hui.' };
    }
    return { ok: true, profile: verifiedParsed };
  } catch (err) {
    console.error('Auth profile storage write failed:', err);
    return { ok: false, error: err.message || 'Auth storage write failed' };
  }
}

export function removeAuthProfileFromStorage() {
  try {
    localStorage.removeItem(AUTH_PROFILE_KEY);
    return true;
  } catch {
    return false;
  }
}

// Cloud ya partial state ke saath merge karte waqt local valid authProfile ko null/missing overwrite se bachata hai
export function resolvePreferredAuthProfile(localAuth, incomingAuth) {
  const localClean = normalizeAuthProfile(localAuth);
  const incomingClean = normalizeAuthProfile(incomingAuth);
  if (!incomingClean) return localClean;
  if (!localClean) return incomingClean;
  return (localClean.updatedAt || 0) > (incomingClean.updatedAt || 0) ? localClean : incomingClean;
}

// Corrupt ya purane data ko safely clean aur validate karta hai
export function normalizeState(raw) {
  const base = structuredClone(DEFAULT_STATE);
  if (!raw || typeof raw !== 'object') return base;

  // Offline lock/auth profile ko safely validate karta hai (cloud sync aur backup me preserve hota hai)
  base.authProfile = normalizeAuthProfile(raw.authProfile);

  if (raw.settings && typeof raw.settings === 'object') {
    base.settings.cdsTargetMin = clampInt(raw.settings.cdsTargetMin, 0, 1440, base.settings.cdsTargetMin);
    base.settings.bcaTargetMin = clampInt(raw.settings.bcaTargetMin, 0, 1440, base.settings.bcaTargetMin);
    base.settings.physicalTargetMin = clampInt(raw.settings.physicalTargetMin, 0, 1440, base.settings.physicalTargetMin);
    base.settings.streakRule = raw.settings.streakRule === 'min_minutes' ? 'min_minutes' : 'any_session';
    base.settings.streakMinMinutes = clampInt(raw.settings.streakMinMinutes, 5, 720, base.settings.streakMinMinutes);
    base.settings.pushupTarget = clampInt(raw.settings.pushupTarget, 1, 1000, base.settings.pushupTarget);
    base.settings.pullupTarget = clampInt(raw.settings.pullupTarget, 1, 500, base.settings.pullupTarget);
    base.settings.situpTarget = clampInt(raw.settings.situpTarget, 1, 1000, base.settings.situpTarget);
    const rawUrl = typeof raw.settings.scriptUrl === 'string' ? raw.settings.scriptUrl.trim().slice(0, 500) : '';
    base.settings.scriptUrl = rawUrl || DEFAULT_SCRIPT_URL;
  }

  if (Array.isArray(raw.bcaSubjects)) {
    const cleaned = raw.bcaSubjects
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().slice(0, 60));
    base.bcaSubjects = cleaned.length > 0 ? [...new Set(cleaned)] : [...DEFAULT_BCA_SUBJECTS];
  }

  if (Array.isArray(raw.sessions)) {
    base.sessions = raw.sessions
      .filter((item) => item && typeof item === 'object' && isValidDateKey(item.date))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : createId('ses'),
        date: item.date,
        category: ['cds', 'bca', 'physical'].includes(item.category) ? item.category : 'cds',
        subCategory: typeof item.subCategory === 'string' ? item.subCategory.slice(0, 80) : 'General',
        tag: typeof item.tag === 'string' ? item.tag.slice(0, 60) : '',
        durationMs: Math.max(0, Math.round(Number(item.durationMs) || 0)),
        note: typeof item.note === 'string' ? item.note.slice(0, 500) : '',
        createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
      }))
      .filter((item) => item.durationMs > 0);
  }

  if (Array.isArray(raw.runs)) {
    base.runs = raw.runs
      .filter((item) => item && typeof item === 'object' && isValidDateKey(item.date))
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : createId('run'),
        date: item.date,
        distanceKm: Math.max(0.1, Math.min(200, Number(item.distanceKm) || 1.6)),
        durationMs: Math.max(1000, Math.round(Number(item.durationMs) || 0)),
        laps: Array.isArray(item.laps)
          ? item.laps
              .filter((lap) => lap && typeof lap === 'object')
              .map((lap, idx) => ({
                lapNumber: clampInt(lap.lapNumber, 1, 999, idx + 1),
                splitMs: Math.max(0, Math.round(Number(lap.splitMs) || 0)),
                totalMs: Math.max(0, Math.round(Number(lap.totalMs) || 0)),
              }))
          : [],
        createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
      }));
  }

  if (raw.repsByDate && typeof raw.repsByDate === 'object') {
    for (const [dateKey, reps] of Object.entries(raw.repsByDate)) {
      if (!isValidDateKey(dateKey) || !reps || typeof reps !== 'object') continue;
      base.repsByDate[dateKey] = {
        pushups: clampInt(reps.pushups, 0, 5000, 0),
        pullups: clampInt(reps.pullups, 0, 2000, 0),
        situps: clampInt(reps.situps, 0, 5000, 0),
      };
    }
  }

  if (Array.isArray(raw.ssbNotes)) {
    base.ssbNotes = raw.ssbNotes
      .filter((item) => item && typeof item === 'object' && isValidDateKey(item.date) && typeof item.text === 'string' && item.text.trim())
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : createId('ssb'),
        date: item.date,
        tag: typeof item.tag === 'string' ? item.tag.slice(0, 40) : 'News Analysis',
        text: item.text.trim().slice(0, 1500),
        createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
      }));
  }

  if (raw.journalByDate && typeof raw.journalByDate === 'object') {
    for (const [dateKey, entry] of Object.entries(raw.journalByDate)) {
      if (!isValidDateKey(dateKey) || !entry || typeof entry !== 'object') continue;
      base.journalByDate[dateKey] = {
        summary: typeof entry.summary === 'string' ? entry.summary.slice(0, 5000) : '',
        topics: typeof entry.topics === 'string' ? entry.topics.slice(0, 1500) : '',
        codingProgress: typeof entry.codingProgress === 'string' ? entry.codingProgress.slice(0, 1500) : '',
        tomorrowGoal: typeof entry.tomorrowGoal === 'string' ? entry.tomorrowGoal.slice(0, 1500) : '',
        updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : Date.now(),
      };
    }
  }

  return base;
}

export function loadState() {
  const dedicatedAuth = readAuthProfileFromStorage();
  try {
    const rawText = localStorage.getItem(STORAGE_KEY);
    if (!rawText) {
      const initial = structuredClone(DEFAULT_STATE);
      if (dedicatedAuth) {
        initial.authProfile = dedicatedAuth;
      }
      return initial;
    }
    const parsed = JSON.parse(rawText);
    const clean = normalizeState(parsed);
    clean.authProfile = resolvePreferredAuthProfile(dedicatedAuth, clean.authProfile);
    if (clean.authProfile && !dedicatedAuth) {
      writeAuthProfileToStorage(clean.authProfile);
    }
    return clean;
  } catch (err) {
    console.warn('LocalStorage read failed, fallback state loaded:', err);
    const fallback = structuredClone(DEFAULT_STATE);
    if (dedicatedAuth) {
      fallback.authProfile = dedicatedAuth;
    }
    return fallback;
  }
}

export function saveState(state, { allowClearAuth = false } = {}) {
  try {
    const clean = normalizeState(state);
    if (!allowClearAuth) {
      const dedicatedAuth = readAuthProfileFromStorage();
      clean.authProfile = resolvePreferredAuthProfile(dedicatedAuth, clean.authProfile);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    if (clean.authProfile) {
      writeAuthProfileToStorage(clean.authProfile);
    }
    return { ok: true, state: clean };
  } catch (err) {
    console.error('LocalStorage save failed:', err);
    return { ok: false, error: err.message || 'Storage full or unavailable' };
  }
}

export function loadActiveTimerRaw() {
  try {
    const raw = localStorage.getItem(ACTIVE_TIMER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.category || !parsed.subCategory) {
      return null;
    }
    const accumulatedByDate = {};
    if (parsed.accumulatedByDate && typeof parsed.accumulatedByDate === 'object') {
      for (const [k, v] of Object.entries(parsed.accumulatedByDate)) {
        if (isValidDateKey(k) && Number.isFinite(Number(v)) && Number(v) >= 0) {
          accumulatedByDate[k] = Math.round(Number(v));
        }
      }
    }
    const sumByDate = Object.values(accumulatedByDate).reduce((a, b) => a + b, 0);
    const accumulatedMs = sumByDate > 0 ? sumByDate : Math.max(0, Math.round(Number(parsed.accumulatedMs) || 0));
    if (sumByDate === 0 && accumulatedMs > 0) {
      accumulatedByDate[getLocalDateKey(parsed.startTime || Date.now())] = accumulatedMs;
    }

    return {
      id: typeof parsed.id === 'string' ? parsed.id : createId('tmr'),
      category: ['cds', 'bca', 'physical'].includes(parsed.category) ? parsed.category : 'cds',
      subCategory: String(parsed.subCategory).slice(0, 80),
      tag: typeof parsed.tag === 'string' ? parsed.tag.slice(0, 60) : '',
      note: typeof parsed.note === 'string' ? parsed.note.slice(0, 300) : '',
      distanceKm: parsed.distanceKm != null ? Number(parsed.distanceKm) || 1.6 : null,
      startTime: parsed.isRunning && Number.isFinite(Number(parsed.startTime)) ? Number(parsed.startTime) : null,
      accumulatedByDate,
      accumulatedMs,
      isRunning: Boolean(parsed.isRunning) && Number.isFinite(Number(parsed.startTime)),
      laps: Array.isArray(parsed.laps)
        ? parsed.laps
            .filter((lap) => lap && typeof lap === 'object')
            .map((lap, idx) => ({
              lapNumber: clampInt(lap.lapNumber, 1, 999, idx + 1),
              splitMs: Math.max(0, Math.round(Number(lap.splitMs) || 0)),
              totalMs: Math.max(0, Math.round(Number(lap.totalMs) || 0)),
            }))
        : [],
    };
  } catch (err) {
    console.warn('Active timer load failed:', err);
    return null;
  }
}

export function saveActiveTimerRaw(timerObj) {
  try {
    if (!timerObj) {
      localStorage.removeItem(ACTIVE_TIMER_KEY);
    } else {
      localStorage.setItem(ACTIVE_TIMER_KEY, JSON.stringify(timerObj));
    }
    return true;
  } catch (err) {
    console.error('Active timer save failed:', err);
    return false;
  }
}

// Offline Sync Queue ko localStorage me read/write karta hai
export function loadSyncQueue() {
  try {
    const raw = localStorage.getItem(SYNC_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item === 'object' && (item.type || item.payload?.type))
      : [];
  } catch (err) {
    console.warn('Sync queue load failed:', err);
    return [];
  }
}

export function saveSyncQueue(queue) {
  try {
    localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(Array.isArray(queue) ? queue : []));
    return true;
  } catch (err) {
    console.error('Sync queue save failed:', err);
    return false;
  }
}

export function exportBackupJson(state) {
  const payload = {
    app: 'CDS & BCA Command Center',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    data: normalizeState(state),
  };
  return JSON.stringify(payload, null, 2);
}

export function parseBackupJson(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'Invalid JSON structure.' };
    }
    const candidate = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    if (!candidate.settings && !Array.isArray(candidate.sessions) && !candidate.journalByDate && !candidate.authProfile) {
      return { ok: false, error: 'Backup format recognized nahi hua.' };
    }
    const cleanState = normalizeState(candidate);
    return {
      ok: true,
      state: cleanState,
      summary: {
        sessions: cleanState.sessions.length,
        runs: cleanState.runs.length,
        ssbNotes: cleanState.ssbNotes.length,
        journals: Object.keys(cleanState.journalByDate).length,
      },
    };
  } catch (err) {
    return { ok: false, error: `JSON parse error: ${err.message}` };
  }
}

// Streak calculator: Consecutive active days count karta hai
export function calculateStreaks(state, activeElapsedByDate = {}) {
  const todayKey = getLocalDateKey();
  const yesterdayKey = shiftLocalDateKey(todayKey, -1);

  const dayMap = new Map();
  const ensureDay = (dateKey) => {
    if (!dayMap.has(dateKey)) {
      dayMap.set(dateKey, { ms: 0, count: 0 });
    }
    return dayMap.get(dateKey);
  };

  for (const s of state.sessions) {
    const rec = ensureDay(s.date);
    rec.ms += s.durationMs;
    rec.count += 1;
  }
  for (const r of state.runs) {
    const rec = ensureDay(r.date);
    rec.count += 1;
  }
  for (const [dateKey, ms] of Object.entries(activeElapsedByDate)) {
    if (ms >= 60_000) {
      const rec = ensureDay(dateKey);
      rec.ms += ms;
      rec.count += 1;
    }
  }

  const rule = state.settings.streakRule;
  const minMs = state.settings.streakMinMinutes * 60_000;

  const isDayQualified = (dateKey) => {
    const rec = dayMap.get(dateKey);
    if (!rec) return false;
    if (rule === 'min_minutes') return rec.ms >= minMs;
    return rec.count >= 1;
  };

  const todayDone = isDayQualified(todayKey);
  let currentStreak = 0;
  let cursor = todayDone ? todayKey : yesterdayKey;

  while (isDayQualified(cursor)) {
    currentStreak += 1;
    cursor = shiftLocalDateKey(cursor, -1);
    if (currentStreak > 3650) break;
  }

  const qualifiedDates = [...dayMap.keys()].filter(isDayQualified).sort();
  let bestStreak = 0;
  let running = 0;
  let prevDate = null;

  for (const d of qualifiedDates) {
    if (prevDate && shiftLocalDateKey(prevDate, 1) === d) {
      running += 1;
    } else {
      running = 1;
    }
    if (running > bestStreak) bestStreak = running;
    prevDate = d;
  }

  return {
    currentStreak,
    bestStreak: Math.max(bestStreak, currentStreak),
    todayDone,
  };
}
