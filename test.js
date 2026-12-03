import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseHeadlines, parseItems } from "./topics.js";
import { nextRun, parseLog } from "./dashboard.js";
import { CAPTION_FORMATS, catchupDue, engagementScore, fallbackCaption, kpiPromptContext, parseAiReply, parseCandidates, parseScores, pickBestCandidate, pickFormat } from "./post.js";
import { bestHour, bestOf, classifyTopic, escalation, escalationLine, hookStyle, imageType, learnPromptContext, learnReportLines, learnStats, learningSummary, missStreak, pickHookStyle } from "./learn.js";
import { SMALL_REACH, SMALL_SCORE, captionExamples, formatKpiReport, judgePost, kpiByMetric, kpiStatus, kpiSummary, kpiTargets, kpiTrend } from "./kpi.js";

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

// --- Unit: parser ---

check("parseHeadlines: decode entity & buang nama media", () => {
  const xml = `<channel><title>feed</title>` +
    `<item><title>Mobil Listrik &amp; Hybrid Laris - Kompas.com</title></item>` +
    `<item><title>Tips &quot;Aman&quot; Mudik - Tol-Jalan - Detik</title></item>` +
    `</channel>`;
  assert.deepStrictEqual(parseHeadlines(xml), ["Mobil Listrik & Hybrid Laris", 'Tips "Aman" Mudik - Tol-Jalan']);
});

check("parseHeadlines: nama media yang mengandung ' - ' dipotong utuh via <source>", () => {
  const xml = `<item><title>Daihatsu Perkuat Ekspor - Bisnis.com - Otomotif</title><link>x</link>` +
    `<source url="https://otomotif.bisnis.com">Bisnis.com - Otomotif</source></item>`;
  assert.deepStrictEqual(parseHeadlines(xml), ["Daihatsu Perkuat Ekspor"]);
});

check("parseHeadlines: domain media di dalam judul ikut dibuang", () => {
  const xml = `<item><title>Velg Mobil 2026: Tips Memilih - paltv.disway.id - Disway</title><source url="x">Disway</source></item>`;
  assert.deepStrictEqual(parseHeadlines(xml), ["Velg Mobil 2026: Tips Memilih"]);
});

check("parseItems: nama media & domain sumber ikut diambil (domain kosong kalau url tidak valid)", () => {
  const xml = `<item><title>Judul - Kompas</title><source url="https://otomotif.kompas.com">Kompas</source></item>` +
    `<item><title>Lain - X</title><source url="bukan-url">X</source></item>`;
  assert.deepStrictEqual(parseItems(xml), [
    { title: "Judul", sourceName: "Kompas", sourceHost: "otomotif.kompas.com" },
    { title: "Lain", sourceName: "X", sourceHost: "" },
  ]);
});

check("catchupDue: hanya kalau slot hari ini lewat & belum ada posting sesudahnya", () => {
  const at = (h, m = 0) => new Date(2026, 0, 5, h, m);
  const post = (h) => [{ date: at(h).toISOString() }];
  assert.strictEqual(catchupDue([], at(18, 59), 19), false); // belum waktunya
  assert.strictEqual(catchupDue([], at(20), 19), true); // terlewat, belum pernah posting
  assert.strictEqual(catchupDue(post(19), at(20), 19), false); // sudah posting di slot ini
  assert.strictEqual(catchupDue(post(8), at(20), 19), true); // posting lama sebelum slot
  assert.strictEqual(catchupDue([{ date: new Date(2026, 0, 4, 19, 5).toISOString() }], at(20), 19), true); // kemarin
});

check("parseAiReply: JSON dalam code block + keyword array", () => {
  const raw = "```json\n{\"caption\": \" Halo \", \"imageKeywords\": [\"electric SUV\", \"charging station\"]}\n```";
  assert.deepStrictEqual(parseAiReply(raw), { caption: "Halo", imageKeywords: "electric SUV, charging station" });
});

check("parseAiReply: ada teks sebelum JSON", () => {
  assert.strictEqual(parseAiReply('Berikut hasilnya: {"caption":"A","imageKeywords":"car"}').caption, "A");
});

check("parseAiReply: menolak balasan tanpa JSON / field kosong", () => {
  assert.throws(() => parseAiReply("maaf saya tidak bisa"), /tidak berisi JSON/);
  assert.throws(() => parseAiReply('{"caption":"A"}'), /imageKeywords/);
  assert.throws(() => parseAiReply('{"caption":"","imageKeywords":"car"}'), /caption/);
});

check("parseLog: hasil run terakhir menang, tail dibatasi", () => {
  const log = "=== a ===\nPosted! post_id: 1\n=== b ===\nGagal posting: Token expired\n";
  assert.deepStrictEqual(parseLog(log).lastRun, { ok: false, message: "Token expired" });
  assert.strictEqual(parseLog("Posted! x\n").lastRun.ok, true);
  assert.strictEqual(parseLog("").lastRun, null);
  assert.strictEqual(parseLog("x\n".repeat(200)).tail.length, 60);
});

check("nextRun: jadwal 19:00 hari ini, lompat ke besok setelah lewat", () => {
  assert.strictEqual(new Date(nextRun(new Date(2026, 0, 5, 7, 0))).getHours(), 19);
  const d = new Date(nextRun(new Date(2026, 0, 5, 20, 0)));
  assert.deepStrictEqual([d.getDate(), d.getHours()], [6, 19]);
});

// --- Unit: pemilihan format berdasarkan hasil ---

const nameOf = (f) => f.split(":")[0];
const scored = (fmtIdx, score) => ({ format: nameOf(CAPTION_FORMATS[fmtIdx]), metrics: { score } });
// 2 sampel per format, format ke-2 paling tinggi; kecuali yang dikecualikan.
const historyWith = (skip = []) =>
  CAPTION_FORMATS.flatMap((_, i) => (skip.includes(i) ? [] : [scored(i, i === 2 ? 50 : 5), scored(i, i === 2 ? 70 : 5)]));

check("engagementScore: komentar x3, share x5", () => {
  assert.strictEqual(engagementScore({ reactions: 10, comments: 2, shares: 1 }), 21);
});

check("pickFormat: belum ada data -> acak dari semua format", () => {
  assert.strictEqual(pickFormat([], () => 0), CAPTION_FORMATS[0]);
  assert.strictEqual(pickFormat([], () => 0.99), CAPTION_FORMATS.at(-1));
});

check("pickFormat: format yang belum cukup data dicoba dulu", () => {
  assert.strictEqual(pickFormat(historyWith([4]), () => 0.99), CAPTION_FORMATS[4]);
});

check("pickFormat: data lengkap -> 75% pilih rata-rata terbaik, 25% acak", () => {
  const h = historyWith();
  assert.strictEqual(pickFormat(h, () => 0.9), CAPTION_FORMATS[2]);
  assert.strictEqual(pickFormat(h, () => 0.1), CAPTION_FORMATS[0]);
});

check("pickFormat: entri tanpa skor / gagal diukur diabaikan", () => {
  const h = [{ format: nameOf(CAPTION_FORMATS[0]) }, { format: nameOf(CAPTION_FORMATS[0]), metrics: { error: "x" } }];
  assert.strictEqual(pickFormat(h, () => 0), CAPTION_FORMATS[0]);
});

// --- Unit: KPI ---

const NOW = new Date(2026, 0, 10, 12, 0);
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const measured = (hours, score, extra = {}) => ({ date: ago(hours), metrics: { score }, ...extra });
const withReach = (hours, score, reach, extra = {}) => ({ date: ago(hours), metrics: { score, reach }, ...extra });
const T = (baseline, target, stretch, lowData = false, metric = "score") => ({ metric, baseline, target, stretch, lowData });

check("ambang data kecil diekspor", () => {
  assert.deepStrictEqual([SMALL_SCORE, SMALL_REACH], [5, 50]);
});

check("kpiTargets: baseline = skor terukur terakhir >=24 jam; target +1, stretch x1.25 dibulatkan ke atas", () => {
  const h = [measured(100, 10), measured(30, 40), measured(2, 999)]; // yang <24 jam tidak dipakai
  assert.deepStrictEqual(kpiTargets(h, NOW), T(40, 41, 50));
  assert.deepStrictEqual(kpiTargets([measured(30, 7)], NOW), T(7, 8, 9)); // ceil(8.75)
});

check("kpiTargets: stretch minimal sama dengan target minimum (baseline 0 / kecil)", () => {
  assert.deepStrictEqual(kpiTargets([measured(30, 0)], NOW), T(0, 1, 1, true));
  assert.deepStrictEqual(kpiTargets([measured(30, 2)], NOW), T(2, 3, 3, true)); // ceil(2.5)=3
});

check("kpiTargets: tanpa baseline -> null, tidak error (kosong, belum terukur, error metrics, terlalu baru)", () => {
  assert.strictEqual(kpiTargets([], NOW), null);
  assert.strictEqual(kpiTargets([{ date: ago(50) }], NOW), null);
  assert.strictEqual(kpiTargets([{ date: ago(50), metrics: { error: "x" } }, measured(5, 10)], NOW), null);
});

