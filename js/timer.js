// Timer engine: Timestamp-based crash-proof timer jo page refresh ya phone lock hone par bhi accurate rehta hai

import {
  computeArmyRunGrade,
  createId,
  getLocalDateKey,
  loadActiveTimerRaw,
  saveActiveTimerRaw,
  splitIntervalByLocalMidnight,
} from './storage.js';

export class TimerEngine {
  constructor() {
    this.activeTimer = loadActiveTimerRaw();
    this.tickListeners = new Set();
    this.stateListeners = new Set();
    this.tickIntervalId = null;
    this.nextMidnightMs = this.computeNextMidnightMs();

    if (this.activeTimer) {
      this.rolloverMidnightIfNeeded();
      if (this.activeTimer.isRunning) {
        this.startTicking();
      }
    }
  }

  computeNextMidnightMs(now = Date.now()) {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
  }

  subscribe(fn) {
    this.tickListeners.add(fn);
    this.stateListeners.add(fn);
    return () => {
      this.tickListeners.delete(fn);
      this.stateListeners.delete(fn);
    };
  }

  // Har 1000ms sirf clock text node update karne ke liye lightweight listener
  subscribeTick(fn) {
    this.tickListeners.add(fn);
    return () => this.tickListeners.delete(fn);
  }

  // Start, pause, resume, lap, save ya midnight rollover par full UI sync karne ke liye listener
  subscribeState(fn) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  notifyTick(now = Date.now()) {
    const tickInfo = {
      category: this.activeTimer?.category || null,
      subCategory: this.activeTimer?.subCategory || null,
      isRunning: Boolean(this.activeTimer?.isRunning),
      elapsedMs: this.getElapsedMs(now),
    };
    for (const fn of this.tickListeners) {
      fn(tickInfo);
    }
  }

  notify(now = Date.now()) {
    const snap = this.getSnapshot(now);
    for (const fn of this.stateListeners) {
      fn(snap);
    }
  }

  // Har second sirf lightweight clock tick chalata hai (no localStorage write, no DOM/chart rebuild)
  startTicking() {
    this.stopTicking();
    this.nextMidnightMs = this.computeNextMidnightMs();
    this.tickIntervalId = setInterval(() => {
      if (!this.activeTimer || !this.activeTimer.isRunning) {
        this.stopTicking();
        return;
      }
      const now = Date.now();
      if (now >= this.nextMidnightMs && this.rolloverMidnightIfNeeded(now)) {
        this.nextMidnightMs = this.computeNextMidnightMs(now);
        this.notify(now);
      }
      this.notifyTick(now);
    }, 1000);
  }

  stopTicking() {
    if (this.tickIntervalId !== null) {
      clearInterval(this.tickIntervalId);
      this.tickIntervalId = null;
    }
  }

  // Agar timer chalte-chalte raat 12 baje (midnight) cross kare toh pichhle din ka hissa alag bucket me daal deta hai
  rolloverMidnightIfNeeded(now = Date.now()) {
    if (!this.activeTimer || !this.activeTimer.isRunning || this.activeTimer.startTime == null) {
      return false;
    }
    const startDateKey = getLocalDateKey(this.activeTimer.startTime);
    const nowDateKey = getLocalDateKey(now);
    if (startDateKey === nowDateKey) {
      this.nextMidnightMs = this.computeNextMidnightMs(now);
      return false;
    }

    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();

    const pastSlices = splitIntervalByLocalMidnight(this.activeTimer.startTime, todayStartMs);
    for (const slice of pastSlices) {
      this.activeTimer.accumulatedByDate[slice.dateKey] =
        (this.activeTimer.accumulatedByDate[slice.dateKey] || 0) + slice.ms;
    }
    this.activeTimer.accumulatedMs = Object.values(this.activeTimer.accumulatedByDate).reduce(
      (sum, v) => sum + v,
      0
    );
    this.activeTimer.startTime = todayStartMs;
    this.nextMidnightMs = this.computeNextMidnightMs(now);
    saveActiveTimerRaw(this.activeTimer);
    return true;
  }

  // Date.now() aur accumulatedMs se exact elapsed time calculate karta hai
  getElapsedMs(now = Date.now()) {
    if (!this.activeTimer) return 0;
    const acc = this.activeTimer.accumulatedMs || 0;
    if (!this.activeTimer.isRunning || this.activeTimer.startTime == null) {
      return Math.max(0, acc);
    }
    return Math.max(0, acc + Math.max(0, now - this.activeTimer.startTime));
  }

  // Live dashboard aur midnight save ke liye date-wise ms breakdown deta hai
  getElapsedByDate(now = Date.now()) {
    if (!this.activeTimer) return {};
    const result = { ...(this.activeTimer.accumulatedByDate || {}) };
    if (this.activeTimer.isRunning && this.activeTimer.startTime != null && now > this.activeTimer.startTime) {
      const slices = splitIntervalByLocalMidnight(this.activeTimer.startTime, now);
      for (const slice of slices) {
        result[slice.dateKey] = (result[slice.dateKey] || 0) + slice.ms;
      }
    }
    return result;
  }

  getSnapshot(now = Date.now()) {
    if (!this.activeTimer) {
      return {
        active: null,
        elapsedMs: 0,
        elapsedByDate: {},
      };
    }
    return {
      active: structuredClone(this.activeTimer),
      elapsedMs: this.getElapsedMs(now),
      elapsedByDate: this.getElapsedByDate(now),
    };
  }

