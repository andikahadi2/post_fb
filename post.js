import "dotenv/config";
import { readFile, rename, writeFile } from "node:fs/promises";
import { trendingTopic } from "./topics.js";
import { captionExamples, formatKpiReport, kpiByMetric, kpiTargets } from "./kpi.js";
import { classifyTopic, escalation, escalationLine, hookStyle, imageType, learnPromptContext, learnReportLines, pickHookStyle } from "./learn.js";

const DRY_RUN = process.argv.includes("--dry");
const CATCHUP = process.argv.includes("--catchup");
const HISTORY_FILE = "history.json";
const HISTORY_LIMIT = 300;
const GRAPH_API = "https://graph.facebook.com/v26.0";
const FALLBACK_IMAGE_QUERY = "car automotive";

const {
  UNSPLASH_ACCESS_KEY,
  NINE_ROUTER_API_KEY,
  NINE_ROUTER_BASE_URL = "http://localhost:20128/v1",
  NINE_ROUTER_MODEL = "gh/claude-haiku-4.5",
  FB_PAGE_ID,
  FB_PAGE_ACCESS_TOKEN,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  RETRY_DELAY_MS = "2000",
  POST_HOUR = "19",
} = process.env;

function requireEnv() {
  const required = { UNSPLASH_ACCESS_KEY, NINE_ROUTER_API_KEY };
  if (!DRY_RUN) Object.assign(required, { FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN });
  const missing = Object.entries(required)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    throw new Error(`Missing env vars: ${missing.join(", ")}. Copy .env.example to .env and fill it in.`);
  }
}

// Semua request diberi batas waktu supaya jadwal otomatis tidak menggantung selamanya.
// retries hanya untuk request yang aman diulang (jangan dipakai untuk POST ke Facebook: bisa dobel posting).
async function request(name, url, { timeoutMs = 30_000, retries = 0, ...options } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res, failure;
    try {
      res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status !== 429 && res.status < 500) return res;
    } catch (err) {
      const reason = err.name === "TimeoutError" ? `timeout ${timeoutMs / 1000} detik` : err.cause?.code || err.message;
      failure = new Error(`${name} tidak bisa dihubungi (${reason})`);
    }
    if (attempt >= retries) {
      if (failure) throw failure;
      return res;
    }
    console.warn(`${name} gagal (${failure ? failure.message : `HTTP ${res.status}`}), coba lagi...`);
    await new Promise((r) => setTimeout(r, Number(RETRY_DELAY_MS) * (attempt + 1)));
  }
}