check("kpiTargets: entri error metrics diabaikan, jatuh ke posting terukur sebelumnya", () => {
  const h = [measured(100, 12), { date: ago(40), metrics: { error: "Post deleted" } }, { date: ago(30) }];
  assert.strictEqual(kpiTargets(h, NOW).baseline, 12);
});

check("judgePost: stretch / met / missed", () => {
  const kpi = { baseline: 40, target: 41, stretch: 50 };
  assert.strictEqual(judgePost(50, kpi), "stretch");
  assert.strictEqual(judgePost(41, kpi), "met");
  assert.strictEqual(judgePost(40, kpi), "missed");
  assert.strictEqual(judgePost(10, null), null);
  assert.strictEqual(judgePost(undefined, kpi), null);
  assert.strictEqual(judgePost(1000, { ...kpi, lowData: true }), "lowdata"); // data kecil: tidak dihukum/dihargai
  assert.strictEqual(judgePost(0, { ...kpi, lowData: true }), "lowdata");
});

check("kpiStatus: dinilai terhadap posting terukur sebelumnya; pertama / belum terukur -> null", () => {
  const h = [measured(200, 10), measured(150, 12), measured(100, 20), { date: ago(50), metrics: { error: "x" } }, measured(30, 5)];
  assert.strictEqual(kpiStatus(h, 0), null); // tidak ada pembanding
  assert.strictEqual(kpiStatus(h, 1).status, "met"); // 12 vs target 11, stretch 13
  assert.strictEqual(kpiStatus(h, 2).status, "stretch"); // 20 >= ceil(15)
  assert.strictEqual(kpiStatus(h, 3), null); // error metrics
  assert.strictEqual(kpiStatus(h, 4).status, "missed");
  assert.strictEqual(kpiStatus(h, 4).baseline, 20);
});

check("kpiTrend: maks n skor terakhir urut kronologis + rata-rata; error diabaikan", () => {
  const h = Array.from({ length: 9 }, (_, i) => measured(300 - i * 24, i + 1));
  h.splice(3, 0, { date: ago(1), metrics: { error: "x" } });
  assert.deepStrictEqual(kpiTrend(h), { scores: [3, 4, 5, 6, 7, 8, 9], avg: 6 });
  assert.deepStrictEqual(kpiTrend([measured(30, 1), measured(20, 2)]), { scores: [1, 2], avg: 1.5 });
  assert.deepStrictEqual(kpiTrend([]), { scores: [], avg: null });
});

check("kpiSummary & formatKpiReport: ringkasan dashboard dan teks Telegram", () => {
  const h = [measured(100, 10), measured(70, 20), measured(30, 25)];
  const score = { metric: "score", baseline: 25, target: 26, stretch: 32, lowData: false, last: { value: 25, status: "stretch", previous: 20 }, trend: [10, 20, 25], avg: 18.3 };
  assert.deepStrictEqual(kpiSummary(h, NOW), { primary: "score", ...score, reach: null, score }); // tanpa reach: metrik utama = score
  const text = formatKpiReport(h, NOW);
  assert.match(text, /Jangkauan: belum ada data/);
  assert.match(text, /Engagement\nKemarin: 25 \(sebelumnya 20\) ✅/);
  assert.match(text, /10 → 20 → 25 \(rata-rata 18\.3\)/);
  assert.match(text, /Target hari ini: minimal 26, stretch 32/);
  assert.match(formatKpiReport([measured(30, 9), measured(20, 1)], NOW), /Engagement\nKemarin: 9\n/); // satu posting: tanpa pembanding
  assert.match(formatKpiReport([measured(100, 30), measured(30, 9)], NOW), /❌/);
  assert.strictEqual(formatKpiReport([], NOW), null);
  assert.strictEqual(kpiSummary([measured(2, 5)], NOW), null);
});

check("captionExamples & kpiPromptContext: 2 terbaik, 1 terburuk, target; kosong kalau tidak ada data", () => {
  const h = [
    measured(400, 5, { caption: "rendah" }), measured(300, 50, { caption: "juara" }), measured(200, 30, { caption: "bagus" }),
    measured(100, 10, { caption: "sedang" }), measured(50, 99), // tanpa caption (entri lama) diabaikan
  ];
  assert.deepStrictEqual(captionExamples(h), {
    best: [{ caption: "juara", score: 50 }, { caption: "bagus", score: 30 }],
    worst: { caption: "rendah", score: 5 },
  });
  const ctx = kpiPromptContext(h, kpiTargets(h, NOW));
  assert.match(ctx, /skor engagement posting kemarin 99; target minimal 100, stretch 124/);
  assert.match(ctx, /Contoh caption yang berhasil[\s\S]*\[skor 50\] juara[\s\S]*\[skor 30\] bagus/);
  assert.match(ctx, /Hindari pola ini[\s\S]*\[skor 5\] rendah/);
  assert.strictEqual(kpiPromptContext([]), "");
  assert.deepStrictEqual(captionExamples([measured(30, 5, { caption: "satu" })]), { best: [{ caption: "satu", score: 5 }], worst: null });
});

check("kpi reach vs score: dihitung terpisah, reach jadi metrik utama; reach hanya dari entri yang punya reach", () => {
  const h = [withReach(100, 30, 200), measured(70, 20), withReach(30, 40, 300)]; // entri tengah tanpa reach: diabaikan untuk reach
  assert.deepStrictEqual(kpiTargets(h, NOW), T(300, 301, 375, false, "reach")); // tanpa metric = utama (reach)
  assert.deepStrictEqual(kpiTargets(h, NOW, "score"), T(40, 41, 50));
  assert.deepStrictEqual(kpiByMetric(h, NOW), { reach: T(300, 301, 375, false, "reach"), score: T(40, 41, 50) });
  assert.deepStrictEqual(kpiTrend(h, 7, "reach"), { scores: [200, 300], avg: 250 });
  assert.deepStrictEqual(kpiTrend(h).scores, [30, 20, 40]);
  const s = kpiSummary(h, NOW);
  assert.strictEqual(s.primary, "reach");
  assert.deepStrictEqual([s.baseline, s.target, s.stretch, s.lowData], [300, 301, 375, false]); // level atas = metrik utama
  assert.deepStrictEqual(s.reach.last, { value: 300, status: "stretch", previous: 200 }); // 300 >= 250
  assert.deepStrictEqual(s.score.last, { value: 40, status: "stretch", previous: 20 });
  assert.deepStrictEqual(s.reach.trend, [200, 300]);
  assert.strictEqual(kpiStatus(h, 2, "reach").status, "stretch");
  assert.strictEqual(kpiStatus(h, 1, "reach"), null); // tanpa reach
});

check("kpi reach null/undefined diabaikan; tanpa satu pun reach -> KPI reach null, metrik utama jatuh ke score", () => {
  const h = [withReach(100, 30, null), measured(70, 20), withReach(30, 40, undefined)];
  assert.strictEqual(kpiTargets(h, NOW, "reach"), null);
  assert.deepStrictEqual(kpiTargets(h, NOW), T(40, 41, 50));
  const s = kpiSummary(h, NOW);
  assert.strictEqual(s.primary, "score");
  assert.strictEqual(s.reach, null);
  assert.strictEqual(s.score.baseline, 40);
  assert.deepStrictEqual(kpiTrend(h, 7, "reach"), { scores: [], avg: null });
});

check("kpi lowData: baseline kemarin < ambang -> baseline rata-rata 3 terakhir; >= ambang -> skor kemarin saja", () => {
  // score kecil: kemarin 2 < 5 -> rata-rata 3 terakhir (30, 3, 2) = 11.67 -> 12; entri ke-4 terlama tidak ikut
  const small = [measured(300, 99), measured(100, 30), measured(70, 3), measured(30, 2)];
  assert.deepStrictEqual(kpiTargets(small, NOW, "score"), T(12, 13, 15, true));
  // tepat di ambang = data besar: pakai kemarin, bukan rata-rata
  const big = [measured(100, 1), measured(70, 1), measured(30, SMALL_SCORE)];
  assert.deepStrictEqual(kpiTargets(big, NOW, "score"), T(5, 6, 7, false));
  // reach: ambang 50
  const r = [withReach(100, 1, 10), withReach(70, 1, 20), withReach(30, 1, 49)];
  assert.deepStrictEqual(kpiTargets(r, NOW, "reach"), T(26, 27, 33, true, "reach")); // round(79/3)=26
  const r2 = [withReach(100, 1, 10), withReach(70, 1, 20), withReach(30, 1, SMALL_REACH)];
  assert.deepStrictEqual(kpiTargets(r2, NOW, "reach"), T(50, 51, 63, false, "reach"));
  // rata-rata hanya dari posting >=24 jam & terukur; yang error dilewati
  const mixed = [measured(100, 4), { date: ago(60), metrics: { error: "x" } }, measured(50, 2), measured(5, 100)];
  assert.deepStrictEqual(kpiTargets(mixed, NOW, "score"), T(3, 4, 4, true));
});

