# Kontrak Backend QA Dashboard PRD v1.0

Semua path diawali `/api/v1`. Endpoint pengguna memakai sesi dashboard dan akun internal aktif. Mutasi browser memakai `Origin` yang sama dengan origin dashboard. API memakai respons JSON tanpa cache, kecuali unduhan yang berisi byte file. Error berbentuk `{"error":{"code":"DRAFT_CONFLICT","message":"…","requestId":"…"}}`.

## Draf, submit, dan discovery

| Method dan path | Request | Respons dan tindakan |
|---|---|---|
| `GET /drafts` | — | `200 {"drafts":[…]}`, hingga 100 draf belum disubmit, terbaru dulu |
| `POST /drafts` | Header `Idempotency-Key` UUID v4 dan objek data draf langsung. `{}` valid. | `201 {"draft":…}`. Replay sebelum draf berubah `200`. Gunakan key baru untuk draf baru. |
| `GET /drafts/{draftId}` | — | `200 {"draft":…}`, termasuk `jobId` setelah submit |
| `PUT /drafts/{draftId}` | `{"revision":1,"data":{…}}` | `200 {"draft":…}`. Mengganti seluruh data draf dan mengembalikan revisi berikutnya. |
| `POST /drafts/{draftId}/submit` | `{"revision":2}` | `200 {"job":…}`. Membekukan draf dan membuat job `not_sent` beserta itemnya dalam satu transaksi. Replay revisi yang sama mengembalikan job yang sama. |
| `POST /discovery` | `{"targetUrl":"https://shop.example/"}` | `200 {"candidates":[…]}`. `422 DISCOVERY_TARGET_DENIED` atau `DISCOVERY_UNAVAILABLE` berarti lanjut dengan URL manual. |
| `POST /jobs/{jobId}/dispatch` | `{}` | `202 {"job":…}`. Panggil setelah submit saat pengguna menekan **Kirim ke QA**. Jika job sudah dibuat tetapi langkah kirim gagal, muat status job. |
| `POST /jobs/{jobId}/retry`, `/reconcile` | `{}` | `202 {"job":…}`. Pakai aturan lease, rekonsiliasi, dan retry lama. Eksekusi dan ID item tetap. |
| `GET /jobs`, `GET /jobs/{jobId}` | — | Respons job lama tetap kompatibel. Ambil detail permintaan dan progres dari endpoint deliverables. |

Contoh draf parsial sintetis:

```json
{
  "draftId": "c19597fd-1f36-4e6d-a64f-6af6dfb79a69",
  "revision": 1,
  "jobId": null,
  "updatedAt": "2026-11-26T02:00:00Z",
  "data": { "targetUrl": "https:", "environment": "staging" }
}
```

Contoh data lengkap sebelum submit:

```json
{
  "targetUrl": "https://shop.example/",
  "environment": "staging",
  "accessRequiresLogin": true,
  "accessNotes": "Minta akun uji lewat kanal internal.",
  "scopeUrls": ["https://shop.example/cart"],
  "acceptanceCriteria": ["Keranjang kosong menampilkan pesan yang jelas."],
  "suggestions": "Periksa tampilan kosong.",
  "prohibitions": "Jangan melakukan transaksi.",
  "deliverables": ["test_plan", "test_case", "automation_script"]
}
```

| Field | Validasi saat submit |
|---|---|
| `targetUrl` | URL HTTP(S) absolut (`requestUrl`), maksimal 2.048 karakter, tanpa userinfo atau fragmen |
| `environment` | `development`, `staging`, `production`, atau `other` |
| `accessRequiresLogin` | Boolean opsional. Default submit dan resume jika absen adalah `false`. |
| `accessNotes` | Teks nonrahasia opsional, maksimum 1.000 karakter. Default submit dan resume jika absen adalah `""`. |
| `scopeUrls` | 1–12 URL HTTP(S) unik setelah normalisasi (`scopeUrl`), maksimal 2.048 karakter, tanpa userinfo, dan mendukung fragmen/anchor non-kosong (misalnya `https://shop.example/#fitur` atau `https://shop.example/docs#fitur`; fragmen kosong `#` ditolak). Manual dan discovery memakai field serta skema `scopeUrl` yang sama. |
| `acceptanceCriteria` | 1–10 teks, masing-masing 1–500 karakter setelah pemangkasan spasi |
| `suggestions`, `prohibitions` | Opsional, masing-masing maksimal 2.000 karakter dan default string kosong |
| `deliverables` | 1–7 jenis unik dari katalog |

