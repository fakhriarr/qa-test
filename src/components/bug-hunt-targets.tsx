"use client";

import { useState, type FormEvent } from "react";
import { Checkbox } from "@/components/affect/checkbox";
import { Badge } from "@/components/affect/badge";
import { Button } from "@/components/affect/button";
import { Select } from "@/components/affect/select";
import { TextField } from "@/components/affect/text-field";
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
        <Checkbox
          className="flex-1"
          checked={target.selected}
          onChange={event => toggle(target, event.target.checked)}
          label={
            <span className="flex flex-wrap items-center gap-[6px]">
              <strong className="font-medium">{target.label}</strong>
              <Badge size="md">{kindLabel[target.kind]}</Badge>
              <span className="text-[11px] text-muted">{target.source === "scan" ? "Scan" : "Manual"}</span>
            </span>
          }
          description={
            <>
              <span className="mono block">{target.url}</span>
              {target.locator && <span className="mt-[2px] block">Letak: {target.locator}</span>}
            </>
          }
        />
        <Button
          type="button"
          variant="secondary" className="shrink-0"
          aria-label={`Hapus ${target.label}`}
          onClick={() => remove(target)}
        >
          Hapus
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-[18px]">
      <div className="field">
        <div className="field-label-row">
          <span className="field-label">Daftar target ({selectedCount} dipilih dari {targets.length})</span>
          <span className="text-[12px] text-muted tabular-nums">Maks. {MAX_TARGETS} target</span>
        </div>

        {pages.length > 0 ? (
          <ul className="m-0 list-none divide-y divide-border rounded-lg border border-border bg-surface p-0">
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
          <p className="empty-inline-box text-[13px] text-muted">
            Belum ada target. Klik <strong>Scan target</strong> di atas untuk memindai halaman awal, atau tambahkan target secara manual di bawah.
          </p>
        )}
      </div>

      <div className="rounded-lg border border-border bg-surface-subtle p-[16px]">
        <div className="flex flex-wrap items-center justify-between gap-[10px]">
          <div>
            <strong className="block text-[13px] text-ink">Tambah target manual</strong>
            <span className="block text-[12px] text-muted">Tambahkan halaman, anchor, section, atau pemicu popup yang tidak tertangkap scan.</span>
          </div>
          <Button
            type="button"
            variant="secondary" icon={<IconPlus size={14} />}
            aria-expanded={showManualForm}
            onClick={() => setShowManualForm(current => !current)}
          >

            {showManualForm ? "Tutup form" : "Tambah manual"}
          </Button>
        </div>

        {showManualForm && (
          <form className="mt-[16px] border-t border-border pt-[16px]" onSubmit={addTarget}>
            <div className="two-col-fields">
              <div className="field">
                <label className="field-label" htmlFor="manual-target-kind">Jenis target</label>
                <Select
                  id="manual-target-kind"
                  value={kind}
                  onChange={value => setKind(value as TargetKind)}
                  options={Object.entries(kindLabel).map(([value, name]) => ({ value: value, label: name }))}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="manual-target-label">Nama target <span className="required">*</span></label>
                <TextField
                  id="manual-target-label"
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
                <Select
                  id="manual-target-parent"
                  required
                  placeholder="Pilih halaman induk"
                  value={parentId}
                  onChange={value => setParentId(value)}
                  options={pages.map(page => ({ value: page.id, label: page.label }))}
                />
                {pages.length === 0 && <p className="help">Tambahkan target jenis Halaman terlebih dahulu.</p>}
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="manual-target-url">
                {kind === "page" ? <>URL target <span className="required">*</span></> : "URL target (opsional, mengikuti halaman induk)"}
              </label>
              <TextField
                id="manual-target-url"
                inputClassName="!font-mono"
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
                <TextField
                  id="manual-target-locator"
                  maxLength={500}
                  value={locator}
                  placeholder="Contoh: Di pojok kanan atas header"
                  onChange={event => setLocator(event.target.value)}
                />
              </div>
            )}

            {manualError && <p className="banner banner-error mb-[14px]" role="alert">{manualError}</p>}

            <div className="flex flex-wrap items-center gap-[10px]">
              <Button type="submit" disabled={targets.length >= MAX_TARGETS}>
                Tambahkan target
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
