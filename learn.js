// Belajar dari hasil posting: klasifikasi rule-based (regex/kata kunci, tanpa AI) + statistik per atribut + eskalasi.
// Semua fungsi murni (tanpa I/O) supaya mudah dites. Metrik yang dipakai = metrik utama kpi.js (reach kalau ada, else score).
import { kpiStatus, valueOf } from "./kpi.js";

export const MIN_N = 2; // key baru dianggap terpercaya kalau punya >= MIN_N posting terukur
export const ESCALATE_AT = 2; // streak tidak naik sebesar ini -> mode eskalasi
export const DIMENSIONS = ["topicCategory", "hookStyle", "imageType", "hour"];
export const HOOK_STYLES = ["pertanyaan", "angka", "kontras", "pernyataan"];

// --- Klasifikasi ---

// Urutan = prioritas (yang pertama cocok menang).
const TOPIC_RULES = [
  ["listrik", /listrik|\bev\b|baterai|hybrid|hibrida|\bphev\b/],
  ["harga", /harga|promo|diskon|murah|biaya|\brp\b|pajak/],
  ["tips", /\btips?\b|\bcara\b|perawatan|merawat|servis|hemat/],
  ["motor", /\bmotor\b|sepeda motor|skutik|skuter|\bpcx\b|\bnmax\b|\bvespa\b/],
  ["industri", /produksi|pabrik|regulasi|penjualan|akhiri|\bphk\b|investasi/],
  ["model", /luncur|rilis|generasi baru|model baru/], // "luncur" mencakup meluncur/peluncuran/diluncurkan
];

export function classifyTopic(topic) {
  const t = String(topic ?? "").toLowerCase();
  return TOPIC_RULES.find(([, re]) => re.test(t))?.[0] ?? "lainnya";
}

// Dari baris pertama caption; null kalau caption kosong / bukan string.
export function hookStyle(caption) {
  if (typeof caption !== "string") return null;
  const line = caption.split("\n").map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  if (line.includes("?")) return "pertanyaan";
  if (/\d/.test(line)) return "angka";
  if (/\b(vs|atau|tapi|padahal|justru)\b/i.test(line)) return "kontras";
  return "pernyataan";
}

const IMAGE_RULES = [
  ["interior", /interior|dashboard|cockpit|steering/],
  ["showroom", /showroom|dealership|dealer/],
  ["jalan", /\broad\b|highway|driving|street/],
  ["bengkel", /service|garage|repair|workshop|\bparts?\b/],
];

// Dari keyword gambar (Inggris); null kalau kosong / bukan string.
export function imageType(imageKeywords) {
  if (typeof imageKeywords !== "string" || !imageKeywords.trim()) return null;
  const k = imageKeywords.toLowerCase();
  return IMAGE_RULES.find(([, re]) => re.test(k))?.[0] ?? "kendaraan";
}

// Atribut entri history; entri lama tanpa field baru dihitung ulang dari topic / caption / imageKeywords / date.
export function attrsOf(h) {
  const hour = Number.isInteger(h?.hour) ? h.hour : h?.date && !Number.isNaN(new Date(h.date)) ? new Date(h.date).getHours() : null;
  return {
    topicCategory: h?.topicCategory ?? (h?.topic ? classifyTopic(h.topic) : null),
    hookStyle: h?.hookStyle ?? hookStyle(h?.caption),
    imageType: h?.imageType ?? imageType(h?.imageKeywords),
    hour,
  };
}

// --- Statistik per atribut ---

// reach kalau ada satu pun posting dengan reach, selain itu score (sama dengan metrik utama kpi.js).
export const primaryMetric = (history) => (history.some((h) => valueOf(h, "reach") !== null) ? "reach" : "score");

