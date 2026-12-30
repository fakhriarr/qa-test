"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { JobResponse } from "@/contracts";
import {
  deliverableCatalog, draftDataSchema, requestUrl, scopeUrl, submissionSchema,
  type DeliverableKind, type Draft, type DraftData, type Submission,
} from "@/contracts/requests";
import { Checkbox } from "@/components/affect/checkbox";
import { EmptyState } from "@/components/affect/empty-state";
import { Spinner } from "@/components/affect/spinner";
import { WizardSteps } from "@/components/wizard-steps";
import { Card } from "@/components/affect/card";
import { ButtonLink } from "@/components/affect/button-link";
import { Button } from "@/components/affect/button";
import { TextField } from "@/components/affect/text-field";
import { Select } from "@/components/affect/select";
import { TextArea } from "@/components/affect/text-area";
import { Badge } from "@/components/affect/badge";
import { apiRequest, errorText, HttpError } from "@/components/api-client";
import { ScanImportHint, useBookmarkletHref } from "@/components/bug-hunt-scan-import";
import { ScanProgressPanel, type ScanDecision } from "@/components/hunt-scan-progress";
import {
  addManualScopeItem, draftScopeItems, editScopeItem, MAX_SCOPE_URLS, mergeScopeItems, RESET_PENDING_MESSAGE,
  scanResultMessage, scopeResetPending, scopeSourceLabel, selectedScopeUrls, shouldFallbackScan, toggleScopeItem,
  type RequestScanUpdate, type ScopeItem,
} from "@/components/request-scope";
import DashboardShell from "@/components/dashboard-shell";
import {
  IconClock,
  IconPlus,
  IconSpreadsheet,
} from "@/components/icons";
import type { SessionContext } from "@/components/session-gate";
import { formatDateTime } from "@/components/ui";

const stepList = [
  { title: "Target & Akses", hint: "URL, environment, dan akses" },
  { title: "Cakupan URL", hint: "Scan atau tambah manual" },
  { title: "Fokus & Output", hint: "Fokus, larangan, dan kriteria" },
  { title: "Tinjau & Kirim", hint: "Ringkasan sebelum dikirim" },
] as const;

const environmentOptions: { value: Submission["environment"]; label: string }[] = [
  { value: "development", label: "Development" },
  { value: "staging", label: "Staging" },
  { value: "production", label: "Production" },
  { value: "other", label: "Lainnya" },
];

const additionalDeliverables: DeliverableKind[] = (
  Object.keys(deliverableCatalog) as DeliverableKind[]
).filter(kind => kind !== "test_case");

const environmentLabel = (value: Submission["environment"]) =>
  environmentOptions.find(option => option.value === value)?.label ?? value;

/*
 * Cermin pola penolakan kredensial di src/contracts/requests.ts (accessNotes).
 * UI memakainya untuk pesan yang jelas sebelum menyimpan; skema tetap menjadi
 * otoritas akhir saat POST/PUT draf dan submit.
 */