Draf menerima isian parsial, termasuk URL yang belum selesai diketik. Field di luar skema ditolak, termasuk password dan token. Isi `accessNotes` hanya dengan instruksi proses, misalnya “Minta akun uji lewat kanal internal”. API menolak pola umum kredensial, tetapi teks bebas tetap harus bebas rahasia. Kirim kedua field di objek POST draf, atau di `data` pada PUT. Baca ulang dari `draft.data` saat resume dan `request` saat detail. Keduanya diteruskan pada `data.request` saat dispatch; indikator akses tidak mengubah discovery publik. Batas body JSON 64 KiB berlaku untuk request ini. `400 INVALID_REQUEST` berarti bentuk atau isi belum sah. `404 DRAFT_NOT_FOUND` juga berlaku untuk draf milik akun lain. `409 DRAFT_CONFLICT` berarti data berubah atau draf sudah disubmit. Pertahankan isian lokal dan muat revisi server sebelum mencoba menyimpan lagi.

Discovery hanya mengambil satu dokumen HTML publik HTTPS pada port standar, tanpa query atau fragmen pada URL awal (`targetUrl`), tanpa mengikuti redirect, tanpa sesi target, dan tanpa membuka tautan hasil. DNS IPv4 dipastikan publik dan alamat koneksi dipatok. Batas 4 detik, 256 KiB HTML, dan 40 kandidat satu origin. Tautan publik satu origin termasuk anchor bagian pada halaman yang sama (`href="#fitur"`) maupun halaman lain (`href="/docs#fitur"`) dipertahankan sebagai kandidat terpisah, sedangkan tautan ke halaman dasar tanpa anchor atau anchor kosong (`href="#"`) diabaikan. Filter memakai markup HTML statis dari respons awal server sehingga tidak melihat anchor/tautan yang baru dirender oleh JavaScript di browser (SPA client-side) dan dapat menyertakan tautan yang disembunyikan stylesheet eksternal. Kandidat hanya saran cakupan dan pengguna tetap bisa menambahkan URL manual (termasuk berfragmen).

## Katalog dan hasil

| ID | Label | Format |
|---|---|---|
| `test_plan` | Test Plan | Markdown |
| `test_case` | Test Case | CSV |
| `api_report` | API Report | Markdown |
| `automation_script` | Automation Script | ZIP |
| `security_report` | Security Report | Markdown |
| `performance_report` | Performance Report | Markdown |
| `bug_report` | Bug Report | Markdown |

`GET /jobs/{jobId}/deliverables` mengembalikan `{request,items,ready,total,partial}`. `request` berisi data submit dan `null` untuk job lama. Job lama menghasilkan `items: []` dan tetap menampilkan hasil JSON dari `GET /jobs/{jobId}`. Respons contoh untuk job yang masih berlangsung:

```json
{
  "request": {
    "targetUrl": "https://shop.example/",
    "environment": "staging",
    "accessRequiresLogin": false,
    "accessNotes": "",
    "scopeUrls": ["https://shop.example/cart"],
    "acceptanceCriteria": ["Keranjang kosong menampilkan pesan yang jelas."],
    "suggestions": "",
    "prohibitions": "",
    "deliverables": ["test_plan", "test_case"]
  },
  "items": [
    {
      "deliverableId": "ded1f1ed-645a-461a-8bca-784ace3843e3",
      "kind": "test_plan",
      "status": "ready",
      "fileName": "plan.md",
      "sizeBytes": 17,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "readyAt": "2026-11-26T02:05:00Z",
      "downloadUrl": "/api/v1/jobs/ce5aafff-cfac-4608-bd70-8777673dc775/deliverables/ded1f1ed-645a-461a-8bca-784ace3843e3"
    },
    {
      "deliverableId": "eb793810-61b9-44a3-a976-548fa43bff23",
      "kind": "test_case",
      "status": "pending",
      "fileName": null,
      "sizeBytes": null,
      "sha256": null,
      "readyAt": null,
      "downloadUrl": null
    }
  ],
  "ready": 1,
  "total": 2,
  "partial": false
}
```

Tampilkan unduhan saat `status: "ready"`, termasuk saat job masih berjalan. Saat eksekusi terminal, item yang belum siap dilaporkan `failed`. `partial` bernilai true untuk eksekusi terminal dengan setidaknya satu file siap dan satu file belum siap. Retry terhadap file yang sudah direservasi dapat memulihkan item sesudah callback terminal. `GET /jobs/{jobId}/deliverables/{deliverableId}` mengembalikan attachment versi aktif hanya kepada pemilik dan `404 ARTIFACT_NOT_FOUND` untuk akun lain, item yang belum siap, atau pasangan ID yang salah. Setiap item siap pada `GET /jobs/{jobId}/deliverables` juga menyertakan metadata revisi yang kompatibel mundur: `documentStatus` (`"draft"` terpisah dari status job/hasil pengujian), `activeVersionNumber`, `versionCount`, dan `versions` (urutan terbaru dulu; masing-masing memuat `versionId`, `versionNumber`, `fileName`, `sizeBytes`, `sha256`, `documentStatus`, `revisionNote`, `readyAt`, `isActive`, dan `downloadUrl` ke `GET /jobs/{jobId}/deliverables/{deliverableId}/versions/{versionId}`).

