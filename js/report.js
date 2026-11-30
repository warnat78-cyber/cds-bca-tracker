// Report module: Detailed multi-section A4 Performance Dossier banata hai aur 100% offline window.print() se PDF export karta hai

import { calculateStreaks, getLocalDateKey, shiftLocalDateKey } from './storage.js';
import { formatDurationHMS, formatHoursMinutes } from './timer.js';

// Safe DOM builder (innerHTML ke bina clean nodes create karta hai)
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val == null || val === false) continue;
    if (key === 'className') node.className = val;
    else if (key === 'textContent') node.textContent = val;
    else node.setAttribute(key, val === true ? '' : String(val));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatReportDate(dateKey) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) return String(dateKey || '');
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0);
  if (Number.isNaN(dt.getTime())) return String(dateKey);
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(dt);
}

function formatPace(durationMs, distanceKm) {
  if (!distanceKm || distanceKm <= 0 || durationMs <= 0) return '--:-- /km';
  const secPerKm = Math.round(durationMs / 1000 / distanceKm);
  const mins = Math.floor(secPerKm / 60);
  const secs = secPerKm % 60;
  return `${mins}:${String(secs).padStart(2, '0')} /km`;
}

// Selected range ('today', '7', '30', 'all', 'custom') ke hisaab se date boundaries aur day count nikalta hai
export function resolveReportRange(rangeType, state, customStart = '', customEnd = '') {
  const todayKey = getLocalDateKey();
  if (rangeType === 'today') {
    return { startDateKey: todayKey, endDateKey: todayKey, rangeLabel: 'Today', totalDays: 1 };
  }
  if (rangeType === '30') {
    const start = shiftLocalDateKey(todayKey, -29);
    return { startDateKey: start, endDateKey: todayKey, rangeLabel: 'Last 30 Days', totalDays: 30 };
  }
  if (rangeType === 'all') {
    const allDates = [
      ...state.sessions.map((s) => s.date),
      ...state.runs.map((r) => r.date),
      ...Object.keys(state.repsByDate),
      ...state.ssbNotes.map((n) => n.date),
      ...Object.keys(state.journalByDate),
    ].sort();
    const first = allDates[0] || todayKey;
    const last = allDates[allDates.length - 1] || todayKey;
    const startDt = new Date(`${first}T12:00:00`);
    const endDt = new Date(`${last}T12:00:00`);
    const diffDays = Math.max(1, Math.round((endDt - startDt) / 86_400_000) + 1);
    return {
      startDateKey: first,
      endDateKey: last > todayKey ? last : todayKey,
      rangeLabel: 'All Time',
      totalDays: diffDays,
    };
  }
  if (rangeType === 'custom' && customStart && customEnd) {
    const s = customStart <= customEnd ? customStart : customEnd;
    const e = customStart <= customEnd ? customEnd : customStart;
    const diffDays = Math.max(
      1,
      Math.round((new Date(`${e}T12:00:00`) - new Date(`${s}T12:00:00`)) / 86_400_000) + 1
    );
    return { startDateKey: s, endDateKey: e, rangeLabel: 'Custom Range', totalDays: diffDays };
  }
  const start7 = shiftLocalDateKey(todayKey, -6);
  return { startDateKey: start7, endDateKey: todayKey, rangeLabel: 'Last 7 Days', totalDays: 7 };
}

