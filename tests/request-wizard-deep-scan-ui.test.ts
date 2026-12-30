import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HttpError } from "../src/components/api-client";
import { shouldFallbackScan } from "../src/components/request-scope";

test("fallback /discovery hanya untuk endpoint baru yang hilang/rusak, bukan error draf/domain", () => {
  assert.equal(shouldFallbackScan(new HttpError(404, "DRAFT_NOT_FOUND", "Draf tidak ada")), false);
  assert.equal(shouldFallbackScan(new HttpError(409, "DRAFT_LOCKED", "Draf terkunci")), false);
  assert.equal(shouldFallbackScan(new HttpError(409, "REVISION_CONFLICT", "Revisi beda")), false);
  assert.equal(shouldFallbackScan(new HttpError(422, "SCAN_TARGET", "URL belum valid")), false);
  assert.equal(shouldFallbackScan(new HttpError(429, "SCAN_BUSY", "Sibuk")), false);
  assert.equal(shouldFallbackScan(new HttpError(400, "INVALID_REQUEST", "Body salah")), false);

  assert.equal(shouldFallbackScan(new HttpError(404, "ROUTE_NOT_FOUND", "Tidak ada route")), true);
  assert.equal(shouldFallbackScan(new HttpError(405, "METHOD_NOT_ALLOWED", "Metode salah")), true);
  assert.equal(shouldFallbackScan(new HttpError(503, "SCAN_UNAVAILABLE", "Worker mati")), true);
  assert.equal(shouldFallbackScan(new HttpError(500, "HTTP_ERROR", "Rusak")), true);
  assert.equal(shouldFallbackScan(new TypeError("Failed to fetch")), true);
});

test("scan Generate Test Case: auto-save, loop begin/poll/resume/finish/cancel, panel, fallback, dan cancel best-effort", () => {
  const source = readFileSync(new URL("../src/components/request-wizard.tsx", import.meta.url), "utf8");
  // Auto-save sebelum begin; gagal simpan tidak memulai scan.
  assert.match(source, /const saved = await saveDraft\(buildDraftData\(\), true\);/);
  assert.match(source, /Draf belum dapat disimpan\. Perbaiki isian atau muat versi server terbaru sebelum memindai\./);
  assert.match(source, /if \(!saved\)/);
  // Endpoint baru dan job scanId + revision.
  assert.match(source, /`\/drafts\/\$\{encodeURIComponent\(draftId\)\}\/scans`/);
  assert.match(source, /scanId: crypto\.randomUUID\(\)/);
  assert.match(source, /action: "begin"/);
  assert.match(source, /action: "resume", envelope: choice\.envelope/);
  assert.match(source, /action: choice\.action/);
  assert.match(source, /update\.status === "finished"/);
  assert.match(source, /update\.status === "cancelled"/);
  // Polling 700ms saat running, 20 detik saat login/manual.
  assert.match(source, /update\.status === "running" \? 700 : 20_000/);
  // Panel progres + ScanImportHint tetap tampil; tidak ada handoff Jess di Generate Test Case.
  assert.match(source, /<ScanProgressPanel[\s\S]*?update=\{progress\}[\s\S]*?origin=\{scanOrigin\}[\s\S]*?decide=\{choice => decision\.current\?\.\(choice\)\}[\s\S]*?cancel=\{cancelScan\}/);
  assert.doesNotMatch(source, /handoff=\{|onHandoff=|sealCredentialEnvelope|CredentialEnvelope/);
  assert.match(source, /<ScanImportHint href=\{bookmarkHref\} \/>/);
  // Resume error tidak pernah fallback; error fallback total memanggil /discovery lama.
  assert.match(source, /if \(choice\.action === "resume"\) \{[\s\S]*?tidak dapat dikirim karena layanan Deep Scan tidak tersedia/);
  assert.match(source, /fallbackDiscoveryScan/);
  assert.match(source, /apiRequest<\{ candidates: string\[\]; source\?: string \}>\("\/discovery"/);
  // Cancel/unmount/perubahan URL-env memakai AbortSignal.timeout(5000).
  assert.match(source, /signal: AbortSignal\.timeout\(5000\)/);
  assert.match(source, /if \(activeScanRef\.current\) cancelRequestScan\(activeScanRef\.current\);/);
  // Hasil hanya digabung setelah finished, memakai mergeScopeItems yang mempertahankan pilihan/source.
  assert.match(source, /if \(!result \|\| scanSignal\.aborted \|\| generation !== scanGeneration\.current\) return;/);
  assert.match(source, /const mergeResult = mergeScopeItems\(scopeItemsRef\.current, result\.candidates\);/);
  assert.match(source, /setScanMessage\(scanResultMessage\(result, mergeResult\.truncated\)\);/);
});

test("panel scan Bug Hunt tetap membawa props handoff dan perilaku tidak diubah", () => {
  const panel = readFileSync(new URL("../src/components/hunt-scan-progress.tsx", import.meta.url), "utf8");
  assert.match(panel, /export type ScanPanelUpdate = Pick<ScanUpdate, "stats" \| "status" \| "reason" \| "publicKey">/);
  assert.match(panel, /update: ScanPanelUpdate \| null/);
  // Progres, login, manual, aksi finish/cancel, dan hover batal tetap seperti sebelumnya.
  assert.match(panel, /Login dan Lanjutkan Scan/);
  assert.match(panel, /Batalkan Scan/);
  assert.match(panel, /has-\[\.scan-cancel:hover\]:border-danger-border/);
  assert.match(panel, /handoff=\{handoff\} onHandoff=\{onHandoff\}/);
  assert.match(panel, /onHandoff\?\.\(handoffEnvelope\)/);
});
