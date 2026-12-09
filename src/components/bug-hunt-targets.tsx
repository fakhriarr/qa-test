"use client";

import { useState, type FormEvent } from "react";
import type { Target, TargetKind } from "@/components/bug-hunt-client";
import { httpsUrl, MAX_TARGETS } from "@/components/bug-hunt-scope";
import { IconPlus } from "@/components/icons";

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
  const selectedCount = targets.filter(item => item.selected).length;
  const [showManualForm, setShowManualForm] = useState(false);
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

  function targetRow(target: Target, isChild = false) {
    return (
      <div className={`flex items-start justify-between gap-[10px] ${isChild ? "py-[8px]" : "py-[10px]"}`}>
        <label className="flex min-w-0 flex-1 items-start gap-[10px] cursor-pointer">
          <input
            type="checkbox"
            className="mt-[3px] h-[16px] w-[16px] shrink-0 accent-brand"
            checked={target.selected}
            onChange={event => toggle(target, event.target.checked)}
          />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-[6px]">
              <strong className="text-[0.86rem] font-semibold text-ink [overflow-wrap:anywhere]">{target.label}</strong>
              <span className="tag">{kindLabel[target.kind]}</span>
              <span className="text-[0.74rem] text-muted">{target.source === "scan" ? "Scan" : "Manual"}</span>
            </span>
            <span className="mono mt-[2px] block text-[0.78rem] text-muted [overflow-wrap:anywhere]">{target.url}</span>
            {target.locator && (
              <span className="mt-[2px] block text-[0.75rem] text-muted [overflow-wrap:anywhere]">Letak: {target.locator}</span>
            )}
          </span>
        </label>
        <button
          type="button"
          className="button button-quiet button-sm shrink-0"
          aria-label={`Hapus ${target.label}`}
          onClick={() => remove(target)}
        >
          Hapus
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-[18px]">
      <div className="field mb-0">
        <div className="field-label-row">
          <span className="field-label">Daftar target ({selectedCount} dipilih dari {targets.length})</span>
          <span className="text-[0.75rem] text-muted tabular-nums">Maks. {MAX_TARGETS} target</span>
        </div>

        {pages.length > 0 ? (
          <ul className="m-0 list-none divide-y divide-border rounded-[12px] border border-border bg-surface p-0">
            {pages.map(page => {
              const children = targets.filter(item => item.parentId === page.id);
              return (
                <li key={page.id} className="px-[14px]">
                  {targetRow(page)}
                  {children.length > 0 && (
                    <ul className="mb-[10px] ml-[12px] list-none border-l border-border py-0 pl-[14px] sm:ml-[24px]">
                      {children.map(item => (
                        <li key={item.id}>{targetRow(item, true)}</li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="empty-inline-box text-[0.83rem] text-muted mb-4">
            Belum ada target. Klik <strong>Scan target</strong> di atas untuk memindai halaman awal, atau tambahkan target secara manual di bawah.
          </p>
        )}
      </div>

      <div className="rounded-[12px] border border-border bg-surface-subtle p-[16px]">
        <div className="flex flex-wrap items-center justify-between gap-[10px]">
          <div>
            <strong className="block text-[0.86rem] text-ink">Tambah target manual</strong>
            <span className="block text-[0.76rem] text-muted">Tambahkan halaman, anchor, section, atau pemicu popup yang tidak tertangkap scan.</span>
          </div>
          <button
            type="button"
            className="button button-quiet button-sm"
            aria-expanded={showManualForm}
            onClick={() => setShowManualForm(current => !current)}
          >
            <IconPlus size={14} />
            <span>{showManualForm ? "Tutup form" : "Tambah manual"}</span>
          </button>
        </div>

        {showManualForm && (
          <form className="mt-[16px] border-t border-border pt-[16px]" onSubmit={addTarget}>
            <div className="two-col-fields">
              <div className="field">
                <label className="field-label" htmlFor="manual-target-kind">Jenis target</label>
                <select
                  id="manual-target-kind"
                  className="input select"
                  value={kind}
                  onChange={event => setKind(event.target.value as TargetKind)}
                >
                  {Object.entries(kindLabel).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="manual-target-label">Nama target <span className="required">*</span></label>
                <input
                  id="manual-target-label"
                  className="input"
                  value={label}
                  maxLength={200}
                  required
                  placeholder={kind === "page" ? "Contoh: Halaman Checkout" : "Contoh: Tombol Bayar"}
                  onChange={event => setLabel(event.target.value)}
                />
              </div>
            </div>

            {kind !== "page" && (
              <div className="field">
                <label className="field-label" htmlFor="manual-target-parent">Halaman induk <span className="required">*</span></label>
                <select
                  id="manual-target-parent"
                  className="input select"
                  value={parentId}
                  required
                  onChange={event => setParentId(event.target.value)}
                >
                  <option value="">Pilih halaman induk</option>
                  {pages.map(page => <option key={page.id} value={page.id}>{page.label}</option>)}
                </select>
                {pages.length === 0 && <p className="help">Tambahkan target jenis Halaman terlebih dahulu.</p>}
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="manual-target-url">
                {kind === "page" ? <>URL target <span className="required">*</span></> : "URL target (opsional, mengikuti halaman induk)"}
              </label>
              <input
                id="manual-target-url"
                className="input mono"
                type="url"
                inputMode="url"
                maxLength={2048}
                required={kind === "page"}
                value={url}
                placeholder={startUrl || "https://aplikasi.contoh.id/halaman"}
                onChange={event => setUrl(event.target.value)}
              />
            </div>

            {kind !== "page" && (
              <div className="field">
                <label className="field-label" htmlFor="manual-target-locator">Petunjuk letak target (opsional)</label>
                <input
                  id="manual-target-locator"
                  className="input"
                  maxLength={500}
                  value={locator}
                  placeholder="Contoh: Di pojok kanan atas header"
                  onChange={event => setLocator(event.target.value)}
                />
              </div>
            )}

            {manualError && <p className="banner banner-error mb-[14px]" role="alert">{manualError}</p>}

            <div className="flex flex-wrap items-center gap-[10px]">
              <button type="submit" className="button button-primary button-sm" disabled={targets.length >= MAX_TARGETS}>
                Tambahkan target
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
