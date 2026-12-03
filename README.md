# AI Post FB

Auto-post konten otomotif ke Facebook Page: topik dari Google News RSS → caption AI (9Router) → foto Unsplash → Graph API.
Butuh Node.js 20+.

## Setup
1. `npm install`
2. `cp .env.example .env` lalu isi:
   - `UNSPLASH_ACCESS_KEY` — buat app di https://unsplash.com/developers.
   - `NINE_ROUTER_API_KEY` — dari dashboard 9Router (harus jalan di `NINE_ROUTER_BASE_URL`, default `localhost:20128`).
   - `FB_PAGE_ID` dan `FB_PAGE_ACCESS_TOKEN` — lihat bagian token di bawah.
   - `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` (opsional) — notifikasi kalau posting gagal.
3. `npm run dry` — coba tanpa posting ke Facebook.
4. `npm run post` — posting sungguhan.

## Token Facebook (tidak kedaluwarsa)
1. Di https://developers.facebook.com buat app, tambahkan izin `pages_manage_posts`, `pages_read_engagement`, dan `read_insights` (untuk jangkauan).
2. Di Graph API Explorer, generate **User token** dengan izin itu, lalu tukar jadi long-lived:
   `GET /oauth/access_token?grant_type=fb_exchange_token&client_id=APP_ID&client_secret=APP_SECRET&fb_exchange_token=USER_TOKEN`
3. Ambil page token: `GET /me/accounts?access_token=LONG_LIVED_USER_TOKEN`. Page token dari user token long-lived **tidak kedaluwarsa**. Pakai `access_token` dan `id` halaman itu untuk `.env`.

## Jadwal
- Linux/macOS: `./schedule.sh` (cron setiap hari 19:00, plus catch-up 20:05–23:05 yang hanya jalan kalau posting 19:00 terlewat/gagal); hapus dengan `./schedule.sh --remove`.
- Windows: `powershell -ExecutionPolicy Bypass -File schedule.ps1`.

Log ada di `post.log`, riwayat topik/foto di `history.json`.

## Token permanen dengan satu perintah
Isi `FB_APP_ID` dan `FB_APP_SECRET` di `.env` (Meta for Developers → App → Settings → Basic), ambil user token baru dari Graph API Explorer, lalu:
`npm run fb-token -- <USER_TOKEN>` — menukar ke token Page permanen dan menulisnya ke `.env`.
Setiap posting, aplikasi mengecek masa berlaku token dan mengirim peringatan Telegram kalau kurang dari 3 hari.

## Ketahanan
- Request Unsplash dan 9Router diulang otomatis kalau error sementara (timeout, 5xx, 429).
- Kalau AI gagal total, dipakai caption cadangan sederhana supaya jadwal tidak bolong.
- Caption memuat nama media + domain sumber berita (link Google News terenkripsi & panjang, jadi tidak dipakai); keyword gambar dicoba satu per satu ke Unsplash.
- Kalau posting gagal, notifikasi Telegram dikirim (jika dikonfigurasi). Facebook tidak diulang otomatis agar tidak terjadi posting ganda.

## Belajar dari hasil posting
Tiap posting memakai salah satu dari 5 format caption (`CAPTION_FORMATS` di `post.js`). Setiap run, posting yang sudah >24 jam diukur sekali lewat Graph API (reaksi, komentar, share, jangkauan) dan skornya disimpan di `history.json` (`metrics.score` = reaksi + 3×komentar + 5×share).
Format dipilih berdasarkan data: format yang belum punya 2 posting terukur dicoba dulu, sesudah itu 75% memilih rata-rata skor tertinggi dan 25% acak. Dry-run tidak mengukur dan tidak mengubah history.

