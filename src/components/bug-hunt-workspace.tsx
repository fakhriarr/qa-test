"use client";

import { useEffect, useRef, useState } from "react";
import { errorText, HttpError } from "@/components/api-client";
import { bugHuntClient } from "@/components/bug-hunt-client";
import type { Brief, BugHuntClient, Draft, HuntEnvironment, HuntRun, RunCursor, Scan, Snapshot, Target } from "@/components/bug-hunt-client";
import BugHuntRun from "@/components/bug-hunt-run";
import {
  briefForRequest, credentialIssue, dummySubmitGate, focusDescription, focusLabel, focuses, originCheckKey, ORIGIN_NOT_TRUSTED_MESSAGE,
  originRefusal, plannedMode, prohibitionCredentialIssue, runMode, shouldClearDummyOption, startRefusal, type OriginCheckState,
} from "@/components/bug-hunt-policy";
import { DummySubmitOption, LoginGatedNote, ModeBadge } from "@/components/bug-hunt-policy-ui";
import BugHuntListInput from "@/components/bug-hunt-list-input";
import BugHuntTargets, { kindLabel } from "@/components/bug-hunt-targets";
import { ScanImportHint, useBookmarkletHref } from "@/components/bug-hunt-scan-import";
import { dispatchAction, historyStatusLabel, historyStatusTone, isReportReady, mergeScanTargets, validHuntUrl } from "@/components/bug-hunt-scope";
import { bugHuntPublicUrl } from "@/contracts/bug-hunt";
import DashboardShell from "@/components/dashboard-shell";
import { IconCheck, IconClock, IconPlus, IconRefresh } from "@/components/icons";
import SessionGate, { type SessionContext } from "@/components/session-gate";
import { StatusChip } from "@/components/ui";

type Operation = "scan" | "save" | "start" | "status" | "download" | "reload" | "list" | "dispatch";
type DraftRevision = Pick<Draft, "draftId" | "revision">;
type StartAttempt = DraftRevision & { key: string; snapshot: Snapshot };
type WorkspaceView = "wizard" | "history";

const emptyBrief: Brief = { environmentId: "", startUrl: "", prohibitions: [], instructions: "", focus: [] };

const stepList = [
  { title: "Brief & Target Awal", hint: "URL awal dan environment uji" },
  { title: "Target Pemeriksaan", hint: "Scan atau tambah manual" },
  { title: "Fokus & Batasan", hint: "Fokus uji, larangan, dan instruksi" },
  { title: "Tinjau & Mulai", hint: "Periksa cakupan sebelum dikunci" },
] as const;

const stepSubtitle = [
  "Tentukan URL awal HTTPS dan environment pemeriksaan. Perubahan URL atau environment akan mereset daftar target.",
  "Pindai halaman awal secara baca-saja untuk menemukan kandidat, lalu centang atau tambahkan target manual.",
  "Pilih area pemeriksaan dan tentukan batasan agar Bug Analyst hanya memeriksa ruang lingkup yang diizinkan.",
  "Periksa ringkasan per bagian. Setelah hunting dimulai, cakupan dikunci dan dikirim ke Bug Analyst.",
] as const;

function friendlyError(error: unknown) {
  if (error instanceof HttpError) {
    const messages: Record<string, string> = {
      SETUP_REQUIRED: "Konfigurasi aplikasi belum siap. Hubungi operator untuk menyiapkan layanan Bug Hunt.",
      WEBHOOK_UNCONFIGURED: "Jalur pengiriman Bug Analyst belum dikonfigurasi. Draf tetap tersimpan; hubungi operator, lalu coba lagi.",
      SCAN_UNAVAILABLE: "Halaman tidak dapat dipindai. Tambahkan dan pilih target manual untuk melanjutkan.",
      DISPATCH_IN_PROGRESS: "Pengiriman masih diproses. Periksa status beberapa saat lagi sebelum merekonsiliasi.",
      ORIGIN_NOT_TRUSTED: ORIGIN_NOT_TRUSTED_MESSAGE,
      ARTIFACT_NOT_READY: "Laporan belum siap. Periksa status; unggahan file dapat dilanjutkan tanpa mengulang hunting.",
    };
    if (messages[error.code]) return messages[error.code];
  }
  return errorText(error);
}

export function ConnectedBugHuntWorkspace({ environments, fixture, initialRunId }: {
  environments: HuntEnvironment[];
  fixture: boolean;
  initialRunId?: string;
}) {
  return <SessionGate>{context => <BugHuntWorkspace key={initialRunId} client={bugHuntClient} environments={environments}
    context={context} fixture={fixture} initialRunId={initialRunId} />}</SessionGate>;
}

function cleanLines(lines: string[]) {
  return lines.map(line => line.trim()).filter(Boolean);
}

// Instructions stay a single string in the contract: one list entry per line.
function splitLines(raw: string) {
  return cleanLines(raw.split(/\r?\n/u));
}

const emptyPending = { prohibition: "", instruction: "" };

function scopeFrom(brief: Brief, prohibitions: string[], instructions: string[], targets: Target[]) {
  return {
    ...brief,
    startUrl: brief.startUrl.trim(),
    instructions: cleanLines(instructions).join("\n"),
    prohibitions: cleanLines(prohibitions),
    targets: targets.filter(target => target.selected),
  };
}

