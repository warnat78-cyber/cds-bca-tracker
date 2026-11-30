// Timer engine: Timestamp-based crash-proof timer jo page refresh ya phone lock hone par bhi accurate rehta hai

import {
  createId,
  getLocalDateKey,
  loadActiveTimerRaw,
  saveActiveTimerRaw,
  splitIntervalByLocalMidnight,
} from './storage.js';

export class TimerEngine {
  constructor() {
    this.activeTimer = loadActiveTimerRaw();
    this.listeners = new Set();
    this.tickIntervalId = null;

    if (this.activeTimer) {
      this.rolloverMidnightIfNeeded();
      if (this.activeTimer.isRunning) {
        this.startTicking();
      }
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  notify() {
    for (const fn of this.listeners) {
      fn(this.getSnapshot());
    }
  }

  // Har second UI update trigger karta hai, par asli time calculation Date.now() se hoti hai
  startTicking() {
    this.stopTicking();
    this.tickIntervalId = setInterval(() => {
      if (!this.activeTimer || !this.activeTimer.isRunning) {
        this.stopTicking();
        return;
      }
      this.rolloverMidnightIfNeeded();
      this.notify();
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
      return;
    }
    const startDateKey = getLocalDateKey(this.activeTimer.startTime);
    const nowDateKey = getLocalDateKey(now);
    if (startDateKey === nowDateKey) return;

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
    saveActiveTimerRaw(this.activeTimer);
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
      runRecord = {
        id: createId('run'),
        date: getLocalDateKey(now),
        distanceKm: Math.max(0.1, Number(finalDistance) || 1.6),
        durationMs: Math.round(totalMs),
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
