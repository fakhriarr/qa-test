# Bug Hunt — penyimpanan persisten T-05

Working tree gabungan berangkat dari `03c1c151beea5d58ff435899d4c206ca53003c93`. Migrasi `017_bug_hunt_persistence.sql` bersifat additive. Migrasi bergantung pada `qa_members`, `qa_actor`, `qa_text_valid`, dan `qa_fingerprint` yang sudah ada. Migrasi tidak mengisi registry dan tidak membuat bucket.

## Penyimpanan dan transaksi

- `qa_bug_hunt_drafts` menyimpan brief dan target. `qa_bug_hunt_write_draft` memeriksa pemilik dan mengunci row draf sebelum membandingkan revisi. Edit sukses menaikkan revisi. Revisi usang mendapat `REVISION_CONFLICT`.
- `qa_bug_hunt_start` menserialisasi kunci idempotensi per pemilik, kemudian mengunci draf. Dalam transaksi yang sama, RPC memvalidasi registry dan cakupan, menyimpan snapshot target terpilih dan versi persetujuan, lalu membuat run `scope_locked`. Retry identik mengembalikan run dan hash yang sama meski draf kemudian diedit. Payload berbeda dengan kunci yang sama ditolak. Hash memakai serialisasi JSONB kanonik dari helper existing. Snapshot menolak UPDATE dan relasi komposit menjaga kesesuaian pemilik.
- RLS mengizinkan pembacaan tabel oleh pemilik yang masih menjadi anggota aktif. Akun browser tidak punya akses menulis langsung atau membaca registry. RPC memakai identitas sesi. Row metadata artefak mengikat pemilik dan run serta mencatat nama, ukuran dan SHA-256. Tidak ada jalur publikasi atau penyimpanan byte untuk artefak persisten.
- Registry sengaja kosong dan approval default nonaktif. Satu baris mewakili izin eksplisit untuk satu pemilik dan environment. Operator menyiapkan origin HTTPS dan daftar URL dokumen kanonik persis, tanpa query atau wildcard. Perubahan izin menaikkan revisi. Persistensi menyimpan identitas/revisi izin pada snapshot. Riwayat yang telah terkunci tetap bisa dibaca oleh pemilik aktif setelah izin target dicabut. Pencabutan menutup scan dan pembuatan run baru.

## Sambungan dan batas aktivasi

- Fixture browser/API tetap melalui `QA_BUG_HUNT_FIXTURE=1` dan store dalam memori.
- `QA_BUG_HUNT_PERSISTENCE_PREVIEW=1` membuka jalur API dev/test dengan sesi Supabase asli, jika sudah ada project uji terotorisasi dengan migrasi dan registry. Aktifkan satu flag saja. Kedua flag bersama atau mode Production memberikan 404. Tidak ada konfigurasi aktif yang perlu diubah untuk review sumber.
- Preview menyambungkan create/get/update draf, scan, start, dan get run. UI katalog environment nyata belum disambungkan. Status `scope_locked` berarti cakupan sudah disimpan. Kirim ke analyst, hasil analyst, unggahan dan download persisten belum tersedia. Metadata yang tercatat berstatus `recorded`, tanpa tautan file.
- Scan preview melakukan satu GET dokumen yang diizinkan, memakai transport discovery yang sudah membatasi HTTPS publik, redirect, waktu, ukuran, dan jenis respons. Inventaris statis mengembalikan hierarki dan tautan berizin sebagai kandidat. Tidak ada browser, klik, submit, eksekusi JS, atau HTTP lanjutan untuk kandidat. Backend mengecek ulang persetujuan dan revisi draf setelah GET. Jika persetujuan berubah selama GET, hasil dibuang. Pemeriksaan kedua tidak membatalkan GET yang sudah terkirim. Tes lokal memasok pembaca HTML fixture tanpa jaringan.

## Bukti lokal

`npm test` menguji route fixture, pembatasan mode, pembacaan registry, inventaris HTML dan regresi. Untuk memverifikasi SQL, instal PGlite 0.6.1 pada prefix temporer milik penguji dan jalankan skrip berikut.

```bash
NODE_PATH=/path/to/temporary-prefix/node_modules node scripts/verify-bug-hunt-postgres.mjs
```

Skrip menjalankan migrasi 001, 002, dan 017, memakai stub lokal untuk Auth, dan membuat penyimpanan sementara yang dibuka ulang sebelum dibersihkan. PostgreSQL tertanam berjalan tanpa server atau koneksi Supabase. Pengujian ini tidak mencakup migrasi penuh 001–017, PostgREST/Supabase nyata, lock contention multi-koneksi, atau Storage.

## Keputusan sebelum aktivasi

Pemilik menentukan project Supabase uji dan anggota sintetis, pihak yang memberi/mencabut izin registry beserta daftar environment dan URL eksplisit, template XLSX resmi, kontrak identitas serta payload/ACK Bug Analyst, dan aturan penyimpanan bukti, retensi, serta koreksi laporan. Setelah disetujui, verifikasi migrasi pada stack Supabase uji, konkurensi multi-koneksi, API/PostgREST, dan kebijakan Storage sebelum produksi.
