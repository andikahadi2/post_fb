// KPI konten: posting hari ini harus lebih baik dari kemarin. Semua fungsi murni (tanpa I/O) supaya mudah dites.
// Dua metrik, dihitung terpisah, keduanya diisi refreshMetrics setelah >24 jam:
//   reach = history[].metrics.reach (jangkauan unik; metrik utama kalau ada) dan
//   score = history[].metrics.score (reaksi + 3*komentar + 5*share).
// Page kecil -> angkanya kecil dan acak; di bawah ambang SMALL_* KPI ditandai lowData dan tidak dinilai.

export const KPI_MIN_AGE_MS = 24 * 3_600_000;
export const SMALL_SCORE = 5;
export const SMALL_REACH = 50;
export const KPI_METRICS = ["reach", "score"];
const SMALL = { reach: SMALL_REACH, score: SMALL_SCORE };
const AVG_N = 3; // saat lowData baseline = rata-rata AVG_N posting terukur terakhir

// Nilai metrik entri; null kalau belum terukur / error / tanpa reach (undefined atau null).
export const valueOf = (h, metric) => {
  const v = h?.metrics?.[metric];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};
const oldEnough = (h, now, minAgeMs) => minAgeMs <= 0 || now - new Date(h.date) >= minAgeMs;

// Indeks posting terukur (metrics.error / belum diukur / tanpa metrik itu dilewati), kronologis.
function measuredIndexes(history, now, minAgeMs, metric) {
  const out = [];
  history.forEach((h, i) => {
    if (valueOf(h, metric) !== null && oldEnough(h, now, minAgeMs)) out.push(i);
  });
  return out;
}

const targetsFor = (baseline) => ({
  baseline,
  target: baseline + 1,
  stretch: Math.max(Math.ceil(baseline * 1.25), baseline + 1),
});

// Baseline = nilai posting terukur terakhir ("kemarin"). Kalau nilai itu < ambang (lowData), baseline = rata-rata
// 3 posting terukur terakhir (dibulatkan) supaya target tidak ditentukan satu angka yang acak. Tanpa data -> null.
function compute(history, now, minAgeMs, metric) {
  const idx = measuredIndexes(history, now, minAgeMs, metric);
  if (!idx.length) return null;
  const last = valueOf(history[idx.at(-1)], metric);
  const lowData = last < SMALL[metric];
  const recent = idx.slice(-AVG_N).map((i) => valueOf(history[i], metric));
  const baseline = lowData ? Math.round(recent.reduce((a, b) => a + b, 0) / recent.length) : last;
  return { index: idx.at(-1), last, kpi: { metric, ...targetsFor(baseline), lowData } };
}

// Target hari ini untuk satu metrik ("reach" | "score"); tanpa metric -> metrik utama (reach kalau aktif, else score).
// Hasil {metric, baseline, target, stretch, lowData}; null kalau KPI belum aktif.
export function kpiTargets(history, now = new Date(), metric) {
  if (!metric) return kpiTargets(history, now, "reach") ?? kpiTargets(history, now, "score");
  return compute(history, now, KPI_MIN_AGE_MS, metric)?.kpi ?? null;
}

// Target kedua metrik sekaligus: {reach: {...}|null, score: {...}|null}.
export const kpiByMetric = (history, now = new Date()) =>
  Object.fromEntries(KPI_METRICS.map((m) => [m, kpiTargets(history, now, m)]));

// "stretch" (>= stretch), "met" (>= target minimum), "missed" (selainnya), "lowdata" (data kecil: tidak dinilai);
// null kalau tidak bisa dinilai.
export function judgePost(value, kpi) {
  if (!kpi || typeof value !== "number" || !Number.isFinite(value)) return null;
  if (kpi.lowData) return "lowdata";
  if (value >= kpi.stretch) return "stretch";
  if (value >= kpi.target) return "met";
  return "missed";
}

