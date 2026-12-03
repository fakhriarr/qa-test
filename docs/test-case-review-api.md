# Test Case Review MVP

Kedua endpoint memerlukan sesi akun aktif dan origin aplikasi yang sesuai. Tambahkan `QA_REVIEW_SIGNING_SECRET` dengan minimal 32 byte acak di konfigurasi server development. Pertahankan nilai yang sama selama review masih perlu diekspor. Perubahan nilai membuat token lama tidak berlaku. Konfigurasi ini tidak dibutuhkan route lain.

## Membuat review

`POST /api/v1/testing/reviews`

- Unggahan `multipart/form-data` dengan tepat tiga field `file` (.xlsx, maks. 3 MiB), `targetUrl`, dan `authorized` (string `true`).
- Versi dashboard berupa JSON `{sourceKind:"job_version",jobId,deliverableId,versionId,targetUrl,authorized:true}`. Ketiga ID berupa UUID dan versi harus workbook Test Case XLSX milik akun.
- `targetUrl` maksimal 512 karakter. Gunakan satu URL publik HTTPS di port standar, tanpa kredensial, query, atau fragmen. UI perlu meminta pengguna mengonfirmasi bahwa halaman tersebut boleh dibaca.
- HTTP 200 mengembalikan `{engine:"local_rules",agentExecuted:false,status,targetUrl,fileName,fileSha256,caseCount,proposals,limitations,reviewToken,expiresAt}`. Status bernilai `reviewed` atau `page_unreadable`. Setiap usulan bertipe `{id,kind,title,evidence,reason,steps,expected}`. Jenis usulan yang didukung adalah `navigation`, `search`, dan `required_field`. Maksimal 12 usulan. `reviewToken` dan ISO `expiresAt` bernilai null bila tidak ada usulan. Token berlaku 30 menit.
- HTTP 422 `REVIEW_TARGET_DENIED` untuk URL dengan bentuk yang ditolak, `INVALID_WORKBOOK` untuk sumber XLSX tidak valid, dan HTTP 413 `BODY_TOO_LARGE` untuk unggahan melebihi batas. Target yang gagal dibaca oleh fetcher (misalnya IPv4 publik tidak ditemukan, redirect, timeout, non-HTML, atau status selain 200) mengembalikan `page_unreadable` tanpa usulan.

## Mengunduh Draft

`POST /api/v1/testing/reviews/export.xlsx`

- Unggahan `multipart/form-data` dengan tepat tiga field `file` yang sama, `reviewToken`, dan `approvedIds` sebagai string array JSON. File yang sama mencakup nama dan bytes.
- Versi dashboard berupa JSON `{sourceKind:"job_version",jobId,deliverableId,versionId,reviewToken,approvedIds:[...]}`.
- Pilih 1–12 ID usulan unik dari review. Respons HTTP 200 berupa download XLSX `*_review_draft.xlsx`. Sheet **Review Draft** ditambahkan ke salinan workbook, hanya dengan usulan terpilih dan kolom TC ID, ACTUAL RESULT, STATUS, TEST DATE, dan TESTER kosong. Salinan bisa diunggah ulang secara manual. Kedua endpoint tidak menyimpan unggahan atau membuat versi dashboard baru.
- Token terikat ke owner, identitas sumber dan SHA-256 file. Simpan token dalam state klien sementara dan hindari menyimpannya ke log. UI harus menghapus pilihan lama bila sumber atau URL berubah. Ekspor tidak membaca URL lagi.
- 400 `INVALID_REVIEW_TOKEN` atau `INVALID_REVIEW_APPROVAL`, 403 `REVIEW_OWNER_MISMATCH`, 409 `REVIEW_EXPIRED` atau `REVIEW_SOURCE_CHANGED`, 422 `REVIEW_EXPORT_UNAVAILABLE` bila output melewati batas workbook yang didukung (3 MiB, maksimal 10 sheet dan 1.000 case setelah penambahan), 503 `REVIEW_UNAVAILABLE` bila secret belum dikonfigurasi. Sumber dashboard yang tidak tersedia mengikuti error pemuatan artifact yang sudah ada.

## Cakupan

Analisis memakai label tautan root-relative dan input HTML yang diberi label, dengan pembanding kata kunci pada judul, langkah, dan expected result workbook. Penundaan JS, CSS eksternal, aturan bisnis, status login, dan fungsi interaktif belum dinilai. Bukti menunjukkan markup yang terbaca dan tetap perlu ditinjau manual. Fetch hanya satu GET dengan IPv4 publik yang dipin, deadline 4 detik, batas HTML 256 KiB, tanpa cookie atau redirect.

Integrasi webhook QA existing digunakan untuk pengiriman job umum. Belum tersedia kontrak pemanggilan Manual QA khusus Review yang menjaga dokumen tetap lokal. Kedua endpoint menggunakan analisis lokal, tidak memanggil webhook atau mengirim dokumen/requirement ke layanan eksternal.