// Granular subject aur coding breakdown rows taiyar karta hai
function buildGranularBreakdownRows(sessions, state, totalMs) {
  const buckets = new Map();
  const ensureBucket = (group, label) => {
    const key = `${group}::${label}`;
    if (!buckets.has(key)) {
      buckets.set(key, { group, label, ms: 0, count: 0 });
    }
    return buckets.get(key);
  };

  // Standard sub-categories pre-seed karte hain taaki report table complete dikhe
  ['English', 'General Knowledge', 'Elementary Maths'].forEach((s) => ensureBucket('CDS Written', s));
  ['C', 'Python', 'HTML/CSS/JS', 'DSA'].forEach((tag) => ensureBucket('BCA & Coding', `Coding: ${tag}`));
  state.bcaSubjects.forEach((sub) => ensureBucket('BCA & Coding', sub));
  ensureBucket('BCA & Coding', 'Project Work');
  ensureBucket('Army Physical', 'Running');

  for (const s of sessions) {
    let group = 'CDS Written';
    let label = s.subCategory;

    if (s.category === 'bca') {
      group = 'BCA & Coding';
      if (s.subCategory === 'Coding Practical') {
        label = s.tag ? `Coding: ${s.tag}` : 'Coding Practical';
      } else if (s.subCategory === 'BCA Theory') {
        label = s.tag || 'BCA Theory';
      } else if (s.subCategory === 'Project Work') {
        label = s.tag && s.tag !== 'Project' ? `Project: ${s.tag}` : 'Project Work';
      }
    } else if (s.category === 'physical') {
      group = 'Army Physical';
    }

    const bucket = ensureBucket(group, label);
    bucket.ms += s.durationMs;
    bucket.count += 1;
  }

  return [...buckets.values()].map((item) => {
    const mins = Math.round(item.ms / 60_000);
    const hrs = Number((item.ms / 3_600_000).toFixed(2));
    const sharePct = totalMs > 0 ? Math.round((item.ms / totalMs) * 100) : 0;
    return el('tr', {},
      el('td', { textContent: item.group }),
      el('td', { textContent: item.label }),
      el('td', { textContent: `${hrs} hrs` }),
      el('td', { textContent: `${mins} mins` }),
      el('td', { textContent: String(item.count) }),
      el('td', { textContent: `${sharePct}%` })
    );
  });
}