check("kpiStatus & kpiSummary: status 'lowdata' saat pembanding kecil (tidak dihukum/dihargai), kembali normal saat besar", () => {
  const h = [measured(200, 1), measured(150, 0), measured(100, 90), measured(30, 3)];
  assert.strictEqual(kpiStatus(h, 1).status, "lowdata"); // 0 vs baseline kecil: bukan missed
  assert.strictEqual(kpiStatus(h, 2).status, "lowdata"); // 90 vs baseline kecil: bukan stretch
  assert.strictEqual(kpiStatus(h, 2).lowData, true);
  assert.strictEqual(kpiStatus(h, 3).status, "missed"); // pembanding 90 sudah besar
  const kecil = [measured(100, 1), measured(30, 2)];
  const s = kpiSummary(kecil, NOW);
  assert.strictEqual(s.lowData, true);
  assert.deepStrictEqual(s.last, { value: 2, status: "lowdata", previous: 1 });
  assert.strictEqual(s.baseline, 2); // round(1.5)
  assert.deepStrictEqual([s.target, s.stretch], [3, 3]);
});

check("formatKpiReport: reach & engagement berdampingan, catatan 'data masih kecil, belum dinilai' bila lowData", () => {
  const h = [withReach(100, 30, 40), withReach(70, 30, 60), withReach(30, 20, 120)];
  const t = formatKpiReport(h, NOW);
  assert.match(t, /👥 Jangkauan\nKemarin: 120 \(sebelumnya 60\) ✅ stretch tercapai\n/);
  assert.match(t, /💬 Engagement\nKemarin: 20 \(sebelumnya 30\) ❌ di bawah target\n/);
  assert.ok(t.indexOf("Jangkauan") < t.indexOf("Engagement"));
  assert.doesNotMatch(t, /data masih kecil/i);
  const kecil = [withReach(70, 1, 10), withReach(30, 2, 20)];
  const k = formatKpiReport(kecil, NOW);
  assert.match(k, /Jangkauan[\s\S]*Data masih kecil \(< 50\), belum dinilai[\s\S]*Engagement[\s\S]*Data masih kecil \(< 5\), belum dinilai/);
  assert.match(k, /⚪ belum dinilai/);
});

check("captionExamples: contoh ber-nilai 0 diabaikan; urut menurut metrik utama kalau diminta", () => {
  const h = [
    withReach(400, 0, 0, { caption: "nol" }),
    withReach(300, 8, 20, { caption: "a" }), withReach(200, 2, 90, { caption: "b" }), withReach(100, 5, 40, { caption: "c" }),
  ];
  assert.deepStrictEqual(captionExamples(h).best, [{ caption: "a", score: 8, reach: 20 }, { caption: "c", score: 5, reach: 40 }]);
  assert.deepStrictEqual(captionExamples(h, "reach"), {
    best: [{ caption: "b", score: 2, reach: 90 }, { caption: "c", score: 5, reach: 40 }],
    worst: { caption: "a", score: 8, reach: 20 },
  });
  assert.deepStrictEqual(captionExamples([measured(30, 0, { caption: "x" }), measured(20, 0, { caption: "y" })]), { best: [], worst: null });
});

check("kpiPromptContext: metrik utama reach; lowData -> fokus hook & pertanyaan dua kubu, bukan angka", () => {
  const h = [withReach(300, 8, 120, { caption: "juara" }), withReach(200, 6, 60, { caption: "biasa" }), withReach(100, 5, 80, { caption: "bagus" })];
  const kpi = kpiTargets(h, NOW);
  assert.strictEqual(kpi.metric, "reach");
  const ctx = kpiPromptContext(h, kpi);
  assert.match(ctx, /jangkauan posting kemarin 80; target minimal 81, stretch 100/);
  assert.match(ctx, /\[jangkauan 120\] juara[\s\S]*\[jangkauan 80\] bagus/);
  assert.match(ctx, /Hindari pola ini[\s\S]*\[jangkauan 60\] biasa/);
  const kecil = [withReach(70, 1, 10, { caption: "x" }), withReach(30, 2, 20, { caption: "y" })];
  const low = kpiPromptContext(kecil, kpiTargets(kecil, NOW));
  assert.match(low, /DATA MASIH KECIL/);
  assert.match(low, /hook[\s\S]*pertanyaan dua kubu/);
  assert.match(low, /Jangan mengejar angka/);
  assert.doesNotMatch(low, /TARGET HARI INI/);
});

// --- Unit: belajar per atribut (learn.js) ---

check("classifyTopic: tiap kategori, prioritas, case-insensitive, default lainnya", () => {
  const c = classifyTopic;
  assert.strictEqual(c("Mobil LISTRIK baru"), "listrik");
  assert.strictEqual(c("EV dan baterai solid state"), "listrik");
  assert.strictEqual(c("Toyota hybrid laris"), "listrik");
  assert.strictEqual(c("Harga Avanza turun, ada promo"), "harga");
  assert.strictEqual(c("Diskon pajak kendaraan Rp 5 juta"), "harga");
  assert.strictEqual(c("Tips merawat AC mobil"), "tips");
  assert.strictEqual(c("Cara hemat BBM"), "tips");
  assert.strictEqual(c("Servis berkala yang sering dilewatkan"), "tips");
  assert.strictEqual(c("Honda PCX terbaru"), "motor");
  assert.strictEqual(c("Sepeda motor matic favorit"), "motor");
  assert.strictEqual(c("Pabrikan akhiri produksi sedan"), "industri");
  assert.strictEqual(c("Regulasi baru, penjualan anjlok, ada PHK"), "industri");
  assert.strictEqual(c("Peluncuran SUV generasi baru"), "model");
  assert.strictEqual(c("Toyota meluncur dengan model baru"), "model");
  assert.strictEqual(c("Berita A"), "lainnya");
  assert.strictEqual(c(undefined), "lainnya");
  // prioritas: listrik > harga > tips > motor > industri > model
  assert.strictEqual(c("Harga motor listrik"), "listrik");
  assert.strictEqual(c("Tips murah merawat motor"), "harga");
  assert.strictEqual(c("Tips motor hemat"), "tips");
  assert.strictEqual(c("Motor baru meluncur"), "motor");
  assert.strictEqual(c("Produksi model baru dimulai"), "industri");
  assert.strictEqual(c("Evaluasi dealer"), "lainnya"); // "ev" hanya sebagai kata utuh
});

check("hookStyle: pertanyaan > angka > kontras > pernyataan, dari baris pertama saja", () => {
  assert.strictEqual(hookStyle("Siap beralih ke mobil listrik?\nIni 3 alasannya"), "pertanyaan");
  assert.strictEqual(hookStyle("Harga naik 15% tahun ini"), "angka");
  assert.strictEqual(hookStyle("Mobil bensin vs hybrid, pilih mana"), "kontras");
  assert.strictEqual(hookStyle("Irit tapi lemot"), "kontras");
  assert.strictEqual(hookStyle("Padahal sudah mahal"), "kontras");
  assert.strictEqual(hookStyle("Mobil listrik makin merajai jalanan"), "pernyataan");
  assert.strictEqual(hookStyle("\n  Baris pertama pernyataan\nBaris dua ada 5 angka dan apa?"), "pernyataan"); // baris kosong dilewati
  assert.strictEqual(hookStyle("Mobil atau motor?"), "pertanyaan"); // ? menang atas kontras
  assert.strictEqual(hookStyle("Tapi apa 2 tapi"), "angka");
  assert.strictEqual(hookStyle(""), null);
  assert.strictEqual(hookStyle(undefined), null);
});

check("imageType: interior / showroom / jalan / bengkel / kendaraan, case-insensitive", () => {
  assert.strictEqual(imageType("car dashboard, steering wheel"), "interior");
  assert.strictEqual(imageType("Cockpit"), "interior");
  assert.strictEqual(imageType("Nissan car, electric SUV, car showroom"), "showroom");
  assert.strictEqual(imageType("car dealership"), "showroom");
  assert.strictEqual(imageType("highway, SUV"), "jalan");
  assert.strictEqual(imageType("car on road"), "jalan");
  assert.strictEqual(imageType("auto repair, car parts"), "bengkel");
  assert.strictEqual(imageType("workshop"), "bengkel");
  assert.strictEqual(imageType("electric SUV, charging station"), "kendaraan");
  assert.strictEqual(imageType("interior, road"), "interior"); // prioritas
  assert.strictEqual(imageType("broadway"), "kendaraan"); // "road" hanya kata utuh
  assert.strictEqual(imageType(""), null);
  assert.strictEqual(imageType(undefined), null);
});

