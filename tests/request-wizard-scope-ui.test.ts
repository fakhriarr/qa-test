import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  addManualScopeItem, draftScopeItems, editScopeItem, MAX_SCOPE_ITEMS, MAX_SCOPE_MESSAGE, MAX_SCOPE_URLS,
  mergeScopeItems, resolveManualScopeUrl, scanResultMessage, scopeResetPending, selectedScopeUrls, toggleScopeItem,
  type ScopeItem,
} from "../src/components/request-scope";

const target = "https://shop.example/";
const item = (url: string, selected = true, source: ScopeItem["source"] = "scan"): ScopeItem => ({ url, selected, source });

test("hasil scan bergabung ke satu daftar tanpa duplikasi dan mempertahankan pilihan/manual", () => {
  const initial = [item("https://shop.example/cart", false, "manual"), item("https://shop.example/", true, "saved")];
  const merged = mergeScopeItems(initial, [
    "https://shop.example/cart", // already manual: one row, stays Manual and unchecked
    "https://shop.example/cart#total", // distinct anchor: new unselected scan row
    "https://shop.example/", // existing: stays saved and checked
  ]);
  assert.equal(merged.items.length, 3);
  assert.equal(merged.added, 1);
  assert.equal(merged.truncated, 0);
  assert.deepEqual(merged.items[0], { url: "https://shop.example/cart", selected: false, source: "manual" });
  assert.deepEqual(merged.items[1], { url: "https://shop.example/", selected: true, source: "saved" });
  assert.deepEqual(merged.items[2], { url: "https://shop.example/cart#total", selected: false, source: "scan" });
  assert.equal(merged.items.filter(entry => entry.url === "https://shop.example/").length, 1);
  // Scan ulang tidak menggandakan baris dan mempertahankan pilihan/sumber.
  const again = mergeScopeItems(merged.items, ["https://shop.example/cart#total", "https://shop.example/cart"]);
  assert.equal(again.items.length, 3);
  assert.equal(again.added, 0);
  assert.deepEqual(again.items, merged.items);
});

test("scan ulang mempertahankan baris yang tidak muncul lagi dan membatasi total daftar", () => {
  const initial = [item("https://shop.example/lama", true, "manual"), item("https://shop.example/pilihan", true, "scan")];
  const merged = mergeScopeItems(initial, ["https://shop.example/baru"]);
  assert.equal(merged.items.length, 3);
  assert.ok(merged.items.some(entry => entry.url.endsWith("/lama") && entry.selected && entry.source === "manual"));
  assert.ok(merged.items.some(entry => entry.url.endsWith("/pilihan") && entry.selected));
  assert.deepEqual(merged.items.at(-1), { url: "https://shop.example/baru", selected: false, source: "scan" });

  const full = Array.from({ length: MAX_SCOPE_ITEMS }, (_, index) => item(`https://shop.example/x${index}`, false));
  const capped = mergeScopeItems(full, ["https://shop.example/lebih-1", "https://shop.example/lebih-2"]);
  assert.equal(capped.items.length, MAX_SCOPE_ITEMS);
  assert.equal(capped.added, 0);
  assert.equal(capped.truncated, 2);
});

test("pesan hasil scan membedakan Deep Scan, scan-import, dan fallback discovery", () => {
  const stats = { discovered: 2, visited: 2, skipped: 0 };
  const deep = scanResultMessage({ source: "deep-scan", candidates: ["https://shop.example/a", "https://shop.example/b"], reasons: [] });
  assert.match(deep, /^2 URL dari Deep Scan \(crawl multi-halaman\)\./);
  const imported = scanResultMessage({ source: "scan-import", candidates: ["https://shop.example/a"], reasons: ["imported"] });
  assert.match(imported, /^1 URL dari inventaris browser \(scan import\)\./);
  const fallback = scanResultMessage({ source: "discovery", candidates: ["https://shop.example/a"], reasons: ["fallback"] });
  assert.match(fallback, /^Deep Scan tidak tersedia; 1 tautan dari HTML awal\./);
  assert.doesNotMatch(fallback, /crawl multi-halaman/);
  assert.doesNotMatch(fallback, /Worker Deep Scan tidak dapat dihubungi/);
  const emptyFallback = scanResultMessage({ source: "discovery", candidates: [], reasons: ["fallback"] });
  assert.match(emptyFallback, /^Deep Scan tidak tersedia; tidak ada tautan publik ditemukan/);
  const noted = scanResultMessage({ source: "deep-scan", candidates: ["https://shop.example/a"], reasons: ["pages"] }, 3);
  assert.match(noted, /Batas jumlah halaman tercapai\./);
  assert.match(noted, /Sebanyak 3 kandidat tidak ditambahkan/);
  assert.equal(stats.visited, 2);
});

test("centang/lepas mempertahankan baris; batas 12 hanya untuk URL terpilih", () => {
  const twelve = Array.from({ length: MAX_SCOPE_URLS }, (_, index) => item(`https://shop.example/p${index}`));
  twelve.push(item("https://shop.example/extra", false));
  const blocked = toggleScopeItem(twelve, MAX_SCOPE_URLS);
  assert.equal(blocked.error, MAX_SCOPE_MESSAGE);
  assert.equal(blocked.items, twelve);

  const released = toggleScopeItem(twelve, 0);
  assert.equal(released.error, null);
  assert.equal(released.items.length, MAX_SCOPE_URLS + 1, "melepas centang tidak menghapus URL");
  assert.equal(released.items[0].selected, false);
  assert.equal(selectedScopeUrls(released.items).length, MAX_SCOPE_URLS - 1);

  const selected = toggleScopeItem(released.items, MAX_SCOPE_URLS);
  assert.equal(selected.error, null);
  assert.equal(selected.items.at(-1)!.selected, true);
  assert.equal(selectedScopeUrls(selected.items).length, MAX_SCOPE_URLS);
});

