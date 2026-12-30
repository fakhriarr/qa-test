import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  addManualScopeItem, draftScopeItems, editScopeItem, MAX_SCOPE_MESSAGE, MAX_SCOPE_URLS, mergeScopeItems,
  resolveManualScopeUrl, scopeResetPending, selectedScopeUrls, toggleScopeItem, type ScopeItem,
} from "../src/components/request-scope";

const target = "https://shop.example/";
const item = (url: string, selected = true, source: ScopeItem["source"] = "scan"): ScopeItem => ({ url, selected, source });

test("hasil scan bergabung ke satu daftar tanpa duplikasi dan mempertahankan pilihan/manual", () => {
  const initial = [item("https://shop.example/cart", false, "manual"), item("https://shop.example/", true, "scan")];
  const merged = mergeScopeItems(initial, [
    "https://shop.example/cart", // already manual: one row, re-labelled Scan
    "https://shop.example/cart#total", // distinct anchor
    "https://shop.example/", // existing
  ]);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0], { url: "https://shop.example/cart", selected: false, source: "scan" });
  assert.equal(merged.filter(entry => entry.url === "https://shop.example/").length, 1);
  assert.ok(merged.some(entry => entry.url.endsWith("#total") && !entry.selected));
  // Scan ulang tidak menggandakan baris.
  assert.equal(mergeScopeItems(merged, ["https://shop.example/cart#total"]).length, 3);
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