### Atribut yang dipelajari (`learn.js`)
Semua klasifikasi rule-based (regex/kata kunci, tanpa panggilan AI tambahan) dan fungsi murni. Tiap posting baru menyimpan di `history.json`: `topicCategory`, `hookStyle`, `imageType`, `imageKeywords`, `hour` (jam lokal posting 0-23). Entri lama tanpa field itu tetap dipakai: kategori dihitung dari `topic`, gaya hook dari `caption`, jenis gambar dari `imageKeywords` (kalau ada), jam dari `date`.
- **Kategori topik** (`classifyTopic`, urutan prioritas): `listrik` (EV/listrik/baterai/hybrid), `harga` (harga/promo/diskon/murah/biaya/Rp/pajak), `tips` (tips/cara/perawatan/servis/hemat), `motor`, `industri` (produksi/pabrik/regulasi/penjualan/akhiri/PHK/investasi), `model` (peluncuran/meluncur/rilis/generasi baru/model baru), `lainnya`.
- **Gaya hook** (`hookStyle`, dari baris pertama caption): `pertanyaan` (ada `?`), `angka` (ada digit), `kontras` (vs/atau/tapi/padahal/justru), `pernyataan` (selainnya).
- **Jenis gambar** (`imageType`, dari keyword Inggris): `interior`, `showroom`, `jalan`, `bengkel`, `kendaraan` (selainnya).
- **Statistik** (`learnStats`): rata-rata metrik utama (reach kalau ada, else score) per nilai atribut dari posting terukur. Hanya nilai dengan n ≥ 2 dianggap terpercaya; "terbaik" (`bestOf`) = terpercaya dengan rata-rata tertinggi, kosong kalau semua nol atau puncaknya seri (kategori `lainnya` tidak pernah dianggap terbaik).
- **Dipakai saat generasi**: gaya hook hari ini dipilih dengan pola yang sama seperti format (`pickHookStyle`: yang n < 2 dicoba dulu, lalu 75% terbaik / 25% acak) dan disisipkan ke prompt beserta penjelasan singkatnya. Prompt juga memuat kategori topik hari ini dan, kalau sudah ada jenis gambar terbaik, instruksi mengutamakan jenis itu untuk `imageKeywords`. `topics.js` tidak berubah.
- **Laporan Telegram** (hanya bila KPI aktif) memuat baris `🧠 Terbaik sejauh ini: topik X, hook Y, gambar Z` kalau ada yang terbaik.
- **Jam posting hanya informasi**: bila ≥ 2 jam berbeda punya n ≥ 2, laporan menyebut jam dengan rata-rata tertinggi. Jadwal cron (`schedule.sh`/`schedule.ps1`), `POST_HOUR` dan `SCHEDULE_HOURS` TIDAK diubah otomatis.

### Eskalasi saat tidak naik
`missStreak` = jumlah posting terukur terakhir berturut-turut yang nilai metrik utamanya ≤ baseline posting sebelumnya (dihitung juga saat data kecil/lowData). Kalau streak ≥ 2 run itu masuk mode eskalasi:
- format dan gaya hook yang dipakai 2 posting terakhir dikecualikan dari pemilihan (kalau semua terkecualikan, pengecualian diabaikan);
- prompt memuat baris bahwa beberapa hari terakhir tidak naik dan pendekatan harus berubah jelas;
- laporan Telegram hari itu memuat baris `⚠️ N hari tidak naik, ganti pendekatan: format X, hook Y` (bukan pesan terpisah);
- entri history hari itu menyimpan `escalated: true`.
Dashboard menampilkan satu baris ringkas di kartu KPI (atribut terbaik + streak tidak naik).