## Revisi file deliverable pada job yang sama (Migrasi 007)

Endpoint unggah awal (`PUT /callbacks/qa/{jobId}/executions/{executionId}/deliverables/{deliverableId}`) dan callback JSON (`POST /callbacks/qa`) tetap ketat dan tidak dilonggarkan. Untuk mengunggah revisi pada job yang sama (termasuk job terminal) tanpa membuat job/pengujian baru:

1. **Penerbitan izin revisi oleh pemilik (terbatas per job & item):**
   - `POST /api/v1/jobs/{jobId}/deliverables/{deliverableId}/revision-grants` dengan sesi pemilik, `Origin` dashboard, dan body JSON `{}` atau `{"ttlMinutes": 60}` (batas 5–4.320 menit, default 1.440 menit).
   - Mengembalikan `201 {"grant": {"grantId", "deliverableId", "jobId", "executionId", "kind", "uploadUrl", "uploadToken", "expiresAt", "activeVersionNumber", "documentStatusDefault": "draft"}}`.
   - Server hanya menyimpan hash SHA-256 token dan capability Storage di `qa_artifact_revision_grants` (tanpa `service_role`). Token tidak boleh dicatat ke repo atau log.
2. **Unggah revisi eksplisit oleh agent:**
   - `POST /api/v1/callbacks/qa/{jobId}/executions/{executionId}/deliverables/{deliverableId}/revisions` dengan header `Authorization: Bearer <uploadToken>` dari grant di atas dan body `multipart/form-data`.
   - Field wajib: `file` (format mengikuti katalog deliverable; misalnya `test_case` tetap hanya menerima `.csv` UTF-8 RFC 4180 dan menolak `.xlsx` dengan `415 INVALID_ARTIFACT_FORMAT`) dan `sha256` (64 hex lowercase).
   - Field opsional: `documentStatus` (hanya `"draft"`, default `"draft"`), `revisionNote` (maks. 500 karakter), dan `expectedActiveVersion` (bilangan bulat positif untuk proteksi race optimistik; ketidakcocokan mengembalikan `409 ARTIFACT_VERSION_CONFLICT`).
   - File baru disimpan pada objek Storage immutable baru (`/v/{versionId}`) dan baru diaktifkan secara atomik setelah tersimpan serta terverifikasi ukuran dan checksum-nya. Kegagalan unggah atau race tidak mengganti versi aktif. Retry file identik (baik versi aktif maupun versi lama) mengembalikan `200` dengan `replay: true` tanpa menduplikasi atau mengaktifkan ulang versi lama. Deliverable lain (seperti `bug_report`), status job, dan hasil pengujian tidak berubah.
3. **Unduhan versi aktif dan riwayat oleh pemilik:**
   - Versi aktif: `GET /api/v1/jobs/{jobId}/deliverables/{deliverableId}`.
   - Versi spesifik/riwayat (termasuk versi 1 hasil backfill): `GET /api/v1/jobs/{jobId}/deliverables/{deliverableId}/versions/{versionId}`.

## Sesi pengujian fungsional otomatis terbatas (Migrasi 008)

Sesi pengujian tersimpan terpisah (`qa_test_runs` dan `qa_test_run_cases`, owner-only via RLS) dan tertaut ke `jobId` serta `versionId` versi CSV `test_case` yang immutable tanpa mengubah job, artefak draft, versi, maupun hasil lama.

- **Mode & lingkungan tahap awal:** `mode: "limited_functional_fixture"`, `environment: "synthetic_fixture"`. Hanya menjalankan skenario fungsional pradefinisi yang ditulis dan disetujui pengembang secara in-process pada fixture sintetis proyek (`*.example.invalid`). Isi CSV hanya data referensi — tidak ada URL bebas, tidak ada eksekusi instruksi/script dari CSV, tidak ada pemindai keamanan/workflow ofensif, dan tidak ada koneksi ke target nyata.
- **Katalog skenario pradefinisi (`APPROVED_SCENARIOS`):**
  - `fixture_request_draft_validation` (lulus)
  - `fixture_scope_anchor_normalization` (lulus)
  - `fixture_csv_rfc4180_integrity` (lulus)
  - `fixture_access_notes_secret_guard` (lulus)
  - `fixture_empty_cart_assertion_sample` (simulasi `failed` deterministik pada fixture)

