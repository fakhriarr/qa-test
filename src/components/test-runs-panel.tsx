"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Deliverable, DeliverableVersion } from "@/contracts/requests";
import {
  createTestRunSchema,
  type ApprovedScenario,
  type CsvReferenceCase,
  type CsvVersionCasesResponse,
  type TestRun,
  type TestRunCaseStatus,
  type TestRunStatus,
} from "@/contracts/test-runs";
import { apiRequest, errorText, HttpError } from "@/components/api-client";
import type { SessionContext } from "@/components/session-gate";
import { isXlsxFileName } from "@/components/testing-xlsx-client";
import { StatusChip, formatDateTime, shortId, type Tone } from "@/components/ui";

const runStatusLabel: Record<TestRunStatus, string> = {
  created: "Dibuat",
  running: "Berjalan",
  completed: "Selesai",
  failed: "Gagal",
};

const runStatusTone: Record<TestRunStatus, Tone> = {
  created: "neutral",
  running: "active",
  completed: "done",
  failed: "problem",
};

const caseStatusLabel: Record<TestRunCaseStatus, string> = {
  pending: "Menunggu",
  passed: "Lulus",
  failed: "Gagal",
  blocked: "Terblokir",
  skipped: "Dilewati",
};

const caseStatusTone: Record<TestRunCaseStatus, Tone> = {
  pending: "neutral",
  passed: "done",
  failed: "problem",
  blocked: "info",
  skipped: "neutral",
};

type VersionOption = {
  key: string;
  deliverableId: string;
  version: DeliverableVersion;
};

type CaseDraftSelection = {
  selected: boolean;
  scenarioId: string | null;
  skip: boolean;
};

type RunsListResponse = { runs: TestRun[]; scenarios: ApprovedScenario[] };
type RunResponse = { run: TestRun; replay?: boolean };

function formatDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined) return "—";
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(2)} dtk`;
}

function shortHash(sha256: string | null | undefined): string {
  return sha256 ? `${sha256.slice(0, 12)}…` : "—";
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "00000000-0000-4000-8000-000000000000";
}

export default function TestRunsPanel({
  jobId,
  items,
  context,
}: {
  jobId: string;
  items: Deliverable[];
  context: SessionContext;
}) {
  const { signal, onAuthFailure } = context;

  const versionOptions = useMemo<VersionOption[]>(() => {
    const list: VersionOption[] = [];
    for (const item of items) {
      if (item.kind !== "test_case" || item.status !== "ready") continue;
      for (const version of item.versions ?? []) {
        if (isXlsxFileName(version.fileName)) continue;
        list.push({
          key: `${item.deliverableId}:${version.versionId}`,
          deliverableId: item.deliverableId,
          version,
        });
      }
    }
    return list;
  }, [items]);

  const [selectedOptionKey, setSelectedOptionKey] = useState<string>("");
  const [casesData, setCasesData] = useState<CsvVersionCasesResponse | null>(null);
  const [casesLoading, setCasesLoading] = useState(false);
  const [casesError, setCasesError] = useState("");
  const [selections, setSelections] = useState<Record<string, CaseDraftSelection>>({});
  const [caseQuery, setCaseQuery] = useState("");
  const [mappingFilter, setMappingFilter] = useState<"all" | "mapped" | "unmapped">("all");
  const [sessionNote, setSessionNote] = useState("");

  const [runs, setRuns] = useState<TestRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(true);
  const [runsError, setRunsError] = useState("");
  const [activeRun, setActiveRun] = useState<TestRun | null>(null);
  const [activeRunLoading, setActiveRunLoading] = useState(false);
  const [runCaseFilter, setRunCaseFilter] = useState<"all" | TestRunCaseStatus>("all");

  const [submitting, setSubmitting] = useState(false);
  const [executingRunId, setExecutingRunId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const casesSeq = useRef(0);
  const runDetailSeq = useRef(0);

  useEffect(() => {
    if (versionOptions.length === 0) {
      setSelectedOptionKey("");
      return;
    }
    setSelectedOptionKey(current => {
      if (current && versionOptions.some(option => option.key === current)) return current;
      const preferred = versionOptions.find(option => option.version.isActive) ?? versionOptions[0];
      return preferred.key;
    });
  }, [versionOptions]);

  const selectedOption = useMemo(
    () => versionOptions.find(option => option.key === selectedOptionKey) ?? null,
    [versionOptions, selectedOptionKey],
  );

  const loadRuns = useCallback(async (quiet = false) => {
    if (!quiet) setRunsLoading(true);
    try {
      const result = await apiRequest<RunsListResponse>(`/jobs/${encodeURIComponent(jobId)}/test-runs`, { signal });
      setRuns(result.runs);
      setRunsError("");
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setRunsError(errorText(caught));
    } finally {
      if (!quiet) setRunsLoading(false);
    }
  }, [jobId, signal, onAuthFailure]);

  const loadRunDetail = useCallback(async (runId: string) => {
    const seq = ++runDetailSeq.current;
    setActiveRunLoading(true);
    try {
      const result = await apiRequest<RunResponse>(
        `/jobs/${encodeURIComponent(jobId)}/test-runs/${encodeURIComponent(runId)}`,
        { signal },
      );
      if (seq !== runDetailSeq.current) return;
      setActiveRun(result.run);
      setRunCaseFilter("all");
    } catch (caught) {
      if (seq !== runDetailSeq.current || signal.aborted || onAuthFailure(caught)) return;
      setActionNotice({ kind: "error", text: `Detail sesi belum dapat dimuat. ${errorText(caught)}` });
    } finally {
      if (seq === runDetailSeq.current) setActiveRunLoading(false);
    }
  }, [jobId, signal, onAuthFailure]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (!selectedOption) {
      setCasesData(null);
      setSelections({});
      return;
    }
    const seq = ++casesSeq.current;
    setCasesLoading(true);
    setCasesError("");
    const path = `/jobs/${encodeURIComponent(jobId)}/deliverables/${encodeURIComponent(selectedOption.deliverableId)}/versions/${encodeURIComponent(selectedOption.version.versionId)}/cases`;
    apiRequest<CsvVersionCasesResponse>(path, { signal })
      .then(data => {
        if (seq !== casesSeq.current) return;
        setCasesData(data);
        const initial: Record<string, CaseDraftSelection> = {};
        let autoSelected = 0;
        for (const item of data.cases) {
          const defaultPick = item.runnableByDefault && autoSelected < 200;
          if (defaultPick) autoSelected++;
          initial[item.caseKey] = {
            selected: defaultPick,
            scenarioId: item.suggestedScenarioId,
            skip: false,
          };
        }
        setSelections(initial);
      })
      .catch(caught => {
        if (seq !== casesSeq.current || signal.aborted || onAuthFailure(caught)) return;
        setCasesData(null);
        setSelections({});
        setCasesError(errorText(caught));
      })
      .finally(() => {
        if (seq === casesSeq.current) setCasesLoading(false);
      });
  }, [jobId, selectedOption, signal, onAuthFailure]);

  const cases = casesData?.cases ?? [];
  const scenarios = casesData?.scenarios ?? [];

  const filteredCases = useMemo(() => {
    const q = caseQuery.trim().toLowerCase();
    return cases.filter(item => {
      const draft = selections[item.caseKey];
      const hasMapping = Boolean(draft ? draft.scenarioId : item.suggestedScenarioId);
      if (mappingFilter === "mapped" && !hasMapping) return false;
      if (mappingFilter === "unmapped" && hasMapping) return false;
      if (!q) return true;
      return (
        item.caseKey.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.module.toLowerCase().includes(q)
      );
    });
  }, [cases, selections, caseQuery, mappingFilter]);

  const selectedList = useMemo(() => {
    return cases
      .filter(item => selections[item.caseKey]?.selected)
      .map(item => ({
        caseKey: item.caseKey,
        scenarioId: selections[item.caseKey]?.scenarioId ?? null,
        skip: selections[item.caseKey]?.skip ?? false,
      }));
  }, [cases, selections]);

  const selectedMappedCount = selectedList.filter(item => !item.skip && item.scenarioId !== null).length;
  const selectedBlockedCount = selectedList.filter(item => !item.skip && item.scenarioId === null).length;
  const selectedSkippedCount = selectedList.filter(item => item.skip).length;

  function selectAllMapped() {
    setSelections(current => {
      const next = { ...current };
      let count = 0;
      for (const item of cases) {
        const existing = next[item.caseKey] ?? { selected: false, scenarioId: item.suggestedScenarioId, skip: false };
        const shouldSelect = existing.scenarioId !== null && count < 200;
        if (shouldSelect) count++;
        next[item.caseKey] = { ...existing, selected: shouldSelect };
      }
      return next;
    });
  }

  function selectAllCases() {
    setSelections(current => {
      const next = { ...current };
      let count = 0;
      for (const item of cases) {
        const existing = next[item.caseKey] ?? { selected: false, scenarioId: item.suggestedScenarioId, skip: false };
        const shouldSelect = count < 200;
        if (shouldSelect) count++;
        next[item.caseKey] = { ...existing, selected: shouldSelect };
      }
      return next;
    });
  }

  function clearSelection() {
    setSelections(current => {
      const next = { ...current };
      for (const key of Object.keys(next)) {
        next[key] = { ...next[key], selected: false };
      }
      return next;
    });
  }

  function toggleCase(caseKey: string) {
    setSelections(current => {
      const existing = current[caseKey];
      if (!existing) return current;
      if (!existing.selected && selectedList.length >= 200) {
        setActionNotice({ kind: "error", text: "Maksimal 200 test case dalam satu sesi pengujian." });
        return current;
      }
      return { ...current, [caseKey]: { ...existing, selected: !existing.selected } };
    });
  }

  function updateScenario(caseKey: string, scenarioId: string) {
    setSelections(current => {
      const existing = current[caseKey];
      if (!existing) return current;
      return { ...current, [caseKey]: { ...existing, scenarioId: scenarioId || null } };
    });
  }

  function toggleSkip(caseKey: string) {
    setSelections(current => {
      const existing = current[caseKey];
      if (!existing) return current;
      return { ...current, [caseKey]: { ...existing, skip: !existing.skip } };
    });
  }

  async function createAndExecuteRun() {
    if (!selectedOption || submitting || executingRunId) return;
    const payload = {
      deliverableId: selectedOption.deliverableId,
      versionId: selectedOption.version.versionId,
      note: sessionNote.trim(),
      selectedCases: selectedList,
    };
    const parsed = createTestRunSchema.safeParse(payload);
    if (!parsed.success) {
      setActionNotice({ kind: "error", text: "Pilih minimal 1 test case (maksimal 200) sebelum menjalankan sesi." });
      return;
    }

    setSubmitting(true);
    setActionNotice(null);
    let createdRun: TestRun | null = null;
    try {
      const created = await apiRequest<RunResponse>(`/jobs/${encodeURIComponent(jobId)}/test-runs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": makeUuid(),
        },
        body: JSON.stringify(parsed.data),
        signal,
      });
      createdRun = created.run;
      setActiveRun(created.run);
      setRunCaseFilter("all");
      setSessionNote("");

      const executed = await apiRequest<RunResponse>(
        `/jobs/${encodeURIComponent(jobId)}/test-runs/${encodeURIComponent(created.run.runId)}/execute`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal,
        },
      );
      setActiveRun(executed.run);
      setActionNotice({
        kind: "info",
        text: `Sesi fixture #${shortId(executed.run.runId)} selesai dijalankan (${executed.run.counts.passed} lulus, ${executed.run.counts.failed} gagal, ${executed.run.counts.blocked} terblokir, ${executed.run.counts.skipped} dilewati).`,
      });
      void loadRuns(true);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (createdRun) {
        setActionNotice({
          kind: "error",
          text: `Sesi #${shortId(createdRun.runId)} sudah dibuat, tetapi eksekusi fixture gagal: ${errorText(caught)} Kamu bisa klik "Jalankan sesi" di histori untuk mencoba lagi.`,
        });
        void loadRuns(true);
      } else {
        setActionNotice({
          kind: "error",
          text: caught instanceof HttpError && caught.status === 409
            ? `Konflik sesi pengujian. ${errorText(caught)}`
            : `Sesi pengujian belum dapat dibuat. ${errorText(caught)}`,
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function executeExistingRun(runId: string) {
    if (executingRunId || submitting) return;
    setExecutingRunId(runId);
    setActionNotice(null);
    try {
      const result = await apiRequest<RunResponse>(
        `/jobs/${encodeURIComponent(jobId)}/test-runs/${encodeURIComponent(runId)}/execute`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal,
        },
      );
      setActiveRun(result.run);
      setRunCaseFilter("all");
      setActionNotice({
        kind: "info",
        text: result.replay
          ? `Sesi fixture #${shortId(result.run.runId)} sudah selesai sebelumnya; hasil dimuat kembali.`
          : `Sesi fixture #${shortId(result.run.runId)} selesai dijalankan.`,
      });
      void loadRuns(true);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setActionNotice({ kind: "error", text: `Eksekusi sesi gagal. ${errorText(caught)}` });
      void loadRuns(true);
    } finally {
      setExecutingRunId(null);
    }
  }

  if (versionOptions.length === 0 && runs.length === 0 && !runsLoading) {
    return null;
  }

  const inspectedCases = activeRun?.cases ?? [];
  const visibleRunCases = runCaseFilter === "all"
    ? inspectedCases
    : inspectedCases.filter(item => item.status === runCaseFilter);

  return (
    <section className="panel mt-[18px]" aria-labelledby="test-runs-title">
      <div className="panel-head">
        <div>
          <p className="eyebrow">SESI PENGUJIAN TERPISAH</p>
          <h2 id="test-runs-title">Otomasi fungsional terbatas (fixture sintetis)</h2>
          <p className="panel-lede">
            Pilih versi CSV immutable dan test case yang memiliki mapping ke skenario fixture pradefinisi, lalu jalankan secara eksplisit.
          </p>
        </div>
        <span className="inline-flex items-center px-[11px] py-[5px] rounded-full border border-warn-border bg-warn-soft text-warn-text text-[0.73rem] font-semibold" title="Dijalankan in-process pada fixture sintetis proyek, bukan situs target asli">
          Fixture sintetis · Bukan tes target asli
        </span>
      </div>

      <div className="banner banner-warn" role="note">
        <strong>Lingkungan fixture sintetis (bukan pengujian situs target asli).</strong>
        <p>
          File CSV dibaca murni sebagai data referensi dan tidak mengeksekusi script atau URL dari CSV. Hanya skenario fungsional pradefinisi milik proyek (<span className="mono">*.example.invalid</span>) yang dijalankan; case tanpa mapping akan tercatat <strong>Terblokir</strong> beserta alasannya. Artefak draft, riwayat versi, dan status job tetap terpisah.
        </p>
      </div>

      {actionNotice && (
        <div
          className={`banner banner-${actionNotice.kind === "error" ? "error" : "info"}`}
          role={actionNotice.kind === "error" ? "alert" : "status"}
        >
          {actionNotice.text}
        </div>
      )}

      {versionOptions.length > 0 && (
        <div className="flex flex-col gap-[14px] pb-[18px] border-b border-border">
          <div className="grid grid-cols-2 gap-[12px] max-md:grid-cols-1">
            <div className="field m-0">
              <label className="field-label" htmlFor="test-run-csv-version">Versi CSV Test Case</label>
              <select
                id="test-run-csv-version"
                className="input select"
                value={selectedOptionKey}
                onChange={event => setSelectedOptionKey(event.target.value)}
                disabled={submitting}
              >
                {versionOptions.map(option => (
                  <option key={option.key} value={option.key}>
                    v{option.version.versionNumber} · {option.version.fileName} ({option.version.isActive ? "Aktif" : "Versi lama"} · {option.version.documentStatus === "final" ? "Final" : "Draft"})
                  </option>
                ))}
              </select>
              {casesData && (
                <p className="help">
                  {cases.length} case referensi · SHA-256 <span className="mono">{shortHash(casesData.fileSha256)}</span> · {scenarios.length} skenario fixture pradefinisi tersedia.
                </p>
              )}
            </div>

            <div className="field m-0">
              <label className="field-label" htmlFor="test-run-note">Catatan sesi (opsional)</label>
              <input
                id="test-run-note"
                className="input"
                type="text"
                maxLength={500}
                value={sessionNote}
                onChange={event => setSessionNote(event.target.value)}
                placeholder="Contoh: cek skenario pradefinisi untuk revisi v2"
                disabled={submitting}
              />
            </div>
          </div>

          {casesLoading && <p className="empty-inline" role="status">Memuat daftar test case dari versi CSV…</p>}
          {casesError && <p className="banner banner-error" role="alert">Daftar test case belum dapat dimuat. {casesError}</p>}

          {!casesLoading && !casesError && casesData && (
            <>
              <div className="flex items-center justify-between gap-[10px] flex-wrap">
                <div className="flex items-center gap-[8px] flex-[1_1_300px]">
                  <label className="visually-hidden" htmlFor="case-search">Cari test case</label>
                  <input
                    id="case-search"
                    className="input"
                    type="search"
                    value={caseQuery}
                    onChange={event => setCaseQuery(event.target.value)}
                    placeholder="Cari kode, judul, atau modul…"
                  />
                  <label className="visually-hidden" htmlFor="case-mapping-filter">Filter mapping</label>
                  <select
                    id="case-mapping-filter"
                    className="input select flex-[0_0_180px]"
                    value={mappingFilter}
                    onChange={event => setMappingFilter(event.target.value as "all" | "mapped" | "unmapped")}
                  >
                    <option value="all">Semua case ({cases.length})</option>
                    <option value="mapped">Punya mapping</option>
                    <option value="unmapped">Tanpa mapping</option>
                  </select>
                </div>
                <div className="flex items-center gap-[8px] flex-wrap">
                  <button type="button" className="button button-quiet" onClick={selectAllMapped} disabled={submitting}>
                    Pilih yang terpetakan
                  </button>
                  <button type="button" className="button button-quiet" onClick={selectAllCases} disabled={submitting}>
                    Pilih semua
                  </button>
                  <button type="button" className="button button-quiet" onClick={clearSelection} disabled={submitting}>
                    Kosongkan
                  </button>
                </div>
              </div>

              {filteredCases.length === 0 ? (
                <p className="empty-inline">Tidak ada test case yang cocok dengan filter.</p>
              ) : (
                <ul className="list-none m-0 p-0 flex flex-col gap-[8px] max-h-[380px] overflow-auto" aria-label="Daftar test case referensi">
                  {filteredCases.map((item: CsvReferenceCase) => {
                    const draft = selections[item.caseKey] ?? {
                      selected: false,
                      scenarioId: item.suggestedScenarioId,
                      skip: false,
                    };
                    const unmapped = !draft.scenarioId;
                    return (
                      <li className="flex items-start justify-between gap-[12px] px-[14px] py-[12px] border border-border rounded-[10px] bg-surface data-[selected=true]:border-brand-border data-[selected=true]:bg-brand-soft max-md:flex-col" key={item.caseKey} data-selected={draft.selected ? "true" : undefined}>
                        <div className="min-w-0 flex-1">
                          <label className="check m-0">
                            <input
                              type="checkbox"
                              checked={draft.selected}
                              onChange={() => toggleCase(item.caseKey)}
                              disabled={submitting}
                            />
                            <span>
                              <strong className="mono">{item.caseKey}</strong> — {item.title}
                            </span>
                          </label>
                          <p className="mt-[4px] mr-0 mb-0 ml-[25px] text-[0.76rem] text-muted">
                            {item.module && <span>Modul: {item.module} · </span>}
                            {item.priority && <span>Prioritas: {item.priority} · </span>}
                            <span>Harapan referensi: {item.expected || "—"}</span>
                          </p>
                          {unmapped && !draft.skip && (
                            <p className="mt-[4px] mr-0 mb-0 ml-[25px] text-[0.76rem] text-warn-text">
                              Belum ada mapping ke skenario fixture pradefinisi — jika dipilih, case ini akan tercatat <strong>Terblokir</strong>.
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-[10px] flex-none max-md:w-full">
                          <label className="visually-hidden" htmlFor={`scenario-${item.caseKey}`}>
                            Skenario fixture untuk {item.caseKey}
                          </label>
                          <select
                            id={`scenario-${item.caseKey}`}
                            className="input select w-[230px] max-md:w-full"
                            value={draft.scenarioId ?? ""}
                            onChange={event => updateScenario(item.caseKey, event.target.value)}
                            disabled={submitting || draft.skip}
                          >
                            <option value="">Tanpa mapping (Terblokir)</option>
                            {scenarios.map(scenario => (
                              <option key={scenario.scenarioId} value={scenario.scenarioId}>
                                {scenario.title} ({scenario.expectedOutcomeHint === "failed" ? "sampel gagal" : "fixture"})
                              </option>
                            ))}
                          </select>
                          <label className="check m-0 whitespace-nowrap">
                            <input
                              type="checkbox"
                              checked={draft.skip}
                              onChange={() => toggleSkip(item.caseKey)}
                              disabled={submitting || !draft.selected}
                            />
                            <span>Lewati</span>
                          </label>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="flex items-center justify-between gap-[14px] flex-wrap pt-[14px] border-t border-border">
                <p className="help m-0 flex-[1_1_240px]">
                  Terpilih <strong>{selectedList.length}</strong> case ({selectedMappedCount} terpetakan, {selectedBlockedCount} tanpa mapping → Terblokir, {selectedSkippedCount} dilewati). Maksimal 200 case per sesi.
                </p>
                <button
                  type="button"
                  className="button button-primary max-[460px]:w-full"
                  disabled={submitting || executingRunId !== null || selectedList.length === 0}
                  onClick={() => void createAndExecuteRun()}
                >
                  {submitting ? "Menjalankan sesi fixture…" : "Buat & jalankan sesi uji (fixture)"}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="mt-[18px]">
        <div className="flex items-center justify-between gap-[12px] mb-[12px]">
          <h3>Histori sesi pengujian ({runs.length})</h3>
          <button type="button" className="link-button" onClick={() => void loadRuns()} disabled={runsLoading}>
            {runsLoading ? "Memuat…" : "Muat ulang histori"}
          </button>
        </div>

        {runsError && <p className="banner banner-error" role="alert">Histori sesi belum dapat dimuat. {runsError}</p>}

        {!runsLoading && !runsError && runs.length === 0 && (
          <p className="empty-inline">Belum ada sesi pengujian fungsional terbatas untuk permintaan ini.</p>
        )}

        {runs.length > 0 && (
          <ul className="list-none m-0 p-0 flex flex-col gap-[10px]">
            {runs.map(run => {
              const isSelected = activeRun?.runId === run.runId;
              return (
                <li className="flex items-start justify-between gap-[12px] flex-wrap p-[14px] border border-border rounded-[12px] bg-surface-subtle data-[selected=true]:border-brand data-[selected=true]:bg-brand-soft" key={run.runId} data-selected={isSelected ? "true" : undefined}>
                  <div className="min-w-0 flex-[1_1_220px]">
                    <div className="flex items-center gap-[7px] flex-wrap">
                      <strong className="mono">#{shortId(run.runId)}</strong>
                      <StatusChip tone={runStatusTone[run.status]}>{runStatusLabel[run.status]}</StatusChip>
                      <span className="artifact-badge artifact-badge-version mono">v{run.versionNumber}</span>
                      <span className="artifact-badge artifact-badge-draft">Fixture sintetis</span>
                    </div>
                    <p className="mt-[5px] mb-0 text-muted text-[0.77rem]">
                      {run.fileName} · dibuat {formatDateTime(run.createdAt)}
                      {run.finishedAt && <> · selesai {formatDateTime(run.finishedAt)}</>}
                    </p>
                    {run.note && <p className="mt-[5px] mb-0 text-ink-secondary text-[0.8rem]">{run.note}</p>}
                    <div className="flex items-center gap-[6px] flex-wrap mt-[8px]">
                      <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border border-done-border bg-done-soft text-done-text text-[0.72rem] font-[650] tabular-nums">Lulus: {run.counts.passed}</span>
                      <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border border-danger-border bg-danger-soft text-danger-text text-[0.72rem] font-[650] tabular-nums">Gagal: {run.counts.failed}</span>
                      <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border border-warn-border bg-warn-soft text-warn-text text-[0.72rem] font-[650] tabular-nums">Terblokir: {run.counts.blocked}</span>
                      <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border border-pending-border bg-pending-soft text-pending-text text-[0.72rem] font-[650] tabular-nums">Dilewati: {run.counts.skipped}</span>
                      <span className="inline-flex items-center px-[8px] py-[3px] rounded-full border border-pending-border bg-pending-soft text-pending-text text-[0.72rem] font-[650] tabular-nums">Total: {run.counts.total}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-[8px] flex-wrap">
                    {run.status === "created" && (
                      <button
                        type="button"
                        className="button button-primary max-[460px]:w-full"
                        disabled={executingRunId !== null || submitting}
                        onClick={() => void executeExistingRun(run.runId)}
                      >
                        {executingRunId === run.runId ? "Menjalankan…" : "Jalankan sesi"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="button button-quiet max-[460px]:w-full"
                      disabled={activeRunLoading}
                      onClick={() => void loadRunDetail(run.runId)}
                    >
                      {isSelected ? "Sedang dibuka" : "Lihat detail"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {activeRunLoading && <p className="empty-inline" role="status">Memuat rincian hasil per case…</p>}

      {activeRun && !activeRunLoading && (
        <div className="mt-[18px] p-[18px] border border-border-strong rounded-[12px] bg-surface" role="region" aria-label={`Detail sesi #${shortId(activeRun.runId)}`}>
          <div className="flex items-start justify-between gap-[12px] flex-wrap pb-[12px] border-b border-border">
            <div>
              <div className="flex items-center gap-[7px] flex-wrap">
                <h3>Detail sesi <span className="mono">#{shortId(activeRun.runId)}</span></h3>
                <StatusChip tone={runStatusTone[activeRun.status]}>{runStatusLabel[activeRun.status]}</StatusChip>
                <span className="artifact-badge artifact-badge-draft">Hasil fixture sintetis · Bukan target asli</span>
              </div>
              <p className="mt-[5px] mb-0 text-muted text-[0.77rem]">
                Sumber CSV: <strong>v{activeRun.versionNumber}</strong> ({activeRun.fileName} · SHA-256 <span className="mono">{shortHash(activeRun.fileSha256)}</span>)
                {" · "}Mulai: {formatDateTime(activeRun.startedAt)} · Selesai: {formatDateTime(activeRun.finishedAt)}
              </p>
            </div>
            <button type="button" className="link-button" onClick={() => setActiveRun(null)}>
              Tutup detail
            </button>
          </div>

          <div className="flex items-center gap-[6px] flex-wrap mt-0 mb-[14px]" role="group" aria-label="Filter status hasil case">
            {([
              ["all", `Semua (${activeRun.counts.total})`],
              ["passed", `Lulus (${activeRun.counts.passed})`],
              ["failed", `Gagal (${activeRun.counts.failed})`],
              ["blocked", `Terblokir (${activeRun.counts.blocked})`],
              ["skipped", `Dilewati (${activeRun.counts.skipped})`],
            ] as const).map(([statusKey, label]) => (
              <button
                key={statusKey}
                type="button"
                className={`px-[12px] py-[6px] rounded-full border text-[0.76rem] font-semibold transition-[background-color,border-color,color] duration-150 max-md:min-h-[44px] ${runCaseFilter === statusKey ? "border-brand bg-brand text-white" : "border-border-strong bg-surface text-ink-secondary hover:bg-surface-subtle"}`}
                aria-pressed={runCaseFilter === statusKey}
                onClick={() => setRunCaseFilter(statusKey)}
              >
                {label}
              </button>
            ))}
          </div>

          {visibleRunCases.length === 0 ? (
            <p className="empty-inline">Tidak ada case dengan status ini pada sesi tersebut.</p>
          ) : (
            <ol className="list-none m-0 p-0 flex flex-col gap-[10px]">
              {visibleRunCases.map(item => (
                <li className="px-[16px] py-[14px] border border-border rounded-[12px] bg-surface-subtle data-[status=failed]:border-danger-border data-[status=failed]:bg-[#fff9f9] data-[status=blocked]:border-warn-border data-[status=blocked]:bg-[#fffdf5]" key={item.runCaseId} data-status={item.status}>
                  <div className="flex items-start justify-between gap-[10px] flex-wrap">
                    <div className="flex items-center gap-[7px] flex-wrap">
                      <strong className="mono">{item.caseKey}</strong>
                      <span>{item.caseTitle}</span>
                      <StatusChip tone={caseStatusTone[item.status]}>{caseStatusLabel[item.status]}</StatusChip>
                    </div>
                    <span className="text-muted text-[0.76rem] mono">
                      {formatDuration(item.durationMs)}
                    </span>
                  </div>

                  <p className="mt-[6px] mb-0 text-muted text-[0.77rem]">
                    Skenario fixture:{" "}
                    {item.scenarioId
                      ? <><strong className="mono">{item.scenarioId}</strong> ({item.scenarioTitle})</>
                      : <span>Tanpa mapping skenario pradefinisi</span>}
                    {item.startedAt && <> · Mulai {formatDateTime(item.startedAt)}</>}
                    {item.finishedAt && <> · Selesai {formatDateTime(item.finishedAt)}</>}
                  </p>

                  <dl className="mt-[10px] mb-0 grid gap-[6px] text-[0.81rem] [&>div]:grid [&>div]:grid-cols-[122px_minmax(0,1fr)] [&>div]:gap-[10px] max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[0.73rem] [&_dt]:font-semibold">
                    <div>
                      <dt>Expected</dt>
                      <dd className="preserve-lines m-0 text-ink">{item.expected || item.referenceExpected || "—"}</dd>
                    </div>
                    <div>
                      <dt>Actual</dt>
                      <dd className="preserve-lines m-0 text-ink">{item.actual || "—"}</dd>
                    </div>
                    {item.blockReason && (
                      <div>
                        <dt>Alasan terblokir</dt>
                        <dd className="preserve-lines m-0 text-warn-text font-semibold">{item.blockReason}</dd>
                      </div>
                    )}
                  </dl>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}