## KPI konten (hari ini lebih baik dari kemarin)
Logika di `kpi.js` (fungsi murni). Dua metrik dihitung terpisah, masing-masing dengan baseline = nilai posting terukur terakhir yang berumur ≥24 jam ("kemarin"); tanpa baseline KPI metrik itu tidak aktif. Target minimum = baseline + 1, stretch = max(ceil(baseline × 1.25), baseline + 1).
- **Jangkauan (reach, metrik utama)**: `metrics.reach` = `post_impressions_unique` dari `GET /{post-id}/insights`, diambil di request terpisah dari reaksi. Kalau insights gagal (izin/error), `reach: null` tapi reaksi/komentar/share tetap tersimpan dan posting tidak terganggu. Entri lama yang sudah punya skor tapi belum punya `reach` ikut di-backfill (maks 10 posting per run, terlama dulu); kalau gagal diisi `null` supaya tidak dicoba terus. Entri tanpa reach diabaikan untuk KPI reach; kalau belum ada satu pun, metrik utama jatuh ke engagement.
- **Engagement (score)**: `metrics.score` = reaksi + 3×komentar + 5×share.
- **Ambang data kecil** (`SMALL_REACH = 50`, `SMALL_SCORE = 5` di `kpi.js`): kalau nilai kemarin di bawah ambang, metrik itu ditandai `lowData`: baseline/target dihitung dari rata-rata 3 posting terukur terakhir (dibulatkan), dan posting dinilai `lowdata` ("belum dinilai": tidak dihukum maupun dihargai). Di atas ambang, baseline = nilai kemarin saja. Posting dinilai `stretch` / `met` / `missed` / `lowdata` terhadap posting terukur sebelumnya.
- Tiap posting baru menyimpan `caption` (caption AI saja), `kpi` (metrik utama: {metric, baseline, target, stretch, lowData}), `kpiMetrics` ({reach, score}) dan `qualityScore` di `history.json`; entri lama tanpa field itu tetap dipakai.
- Prompt AI memuat target hari ini (metrik utama), maks 2 caption terbaik (contoh) dan 1 terendah (hindari), kalau datanya ada; contoh ber-nilai 0 diabaikan. Saat data kecil prompt tidak memberi target angka, tetapi meminta fokus memperbaiki hook dan pertanyaan dua kubu.
- Quality gate: AI membuat 3 kandidat caption, satu panggilan lagi menilai (1-10), skor tertinggi dipakai. Kalau gagal/tidak valid, turun ke alur 1 caption lalu caption cadangan; posting tidak pernah gagal karena gate.
- Tiap run (bukan dry run) setelah pengukuran metrik, laporan KPI (jangkauan dan engagement berdampingan: kemarin vs sebelumnya, tren 7 posting, target hari ini, catatan "data masih kecil, belum dinilai") dikirim ke Telegram kalau dikonfigurasi dan KPI aktif.
- Dashboard menampilkan kartu KPI untuk kedua metrik (jangkauan utama; kemarin, target minimum/stretch, status, tren, badge "data kecil").
- Izin untuk insights: token Page butuh `pages_read_engagement` dan `read_insights` (tambahkan di app Meta sebelum membuat token). Tanpa izin itu reach tetap `null` dan KPI memakai engagement.

## Test
`npm test` (unit parser + end-to-end dengan fetch palsu).

## Dashboard pemantauan
`npm run dashboard` lalu buka http://127.0.0.1:3000 (ganti port lewat `DASHBOARD_PORT`).
Menampilkan status run terakhir (sukses/gagal), total & posting hari ini, jadwal berikutnya, riwayat posting dengan link ke Facebook, status konfigurasi, dan log terbaru; refresh otomatis tiap 30 detik.
Read-only dan hanya listen di localhost (tanpa autentikasi, jangan diekspos ke internet). Jam jadwal di dashboard (`SCHEDULE_HOURS` di `dashboard.js`) harus sama dengan jadwal cron.

## Izin untuk metrik (pembelajaran format caption)
Reaksi dan komentar baru terbaca kalau token punya izin `pages_read_user_content` (atau app punya fitur "Page Public Content Access"); `shares` sudah terbaca dengan izin bawaan. Selama izin belum ada, metrik dilewati dengan peringatan di log dan dicoba lagi di run berikutnya (tidak ditandai error permanen), dan pemilihan format caption jatuh ke acak. Untuk menambah izin: buat user token baru di Graph API Explorer dengan izin itu, lalu `npm run fb-token -- <USER_TOKEN>`.