  hasActiveTimer() {
    return this.activeTimer !== null;
  }

  isSameTarget(category, subCategory) {
    return (
      this.activeTimer !== null &&
      this.activeTimer.category === category &&
      this.activeTimer.subCategory === subCategory
    );
  }

  // Naya timer start karke localStorage me timestamp save karta hai
  start({ category, subCategory, tag = '', note = '', distanceKm = null }) {
    const now = Date.now();
    this.activeTimer = {
      id: createId('tmr'),
      category,
      subCategory,
      tag,
      note,
      distanceKm: distanceKm != null ? Number(distanceKm) : null,
      startTime: now,
      accumulatedByDate: {},
      accumulatedMs: 0,
      isRunning: true,
      laps: [],
    };
    saveActiveTimerRaw(this.activeTimer);
    this.startTicking();
    this.notify();
    return this.getSnapshot(now);
  }

  // Pause karte waqt abhi tak ka elapsed time date buckets me store karta hai
  pause() {
    if (!this.activeTimer || !this.activeTimer.isRunning) return;
    const now = Date.now();
    if (this.activeTimer.startTime != null && now > this.activeTimer.startTime) {
      const slices = splitIntervalByLocalMidnight(this.activeTimer.startTime, now);
      for (const slice of slices) {
        this.activeTimer.accumulatedByDate[slice.dateKey] =
          (this.activeTimer.accumulatedByDate[slice.dateKey] || 0) + slice.ms;
      }
    }
    this.activeTimer.accumulatedMs = Object.values(this.activeTimer.accumulatedByDate).reduce(
      (sum, v) => sum + v,
      0
    );
    this.activeTimer.startTime = null;
    this.activeTimer.isRunning = false;
    saveActiveTimerRaw(this.activeTimer);
    this.stopTicking();
    this.notify();
  }

  // Paused timer ko naye startTime ke saath wapas resume karta hai
  resume() {
    if (!this.activeTimer || this.activeTimer.isRunning) return;
    this.activeTimer.startTime = Date.now();
    this.activeTimer.isRunning = true;
    saveActiveTimerRaw(this.activeTimer);
    this.startTicking();
    this.notify();
  }

  updateMeta({ tag, note, distanceKm }) {
    if (!this.activeTimer) return;
    if (typeof tag === 'string') this.activeTimer.tag = tag;
    if (typeof note === 'string') this.activeTimer.note = note;
    if (distanceKm !== undefined) {
      this.activeTimer.distanceKm = distanceKm != null ? Number(distanceKm) : null;
    }
    saveActiveTimerRaw(this.activeTimer);
    this.notify();
  }

  // Running stopwatch me lap time store karta hai
  recordLap() {
    if (!this.activeTimer) return null;
    const now = Date.now();
    const totalMs = this.getElapsedMs(now);
    const prevTotal = this.activeTimer.laps.length > 0
      ? this.activeTimer.laps[this.activeTimer.laps.length - 1].totalMs
      : 0;
    const lap = {
      lapNumber: this.activeTimer.laps.length + 1,
      splitMs: Math.max(0, totalMs - prevTotal),
      totalMs,
    };
    this.activeTimer.laps.push(lap);
    saveActiveTimerRaw(this.activeTimer);
    this.notify();
    return lap;
  }

  // Session ko finalize karke date-wise records list return karta hai
  finishAndExtractSessions(overrideNote = '', overrideDistanceKm = null) {
    if (!this.activeTimer) return null;
    const now = Date.now();
    const byDate = this.getElapsedByDate(now);
    const totalMs = this.getElapsedMs(now);
    const snapshot = structuredClone(this.activeTimer);

    const finalNote = overrideNote.trim() || snapshot.note || '';
    const finalDistance = overrideDistanceKm != null ? Number(overrideDistanceKm) : snapshot.distanceKm;

    const sessions = [];
    for (const [dateKey, ms] of Object.entries(byDate)) {
      if (ms >= 1000) {
        sessions.push({
          id: createId('ses'),
          date: dateKey,
          category: snapshot.category,
          subCategory: snapshot.subCategory,
          tag: snapshot.tag || '',
          durationMs: Math.round(ms),
          note: finalNote,
          createdAt: now,
        });
      }
    }

    let runRecord = null;
    if (snapshot.category === 'physical' && snapshot.subCategory === 'Running' && totalMs >= 1000) {
      const distKm = Math.max(0.1, Number(finalDistance) || 1.6);
      const durMs = Math.round(totalMs);
      runRecord = {
        id: createId('run'),
        date: getLocalDateKey(now),
        distanceKm: distKm,
        durationMs: durMs,
        grade: computeArmyRunGrade(distKm, durMs).grade,
        laps: snapshot.laps || [],
        createdAt: now,
      };
    }

    this.activeTimer = null;
    saveActiveTimerRaw(null);
    this.stopTicking();
    this.notify();

    return {
      totalMs,
      sessions,
      runRecord,
      snapshot,
    };
  }

  discard() {
    this.activeTimer = null;
    saveActiveTimerRaw(null);
    this.stopTicking();
    this.notify();
  }
}

export function formatDurationHMS(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatHoursMinutes(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs === 0) return `${mins}m`;
  if (mins === 0) return `${hrs}h`;
  return `${hrs}h ${mins}m`;
}