| Method dan path | Request | Respons dan tindakan |
|---|---|---|
| `GET /jobs/{jobId}/deliverables/{deliverableId}/versions/{versionId}/cases` | — | `200 {deliverableId, versionId, versionNumber, fileName, fileSha256, mode, environment, scenarios, cases}`. Mem-parse CSV versi immutable sebagai data referensi read-only + saran mapping skenario default. |
| `GET /jobs/{jobId}/test-runs` | — | `200 {runs, scenarios}`. Daftar hingga 50 sesi uji terbaru milik pemilik untuk job tersebut. |
| `POST /jobs/{jobId}/test-runs` | Header `Idempotency-Key` UUID v4 + `{"deliverableId", "versionId", "note"?, "selectedCases": [{"caseKey", "scenarioId"?: string \| null, "skip"?: boolean}]}` (1–200 case unik). | `201 {run, replay: false}` saat baru dibuat (`status: "created"`), `200 {run, replay: true}` pada replay identik, `409 IDEMPOTENCY_CONFLICT` jika key sama dengan payload berbeda. `scenarioId: null` diperbolehkan dan akan dicatat `blocked` saat dijalankan; `scenarioId` tak dikenal ditolak `400 INVALID_REQUEST`. |
| `GET /jobs/{jobId}/test-runs/{runId}` | — | `200 {run}` termasuk `cases[]` (`status`: `pending \| passed \| failed \| blocked \| skipped`, `expected`, `actual`, `blockReason`, `durationMs`, `startedAt`, `finishedAt`). `404 TEST_RUN_NOT_FOUND` untuk akun lain atau ID salah. |
| `POST /jobs/{jobId}/test-runs/{runId}/execute` | `{}` (aksi eksplisit pemilik; body selain `{}` ditolak `400`) | `200 {run, replay}`. Memicu `qa_execute_test_run(jobId, runId)` tanpa parameter outcome dari klien: hasil 5 skenario fixture pradefinisi dihitung secara atomik di dalam batas `SECURITY DEFINER` Postgres (tanpa `service_role`). Case tanpa mapping dicatat `blocked`, case dengan `skip: true` dicatat `skipped`. Memanggil ulang pada sesi selesai bersifat idempoten (`replay: true`). `409 TEST_RUN_IN_PROGRESS` jika lease sesi aktif masih berjalan; lease kedaluwarsa (`lease_expires_at <= now`) dipulihkan otomatis tanpa hasil ganda. |

## Menu Testing, Ekspor Hasil, & Draf Bug Report (Migrasi 009)

Migrasi `009_qa_testing_menu.sql` memperluas tabel sesi pengujian `008` secara aditif (tanpa mengubah sesi lama, job, artefak draft, maupun versi) untuk mendukung menu **Testing** dengan dua jalur sumber ke model sesi yang sama:

1. **Unggah CSV baru (`sourceKind: "uploaded_csv"`)**: CSV disimpan sebagai sumber immutable (`qa_testing_csv_sources`, maks. 512 KiB, `document_status = "draft"`, RLS owner-only).
2. **Pilih versi `Test Case` dari job yang ada (`sourceKind: "job_version"`)**: memakai versi CSV immutable dari `qa_artifact_versions` tanpa memodifikasi job/artefak.

Semua CSV diperlakukan ketat sebagai **data referensi** (bukan instruksi/script, tidak ada URL bebas atau pemindaian keamanan ofensif). Lingkungan aktif saat ini terbatas pada katalog `synthetic_fixture` (`isRealTarget: false`, 5 skenario fungsional pradefinisi).

