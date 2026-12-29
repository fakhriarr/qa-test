# Serah kredensial sekali pakai Bug Hunt (dashboard → Jess)

Dokumen ini adalah kontrak untuk consumer QA/Jess. Dashboard hanya **relay buta**: browser mengenkripsi
username/password ke public key Jess, dashboard memvalidasi bentuk dan origin tanpa membuka isi, lalu
meneruskannya di dalam dispatch webhook yang sudah ditandatangani HMAC. Tidak ada kredensial (bahkan
ciphertext) yang disimpan di database, snapshot, log, atau respons API.

Status: rilis pertama hanya untuk environment non-production. `production` ditolak `CREDENTIAL_ENV_NOT_ALLOWED`.

## 1. Konfigurasi dashboard

| Env | Arti |
|---|---|
| `QA_BUG_HUNT_CREDENTIAL_HANDOFF=1` | Mengaktifkan fitur. Nilai lain = mati (fail closed). |
| `QA_BUG_HUNT_JESS_PUBLIC_KEY` | Public key RSA-3072, format SPKI DER, base64 standar. |
| `QA_BUG_HUNT_JESS_KEY_ID` | 16 hex pertama SHA-256 dari DER SPKI. Harus sama dengan turunan kunci. |

Jika flag mati, kunci bukan RSA-3072 SPKI, atau `keyId` tidak cocok, server menganggap handoff tidak
tersedia dan menolak setiap credential dengan `409 CREDENTIAL_HANDOFF_DISABLED`. Halaman Bug Hunt
menerima `credentialHandoff: { enabled, publicKey, keyId } | null`; `null` berarti UI tidak menawarkan opsi.

Rotasi kunci: buat keypair baru, set `QA_BUG_HUNT_JESS_KEY_ID` sesuai kunci baru. Envelope dengan `keyId`
lama ditolak server; kirim ulang dari UI setelah halaman dimuat dengan konfigurasi baru.

## 2. Envelope (dibuat browser, dikirim ke dashboard)

```json
{
  "version": 1,
  "envelopeId": "3f0c0f7e-7d5a-4c2e-9a4e-2b8f0c1d9a11",
  "keyId": "9f2c1a7b4e6d8031",
  "alg": "RSA-OAEP-3072+A256GCM",
  "origin": "https://staging-bo.example.com",
  "issuedAt": "2026-12-29T08:00:00.000Z",
  "wrappedKey": "<base64, kunci AES-256 yang dibungkus RSA-OAEP SHA-256>",
  "iv": "<base64, 12 byte>",
  "ciphertext": "<base64, AES-GCM ciphertext + 16 byte tag>"
}
```

Batas: objek ≤ 8 KiB, `wrappedKey` ≤ 512 char, `iv` ≤ 24 char, `ciphertext` ≤ 4096 char. Skema strict:
field asing, `alg` lain, origin non-kanonik (http, port, userinfo, query, fragmen), atau base64 tidak valid
ditolak `400 INVALID_REQUEST` tanpa menggemakan isi.

Plaintext (hanya di dalam `ciphertext`):

```json
{ "v": 1, "origin": "https://staging-bo.example.com", "envelopeId": "3f0c...", "issuedAt": "2026-12-29T08:00:00.000Z",
  "username": "<user>", "password": "<pass>" }
```

AAD: `qa-bug-hunt-credential-v1|<origin>|<envelopeId>`.

`origin` adalah origin dari `brief.startUrl` (skema, host, tanpa path). Server membandingkannya persis
dengan origin snapshot draft; berbeda → `422 CREDENTIAL_ORIGIN_MISMATCH`.

## 3. Request dashboard

```json
POST /api/v1/bug-hunts/drafts/{draftId}/runs
{ "revision": 12, "credential": { ...envelope } }
```

```json
POST /api/v1/bug-hunts/runs/{runId}/dispatch
POST /api/v1/bug-hunts/runs/{runId}/retry
POST /api/v1/bug-hunts/runs/{runId}/reconcile
{ "credential": { ...envelope } }
```

Body lama `{ "revision": 12 }` dan `{}` tetap valid. `start` yang di-replay dengan idempotency key sama
tidak membuat dispatch baru, sehingga credential diabaikan (tidak dikirim dua kali).

## 4. Payload dispatch (diterima Jess)

`data.schemaVersion` tetap `2`. Field baru bersifat aditif dan hanya ada bila user mengirim credential:

