// Charts module: Pure HTML5 Canvas se offline charts draw karta hai (zero CDN dependency)

const COLORS = {
  cds: '#22c55e',
  bca: '#38bdf8',
  physical: '#f97316',
  grid: 'rgba(148, 163, 184, 0.16)',
  targetLine: 'rgba(248, 250, 252, 0.45)',
  textMuted: '#94a3b8',
  textPrimary: '#e2e8f0',
  surface: '#111c33',
};

// Mobile aur Retina screen par sharp graph dikhane ke liye HiDPI scaling set karta hai
function setupHiDpiCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(260, Math.round(rect.width || 340));
  const height = Math.max(180, Math.round(rect.height || 220));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  canvas.width = width * dpr;
  canvas.height = height * dpr;

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

// Rounded rectangle draw karta hai (purane browsers ke liye fallback ke saath)
function drawRoundedRect(ctx, x, y, w, h, radii) {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radii);
  } else {
    ctx.rect(x, y, w, h);
  }
  ctx.fill();
}

// Decimal hours ko exact aur clean format me dikhata hai (jaise 1.25, 1.5, 2)
function formatCompactHours(hrs) {
  if (!Number.isFinite(hrs) || hrs <= 0) return '0';
  return String(Number(hrs.toFixed(2)));
}

// 7-Day Stacked Bar Chart render karta hai (CDS + BCA + Physical)
export function renderWeeklyBarChart(canvas, daysData, targetHours = 8) {
  if (!canvas || !canvas.getContext) return;
  const { ctx, width, height } = setupHiDpiCanvas(canvas);
  ctx.clearRect(0, 0, width, height);

  const pad = { top: 24, right: 14, bottom: 34, left: 36 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const maxDayHours = Math.max(
    targetHours,
    ...daysData.map((d) => d.cdsHrs + d.bcaHrs + d.physicalHrs),
    2
  );
  const yMax = Math.ceil(maxDayHours + 0.5);

  // Horizontal grid lines aur Y-axis labels
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  const steps = 4;
  for (let i = 0; i <= steps; i += 1) {
    const val = (yMax / steps) * i;
    const y = pad.top + plotH - (val / yMax) * plotH;

    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(width - pad.right, y);
    ctx.stroke();

    ctx.fillStyle = COLORS.textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(`${val.toFixed(val % 1 === 0 ? 0 : 1)}h`, pad.left - 6, y);
  }

  // Daily Target dashed reference line
  if (targetHours > 0 && targetHours <= yMax) {
    const targetY = pad.top + plotH - (targetHours / yMax) * plotH;
    ctx.save();
    ctx.strokeStyle = COLORS.targetLine;
    ctx.setLineDash([5, 4]);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(pad.left, targetY);
    ctx.lineTo(width - pad.right, targetY);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = COLORS.textMuted;
    ctx.textAlign = 'right';
    ctx.fillText(`Goal ${targetHours}h`, width - pad.right, targetY - 9);
  }

  const count = daysData.length || 7;
  const slotW = plotW / count;
  const barW = Math.min(34, Math.max(14, slotW * 0.54));

  daysData.forEach((day, idx) => {
    const x = pad.left + slotW * idx + (slotW - barW) / 2;
    const segments = [
      { value: day.cdsHrs, color: COLORS.cds },
      { value: day.bcaHrs, color: COLORS.bca },
      { value: day.physicalHrs, color: COLORS.physical },
    ].filter((seg) => seg.value > 0);

    let currentBottom = pad.top + plotH;
    const totalHrs = day.cdsHrs + day.bcaHrs + day.physicalHrs;

    // Empty track placeholder bar
    ctx.fillStyle = 'rgba(148, 163, 184, 0.08)';
    drawRoundedRect(ctx, x, pad.top, barW, plotH, 6);

    segments.forEach((seg, segIdx) => {
      const segH = Math.max(2, (seg.value / yMax) * plotH);
      const y = currentBottom - segH;
      const isTop = segIdx === segments.length - 1;
      const radii = isTop ? [6, 6, 0, 0] : [0, 0, 0, 0];

      ctx.fillStyle = seg.color;
      drawRoundedRect(ctx, x, y, barW, segH, radii);
      currentBottom = y;
    });

    // Total hours label bar ke upar
    if (totalHrs >= 0.05) {
      ctx.fillStyle = COLORS.textPrimary;
      ctx.textAlign = 'center';
      ctx.font = '600 10px system-ui, -apple-system, sans-serif';
      ctx.fillText(formatCompactHours(totalHrs), x + barW / 2, Math.max(10, currentBottom - 9));
    }

    // X-axis day label
    ctx.fillStyle = day.isToday ? '#f8fafc' : COLORS.textMuted;
    ctx.font = day.isToday ? '700 11px system-ui, sans-serif' : '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(day.label, x + barW / 2, height - 14);
  });
}

// Category Distribution Donut Chart draw karta hai
export function renderCategoryDonutChart(canvas, totals) {
  if (!canvas || !canvas.getContext) return;
  const { ctx, width, height } = setupHiDpiCanvas(canvas);
  ctx.clearRect(0, 0, width, height);

  const totalMs = (totals.cdsMs || 0) + (totals.bcaMs || 0) + (totals.physicalMs || 0);
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.36;
  const lineWidth = Math.max(16, radius * 0.34);

  // Background track ring
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.lineWidth = lineWidth;
  ctx.stroke();

  if (totalMs > 0) {
    const parts = [
      { ms: totals.cdsMs || 0, color: COLORS.cds },
      { ms: totals.bcaMs || 0, color: COLORS.bca },
      { ms: totals.physicalMs || 0, color: COLORS.physical },
    ].filter((p) => p.ms > 0);

    let startAngle = -Math.PI / 2;
    for (const part of parts) {
      const sliceAngle = (part.ms / totalMs) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, startAngle, startAngle + sliceAngle);
      ctx.strokeStyle = part.color;
      ctx.lineWidth = lineWidth;
      ctx.lineCap = 'butt';
      ctx.stroke();
      startAngle += sliceAngle;
    }
  }

  // Center text
  const totalHrs = formatCompactHours(totalMs / 3_600_000);
  ctx.fillStyle = COLORS.textPrimary;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 20px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${totalHrs}h`, cx, cy - 8);

  ctx.fillStyle = COLORS.textMuted;
  ctx.font = '11px system-ui, -apple-system, sans-serif';
  ctx.fillText(totalMs > 0 ? 'Logged Today' : 'No Data Yet', cx, cy + 13);
}