// {metric, topicCategory: [{key, n, avg}], hookStyle: [...], imageType: [...], hour: [...]} dari posting terukur.
export function learnStats(history, metric = primaryMetric(history)) {
  const acc = Object.fromEntries(DIMENSIONS.map((d) => [d, new Map()]));
  for (const h of history) {
    const v = valueOf(h, metric);
    if (v === null) continue;
    const attrs = attrsOf(h);
    for (const d of DIMENSIONS) {
      if (attrs[d] === null || attrs[d] === undefined) continue;
      const s = acc[d].get(attrs[d]) ?? { n: 0, sum: 0 };
      s.n++;
      s.sum += v;
      acc[d].set(attrs[d], s);
    }
  }
  return {
    metric,
    ...Object.fromEntries(DIMENSIONS.map((d) => [d, [...acc[d]].map(([key, s]) => ({ key, n: s.n, avg: s.sum / s.n }))])),
  };
}

// Key terpercaya (n >= MIN_N) dengan avg tertinggi. null kalau tidak ada, avg tertinggi <= 0, atau puncaknya seri.
// Kategori topik "lainnya" (keranjang sisa) tidak pernah jadi yang terbaik: tidak informatif.
export function bestOf(stats, dim) {
  const trusted = (stats[dim] ?? []).filter((e) => e.n >= MIN_N && !(dim === "topicCategory" && e.key === "lainnya"));
  if (!trusted.length) return null;
  const top = Math.max(...trusted.map((e) => e.avg));
  const winners = trusted.filter((e) => e.avg === top);
  return top > 0 && winners.length === 1 ? winners[0].key : null;
}

// Jam posting terbaik: hanya kalau >= 2 jam berbeda sudah punya n >= MIN_N (kalau tidak, tidak ada pembanding). Informasi saja.
export function bestHour(stats) {
  const trusted = (stats.hour ?? []).filter((e) => e.n >= MIN_N);
  if (trusted.length < 2) return null;
  const hour = bestOf(stats, "hour");
  return hour === null ? null : { hour, avg: trusted.find((e) => e.key === hour).avg };
}

// --- Pemilihan gaya hook ---

// Pola sama dengan pickFormat: gaya yang belum punya MIN_N posting terukur dicoba dulu, lalu 75% terbaik / 25% acak.
// exclude dilewati kecuali semua gaya terkecualikan.
export function pickHookStyle(history, rand = Math.random, exclude = []) {
  const allowed = HOOK_STYLES.filter((s) => !exclude.includes(s));
  const pool = allowed.length ? allowed : HOOK_STYLES;
  const stat = new Map(learnStats(history).hookStyle.map((e) => [e.key, e]));
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const untested = pool.filter((s) => (stat.get(s)?.n ?? 0) < MIN_N);
  if (untested.length) return pick(untested);
  if (rand() < 0.25) return pick(pool);
  return pool.reduce((best, s) => (stat.get(s).avg > stat.get(best).avg ? s : best));
}

// --- Eskalasi ---

// Jumlah posting terukur terakhir berturut-turut yang tidak naik (nilai <= baseline sebelumnya, termasuk saat lowData).
export function missStreak(history, metric = primaryMetric(history)) {
  const idx = [];
  history.forEach((h, i) => valueOf(h, metric) !== null && idx.push(i));
  let streak = 0;
  for (let k = idx.length - 1; k >= 0; k--) {
    const st = kpiStatus(history, idx[k], metric);
    if (!st || st.value > st.baseline) break; // tanpa pembanding, atau naik: berhenti
    streak++;
  }
  return streak;
}

// {streak, escalated, excludeFormats, excludeHooks}; saat eskalasi format/gaya hook 2 posting terakhir dikecualikan.
export function escalation(history) {
  const streak = missStreak(history);
  const escalated = streak >= ESCALATE_AT;
  const last = history.slice(-2);
  return {
    streak,
    escalated,
    excludeFormats: escalated ? last.map((h) => h.format).filter(Boolean) : [],
    excludeHooks: escalated ? last.map((h) => attrsOf(h).hookStyle).filter(Boolean) : [],
  };
}