// Kabari lewat Telegram (gagal posting / token hampir habis); opsional, dilewati kalau belum dikonfigurasi.
async function notify(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    await request("Telegram", `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      body: new URLSearchParams({ chat_id: TELEGRAM_CHAT_ID, text }),
    });
  } catch (err) {
    console.warn(`Notifikasi Telegram gagal: ${err.message}`);
  }
}

let pageToken = FB_PAGE_ACCESS_TOKEN;

// Slot hari ini (jam POST_HOUR) terlewat dan belum ada posting sesudahnya -> perlu dikejar.
export function catchupDue(history, now = new Date(), hour = Number(POST_HOUR)) {
  const slot = new Date(now);
  slot.setHours(hour, 0, 0, 0);
  const last = history.at(-1)?.date;
  return now >= slot && (!last || new Date(last) < slot);
}

// Token Page dari token pengguna jangka pendek bisa kedaluwarsa dalam hitungan jam; kabari sebelum job gagal.
async function checkFacebookToken() {
  try {
    const url = new URL(`${GRAPH_API}/debug_token`);
    url.searchParams.set("input_token", pageToken);
    url.searchParams.set("access_token", pageToken);
    let data = (await (await request("Facebook token", url, { retries: 1 })).json()).data;
    // Token pengguna tidak boleh dipakai posting ke Page (error #200 publish_actions): tukar ke token Page.
    if (data?.type === "USER") {
      const swap = new URL(`${GRAPH_API}/${FB_PAGE_ID}`);
      swap.searchParams.set("fields", "access_token");
      swap.searchParams.set("access_token", pageToken);
      const page = await (await request("Facebook token Page", swap, { retries: 1 })).json();
      if (!page.access_token) throw new Error(page.error?.message || "akun ini tidak punya akses ke Page");
      console.warn("FB_PAGE_ACCESS_TOKEN berisi token pengguna; otomatis ditukar ke token Page. Perbaiki .env dengan npm run fb-token.");
      pageToken = page.access_token;
      url.searchParams.set("input_token", pageToken);
      url.searchParams.set("access_token", pageToken);
      data = (await (await request("Facebook token", url, { retries: 1 })).json()).data;
    }
    if (data?.expires_at && data.expires_at * 1000 - Date.now() < 3 * 86_400_000) {
      const when = new Date(data.expires_at * 1000).toLocaleString("id-ID");
      console.warn(`Token Facebook kedaluwarsa ${when}.`);
      await notify(`⚠️ Token Facebook kedaluwarsa ${when}. Buat token permanen: npm run fb-token -- <user_token>`);
    }
  } catch (err) {
    console.warn(`Cek token Facebook dilewati: ${err.message}`);
  }
}

async function loadHistory() {
  try {
    return JSON.parse(await readFile(HISTORY_FILE, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

// ponytail: simpan 300 entri terakhir saja, cukup untuk ~5 bulan posting 2x sehari
async function writeHistory(list) {
  // Tulis ke file sementara lalu rename, supaya crash di tengah tidak merusak history.
  await writeFile(`${HISTORY_FILE}.tmp`, JSON.stringify(list.slice(-HISTORY_LIMIT), null, 2));
  await rename(`${HISTORY_FILE}.tmp`, HISTORY_FILE);
}

const saveHistory = (history, entry) => writeHistory([...history, entry]);

const METRICS_MIN_AGE_MS = 24 * 3_600_000;
const METRICS_PER_RUN = 10;
const PERMISSION_ERROR_CODES = new Set([10, 102, 190, 200, 283]);
// Komentar dan share lebih berharga bagi algoritma Facebook daripada reaksi.
export const engagementScore = ({ reactions, comments, shares }) => reactions + 3 * comments + 5 * shares;

// Jangkauan unik posting (insights). Request terpisah dari reaksi: izin insights sering belum ada, dan itu tidak boleh
// menggagalkan metrik lain. Gagal apa pun -> null (tidak dicoba lagi).
async function fetchReach(postId) {
  try {
    const url = new URL(`${GRAPH_API}/${postId}/insights`);
    url.searchParams.set("metric", "post_impressions_unique");
    url.searchParams.set("access_token", pageToken);
    const res = await request("Facebook insights", url, { retries: 1 });
    const data = await res.json();
    // Error izin/token itu masalah konfigurasi: reach dibiarkan kosong (undefined) supaya dicoba lagi di run berikutnya, bukan null permanen.
    if (PERMISSION_ERROR_CODES.has(data.error?.code)) {
      console.warn(`Jangkauan ${postId} dilewati, izin/token Facebook belum cukup: ${data.error.message}`);
      return undefined;
    }
    if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
    const value = data.data?.[0]?.values?.[0]?.value;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch (err) {
    console.warn(`Ambil jangkauan ${postId} dilewati: ${err.message}`);
    return null;
  }
}

// Sudah diukur (punya skor) tapi jangkauannya belum pernah dicoba diambil -> backfill.
const needsReach = (h) => typeof h.metrics?.score === "number" && h.metrics.reach === undefined;

// Ambil reaksi/komentar/share + jangkauan posting yang sudah >24 jam, sekali saja per posting; entri lama yang belum punya
// jangkauan ikut di-backfill. Gagal tidak boleh menghalangi posting.
async function refreshMetrics(history) {
  const due = history
    .filter((h) => h.postId && (!h.metrics || needsReach(h)) && Date.now() - new Date(h.date) >= METRICS_MIN_AGE_MS)
    .slice(0, METRICS_PER_RUN);
  if (!due.length) return history;

  for (const entry of due) {
    try {
      if (entry.metrics) {
        entry.metrics.reach = await fetchReach(entry.postId);
        continue;
      }
      const url = new URL(`${GRAPH_API}/${entry.postId}`);
      url.searchParams.set("fields", "reactions.summary(true).limit(0),comments.summary(true).limit(0),shares");
      url.searchParams.set("access_token", pageToken);
      const res = await request("Facebook metrik", url, { retries: 1 });
      const data = await res.json();
      // Error izin/token itu masalah konfigurasi, bukan masalah posting ini: jangan ditandai permanen, coba lagi di run berikutnya.
      if (PERMISSION_ERROR_CODES.has(data.error?.code)) {
        console.warn(`Metrik dilewati, izin/token Facebook belum cukup: ${data.error.message}`);
        break;
      }
      if (!res.ok || data.error) {
        entry.metrics = { error: data.error?.message || `HTTP ${res.status}` }; // jangan dicoba terus (mis. posting dihapus)
        continue;
      }
      const m = {
        reactions: data.reactions?.summary?.total_count ?? 0,
        comments: data.comments?.summary?.total_count ?? 0,
        shares: data.shares?.count ?? 0,
      };
      entry.metrics = { ...m, score: engagementScore(m), reach: await fetchReach(entry.postId), at: new Date().toISOString() };
    } catch (err) {
      console.warn(`Ambil metrik ${entry.postId} dilewati: ${err.message}`);
    }
  }
  await writeHistory(history);
  return history;
}

const formatName = (f) => f.split(":")[0];

// Format yang belum cukup data (<2 posting berhasil diukur) dicoba dulu; sesudah itu 75% pilih rata-rata skor terbaik, 25% acak.
// exclude = nama format yang dilewati (mode eskalasi); diabaikan kalau semua format terkecualikan.
export function pickFormat(history, rand = Math.random, exclude = []) {
  const allowed = CAPTION_FORMATS.filter((f) => !exclude.includes(formatName(f)));
  const pool = allowed.length ? allowed : CAPTION_FORMATS;
  const stats = new Map(CAPTION_FORMATS.map((f) => [f, { n: 0, sum: 0 }]));
  for (const h of history) {
    const f = CAPTION_FORMATS.find((x) => formatName(x) === h.format);
    if (f && typeof h.metrics?.score === "number") {
      stats.get(f).n++;
      stats.get(f).sum += h.metrics.score;
    }
  }
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const untested = pool.filter((f) => stats.get(f).n < 2);
  if (untested.length) return pick(untested);
  if (rand() < 0.25) return pick(pool);
  return pool.reduce((best, f) => (stats.get(f).sum / stats.get(f).n > stats.get(best).sum / stats.get(best).n ? f : best));
}

async function findImage(imageKeywords, usedPhotoIds) {
  // Unsplash mencocokkan seluruh query sekaligus, jadi daftar keyword digabung hampir selalu kosong: coba satu per satu.
  const phrases = imageKeywords.split(",").map((k) => k.trim()).filter(Boolean).slice(0, 3);
  const queries = [...new Set([...phrases, FALLBACK_IMAGE_QUERY])];

  for (const query of queries) {
    const url = new URL("https://api.unsplash.com/photos/random");
    url.searchParams.set("query", query);
    url.searchParams.set("orientation", "landscape");
    url.searchParams.set("content_filter", "high");
    url.searchParams.set("count", "10");

    const res = await request("Unsplash", url, {
      headers: { Authorization: `Client-ID ${UNSPLASH_ACCESS_KEY}` },
      retries: 2,
    });
    // Unsplash membalas 404 kalau keyword tidak menemukan foto apa pun.
    if (res.status === 404) {
      console.warn(`Tidak ada gambar untuk "${query}", coba keyword lain.`);
      continue;
    }
    if (!res.ok) throw new Error(`Unsplash error ${res.status}: ${await res.text()}`);

    const photo = (await res.json()).find((p) => !usedPhotoIds.has(p.id));
    if (!photo) {
      console.warn(`Semua gambar untuk "${query}" sudah pernah dipakai, coba keyword lain.`);
      continue;
    }
    return {
      id: photo.id,
      imageUrl: photo.urls.regular,
      photographer: photo.user?.name || "Unsplash",
      downloadLocation: photo.links.download_location,
    };
  }
  throw new Error("Tidak menemukan gambar baru di Unsplash.");
}

// Wajib menurut Unsplash API guidelines setiap kali foto benar-benar dipakai.
async function trackUnsplashDownload(downloadLocation) {
  const res = await request("Unsplash download", downloadLocation, {
    headers: { Authorization: `Client-ID ${UNSPLASH_ACCESS_KEY}` },
  });
  if (!res.ok) console.warn(`Unsplash download tracking gagal: ${res.status}`);
}

const COPYWRITER_SYSTEM_PROMPT = `Kamu adalah copywriter media sosial profesional untuk halaman Facebook otomotif berbahasa Indonesia. ` +
  `Tujuanmu: caption yang bikin orang berhenti scroll dan ingin membalas, bukan sekadar membaca.\n` +
  `Aturan:\n` +
  `- Baris pertama adalah HOOK yang kuat (maks 12 kata, tanpa basa-basi): angka/fakta tajam dari judul, kontras, atau pertanyaan yang memancing opini.\n` +
  `- Kalimat pendek, satu ide per baris, gaya ngobrol orang Indonesia (boleh "kamu", "gak", "nih"), tetap kredibel.\n` +
  `- Akhiri dengan SATU pertanyaan spesifik yang mudah dijawab dalam 1 kata atau 1 kalimat, dan punya dua kubu yang jelas ` +
  `(misal "Tim A atau Tim B?"). Pertanyaannya harus muncul alami dari topik.\n` +
  `- DILARANG meminta like, komentar, share, atau tag teman secara eksplisit, dan jangan pakai "klik/tulis di komentar". ` +
  `Facebook menurunkan jangkauan posting yang seperti itu.\n` +
  `- Hindari clickbait kosong, klaim berlebihan, dan bahasa kaku/formal. Emoji maks 2.`;

// Diputar acak tiap posting supaya feed tidak monoton; tiap format memicu jenis interaksi berbeda.
export const CAPTION_FORMATS = [
  "OPINI TAJAM: ambil satu sikap yang berani tapi masuk akal soal topik ini, lalu tantang pembaca setuju atau tidak.",
  "PILIH SALAH SATU: bingkai topik sebagai dua pilihan yang saling bersaing (A vs B), singkat, lalu tanya mereka pilih yang mana.",
  "TAHUKAH KAMU: satu fakta/konteks umum yang membuat orang bilang 'oh iya ya', tanpa mengarang angka di luar judul.",
  "TIPS CEPAT: 3 poin pendek yang langsung berguna buat pemilik mobil dan berhubungan dengan topik, lalu tanya pengalaman mereka.",
  "CERITA MINI: 2-3 kalimat situasi relatable pemilik kendaraan yang terhubung ke topik, lalu tanya 'pernah ngalamin?'.",
];

// Model kadang membungkus JSON dengan teks/markdown, atau mengirim keyword sebagai array.
function extractJson(raw) {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("balasan AI tidak berisi JSON");
  return JSON.parse(raw.slice(start, end + 1));
}

function toCandidate(parsed) {
  const caption = typeof parsed.caption === "string" ? parsed.caption.trim() : "";
  const keywords = Array.isArray(parsed.imageKeywords) ? parsed.imageKeywords.join(", ") : parsed.imageKeywords;
  const imageKeywords = typeof keywords === "string" ? keywords.trim() : "";
  if (!caption || !imageKeywords) throw new Error("JSON dari AI tidak punya caption/imageKeywords");
  return { caption, imageKeywords };
}

export const parseAiReply = (raw) => toCandidate(extractJson(raw));

const CANDIDATES = 3;

// Balasan {"candidates":[...]}; kandidat yang rusak dilewati, error kalau tidak ada yang valid.
export function parseCandidates(raw) {
  const list = extractJson(raw).candidates;
  const valid = [];
  for (const c of Array.isArray(list) ? list : []) {
    try {
      valid.push(toCandidate(c));
    } catch {
      // kandidat ini dilewati
    }
  }
  if (!valid.length) throw new Error("balasan AI tidak berisi kandidat caption yang valid");
  return valid.slice(0, CANDIDATES);
}

// Balasan {"scores":[8,6,9]} (atau [{"score":8},...]): harus tepat n angka, dijepit ke 1-10.
export function parseScores(raw, n) {
  const list = extractJson(raw).scores;
  const num = (v) => (typeof v === "string" && v.trim() ? Number(v) : v);
  const scores = (Array.isArray(list) ? list : []).map((s) => num(s && typeof s === "object" ? s.score : s));
  if (scores.length !== n || scores.some((s) => typeof s !== "number" || !Number.isFinite(s))) {
    throw new Error(`penilaian AI tidak valid (butuh ${n} skor)`);
  }
  return scores.map((s) => Math.min(10, Math.max(1, s)));
}

// Skor tertinggi menang; seri -> kandidat paling awal.
export function pickBestCandidate(candidates, scores) {
  const best = scores.reduce((bi, s, i) => (s > scores[bi] ? i : bi), 0);
  return { ...candidates[best], qualityScore: scores[best] };
}

// Dipakai kalau AI mati/rusak supaya jadwal posting tidak bolong.
export function fallbackCaption(topic) {
  return {
    caption: `${topic}\n\nMenurut kamu, ini kabar baik atau justru bikin ragu?\n\n#otomotif #mobil #beritaotomotif`,
    imageKeywords: FALLBACK_IMAGE_QUERY,
  };
}