| Method dan path | Request | Respons dan tindakan |
|---|---|---|
| `GET /testing/catalog` | — | `200 {environments, scenarios, existingSources}`. Mengembalikan daftar lingkungan terdaftar (`synthetic_fixture`), 5 skenario pradefinisi, dan daftar versi `test_case` milik pemilik yang siap dipilih. |
| `POST /testing/preview` | `multipart/form-data` (`file`) **atau** JSON `{"sourceKind": "job_version", "jobId", "deliverableId", "versionId"}` | `200 {valid, sourceKind, fileName, sizeBytes, fileSha256, headers, totalCases, mappedCount, blockedCount, errors, cases, scenarios, environments}`. Pratinjau non-mutatif dengan laporan error struktur/ID presisi (`row`, `column`, `code`, `message`: `INVALID_FILE_NAME`, `EMPTY_CSV`, `MISSING_DATA_ROWS`, `UNCLOSED_QUOTE`, `COLUMN_COUNT_MISMATCH`, `MISSING_CASE_ID`, `DUPLICATE_CASE_ID`, `TOO_MANY_CASES`). |
| `POST /testing/runs` | Header `Idempotency-Key` UUID v4 + `multipart/form-data` (`file`, opsional `note`, `environmentId`, `selectedCases` JSON) **atau** JSON `{"sourceKind": "job_version", "jobId", "deliverableId", "versionId", "environmentId"?, "note"?, "selectedCases"?}` | Satu aksi **Unggah & jalankan**: validasi CSV (`422 INVALID_CSV_STRUCTURE` dengan `details.errors[]` jika gagal), simpan CSV immutable (jika `uploaded_csv`), buat sesi idempoten, lalu langsung jalankan `qa_execute_testing_run(p_run)` di batas `SECURITY DEFINER` Postgres (tanpa outcome dari klien). Mengembalikan `201 {run, replay: false}` atau `200 {run, replay: true}` pada replay identik; `409 IDEMPOTENCY_CONFLICT` jika key sama dengan payload berbeda. |
| `GET /testing/runs` | — | `200 {runs, scenarios, environments}`. Riwayat hingga 50 sesi Testing terbaru milik pemilik (`uploaded_csv` maupun `job_version`), masing-masing memuat `exportCsvUrl` dan `sourceCsvUrl`. |
| `GET /testing/runs/{runId}` | — | `200 {run}` termasuk `cases[]` (`evidenceSummary`, `bugDraftId`, `status`, `actual`, `blockReason`, `durationMs`) dan `bugDrafts[]`. `404 TEST_RUN_NOT_FOUND` untuk akun lain atau ID salah. |
| `GET /testing/runs/{runId}/export.csv` | — | `200 text/csv; charset=utf-8` (`Content-Disposition: attachment`). Menyalin kolom CSV sumber + menambah 8 kolom hasil (`Execution Status`, `Scenario ID`, `Actual Result`, `Block Reason`, `Evidence Summary`, `Bug Draft ID`, `Duration (ms)`, `Executed At`). Seluruh sel yang diawali `=`, `+`, `-`, `@`, `\t`, `\r`, `\n` (termasuk setelah spasi awal) dinetralkan dengan prefiks `'` untuk mencegah **CSV formula injection**. |
| `GET /testing/runs/{runId}/source.csv` | — | `200 text/csv; charset=utf-8` (`Content-Disposition: attachment`). Mengunduh byte CSV sumber immutable untuk sesi tersebut (baik dari `qa_testing_csv_sources` maupun `qa_artifact_versions`). |
| `GET /testing/bug-drafts` | — | `200 {bugDrafts}`. Daftar draf Bug Report (`qa_bug_report_drafts`, `status: "draft"`, RLS owner-only) milik pemilik. |
| `GET /testing/bug-drafts/{bugDraftId}` | — | `200 {bugDraft}` termasuk `occurrenceCount`, `firstRunId`, `latestRunId`, `linkedRunIds`, `expected`, `actual`, dan `evidenceSummary`. `404 BUG_DRAFT_NOT_FOUND` untuk akun lain atau ID salah. |

### Aturan Draf Bug Report & Kontrak Integrasi Automation QA
- **Pembuatan & deduplikasi otomatis:** Draf Bug Report hanya dibuat otomatis untuk kasus berstatus `failed` yang memiliki `evidenceSummary` non-kosong. Kasus `blocked` (termasuk error runner atau skenario belum dipetakan), `passed`, dan `skipped` tidak pernah membuat draf bug. Kegagalan identik (`owner_id + scenario_id + lower(case_key) + environment`) pada sesi ulang tidak menduplikasi draf, melainkan menautkan `run_id` baru di `qa_bug_report_draft_links` dan menaikkan `occurrenceCount`.
- **Kontrak hasil terstruktur Automation QA (`automationQaStructuredResultSchema` di `src/contracts/testing.ts`):**
  - Menyiapkan kontrak `{schemaVersion: 1, runId, environmentId, results: [{caseKey, scenarioId, status, expected, actual, evidenceSummary, blockReason, runnerError, durationMs, startedAt, finishedAt}]}` dan normalisasi server `normalizeAutomationQaResults(...)`.
  - Setiap hasil yang membawa `runnerError` atau `scenarioId` di luar katalog fungsional terdaftar dipaksa menjadi `blocked` (`eligibleForBugDraft: false`). Target nyata dan katalog aplikasi Automation QA masih TBD dan belum diaktifkan pada rilis proof ini.

