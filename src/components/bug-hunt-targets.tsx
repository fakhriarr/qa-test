"use client";

import { useState, type FormEvent } from "react";
import type { Target, TargetKind } from "@/components/bug-hunt-client";
import { httpsUrl, MAX_TARGETS } from "@/components/bug-hunt-scope";

export const kindLabel: Record<TargetKind, string> = {
  page: "Halaman",
  anchor: "Anchor",
  section: "Section",
  popup_trigger: "Pemicu popup",
};

export default function BugHuntTargets({ targets, startUrl, onChange }: {
  targets: Target[];
  startUrl: string;
  onChange: (targets: Target[]) => void;
}) {
  const pages = targets.filter(item => item.kind === "page");
  const [kind, setKind] = useState<TargetKind>("page");
  const [parentId, setParentId] = useState("");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [locator, setLocator] = useState("");
  const [manualError, setManualError] = useState("");

  function toggle(target: Target, selected: boolean) {
    onChange(targets.map(item => {
      if (item.id === target.id || (!selected && item.parentId === target.id) || (selected && item.id === target.parentId)) {
        return { ...item, selected };
      }
      return item;
    }));
  }

  function remove(target: Target) {
    onChange(targets.filter(item => item.id !== target.id && item.parentId !== target.id));
    if (parentId === target.id) setParentId("");
  }

  function addTarget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const scope = httpsUrl(startUrl);
    const parent = pages.find(page => page.id === parentId);
    const targetUrl = url.trim() || (kind === "page" ? "" : parent?.url ?? "");
    const parsed = httpsUrl(targetUrl);
    if (!scope) return setManualError("Isi URL awal HTTPS sebelum menambahkan target.");
    if (!label.trim() || (kind !== "page" && !parent)) return setManualError("Isi nama target dan pilih halaman induk jika diperlukan.");
    if (!parsed || targetUrl.length > 2048 || scope.origin !== parsed.origin) {
      return setManualError("Gunakan URL HTTPS dengan origin yang sama seperti URL awal. Izin untuk path diperiksa saat menyimpan cakupan.");
    }
    if (targets.length >= MAX_TARGETS) return setManualError("Cakupan maksimal 100 target.");
    const target: Target = {
      id: crypto.randomUUID(), kind, parentId: kind === "page" ? null : parentId,
      label: label.trim(), url: targetUrl, locator: kind === "page" ? null : locator.trim() || null,
      source: "manual", selected: true,
    };
    const updated = targets.map(item => item.id === target.parentId ? { ...item, selected: true } : item);
    onChange([...updated, target]);
    setLabel("");
    setUrl("");
    setLocator("");
    setManualError("");
  }

  function targetRow(target: Target) {
    return (
      <div className="flex items-start justify-between gap-2 py-2">
        <label className="flex min-w-0 flex-1 items-start gap-2 py-2">
          <input type="checkbox" className="mt-1 shrink-0 accent-brand" checked={target.selected}
            onChange={event => toggle(target, event.target.checked)} />
          <span className="min-w-0 text-sm">
            <strong className="block [overflow-wrap:anywhere]">{target.label}</strong>
            <small className="block text-muted">{kindLabel[target.kind]} · {target.source === "scan" ? "Scan" : "Manual"}</small>
            <small className="block text-muted [overflow-wrap:anywhere]">{target.url}</small>
          </span>
        </label>
        <button type="button" className="button button-quiet button-sm min-h-[44px]" aria-label={`Hapus ${target.label}`}
          onClick={() => remove(target)}>Hapus</button>
      </div>
    );
  }

  return (
    <>
      {pages.length > 0 ? (
        <ul className="m-0 divide-y divide-border border-y border-border p-0">
          {pages.map(page => (
            <li key={page.id} className="list-none">
              {targetRow(page)}
              <ul className="mb-2 ml-3 border-l border-border py-0 pl-3 sm:ml-6">
                {targets.filter(item => item.parentId === page.id).map(item => (
                  <li key={item.id} className="list-none">{targetRow(item)}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      ) : <p className="empty-inline-box text-sm text-muted">Belum ada target. Pindai URL awal atau tambahkan halaman secara manual.</p>}

      <details className="mt-5">
        <summary className="w-fit cursor-pointer py-2 font-semibold text-brand">Tambah target manual</summary>
        <form className="mt-3 space-y-3" onSubmit={addTarget}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">Jenis target
              <select className="input select mt-1" value={kind} onChange={event => setKind(event.target.value as TargetKind)}>
                {Object.entries(kindLabel).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
              </select>
            </label>
            <label className="text-sm">Nama target
              <input className="input mt-1" value={label} maxLength={200} required onChange={event => setLabel(event.target.value)} />
            </label>
          </div>
          {kind !== "page" && (
            <label className="block text-sm">Halaman induk
              <select className="input select mt-1" value={parentId} required onChange={event => setParentId(event.target.value)}>
                <option value="">Pilih halaman</option>
                {pages.map(page => <option key={page.id} value={page.id}>{page.label}</option>)}
              </select>
              {pages.length === 0 && <small className="text-muted">Tambahkan halaman terlebih dahulu.</small>}
            </label>
          )}
          <label className="block text-sm">{kind === "page" ? "URL target" : "URL target (opsional, mengikuti halaman induk)"}
            <input className="input mt-1" type="url" maxLength={2048} required={kind === "page"} value={url}
              onChange={event => setUrl(event.target.value)} />
          </label>
          {kind !== "page" && <label className="block text-sm">Petunjuk letak target (opsional)
            <input className="input mt-1" maxLength={500} value={locator} onChange={event => setLocator(event.target.value)} />
          </label>}
          {manualError && <p className="banner banner-error" role="alert">{manualError}</p>}
          <button type="submit" className="button button-quiet" disabled={targets.length >= MAX_TARGETS}>Tambahkan target</button>
        </form>
      </details>
    </>
  );
}