export default function BugHuntWorkspace({ client, environments, context, fixture = false, initialRunId }: {
  client: BugHuntClient;
  environments: HuntEnvironment[];
  context?: SessionContext;
  fixture?: boolean;
  initialRunId?: string;
}) {
  const [view, setView] = useState<WorkspaceView>(initialRunId ? "history" : "wizard");
  const [openingLinkedRun, setOpeningLinkedRun] = useState(Boolean(initialRunId));
  const [linkedRunError, setLinkedRunError] = useState("");
  const [step, setStep] = useState(0);
  const [stepError, setStepError] = useState("");
  const [brief, setBrief] = useState(emptyBrief);
  const [prohibitions, setProhibitions] = useState<string[]>([]);
  const [instructions, setInstructions] = useState<string[]>([]);
  const [pending, setPending] = useState(emptyPending);
  const [targets, setTargets] = useState<Target[]>([]);
  const [scanInfo, setScanInfo] = useState<Pick<Scan, "partial" | "warnings"> | null>(null);
  const [issue, setIssue] = useState<{ operation: Operation; message: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [retryStart, setRetryStart] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [started, setStarted] = useState<{ runId: string; snapshot: Snapshot } | null>(null);
  const [run, setRun] = useState<HuntRun | null>(null);
  const [history, setHistory] = useState<HuntRun[]>([]);
  const [cursor, setCursor] = useState<RunCursor>(null);
  const [savedNotice, setSavedNotice] = useState("");
  const bookmarkHref = useBookmarkletHref();
  const [originCheck, setOriginCheck] = useState<OriginCheckState>(null);
  const [dispatchNotice, setDispatchNotice] = useState<{ runId: string; message: string } | null>(null);

  const request = useRef<AbortController | null>(null);
  const draft = useRef<DraftRevision | null>(null);
  const attempt = useRef<StartAttempt | null>(null);
  const formPanelRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const trimmedUrl = brief.startUrl.trim();
  const urlCanonical = bugHuntPublicUrl.safeParse(trimmedUrl).success;
  const originSupported = Boolean(client.originCheck) && !fixture;
  const needsOriginCheck = originSupported && brief.environmentId === "staging" && urlCanonical;
  const checkKey = originCheckKey(brief.environmentId, trimmedUrl);
  const gate = dummySubmitGate({ environmentId: brief.environmentId, startUrl: trimmedUrl, supported: originSupported,
    urlValid: urlCanonical, check: originCheck });
  const dummyOn = gate.allowed && brief.options?.submitDummyData === true;
  // Payload brief: options only when the toggle is on AND the gate is open; otherwise the key is omitted entirely.
  const requestBrief = briefForRequest(brief, gate);
  const prohibitionLines = cleanLines(prohibitions);
  const instructionsText = cleanLines(instructions).join("\n");
  const instructionsIssue = credentialIssue(instructionsText) ?? credentialIssue(pending.instruction);
  const prohibitionsIssue = prohibitionCredentialIssue([...prohibitionLines, pending.prohibition]);

  const selectedTargets = targets.filter(target => target.selected);
  const selectedCount = selectedTargets.length;
  const editorLocked = Boolean(operation || conflict || retryStart);
  const hasHistory = Boolean(!fixture && client.listRuns);
  const sessionSignal = context?.signal;
  const onAuthFailure = context?.onAuthFailure;

  useEffect(() => () => request.current?.abort(), []);

  // Informational preflight only; the server recomputes authorization at dispatch.
  useEffect(() => {
    if (!needsOriginCheck || !client.originCheck) return;
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    const timer = window.setTimeout(() => {
      setOriginCheck({ key: checkKey, result: "checking" });
      void client.originCheck!(trimmedUrl, signal).then(result => {
        if (!signal.aborted) setOriginCheck({ key: checkKey, result: result.status === "verified_staging" ? "verified_staging" : "unverified" });
      }).catch(error => {
        if (!signal.aborted && !onAuthFailure?.(error)) setOriginCheck({ key: checkKey, result: "error" });
      });
    }, 500);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [client, needsOriginCheck, checkKey, trimmedUrl, onAuthFailure, sessionSignal]);

  // Drop a stale opt-in as soon as the conditions no longer hold (never while a check is still running).
  useEffect(() => {
    if (brief.options && shouldClearDummyOption(gate, brief.environmentId)) {
      setBrief(previous => { const { options: _options, ...rest } = previous; return rest; });
    }
  }, [brief.options, brief.environmentId, gate.allowed, gate.status]);

  useEffect(() => {
    if (!initialRunId) return;
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    void client.getRun(initialRunId, signal).then(loaded => {
      if (signal.aborted) return;
      setRun(loaded);
      setStarted({ runId: loaded.runId, snapshot: loaded.snapshot });
    }).catch(error => {
      if (!signal.aborted && !onAuthFailure?.(error)) setLinkedRunError(friendlyError(error));
    }).finally(() => {
      if (!signal.aborted) setOpeningLinkedRun(false);
    });
    return () => controller.abort();
  }, [client, initialRunId, onAuthFailure, sessionSignal]);

  useEffect(() => {
    if (fixture || !client.listRuns) return;
    const controller = new AbortController();
    const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    void client.listRuns(null, signal).then(page => {
      if (!signal.aborted) { setHistory(page.runs); setCursor(page.nextCursor); }
    }).catch(error => {
      if (!signal.aborted && !context?.onAuthFailure(error)) setIssue({ operation: "list", message: friendlyError(error) });
    });
    return () => controller.abort();
  }, [client, fixture, context?.user.id, context?.signal]);

  useEffect(() => {
    if (!started || run?.status === "ready" || run?.status === "failed" || operation || issue?.operation === "status") return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [started, run, operation, issue]);

  function focusHeading() {
    window.requestAnimationFrame(() => {
      formPanelRef.current?.scrollTo({ top: 0 });
      headingRef.current?.focus({ preventScroll: true });
    });
  }

  async function perform(task: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (request.current || context?.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    setOperation(task);
    setIssue(null);
    try {
      await action(signal);
    } catch (error) {
      if (signal.aborted || context?.onAuthFailure(error)) return;
      const stale = error instanceof HttpError && error.code === "REVISION_CONFLICT";
      if (stale && (task === "scan" || task === "save" || task === "start")) setConflict(true);
      setIssue({ operation: task, message: friendlyError(error) });
    } finally {
      request.current = null;
      if (!signal.aborted) setOperation(null);
    }
  }

  function stepIssue(index: number): string | null {
    const scope = scopeFrom(requestBrief, prohibitions, instructions, targets);
    if (index === 0) {
      if (!validHuntUrl(scope.startUrl)) return "Masukkan URL HTTPS yang valid tanpa kredensial.";
      if (!fixture && !bugHuntPublicUrl.safeParse(scope.startUrl).success) {
        return "Gunakan URL HTTPS publik lengkap (misalnya https://example.com/) tanpa query, fragmen, port, atau kredensial.";
      }
      if (!environments.some(environment => environment.environmentId === scope.environmentId)) {
        return "Pilih environment yang tersedia untuk Bug Hunt.";
      }
      return null;
    }
    if (index === 1) {
      if (scope.targets.length === 0) return "Pilih minimal satu target pemeriksaan.";
      return null;
    }
    if (index === 2) {
      if (scope.focus.length === 0) return "Pilih minimal satu fokus pemeriksaan.";
      if (scope.prohibitions.length > 25) return "Masukkan maksimal 25 baris larangan.";
      if (scope.prohibitions.some(line => line.length > 2000)) return "Batasi setiap baris larangan hingga 2.000 karakter.";
      if (scope.instructions.length > 2000) return "Instruksi tambahan maksimal 2.000 karakter.";
      if (instructionsIssue || prohibitionsIssue) return instructionsIssue ?? prohibitionsIssue;
      if (pending.prohibition.trim()) return "Larangan yang masih diketik belum ditambahkan. Klik Tambah atau kosongkan kolomnya.";
      if (pending.instruction.trim()) return "Instruksi yang masih diketik belum ditambahkan. Klik Tambah atau kosongkan kolomnya.";
      return null;
    }
    return null;
  }

  function goTo(index: number, skipValidation = false) {
    if (!skipValidation) {
      for (let cursorIndex = 0; cursorIndex < index; cursorIndex++) {
        const problem = stepIssue(cursorIndex);
        if (problem) {
          setStep(cursorIndex);
          setStepError(problem);
          focusHeading();
          return;
        }
      }
    }
    setStep(index);
    setStepError("");
    focusHeading();
  }

  function validate(task: "scan" | "save" | "start", scope: Snapshot) {
    let message = "";
    if (!validHuntUrl(scope.startUrl)) message = "Masukkan URL HTTPS yang valid tanpa kredensial.";
    else if (!fixture && !bugHuntPublicUrl.safeParse(scope.startUrl).success) message = "Gunakan URL HTTPS publik lengkap (misalnya https://example.com/) tanpa query, fragmen, port, atau kredensial.";
    else if (!environments.some(environment => environment.environmentId === scope.environmentId)) message = "Pilih environment yang tersedia untuk Bug Hunt.";
    else if (scope.prohibitions.length > 25) message = "Masukkan maksimal 25 baris larangan.";
    else if (scope.prohibitions.some(line => line.length > 2000)) message = "Batasi setiap baris larangan hingga 2.000 karakter.";
    else if (credentialIssue(scope.instructions) || prohibitionCredentialIssue(scope.prohibitions)) message = credentialIssue(scope.instructions) ?? prohibitionCredentialIssue(scope.prohibitions) ?? "";
    else if (task === "start" && scope.targets.length === 0) message = "Pilih minimal satu target.";
    else if (task === "start" && scope.focus.length === 0) message = "Pilih minimal satu fokus.";
    if (message) setIssue({ operation: task, message });
    return !message;
  }

  async function saveDraft(nextBrief: Brief, signal: AbortSignal) {
    const current = draft.current;
    if (!current) {
      const created = await client.createDraft({ brief: nextBrief, targets }, signal);
      draft.current = created;
      return created;
    }
    const saved = await client.saveDraft(current.draftId, { revision: current.revision, brief: nextBrief, targets }, signal);
    const updated = { draftId: current.draftId, revision: saved.revision };
    draft.current = updated;
    return updated;
  }

  function changeScope(nextBrief: Brief) {
    // URL/environment changed: the dummy-submit opt-in must be re-confirmed against the new origin.
    const { options: _options, ...withoutOptions } = nextBrief;
    setBrief(withoutOptions);
    setTargets([]);
    setScanInfo(null);
    setIssue(null);
    setStepError("");
    setSavedNotice("");
  }

  function save() {
    const { targets: _selectedTargets, ...nextBrief } = scopeFrom(requestBrief, prohibitions, instructions, targets);
    if (editorLocked || !validate("save", { ...nextBrief, targets: [] })) return;
    void perform("save", async signal => {
      await saveDraft(nextBrief, signal);
      if (!signal.aborted) setSavedNotice("Draf tersimpan.");
    });
  }

  function scan() {
    const { targets: _selectedTargets, ...nextBrief } = scopeFrom(requestBrief, prohibitions, instructions, targets);
    if (editorLocked || !validate("scan", { ...nextBrief, targets: [] })) return;
    setScanInfo(null);
    setStepError("");
    void perform("scan", async signal => {
      const current = await saveDraft(nextBrief, signal);
      const result = await client.scan(current.draftId, current.revision, signal);
      if (signal.aborted) return;
      const merged = mergeScanTargets(targets, result.targets);
      draft.current = { ...current, revision: result.revision };
      setTargets(merged.targets);
      setScanInfo({
        partial: result.partial || merged.omitted,
        warnings: merged.omitted ? [...result.warnings, "Sebagian kandidat tidak masuk dalam batas 100 target."] : result.warnings,
      });
    });
  }

  function start() {
    const snapshot = scopeFrom(requestBrief, prohibitions, instructions, targets);
    if (!retryStart && (editorLocked || !validate("start", snapshot))) return;
    void perform("start", async signal => {
      let pending = attempt.current;
      if (!pending) {
        const { targets: _selectedTargets, ...nextBrief } = snapshot;
        const saved = await saveDraft(nextBrief, signal);
        pending = { ...saved, key: crypto.randomUUID(), snapshot };
        attempt.current = pending;
      }
      let runId: string;
      let refusal: string | null = null;
      try {
        const startedRun = await client.startRun(pending.draftId, pending.revision, pending.key, signal);
        ({ runId } = startedRun);
        // Origin revoked between start and dispatch: the run exists (scope_locked / not_sent); keep its dispatch button.
        refusal = startRefusal(startedRun);
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof HttpError) || (error.status >= 500 && !["SETUP_REQUIRED", "WEBHOOK_UNCONFIGURED"].includes(error.code))) setRetryStart(true);
        else {
          setRetryStart(false);
          attempt.current = null;
        }
        throw error;
      }
      if (signal.aborted) return;
      setStarted({ runId, snapshot: pending.snapshot });
      setDispatchNotice(refusal ? { runId, message: refusal } : null);
      setRetryStart(false);
      attempt.current = null;
      const loaded = await client.getRun(runId, signal);
      if (!signal.aborted) {
        setRun(loaded);
        setHistory(previous => [loaded, ...previous.filter(item => item.runId !== loaded.runId)]);
      }
    });
  }

  function refresh() {
    if (!started) return;
    void perform("status", async signal => {
      const loaded = await client.getRun(started.runId, signal);
      if (!signal.aborted) {
        setRun(loaded);
        setHistory(previous => previous.map(item => item.runId === loaded.runId ? loaded : item));
      }
    });
  }

  function list(more = false) {
    if (!client.listRuns) return;
    void perform("list", async signal => {
      const page = await client.listRuns!(more ? cursor : null, signal);
      if (!signal.aborted) {
        setHistory(previous => more ? [...previous, ...page.runs.filter(item => !previous.some(old => old.runId === item.runId))] : page.runs);
        setCursor(page.nextCursor);
      }
    });
  }

  function openRun(id: string) {
    clearLinkedRun();
    void perform("status", async signal => {
      const loaded = await client.getRun(id, signal);
      if (!signal.aborted) {
        setDispatchNotice(null);
        setRun(loaded);
        setStarted({ runId: id, snapshot: loaded.snapshot });
      }
    });
  }

  function clearLinkedRun() {
    if (!initialRunId) return;
    const url = new URL(window.location.href);
    if (url.searchParams.has("runId")) {
      url.searchParams.delete("runId");
      window.history.replaceState(null, "", url);
    }
    setLinkedRunError("");
  }

  function dispatch() {
    const action = dispatchAction(run);
    if (!run || !action || !client.dispatch) return;
    void perform("dispatch", async signal => {
      try {
        await client.dispatch!(run.runId, action, signal);
      } catch (error) {
        // Refused: keep the run state as it was (not sent) and show why; never pretend it was delivered.
        const refusal = originRefusal(error);
        if (refusal) {
          if (!signal.aborted) setDispatchNotice({ runId: run.runId, message: refusal });
          return;
        }
        throw error;
      }
      if (!signal.aborted) setDispatchNotice(null);
      const loaded = await client.getRun(run.runId, signal);
      if (!signal.aborted) setRun(loaded);
    });
  }

  function newDraft() {
    if (request.current) return;
    clearLinkedRun();
    setStarted(null); setRun(null); setDispatchNotice(null); draft.current = null; attempt.current = null;
    setBrief(emptyBrief); setProhibitions([]); setInstructions([]); setPending(emptyPending); setTargets([]); setScanInfo(null);
    setConflict(false); setRetryStart(false); setIssue(null); setStepError(""); setSavedNotice("");
    setStep(0); setView("wizard");
  }

  function openHistory() {
    if (request.current) return;
    clearLinkedRun();
    setStarted(null);
    setRun(null);
    setView("history");
  }

  function reloadDraft() {
    const current = draft.current;
    if (!current) return;
    void perform("reload", async signal => {
      const latest = await client.getDraft(current.draftId, signal);
      if (signal.aborted) return;
      draft.current = { draftId: latest.draftId, revision: latest.revision };
      setBrief(latest.brief);
      setProhibitions(latest.brief.prohibitions);
      setInstructions(splitLines(latest.brief.instructions));
      setPending(emptyPending);
      setTargets(latest.targets);
      setScanInfo(null);
      setConflict(false);
    });
  }

  function download() {
    if (!isReportReady(run)) return;
    void perform("download", signal => client.download(run.runId, signal));
  }

  const errorBanner = issue && <p className="banner banner-error" role="alert">{issue.message}</p>;
  const snapshot = run?.snapshot ?? started?.snapshot;
  const environmentName = environments.find(item => item.environmentId === brief.environmentId)?.name ?? (brief.environmentId || "Belum dipilih");
  const isWizardMode = !snapshot && view === "wizard";
  const showHistoryAction = hasHistory && (isWizardMode || Boolean(snapshot));

  return (
    <DashboardShell active="bug-hunt" userEmail={context?.user.email} onLogout={context?.onLogout} containContentScroll={isWizardMode}>
      <section className="page-header shrink-0" aria-labelledby="hunt-title">
        <div className="page-header-copy">
          <h1 id="hunt-title">{snapshot || openingLinkedRun ? "Detail Bug Hunt" : view === "history" ? "Riwayat Bug Hunt" : "Bug Hunt"}</h1>
        </div>
        {(showHistoryAction || !isWizardMode) && (
          <div className="page-header-actions">
            {showHistoryAction && (
              <button type="button" className={`button ${isWizardMode ? "button-primary" : "button-quiet"}`} disabled={Boolean(operation)} onClick={openHistory}>
                <IconClock size={15} />
                <span>Riwayat Hunting</span>
              </button>
            )}
            {!isWizardMode && !openingLinkedRun && (
              <button type="button" className="button button-primary" disabled={Boolean(operation)} onClick={newDraft}>
                <IconPlus size={15} />
                <span>Draf baru</span>
              </button>
            )}
          </div>
        )}
      </section>

      {fixture && (
        <p className="banner banner-warn shrink-0">
          Mode fixture lokal. Gunakan <code>https://bug-hunt.example.test/</code> dan environment Staging fixture. Hasil dan template XLSX adalah simulasi nonresmi.
        </p>
      )}

      {openingLinkedRun ? (
        <div className="empty-box" role="status">Memuat detail Bug Hunt…</div>
      ) : snapshot ? (
        <>
          {errorBanner}
          <BugHuntRun
            run={run}
            snapshot={snapshot}
            environmentName={environments.find(item => item.environmentId === snapshot.environmentId)?.name ?? snapshot.environmentId}
            refresh={refresh}
            refreshing={Boolean(operation)}
            download={download}
            downloading={operation === "download"}
            dispatch={client.dispatch && !fixture ? dispatch : undefined}
            notice={run && dispatchNotice?.runId === run.runId && run.status === "scope_locked" ? dispatchNotice.message : undefined}
          />
        </>
      ) : view === "history" && hasHistory ? (
        <section className="panel" aria-label="Riwayat hunting">
          <div className="panel-head">
            <div>
              <h2 className="text-base font-semibold">Sesi Bug Hunt tersimpan</h2>
              <p className="panel-lede">Klik salah satu sesi untuk memeriksa progres atau mengunduh laporan XLSX.</p>
            </div>
            <button type="button" className="button button-quiet button-sm" disabled={Boolean(operation)} onClick={() => list()}>
              <IconRefresh size={14} />
              <span>{operation === "list" ? "Memuat…" : "Muat ulang"}</span>
            </button>
          </div>

          {linkedRunError && <p className="banner banner-error" role="alert">{linkedRunError}</p>}
          {(issue?.operation === "list" || issue?.operation === "status") && errorBanner}

          {history.length === 0 ? (
            <div className="empty-box">
              <strong>Belum ada riwayat hunting</strong>
              <p className="m-0 text-sm text-muted">Mulai draf Bug Hunt baru untuk mengirim pemeriksaan pertama ke Bug Analyst.</p>
              <div className="empty-actions">
                <button type="button" className="button button-primary" onClick={newDraft}>Buat Bug Hunt</button>
              </div>
            </div>
          ) : (
            <ul className="m-0 list-none divide-y divide-border border-y border-border p-0">
              {history.map(item => (
                <li key={item.runId} className="flex flex-wrap items-center justify-between gap-[12px] py-[12px]">
                  <div className="min-w-0 flex-1">
                    <p className="mono m-0 text-[0.85rem] font-semibold text-ink [overflow-wrap:anywhere]">{item.snapshot.startUrl}</p>
                    <div className="mt-[6px] flex flex-wrap items-center gap-[8px]">
                      <StatusChip tone={historyStatusTone[item.status]}>{historyStatusLabel[item.status]}</StatusChip>
                      <span className="text-[0.76rem] text-muted">
                        {environments.find(env => env.environmentId === item.snapshot.environmentId)?.name ?? item.snapshot.environmentId}
                      </span>
                      <span className="text-[0.76rem] text-muted tabular-nums">
                        {item.snapshot.targets.length} target
                      </span>
                      <StatusChip tone={runMode(item.snapshot).kind === "dummy_submit" ? "active" : "neutral"}>{runMode(item.snapshot).label}</StatusChip>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="button button-quiet button-sm shrink-0"
                    disabled={Boolean(operation)}
                    onClick={() => openRun(item.runId)}
                  >
                    Buka detail
                  </button>
                </li>
              ))}
            </ul>
          )}

          {cursor && (
            <div className="mt-[16px]">
              <button type="button" className="button button-quiet button-sm" disabled={Boolean(operation)} onClick={() => list(true)}>
                {operation === "list" ? "Memuat…" : "Muat lebih banyak"}
              </button>
            </div>
          )}
        </section>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[256px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-[20px] max-lg:grid-cols-1 max-lg:grid-rows-[auto_minmax(0,1fr)] max-md:gap-[10px]">
          <nav className="min-w-0 self-start" aria-label="Langkah Bug Hunt">
            <ol className="list-none m-0 mb-[14px] p-0 flex flex-col gap-[6px] max-lg:flex-row max-lg:overflow-x-auto max-lg:pb-[4px]">
              {stepList.map((item, index) => (
                <li key={item.title} className="max-lg:flex-[1_0_155px]">
                  <button
                    type="button"
                    className="group flex items-start gap-[11px] w-full p-[12px] border border-transparent rounded-[12px] bg-transparent text-left text-ink-secondary transition-[background-color,border-color] duration-150 hover:bg-surface-hover aria-[current=step]:bg-brand-soft aria-[current=step]:border-brand-border max-md:min-h-[44px]"
                    aria-current={index === step ? "step" : undefined}
                    data-done={index < step ? "true" : undefined}
                    onClick={() => goTo(index, index < step)}
                  >
                    <span className="grid place-items-center flex-none w-[26px] h-[26px] rounded-full border border-border-strong bg-surface text-muted text-[0.78rem] font-semibold tabular-nums group-aria-[current=step]:border-brand group-aria-[current=step]:bg-brand group-aria-[current=step]:text-white group-data-[done=true]:border-done-border group-data-[done=true]:bg-done-soft group-data-[done=true]:text-done-text">
                      {index < step ? <IconCheck size={14} /> : index + 1}
                    </span>
                    <span className="flex flex-col gap-[2px] min-w-0">
                      <strong className="text-[0.85rem] text-ink group-aria-[current=step]:text-brand">{item.title}</strong>
                      <span className="text-[0.74rem] text-muted leading-[1.38] max-lg:hidden">{item.hint}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
            <p className="foot-note">Draf dapat disimpan kapan saja di akunmu sebelum hunting dimulai.</p>
          </nav>

          <section
            ref={formPanelRef}
            className="min-h-0 min-w-0 overflow-y-auto overscroll-y-contain bg-surface border border-border rounded-lg shadow-xs p-[26px] max-md:p-[16px]"
            aria-labelledby="hunt-step-title"
            tabIndex={0}
          >
            <div className="pb-[18px] mb-[20px] border-b border-border">
              <div className="flex flex-wrap items-baseline justify-between gap-[10px]">
                <h2 className="text-[1.32rem] font-semibold tracking-[-0.02em] focus:outline-none" id="hunt-step-title" ref={headingRef} tabIndex={-1}>
                  {stepList[step].title}
                </h2>
                <span className="text-[0.76rem] font-semibold text-muted tabular-nums">
                  Langkah {step + 1} dari {stepList.length}
                </span>
              </div>
              <p className="mt-[6px] mb-0 text-muted text-[0.86rem]">{stepSubtitle[step]}</p>
            </div>

            {environments.length === 0 && (
              <p className="banner banner-warn">
                Cakupan Bug Hunt belum dapat dimulai. Daftar environment dengan otorisasi QA belum terhubung.
              </p>
            )}

            {conflict && (
              <div className="banner banner-warn" role="alert">
                <p>Draf sudah berubah. Memuat revisi terbaru akan menggantikan edit lokal pada halaman ini.</p>
                <button type="button" className="button button-quiet button-sm mt-2" onClick={reloadDraft} disabled={Boolean(operation)}>
                  {operation === "reload" ? "Memuat revisi…" : "Muat revisi terbaru"}
                </button>
              </div>
            )}

            {(issue?.operation === "reload" || issue?.operation === "save" || issue?.operation === "status") && errorBanner}
            {stepError && <p className="banner banner-error" role="alert">{stepError}</p>}

            {step === 0 && (
              <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0 border-0 p-0 m-0">
                <div className="two-col-fields grid-cols-1 md:grid-cols-[minmax(0,1fr)_14rem]">
                  <div className="field">
                    <label className="field-label" htmlFor="hunt-start-url">URL awal <span className="required">*</span></label>
                    <input
                      id="hunt-start-url"
                      type="url"
                      inputMode="url"
                      className="input mono"
                      required
                      maxLength={2048}
                      placeholder={fixture ? "https://bug-hunt.example.test/" : "https://aplikasi.contoh.id/"}
                      value={brief.startUrl}
                      aria-invalid={stepError ? true : undefined}
                      onChange={event => changeScope({ ...brief, startUrl: event.target.value })}
                    />
                    <p className="help">
                      {fixture
                        ? "Gunakan URL fixture lokal https://bug-hunt.example.test/."
                        : "Gunakan URL HTTPS publik lengkap tanpa query, fragmen, port, atau kredensial."}
                    </p>
                    <LoginGatedNote />
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="hunt-environment">Environment <span className="required">*</span></label>
                    <select
                      id="hunt-environment"
                      className="input select max-w-full"
                      required
                      value={brief.environmentId}
                      onChange={event => changeScope({ ...brief, environmentId: event.target.value })}
                    >
                      <option value="">Pilih environment</option>
                      {environments.map(item => <option key={item.environmentId} value={item.environmentId}>{item.name}</option>)}
                    </select>
                  </div>
                </div>

                {targets.length > 0 && (
                  <p className="banner banner-info mb-0">
                    Saat ini ada <strong>{targets.length} target</strong> tersimpan untuk URL ini. Mengubah URL awal atau environment akan mereset daftar target.
                  </p>
                )}
              </fieldset>
            )}

            {step === 1 && (
              <div>
                <div className="flex items-center gap-[14px] flex-wrap m-0 mb-[18px] px-[16px] py-[14px] border border-border rounded-[12px] bg-surface-subtle">
                  <button
                    type="button"
                    className="button button-primary button-sm"
                    disabled={editorLocked || environments.length === 0}
                    onClick={scan}
                  >
                    {operation === "scan" ? "Memindai…" : "Scan target"}
                  </button>
                  {bookmarkHref && <ScanImportHint href={bookmarkHref} />}
                </div>

                {issue?.operation === "scan" && (
                  <div className="banner banner-error" role="alert">
                    <strong>Scan gagal</strong>
                    <p>{issue.message}</p>
                    <p>Anda tetap bisa menambah target manual di bawah jika draf dapat diedit.</p>
                    <p>Target ber-Cloudflare? Buka halaman target di browser laptop, klik bookmarklet <strong>QA Scan Import</strong>, lalu tekan Scan lagi.</p>
                  </div>
                )}

                <div className="banner banner-info"><LoginGatedNote /></div>

                {scanInfo && (
                  <div className={`banner ${scanInfo.partial || scanInfo.warnings.length > 0 ? "banner-warn" : "banner-info"}`} role="status">
                    <strong>{scanInfo.partial ? "Hasil scan parsial" : scanInfo.warnings.length > 0 ? "Scan selesai dengan peringatan" : "Scan selesai"}</strong>
                    {scanInfo.warnings.map((warning, index) => <p key={index} data-testid="scan-warning">{warning}</p>)}
                    {scanInfo.partial && <p>Tinjau kandidat dan tambahkan target yang terlewat secara manual.</p>}
                  </div>
                )}

                <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0 border-0 p-0 m-0">
                  <BugHuntTargets
                    key={JSON.stringify([brief.startUrl, brief.environmentId])}
                    targets={targets}
                    startUrl={brief.startUrl.trim()}
                    onChange={next => {
                      setTargets(next);
                      setStepError("");
                    }}
                  />
                </fieldset>
              </div>
            )}

            {step === 2 && (
              <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0 border-0 p-0 m-0">
                <fieldset className="field border-0 p-0">
                  <legend className="field-label">Fokus pemeriksaan <span className="required">*</span></legend>
                  <div className="grid grid-cols-1 gap-[10px] sm:grid-cols-3">
                    {focuses.map(focus => {
                      const checked = brief.focus.includes(focus);
                      return (
                        <label
                          key={focus}
                          className={`flex items-start gap-[10px] rounded-[12px] border p-[14px] transition-[border-color,background-color] duration-150 cursor-pointer hover:border-brand focus-within:border-brand focus-within:shadow-[0_0_0_3px_rgba(21,95,214,0.14)] ${checked ? "border-brand bg-brand-soft" : "border-border-strong bg-surface"}`}
                        >
                          <input
                            type="checkbox"
                            className="mt-[2px] h-[16px] w-[16px] flex-none accent-brand"
                            checked={checked}
                            onChange={event => {
                              const isChecked = event.target.checked;
                              setBrief(previous => ({
                                ...previous,
                                focus: isChecked ? [...previous.focus, focus] : previous.focus.filter(item => item !== focus),
                              }));
                              setStepError("");
                            }}
                          />
                          <span className="flex min-w-0 flex-col gap-[3px]">
                            <strong className="text-[0.86rem] text-ink">{focusLabel[focus]}</strong>
                            <span className="text-[0.76rem] leading-[1.4] text-muted">{focusDescription[focus]}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>

                <DummySubmitOption
                  gate={gate}
                  checked={dummyOn}
                  onChange={checked => {
                    setBrief(previous => {
                      const { options: _options, ...rest } = previous;
                      return checked && gate.allowed ? { ...rest, options: { submitDummyData: true } } : rest;
                    });
                    setStepError("");
                  }}
                />

                <div className="two-col-fields items-start max-md:grid-cols-1">
                  <BugHuntListInput
                    id="hunt-prohibitions"
                    label="Larangan tambahan"
                    itemLabel="Larangan"
                    placeholder="Contoh: Jangan submit formulir"
                    help="Tambahkan satu per satu. Kebijakan environment tetap berlaku."
                    counter={`${prohibitionLines.length}/25`}
                    items={prohibitions}
                    onItemsChange={next => { setProhibitions(next); setStepError(""); }}
                    pending={pending.prohibition}
                    onPendingChange={value => { setPending(previous => ({ ...previous, prohibition: value })); setStepError(""); }}
                    maxItems={25}
                    issue={prohibitionsIssue}
                    issueTestId="prohibitions-credentials-error"
                  />
                  <BugHuntListInput
                    id="hunt-instructions"
                    label="Instruksi tambahan (opsional)"
                    itemLabel="Instruksi"
                    placeholder="Contoh: utamakan tampilan mobile"
                    help="Tambahkan satu per satu untuk memandu Bug Analyst."
                    counter={`${instructionsText.length.toLocaleString("id-ID")}/2.000`}
                    items={instructions}
                    onItemsChange={next => { setInstructions(next); setStepError(""); }}
                    pending={pending.instruction}
                    onPendingChange={value => { setPending(previous => ({ ...previous, instruction: value })); setStepError(""); }}
                    maxTotalLength={2000}
                    issue={instructionsIssue}
                    issueTestId="instructions-credentials-error"
                  />
                </div>
              </fieldset>
            )}

            {step === 3 && (
              <div>
                <div className="grid gap-[14px] mb-[16px]">
                  <section className="border border-border rounded-[12px] bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-brief">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-brief">Brief &amp; Target Awal</h3>
                      <button type="button" className="link-button" onClick={() => goTo(0, true)}>Ubah</button>
                    </div>
                    <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[0.76rem] [&_dt]:font-semibold [&_dd]:m-0 [&_dd]:text-[0.84rem] [&_dd]:text-ink [&_dd]:min-w-0">
                      <div><dt>URL awal</dt><dd className="mono">{brief.startUrl.trim() || "Belum diisi"}</dd></div>
                      <div><dt>Environment</dt><dd>{environmentName}</dd></div>
                      <div><dt>Mode</dt><dd><ModeBadge mode={plannedMode(requestBrief, gate, brief.environmentId)} /></dd></div>
                    </dl>
                  </section>

                  <section className="border border-border rounded-[12px] bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-targets">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-targets">Target Pemeriksaan ({selectedCount})</h3>
                      <button type="button" className="link-button" onClick={() => goTo(1, true)}>Ubah</button>
                    </div>
                    {selectedCount === 0 ? (
                      <p className="empty-inline">Belum ada target dipilih.</p>
                    ) : (
                      <ol className="m-0 pl-[18px] flex flex-col gap-[6px] text-[0.83rem]">
                        {selectedTargets.map(target => (
                          <li key={target.id}>
                            <strong>{target.label}</strong>{" "}
                            <span className="text-muted">({kindLabel[target.kind]})</span>{" "}
                            <span className="mono block text-[0.78rem] text-muted">{target.url}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>

                  <section className="border border-border rounded-[12px] bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-scope">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-scope">Fokus &amp; Batasan</h3>
                      <button type="button" className="link-button" onClick={() => goTo(2, true)}>Ubah</button>
                    </div>
                    <div className="tag-list mb-[12px]">
                      {brief.focus.length === 0
                        ? <span className="empty-inline">Belum ada fokus dipilih.</span>
                        : brief.focus.map(focus => <span className="tag" key={focus}>{focusLabel[focus]}</span>)}
                    </div>
                    <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[0.76rem] [&_dt]:font-semibold [&_dd]:m-0 [&_dd]:text-[0.84rem] [&_dd]:text-ink [&_dd]:min-w-0">
                      <div>
                        <dt>Larangan tambahan</dt>
                        <dd>
                          {prohibitionLines.length === 0 ? (
                            <span className="empty-inline">Tidak ada larangan tambahan.</span>
                          ) : (
                            <ul className="m-0 pl-[18px] flex flex-col gap-[4px] text-[0.83rem]">
                              {prohibitionLines.map((line, index) => <li key={index}>{line}</li>)}
                            </ul>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>Instruksi tambahan</dt>
                        <dd className="preserve-lines">
                          {instructionsText || <span className="empty-inline">Tidak ada instruksi tambahan.</span>}
                        </dd>
                      </div>
                    </dl>
                  </section>
                </div>

                {issue?.operation === "start" && errorBanner}
                <p className="m-0 text-[0.8rem] text-muted" role="status">
                  {selectedCount} target dipilih. Cakupan dikunci saat hunting dimulai.
                </p>
              </div>
            )}

            <div className="flex items-center justify-between gap-[12px] flex-wrap mt-[24px] pt-[18px] border-t border-border max-md:flex-col max-md:items-stretch">
              <div className="flex items-center gap-[9px] flex-wrap">
                {step > 0 && (
                  <button type="button" className="button button-quiet" onClick={() => goTo(step - 1, true)} disabled={Boolean(operation)}>
                    Kembali
                  </button>
                )}
                <p className="m-0 text-muted text-[0.75rem]" role="status">
                  {savedNotice || (draft.current ? "Draf aktif siap disimpan" : "Draf belum disimpan")}
                </p>
              </div>

              <div className="flex gap-[9px] flex-wrap">
                <button
                  type="button"
                  className="button button-quiet max-md:flex-1"
                  onClick={save}
                  disabled={editorLocked || environments.length === 0}
                >
                  {operation === "save" ? "Menyimpan…" : "Simpan draf"}
                </button>
                {step < stepList.length - 1 ? (
                  <button
                    type="button"
                    className="button button-primary max-md:flex-1"
                    onClick={() => goTo(step + 1)}
                    disabled={Boolean(operation || environments.length === 0)}
                  >
                    Lanjut
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button button-primary max-md:flex-1"
                    onClick={start}
                    disabled={Boolean(operation || conflict || environments.length === 0)}
                  >
                    {operation === "start" ? "Memulai hunting…" : retryStart ? "Coba lagi pengiriman run" : "Mulai Hunting"}
                  </button>
                )}
              </div>
            </div>
          </section>
        </div>
      )}
    </DashboardShell>
  );
}