### Penerjemah Langkah CSV Terbatas & Eksekusi Fixture Terstruktur (Migrasi 010)
- **Penggantian ketergantungan ID sintetis:** Jalur baru menu Testing tidak lagi mengharuskan ID case sintetis (`FX-REQ-001`, dll.). `POST /testing/preview` dan `POST /testing/runs` membaca kolom langkah (`Steps`/`Test Steps`/`Action`/`Langkah`) serta `Expected Result` dari CSV sebagai **data referensi**, lalu menerjemahkannya secara deterministik menjadi rencana tindakan terstruktur (`scenarioId: "fixture_structured_steps"`, `actionPlan`) terhadap 6 halaman fixture in-process tetap proyek (`home`, `pricing`, `docs`, `download`, `cart`, `contact`).
- **4 tindakan fungsional tervalidasi:** `navigate_fixture_page`, `click_fixture_control`, `assert_page_title`, dan `assert_text_visible`. Tidak ada browser/HTTP eksternal, generated executable code, URL/selector arbitrer, workflow ofensif, maupun koneksi ke Unity/target nyata.
- **Guard pemblokiran deterministik:** Case yang merujuk URL eksternal, Unity Editor/WebGL/target nyata, uji keamanan/eksploit, atau langkah/expected ambigu otomatis ditandai `translationStatus: "blocked"` beserta `blockReason` spesifik (dan tidak membuat draf Bug Report).
- **Handoff kontrak UI (`src/contracts/testing.ts`):**
  - `TestingCsvPreviewResponse` kini menyertakan `hasRunnableCases: boolean` dan `translatedCount: number` selain `mappedCount` dan `blockedCount`. Jika `valid === true` tetapi `hasRunnableCases === false` (`mappedCount === 0`), UI sebaiknya menampilkan **"CSV valid · Belum ada case yang bisa dijalankan"** (bukan "CSV valid dan siap dijalankan").
  - Setiap item di `preview.cases[]` menyertakan `steps`, `translationStatus` (`"translated" | "mapped_legacy" | "blocked"`), `actionSummary`, `blockReason`, dan `actionPlan`.
  - Setiap item di `run.cases[]` menyertakan `actionPlan` dan `translationReason`.
  - Unduhan salinan hasil `GET /testing/runs/{runId}/export.csv` memakai nama file `<sourceBase>_tested_<shortRunId>.csv` (formula-safe), sementara `GET /testing/runs/{runId}/source.csv` tetap mengembalikan CSV sumber immutable tanpa perubahan.
- **Batasan terhadap Unity nyata:** Rilis `010` hanya menjalankan tindakan fungsional tervalidasi pada fixture in-process tetap (`synthetic_fixture`).

### Environment Tersimpan, Cek Koneksi Baca-Saja, & Runner Staging Terdaftar (Migrasi 011)

Migrasi `011_qa_testing_environments_staging.sql` menambahkan pengelolaan environment HTTPS owner-scoped (`public.qa_test_environments`, RLS owner-only, maks. 20 per pemilik), pilihan environment tersimpan (`selectedEnvironmentId`), cek koneksi baca-saja ke halaman awal yang ditetapkan konfigurasi deployment server, serta eksekusi runner baca-saja dengan lease tertutup (`public.qa_staging_run_leases`, tanpa `service_role` dan tanpa input outcome dari klien). Jalur `synthetic_fixture` tetap dipertahankan utuh. Migrasi `012` memindahkan halaman awal dan teks harapan ke baris environment (lihat bagian berikut).

| Method dan path | Request | Respons dan tindakan |
|---|---|---|
| `GET /testing/environments` | — | `200 {selectedEnvironmentId, environments}`. Mengembalikan `synthetic_fixture` + daftar environment HTTPS tersimpan milik pemilik. |
| `POST /testing/environments` | Header `Idempotency-Key` UUID v4 + `{"name": "Unity Staging", "baseUrl": "https://staging.example.org", "setDefault"?: true}` | `201 {environment, selectedEnvironmentId, environments, replay: false}` (`200` pada replay identik; `409 ENVIRONMENT_CONFLICT`, `ENVIRONMENT_LIMIT_REACHED`, atau `IDEMPOTENCY_CONFLICT`; `400 INVALID_REQUEST` untuk URL non-HTTPS, IP lokal/privat, port kustom, query, fragmen, atau kredensial). |
| `POST /testing/environments/select` | `{"environmentId": "synthetic_fixture" \| "<uuid>"}` | `200 {selectedEnvironmentId, environments}`. Menyimpan pilihan default environment pemilik untuk sesi berikutnya (`404 ENVIRONMENT_NOT_FOUND` jika UUID bukan milik akun). |
| `PATCH /testing/environments/{environmentId}` | `{"name"?, "baseUrl"?, "entryPath"?, "entryMarker"?, "routes"?}` minimal satu field | `200 {environment, selectedEnvironmentId, environments}`. Path halaman awal `"/..."`, teks harapan, nama, URL, dan peta rute tetap bisa diubah dari dashboard. Status cek direset ke `unchecked`. `409 ENVIRONMENT_CONFLICT` bila nama/URL bentrok. |
| `DELETE /testing/environments/{environmentId}` | body kosong | `200 {deletedEnvironmentId, selectedEnvironmentId, environments}`. `409 ENVIRONMENT_IN_USE` bila environment sudah direferensikan sesi/draf bug. |
| `POST /testing/environments/{environmentId}/check` | `{}` (atau body kosong) | `200 {environment, check: {environmentId, reachable, registryMatched, status, checkedPath, httpStatus, pageTitle, markerExpected, markerMatched, latencyMs, checkedAt, message}}`. **Status koneksi (`ready \| unchecked \| unregistered_target \| connection_blocked`) terpisah penuh dari hasil test case.** Browser tidak pernah melakukan request langsung ke URL input. |
| `GET /testing/catalog` | — | Diperluas kompatibel mundur menjadi `200 {selectedEnvironmentId, environments, scenarios, stagingScenarios, existingSources}`. |
| `POST /testing/preview` | `multipart/form-data` (`file`, opsional `environmentId`) **atau** JSON `{"sourceKind": "job_version", "environmentId"?, "jobId", "deliverableId", "versionId"}` | Memvalidasi CSV terhadap skenario environment terpilih (`synthetic_fixture` atau `registered_staging`) dan mengembalikan `environmentId`, `environmentKind`, `environmentName`, `registryMatched`, `connectionStatus`, serta `stagingPlan` pada setiap item `cases[]`. |
| `POST /testing/runs` | Header `Idempotency-Key` UUID v4 + `environmentId` (`"synthetic_fixture"` atau `<uuid>`) pada multipart maupun JSON | Menyimpan pilihan environment terakhir, membuat sesi idempoten (`testEnvironmentId`, `environmentName`, `environmentBaseUrl`), dan mengeksekusi runner yang sesuai. Gangguan koneksi/timeout/redirect/target belum aktif di server selalu dicatat **`blocked`** (tanpa membuat draf Bug Report palsu); hanya ketidakcocokan assertion pada halaman HTTP 200 yang terbukti (`evidenceSummary` non-kosong) yang berstatus `failed` dan membuat/mendeduplikasi draf Bug Report. |