```json
"credentials": {
  "version": 1, "envelopeId": "...", "keyId": "...", "alg": "RSA-OAEP-3072+A256GCM",
  "origin": "https://staging-bo.example.com", "issuedAt": "...",
  "expiresAt": "<waktu dispatch + 30 menit>", "oneTime": true,
  "wrappedKey": "...", "iv": "...", "ciphertext": "..."
}
```

Field lain (`runId`, `snapshotId`, `startUrl`, `environment`, `focus`, `prohibitions`, `instructions`,
`targets`, `policy`, `reportTemplate`, `callback`, `reportUpload`) tidak berubah. Tanda tangan HMAC
`x-openbot-signature` mencakup seluruh body, termasuk `credentials`. Batas payload 64 KiB tetap.

Parser lama yang ketat terhadap field tak dikenal harus menambahkan `credentials` (opsional); schema
callback dan upload **tidak** berubah.

## 5. Kewajiban consumer (Jess)

1. Verifikasi HMAC webhook seperti biasa.
2. Baca `data.credentials` bila ada. Jangan cetak ke chat, log, report, atau screenshot.
3. Tolak bila `oneTime !== true`, `now > expiresAt`, `now - issuedAt > 60 menit`, `origin` tidak sama
   dengan `origin(data.startUrl)` dan `policy.sameOrigin`, atau `envelopeId` sudah pernah dipakai untuk run
   ini (marker lokal tanpa secret; dedupe juga dengan `x-openbot-delivery-id`).
4. Dekripsi:
   - unwrap `wrappedKey` dengan RSA-OAEP SHA-256 memakai private key Jess;
   - AES-256-GCM dengan AAD `qa-bug-hunt-credential-v1|<origin>|<envelopeId>`;
   - cocokkan `origin`, `envelopeId`, dan `issuedAt` di plaintext dengan field clear; jika beda, tolak.
5. Buka `startUrl`, pastikan form login **same-origin**. Jika action/redirect ke origin lain (SSO), jangan
   isi; batalkan dan laporkan `CREDENTIAL_ORIGIN_MISMATCH`.
6. Isi username/password lewat consumer lokal (Node/Playwright). Satu percobaan login saja, tanpa retry
   otomatis (hindari lockout).
7. Hapus envelope dan plaintext dari memori/file segera setelah percobaan; tutup browser context. Jangan
   mengambil screenshot saat field login terlihat.
8. Callback hanya membawa kode: `CREDENTIAL_INVALID`, `CREDENTIAL_EXPIRED`, `CREDENTIAL_ORIGIN_MISMATCH`,
   `CREDENTIAL_REPLAY`, atau sukses biasa. Skema callback tidak berubah.

## 6. Kode error dashboard

| HTTP | Kode | Arti |
|---|---|---|
| 409 | `CREDENTIAL_HANDOFF_DISABLED` | Fitur mati, kunci tidak valid, atau mode fixture. |
| 422 | `CREDENTIAL_KEY_MISMATCH` | `keyId` bukan kunci aktif. |
| 422 | `CREDENTIAL_ORIGIN_MISMATCH` | Origin envelope ≠ origin `startUrl` snapshot. |
| 422 | `CREDENTIAL_ENV_NOT_ALLOWED` | `environmentId` production (belum diizinkan). |
| 422 | `CREDENTIAL_EXPIRED` | `issuedAt` lebih dari 60 menit lalu atau di masa depan > 5 menit. |
| 400 | `INVALID_REQUEST` | Bentuk envelope/body tidak sesuai skema (pesan hanya path, tanpa isi). |

Semua pesan error tetap; tidak ada nilai envelope, username, password, atau ciphertext di respons.

## 7. Yang tidak berubah dan risiko sisa

- Tidak ada migrasi atau kolom baru; snapshot, run, dispatch attempt, callback, dan report tetap sama.
- Ciphertext tetap ada di riwayat webhook OpenBot (transcript agent); private key Jess satu-satunya pembuka.
- Server dashboard yang compromised atau XSS pada halaman bisa membaca input sebelum enkripsi; desain ini
  melindungi dari penyimpanan/log, bukan dari server yang jahat.
- Satu percobaan per envelope; typo menghabiskan envelope dan user harus mengirim handoff baru.
- SSO/MFA tidak didukung pada v1.