// Poora A4 Performance Dossier render karke window.print() call karta hai
export function generateDetailedPdfReport({ state, activeElapsedByDate = {}, rangeType = '7', customStart = '', customEnd = '' }) {
  const container = document.getElementById('print-report');
  if (!container) return;

  const { startDateKey, endDateKey, rangeLabel, totalDays } = resolveReportRange(
    rangeType,
    state,
    customStart,
    customEnd
  );
  const inRange = (d) => d >= startDateKey && d <= endDateKey;

  // Sessions, Runs, Reps, SSB Notes aur Diary entries chronologically filter karein
  const sessions = state.sessions
    .filter((s) => inRange(s.date))
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const runs = state.runs
    .filter((r) => inRange(r.date))
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const ssbNotes = state.ssbNotes
    .filter((n) => inRange(n.date))
    .toSorted((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const journals = Object.entries(state.journalByDate)
    .filter(([d]) => inRange(d))
    .toSorted(([a], [b]) => a.localeCompare(b));

  const repsDates = Object.entries(state.repsByDate)
    .filter(([d, r]) => inRange(d) && (r.pushups > 0 || r.pullups > 0 || r.situps > 0))
    .toSorted(([a], [b]) => a.localeCompare(b));

  let totalMs = 0;
  const activeDatesSet = new Set();
  for (const s of sessions) {
    totalMs += s.durationMs;
    activeDatesSet.add(s.date);
  }
  for (const r of runs) activeDatesSet.add(r.date);
  for (const [d] of repsDates) activeDatesSet.add(d);

  const dailyTargetMs =
    (state.settings.cdsTargetMin + state.settings.bcaTargetMin + state.settings.physicalTargetMin) * 60_000;
  const periodTargetMs = dailyTargetMs * Math.max(1, rangeType === 'all' ? activeDatesSet.size || 1 : totalDays);
  const targetCompletionPct = periodTargetMs > 0 ? Math.round((totalMs / periodTargetMs) * 100) : 0;

  const totalDistanceKm = runs.reduce((acc, r) => acc + (Number(r.distanceKm) || 0), 0);
  let totalPushups = 0;
  let totalPullups = 0;
  let totalSitups = 0;
  for (const [, reps] of repsDates) {
    totalPushups += reps.pushups || 0;
    totalPullups += reps.pullups || 0;
    totalSitups += reps.situps || 0;
  }
  const totalRepsAll = totalPushups + totalPullups + totalSitups;

  const streaks = calculateStreaks(state, activeElapsedByDate);
  const userDisplay = state.authProfile?.displayName || 'Officer Cadet';
  const userHandle = state.authProfile?.username ? `@${state.authProfile.username}` : 'Offline Profile';

  // Section 1: Official Tactical Header
  const header = el('header', { className: 'print-header' },
    el('div', {},
      el('p', { className: 'print-kicker', textContent: 'TACTICAL PERFORMANCE DOSSIER' }),
      el('h1', { textContent: 'CDS & BCA COMMAND CENTER — PERFORMANCE DOSSIER' }),
      el('p', {
        className: 'print-subline',
        textContent: `Cadet: ${userDisplay} (${userHandle}) • Range: ${rangeLabel} (${formatReportDate(startDateKey)} to ${formatReportDate(endDateKey)})`,
      })
    ),
    el('div', { className: 'print-meta' },
      el('div', { textContent: `Generated: ${new Date().toLocaleString('en-IN')}` }),
      el('div', { textContent: `Consistency Streak: ${streaks.currentStreak} days (Best: ${streaks.bestStreak} days)` })
    )
  );

  // Section 2: Executive KPI Summary Grid
  const totalHrsDec = Number((totalMs / 3_600_000).toFixed(2));
  const kpiSection = el('section', { className: 'print-section' },
    el('h2', { textContent: '1. Executive KPI Summary' }),
    el('div', { className: 'print-kpi-row print-kpi-5' },
      el('div', { className: 'print-kpi-box' },
        el('strong', { textContent: `${formatHoursMinutes(totalMs)} (${totalHrsDec}h)` }),
        el('span', { textContent: 'Total Productive Hours' })
      ),
      el('div', { className: 'print-kpi-box' },
        el('strong', { textContent: `${targetCompletionPct}%` }),
        el('span', { textContent: 'Daily Target Completion %' })
      ),
      el('div', { className: 'print-kpi-box' },
        el('strong', { textContent: `${runs.length} runs (${totalDistanceKm.toFixed(1)} km)` }),
        el('span', { textContent: 'Running Sessions & Distance' })
      ),
      el('div', { className: 'print-kpi-box' },
        el('strong', { textContent: `${totalRepsAll} reps` }),
        el('span', { textContent: `P: ${totalPushups} • PU: ${totalPullups} • S: ${totalSitups}` })
      ),
      el('div', { className: 'print-kpi-box' },
        el('strong', { textContent: `${activeDatesSet.size} days` }),
        el('span', { textContent: 'Active Days Count' })
      )
    )
  );

  // Section 3: Category & Subject-Wise Granular Breakdown Table
  const granularRows = buildGranularBreakdownRows(sessions, state, totalMs);
  const subSection = el('section', { className: 'print-section' },
    el('h2', { textContent: '2. Category & Subject-Wise Granular Breakdown' }),
    el('table', { className: 'print-table' },
      el('thead', {}, el('tr', {},
        el('th', { textContent: 'Category Group' }),
        el('th', { textContent: 'Sub-Category / Subject' }),
        el('th', { textContent: 'Hours' }),
        el('th', { textContent: 'Minutes' }),
        el('th', { textContent: 'Sessions' }),
        el('th', { textContent: '% Share' })
      )),
      el('tbody', {}, ...granularRows)
    )
  );

  // Section 4: Daily Time & Effort Log Table
  const timeLogRows = sessions.length > 0
    ? sessions.map((s) => {
        const mins = Math.round(s.durationMs / 60_000);
        const hrs = Number((s.durationMs / 3_600_000).toFixed(2));
        const subj = s.tag ? `${s.subCategory} (${s.tag})` : s.subCategory;
        return el('tr', {},
          el('td', { textContent: formatReportDate(s.date) }),
          el('td', { textContent: s.category.toUpperCase() }),
          el('td', { textContent: subj }),
          el('td', { textContent: `${mins}m (${hrs}h)` }),
          el('td', { textContent: s.note || '—' })
        );
      })
    : [el('tr', {}, el('td', { colspan: '5', textContent: 'No timed study or physical sessions logged in this period.' }))];

  const timeLogSection = el('section', { className: 'print-section' },
    el('h2', { textContent: '3. Daily Time & Effort Log' }),
    el('table', { className: 'print-table' },
      el('thead', {}, el('tr', {},
        el('th', { textContent: 'Date' }),
        el('th', { textContent: 'Category' }),
        el('th', { textContent: 'Subject / Tag' }),
        el('th', { textContent: 'Duration' }),
        el('th', { textContent: 'Session Notes' })
      )),
      el('tbody', {}, ...timeLogRows)
    )
  );

  // Section 5: Army Physical & Running Performance Table
  const runRows = runs.length > 0
    ? runs.map((r) => {
        const lapSummary = r.laps && r.laps.length > 0
          ? r.laps.map((l) => `L${l.lapNumber}: ${formatDurationHMS(l.splitMs)}`).join(', ')
          : 'No laps recorded';
        return el('tr', {},
          el('td', { textContent: formatReportDate(r.date) }),
          el('td', { textContent: `${r.distanceKm} km` }),
          el('td', { textContent: `${formatDurationHMS(r.durationMs)} (${formatPace(r.durationMs, r.distanceKm)})` }),
          el('td', { textContent: lapSummary })
        );
      })
    : [el('tr', {}, el('td', { colspan: '4', textContent: 'No running sessions recorded in this period.' }))];

  const repRows = repsDates.length > 0
    ? repsDates.map(([dk, r]) =>
        el('tr', {},
          el('td', { textContent: formatReportDate(dk) }),
          el('td', { textContent: String(r.pushups || 0) }),
          el('td', { textContent: String(r.pullups || 0) }),
          el('td', { textContent: String(r.situps || 0) }),
          el('td', { textContent: String((r.pushups || 0) + (r.pullups || 0) + (r.situps || 0)) })
        )
      )
    : [el('tr', {}, el('td', { colspan: '5', textContent: 'No physical reps logged in this period.' }))];

  const physSection = el('section', { className: 'print-section' },
    el('h2', { textContent: '4. Army Physical & Running Performance' }),
    el('h3', { className: 'print-subhead', textContent: 'Running Logs & Lap Splits' }),
    el('table', { className: 'print-table' },
      el('thead', {}, el('tr', {},
        el('th', { textContent: 'Date' }),
        el('th', { textContent: 'Distance' }),
        el('th', { textContent: 'Run Time & Pace' }),
        el('th', { textContent: 'Lap Splits' })
      )),
      el('tbody', {}, ...runRows)
    ),
    el('h3', { className: 'print-subhead', textContent: 'Daily Physical Reps Breakdown' }),
    el('table', { className: 'print-table' },
      el('thead', {}, el('tr', {},
        el('th', { textContent: 'Date' }),
        el('th', { textContent: 'Pushups' }),
        el('th', { textContent: 'Pull-ups / Chin-ups' }),
        el('th', { textContent: 'Situps' }),
        el('th', { textContent: 'Daily Total' })
      )),
      el('tbody', {}, ...repRows)
    )
  );

  // Section 6: Daily Journal & SSB Prep Notes (complete, untruncated text)
  const journalNodes = journals.length > 0
    ? journals.map(([dk, j]) =>
        el('article', { className: 'print-entry' },
          el('strong', { textContent: formatReportDate(dk) }),
          j.topics ? el('p', { textContent: `Topics Covered: ${j.topics}` }) : null,
          j.codingProgress ? el('p', { textContent: `Coding & Practical: ${j.codingProgress}` }) : null,
          j.summary ? el('p', { textContent: `Daily Summary: ${j.summary}` }) : null,
          j.tomorrowGoal ? el('p', { textContent: `Next Target: ${j.tomorrowGoal}` }) : null
        )
      )
    : [el('p', { className: 'print-empty', textContent: 'No daily journal entries recorded in this period.' })];

  const ssbNodes = ssbNotes.length > 0
    ? ssbNotes.map((n) =>
        el('article', { className: 'print-entry' },
          el('strong', { textContent: `[${n.tag}] ${formatReportDate(n.date)}` }),
          el('p', { textContent: n.text })
        )
      )
    : [el('p', { className: 'print-empty', textContent: 'No SSB prep notes recorded in this period.' })];

  const journalSection = el('section', { className: 'print-section' },
    el('h2', { textContent: '5. Daily Journal & SSB Prep Notes' }),
    el('h3', { className: 'print-subhead', textContent: 'Daily Reflection Diary' }),
    ...journalNodes,
    el('h3', { className: 'print-subhead', textContent: 'SSB & Current Affairs Notes' }),
    ...ssbNodes
  );

  container.replaceChildren(header, kpiSection, subSection, timeLogSection, physSection, journalSection);
  window.print();
}