const clip = (text) => (text.length > 400 ? `${text.slice(0, 400)}...` : text);

const METRIC_WORD = { reach: "jangkauan", score: "skor engagement" };

// Konteks KPI untuk prompt: target hari ini (metrik utama) + caption terbaik (contoh) dan terendah (hindari). Kosong kalau datanya belum ada.
// Saat data kecil angka acak, jadi prompt menyuruh fokus ke kualitas (hook, pertanyaan dua kubu), bukan mengejar angka.
export function kpiPromptContext(history, kpi = kpiTargets(history)) {
  const metric = kpi?.metric ?? "score";
  const word = METRIC_WORD[metric];
  const { best, worst } = captionExamples(history, metric);
  const parts = [];
  if (kpi?.lowData) {
    parts.push(`DATA MASIH KECIL: ${word} posting masih sedikit (rata-rata beberapa posting terakhir ${kpi.baseline}), jadi angkanya belum bisa dijadikan target. ` +
      `Jangan mengejar angka; fokus perbaiki hook (baris pertama yang tajam) dan pertanyaan dua kubu yang jelas di akhir.`);
  } else if (kpi) {
    parts.push(`TARGET HARI INI: ${word} posting kemarin ${kpi.baseline}; target minimal ${kpi.target}, stretch ${kpi.stretch}. ` +
      `Konten hari ini harus lebih baik dari kemarin, kalau bisa jauh lebih baik (hook lebih tajam, pertanyaan dua kubu lebih jelas).`);
  }
  if (best.length) {
    parts.push(`Contoh caption yang berhasil (${word} tertinggi), tiru kekuatannya tapi jangan salin:\n` +
      best.map((e, i) => `${i + 1}. [${metric === "reach" ? "jangkauan" : "skor"} ${e[metric]}] ${clip(e.caption)}`).join("\n"));
  }
  if (worst) parts.push(`Hindari pola ini (${word} terendah):\n[${metric === "reach" ? "jangkauan" : "skor"} ${worst[metric]}] ${clip(worst.caption)}`);
  return parts.join("\n\n");
}