// 4 posting terukur (skor): tips x3 (satu entri lama tanpa field baru), harga x1.
const learnHist = [
  measured(300, 10, { topicCategory: "tips", hookStyle: "angka", imageType: "interior", hour: 19 }),
  measured(250, 30, { topicCategory: "tips", hookStyle: "angka", imageType: "interior", hour: 19 }),
  measured(200, 100, { topicCategory: "harga", hookStyle: "pertanyaan", imageType: "jalan", hour: 7 }),
  { date: new Date(2026, 0, 3, 7, 0).toISOString(), topic: "Tips merawat AC", caption: "5 cara hemat", metrics: { score: 20 } }, // entri lama
  { date: ago(100), topic: "Belum diukur", topicCategory: "model" }, // tanpa metrik: diabaikan
];
const byKey = (list) => Object.fromEntries(list.map((e) => [e.key, [e.n, e.avg]]));

check("learnStats: avg & n per atribut dari posting terukur; entri lama dihitung dari topic/caption/date", () => {
  const s = learnStats(learnHist);
  assert.strictEqual(s.metric, "score");
  assert.deepStrictEqual(byKey(s.topicCategory), { tips: [3, 20], harga: [1, 100] });
  assert.deepStrictEqual(byKey(s.hookStyle), { angka: [3, 20], pertanyaan: [1, 100] });
  assert.deepStrictEqual(byKey(s.imageType), { interior: [2, 20], jalan: [1, 100] }); // entri lama tanpa keyword: dilewati
  assert.deepStrictEqual(byKey(s.hour), { 19: [2, 20], 7: [2, 60] });
  assert.deepStrictEqual(learnStats([], "reach").topicCategory, []);
  assert.deepStrictEqual(learnStats(learnHist, "reach").hookStyle, []); // tanpa reach: tidak ada posting terukur
});

check("learnStats: metrik utama = reach kalau ada, else score", () => {
  const h = [withReach(100, 1, 500, { hookStyle: "angka" }), measured(50, 999, { hookStyle: "angka" })];
  assert.deepStrictEqual(byKey(learnStats(h).hookStyle), { angka: [1, 500] });
  assert.strictEqual(learnStats(h, "score").hookStyle[0].avg, 500); // (1 + 999) / 2
});

check("bestOf: hanya key terpercaya (n>=2); seri / semua nol / tanpa data -> null", () => {
  const s = learnStats(learnHist);
  assert.strictEqual(bestOf(s, "topicCategory"), "tips"); // harga avg 100 tapi n=1: belum terpercaya
  assert.strictEqual(bestOf(s, "hookStyle"), "angka");
  assert.strictEqual(bestOf(s, "imageType"), "interior");
  assert.strictEqual(bestOf(s, "hour"), 7);
  const st = (list) => ({ x: list.map(([key, n, avg]) => ({ key, n, avg })) });
  assert.strictEqual(bestOf(st([["a", 2, 5], ["b", 3, 5]]), "x"), null); // seri
  assert.strictEqual(bestOf(st([["a", 2, 0], ["b", 2, 0]]), "x"), null); // semua nol
  assert.strictEqual(bestOf(st([["a", 1, 9], ["b", 1, 3]]), "x"), null); // tidak ada yang terpercaya
  assert.strictEqual(bestOf(st([["a", 2, 5], ["b", 2, 9], ["c", 5, 9]]), "x"), null); // puncak seri
  assert.strictEqual(bestOf(st([["a", 2, 5], ["b", 2, 9], ["c", 1, 99]]), "x"), "b");
  assert.strictEqual(bestOf({}, "x"), null);
  assert.strictEqual(bestOf({ topicCategory: [{ key: "lainnya", n: 5, avg: 9 }] }, "topicCategory"), null); // keranjang sisa tidak informatif
});

check("bestHour: butuh >=2 jam berbeda dengan n>=2; hanya informasi", () => {
  assert.deepStrictEqual(bestHour(learnStats(learnHist)), { hour: 7, avg: 60 });
  const satuJam = [measured(100, 5, { hour: 19 }), measured(50, 9, { hour: 19 })];
  assert.strictEqual(bestHour(learnStats(satuJam)), null);
  const jamNol = [measured(100, 5, { hour: 19 }), measured(90, 5, { hour: 19 }), measured(80, 9, { hour: 7 }), measured(70, 1, { hour: 8 })];
  assert.strictEqual(bestHour(learnStats(jamNol)), null); // jam 7 dan 8 baru n=1; hanya satu jam terpercaya
  assert.strictEqual(bestHour({}), null);
});

// Riwayat dengan n sampel per gaya hook: skor pertanyaan 5, angka 20, kontras 50, pernyataan 5.
const hookHist = (skip = []) => Object.entries({ pertanyaan: 5, angka: 20, kontras: 50, pernyataan: 5 })
  .flatMap(([s, v]) => (skip.includes(s) ? [] : [measured(300, v, { hookStyle: s }), measured(250, v, { hookStyle: s })]));

check("pickHookStyle: tanpa data acak; yang belum n>=2 dicoba dulu; lalu 75% terbaik / 25% acak", () => {
  assert.strictEqual(pickHookStyle([], () => 0), "pertanyaan");
  assert.strictEqual(pickHookStyle([], () => 0.99), "pernyataan");
  assert.strictEqual(pickHookStyle(hookHist(["pernyataan"]), () => 0.9), "pernyataan"); // satu-satunya yang belum teruji
  assert.strictEqual(pickHookStyle([...hookHist(["angka"]), measured(1, 99, { hookStyle: "angka" })], () => 0.9), "angka"); // n=1 masih belum
  assert.strictEqual(pickHookStyle(hookHist(), () => 0.9), "kontras"); // exploit: rata-rata tertinggi
  assert.strictEqual(pickHookStyle(hookHist(), () => 0.1), "pertanyaan"); // explore: acak
  assert.strictEqual(pickHookStyle([{ hookStyle: "angka" }, { hookStyle: "angka", metrics: { error: "x" } }], () => 0), "pertanyaan"); // tanpa metrik tidak dihitung
});

check("pickHookStyle: exclude dilewati; kalau semua terkecualikan, pengecualian diabaikan", () => {
  assert.strictEqual(pickHookStyle(hookHist(), () => 0.9, ["kontras"]), "angka");
  assert.strictEqual(pickHookStyle(hookHist(), () => 0.1, ["pertanyaan"]), "angka"); // explore juga tanpa yang dikecualikan
  assert.strictEqual(pickHookStyle([], () => 0, ["pertanyaan", "angka"]), "kontras");
  assert.strictEqual(pickHookStyle(hookHist(), () => 0.9, ["pertanyaan", "angka", "kontras", "pernyataan"]), "kontras");
});

check("missStreak: data besar & lowData, hitung nilai <= baseline sebelumnya berturut-turut dari yang terbaru", () => {
  const seq = (...scores) => scores.map((s, i) => measured(300 - i * 24, s));
  assert.strictEqual(missStreak([]), 0);
  assert.strictEqual(missStreak(seq(30)), 0); // tanpa pembanding
  assert.strictEqual(missStreak(seq(30, 20, 10)), 2); // 10 < 20, 20 < 30
  assert.strictEqual(missStreak(seq(10, 20, 10, 5)), 2); // 5 < 10, 10 < 20, lalu 20 > 10 berhenti
  assert.strictEqual(missStreak(seq(50, 60, 40, 40)), 2); // sama dengan baseline = tidak naik
  assert.strictEqual(missStreak(seq(30, 20, 10, 40)), 0); // terbaru naik
  assert.strictEqual(missStreak(seq(30, 20, 25, 10)), 1);
  // lowData (< 5): baseline = rata-rata 3 terakhir (dibulatkan); tetap dihitung
  assert.strictEqual(missStreak(seq(1, 2, 1, 0)), 2); // 1 <= round(1.5)=2, 0 <= round(1.33)=1, lalu 2 > 1 berhenti
  assert.strictEqual(missStreak(seq(1, 1, 1)), 2); // sama = tidak naik
  assert.strictEqual(missStreak(seq(0, 3, 0)), 1); // 0 <= round(1.5)=2; 3 > 0 berhenti
  // entri tanpa metrik / error dilewati; pakai reach kalau ada
  const mixed = [measured(300, 30), { date: ago(280), metrics: { error: "x" } }, { date: ago(270) }, measured(250, 20), measured(200, 10)];
  assert.strictEqual(missStreak(mixed), 2);
  assert.strictEqual(missStreak([withReach(300, 1, 300), withReach(250, 99, 200), withReach(200, 99, 100)]), 2);
  assert.strictEqual(missStreak([withReach(300, 1, 300), withReach(250, 99, 200), withReach(200, 99, 100)], "score"), 1); // score: 99 = 99 tidak naik, 99 > 1 berhenti
});

