"use client";

import { useState } from "react";
import {
  createTestingEnvironmentSchema,
  type EnvironmentConnectionStatus,
  type RegisteredTestEnvironment,
  type TestingEnvironmentConnectionCheck,
} from "@/contracts/testing";
import { StatusChip, formatDateTime, type Tone } from "@/components/ui";

export type CreateEnvironmentFormValues = {
  name: string;
  baseUrl: string;
};

const connectionStatusLabel: Record<EnvironmentConnectionStatus, string> = {
  ready: "Terhubung (halaman awal siap)",
  unchecked: "Belum dicek",
  unregistered_target: "Target belum terdaftar di server",
  connection_blocked: "Koneksi terblokir / gagal",
};

const connectionStatusTone: Record<EnvironmentConnectionStatus, Tone> = {
  ready: "done",
  unchecked: "neutral",
  unregistered_target: "info",
  connection_blocked: "problem",
};

export default function TestingEnvironmentsCard({
  environments,
  selectedEnvironmentId,
  latestCheck,
  onSelectEnvironment,
  onCreateEnvironment,
  onCheckConnection,
  creating,
  checking,
  selecting,
  createError,
  checkError,
  disabled,
}: {
  environments: RegisteredTestEnvironment[];
  selectedEnvironmentId: string;
  latestCheck: TestingEnvironmentConnectionCheck | null;
  onSelectEnvironment: (environmentId: string) => void;
  onCreateEnvironment: (values: CreateEnvironmentFormValues) => Promise<boolean>;
  onCheckConnection: (environmentId: string) => Promise<void>;
  creating: boolean;
  checking: boolean;
  selecting: boolean;
  createError: string;
  checkError: string;
  disabled?: boolean;
}) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [localIssue, setLocalIssue] = useState("");

  const selected = environments.find(env => env.environmentId === selectedEnvironmentId) ?? environments[0] ?? null;
  const activeCheck = latestCheck && selected && latestCheck.environmentId === selected.environmentId
    ? latestCheck
    : null;

  const statusValue: EnvironmentConnectionStatus = activeCheck?.status ?? selected?.connectionStatus ?? "unchecked";
  const pageTitle = activeCheck ? activeCheck.pageTitle : (selected?.lastCheckedTitle || null);
  const httpStatus = activeCheck ? activeCheck.httpStatus : null;
  const checkedPath = activeCheck?.checkedPath ?? selected?.checkedEntryPath ?? null;
  const checkedAt = activeCheck?.checkedAt ?? selected?.lastCheckedAt ?? null;
  const message = activeCheck?.message ?? selected?.connectionMessage ?? "";

  async function handleAddSubmit() {
    if (creating || disabled) return;
    const parsed = createTestingEnvironmentSchema.safeParse({
      name,
      baseUrl,
      setDefault: true,
    });
    if (!parsed.success) {
      setLocalIssue(parsed.error.issues[0]?.message ?? "Periksa nama dan URL dasar HTTPS environment.");
      return;
    }
    setLocalIssue("");
    const ok = await onCreateEnvironment({ name: parsed.data.name, baseUrl: parsed.data.baseUrl });
    if (ok) {
      setName("");
      setBaseUrl("");
      setShowAddForm(false);
    }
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
            setLocalIssue("");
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
          onChange={event => onSelectEnvironment(event.target.value)}
          disabled={disabled || creating || selecting}
        >
          {environments.map(env => (
            <option key={env.environmentId} value={env.environmentId}>
              {env.label}{env.isRealTarget && env.baseUrl ? ` — ${env.baseUrl}` : " (Fixture sintetis)"}
            </option>
          ))}
        </select>

        {selected && !selected.isBuiltIn && (
          <button
            type="button"
            className="button button-quiet"
            disabled={disabled || checking || creating}
            onClick={() => void onCheckConnection(selected.environmentId)}
          >
            {checking ? "Memeriksa…" : "Cek koneksi"}
          </button>
        )}
      </div>

      {selected && (
        <div className="env-connection-card" role="status" data-status={selected.isBuiltIn ? "synthetic" : statusValue}>
          <div className="env-connection-top">
            <div className="run-row-title">
              <strong>Status koneksi environment</strong>
              {selected.isBuiltIn ? (
                <StatusChip tone="info">Fixture sintetis in-process</StatusChip>
              ) : (
                <StatusChip tone={connectionStatusTone[statusValue]}>
                  {connectionStatusLabel[statusValue]}
                </StatusChip>
              )}
            </div>
            {checkedAt && !selected.isBuiltIn && (
              <span className="env-checked-time">Dicek {formatDateTime(checkedAt)}</span>
            )}
          </div>

          {!selected.isBuiltIn ? (
            <>
              <p className="env-connection-meta">
                URL terdaftar: <span className="mono">{selected.baseUrl || "—"}</span>
                {checkedPath && <> · Halaman awal: <span className="mono">{checkedPath}</span></>}
                {httpStatus !== null && <> · HTTP <span className="mono">{httpStatus}</span></>}
                {activeCheck && <> · <span className="mono">{activeCheck.latencyMs} ms</span></>}
              </p>
              {pageTitle && (
                <p className="env-connection-marker">
                  Judul halaman awal: <strong>{pageTitle}</strong>
                </p>
              )}
              {message && (
                <p className="env-connection-detail">{message}</p>
              )}
              <p className="help">
                Cek koneksi hanya membaca satu halaman awal yang ditetapkan registry server secara baca-saja (tanpa crawler/scan). Status koneksi ini <strong>terpisah dari hasil test case</strong> dan gangguan koneksi tidak membuat draf Bug Report.
              </p>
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
            Simpan nama dan URL dasar HTTPS publik pada port standar (tanpa query, fragmen, atau kredensial) untuk dipilih pada sesi Testing berikutnya. Browser tidak pernah mengirim request langsung ke URL input; tujuan halaman awal dan skenario tetap ditentukan oleh registry server.
          </p>

          <div className="runner-controls env-add-grid">
            <div className="field">
              <label className="field-label" htmlFor="new-env-name">Nama environment</label>
              <input
                id="new-env-name"
                className="input"
                type="text"
                maxLength={80}
                value={name}
                onChange={event => {
                  setName(event.target.value);
                  setLocalIssue("");
                }}
                placeholder="Contoh: Unity Staging"
                disabled={creating || disabled}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="new-env-url">URL dasar HTTPS terdaftar</label>
              <input
                id="new-env-url"
                className="input mono"
                type="url"
                inputMode="url"
                maxLength={2048}
                value={baseUrl}
                onChange={event => {
                  setBaseUrl(event.target.value);
                  setLocalIssue("");
                }}
                placeholder="https://staging-unity.contoh.id"
                disabled={creating || disabled}
              />
            </div>
          </div>

          {(localIssue || createError) && (
            <p className="error-text" role="alert">{localIssue || createError}</p>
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
                setLocalIssue("");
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
