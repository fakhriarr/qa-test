# Deep Scan untuk Generate Test Case

Endpoint dan alur scan memakai mesin Deep Scan Bug Hunt (worker `scripts/deep-scan/*`), termasuk login
interaktif. Tidak ada migrasi; draf + `revision` menjadi ikatan, kandidat tidak disimpan di server.

## Endpoint

```
POST /api/v1/drafts/{draftId}/scans
Content-Type: application/json
Body: scanCommand   // { revision, scanId, action: "begin"|"poll"|"cancel"|"finish" }
                    // atau { revision, scanId, action: "resume", envelope }
```

Respons `200`:

```json
{
  "scanId": "uuid", "revision": 7,
  "status": "running|login|manual|finished|cancelled",
  "reason": "required|invalid|expired|attempts",
  "publicKey": "<hanya saat status login>",
  "stats": { "discovered": 12, "visited": 12, "skipped": 0 },
  "reasons": ["login"],
  "source": "deep-scan|scan-import|discovery",
  "candidates": ["https://staging.example/", "https://staging.example/cart"]
}
```

- `candidates`: URL same-origin HTTPS, sah menurut `scopeUrl` (fragmen boleh, tanpa kredensial), sudah
  dikanonikkan dan di-dedupe, maksimal 100.
- `envelope` pada `resume` diteruskan apa adanya ke worker (RSA-OAEP 512 base64 untuk keypair sesi worker);
  server tidak membuka, menyimpan, atau mencatatnya.
- Setelah tiap langkah draf dibaca ulang; jika `revision` atau `targetUrl` berubah, server mengirim
  `cancel` best-effort ke worker lalu menjawab `409 REVISION_CONFLICT`.

## Urutan logika

1. Draf dibaca dari `qa_request_drafts` (RLS owner). Tidak ada → `404 DRAFT_NOT_FOUND`; sudah submit
   (`job_id` terisi) → `409 DRAFT_LOCKED`; `revision` beda → `409 REVISION_CONFLICT`; `data.targetUrl`
   belum valid → `422 SCAN_TARGET`.
2. Inventaris QA Scan Import untuk URL itu menang lebih dulu: `finished`, `source: "scan-import"`,
   `reasons: ["imported"]`.
3. Scope worker = `HMAC-SHA256(QA_DEEP_SCAN_SECRET, JSON.stringify(["qa-request-scan-v1", owner, draftId, revision, url]))`
   (namespace terpisah dari Bug Hunt).
4. Balasan worker divalidasi: `scanId`/`revision` sama, `status === "login"` ⇔ ada `publicKey`, `targets`
   hanya saat `finished`, tiap URL same-origin + `scopeUrl` + tanpa kredensial, maks. 100.
5. Jika worker mati pada `begin`/`poll`/`finish` atau flag mati: fallback ke inventaris import /
   `discoverLinks` dengan `status: "finished"`, `source: "discovery"` (atau `scan-import`), dan
   `reasons: ["fallback"]` (atau `["imported"]`). `resume` saat worker mati selalu `503 SCAN_UNAVAILABLE`,
   tanpa fallback. `cancel` saat worker mati dianggap `cancelled`.
6. Kuota scan aktif dibagi dengan Bug Hunt (`src/server/scan-quota.ts`): maks. 2 sesi per pengguna,
   TTL ±11 menit; sesi ketiga → `429 SCAN_BUSY`. Fallback tidak memakai kuota.

## Error

| Kondisi | Respons |
|---|---|
| Draf tidak ada / bukan milik user | `404 DRAFT_NOT_FOUND` |
| Draf sudah submit | `409 DRAFT_LOCKED` |
| Revision beda / draf berubah saat scan | `409 REVISION_CONFLICT` |
| URL awal belum valid | `422 SCAN_TARGET` |
| Worker penuh | `429 SCAN_BUSY` |
| Worker mati saat `resume` | `503 SCAN_UNAVAILABLE` |
| Body > 64 KiB / envelope salah | `413` / `400 INVALID_REQUEST` |

## Konfigurasi

| Env | Arti |
|---|---|
| `QA_REQUEST_SCAN_DEEP_SCAN=1` | Mengaktifkan Deep Scan untuk endpoint ini (terpisah dari `QA_BUG_HUNT_DEEP_SCAN`). Mati/kosong → fallback discovery. |
| `QA_DEEP_SCAN_URL`, `QA_DEEP_SCAN_SECRET` (dan opsional `QA_DEEP_SCAN_CF_CLIENT_*`) | Konfigurasi worker yang sama dengan Bug Hunt. |

`/api/v1/discovery` lama tetap ada untuk klien lama dan fallback.