check("escalation: aktif di streak >= 2, kecualikan format & gaya hook 2 posting terakhir; tidak aktif -> tanpa pengecualian", () => {
  const h = [
    measured(300, 30, { format: "F-A", hookStyle: "kontras" }),
    measured(250, 20, { format: "F-B", caption: "Kenapa harga naik?" }), // hook dihitung dari caption (entri lama)
    measured(200, 10, { format: "F-C", hookStyle: "angka" }),
  ];
  assert.deepStrictEqual(escalation(h), { streak: 2, escalated: true, excludeFormats: ["F-B", "F-C"], excludeHooks: ["pertanyaan", "angka"] });
  assert.deepStrictEqual(escalation(h.slice(0, 2)), { streak: 1, escalated: false, excludeFormats: [], excludeHooks: [] });
  assert.deepStrictEqual(escalation([]), { streak: 0, escalated: false, excludeFormats: [], excludeHooks: [] });
  // dipakai oleh pemilih: hasil tidak pernah memuat yang dikecualikan
  const e = escalation([...historyWith(), measured(100, 4, { format: nameOf(CAPTION_FORMATS[0]), hookStyle: "pertanyaan" }), measured(90, 3, { format: nameOf(CAPTION_FORMATS[1]), hookStyle: "angka" })]);
  assert.strictEqual(e.escalated, true);
  for (const r of [0, 0.1, 0.5, 0.9, 0.99]) {
    assert.ok(!e.excludeFormats.includes(nameOf(pickFormat(historyWith(), () => r, e.excludeFormats))));
    assert.ok(!e.excludeHooks.includes(pickHookStyle(hookHist(), () => r, e.excludeHooks)));
  }
});

check("pickFormat: exclude opsional; semua terkecualikan -> diabaikan; tanpa exclude perilaku lama", () => {
  const all = CAPTION_FORMATS.map(nameOf);
  assert.strictEqual(pickFormat(historyWith(), () => 0.9), CAPTION_FORMATS[2]);
  assert.strictEqual(pickFormat(historyWith(), () => 0.9, [nameOf(CAPTION_FORMATS[2])]), CAPTION_FORMATS[0]); // terbaik berikutnya (seri -> awal)
  assert.strictEqual(pickFormat(historyWith(), () => 0.9, all), CAPTION_FORMATS[2]);
  assert.strictEqual(pickFormat(historyWith([4]), () => 0.99, [nameOf(CAPTION_FORMATS[4])]), CAPTION_FORMATS[2]); // yang belum teruji tapi dikecualikan
  assert.strictEqual(pickFormat([], () => 0, [nameOf(CAPTION_FORMATS[0])]), CAPTION_FORMATS[1]);
});

check("learnPromptContext: gaya hook selalu ada; kategori topik, jenis gambar terbaik & eskalasi hanya bila relevan", () => {
  const polos = learnPromptContext([], { topic: "Berita A", hook: "pertanyaan", streak: 0 });
  assert.match(polos, /^Gunakan gaya hook: pertanyaan - .*tanda tanya/);
  assert.doesNotMatch(polos, /Kategori topik|jenis gambar|ESKALASI/);
  assert.match(learnPromptContext([], { topic: "x", hook: "angka" }), /gaya hook: angka - .*angka/);
  const ctx = learnPromptContext(learnHist, { topic: "Harga Avanza naik", hook: "kontras", streak: 2 });
  assert.match(ctx, /ESKALASI: 2 hari terakhir skor engagement tidak naik[\s\S]*berubah jelas/);
  assert.match(ctx, /Gunakan gaya hook: kontras - .*vs/);
  assert.match(ctx, /Kategori topik hari ini: harga\./);
  assert.match(ctx, /utamakan jenis gambar interior/);
  assert.ok(ctx.indexOf("ESKALASI") < ctx.indexOf("Gunakan gaya hook"));
  assert.doesNotMatch(ctx, /"scores"|"candidates"/); // jangan mengacaukan routing prompt di mock
});

check("learnReportLines, escalationLine & learningSummary", () => {
  assert.deepStrictEqual(learnReportLines([]), []);
  const lines = learnReportLines(learnHist);
  assert.strictEqual(lines[0], "🧠 Terbaik sejauh ini: topik tips, hook angka, gambar interior");
  assert.match(lines[1], /^🕒 Jam posting dengan skor engagement rata-rata tertinggi: 07:00 \(60; hanya informasi, jadwal tidak diubah\)$/);
  assert.strictEqual(lines.length, 2);
  assert.deepStrictEqual(learnReportLines([measured(100, 5, { hookStyle: "angka" }), measured(50, 5, { hookStyle: "angka" })]), ["🧠 Terbaik sejauh ini: hook angka"]);
  assert.strictEqual(escalationLine(3, "OPINI TAJAM", "kontras"), "⚠️ 3 hari tidak naik, ganti pendekatan: format OPINI TAJAM, hook kontras");
  assert.strictEqual(escalationLine(1, "X", "y"), null);
  assert.deepStrictEqual(learningSummary(learnHist), { best: { topicCategory: "tips", hookStyle: "angka", imageType: "interior" }, streak: 1 });
  assert.deepStrictEqual(learningSummary([]), { best: { topicCategory: null, hookStyle: null, imageType: null }, streak: 0 });
});

// --- Unit: quality gate ---

check("parseCandidates: JSON dibungkus teks/markdown, keyword array, kandidat rusak dilewati, maks 3", () => {
  const raw = 'Ini hasilnya:\n```json\n{"candidates":[{"caption":" A ","imageKeywords":["suv","car"]},{"caption":""},null,' +
    '{"caption":"B","imageKeywords":"van"},{"caption":"C","imageKeywords":"bus"},{"caption":"D","imageKeywords":"x"}]}\n```';
  assert.deepStrictEqual(parseCandidates(raw), [
    { caption: "A", imageKeywords: "suv, car" },
    { caption: "B", imageKeywords: "van" },
    { caption: "C", imageKeywords: "bus" },
  ]);
});

check("parseCandidates: menolak balasan tanpa JSON / tanpa kandidat valid", () => {
  assert.throws(() => parseCandidates("maaf"), /tidak berisi JSON/);
  assert.throws(() => parseCandidates('{"caption":"A","imageKeywords":"x"}'), /kandidat/);
  assert.throws(() => parseCandidates('{"candidates":[{"caption":"A"}]}'), /kandidat/);
});

check("parseScores: toleran (objek / string / teks pembungkus), dijepit 1-10, jumlah harus pas", () => {
  assert.deepStrictEqual(parseScores('Nilai: {"scores":[8,"6",{"score":9.5}]}', 3), [8, 6, 9.5]);
  assert.deepStrictEqual(parseScores('{"scores":[0,15]}', 2), [1, 10]);
  assert.throws(() => parseScores('{"scores":[8,7]}', 3), /tidak valid/);
  assert.throws(() => parseScores('{"scores":[8,null,7]}', 3), /tidak valid/);
  assert.throws(() => parseScores('{"scores":["x",7]}', 2), /tidak valid/);
  assert.throws(() => parseScores("bukan json", 2), /tidak berisi JSON/);
});

check("pickBestCandidate: skor tertinggi menang, seri -> yang paling awal, qualityScore ikut", () => {
  const c = [{ caption: "a", imageKeywords: "1" }, { caption: "b", imageKeywords: "2" }, { caption: "c", imageKeywords: "3" }];
  assert.deepStrictEqual(pickBestCandidate(c, [5, 9, 7]), { caption: "b", imageKeywords: "2", qualityScore: 9 });
  assert.strictEqual(pickBestCandidate(c, [8, 8, 8]).caption, "a");
});

// --- End-to-end: jalankan post.js sungguhan dengan fetch palsu ---

const ROOT = import.meta.dirname;
const MOCK = pathToFileURL(join(ROOT, "test-mock.js")).href;
const dir = mkdtempSync(join(tmpdir(), "aipostfb-"));
const LOG = join(dir, "calls.log");
const HISTORY = join(dir, "history.json");

function run(scenario, { args = [], env = {} } = {}) {
  rmSync(LOG, { force: true });
  const r = spawnSync(process.execPath, ["--import", MOCK, join(ROOT, "post.js"), ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      UNSPLASH_ACCESS_KEY: "u",
      NINE_ROUTER_API_KEY: "n",
      FB_PAGE_ID: "123",
      FB_PAGE_ACCESS_TOKEN: "t",
      ...env,
      RETRY_DELAY_MS: "0",
      MOCK_SCENARIO: JSON.stringify(scenario),
      MOCK_LOG: LOG,
    },
  });
  const calls = existsSync(LOG)
    ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { code: r.status, out: r.stdout + r.stderr, calls, routes: calls.map((c) => c.route) };
}

const history = () => (existsSync(HISTORY) ? JSON.parse(readFileSync(HISTORY, "utf8")) : []);
const photo = (id, name) => ({
  id,
  urls: { regular: `https://img.test/${id}.jpg` },
  user: { name },
  links: { download_location: `https://api.unsplash.com/photos/${id}/download` },
});
const aiReply = (content) => ({ body: { choices: [{ message: { content } }] } });

