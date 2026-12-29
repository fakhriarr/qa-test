# Deep Scan Bug Hunt

Menelusuri situs dari satu URL awal dengan Chrome, termasuk halaman di balik login, lalu mengembalikan kandidat target.

## Menjalankan di lokal

1. Buat secret: `openssl rand -hex 32`.
2. Isi `.env.local` dashboard, lalu restart `npm run dev`:
   ```
   QA_BUG_HUNT_DEEP_SCAN=1
   QA_DEEP_SCAN_URL=http://127.0.0.1:9443
   QA_DEEP_SCAN_SECRET=<secret>
   ```
3. Jalankan worker dengan secret yang sama. Google Chrome harus terpasang.
   ```bash
   node --env-file=.env.local --import tsx scripts/deep-scan/worker.ts
   ```

Variabel worker yang opsional: `QA_SCAN_PORT` (default 9443), `QA_SCAN_CHROME_PATH`, `QA_SCAN_TLS_KEY` + `QA_SCAN_TLS_CERT`.
Worker hanya mendengarkan di loopback. `GET /healthz` menjawab `{"ok":true}` untuk tunnel/monitor. Untuk dashboard yang berjalan di server lain, pasang tunnel HTTPS terautentikasi di depannya
(`QA_DEEP_SCAN_CF_CLIENT_ID`/`_SECRET` didukung). Tanpa flag, Bug Hunt memakai pemindaian lama. Jika worker mati, dashboard
memakai pemindaian cepat dan menandai hasilnya parsial.

## Alur

`begin` → `poll` → (`login` → `resume` | `finish`) → `finished`, semuanya lewat `POST /api/v1/bug-hunts/drafts/{id}/scans`.

- Halaman publik ditelusuri dulu sampai habis. Baru setelah itu scan berhenti di **Perlu login** bila ada halaman yang terkunci atau form login.
- Setelah login terbukti membuka halaman terkunci, scan yang sama berlanjut dengan jatah halaman dan waktu tambahan.
- Sesi habis: scan dijeda untuk login ulang. Halaman yang memang tertutup untuk akun itu dicatat sebagai akses ditolak.
- SSO, MFA, CAPTCHA, form tidak standar, form ke domain lain, atau tiga kali gagal: **Perlu login manual**.
- `begin` yang diulang untuk scan yang sama mengembalikan state berjalan (bukan error), dan retry dengan signature identik dalam 65 detik memakai respons tersimpan tanpa menjalankan ulang.

| Batas | Nilai |
|---|---|
| Halaman | 25 publik + 25 setelah login |
| Kedalaman tautan | 4 |
| URL dicatat / target | 300 / 100 |
| Waktu kerja | 120 detik + 120 detik setelah login (waktu mengisi form tidak dihitung) |
| Menunggu login | 5 menit |
| Laju | 1 halaman per 250 ms, 600 permintaan, 60 MB |
| Scan aktif per pengguna | 2 sesi (pembatas per instance, TTL ±11 menit) |
| Dashboard ditutup | sesi berakhir setelah 90 detik tanpa polling |

## Keamanan

- **Kredensial** dienkripsi di browser (RSA-OAEP 3072). Kunci privat hanya ada di memori worker, sekali pakai per percobaan. API, proxy, draf, dan database hanya melihat ciphertext. Worker tidak menulis log dan menolak berjalan bila `DEBUG` atau sejenisnya aktif.
- **Sesi** hanya ada di browser context terisolasi. Context ditutup sebelum hasil tersedia, juga saat gagal atau dibatalkan.
- **Hasil** tidak memuat label atau URL yang berisi username, password, isi cookie/storage, email, atau pola token; namanya diganti "Bagian N".
- **Jaringan**: Chrome tidak punya jaringan sendiri. Setiap permintaan dicegat dan dikirim oleh `transport.ts` ke satu origin dan satu alamat IPv4 publik yang diperiksa di awal.
- **Read-only**: hanya GET, termasuk stylesheet dan script; URL aset yang menyerupai aksi (misalnya `/logout` atau `/delete/1`) tidak diambil. Satu-satunya POST adalah form login yang tervalidasi, satu kali per percobaan, hanya ke action form itu (path dan query sama) atau XHR/fetch dengan path login-like, dan hanya bila isinya memuat password yang diketik worker. POST lain diabaikan tanpa memakai jatah percobaan.

## Keterbatasan

- Read-only ditebak dari method dan nama URL. Situs yang mengubah data lewat GET dengan nama biasa tidak bisa dikenali. Pakai akun uji.
- Hanya origin URL awal. Aplikasi yang mengambil data atau login lewat domain lain (misalnya API Supabase/Firebase) atau memuat skrip dari CDN tidak ter-render penuh.
- Data yang dibaca lewat POST (umumnya GraphQL), WebSocket, dan rute berbasis hash (`#/orders`) tidak terbaca. Halaman ber-query dilewati.
- Dialog dikenali dari markup; tidak ada tombol yang diklik.
- Form login dua langkah atau dengan kolom tambahan harus lewat login manual.
- Situs yang memblokir bot, atau hanya punya IPv6, tidak bisa dipindai. Gunakan QA Scan Import.

## Tes

`npm run test:deep-scan` menjalankan situs fixture HTTPS lokal dengan Chrome asli (perlu Chrome dan OpenSSL). `npm test` hanya menjalankan bagian tanpa browser.