#### Konfigurasi Deployment Server & Batas Keamanan Outbound
- **Registry target (migrasi 012):** origin, `entry_path`, `entry_marker`, dan `routes_json` disimpan per environment milik pemilik di `public.qa_test_environments`. Menambah target kedua/ketiga cukup dari dashboard dan langsung bisa dicek tanpa mengubah Vercel atau redeploy.
- **Variabel environment server (opsional):**
  - `QA_STAGING_RUNNER_SECRET`: rahasia acak minimal 32 byte khusus server. Operator menyimpan SHA-256 heksadesimal UTF-8 dari nilai persis variabel ini di `public.qa_staging_runner_credentials.secret_digest`. Runner memerlukannya untuk mengklaim eksekusi.
  - `QA_STAGING_TARGET_ORIGIN` (alias `QA_UNITY_STAGING_ORIGIN`): **allowlist tambahan opsional**. Bila kosong, semua environment valid milik pemilik dapat dicek dan dijalankan. Bila diisi, hanya origin yang sama dengan nilai ini yang diizinkan; origin lain berstatus `unregistered_target`.
  - `QA_STAGING_ENTRY_PATH`, `QA_STAGING_ENTRY_MARKER`, `QA_STAGING_ROUTES_JSON`: tidak lagi dipakai sebagai target request. Nilai per environment di database yang menang.
- **Rate limit:** cek koneksi dibatasi 10 per menit per pemilik melalui tabel tertutup `qa_environment_check_events`; melebihi batas menghasilkan `429 RATE_LIMITED`. Batas 20 environment per pemilik tetap berlaku.
- **Invarian keamanan:**
  - URL dari UI maupun isi CSV **tidak pernah** dipakai langsung sebagai tujuan request jaringan; URL request dibangun hanya dari origin + `entry_path`/`routes_json` tersimpan dan katalog rute tetap (`staging_entry_page_load`, `staging_page_navigation_title`, `staging_page_visible_text`). Path divalidasi ulang di server (`/`, tanpa `..`, query, fragmen, backslash).
  - Hanya `GET` baca-saja melalui HTTPS port standar dengan DNS IPv4 publik yang dipatok (`BlockList` menolak subnet privat/loopback/link-local/CGNAT/multicast), batas waktu 4 detik per halaman (maks. 12 detik per sesi dengan cache per rute), batas ukuran 256 KiB `text/html` UTF-8, **redirect 3xx diblokir**, tanpa crawling tautan, tanpa eksekusi JS/kode dinamis, tanpa selector bebas, dan tanpa pemindaian keamanan/eksploit/probing.

## Kontrak penerima dispatch dan pengirim file

Payload webhook lama tetap memakai `data.schemaVersion: 1`, field job lama, dan `data.callback`. Dispatch untuk permintaan baru juga memiliki `data.request` dengan `environment`, `accessRequiresLogin`, `accessNotes`, `scopeUrls`, `suggestions`, `prohibitions`, `securityPolicy: "defensive_only"`, dan `deliverables: [{deliverableId,kind,uploadUrl,uploadToken}]`. Target dan kriteria tetap ada di `data.targetUrl` dan `data.acceptanceCriteria`. Pemeriksaan keamanan hanya defensif. Callback JSON ke `POST /callbacks/qa` memakai tanda tangan, schema dan urutan lama.

Kirim satu `PUT multipart/form-data` ke `uploadUrl` dengan `Authorization: Bearer <uploadToken>`. Field yang diterima tepat satu `file` (nama dari part file) dan satu `sha256` (64 karakter hex lowercase). Ukuran berasal dari byte yang diterima dan dibandingkan dengan batas aplikasi 3 MiB per file, 3 MiB + 16 KiB untuk multipart termasuk overhead. Format diperiksa dari ekstensi dan isi UTF-8/CSV/struktur ZIP. File disajikan sebagai attachment dan ZIP tidak diekstrak oleh dashboard. Batas transport Vercel dan integrasi pengirim belum teruji.