const RSS = { body: "<rss><channel><item><title>Berita A - Kompas</title><source url=\"https://a.test\">Kompas</source></item><item><title>Berita B - Detik</title><source url=\"https://b.test\">Detik</source></item></channel></rss>" };
const AI_OK = aiReply('```json\n{"caption":"Halo otomotif","imageKeywords":["electric SUV","charging station"]}\n```');
// Quality gate: 3 kandidat + penilaian (kandidat ke-2 menang); "ai" = alur lama 1 caption.
const AI_CANDIDATES = aiReply(JSON.stringify({ candidates: [
  { caption: "Kandidat lemah", imageKeywords: "car" },
  { caption: "Halo otomotif", imageKeywords: ["electric SUV", "charging station"] },
  { caption: "Kandidat sedang", imageKeywords: "van" },
] }));
const AI_JUDGE = aiReply('Penilaian: {"scores":[5,9,7]}');
const INSIGHTS_OK = { body: { data: [{ name: "post_impressions_unique", period: "lifetime", values: [{ value: 345 }] }] } };
const noGate = { "ai:gen": aiReply("bukan json") }; // paksa turun ke alur 1 caption
const base = {
  rss: RSS,
  ai: AI_OK,
  "ai:gen": AI_CANDIDATES,
  "ai:judge": AI_JUDGE,
  "unsplash:electric SUV": { body: [photo("p1", "Ann")] },
  "unsplash:charging station": { status: 404, body: '{"errors":["No photos found."]}' },
  "unsplash:car automotive": { body: [photo("g1", "Generik")] },
  download: { body: "{}" },
  debug: { body: { data: { is_valid: true, expires_at: 0 } } },
  fb: { body: { id: "photo1", post_id: "123_1" } },
};

