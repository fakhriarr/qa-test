# Scan Import Bookmarklet (Opsi A)

Jalur impor untuk target yang di-challenge Cloudflare (atau verifikasi bot lain) sehingga
fetch sisi server selalu mentok: browser nyata pengguna (laptop) yang membuka halaman,
bookmarklet membaca **DOM yang sudah ter-render**, lalu mengirim inventarisnya ke Dashboard.
Server hanya memvalidasi dan menyimpan — tidak ada crawling dari container.

## Endpoint

| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/v1/scan-import` | Menyserve skrip bookmarklet (`application/javascript`), endpoint + token tertanam saat request. `Cache-Control: no-store`. |
| POST | `/api/v1/scan-import` | Menerima inventaris DOM (JSON), memvalidasi `scanImportSchema`, upsert ke `qa_bug_hunt_scan_imports` keyed `start_url`. |
| OPTIONS | `/api/v1/scan-import` | Preflight CORS (origin request di-reflect, hanya HTTPS; tanpa wildcard). |

- Auth: header `x-qa-import-token` wajib sama dengan `QA_SCAN_IMPORT_TOKEN` (env Vercel; kosong → `503 SCAN_IMPORT_UNCONFIGURED`; beda → `401 UNAUTHORIZED_IMPORT`).
- Batas: body 256 KiB (`413 BODY_TOO_LARGE`), `Content-Type: application/json` (`415`), tanpa query string.
- Kontrak payload = bentuk `DeepScanResult` + `startUrl`: `startUrl` (kanonik, `bugHuntPublicUrl`), `finalUrl`, `links` ≤100, `sections` ≤100 (`label`, `locator`, `url`), `popups` ≤100, `warnings` ≤10.
- Skrip bookmarklet mendeteksi halaman challenge (`Just a moment…`) dan tidak mengirim bila verifikasi belum selesai.
- Deteksi popup: dialog yang terbuka, dialog **tertutup** yang membawa konten (form/heading/label/id — mis. modal form "Contact Us"), dan trigger ber-atribut dialog tanpa filter kata "risky" (bookmarklet tidak mengklik). Worker deep scan memakai aturan dialog tertutup yang sama.

## Consumption (scan Bug Hunt)

`BugHuntPersistentStore.scan` membaca `qa_bug_hunt_scan_imports` **lebih dulu** (sebelum fast scan
dan Deep Scan worker). Bila baris ada untuk `startUrl` draf dan `finalUrl` se-origin, inventaris
dibangun dari import (`buildDeepScanInventory`) dengan warning provenance + tanggal impor.
Saat Deep Scan aktif (`QA_BUG_HUNT_DEEP_SCAN=1`), worker tetap berjalan dan kandidat dari import
ditambahkan ke hasilnya tanpa duplikat. Lihat [deep-scan.md](deep-scan.md).
Import kedaluwarsa tidak di-TTL: klik bookmarklet lagi = refresh (upsert).

## Migrasi & environment

- `supabase/migrations/019_scan_imports.sql` — tabel additive + RLS: SELECT untuk `authenticated`
  (dibaca store sesi) dan `anon` (hanya demi klausa RETURNING pada upsert; policy `USING (true)`),
  INSERT/UPDATE untuk `anon` (endpoint mesin via publishable key; token dijaga di lapisan aplikasi).
- `QA_SCAN_IMPORT_TOKEN` — token acak (mis. `openssl rand -hex 24`), scope Production/Preview di
  Vercel. Template `.env.example` sengaja kosong.

## Cara pakai (pengguna)

1. Di dashboard: buat draf Bug Hunt dengan URL awal target (mis. `https://staging.gcbexchange.com/`).
2. Di step "Target Pemeriksaan": seret tautan **QA Scan Import** ke bookmark bar.
   - Drag-link dirender sebagai HTML mentah karena React 19 memblokir `href` ber-`javascript:`
     (href-nya tergantikan string Error "React has blocked…"). Bila bookmark lama ber-URL seperti
     itu: hapus lalu seret ulang, atau tempel URL bookmarklet manual (langkah 5).
3. Di browser laptop: buka halaman target (cek bot selesai wajar) → klik bookmarklet → toast konfirmasi.
4. Kembali ke dashboard → klik **Scan target** lagi → kandidat datang dari DOM browser nyata.
5. Jalur cadangan bila `javascript:` URL tidak ter-evaluasi di browser: F12 → Console → tempel
   (sesuaikan origin) → Enter; simpan sebagai DevTools Snippet agar sekali-klik:
   ```js
   (function () {
     var s = document.createElement("script");
     s.src = "https://qai.fakhriarrouf.my.id/api/v1/scan-import";
     document.body.appendChild(s);
   })();
   ```

Target lain yang tidak ber-Challenge tidak perlu bookmarklet (fast/deep scan server tetap jalan).

## Generate Test Case (wizard permintaan)

`POST /api/v1/discovery` membaca tabel import yang sama: bila ada baris untuk URL target,
kandidat cakupan datang dari inventaris browser (`source: "scan-import"`) alih-alih fetch HTML
server, lalu wizard menampilkan pesan "N URL dari inventaris browser (scan import)". Petunjuk
drag-link **QA Scan Import** juga tampil di step pemindaian wizard sehingga import bisa dibuat
dari flow Generate Test Case, bukan hanya Bug Hunt.