// --- Prompt, laporan, dashboard ---

const HOOK_GUIDE = {
  pertanyaan: "baris pertama berupa pertanyaan tajam yang memancing opini (pakai tanda tanya).",
  angka: "baris pertama memuat angka/fakta konkret dari judul (jangan mengarang angka di luar judul).",
  kontras: "baris pertama membenturkan dua hal (pakai kata seperti vs, atau, tapi, padahal, justru).",
  pernyataan: "baris pertama pernyataan tegas dan berani, tanpa tanda tanya dan tanpa angka.",
};
const IMAGE_GUIDE = {
  interior: "interior mobil (car interior, dashboard)",
  showroom: "showroom/dealer (car showroom, dealership)",
  jalan: "mobil di jalan (car on road, highway driving)",
  bengkel: "bengkel/servis (car garage, auto repair)",
  kendaraan: "foto kendaraan utuh (merek/jenis kendaraan)",
};
const METRIC_WORD = { reach: "jangkauan", score: "skor engagement" };

// Tambahan prompt generasi: eskalasi (kalau ada), gaya hook hari ini, kategori topik, dan jenis gambar paling berhasil (kalau ada).
export function learnPromptContext(history, { topic, hook, streak = 0 } = {}) {
  const parts = [];
  if (streak >= ESCALATE_AT) {
    parts.push(`ESKALASI: ${streak} hari terakhir ${METRIC_WORD[primaryMetric(history)]} tidak naik. ` +
      `Pendekatan hari ini harus berubah jelas dari posting sebelumnya (hook, sudut pandang, dan gaya), bukan variasi kecil.`);
  }
  if (hook) parts.push(`Gunakan gaya hook: ${hook} - ${HOOK_GUIDE[hook]}`);
  const category = classifyTopic(topic);
  if (topic && category !== "lainnya") parts.push(`Kategori topik hari ini: ${category}.`);
  const img = bestOf(learnStats(history), "imageType");
  if (img) parts.push(`Untuk imageKeywords: utamakan jenis gambar ${img}, yaitu ${IMAGE_GUIDE[img]}, karena jenis ini paling berhasil sejauh ini.`);
  return parts.join("\n\n");
}

// Baris tambahan laporan Telegram: terbaik per atribut + jam posting (informasi saja). Kosong kalau belum ada data.
export function learnReportLines(history) {
  const stats = learnStats(history);
  const best = [["topik", "topicCategory"], ["hook", "hookStyle"], ["gambar", "imageType"]]
    .map(([label, dim]) => [label, bestOf(stats, dim)])
    .filter(([, key]) => key !== null)
    .map(([label, key]) => `${label} ${key}`);
  const lines = best.length ? [`🧠 Terbaik sejauh ini: ${best.join(", ")}`] : [];
  const bh = bestHour(stats);
  if (bh) {
    lines.push(`🕒 Jam posting dengan ${METRIC_WORD[stats.metric]} rata-rata tertinggi: ${String(bh.hour).padStart(2, "0")}:00 ` +
      `(${Math.round(bh.avg * 10) / 10}; hanya informasi, jadwal tidak diubah)`);
  }
  return lines;
}

// Baris eskalasi laporan Telegram; null kalau tidak sedang eskalasi.
export const escalationLine = (streak, format, hook) =>
  streak >= ESCALATE_AT ? `⚠️ ${streak} hari tidak naik, ganti pendekatan: format ${format}, hook ${hook}` : null;

// Untuk dashboard: {best: {topicCategory, hookStyle, imageType}, streak}.
export function learningSummary(history) {
  const stats = learnStats(history);
  return {
    best: Object.fromEntries(["topicCategory", "hookStyle", "imageType"].map((d) => [d, bestOf(stats, d)])),
    streak: missStreak(history, stats.metric),
  };
}