try {
  check("e2e: posting sukses, keyword dicoba satu per satu, sumber berita & kredit foto, history tersimpan", () => {
    const r = run(base);
    assert.strictEqual(r.code, 0, r.out);
    assert.deepStrictEqual(r.routes, [
      "debug", "rss", "ai:gen", "ai:judge", "unsplash:electric SUV", "fb", "download",
    ]);
    const fb = r.calls.find((c) => c.route === "fb");
    assert.match(fb.url, /graph\.facebook\.com\/v26\.0\/123\/photos$/);
    const params = new URLSearchParams(fb.body);
    assert.strictEqual(params.get("url"), "https://img.test/p1.jpg");
    assert.match(params.get("caption"), /^Halo otomotif\n\n📰 Sumber: (Kompas · a\.test|Detik · b\.test)\n📷 Foto: Ann \/ Unsplash$/);
    assert.strictEqual(params.get("access_token"), "t");
    const h = history();
    assert.strictEqual(h.length, 1);
    assert.strictEqual(h[0].photoId, "p1");
    assert.strictEqual(h[0].postId, "123_1");
    assert.ok(["Berita A", "Berita B"].includes(h[0].topic));
    assert.strictEqual(h[0].caption, "Halo otomotif"); // tanpa baris sumber/foto
    assert.strictEqual(h[0].qualityScore, 9);
    assert.strictEqual(h[0].kpi, undefined); // belum ada baseline
    assert.ok(!r.routes.includes("telegram"));
    // atribut belajar tersimpan
    assert.strictEqual(h[0].topicCategory, "lainnya");
    assert.strictEqual(h[0].hookStyle, "pernyataan"); // "Halo otomotif"
    assert.strictEqual(h[0].imageType, "kendaraan");
    assert.strictEqual(h[0].imageKeywords, "electric SUV, charging station");
    assert.ok(Number.isInteger(h[0].hour) && h[0].hour >= 0 && h[0].hour <= 23);
    assert.strictEqual(h[0].escalated, undefined);
    // tanpa data: prompt tetap valid (instruksi format JSON utuh) + instruksi gaya hook, tanpa KPI/eskalasi
    const gen = JSON.parse(r.calls.find((c) => c.route === "ai:gen").body).messages.at(-1).content;
    assert.match(gen, /Gunakan gaya hook: (pertanyaan|angka|kontras|pernyataan) - /);
    assert.doesNotMatch(gen, /TARGET HARI INI|DATA MASIH KECIL|ESKALASI|Kategori topik|jenis gambar/);
    assert.match(gen, /Format yang dipakai kali ini -> [\s\S]*Balas HANYA dalam format JSON/);
  });

  check("e2e: run kedua tidak mengulang topik & foto yang sama", () => {
    const r = run({ ...base, "unsplash:electric SUV": { body: [photo("p1", "Ann"), photo("p2", "Budi")] } });
    assert.strictEqual(r.code, 0, r.out);
    const h = history();
    assert.strictEqual(h.length, 2);
    assert.notStrictEqual(h[1].topic, h[0].topic);
    assert.strictEqual(h[1].photoId, "p2");
    assert.match(new URLSearchParams(r.calls.find((c) => c.route === "fb").body).get("caption"), /Foto: Budi/);
  });

  check("e2e: dry run tanpa key FB, tidak posting & tidak menyentuh history; foto terpakai -> keyword umum", () => {
    const r = run(base, { args: ["--dry"], env: { FB_PAGE_ID: "", FB_PAGE_ACCESS_TOKEN: "" } });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Foto: Generik \/ Unsplash/);
    assert.ok(!r.routes.includes("fb") && !r.routes.includes("download"));
    assert.strictEqual(history().length, 2);
  });

  check("e2e: tanpa key FB (bukan dry run) langsung gagal dengan pesan jelas", () => {
    const r = run(base, { env: { FB_PAGE_ACCESS_TOKEN: "" } });
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Missing env vars: FB_PAGE_ACCESS_TOKEN/);
    assert.strictEqual(r.calls.length, 0);
  });

  check("e2e: RSS mati -> topik statis; balasan AI rusak -> dicoba ulang", () => {
    const r = run(
      { ...base, ...noGate, rss: { status: 500, body: "down" }, ai: [aiReply("maaf saya tidak bisa"), AI_OK] },
      { args: ["--dry"] },
    );
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Topik \(statis\)/);
    assert.match(r.out, /coba lagi/);
    assert.strictEqual(r.routes.filter((x) => x === "ai").length, 2);
  });

  check("e2e: AI tetap rusak setelah 2x -> pakai caption cadangan", () => {
    const r = run({ ...base, ...noGate, ai: aiReply("tidak ada json") }, { args: ["--dry"] });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /tidak valid setelah 2x coba.*caption cadangan/s);
    assert.match(r.out, /Menurut kamu, ini kabar baik/);
    assert.doesNotMatch(r.out, /di komentar/);
  });

  check("e2e: 9Router mati -> dicoba ulang, lalu caption cadangan dengan pesan 9Router", () => {
    const r = run({ ...base, "ai:gen": { throw: "ECONNREFUSED" }, ai: { throw: "ECONNREFUSED" } }, { args: ["--dry"] });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /pastikan 9Router sudah jalan.*ECONNREFUSED/);
    assert.strictEqual(r.routes.filter((x) => x === "ai").length, 2);
  });

  check("e2e: Unsplash 5xx sementara -> dicoba ulang", () => {
    const r = run({ ...base, "unsplash:electric SUV": [{ status: 503, body: "x" }, { body: [photo("p9", "Dedi")] }] }, { args: ["--dry"] });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Foto: Dedi/);
  });

  check("e2e: gagal posting -> kirim notifikasi Telegram", () => {
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("p8", "Eka")] }, fb: { status: 400, body: { error: { message: "Token expired" } } }, "telegram": { body: { ok: true } } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 1);
    const tg = r.calls.find((c) => c.route === "telegram");
    assert.match(new URLSearchParams(tg.body).get("text"), /Token expired/);
  });

  check("e2e: --catchup tanpa jadwal terlewat -> tidak menghubungi siapa pun", () => {
    const r = run(base, { args: ["--catchup"], env: { POST_HOUR: "0" } });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /tidak ada jadwal yang terlewat/);
    assert.strictEqual(r.calls.length, 0);
  });

  check("e2e: token FB hampir kedaluwarsa -> peringatan Telegram, posting tetap jalan", () => {
    const soon = Math.floor(Date.now() / 1000) + 3600;
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("p7", "Fani")] }, debug: { body: { data: { is_valid: true, expires_at: soon } } }, telegram: { body: { ok: true } } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 0, r.out);
    assert.match(new URLSearchParams(r.calls.find((c) => c.route === "telegram").body).get("text"), /Token Facebook kedaluwarsa/);
    assert.ok(r.routes.includes("fb"));
  });

  check("e2e: FB_PAGE_ACCESS_TOKEN berisi token pengguna -> otomatis ditukar ke token Page sebelum posting", () => {
    const r = run({
      ...base,
      "unsplash:electric SUV": { body: [photo("p6", "Gita")] },
      debug: { body: { data: { type: "USER", is_valid: true, expires_at: 0 } } },
      pagetoken: { body: { access_token: "PAGE_TOKEN" } },
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /ditukar ke token Page/);
    assert.strictEqual(new URLSearchParams(r.calls.find((c) => c.route === "fb").body).get("access_token"), "PAGE_TOKEN");
  });

  check("fallbackCaption: berisi topik & hashtag", () => {
    assert.match(fallbackCaption("Topik X").caption, /^Topik X\n[\s\S]*#otomotif/);
  });

  check("e2e: semua pencarian Unsplash kosong -> gagal, 3 query dicoba", () => {
    const { "unsplash:electric SUV": _a, "unsplash:car automotive": _b, ...noPhotos } = base;
    const r = run({ ...noPhotos, "unsplash:*": { status: 404, body: "{}" } }, { args: ["--dry"] });
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Tidak menemukan gambar baru/);
    assert.strictEqual(r.routes.filter((x) => x.startsWith("unsplash:")).length, 3);
  });

  check("e2e: Facebook menolak token -> gagal, history & download tidak tercatat", () => {
    const r = run({ ...base, "unsplash:electric SUV": { body: [photo("p3", "Cici")] }, fb: { status: 400, body: { error: { message: "Invalid OAuth access token." } } } });
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Invalid OAuth access token/);
    assert.ok(!r.routes.includes("download"));
    assert.strictEqual(history().length, 4);
  });

  check("e2e: Facebook membalas HTML (bukan JSON) -> pesan error tetap terbaca", () => {
    const r = run({ ...base, "unsplash:electric SUV": { body: [photo("p3", "Cici")] }, fb: { status: 502, body: "<html>Bad Gateway</html>" } });
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /Facebook error 502: <html>Bad Gateway/);
  });

  check("e2e: quality gate gagal (penilaian tidak valid) -> turun ke alur 1 caption, posting tidak gagal", () => {
    const r = run({ ...base, "ai:judge": aiReply("tidak ada json") }, { args: ["--dry"] });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Quality gate gagal/);
    assert.deepStrictEqual(r.routes.filter((x) => x.startsWith("ai")), ["ai:gen", "ai:judge", "ai"]);
    assert.match(r.out, /Halo otomotif/);
    assert.doesNotMatch(r.out, /Skor kualitas/);
  });

  check("e2e: KPI aktif -> prompt memuat target & contoh caption, laporan Telegram terkirim, history menyimpan kpi", () => {
    const old = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([
      { date: old(5), topic: "K1", photoId: "k1", postId: "9_1", caption: "Caption rendah", metrics: { score: 10 } },
      { date: old(4), topic: "K2", photoId: "k2", postId: "9_2", caption: "Caption juara", metrics: { score: 40 } },
      { date: old(2), topic: "K3", photoId: "k3", postId: "9_3", caption: "Caption sedang", metrics: { score: 20 } },
      { date: old(1.5), topic: "K4", photoId: "k4", postId: "9_4", metrics: { error: "Post deleted" } },
    ]));
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("k9", "Kiki")] }, telegram: { body: { ok: true } } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 0, r.out);
    const tg = r.calls.filter((c) => c.route === "telegram");
    assert.strictEqual(tg.length, 1);
    const text = new URLSearchParams(tg[0].body).get("text");
    assert.match(text, /Kemarin: 20 \(sebelumnya 40\) ❌/);
    assert.match(text, /Target hari ini: minimal 21, stretch 25/);
    assert.ok(r.routes.indexOf("telegram") < r.routes.indexOf("ai:gen"), "laporan dikirim sebelum generate");
    const gen = JSON.parse(r.calls.find((c) => c.route === "ai:gen").body).messages.at(-1).content;
    assert.match(gen, /skor engagement posting kemarin 20; target minimal 21, stretch 25/);
    assert.match(gen, /Caption juara/);
    assert.match(gen, /Hindari pola ini[\s\S]*Caption rendah/);
    const h = history();
    assert.deepStrictEqual(h.at(-1).kpi, { metric: "score", baseline: 20, target: 21, stretch: 25, lowData: false });
    assert.deepStrictEqual(h.at(-1).kpiMetrics, { reach: null, score: h.at(-1).kpi }); // belum ada reach
    assert.strictEqual(h.at(-1).caption, "Halo otomotif");
    assert.strictEqual(h[0].kpi, undefined); // entri lama tetap jalan
    // 1 posting tidak naik (belum 2): tanpa eskalasi
    assert.doesNotMatch(text, /⚠️/);
    assert.doesNotMatch(gen, /ESKALASI/);
    assert.strictEqual(h.at(-1).escalated, undefined);
  });

  check("e2e: laporan Telegram gagal -> posting tetap jalan", () => {
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("k8", "Lala")] }, telegram: { status: 500, body: "down" } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(r.routes.includes("fb"));
  });

  check("e2e: dry run tidak mengirim laporan KPI", () => {
    const r = run(base, { args: ["--dry"], env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } });
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(!r.routes.includes("telegram"));
    assert.match(r.out, /KPI hari ini \(skor engagement\): baseline 20/);
  });

  check("e2e: metrik posting >24 jam diambil sekali, error ditandai, posting baru mencatat format", () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([
      { date: old, topic: "Lama1", format: "OPINI TAJAM", photoId: "x1", postId: "1_1" },
      { date: new Date().toISOString(), topic: "Baru", photoId: "x2", postId: "1_2" },
      { date: old, topic: "Lama3", photoId: "x3", postId: "1_3" },
    ]));
    const r = run({
      ...base,
      metrics: [
        { body: { reactions: { summary: { total_count: 10 } }, comments: { summary: { total_count: 2 } }, shares: { count: 1 } } },
        { status: 400, body: { error: { message: "Post deleted" } } },
      ],
      insights: INSIGHTS_OK,
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.routes.filter((x) => x === "metrics").length, 2);
    assert.strictEqual(r.routes.filter((x) => x === "insights").length, 1); // posting error tidak diambil reach-nya
    const ins = new URL(r.calls.find((c) => c.route === "insights").url);
    assert.strictEqual(ins.pathname, "/v26.0/1_1/insights");
    assert.strictEqual(ins.searchParams.get("metric"), "post_impressions_unique");
    assert.strictEqual(ins.searchParams.get("access_token"), "t");
    const h = history();
    assert.strictEqual(h[0].metrics.score, 21);
    assert.strictEqual(h[0].metrics.reach, 345);
    assert.strictEqual(h[1].metrics, undefined);
    assert.strictEqual(h[2].metrics.error, "Post deleted");
    assert.ok(CAPTION_FORMATS.some((f) => f.startsWith(h[3].format)));

    const again = run({ ...base, "unsplash:electric SUV": { body: [photo("p9", "Dedi")] } });
    assert.strictEqual(again.code, 0, again.out);
    assert.ok(!again.routes.includes("metrics") && !again.routes.includes("insights"), "metrik tidak boleh diambil dua kali");
  });

  check("e2e: insights gagal (izin/error) -> reach null, reaksi/komentar/share tetap tersimpan, posting tidak gagal", () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([{ date: old, topic: "Lama1", photoId: "x1", postId: "1_1" }]));
    const r = run({
      ...base,
      metrics: { body: { reactions: { summary: { total_count: 4 } }, comments: { summary: { total_count: 1 } }, shares: { count: 0 } } },
      insights: { status: 403, body: { error: { message: "(#10) Application does not have permission" } } },
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Ambil jangkauan 1_1 dilewati: \(#10\)/);
    assert.ok(r.routes.includes("fb"), "posting tetap jalan");
    const h = history();
    assert.deepStrictEqual([h[0].metrics.reactions, h[0].metrics.comments, h[0].metrics.shares, h[0].metrics.score], [4, 1, 0, 7]);
    assert.strictEqual(h[0].metrics.reach, null);
    assert.strictEqual(h[0].metrics.error, undefined);

    // insights melempar error jaringan / balasan tanpa data -> juga null
    writeFileSync(HISTORY, JSON.stringify([
      { date: old, topic: "A", photoId: "a", postId: "2_1" },
      { date: old, topic: "B", photoId: "b", postId: "2_2" },
    ]));
    const m = { body: { reactions: { summary: { total_count: 1 } }, comments: { summary: { total_count: 0 } } } };
    const r2 = run({ ...base, metrics: m, insights: [{ throw: "ECONNRESET" }, { throw: "ECONNRESET" }, { body: { data: [] } }] });
    assert.strictEqual(r2.code, 0, r2.out);
    const h2 = history();
    assert.deepStrictEqual([h2[0].metrics.reach, h2[1].metrics.reach], [null, null]);
    assert.deepStrictEqual([h2[0].metrics.score, h2[1].metrics.score], [1, 1]);
  });

  check("e2e: insights ditolak karena izin (code 10) -> reach tidak ditandai null permanen, dicoba lagi di run berikutnya", () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([{ date: old, topic: "Izin1", photoId: "z1", postId: "7_1" }]));
    const m = { body: { reactions: { summary: { total_count: 2 } }, comments: { summary: { total_count: 0 } }, shares: { count: 0 } } };
    const r = run({ ...base, metrics: m, insights: { status: 400, body: { error: { code: 10, message: "perlu izin" } } } });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /izin\/token Facebook belum cukup/);
    assert.ok(r.routes.includes("fb"), "posting tetap jalan");
    const h = history();
    assert.strictEqual(h[0].metrics.score, 2);
    assert.strictEqual(h[0].metrics.reach, undefined, "reach tetap kosong, bukan null");

    const again = run({ ...base, insights: INSIGHTS_OK });
    assert.strictEqual(again.code, 0, again.out);
    assert.strictEqual(history()[0].metrics.reach, 345);
  });

  check("e2e: backfill reach entri lama (maks METRICS_PER_RUN per run); gagal -> null dan tidak dicoba lagi", () => {
    const old = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
    const entry = (i, metrics, d = 5) => ({ date: old(d), topic: `T${i}`, photoId: `b${i}`, postId: `3_${i}`, ...(metrics && { metrics }) });
    writeFileSync(HISTORY, JSON.stringify([
      entry(0, { reactions: 1, comments: 0, shares: 0, score: 1 }), // backfill sukses
      entry(1, { reactions: 2, comments: 0, shares: 0, score: 2 }), // backfill gagal -> null
      entry(2, { reactions: 3, comments: 0, shares: 0, score: 3, reach: 77 }), // sudah punya reach: dilewati
      entry(3, { reactions: 3, comments: 0, shares: 0, score: 3, reach: null }), // sudah dicoba (null): dilewati
      entry(4, { error: "Post deleted" }), // error: dilewati
      entry(5, { reactions: 5, comments: 0, shares: 0, score: 5 }, 0.2), // <24 jam: dilewati
      entry(6), // belum diukur: ambil reaksi + reach
    ]));
    const r = run({
      ...base,
      metrics: { body: { reactions: { summary: { total_count: 8 } }, comments: { summary: { total_count: 0 } } } },
      insights: [INSIGHTS_OK, { status: 400, body: { error: { message: "gagal" } } }, { body: { data: [{ values: [{ value: 0 }] }] } }],
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(r.routes.filter((x) => x === "insights").length, 3);
    assert.strictEqual(r.routes.filter((x) => x === "metrics").length, 1);
    assert.deepStrictEqual(r.calls.filter((c) => c.route === "insights").map((c) => new URL(c.url).pathname.split("/")[2]), ["3_0", "3_1", "3_6"]);
    const h = history();
    assert.strictEqual(h[0].metrics.reach, 345);
    assert.strictEqual(h[0].metrics.score, 1); // backfill tidak mengubah metrik lain
    assert.strictEqual(h[1].metrics.reach, null);
    assert.strictEqual(h[2].metrics.reach, 77);
    assert.strictEqual(h[4].metrics.reach, undefined);
    assert.strictEqual(h[5].metrics.reach, undefined);
    assert.deepStrictEqual([h[6].metrics.score, h[6].metrics.reach], [8, 0]); // reach 0 tetap angka valid

    const again = run({ ...base, "unsplash:electric SUV": { body: [photo("p10", "Edo")] } });
    assert.strictEqual(again.code, 0, again.out);
    assert.ok(!again.routes.includes("insights"), "reach null tidak dicoba terus");

    // batas per run: 12 entri butuh backfill -> 10 di run ini, sisanya run berikut
    writeFileSync(HISTORY, JSON.stringify(Array.from({ length: 12 }, (_, i) => entry(i, { reactions: 1, comments: 0, shares: 0, score: 1 }, 20 - i))));
    const capped = run({ ...base, insights: INSIGHTS_OK });
    assert.strictEqual(capped.code, 0, capped.out);
    assert.strictEqual(capped.routes.filter((x) => x === "insights").length, 10);
    const hc = history();
    assert.deepStrictEqual(hc.slice(0, 12).map((e) => e.metrics.reach), [...Array(10).fill(345), undefined, undefined]); // terlama dulu
  });

  check("e2e: reach tersedia -> KPI utama reach masuk prompt, history menyimpan kpi (reach) + kpiMetrics", () => {
    const old = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([
      { date: old(5), topic: "R1", photoId: "r1", postId: "4_1", caption: "Cap R1", metrics: { score: 2, reach: 100 } },
      { date: old(3), topic: "R2", photoId: "r2", postId: "4_2", caption: "Cap R2", metrics: { score: 3, reach: 200 } },
      { date: old(2), topic: "R3", photoId: "r3", postId: "4_3", caption: "Cap R3", metrics: { score: 1, reach: 300 } },
    ]));
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("r9", "Rani")] }, telegram: { body: { ok: true } } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 0, r.out);
    const text = new URLSearchParams(r.calls.find((c) => c.route === "telegram").body).get("text");
    assert.match(text, /👥 Jangkauan\nKemarin: 300 \(sebelumnya 200\) ✅ stretch tercapai/);
    assert.match(text, /💬 Engagement\nKemarin: 1 \(sebelumnya 3\)/);
    assert.match(text, /Data masih kecil \(< 5\), belum dinilai/); // score kecil; reach besar tidak ada catatan itu
    assert.doesNotMatch(text, /Data masih kecil \(< 50\)/);
    const gen = JSON.parse(r.calls.find((c) => c.route === "ai:gen").body).messages.at(-1).content;
    assert.match(gen, /jangkauan posting kemarin 300; target minimal 301, stretch 375/);
    assert.match(gen, /\[jangkauan 300\] Cap R3/);
    const last = history().at(-1);
    assert.deepStrictEqual(last.kpi, { metric: "reach", baseline: 300, target: 301, stretch: 375, lowData: false });
    assert.deepStrictEqual(last.kpiMetrics.reach, last.kpi);
    assert.deepStrictEqual(last.kpiMetrics.score, { metric: "score", baseline: 2, target: 3, stretch: 3, lowData: true }); // round((2+3+1)/3)
  });

  check("e2e: 2 posting berturut-turut tidak naik -> eskalasi: format/hook baru, prompt ganti pendekatan, laporan memuat ⚠️, escalated tersimpan", () => {
    const old = (d) => new Date(Date.now() - d * 86_400_000).toISOString();
    const [fa, fb, fc] = CAPTION_FORMATS.map(nameOf);
    writeFileSync(HISTORY, JSON.stringify([
      { date: old(6), topic: "Tips servis mobil", format: fa, hookStyle: "angka", photoId: "e1", postId: "5_1", caption: "3 tips servis", metrics: { score: 30 } },
      { date: old(4), topic: "Tips hemat BBM", format: fb, hookStyle: "pertanyaan", photoId: "e2", postId: "5_2", caption: "Boros BBM?", metrics: { score: 20 } },
      { date: old(2), topic: "Harga Avanza turun", format: fc, hookStyle: "angka", photoId: "e3", postId: "5_3", caption: "Turun 10 juta", metrics: { score: 10 } },
    ]));
    const r = run(
      { ...base, "unsplash:electric SUV": { body: [photo("e9", "Eli")] }, telegram: { body: { ok: true } } },
      { env: { TELEGRAM_BOT_TOKEN: "b", TELEGRAM_CHAT_ID: "c" } },
    );
    assert.strictEqual(r.code, 0, r.out);
    const tg = r.calls.filter((c) => c.route === "telegram");
    assert.strictEqual(tg.length, 1, "tidak ada pesan terpisah");
    const text = new URLSearchParams(tg[0].body).get("text");
    const m = text.match(/⚠️ 2 hari tidak naik, ganti pendekatan: format (.+), hook (\w+)/);
    assert.ok(m, text);
    assert.ok(![fb, fc].includes(m[1]), "format 2 posting terakhir dikecualikan");
    assert.ok(!["pertanyaan", "angka"].includes(m[2]), "gaya hook 2 posting terakhir dikecualikan");
    assert.match(text, /🧠 Terbaik sejauh ini: topik tips, hook angka/);
    assert.match(text, /Kemarin: 10 \(sebelumnya 20\) ❌/);
    const gen = JSON.parse(r.calls.find((c) => c.route === "ai:gen").body).messages.at(-1).content;
    assert.match(gen, /ESKALASI: 2 hari terakhir skor engagement tidak naik[\s\S]*berubah jelas/);
    assert.match(gen, new RegExp(`Gunakan gaya hook: ${m[2]} - `));
    assert.ok(gen.includes(`Format yang dipakai kali ini -> ${CAPTION_FORMATS.find((f) => nameOf(f) === m[1])}`));
    const last = history().at(-1);
    assert.strictEqual(last.escalated, true);
    assert.strictEqual(last.format, m[1]);
    assert.ok(![fb, fc].includes(last.format));
    assert.strictEqual(last.topicCategory, "lainnya");
    assert.ok(r.routes.indexOf("telegram") < r.routes.indexOf("ai:gen"));
  });

  check("e2e: metrik ditolak karena izin (#10) -> tidak ditandai permanen, berhenti setelah 1 percobaan, posting tetap jalan", () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    writeFileSync(HISTORY, JSON.stringify([
      { date: old, topic: "L1", photoId: "y1", postId: "1_1" },
      { date: old, topic: "L2", photoId: "y2", postId: "1_2" },
    ]));
    const r = run({ ...base, "unsplash:electric SUV": { body: [photo("p10", "Hadi")] }, metrics: { status: 400, body: { error: { code: 10, message: "perlu izin" } } } });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /izin\/token Facebook belum cukup/);
    assert.strictEqual(r.routes.filter((x) => x === "metrics").length, 1);
    const h = history();
    assert.strictEqual(h[0].metrics, undefined);
    assert.strictEqual(h[1].metrics, undefined);
    assert.ok(r.routes.includes("fb"));
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} test OK`);