Sukses mengembalikan `200 {"deliverable":{…},"replay":false}`. Pengiriman ulang dengan nama dan byte yang sama mengembalikan metadata yang sama. File berbeda untuk item yang sudah direservasi mengembalikan `409 ARTIFACT_CONFLICT`. Ulangi pengiriman dengan file dan nama yang sama untuk kegagalan sementara. `401 UNAUTHORIZED_CALLBACK`, `404 ARTIFACT_NOT_FOUND`, `409 ARTIFACT_EXECUTION_INACTIVE`, `400 INVALID_MULTIPART` atau `CHECKSUM_MISMATCH`, `413 BODY_TOO_LARGE`, `415 MULTIPART_REQUIRED` atau `INVALID_ARTIFACT_FORMAT`, dan `503 ARTIFACT_STORAGE_UNAVAILABLE` perlu ditangani pengirim. Batas 65.536 byte tetap berlaku untuk webhook masuk dan callback JSON lama.

## Setup dan verifikasi staging

- Gunakan migrasi 004 versi revisi ini di staging setelah 003. Migrasi sebelumnya belum dijalankan dalam penugasan ini. Aplikasi menggunakan publishable key dan sesi akun untuk RPC draf serta unduhan. Token webhook dan callback yang sudah ada tetap dipakai untuk autentikasi callback; dari material callback, server menurunkan capability Storage terpisah per job, eksekusi, dan item. Postgres menyimpan hash capability di tabel tertutup. Dashboard meneruskannya hanya ke REST/Storage Supabase melalui header internal; pengirim tetap memakai bearer token unggah dashboard. RLS mengizinkan operasi standar hanya untuk path item yang direservasi, dan menolak list, signed URL, overwrite, serta delete di bucket. Uji bahwa layanan Storage staging meneruskan header ke RLS dan mengenali nama operasi. [Sumber Storage](https://github.com/supabase/storage/blob/master/src/internal/database/postgres/scope.ts) · [Operasi RLS Storage](https://supabase.com/docs/guides/storage/schema/helper-functions#storageallow_only_operation)
- Pakai dua akun internal staging A dan B serta penerima webhook tiruan. Buat draf A, logout/login, dan cek data tersimpan. Pastikan kedua field akses kembali saat resume dan muncul dalam payload ke penerima tiruan. Coba simpan field password, serta petunjuk yang berisi pola token yang dikenali, dan pastikan API serta RPC langsung menolak. Pastikan B menerima 404 dari detail draf dan job A. Submit revisi yang sama dua kali dan konfirmasi kedua respons mengembalikan job yang sama. Kirim dua PUT draf dari revisi yang sama dan periksa hanya satu yang berhasil.
- Dispatch tiga item sintetis ke penerima tiruan. Siapkan `plan.md` berisi `# Synthetic plan`, `cases.csv` dengan baris header `id,expected` dan baris data `1,empty`, dan `script.zip` berisi satu `note.txt` tanpa script aktif. Hitung SHA-256 masing-masing sebelum unggah. Pakai callback `running` lama ketika job berjalan.
- Unggah Markdown dan pastikan A bisa mengunduh byte yang sama saat CSV dan ZIP masih pending. B harus mendapat 404 untuk URL API yang sama dan tidak dapat membaca metadata via REST atau file dari bucket via Storage API. Uji juga Storage anonim tanpa capability, penggunaan token unggah Dashboard langsung ke Storage, capability item A terhadap path item B, dan penolakan signed URL serta list.
- Ulangi Markdown serial dan paralel, lalu kirim varian byte dengan checksum sendiri. Hasil yang diharapkan adalah satu objek asli, satu baris siap, dan konflik untuk varian. Simulasikan timeout setelah objek tersimpan sebelum finalize dan ulangi byte yang sama untuk memulihkan metadata. Coba token item pada item lain, ukuran berlebih, format salah dan checksum salah.
- Unggah CSV dan ZIP, bandingkan checksum unduhan dengan fixture, lalu kirim callback terminal JSON lama. Pada eksekusi sintetis terpisah, kirim callback terminal setelah hanya satu item siap dan cek `partial: true` serta akses file pertama. Gunakan server HTML staging yang terotorisasi untuk cek satu request HTTPS, tidak ada redirect yang diikuti, dan fallback manual saat discovery gagal.
- Bukti sebelum rilis mencakup status HTTP, checksum, jumlah objek/baris, hasil akses dua akun, dan batas ukuran aktual. Jangan gunakan data produksi. Integrasi pengirim Jess perlu koordinasi dan verifikasi terpisah.