function captionBrief(topic, format, kpiContext) {
  return `Buatkan caption Facebook berdasarkan topik/judul berita otomotif ini: "${topic}".\n` +
    `Format yang dipakai kali ini -> ${format}\n` +
    `Maksimal 100 kata, ` +
    `tambahkan 3-5 hashtag relevan di akhir. Jangan mengarang angka, harga, atau fakta spesifik yang tidak ada di judul; ` +
    `kalau perlu, fokus ke opini, konteks umum, atau tips yang berkaitan.\n\n` +
    `Lalu buat juga 2-4 keyword pencarian gambar dalam Bahasa Inggris yang paling relevan dengan isi caption itu, ` +
    `dipisah koma, yang paling penting di depan. Setiap keyword pendek (1-3 kata), sederhana, dan konkret/visual, ` +
    `mulai dari merek atau jenis kendaraan yang umum ada di foto stok, misal "Nissan car, electric SUV, car showroom" ` +
    `bukan "teknologi masa depan" atau frasa panjang yang terlalu spesifik.` +
    (kpiContext ? `\n\n${kpiContext}` : "");
}

async function askAi(userPrompt, system = COPYWRITER_SYSTEM_PROMPT) {
  const res = await request(`9Router (${NINE_ROUTER_BASE_URL}) - pastikan 9Router sudah jalan`, `${NINE_ROUTER_BASE_URL}/chat/completions`, {
    timeoutMs: 120_000,
    retries: 1,
    method: "POST",
    headers: {
      Authorization: `Bearer ${NINE_ROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: NINE_ROUTER_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: userPrompt },
      ],
      stream: false,
    }),
  });
  if (!res.ok) throw new Error(`9Router error ${res.status}: ${await res.text()}`);
  return (await res.json()).choices?.[0]?.message?.content || "";
}

const JUDGE_SYSTEM_PROMPT = "Kamu editor media sosial yang ketat dan objektif untuk halaman Facebook otomotif berbahasa Indonesia.";

// Quality gate: 1 panggilan bikin 3 kandidat, 1 panggilan menilai, ambil skor tertinggi. Error apa pun -> pemanggil turun ke alur 1 caption.
async function generateWithGate(topic, format, kpiContext) {
  const brief = captionBrief(topic, format, kpiContext);
  const candidates = parseCandidates(await askAi(`${brief}\n\n` +
    `Buat ${CANDIDATES} kandidat caption yang BERBEDA (hook dan sudut pandang berbeda), masing-masing dengan imageKeywords sendiri.\n` +
    `Balas HANYA dalam format JSON persis seperti ini, tanpa markdown code block, tanpa teks lain:\n` +
    `{"candidates": [{"caption": "...", "imageKeywords": "..."}, {"caption": "...", "imageKeywords": "..."}, {"caption": "...", "imageKeywords": "..."}]}`));
  if (candidates.length === 1) return candidates[0];

  const listing = candidates.map((c, i) => `Kandidat ${i + 1}:\n${c.caption}`).join("\n\n");
  const scores = parseScores(await askAi(`Topik: "${topic}"\n\n${listing}\n\n` +
    `Nilai tiap kandidat dari 1 sampai 10 berdasarkan: hook kuat (baris pertama maks 12 kata), ` +
    `satu pertanyaan dua kubu di akhir, tidak meminta like/komentar/share, tidak clickbait dan tidak mengarang angka, ` +
    `maksimal 100 kata. Beri skor rendah kalau ada yang dilanggar.\n` +
    `Balas HANYA JSON persis seperti ini (${candidates.length} angka, urut sesuai kandidat), tanpa teks lain:\n` +
    `{"scores": [${candidates.map(() => "8").join(", ")}]}`, JUDGE_SYSTEM_PROMPT), candidates.length);
  return pickBestCandidate(candidates, scores);
}

async function generateCaptionAndKeywords(topic, format, kpiContext = "") {
  const prompt = `${captionBrief(topic, format, kpiContext)}\n\n` +
    `Balas HANYA dalam format JSON persis seperti ini, tanpa markdown code block, tanpa teks lain:\n` +
    `{"caption": "...", "imageKeywords": "..."}`;

  const MAX_ATTEMPTS = 2;
  for (let attempt = 1; ; attempt++) {
    const content = await askAi(prompt);
    try {
      return parseAiReply(content);
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS) throw new Error(`Balasan AI tidak valid setelah ${MAX_ATTEMPTS}x coba: ${err.message}`);
      console.warn(`Balasan AI tidak valid (${err.message}), coba lagi...`);
    }
  }
}

async function postToFacebook(imageUrl, caption) {
  const res = await request("Facebook", `${GRAPH_API}/${FB_PAGE_ID}/photos`, {
    method: "POST",
    body: new URLSearchParams({ url: imageUrl, caption, access_token: pageToken }),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Facebook error ${res.status}: ${text.slice(0, 300)}`);
  }
  if (!res.ok || data.error) throw new Error(`Facebook error: ${data.error?.message || text}`);
  return data;
}

async function main() {
  console.log(`\n=== ${new Date().toLocaleString("id-ID")} ===`);
  requireEnv();

  if (DRY_RUN) console.log("=== DRY RUN: tidak akan posting ke Facebook ===");

  let history = await loadHistory();
  if (CATCHUP && !catchupDue(history)) {
    console.log("Catch-up: tidak ada jadwal yang terlewat, lewati.");
    return;
  }
  if (!DRY_RUN) {
    await checkFacebookToken();
    history = await refreshMetrics(history);
  }
  // Format & gaya hook dipilih sebelum laporan supaya laporan bisa menyebut pendekatan baru saat eskalasi.
  const esc = escalation(history);
  const format = pickFormat(history, Math.random, esc.excludeFormats);
  const hook = pickHookStyle(history, Math.random, esc.excludeHooks);
  const kpi = kpiTargets(history);
  if (!DRY_RUN) {
    // Laporan KPI harian; gagal kirim tidak boleh menghalangi posting.
    try {
      const report = formatKpiReport(history);
      if (report) {
        const extra = [...learnReportLines(history), esc.escalated && kpi && escalationLine(esc.streak, formatName(format), hook)];
        await notify([report, ...extra.filter(Boolean)].join("\n"));
      }
    } catch (err) {
      console.warn(`Laporan KPI dilewati: ${err.message}`);
    }
  }
  const usedTopics = new Set(history.map((h) => h.topic));
  const usedPhotoIds = new Set(history.map((h) => h.photoId));

  const { topic, source, credit } = await trendingTopic(usedTopics);
  console.log(`[1/4] Topik (${source}): ${topic}`);

  console.log(`Format caption: ${formatName(format)}; gaya hook: ${hook}${esc.escalated ? ` (eskalasi: ${esc.streak} posting tidak naik)` : ""}`);
  if (kpi) {
    console.log(`KPI hari ini (${METRIC_WORD[kpi.metric]}${kpi.lowData ? ", data kecil: belum dinilai" : ""}): baseline ${kpi.baseline}, target minimal ${kpi.target}, stretch ${kpi.stretch}`);
  }
  const kpiContext = [kpiPromptContext(history, kpi), learnPromptContext(history, { topic, hook, streak: esc.streak })].filter(Boolean).join("\n\n");
  let generated;
  try {
    generated = await generateWithGate(topic, format, kpiContext);
  } catch (err) {
    console.warn(`Quality gate gagal (${err.message}), pakai 1 caption saja.`);
    try {
      generated = await generateCaptionAndKeywords(topic, format, kpiContext);
    } catch (err2) {
      console.warn(`Caption AI gagal (${err2.message}), pakai caption cadangan.`);
      generated = fallbackCaption(topic);
    }
  }
  const { caption, imageKeywords, qualityScore } = generated;
  if (qualityScore !== undefined) console.log(`Skor kualitas kandidat terpilih: ${qualityScore}/10`);
  console.log(`[2/4] Image keywords: ${imageKeywords}`);

  const image = await findImage(imageKeywords, usedPhotoIds);
  console.log(`[3/4] Gambar: ${image.imageUrl} (by ${image.photographer})`);

  const sourceLine = credit ? `📰 Sumber: ${credit}\n` : "";
  const fullCaption = `${caption}\n\n${sourceLine}📷 Foto: ${image.photographer} / Unsplash`;
  console.log(`\n${fullCaption}\n`);

  if (DRY_RUN) {
    console.log("[4/4] Dry run selesai, tidak diposting.");
    return;
  }

  const result = await postToFacebook(image.imageUrl, fullCaption);
  const postId = result.post_id || result.id;
  console.log(`[4/4] Posted! post_id: ${postId}`);

  await saveHistory(history, {
    date: new Date().toISOString(),
    topic,
    format: formatName(format),
    photoId: image.id,
    postId,
    caption, // caption AI saja, tanpa baris sumber/foto
    topicCategory: classifyTopic(topic),
    hookStyle: hookStyle(caption), // gaya hook yang benar-benar muncul di caption (bukan yang diminta)
    imageType: imageType(imageKeywords),
    imageKeywords,
    hour: new Date().getHours(),
    ...(esc.escalated && { escalated: true }),
    ...(kpi && { kpi, kpiMetrics: kpiByMetric(history) }), // kpi = metrik utama; kpiMetrics = target reach & score
    ...(qualityScore !== undefined && { qualityScore }),
  });
  await trackUnsplashDownload(image.downloadLocation);
}

if (import.meta.main ?? process.argv[1]?.endsWith("post.js")) {
  main().catch(async (err) => {
    console.error("Gagal posting:", err.message);
    await notify(`⚠️ Auto-post FB gagal:\n${err.message}`);
    // process.exit() di Windows bisa crash (UV_HANDLE_CLOSING) saat socket fetch masih ditutup.
    process.exitCode = 1;
  });
}