test("tambah manual mendukung URL lengkap, fragmen, Enter-friendly, langsung tercentang, dan anti-duplikat", () => {
  assert.equal(resolveManualScopeUrl("https://shop.example/docs#fitur", target).url, "https://shop.example/docs#fitur");
  assert.equal(resolveManualScopeUrl("#fitur", target).url, "https://shop.example/#fitur");
  assert.match(resolveManualScopeUrl("#fitur", "bukan-url").error ?? "", /URL awal yang valid/);
  assert.match(resolveManualScopeUrl("http://user:pw@shop.example/", target).error ?? "", /HTTP\(S\) lengkap/);

  const added = addManualScopeItem([item("https://shop.example/", true, "scan")], "#fitur", target);
  assert.equal(added.error, null);
  assert.deepEqual(added.items.at(-1), { url: "https://shop.example/#fitur", selected: true, source: "manual" });
  assert.equal(selectedScopeUrls(added.items).length, 2);

  const duplicate = addManualScopeItem(added.items, "https://shop.example/#fitur", target);
  assert.equal(duplicate.error, "URL ini sudah ada di daftar.");
  assert.equal(duplicate.items.length, 2);

  const unchecked = [item("https://shop.example/cart", false, "manual")];
  const rechecked = addManualScopeItem(unchecked, "https://shop.example/cart", target);
  assert.equal(rechecked.error, null);
  assert.deepEqual(rechecked.items, [{ url: "https://shop.example/cart", selected: true, source: "manual" }]);
});

test("edit URL memvalidasi skema dan duplikat tanpa menghapus baris", () => {
  const items = [item("https://shop.example/a"), item("https://shop.example/b")];
  const changed = editScopeItem(items, 0, "https://shop.example/a#fitur");
  assert.equal(changed.error, null);
  assert.equal(changed.items[0].url, "https://shop.example/a#fitur");
  assert.equal(changed.items.length, 2);
  assert.equal(editScopeItem(items, 0, "https://shop.example/b").error, "URL ini sudah ada di daftar.");
  assert.match(editScopeItem(items, 0, "bukan-url").error ?? "", /HTTP\(S\) lengkap/);
  assert.equal(editScopeItem(items, 0, "bukan-url").items, items);
});

test("draf lama memakai label netral Tersimpan; konfirmasi reset hanya saat cakupan ada dan konteks berubah", () => {
  assert.deepEqual(draftScopeItems(["https://shop.example/a"]), [{ url: "https://shop.example/a", selected: true, source: "saved" }]);
  assert.deepEqual(draftScopeItems(undefined), []);

  const context = { targetUrl: target, environment: "staging" };
  assert.equal(scopeResetPending(false, context, { targetUrl: "https://other.example/", environment: "production" }), false);
  assert.equal(scopeResetPending(true, null, { targetUrl: target, environment: "staging" }), false);
  assert.equal(scopeResetPending(true, context, { targetUrl: target, environment: "staging" }), false);
  assert.equal(scopeResetPending(true, context, { targetUrl: "https://other.example/", environment: "staging" }), true);
  assert.equal(scopeResetPending(true, context, { targetUrl: target, environment: "production" }), true);
  assert.equal(scopeResetPending(true, context, { targetUrl: ` ${target} `, environment: "staging" }), false);
});

test("UI Step 1-2 memakai header, label, dan daftar URL sesuai acuan Bug Hunt", () => {
  const source = readFileSync(new URL("../src/components/request-wizard.tsx", import.meta.url), "utf8");
  assert.match(source, /<span className="text-\[12px\] font-medium text-muted tabular-nums">Langkah \{step \+ 1\} dari \{stepList\.length\}<\/span>/);
  assert.match(source, /URL awal/);
  assert.doesNotMatch(source, /URL target/);
  assert.match(source, /grid-cols-1 md:grid-cols-\[minmax\(0,1fr\)_14rem\]/);
  assert.match(source, /Daftar URL \(\{scopeUrls\.length\} dipilih dari \{scopeItems\.length\}\)/);
  assert.match(source, /Maks\. \{MAX_SCOPE_URLS\} URL/);
  assert.match(source, /Tambah manual/);
  assert.match(source, />Edit</);
  assert.match(source, />Hapus</);
  assert.match(source, /Setujui reset cakupan/);
  assert.match(source, /Batalkan perubahan/);
  assert.match(source, /aria-expanded=\{showAccess\}/);
  assert.match(source, /Kebutuhan akses/);
  assert.match(source, /aria-expanded=\{showManual\}/);
  assert.match(source, /scopeSourceLabel\[item\.source\]/);
  assert.match(source, /selectedScopeUrls\(scopeItems\)/);
  // Copy lama gabungan kandidat/terpilih tidak lagi dipakai.
  assert.doesNotMatch(source, /Kandidat dari pemindaian|URL cakupan terpilih/);
  assert.match(source, /"Memindai…" : "Scan target"/);
});
