"use client";

import { useState } from "react";
import {
  type EnvironmentConnectionStatus,
  type RegisteredTestEnvironment,
  type TestingEnvironmentConnectionCheck,
} from "@/contracts/testing";
import {
  environmentCheckView,
  environmentFormFrom,
  emptyEnvironmentForm,
  parseCreateEnvironmentForm,
  parseUpdateEnvironmentForm,
  type EnvironmentFormValues,
} from "@/components/testing-environment-form";
import { StatusChip, formatDateTime } from "@/components/ui";

export default function TestingEnvironmentsCard({
  environments,
  selectedEnvironmentId,
  checks,
  onSelectEnvironment,
  onCreateEnvironment,
  onUpdateEnvironment,
  onDeleteEnvironment,
  onCheckConnection,
  creating,
  updating,
  deleting,
  checking,
  selecting,
  createError,
  updateError,
  deleteError,
  checkError,
  disabled,
}: {
  environments: RegisteredTestEnvironment[];
  selectedEnvironmentId: string;
  checks: Record<string, TestingEnvironmentConnectionCheck>;
  onSelectEnvironment: (environmentId: string) => void;
  onCreateEnvironment: (values: EnvironmentFormValues) => Promise<boolean>;
  onUpdateEnvironment: (environmentId: string, values: EnvironmentFormValues) => Promise<boolean>;
  onDeleteEnvironment: (environmentId: string) => Promise<boolean>;
  onCheckConnection: (environmentId: string) => Promise<void>;
  creating: boolean;
  updating: boolean;
  deleting: boolean;
  checking: boolean;
  selecting: boolean;
  createError: string;
  updateError: string;
  deleteError: string;
  checkError: string;
  disabled?: boolean;
}) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [addValues, setAddValues] = useState<EnvironmentFormValues>(emptyEnvironmentForm);
  const [addIssue, setAddIssue] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValues, setEditValues] = useState<EnvironmentFormValues>(emptyEnvironmentForm);
  const [editIssue, setEditIssue] = useState("");

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const selected = environments.find(env => env.environmentId === selectedEnvironmentId) ?? environments[0] ?? null;
  const view = selected ? environmentCheckView(selected, checks[selected.environmentId] ?? null) : null;
  const selectedStatus: EnvironmentConnectionStatus = view?.status ?? "unchecked";
  const isReal = Boolean(selected && !selected.isBuiltIn);
  const isEditing = Boolean(selected && editingId === selected.environmentId);
  const isConfirmingDelete = Boolean(selected && confirmDeleteId === selected.environmentId);

  function updateAddField(field: keyof EnvironmentFormValues, value: string) {
    setAddValues(current => ({ ...current, [field]: value }));
    setAddIssue("");
  }

  function updateEditField(field: keyof EnvironmentFormValues, value: string) {
    setEditValues(current => ({ ...current, [field]: value }));
    setEditIssue("");
  }

  function handleSelect(nextId: string) {
    setEditingId(null);
    setEditIssue("");
    setConfirmDeleteId(null);
    onSelectEnvironment(nextId);
  }

  async function handleAddSubmit() {
    if (creating || disabled) return;
    const parsed = parseCreateEnvironmentForm(addValues);
    if (!parsed.ok) {
      setAddIssue(parsed.message);
      return;
    }
    setAddIssue("");
    const ok = await onCreateEnvironment(addValues);
    if (ok) {
      setAddValues(emptyEnvironmentForm());
      setShowAddForm(false);
    }
  }

  async function handleEditSubmit() {
    if (!selected || updating || disabled) return;
    const parsed = parseUpdateEnvironmentForm(selected, editValues);
    if (!parsed.ok) {
      setEditIssue(parsed.message);
      return;
    }
    setEditIssue("");
    const ok = await onUpdateEnvironment(selected.environmentId, editValues);
    if (ok) {
      setEditingId(null);
    }
  }

  async function handleDelete() {
    if (!selected || deleting || disabled) return;
    const ok = await onDeleteEnvironment(selected.environmentId);
    if (ok) setConfirmDeleteId(null);
  }

  return (
    <div className="env-manager-box">
      <div className="env-selector-head">
        <label className="field-label" htmlFor="testing-env">Environment uji terdaftar</label>
        <button
          type="button"
          className="link-button"
          aria-expanded={showAddForm}
          disabled={disabled || creating}
          onClick={() => {
            setShowAddForm(current => !current);
            setAddIssue("");
          }}
        >
          {showAddForm ? "Tutup form environment" : "+ Tambah environment"}
        </button>
      </div>

      <div className="env-selector-row">
        <select
          id="testing-env"
          className="input select"
          value={selected?.environmentId ?? ""}
          onChange={event => handleSelect(event.target.value)}
          disabled={disabled || creating || selecting}
        >
          {environments.map(env => (
            <option key={env.environmentId} value={env.environmentId}>
              {env.label}{env.isRealTarget && env.baseUrl ? ` — ${env.baseUrl}` : " (Fixture sintetis)"}
            </option>
          ))}
        </select>

        {isReal && selected && (
          <button
            type="button"
            className="button button-quiet"
            disabled={disabled || checking || creating || updating || deleting}
            onClick={() => void onCheckConnection(selected.environmentId)}
          >
            {checking ? "Memeriksa…" : "Cek koneksi"}
          </button>
        )}
      </div>

      {selected && view && (
        <div className="env-connection-card" role="status" data-status={selected.isBuiltIn ? "synthetic" : selectedStatus}>
          <div className="env-connection-top">
            <div className="run-row-title">
              <strong>Status koneksi environment</strong>
              {selected.isBuiltIn ? (
                <StatusChip tone="info">Fixture sintetis in-process</StatusChip>
              ) : (
                <StatusChip tone={view.statusTone}>{view.statusLabel}</StatusChip>
              )}
            </div>
            {view.checkedAt && !selected.isBuiltIn && (
              <span className="env-checked-time">Dicek {formatDateTime(view.checkedAt)}</span>
            )}
          </div>

          {!selected.isBuiltIn ? (
            <>
              <dl className="env-check-rows">
                {view.rows.map(row => (
                  <div key={row.label}>
                    <dt>{row.label}</dt>
                    <dd className={row.label === "Status" ? "" : "mono"}>{row.value}</dd>
                  </div>
                ))}
              </dl>
              {view.markerExpected && (
                <p className="env-connection-marker">
                  Teks harapan: <span className="mono">{view.markerExpected}</span>
                  {view.markerMatched === true && " · ditemukan"}
                  {view.markerMatched === false && " · belum ditemukan"}
                </p>
              )}
              {view.guidance && (
                <p className="env-check-guidance" role="note">{view.guidance}</p>
              )}
              <p className="help">
                Cek koneksi membuka satu halaman awal dari data environment yang tersimpan dan dijalankan oleh server (tanpa crawler/scan). Status koneksi ini <strong>terpisah dari hasil test case</strong> dan gangguan koneksi tidak membuat draf Bug Report.
              </p>

              <div className="env-item-actions">
                <button
                  type="button"
                  className="button button-quiet"
                  aria-expanded={isEditing}
                  disabled={disabled || updating || deleting}
                  onClick={() => {
                    if (isEditing) {
                      setEditingId(null);
                      setEditIssue("");
                    } else {
                      setEditingId(selected.environmentId);
                      setEditValues(environmentFormFrom(selected));
                      setEditIssue("");
                      setConfirmDeleteId(null);
                    }
                  }}
                >
                  {isEditing ? "Tutup form ubah" : "Ubah target"}
                </button>
                <button
                  type="button"
                  className="button button-quiet button-danger"
                  aria-expanded={isConfirmingDelete}
                  disabled={disabled || updating || deleting}
                  onClick={() => {
                    setConfirmDeleteId(isConfirmingDelete ? null : selected.environmentId);
                    setEditingId(null);
                  }}
                >
                  {isConfirmingDelete ? "Batal hapus" : "Hapus environment"}
                </button>
              </div>

              {isConfirmingDelete && (
                <div className="env-delete-confirm" role="alert">
                  <p>
                    Hapus environment <strong>{selected.name}</strong>? Environment hilang dari daftar dan tidak bisa dipakai pada sesi berikutnya.
                  </p>
                  <div className="env-add-actions">
                    <button
                      type="button"
                      className="button button-danger"
                      disabled={deleting || disabled}
                      onClick={() => void handleDelete()}
                    >
                      {deleting ? "Menghapus…" : "Ya, hapus environment"}
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={deleting}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Batal
                    </button>
                  </div>
                  {deleteError && <p className="error-text" role="alert">{deleteError}</p>}
                </div>
              )}

              {isEditing && (
                <div className="env-add-panel env-edit-panel" role="region" aria-label="Ubah target environment">
                  <strong>Ubah target environment</strong>
                  <p className="help">
                    Perubahan disimpan di akunmu dan langsung dipakai pada Cek koneksi serta sesi Testing berikutnya. Tidak perlu mengubah konfigurasi deployment.
                  </p>

                  <div className="runner-controls env-add-grid">
                    <div className="field">
                      <label className="field-label" htmlFor="edit-env-name">Nama environment</label>
                      <input
                        id="edit-env-name"
                        className="input"
                        type="text"
                        maxLength={80}
                        value={editValues.name}
                        onChange={event => updateEditField("name", event.target.value)}
                        disabled={updating || disabled}
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="edit-env-url">URL dasar HTTPS</label>
                      <input
                        id="edit-env-url"
                        className="input mono"
                        type="url"
                        inputMode="url"
                        maxLength={2048}
                        value={editValues.baseUrl}
                        onChange={event => updateEditField("baseUrl", event.target.value)}
                        disabled={updating || disabled}
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="edit-env-path">Path halaman awal</label>
                      <input
                        id="edit-env-path"
                        className="input mono"
                        type="text"
                        maxLength={200}
                        value={editValues.entryPath}
                        onChange={event => updateEditField("entryPath", event.target.value)}
                        placeholder="/"
                        disabled={updating || disabled}
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="edit-env-marker">Judul atau teks yang diharapkan (opsional)</label>
                      <input
                        id="edit-env-marker"
                        className="input"
                        type="text"
                        maxLength={200}
                        value={editValues.entryMarker}
                        onChange={event => updateEditField("entryMarker", event.target.value)}
                        placeholder="Contoh: Unity Portal"
                        disabled={updating || disabled}
                      />
                    </div>
                  </div>

                  {(editIssue || updateError) && (
                    <p className="error-text" role="alert">{editIssue || updateError}</p>
                  )}

                  <div className="env-add-actions">
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={updating || disabled}
                      onClick={() => void handleEditSubmit()}
                    >
                      {updating ? "Menyimpan…" : "Simpan perubahan"}
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={updating}
                      onClick={() => {
                        setEditingId(null);
                        setEditIssue("");
                      }}
                    >
                      Batal
                    </button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="help">
              {selected.description} · Berjalan pada 6 halaman simulasi bawaan tanpa koneksi jaringan eksternal.
            </p>
          )}
        </div>
      )}

      {checkError && <p className="banner banner-error env-inline-banner" role="alert">{checkError}</p>}

      {showAddForm && (
        <div className="env-add-panel" role="region" aria-label="Tambah environment uji HTTPS">
          <strong>Tambah environment uji terdaftar</strong>
          <p className="help">
            Environment disimpan milik akunmu: nama, URL dasar HTTPS publik pada port standar (tanpa query, fragmen, atau kredensial), path halaman awal, dan teks harapan opsional. Browser tidak pernah memanggil URL target; server yang membuka satu halaman awal saat Cek koneksi.
          </p>

          <div className="runner-controls env-add-grid">
            <div className="field">
              <label className="field-label" htmlFor="new-env-name">Nama environment</label>
              <input
                id="new-env-name"
                className="input"
                type="text"
                maxLength={80}
                value={addValues.name}
                onChange={event => updateAddField("name", event.target.value)}
                placeholder="Contoh: Unity Staging"
                disabled={creating || disabled}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="new-env-url">URL dasar HTTPS</label>
              <input
                id="new-env-url"
                className="input mono"
                type="url"
                inputMode="url"
                maxLength={2048}
                value={addValues.baseUrl}
                onChange={event => updateAddField("baseUrl", event.target.value)}
                placeholder="https://staging-unity.contoh.id"
                disabled={creating || disabled}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="new-env-path">Path halaman awal</label>
              <input
                id="new-env-path"
                className="input mono"
                type="text"
                maxLength={200}
                value={addValues.entryPath}
                onChange={event => updateAddField("entryPath", event.target.value)}
                placeholder="/"
                disabled={creating || disabled}
              />
              <p className="help">Default <span className="mono">/</span>. Harus same-origin, diawali <span className="mono">/</span>, tanpa <span className="mono">..</span>, query, atau fragmen.</p>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="new-env-marker">Judul atau teks yang diharapkan (opsional)</label>
              <input
                id="new-env-marker"
                className="input"
                type="text"
                maxLength={200}
                value={addValues.entryMarker}
                onChange={event => updateAddField("entryMarker", event.target.value)}
                placeholder="Contoh: Unity Portal"
                disabled={creating || disabled}
              />
              <p className="help">Dipakai Cek koneksi untuk memastikan halaman awal menampilkan judul atau teks ini.</p>
            </div>
          </div>

          {(addIssue || createError) && (
            <p className="error-text" role="alert">{addIssue || createError}</p>
          )}

          <div className="env-add-actions">
            <button
              type="button"
              className="button button-primary"
              disabled={creating || disabled}
              onClick={() => void handleAddSubmit()}
            >
              {creating ? "Menyimpan…" : "Simpan environment"}
            </button>
            <button
              type="button"
              className="button button-quiet"
              disabled={creating}
              onClick={() => {
                setShowAddForm(false);
                setAddIssue("");
              }}
            >
              Batal
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