const credentialPattern =
  /(?:\b(?:password|passwd|kata sandi|token|api[_ -]?key|secret|otp)\s*[:=]|\bbearer\s+[\w.-]+|https?:\/\/[^\s/?#]*@|-----BEGIN [^-]*PRIVATE KEY-----)/iu;

function accessNotesIssue(value: string): string | null {
  const text = value.trim();
  if (text.length > 1000) return "Petunjuk akses maksimal 1.000 karakter.";
  if (credentialPattern.test(text)) {
    return "Petunjuk akses tidak boleh memuat kata sandi, token, kunci API, atau pola kredensial. Tulis hanya instruksi nonrahasia.";
  }
  return null;
}

type PendingDraft = { key: string; data: DraftData };
type PendingSubmit = { draftId: string; revision: number };
type Notice = { kind: "info" | "error"; text: string } | null;

function stepTargetFor(field: string) {
  if (field === "targetUrl" || field === "environment" || field === "accessRequiresLogin" || field === "accessNotes") return 0;
  return field === "scopeUrls" ? 1 : 2;
}

type ScanJob = { draftId: string; revision: number; scanId: string };

// Best-effort cancel when the user cancels, edits the URL/environment, or leaves the page.
function cancelRequestScan(active: ScanJob) {
  void apiRequest(`/drafts/${encodeURIComponent(active.draftId)}/scans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision: active.revision, scanId: active.scanId, action: "cancel" }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

// Client fallback to /discovery is only for a missing/broken endpoint, never for draft/auth/domain errors.
function requestScanUpdate(draftId: string, command: Record<string, unknown>, scanSignal: AbortSignal) {
  return apiRequest<RequestScanUpdate>(`/drafts/${encodeURIComponent(draftId)}/scans`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command), signal: scanSignal,
  });
}

async function fallbackDiscoveryScan(target: string, job: { scanId: string; revision: number }, scanSignal: AbortSignal): Promise<RequestScanUpdate> {
  const result = await apiRequest<{ candidates: string[]; source?: string }>("/discovery", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetUrl: target }), signal: scanSignal,
  });
  const source: RequestScanUpdate["source"] = result.source === "scan-import" ? "scan-import" : "discovery";
  return {
    scanId: job.scanId, revision: job.revision, status: "finished",
    stats: { discovered: result.candidates.length, visited: 1, skipped: 0 },
    reasons: source === "scan-import" ? ["fallback", "imported"] : ["fallback"],
    source, candidates: result.candidates,
  };
}

export default function RequestWizard({ draftId: initialDraftId, context }: { draftId?: string; context: SessionContext }) {
  const router = useRouter();
  const { user, signal, onAuthFailure, onLogout } = context;
  const call = useCallback(<T,>(path: string, init?: RequestInit) => apiRequest<T>(path, { ...init, signal }), [signal]);

  const [step, setStep] = useState(0);
  const [stepError, setStepError] = useState("");
  const [notice, setNotice] = useState<Notice>(null);

  const [targetUrl, setTargetUrl] = useState("");
  const [environment, setEnvironment] = useState<Submission["environment"]>("staging");
  const [scopeItems, setScopeItems] = useState<ScopeItem[]>([]);
  const [scopeContext, setScopeContext] = useState<{ targetUrl: string; environment: Submission["environment"] } | null>(null);
  const [scopeError, setScopeError] = useState("");
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editValue, setEditValue] = useState("");
  const [editError, setEditError] = useState("");
  const [criteria, setCriteria] = useState<string[]>([""]);
  const [suggestions, setSuggestions] = useState("");
  const [prohibitions, setProhibitions] = useState("");
  // Default ke Test Case untuk draf baru sesuai alur utama Generate Test Case.
  const [picked, setPicked] = useState<DeliverableKind[]>(initialDraftId ? [] : ["test_case"]);
  const [showExtraDeliverables, setShowExtraDeliverables] = useState(false);
  const [accessRequiresLogin, setAccessRequiresLogin] = useState(false);
  const [accessNotes, setAccessNotes] = useState("");
  const [showAccess, setShowAccess] = useState(false);

  const [draftId, setDraftId] = useState<string | undefined>(initialDraftId);
  const [revision, setRevision] = useState<number | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saveError, setSaveError] = useState("");

  const [load, setLoad] = useState<"loading" | "ready" | "missing" | "submitted" | "error">(initialDraftId ? "loading" : "ready");
  const [loadError, setLoadError] = useState("");
  const [submittedJobId, setSubmittedJobId] = useState<string | null>(null);

  const [scanState, setScanState] = useState<"idle" | "running" | "done" | "error">("idle");
  const [scanMessage, setScanMessage] = useState("");
  const [progress, setProgress] = useState<RequestScanUpdate | null>(null);
  const bookmarkHref = useBookmarkletHref();
  const [manualUrl, setManualUrl] = useState("");
  const [manualError, setManualError] = useState("");
  const [showManual, setShowManual] = useState(false);
  const scanGeneration = useRef(0);
  const scopeFields = useRef({ targetUrl, environment });
  scopeFields.current = { targetUrl, environment };
  const decision = useRef<((choice: ScanDecision | { action: "poll" } | null) => void) | null>(null);
  const scanAbortRef = useRef<AbortController | null>(null);
  const activeScanRef = useRef<ScanJob | null>(null);
  const scopeItemsRef = useRef(scopeItems);
  scopeItemsRef.current = scopeItems;

  const [busy, setBusy] = useState<"submit" | "confirm" | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const [pendingSubmit, setPendingSubmit] = useState<PendingSubmit | null>(null);

  const formPanelRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pendingKey = `qa-draft-pending:${user.id}`;
  const submitKey = `qa-submit-pending:${user.id}`;

  const applyDraft = useCallback((draft: Draft) => {
    const data = draft.data;
    setDraftId(draft.draftId);
    setRevision(draft.revision);
    setSavedAt(draft.updatedAt);
    setTargetUrl(data.targetUrl ?? "");
    setEnvironment(data.environment ?? "staging");
    const savedScope = [...(data.scopeUrls ?? [])];
    setScopeItems(draftScopeItems(savedScope));
    setScopeContext(savedScope.length > 0 ? { targetUrl: (data.targetUrl ?? "").trim(), environment: data.environment ?? "staging" } : null);
    setScopeError("");
    setEditingIndex(null);
    setScanState("idle");
    setScanMessage("");
    setProgress(null);
    setShowManual(false);
    setCriteria(data.acceptanceCriteria && data.acceptanceCriteria.length > 0 ? [...data.acceptanceCriteria] : [""]);
    setSuggestions(data.suggestions ?? "");
    setProhibitions(data.prohibitions ?? "");
    const loadedDeliverables = data.deliverables ? [...data.deliverables] : [];
    setPicked(loadedDeliverables);
    if (loadedDeliverables.some(kind => kind !== "test_case")) {
      setShowExtraDeliverables(true);
    }
    setAccessRequiresLogin(data.accessRequiresLogin ?? false);
    setAccessNotes(data.accessNotes ?? "");
    setShowAccess(Boolean(data.accessRequiresLogin) || Boolean((data.accessNotes ?? "").trim()));
    setConflict(false);
    setSaveError("");
  }, []);

  useEffect(() => {
    if (!initialDraftId) return;
    let cancelled = false;
    setLoad("loading");
    apiRequest<{ draft: Draft }>(`/drafts/${encodeURIComponent(initialDraftId)}`, { signal })
      .then(({ draft }) => {
        if (cancelled) return;
        if (draft.jobId) {
          setSubmittedJobId(draft.jobId);
          setLoad("submitted");
          return;
        }
        applyDraft(draft);
        setLoad("ready");
      })
      .catch(error => {
        if (cancelled) return;
        if (onAuthFailure(error)) return;
        if (error instanceof HttpError && error.status === 404) {
          setLoad("missing");
          return;
        }
        setLoadError(errorText(error));
        setLoad("error");
      });
    return () => { cancelled = true; };
  }, [initialDraftId, signal, applyDraft, onAuthFailure]);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(pendingKey);
      if (raw) {
        const parsed = JSON.parse(raw) as PendingDraft;
        if (typeof parsed?.key === "string" && parsed.data) setPendingDraft(parsed);
      }
      const rawSubmit = sessionStorage.getItem(submitKey);
      if (rawSubmit) {
        const parsed = JSON.parse(rawSubmit) as PendingSubmit;
        if (typeof parsed?.draftId === "string" && typeof parsed.revision === "number") setPendingSubmit(parsed);
      }
    } catch { /* penyimpanan sesi tidak tersedia; lanjut tanpa pemulihan */ }
  }, [pendingKey, submitKey]);

  // Cancel an active scan when the wizard unmounts.
  useEffect(() => () => {
    decision.current?.(null);
    scanAbortRef.current?.abort();
    if (activeScanRef.current) cancelRequestScan(activeScanRef.current);
    activeScanRef.current = null;
  }, []);

  // URL or environment changed while a scan runs: abort polling and cancel the worker scan.
  useEffect(() => {
    if (!activeScanRef.current) return;
    scanGeneration.current += 1;
    decision.current?.(null);
    scanAbortRef.current?.abort();
    cancelRequestScan(activeScanRef.current);
    activeScanRef.current = null;
    setProgress(null);
    setScanState("idle");
  }, [targetUrl, environment]);

  const scopeUrls = selectedScopeUrls(scopeItems);
  const resetPending = scopeResetPending(scopeItems.length > 0, scopeContext, { targetUrl, environment });
  const cleanScope = () => scopeUrls.map(value => value.trim()).filter(Boolean);
  const cleanCriteria = () => criteria.map(value => value.trim()).filter(Boolean);

  function buildDraftData(): DraftData {
    const data: DraftData = { environment, accessRequiresLogin, accessNotes: accessNotes.trim() };
    const target = targetUrl.trim();
    if (target) data.targetUrl = target;
    const urls = cleanScope();
    if (urls.length > 0) data.scopeUrls = urls;
    const list = cleanCriteria();
    if (list.length > 0) data.acceptanceCriteria = list;
    const focus = suggestions.trim();
    if (focus) data.suggestions = focus;
    const blocked = prohibitions.trim();
    if (blocked) data.prohibitions = blocked;
    if (picked.length > 0) data.deliverables = picked;
    return data;
  }

  function buildSubmission(): Submission {
    return {
      targetUrl: targetUrl.trim(),
      environment,
      scopeUrls: cleanScope(),
      acceptanceCriteria: cleanCriteria(),
      suggestions: suggestions.trim(),
      prohibitions: prohibitions.trim(),
      deliverables: picked,
      accessRequiresLogin,
      accessNotes: accessNotes.trim(),
    };
  }

  function stepIssue(index: number): string | null {
    if (index === 0) {
      if (!requestUrl.safeParse(targetUrl.trim()).success) return "Masukkan URL awal HTTP(S) lengkap, tanpa kredensial atau fragmen.";
      const accessIssue = accessNotesIssue(accessNotes);
      if (accessIssue) return accessIssue;
      return null;
    }
    if (index === 1) {
      const urls = cleanScope();
      if (urls.length === 0) return "Pilih minimal satu URL cakupan, atau tambahkan URL manual.";
      if (urls.length > MAX_SCOPE_URLS) return `Cakupan maksimal ${MAX_SCOPE_URLS} URL.`;
      for (const url of urls) {
        if (!scopeUrl.safeParse(url).success) return `URL cakupan belum valid: ${url}`;
      }
      if (new Set(urls.map(url => new URL(url).href)).size !== urls.length) return "Ada URL cakupan yang sama.";
      return null;
    }
    if (index === 2) {
      if (picked.length === 0) return "Pilih minimal satu deliverable.";
      const list = cleanCriteria();
      if (list.length === 0) return "Isi minimal satu kriteria penerimaan.";
      if (list.length > 10) return "Kriteria penerimaan maksimal 10.";
      if (list.some(item => item.length > 500)) return "Setiap kriteria penerimaan maksimal 500 karakter.";
      if (suggestions.trim().length > 2000) return "Fokus pengujian maksimal 2.000 karakter.";
      if (prohibitions.trim().length > 2000) return "Larangan pengujian maksimal 2.000 karakter.";
      return null;
    }
    return null;
  }

  function focusHeading() {
    window.requestAnimationFrame(() => {
      formPanelRef.current?.scrollTo({ top: 0 });
      headingRef.current?.focus({ preventScroll: true });
    });
  }

  function goTo(index: number, skipValidation = false) {
    if (index > 0 && resetPending) {
      setStep(0);
      setStepError(RESET_PENDING_MESSAGE);
      focusHeading();
      return;
    }
    if (!skipValidation) {
      for (let cursor = 0; cursor < index; cursor++) {
        const issue = stepIssue(cursor);
        if (issue) {
          if (cursor === 0) setShowAccess(true);
          setStep(cursor);
          setStepError(issue);
          focusHeading();
          return;
        }
      }
    }
    setStep(index);
    setStepError("");
    focusHeading();
  }

  async function saveDraft(data: DraftData, silent = false): Promise<Draft | null> {
    if (saving) return null;
    const accessIssue = accessNotesIssue(accessNotes);
    if (accessIssue) {
      setShowAccess(true);
      setSaveError(accessIssue);
      return null;
    }
    const parsed = draftDataSchema.safeParse(data);
    if (!parsed.success) {
      setSaveError("Isian draf belum sah. Periksa kembali sebelum menyimpan.");
      return null;
    }
    setSaving(true);
    setSaveError("");
    try {
      if (draftId && revision !== null) {
        const result = await call<{ draft: Draft }>(`/drafts/${encodeURIComponent(draftId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision, data: parsed.data }),
        });
        setRevision(result.draft.revision);
        setSavedAt(result.draft.updatedAt);
        setConflict(false);
        if (!silent) setNotice({ kind: "info", text: "Draf tersimpan." });
        return result.draft;
      }
      const key = crypto.randomUUID();
      try { sessionStorage.setItem(pendingKey, JSON.stringify({ key, data: parsed.data } satisfies PendingDraft)); }
      catch { /* pemulihan tidak tersedia; penyimpanan tetap dicoba */ }
      const result = await call<{ draft: Draft }>("/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(parsed.data),
      });
      try { sessionStorage.removeItem(pendingKey); } catch { /* abaikan */ }
      setPendingDraft(null);
      setDraftId(result.draft.draftId);
      setRevision(result.draft.revision);
      setSavedAt(result.draft.updatedAt);
      setConflict(false);
      try { window.history.replaceState(null, "", `/permintaan/${result.draft.draftId}`); }
      catch { /* URL tidak dapat diperbarui; draf tetap ada di daftar */ }
      if (!silent) setNotice({ kind: "info", text: "Draf tersimpan. Kamu bisa melanjutkannya nanti." });
      return result.draft;
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return null;
      if (caught instanceof HttpError && caught.status === 409) {
        setConflict(true);
        setSaveError("Draf di server sudah berubah. Muat versi server sebelum menyimpan lagi.");
        return null;
      }
      if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500) {
        try { sessionStorage.removeItem(pendingKey); } catch { /* abaikan */ }
        setPendingDraft(null);
        setSaveError(`Draf tidak tersimpan. ${errorText(caught)}`);
        return null;
      }
      setSaveError("Hasil penyimpanan belum pasti. Isian tetap di layar ini; simpan ulang untuk mencoba lagi.");
      try {
        const raw = sessionStorage.getItem(pendingKey);
        if (raw) setPendingDraft(JSON.parse(raw) as PendingDraft);
      } catch { /* pemulihan tidak tersedia */ }
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function replayPending() {
    if (!pendingDraft) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await call<{ draft: Draft }>("/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": pendingDraft.key },
        body: JSON.stringify(pendingDraft.data),
      });
      try { sessionStorage.removeItem(pendingKey); } catch { /* abaikan */ }
      setPendingDraft(null);
      setDraftId(result.draft.draftId);
      setRevision(result.draft.revision);
      setSavedAt(result.draft.updatedAt);
      setNotice({ kind: "info", text: "Draf tersimpan." });
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setSaveError(`Draf masih belum tersimpan. ${errorText(caught)}`);
    } finally {
      setSaving(false);
    }
  }

  async function reloadFromServer() {
    if (!draftId) return;
    setSaving(true);
    setSaveError("");
    try {
      const result = await call<{ draft: Draft }>(`/drafts/${encodeURIComponent(draftId)}`);
      if (result.draft.jobId) {
        setSubmittedJobId(result.draft.jobId);
        setLoad("submitted");
        return;
      }
      setRevision(result.draft.revision);
      setConflict(false);
      setNotice({ kind: "info", text: `Revisi server (${result.draft.revision}) diterapkan. Isian di layar dipertahankan; menyimpan akan menggantikan isi server dengan isian ini.` });
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      setSaveError(`Versi server belum dapat dimuat. ${errorText(caught)}`);
    } finally {
      setSaving(false);
    }
  }

  async function dispatchJobAndOpen(jobId: string) {
    try {
      await call<JobResponse>(`/jobs/${encodeURIComponent(jobId)}/dispatch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      // Job sudah tersimpan dan dibekukan; arahkan ke halaman detail agar pengguna bisa memakai tombol pemulihan.
    }
    if (!signal.aborted) {
      router.push(`/job/${jobId}`);
    }
  }

  async function submitRequest() {
    if (busy) return;
    if (resetPending) {
      setStep(0);
      setStepError(RESET_PENDING_MESSAGE);
      focusHeading();
      return;
    }
    const accessIssue = accessNotesIssue(accessNotes);
    if (accessIssue) {
      setShowAccess(true);
      setStep(0);
      setStepError(accessIssue);
      focusHeading();
      return;
    }
    const parsed = submissionSchema.safeParse(buildSubmission());
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? "");
      const accessField = field === "accessRequiresLogin" || field === "accessNotes";
      if (stepTargetFor(field) === 0) setShowAccess(true);
      const target = stepTargetFor(field);
      setStep(target);
      setStepError(accessField ? accessNotesIssue(accessNotes) ?? "Periksa kebutuhan akses." : "Periksa isian wajib sebelum mengirim permintaan.");
      focusHeading();
      return;
    }
    setBusy("submit");
    setSubmitError("");
    try {
      const saved = await saveDraft(parsed.data, true);
      if (!saved) {
        setBusy(null);
        return;
      }
      const result = await call<JobResponse>(`/drafts/${encodeURIComponent(saved.draftId)}/submit`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: saved.revision }),
      });
      try { sessionStorage.removeItem(submitKey); } catch { /* abaikan */ }
      setPendingSubmit(null);
      await dispatchJobAndOpen(result.job.jobId);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.status === 409) {
        setConflict(true);
        setSubmitError("Draf sudah berubah di server. Muat versi server, lalu kirim lagi.");
      } else if (caught instanceof HttpError && caught.status >= 400 && caught.status < 500) {
        setSubmitError(`Permintaan belum terkirim. ${errorText(caught)}`);
      } else if (draftId && revision !== null) {
        const pending = { draftId, revision };
        setPendingSubmit(pending);
        try { sessionStorage.setItem(submitKey, JSON.stringify(pending)); } catch { /* abaikan */ }
        setSubmitError("Pengiriman belum terkonfirmasi. Permintaan mungkin sudah dibuat; konfirmasi ulang sebelum mencoba cara lain.");
      } else {
        setSubmitError("Pengiriman belum terkonfirmasi. Muat daftar permintaan untuk memeriksa hasilnya.");
      }
    } finally {
      setBusy(null);
    }
  }

  async function confirmSubmit(pending: PendingSubmit) {
    if (busy) return;
    setBusy("confirm");
    setSubmitError("");
    try {
      const result = await call<JobResponse>(`/drafts/${encodeURIComponent(pending.draftId)}/submit`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: pending.revision }),
      });
      try { sessionStorage.removeItem(submitKey); } catch { /* abaikan */ }
      setPendingSubmit(null);
      await dispatchJobAndOpen(result.job.jobId);
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.status === 409) {
        try { sessionStorage.removeItem(submitKey); } catch { /* abaikan */ }
        setPendingSubmit(null);
        setSubmitError("Permintaan ini tampaknya sudah dikirim, atau draf berubah di server. Buka ringkasan untuk memeriksa status terbaru sebelum mencoba lagi.");
      } else {
        setSubmitError(`Status pengiriman masih belum pasti. ${errorText(caught)}`);
      }
    } finally {
      setBusy(null);
    }
  }

  function waitForScan(update: RequestScanUpdate, scanSignal: AbortSignal) {
    type Next = ScanDecision | { action: "poll" } | null;
    return new Promise<Next>(resolve => {
      function complete(choice: Next) {
        clearTimeout(timer);
        decision.current = null;
        scanSignal.removeEventListener("abort", abort);
        resolve(choice);
      }
      const abort = () => complete(null);
      const timer = setTimeout(() => complete({ action: "poll" }), update.status === "running" ? 700 : 20_000);
      scanSignal.addEventListener("abort", abort, { once: true });
      decision.current = complete;
    });
  }

  function cancelScan() {
    scanGeneration.current += 1;
    decision.current?.(null);
    scanAbortRef.current?.abort();
    if (activeScanRef.current) cancelRequestScan(activeScanRef.current);
    activeScanRef.current = null;
    setProgress(null);
    setScanState("done");
    setScanMessage("Scan dibatalkan. Daftar URL yang ada tidak berubah.");
  }

  async function scan() {
    const target = targetUrl.trim();
    if (resetPending) {
      setStep(0);
      setStepError(RESET_PENDING_MESSAGE);
      focusHeading();
      return;
    }
    if (!requestUrl.safeParse(target).success) {
      setScanState("error");
      setScanMessage("Isi URL awal yang valid di langkah pertama sebelum memindai.");
      return;
    }
    if (scanState === "running") return;
    const generation = ++scanGeneration.current;
    const scannedTarget = target;
    const scannedEnvironment = environment;
    setScanState("running");
    setScanMessage("");
    setScopeError("");

    // The scan endpoint binds to draftId + revision, so save the current form first.
    const saved = await saveDraft(buildDraftData(), true);
    if (!saved) {
      if (signal.aborted || generation !== scanGeneration.current) return;
      setScanState("error");
      setScanMessage("Draf belum dapat disimpan. Perbaiki isian atau muat versi server terbaru sebelum memindai.");
      return;
    }
    if (generation !== scanGeneration.current || signal.aborted) {
      if (!signal.aborted && generation === scanGeneration.current) setScanState("idle");
      return;
    }
    if (scopeFields.current.targetUrl.trim() !== scannedTarget || scopeFields.current.environment !== scannedEnvironment) {
      setScanState("idle");
      return;
    }
    if (step !== 1) {
      setStep(1);
      focusHeading();
    }

    const job: ScanJob = { draftId: saved.draftId, revision: saved.revision, scanId: crypto.randomUUID() };
    const controller = new AbortController();
    scanAbortRef.current = controller;
    activeScanRef.current = job;
    const scanSignal = AbortSignal.any([controller.signal, signal]);
    let done = false;
    let result: RequestScanUpdate | undefined;
    try {
      let update: RequestScanUpdate;
      try {
        update = await requestScanUpdate(job.draftId, { revision: job.revision, scanId: job.scanId, action: "begin" }, scanSignal);
      } catch (caught) {
        if (scanSignal.aborted || onAuthFailure(caught) || generation !== scanGeneration.current) return;
        if (!shouldFallbackScan(caught)) throw caught;
        update = await fallbackDiscoveryScan(scannedTarget, job, scanSignal);
      }
      while (true) {
        if (scanSignal.aborted || generation !== scanGeneration.current) return;
        if (scopeFields.current.targetUrl.trim() !== scannedTarget || scopeFields.current.environment !== scannedEnvironment) return;
        if (update.status === "cancelled") {
          done = true;
          setScanState("idle");
          setScanMessage("Scan dibatalkan. Daftar URL yang ada tidak berubah.");
          return;
        }
        if (update.status === "finished") {
          done = true;
          result = update;
          break;
        }
        setProgress(update);
        const choice = await waitForScan(update, scanSignal);
        if (!choice || scanSignal.aborted || generation !== scanGeneration.current) return;
        // Keep the login form mounted while polling, or typed values would be lost.
        if (choice.action !== "poll") setProgress({ ...update, status: "running", publicKey: undefined });
        const command = choice.action === "resume"
          ? { revision: job.revision, scanId: job.scanId, action: "resume", envelope: choice.envelope }
          : { revision: job.revision, scanId: job.scanId, action: choice.action };
        try {
          update = await requestScanUpdate(job.draftId, command, scanSignal);
        } catch (caught) {
          if (scanSignal.aborted || onAuthFailure(caught) || generation !== scanGeneration.current) return;
          // Never send a login envelope anywhere else: no discovery fallback for resume.
          if (choice.action === "resume") {
            setScanState("error");
            setScanMessage("Login tidak dapat dikirim karena layanan Deep Scan tidak tersedia. Pakai hasil saat ini atau tambahkan URL manual di bawah.");
            return;
          }
          if (!shouldFallbackScan(caught)) throw caught;
          update = await fallbackDiscoveryScan(scannedTarget, job, scanSignal);
        }
      }
    } catch (caught) {
      if (scanSignal.aborted || onAuthFailure(caught) || generation !== scanGeneration.current) return;
      setScanState("error");
      if (caught instanceof HttpError && caught.code === "SCAN_BUSY") {
        setScanMessage("Scan lain masih berjalan. Tunggu sebentar, lalu coba Scan target lagi, atau tambahkan URL manual.");
      } else if (caught instanceof HttpError && caught.code === "REVISION_CONFLICT") {
        setConflict(true);
        setScanMessage("Draf sudah berubah di server. Muat versi server terbaru sebelum memindai lagi.");
      } else if (caught instanceof HttpError && (caught.code === "DISCOVERY_TARGET_DENIED" || caught.code === "DISCOVERY_UNAVAILABLE")) {
        setScanMessage("Halaman publik tidak dapat dipindai. Lanjutkan dengan URL manual di bawah.");
      } else {
        setScanMessage(`Pemindaian gagal. ${errorText(caught)} Kamu tetap bisa menambah URL manual.`);
      }
      return;
    } finally {
      setProgress(null);
      if (activeScanRef.current?.scanId === job.scanId) {
        activeScanRef.current = null;
        if (!done) cancelRequestScan(job);
      }
      if (scanAbortRef.current === controller) scanAbortRef.current = null;
    }
    if (!result || scanSignal.aborted || generation !== scanGeneration.current) return;
    if (scopeFields.current.targetUrl.trim() !== scannedTarget || scopeFields.current.environment !== scannedEnvironment) return;
    const mergeResult = mergeScopeItems(scopeItemsRef.current, result.candidates);
    scopeItemsRef.current = mergeResult.items;
    setScopeItems(mergeResult.items);
    setScopeContext({ targetUrl: scannedTarget, environment: scannedEnvironment });
    setScanState("done");
    setScanMessage(scanResultMessage(result, mergeResult.truncated));
  }

  function markScopeContext() {
    if (!scopeContext) setScopeContext({ targetUrl: targetUrl.trim(), environment });
  }

  function toggleScope(index: number) {
    const result = toggleScopeItem(scopeItems, index);
    setScopeItems(result.items);
    setScopeError(result.error ?? "");
    setManualError("");
    markScopeContext();
  }

  function startEdit(index: number) {
    const item = scopeItems[index];
    if (!item) return;
    setEditingIndex(index);
    setEditValue(item.url);
    setEditError("");
    setScopeError("");
  }

  function cancelEdit() {
    setEditingIndex(null);
    setEditValue("");
    setEditError("");
  }

  function saveEdit() {
    if (editingIndex === null) return;
    const result = editScopeItem(scopeItems, editingIndex, editValue);
    if (result.error) {
      setEditError(result.error);
      return;
    }
    setScopeItems(result.items);
    cancelEdit();
    setManualError("");
    markScopeContext();
  }

  function removeScope(index: number) {
    setScopeItems(current => current.filter((_, position) => position !== index));
    setEditingIndex(current => current === null ? null : current === index ? null : current > index ? current - 1 : current);
    setScopeError("");
    setManualError("");
  }

  function addManual() {
    const result = addManualScopeItem(scopeItems, manualUrl, targetUrl);
    if (result.error) {
      setManualError(result.error);
      return;
    }
    setScopeItems(result.items);
    markScopeContext();
    setManualUrl("");
    setManualError("");
    setScopeError("");
  }

  function confirmScopeReset() {
    scanGeneration.current += 1;
    scanAbortRef.current?.abort();
    if (activeScanRef.current) cancelRequestScan(activeScanRef.current);
    activeScanRef.current = null;
    setProgress(null);
    setScopeItems([]);
    setScopeContext({ targetUrl: targetUrl.trim(), environment });
    setScanState("idle");
    setScanMessage("");
    setScopeError("");
    setManualError("");
    setEditingIndex(null);
    setManualUrl("");
    setNotice({ kind: "info", text: "Cakupan URL lama dikosongkan karena URL awal atau environment berubah." });
  }

  function cancelScopeReset() {
    if (!scopeContext) return;
    setTargetUrl(scopeContext.targetUrl);
    setEnvironment(scopeContext.environment);
    setStepError("");
  }

  function updateCriterion(index: number, value: string) {
    setCriteria(current => current.map((item, position) => position === index ? value : item));
  }

  function addCriterion() {
    setCriteria(current => current.length >= 10 ? current : [...current, ""]);
  }

  function removeCriterion(index: number) {
    setCriteria(current => current.length === 1 ? [""] : current.filter((_, position) => position !== index));
  }

  function toggleDeliverable(kind: DeliverableKind) {
    setPicked(current => current.includes(kind) ? current.filter(item => item !== kind) : [...current, kind]);
  }

  if (load === "loading") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <EmptyState bare style={{ padding: "64px 24px" }} role="status" icon={<Spinner size={18} />} title="Memuat draf…" />
      </DashboardShell>
    );
  }

  if (load === "missing") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <Card as="section" className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="missing-title">
          <p className="eyebrow">DRAF</p>
          <h1 id="missing-title">Draf tidak ditemukan</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">Draf ini tidak tersedia untuk akunmu, atau sudah dihapus. Draf hanya bisa dibuka oleh pemilik akun.</p>
          <div className="actions"><ButtonLink size="lg" href="/">Kembali ke ringkasan</ButtonLink></div>
        </Card>
      </DashboardShell>
    );
  }

  if (load === "error") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <Card as="section" className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="error-title">
          <p className="eyebrow">DRAF</p>
          <h1 id="error-title">Draf belum dapat dimuat</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">{loadError}</p>
          <div className="actions">
            <Button type="button" size="lg" onClick={() => window.location.reload()}>Coba lagi</Button>
            <ButtonLink variant="secondary" size="lg" href="/">Kembali ke ringkasan</ButtonLink>
          </div>
        </Card>
      </DashboardShell>
    );
  }

  if (load === "submitted") {
    return (
      <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout}>
        <Card as="section" className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="submitted-title">
          <p className="eyebrow">DRAF</p>
          <h1 id="submitted-title">Draf sudah dikirim</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">Draf ini sudah menjadi permintaan QA dan tidak bisa diubah lagi. Pantau status dan hasilnya di halaman detail.</p>
          <div className="actions">
            <ButtonLink size="lg" href={submittedJobId ? `/job/${submittedJobId}` : "/"}>Buka detail</ButtonLink>
            <ButtonLink variant="secondary" size="lg" href="/">Kembali ke ringkasan</ButtonLink>
          </div>
        </Card>
      </DashboardShell>
    );
  }

  const testCaseSelected = picked.includes("test_case");
  let scanOrigin = targetUrl.trim();
  try { scanOrigin = new URL(scanOrigin).origin; } catch { /* keep raw value for the panel */ }

  return (
    <DashboardShell active="generate" userEmail={user.email} onLogout={onLogout} containContentScroll>
      <section className="page-header shrink-0" aria-labelledby="wizard-page-title">
        <div className="page-header-copy">
          <h1 id="wizard-page-title">{draftId ? "Lanjutkan Generate Test Case" : "Generate Test Case"}</h1>
        </div>
        <div className="page-header-actions">
          <ButtonLink size="lg" icon={<IconClock size={15} />} href="/permintaan/riwayat">

            Riwayat Test Case
          </ButtonLink>
        </div>
      </section>

      <div className="grid min-h-0 flex-1 grid-cols-[256px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-[20px] max-lg:grid-cols-1 max-lg:grid-rows-[auto_minmax(0,1fr)] max-md:gap-[10px]">
        <nav className="min-w-0 self-start" aria-label="Langkah generate test case">
          <WizardSteps steps={stepList} current={step} onSelect={goTo} />
          <p className="foot-note">Draf dapat disimpan kapan saja di akunmu, termasuk saat baru terisi sebagian.</p>
        </nav>

        <Card as="section" ref={element => { formPanelRef.current = element; }} className="min-h-0 min-w-0 overflow-y-auto overscroll-y-contain panel p-[26px] max-md:p-[16px]" aria-labelledby="step-title" tabIndex={0}>
          <div className="pb-[18px] mb-[20px] border-b border-border">
            <div className="flex flex-wrap items-baseline justify-between gap-[10px]">
              <h2 className="text-[18px] font-medium tracking-[-0.02em] focus:outline-none" id="step-title" ref={headingRef} tabIndex={-1}>{stepList[step].title}</h2>
              <span className="text-[12px] font-medium text-muted tabular-nums">Langkah {step + 1} dari {stepList.length}</span>
            </div>
            <p className="mt-[6px] mb-0 text-muted text-[13px]">{
              step === 0 ? "Tentukan URL awal dan konteks environment. Kredensial tidak pernah disimpan di draf."
                : step === 1 ? "Pindai halaman publik dari HTML awal untuk menemukan kandidat, lalu tambah URL manual bila ada yang terlewat."
                  : step === 2 ? "Atur fokus dan larangan pengujian, isi kriteria penerimaan, serta pilih format output."
                    : "Periksa ringkasan per bagian. Setelah dikirim, permintaan dibekukan dan langsung dikirim ke agent QA."
            }</p>
          </div>

          {notice && <div className={`banner banner-${notice.kind === "error" ? "error" : "info"}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</div>}
          {saveError && (
            <div className="banner banner-error" role="alert">
              <p>{saveError}</p>
              {conflict && draftId && <Button type="button" variant="secondary" onClick={() => void reloadFromServer()} disabled={saving}>Muat versi server</Button>}
            </div>
          )}
          {pendingDraft && !draftId && (
            <div className="banner banner-warn" role="status">
              <p><strong>Penyimpanan draf sebelumnya belum terkonfirmasi.</strong> Isian yang sama bisa disimpan ulang tanpa membuat draf ganda.</p>
              <Button type="button" variant="secondary" onClick={() => void replayPending()} disabled={saving}>{saving ? "Menyimpan…" : "Simpan ulang draf"}</Button>
            </div>
          )}
          {pendingSubmit && (
            <div className="banner banner-warn" role="alert">
              <p><strong>Pengiriman sebelumnya belum terkonfirmasi.</strong> Konfirmasi ulang memakai permintaan yang sama, jadi tidak membuat permintaan ganda.</p>
              <Button type="button" onClick={() => void confirmSubmit(pendingSubmit)} disabled={busy !== null}>{busy === "confirm" ? "Memeriksa…" : "Konfirmasi pengiriman"}</Button>
            </div>
          )}
          {submitError && (
            <div className="banner banner-error" role="alert">
              <p>{submitError}</p>
              <div className="actions">
                {conflict && draftId && <Button type="button" variant="secondary" onClick={() => void reloadFromServer()} disabled={saving}>Muat versi server</Button>}
                <ButtonLink variant="ghost" size="sm" href="/">Buka ringkasan</ButtonLink>
              </div>
            </div>
          )}

          {stepError && <p className="banner banner-error" role="alert">{stepError}</p>}

          {resetPending && (
            <div className="banner banner-warn" role="alert">
              <p><strong>URL awal atau environment berubah.</strong> Hasil scan dan URL terpilih yang lama akan direset agar cocok dengan konteks baru.</p>
              <div className="actions">
                <Button type="button" onClick={confirmScopeReset}>Setujui reset cakupan</Button>
                <Button type="button" variant="secondary" onClick={cancelScopeReset}>Batalkan perubahan</Button>
              </div>
            </div>
          )}

          {step === 0 && (
            <div>
              <div className="two-col-fields grid-cols-1 md:grid-cols-[minmax(0,1fr)_14rem]">
                <div className="field">
                  <label className="field-label" htmlFor="target">URL awal <span className="required">*</span></label>
                  <TextField
                    id="target" inputClassName="!font-mono" type="url" inputMode="url" maxLength={2048}
                    value={targetUrl} onChange={event => setTargetUrl(event.target.value)}
                    placeholder="https://aplikasi.contoh.id/halaman"
                    aria-invalid={stepError ? true : undefined}
                    aria-describedby="target-help"
                  />
                  <p className="help" id="target-help">Gunakan URL HTTP(S) lengkap tanpa kredensial atau fragmen. Contoh: https://aplikasi.contoh.id/halaman.</p>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="environment">Environment</label>
                  <Select
                    id="environment"
                    value={environment}
                    onChange={value => setEnvironment(value as Submission["environment"])}
                    options={environmentOptions.map(option => ({ value: option.value, label: option.label }))}
                  />
                </div>
              </div>

              <section className="field border border-border rounded-lg bg-surface-subtle p-[16px]" aria-labelledby="access-title">
                <div className="flex flex-wrap items-center justify-between gap-[10px]">
                  <div className="min-w-0">
                    <span className="field-label" id="access-title">Kebutuhan akses</span>
                    <p className="help mt-[2px] mb-0">Opsional. Isian tetap tersimpan saat bagian ini ditutup.</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-[8px]">
                    <Badge size="md">{accessRequiresLogin ? "Perlu login" : "Tanpa login"}</Badge>
                    <Button type="button" variant="ghost" size="sm" aria-expanded={showAccess} aria-controls="access-body"
                      onClick={() => setShowAccess(current => !current)}>
                      {showAccess ? "Tutup" : "Buka"}
                    </Button>
                  </div>
                </div>

                {showAccess && (
                  <div id="access-body" className="mt-[14px] border-t border-border pt-[14px]">
                    <Checkbox className="mb-[14px]" label="Sebagian halaman perlu login untuk diuji" checked={accessRequiresLogin} onChange={event => setAccessRequiresLogin(event.target.checked)} />
                    <label className="field-label" htmlFor="access-notes">Petunjuk akses nonrahasia</label>
                    <TextArea
                      id="access-notes" minRows={3} maxLength={1000}
                      value={accessNotes} onChange={event => setAccessNotes(event.target.value)}
                      placeholder="Contoh: minta akun uji pembeli lewat kanal internal; jangan ubah data pelanggan."
                      aria-describedby={accessNotesIssue(accessNotes) ? "access-notes-help access-notes-error" : "access-notes-help"}
                      aria-invalid={accessNotesIssue(accessNotes) ? true : undefined}
                    />
                    <p className="help" id="access-notes-help">
                      Tersimpan di draf dan ikut dikirim ke agent QA. Jangan tulis kata sandi, token, atau kunci API di sini; isian seperti itu ditolak.
                    </p>
                    {accessNotesIssue(accessNotes) && <p className="error-text" id="access-notes-error" role="alert">{accessNotesIssue(accessNotes)}</p>}
                    <p className="help text-right tabular-nums">{accessNotes.trim().length} dari 1.000 karakter</p>
                  </div>
                )}
              </section>
            </div>
          )}

          {step === 1 && (
            <div>
              <div className="flex items-center gap-[14px] flex-wrap m-0 mb-[14px] px-[16px] py-[14px] border border-border rounded-lg bg-surface-subtle">
                <Button type="button" onClick={() => void scan()} disabled={scanState === "running"}>
                  {scanState === "running" ? "Memindai…" : "Scan target"}
                </Button>
                {bookmarkHref && <ScanImportHint href={bookmarkHref} />}
              </div>

              {scanState === "running" && (
                <ScanProgressPanel
                  update={progress}
                  origin={scanOrigin}
                  decide={choice => decision.current?.(choice)}
                  cancel={cancelScan}
                />
              )}

              {scanMessage && (
                <div className={`banner ${scanState === "error" ? "banner-error" : "banner-info"}`} role={scanState === "error" ? "alert" : "status"}>
                  {scanMessage}
                </div>
              )}

              <div className="field">
                <div className="field-label-row">
                  <span className="field-label">Daftar URL ({scopeUrls.length} dipilih dari {scopeItems.length})</span>
                  <span className="text-[12px] text-muted tabular-nums">Maks. {MAX_SCOPE_URLS} URL</span>
                </div>

                {scopeItems.length === 0 ? (
                  <p className="empty-inline-box text-[13px] text-muted">
                    Belum ada URL. Klik <strong>Scan target</strong> di atas untuk memindai halaman awal, atau tambahkan URL manual di bawah.
                  </p>
                ) : (
                  <ul className="m-0 list-none divide-y divide-border rounded-lg border border-border bg-surface p-0">
                    {scopeItems.map((item, index) => (
                      <li key={`${item.url}-${index}`} className="px-[14px] py-[10px]">
                        {editingIndex === index ? (
                          <div>
                            <div className="flex flex-wrap items-center gap-[8px]">
                              <TextField
                                className="min-w-0 flex-1"
                                inputClassName="!font-mono"
                                value={editValue}
                                onChange={event => setEditValue(event.target.value)}
                                maxLength={2048}
                                aria-invalid={editError ? true : undefined}
                                onKeyDown={event => {
                                  if (event.key === "Enter") { event.preventDefault(); saveEdit(); }
                                  else if (event.key === "Escape") { event.preventDefault(); cancelEdit(); }
                                }}
                              />
                              <Button type="button" onClick={saveEdit}>Simpan</Button>
                              <Button type="button" variant="secondary" onClick={cancelEdit}>Batal</Button>
                            </div>
                            {editError && <p className="error-text mt-[6px]" role="alert">{editError}</p>}
                          </div>
                        ) : (
                          <div className="flex items-start justify-between gap-[10px]">
                            <Checkbox
                              className="flex-1 min-w-0"
                              checked={item.selected}
                              onChange={() => toggleScope(index)}
                              label={
                                <span className="flex flex-wrap items-center gap-[6px]">
                                  <span className="mono text-[13px] [overflow-wrap:anywhere]">{item.url}</span>
                                  <Badge size="md">{scopeSourceLabel[item.source]}</Badge>
                                </span>
                              }
                            />
                            <div className="flex shrink-0 flex-wrap gap-[6px]">
                              <Button type="button" variant="secondary" size="sm" onClick={() => startEdit(index)}>Edit</Button>
                              <Button type="button" variant="secondary" size="sm" onClick={() => removeScope(index)}>Hapus</Button>
                            </div>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {scopeError && <p className="error-text mt-[8px]" role="alert">{scopeError}</p>}
              </div>

              <div className="rounded-lg border border-border bg-surface-subtle p-[16px]">
                <div className="flex flex-wrap items-center justify-between gap-[10px]">
                  <div>
                    <strong className="block text-[13px] text-ink">Tambah URL manual</strong>
                    <span className="block text-[12px] text-muted">Tambahkan URL yang tidak tertangkap scan, termasuk fragmen #fitur.</span>
                  </div>
                  <Button
                    type="button" variant="secondary" icon={<IconPlus size={14} />}
                    aria-expanded={showManual} aria-controls="manual-form"
                    onClick={() => setShowManual(current => !current)}
                  >
                    {showManual ? "Tutup form" : "Tambah manual"}
                  </Button>
                </div>

                {showManual && (
                  <form id="manual-form" className="mt-[16px] border-t border-border pt-[16px]" onSubmit={event => { event.preventDefault(); addManual(); }}>
                    <div className="field">
                      <label className="field-label" htmlFor="manual-url">URL cakupan</label>
                      <div className="inline-row">
                        <TextField
                          id="manual-url" inputClassName="!font-mono" type="text" inputMode="url" maxLength={2048}
                          value={manualUrl} onChange={event => setManualUrl(event.target.value)}
                          placeholder="https://aplikasi.contoh.id/halaman#fitur atau #fitur"
                          aria-invalid={manualError ? true : undefined}
                          aria-describedby={manualError ? "manual-help manual-error" : "manual-help"}
                        />
                        <Button type="submit" variant="secondary" size="lg">Tambahkan URL</Button>
                      </div>
                      <p className="help" id="manual-help">
                        URL HTTP(S) lengkap, fragmen #fitur, atau #fitur bila URL awal sudah valid. Tekan Enter untuk menambah.
                      </p>
                      {manualError && <p className="error-text" id="manual-error" role="alert">{manualError}</p>}
                    </div>
                  </form>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div>
              <div className="two-col-fields">
                <div className="field">
                  <label className="field-label" htmlFor="suggestions">Fokus pengujian</label>
                  <TextArea
                    id="suggestions"
                    minRows={4}
                    maxLength={2000}
                    value={suggestions}
                    onChange={event => setSuggestions(event.target.value)}
                    placeholder="Contoh: utamakan alur pencarian, validasi form, dan tampilan data kosong."
                  />
                  <p className="help">Opsional, maksimal 2.000 karakter.</p>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="prohibitions">Larangan pengujian</label>
                  <TextArea
                    id="prohibitions"
                    minRows={4}
                    maxLength={2000}
                    value={prohibitions}
                    onChange={event => setProhibitions(event.target.value)}
                    placeholder="Contoh: jangan submit pembayaran, jangan ubah data pelanggan, jangan kirim email."
                  />
                  <p className="help">Disimpan terpisah dari fokus dan dikirim eksplisit ke agent QA.</p>
                </div>
              </div>

              <fieldset className="field">
                <legend className="field-label">Kriteria penerimaan <span className="required">*</span></legend>
                <ul className="list-none m-0 mb-[10px] p-0 flex flex-col gap-[8px]">
                  {criteria.map((value, index) => (
                    <li className="flex items-center gap-[8px] min-w-0 max-[460px]:flex-wrap" key={index}>
                      <label className="visually-hidden" htmlFor={`criterion-${index}`}>Kriteria {index + 1}</label>
                      <TextField
                        id={`criterion-${index}`}
                        className="flex-1 min-w-0"
                        value={value}
                        maxLength={500}
                        onChange={event => updateCriterion(index, event.target.value)}
                        placeholder="Contoh: halaman utama menampilkan daftar paket dan tombol aksi"
                      />
                      <Button type="button" variant="secondary" className="max-[460px]:w-full" onClick={() => removeCriterion(index)} aria-label={`Hapus kriteria ${index + 1}`}>Hapus</Button>
                    </li>
                  ))}
                </ul>
                <div className="inline-row">
                  <Button type="button" variant="secondary" onClick={addCriterion} disabled={criteria.length >= 10}>Tambah kriteria</Button>
                  <p className="help">{cleanCriteria().length} dari 10 kriteria, masing-masing maksimal 500 karakter.</p>
                </div>
              </fieldset>

              <fieldset className="field border border-border rounded-lg p-[16px] bg-surface-subtle">
                <legend className="field-label px-[4px]">Output dokumen <span className="required">*</span></legend>

                <Checkbox
                  variant="card"
                  checked={testCaseSelected}
                  onChange={() => toggleDeliverable("test_case")}
                  label={
                    <span className="inline-flex items-center gap-[8px] flex-wrap">
                      <IconSpreadsheet size={16} />
                      Dokumen Test Case
                      <Badge tone="success">.csv &amp; .xlsx</Badge>
                    </span>
                  }
                  description="Deliverable utama alur Generate Test Case."
                />

                <div className="mt-[12px]">
                  <Button
                    type="button"
                    variant="ghost" size="sm"
                    aria-expanded={showExtraDeliverables}
                    onClick={() => setShowExtraDeliverables(current => !current)}
                  >
                    {showExtraDeliverables ? "Sembunyikan deliverable tambahan" : `Tampilkan deliverable tambahan (${additionalDeliverables.length} opsi)`}
                  </Button>
                </div>

                {showExtraDeliverables && (
                  <ul className="list-none mt-[10px] mb-0 p-0 grid grid-cols-[repeat(auto-fill,minmax(195px,1fr))] gap-[8px]">
                    {additionalDeliverables.map(kind => (
                      <li key={kind}>
                        <Checkbox variant="card" label={deliverableCatalog[kind].label} description={<span className="mono">.{deliverableCatalog[kind].extension}</span>}
                          checked={picked.includes(kind)} onChange={() => toggleDeliverable(kind)} />
                      </li>
                    ))}
                  </ul>
                )}
              </fieldset>
            </div>
          )}

          {step === 3 && (
            <div>
              <div className="grid gap-[14px] mb-[16px]">
                <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-target">
                  <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                    <h3 id="review-target">Target &amp; Akses</h3>
                    <Button type="button" variant="ghost" size="sm" onClick={() => goTo(0, true)}>Ubah</Button>
                  </div>
                  <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[12px] [&_dt]:font-medium [&_dd]:m-0 [&_dd]:text-[13px] [&_dd]:text-ink [&_dd]:min-w-0">
                    <div><dt>URL awal</dt><dd className="mono">{targetUrl.trim() || "Belum diisi"}</dd></div>
                    <div><dt>Environment</dt><dd>{environmentLabel(environment)}</dd></div>
                    <div><dt>Kebutuhan akses</dt><dd><Badge size="md">{accessRequiresLogin ? "Perlu login" : "Tanpa login"}</Badge></dd></div>
                    <div><dt>Petunjuk akses</dt><dd className="preserve-lines">{accessNotes.trim() || <span className="empty-inline">Tidak ada petunjuk tambahan.</span>}</dd></div>
                  </dl>
                </section>

                <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-scope">
                  <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                    <h3 id="review-scope">Cakupan URL ({cleanScope().length})</h3>
                    <Button type="button" variant="ghost" size="sm" onClick={() => goTo(1, true)}>Ubah</Button>
                  </div>
                  {cleanScope().length === 0 ? (
                    <p className="empty-inline">Belum ada URL cakupan.</p>
                  ) : (
                    <ol className="m-0 pl-[18px] flex flex-col gap-[4px] text-[13px]">
                      {cleanScope().map(url => <li key={url} className="mono">{url}</li>)}
                    </ol>
                  )}
                </section>

                <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-deliverables">
                  <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                    <h3 id="review-deliverables">Fokus, Kriteria &amp; Output</h3>
                    <Button type="button" variant="ghost" size="sm" onClick={() => goTo(2, true)}>Ubah</Button>
                  </div>
                  <div className="tag-list mb-[12px]">
                    {picked.length === 0
                      ? <span className="empty-inline">Belum ada deliverable dipilih.</span>
                      : picked.map(kind => (
                        <Badge size="md" key={kind}>
                          {deliverableCatalog[kind].label} (.{deliverableCatalog[kind].extension})
                        </Badge>
                      ))}
                  </div>
                  <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[12px] [&_dt]:font-medium [&_dd]:m-0 [&_dd]:text-[13px] [&_dd]:text-ink [&_dd]:min-w-0">
                    <div>
                      <dt>Kriteria penerimaan</dt>
                      <dd>
                        {cleanCriteria().length === 0 ? "Belum diisi" : (
                          <ol className="m-0 pl-[18px] flex flex-col gap-[4px] text-[13px]">
                            {cleanCriteria().map((item, index) => <li key={index}>{item}</li>)}
                          </ol>
                        )}
                      </dd>
                    </div>
                    <div><dt>Fokus pengujian</dt><dd className="preserve-lines">{suggestions.trim() || "Tidak ada"}</dd></div>
                    <div><dt>Larangan pengujian</dt><dd className="preserve-lines">{prohibitions.trim() || "Tidak ada"}</dd></div>
                  </dl>
                </section>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-[12px] flex-wrap mt-[24px] border-border max-md:flex-col max-md:items-stretch">
            <div className="flex items-center gap-[9px] flex-wrap">
              {step > 0 && <Button type="button" variant="secondary" size="lg" onClick={() => goTo(step - 1, true)}>Kembali</Button>}
              <p className="m-0 text-muted text-[12px]" role="status">{savedAt ? `Draf tersimpan ${formatDateTime(savedAt)}` : "Draf belum disimpan"}</p>
            </div>
            <div className="flex gap-[9px] flex-wrap">
              <Button type="button" variant="secondary" size="lg" className="max-md:flex-1" onClick={() => void saveDraft(buildDraftData())} disabled={saving || busy !== null}>
                {saving ? "Menyimpan…" : "Simpan draf"}
              </Button>
              {step < stepList.length - 1 ? (
                <Button type="button" size="lg" className="max-md:flex-1" onClick={() => goTo(step + 1)}>Lanjut</Button>
              ) : (
                <Button type="button" size="lg" className="max-md:flex-1" onClick={() => void submitRequest()} disabled={busy !== null || saving}>
                  {busy === "submit" ? "Mengirim…" : "Kirim permintaan"}
                </Button>
              )}
            </div>
          </div>
        </Card>
      </div>
    </DashboardShell>
  );
}
