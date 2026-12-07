# Bug Hunt untuk integrasi lokal

Baseline `03c1c151beea5d58ff435899d4c206ca53003c93`. Kontrak bersama ada di `src/contracts/bug-hunt.ts`.

## Menjalankan fixture

Set `QA_BUG_HUNT_FIXTURE=1` untuk proses `next dev` atau runtime tes. Endpoint mengembalikan `404 ROUTE_NOT_FOUND` ketika flag mati atau runtime di luar development/test. Gunakan sesi internal aktif dan konfigurasi HTTPS Dashboard yang disetujui untuk lokal/tes. API masih memeriksa host, Origin untuk mutasi, dan membership Supabase. Tes route menjalankan pemeriksaan ini dengan Supabase tiruan dan dua akun sintetis. Tidak perlu proyek Supabase untuk menjalankan tes tersebut.

Gunakan environment `bug-hunt-fixture` dan URL `https://bug-hunt.example.test/`. Domain sintetis tidak diakses melalui jaringan. URL yang diizinkan adalah `/`, `/help`, dan `/unavailable` di origin tersebut. Scan HTML statis tersedia di `/`; gunakan `/unavailable` untuk mendemokan kegagalan scan dan input manual. `/help` muncul sebagai halaman tambahan tanpa dibuka. Draf, run dan file disimpan di memori satu proses. Restart atau reload modul dapat menghapus data fixture.

## Alur konsumen

Semua path berawalan `/api/v1/bug-hunts`. Respons API fixture terutama JSON dan memakai `Cache-Control: private, no-store`. Sertakan kredensial sesi dari origin Dashboard.

| Request | Input dan hasil |
| --- | --- |
| `POST /drafts` | `{brief,targets?}`. Target default kosong. Respons `201 {draftId,revision}`. |
| `GET /drafts/{id}` | `200 {draftId,revision,brief,targets}`. |
| `PUT /drafts/{id}` | `{revision,brief,targets}`. Respons draf terbaru. Target manual memakai UUID yang dibuat konsumen. Jika memilih anak, pilih juga halaman induknya sebelum mulai. |
| `POST /drafts/{id}/scans` | `{revision}`. Respons `200 {scanId,revision,targets,warnings,partial}` atau `422 SCAN_UNAVAILABLE`. Kandidat tidak disimpan sampai konsumen mengirim PUT draf. Revisi usang mengembalikan `409 REVISION_CONFLICT`. |
| `POST /drafts/{id}/runs` | `{revision}` dan header `Idempotency-Key` berisi UUID v4. Respons `201 {runId,status,snapshotId,snapshotHash,replay:false}`. Replay identik `200`; pakai kunci baru untuk permintaan baru. |
| `GET /runs/{id}` | `200 {runId,status,snapshot,snapshotHash,result,artifact,error}`. State fixture `handoff_pending → report_pending → ready`. |
| `POST /runs/{id}/fixture/result` | `{scenario:"one_bug"|"zero_bugs",simulateUploadFailure?:boolean}`. Respons run dengan hasil sintetis. Payload identik aman diulang. Gunakan `simulateUploadFailure:true` untuk satu respons `503` pada unggahan valid pertama. |
| `GET /runs/{id}/fixture/report` | Template berlabel nonresmi dengan baris dari skenario. Ambil bytes file dan header `X-Bug-Hunt-Sha256`. |
| `PUT /runs/{id}/fixture/report` | Multipart `{file,sha256,resultVersion:"1"}`. Respons `200 {artifact,replay}`. Gunakan bytes dan SHA semula untuk retry. |
| `GET /runs/{id}/report.xlsx` | Unduhan final `Bug Report.xlsx` setelah `ready`. Sebelum siap dan untuk akun lain, respons `404`. |

Field payload lengkap mengikuti skema Zod. Error dikembalikan sebagai `{error:{code,message,requestId?,fields?}}`. Pesan nol bug dari `result.summaryMessage` dipakai untuk ringkasan akhir saat `ready`, setelah workbook nol baris bug diterima. Pertahankan objek `File` di UI saat upload gagal. Kegagalan simpan mempertahankan hasil sehingga konsumen cukup mengulang unggahan. Jangan mengulang skenario untuk memperbaiki unggahan.

`/fixture/result` dan `/fixture/report` adalah tindakan fixture melalui sesi pemilik. Jalur mesin `/agent/bug-hunts/*`, signature callback, capability upload, registry target nyata, penyimpanan persisten, RLS dan versi laporan resmi masih memerlukan kontrak integrasi. Template ini hanya menerima struktur fixture yang dihasilkan API dan konten laporan yang cocok dengan hasil sintetis.