// Nilai posting history[index] terhadap posting terukur sebelumnya; null kalau belum terukur / tidak ada pembanding.
export function kpiStatus(history, index, metric = "score") {
  const value = valueOf(history[index], metric);
  if (value === null) return null;
  const prev = compute(history.slice(0, index), 0, 0, metric);
  if (!prev) return null;
  return { value, status: judgePost(value, prev.kpi), ...prev.kpi };
}

// Nilai terukur terakhir (maks n) urut kronologis + rata-rata (1 desimal; null kalau kosong).
export function kpiTrend(history, n = 7, metric = "score") {
  const values = history.map((h) => valueOf(h, metric)).filter((v) => v !== null).slice(-n);
  const avg = values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10 : null;
  return { scores: values, avg };
}

// Blok satu metrik; null kalau metrik itu belum punya baseline.
function metricSummary(history, now, metric) {
  const c = compute(history, now, KPI_MIN_AGE_MS, metric);
  if (!c) return null;
  const { scores, avg } = kpiTrend(history, 7, metric);
  const st = kpiStatus(history, c.index, metric);
  return { ...c.kpi, last: { value: c.last, status: st?.status ?? null, previous: st?.baseline ?? null }, trend: scores, avg };
}

// Ringkasan untuk dashboard & laporan; null kalau KPI belum aktif. Field level atas = metrik utama (`primary`),
// ditambah blok per metrik {reach, score} (masing-masing null kalau belum punya data).
export function kpiSummary(history, now = new Date()) {
  const blocks = { reach: metricSummary(history, now, "reach"), score: metricSummary(history, now, "score") };
  const primary = blocks.reach ? "reach" : blocks.score ? "score" : null;
  if (!primary) return null;
  return { primary, ...blocks[primary], ...blocks };
}

const STATUS_LABEL = {
  stretch: "✅ stretch tercapai",
  met: "✅ target tercapai",
  missed: "❌ di bawah target",
  lowdata: "⚪ belum dinilai",
};
const METRIC_LABEL = { reach: "👥 Jangkauan", score: "💬 Engagement" };

function metricLines(metric, b) {
  const head = METRIC_LABEL[metric];
  if (!b) return [`${head}: belum ada data`];
  const prev = b.last.previous === null ? "" : ` (sebelumnya ${b.last.previous})`;
  const status = b.last.status ? ` ${STATUS_LABEL[b.last.status]}` : "";
  const lines = [
    head,
    `Kemarin: ${b.last.value}${prev}${status}`,
    `Tren ${b.trend.length} posting: ${b.trend.join(" → ")} (rata-rata ${b.avg})`,
    `🎯 Target hari ini: minimal ${b.target}, stretch ${b.stretch}`,
  ];
  if (b.lowData) lines.push(`ℹ️ Data masih kecil (< ${SMALL[metric]}), belum dinilai; target berdasar rata-rata ${AVG_N} posting terakhir.`);
  return lines;
}

// Teks Telegram ringkas (jangkauan dan engagement berdampingan); null kalau KPI belum aktif.
export function formatKpiReport(history, now = new Date()) {
  const s = kpiSummary(history, now);
  if (!s) return null;
  return ["📊 Laporan KPI konten", ...metricLines("reach", s.reach), ...metricLines("score", s.score)].join("\n");
}

// Caption terbaik (maks 2) dan terburuk (1, bukan yang terbaik) dari posting terukur yang menyimpan caption.
// Diurutkan menurut `metric` (default score); nilai 0 diabaikan supaya contoh tidak diambil dari posting tanpa interaksi.
export function captionExamples(history, metric = "score") {
  const list = history
    .filter((h) => valueOf(h, metric) > 0 && typeof h.caption === "string" && h.caption.trim())
    .map((h) => ({
      caption: h.caption.trim(),
      score: valueOf(h, "score") ?? 0,
      ...(valueOf(h, "reach") !== null && { reach: valueOf(h, "reach") }),
    }))
    .sort((a, b) => b[metric] - a[metric]); // sort stabil: seri tetap urut kronologis
  const best = list.slice(0, 2);
  const worst = list.length > best.length ? list.at(-1) : null;
  return { best, worst };
}
