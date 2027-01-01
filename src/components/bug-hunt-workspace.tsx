"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ScanCounts, ScanProgressPanel, type ScanDecision } from "@/components/hunt-scan-progress";
import { isPartial, scanReasons, type ScanUpdate } from "@/contracts/hunt-scan";
import { Checkbox } from "@/components/affect/checkbox";
import { EmptyState } from "@/components/affect/empty-state";
import { ButtonLink } from "@/components/affect/button-link";
import { Button } from "@/components/affect/button";
import { WizardSteps } from "@/components/wizard-steps";
import { Card } from "@/components/affect/card";
import { TextField } from "@/components/affect/text-field";
import { Select } from "@/components/affect/select";
import { Badge } from "@/components/affect/badge";
import { errorText, HttpError } from "@/components/api-client";
import { bugHuntClient, runListFields } from "@/components/bug-hunt-client";
import type { Brief, BugHuntClient, Draft, HuntEnvironment, HuntRun, RunCursor, RunDetails, Scan, Snapshot, Target } from "@/components/bug-hunt-client";
import BugHuntRun, { BugHuntRunSkeleton } from "@/components/bug-hunt-run";
import BugHuntProofs from "@/components/bug-hunt-proofs";
import {
  briefForRequest, credentialIssue, focusDescription, focusLabel, focuses,
  plannedMode, prohibitionCredentialIssue, runMode,
} from "@/components/bug-hunt-policy";
import { LoginGatedNote, ModeBadge } from "@/components/bug-hunt-policy-ui";
import {
  CREDENTIAL_HANDOFF_TTL_MS, handoffActive,
  type CredentialEnvelope, type CredentialHandoffConfig,
} from "@/components/bug-hunt-credential";
import BugHuntListInput from "@/components/bug-hunt-list-input";
import BugHuntTargets, { kindLabel } from "@/components/bug-hunt-targets";
import { ScanImportHint, useBookmarkletHref } from "@/components/bug-hunt-scan-import";
import { dispatchAction, historyStatusLabel, historyStatusTone, isReportReady, mergeScanTargets, validHuntUrl } from "@/components/bug-hunt-scope";
import { bugHuntPublicUrl, type BugHuntRunSummary } from "@/contracts/bug-hunt";
import DashboardShell from "@/components/dashboard-shell";
import { IconClock, IconPlus, IconRefresh } from "@/components/icons";
import SessionGate, { BootstrapSessionGate, type SessionContext } from "@/components/session-gate";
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
      ARTIFACT_NOT_READY: "Laporan belum siap. Periksa status; unggahan file dapat dilanjutkan tanpa mengulang hunting.",
    };
    if (messages[error.code]) return messages[error.code];
  }
  return errorText(error);
}

export function ConnectedBugHuntWorkspace({ environments, fixture, initialRunId, credentialHandoff }: {
  environments: HuntEnvironment[];
  fixture: boolean;
  initialRunId?: string;
  credentialHandoff?: CredentialHandoffConfig | null;
}) {
  if (!fixture && initialRunId) {
    return <LinkedBugHuntRun key={initialRunId} runId={initialRunId} environments={environments} credentialHandoff={credentialHandoff} />;
  }
  return <SessionGate>{context => <BugHuntWorkspace client={bugHuntClient} environments={environments}
    context={context} fixture={fixture} credentialHandoff={credentialHandoff} />}</SessionGate>;
}

function LinkedBugHuntRun({ runId, environments, credentialHandoff }: {
  runId: string;
  environments: HuntEnvironment[];
  credentialHandoff?: CredentialHandoffConfig | null;
}) {
  const load = useCallback((signal: AbortSignal) => bugHuntClient.getRunBootstrap(runId, signal), [runId]);
  return <BootstrapSessionGate load={load} pending={(error, retry) => (
    <BugHuntWorkspace key="loading" client={bugHuntClient} environments={environments} initialRunId={runId}
      bootstrapPending={{ error, retry }} />
  )}>{(context, data) => (
    <BugHuntWorkspace key="run" client={bugHuntClient} environments={environments} context={context} initialRunId={runId}
      initialRun={data} credentialHandoff={credentialHandoff} />
  )}</BootstrapSessionGate>;
}

function fetchHistory(client: BugHuntClient, cursor: RunCursor, signal: AbortSignal) {
  return client.listRunSummaries ? client.listRunSummaries(cursor, signal) : client.listRuns?.(cursor, signal);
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

export default function BugHuntWorkspace({ client, environments, context, fixture = false, initialRunId, initialRun, bootstrapPending, credentialHandoff = null }: {
  client: BugHuntClient;
  environments: HuntEnvironment[];
  context?: SessionContext;
  fixture?: boolean;
  initialRunId?: string;
  initialRun?: RunDetails;
  bootstrapPending?: { error: unknown; retry: () => void };
  credentialHandoff?: CredentialHandoffConfig | null;
}) {
  const [view, setView] = useState<WorkspaceView>(initialRunId ? "history" : "wizard");
  const [openingLinkedRun, setOpeningLinkedRun] = useState(Boolean(initialRunId && !initialRun));
  const [linkedRunError, setLinkedRunError] = useState("");
  const [step, setStep] = useState(0);
  const [stepError, setStepError] = useState("");
  const initialBrief = {
    ...emptyBrief,
    environmentId: environments.find(e => e.environmentId === "other")?.environmentId ?? environments[0]?.environmentId ?? "",
  };
  const [brief, setBrief] = useState(initialBrief);
  const [prohibitions, setProhibitions] = useState<string[]>([]);
  const [instructions, setInstructions] = useState<string[]>([]);
  const [pending, setPending] = useState(emptyPending);
  const [targets, setTargets] = useState<Target[]>([]);
  const [scanInfo, setScanInfo] = useState<(Pick<Scan, "partial" | "warnings"> & Pick<Partial<ScanUpdate>, "stats">) | null>(null);
  const [progress, setProgress] = useState<ScanUpdate | null>(null);
  const decision = useRef<((choice: ScanDecision) => void) | null>(null);
  const [issue, setIssue] = useState<{ operation: Operation; message: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [retryStart, setRetryStart] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [started, setStarted] = useState<{ runId: string; snapshot: Snapshot } | null>(() => initialRun
    ? { runId: initialRun.run.runId, snapshot: initialRun.run.snapshot } : null);
  const [run, setRun] = useState<HuntRun | null>(initialRun?.run ?? null);
  const [history, setHistory] = useState<(BugHuntRunSummary | HuntRun)[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [seedProofs, setSeedProofs] = useState(initialRun?.proofs);
  const [cursor, setCursor] = useState<RunCursor>(null);
  const [savedNotice, setSavedNotice] = useState("");
  const [hasHandoff, setHasHandoff] = useState(false);
  const [sendCredential, setSendCredential] = useState(false);
  const [credentialStatus, setCredentialStatus] = useState("");
  const bookmarkHref = useBookmarkletHref();

  const request = useRef<AbortController | null>(null);
  const draft = useRef<DraftRevision | null>(null);
  const attempt = useRef<StartAttempt | null>(null);
  const formPanelRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The envelope lives in memory only; it is never rendered, logged, or put into draft state.
  const handoffRef = useRef<CredentialEnvelope | null>(null);
  const handoffTimer = useRef<number | null>(null);
  const credentialSent = useRef(false);

  // Form submission with test data needs no client-side opt-in; the payload never carries options.
  const requestBrief = briefForRequest(brief);
  const prohibitionLines = cleanLines(prohibitions);
  const instructionsText = cleanLines(instructions).join("\n");
  const instructionsIssue = credentialIssue(instructionsText) ?? credentialIssue(pending.instruction);
  const prohibitionsIssue = prohibitionCredentialIssue([...prohibitionLines, pending.prohibition]);

  const selectedTargets = targets.filter(target => target.selected);
  const selectedCount = selectedTargets.length;
  const editorLocked = Boolean(operation || conflict || retryStart);
  const hasHistory = Boolean(!fixture && (client.listRunSummaries || client.listRuns));
  const historyVisible = hasHistory && view === "history" && !openingLinkedRun && !run && !started;
  const handoffOffer = !fixture && hasHandoff ? usableHandoff() : null;
  const sessionSignal = context?.signal;
  const onAuthFailure = context?.onAuthFailure;

  useEffect(() => () => {
    request.current?.abort();
    handoffRef.current = null;
    if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
  }, []);

  // Drop the envelope when the brief no longer matches it (origin edit, environment switch, reload).
  useEffect(() => {
    if (!handoffRef.current) return;
    if (!handoffActive(handoffRef.current, credentialHandoff, brief.startUrl, brief.environmentId)) clearHandoff();
  }, [brief.startUrl, brief.environmentId, credentialHandoff]);

  useEffect(() => {
    if (!initialRunId || initialRun || bootstrapPending) return;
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
  }, [client, initialRunId, initialRun, bootstrapPending, onAuthFailure, sessionSignal]);

  useEffect(() => {
    if (!historyVisible) return;
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    setHistoryLoading(true);
    void fetchHistory(client, null, signal)?.then(page => {
      if (!signal.aborted) { setHistory(page.runs); setCursor(page.nextCursor); }
    }).catch(error => {
      if (!signal.aborted && !onAuthFailure?.(error)) setIssue({ operation: "list", message: friendlyError(error) });
    }).finally(() => {
      if (!signal.aborted) setHistoryLoading(false);
    });
    return () => controller.abort();
  }, [client, historyVisible, onAuthFailure, sessionSignal]);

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
      if (!context?.signal.aborted) setOperation(null);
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
    if (operation === "scan") return;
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

  function clearHandoff() {
    if (handoffTimer.current !== null) {
      window.clearTimeout(handoffTimer.current);
      handoffTimer.current = null;
    }
    handoffRef.current = null;
    credentialSent.current = false;
    setHasHandoff(false);
    setSendCredential(false);
  }

  function usableHandoff() {
    return handoffActive(handoffRef.current, credentialHandoff, brief.startUrl, brief.environmentId) ? handoffRef.current : null;
  }

  // Called after a scan login; only the sealed envelope crosses into workspace memory.
  function receiveHandoff(envelope: CredentialEnvelope) {
    if (fixture || !credentialHandoff?.enabled) return;
    if (!handoffActive(envelope, credentialHandoff, brief.startUrl, brief.environmentId)) return;
    handoffRef.current = envelope;
    credentialSent.current = false;
    setHasHandoff(true);
    setSendCredential(false);
    setCredentialStatus("");
    if (handoffTimer.current !== null) window.clearTimeout(handoffTimer.current);
    const remaining = Math.max(0, Date.parse(envelope.issuedAt) + CREDENTIAL_HANDOFF_TTL_MS - Date.now());
    handoffTimer.current = window.setTimeout(() => {
      handoffRef.current = null;
      handoffTimer.current = null;
      setHasHandoff(false);
      setSendCredential(false);
    }, remaining);
  }

  function requestCredential() {
    return !fixture && sendCredential ? usableHandoff() ?? undefined : undefined;
  }

  function handoffAccepted() {
    if (!credentialSent.current) return;
    clearHandoff();
    setCredentialStatus("Login terenkripsi terkirim ke Jess.");
  }

  function changeScope(nextBrief: Brief) {
    if (nextBrief.startUrl !== brief.startUrl || nextBrief.environmentId !== brief.environmentId) clearHandoff();
    setBrief(nextBrief);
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
    if (editorLocked) return;
    if (!validate("scan", { ...nextBrief, targets: [] })) {
      if (step === 0) setStepError(stepIssue(0) ?? "Periksa batasan draf.");
      return;
    }
    setScanInfo(null);
    setStepError("");
    setStep(1);
    focusHeading();
    void perform("scan", async signal => {
      const current = await saveDraft(nextBrief, signal);
      if (signal.aborted) return;
      const job = { scanId: crypto.randomUUID(), revision: current.revision };
      let done = false;
      let stats: ScanUpdate["stats"] | undefined;
      const deepScan = client.deepScan;
      let result: Scan | undefined;
      try {
        let update = deepScan
          ? await deepScan(current.draftId, { ...job, action: "begin" }, signal)
          : await client.scan(current.draftId, current.revision, signal);
        while ("status" in update) {
          if (signal.aborted || update.status === "cancelled") return;
          if (update.status === "finished") {
            done = true;
            stats = update.stats;
            result = { scanId: update.scanId, revision: update.revision, targets: update.targets,
              partial: isPartial(update.reasons), warnings: update.reasons.map(reason => scanReasons[reason]) };
            break;
          }
          setProgress(update);
          const choice = await waitForScan(update, signal);
          if (!choice || signal.aborted || !deepScan) return;
          // Keep the login form mounted while polling, or typed values would be lost.
          if (choice.action !== "poll") setProgress({ ...update, status: "running", publicKey: undefined });
          update = await deepScan(current.draftId, { ...job, ...choice }, signal);
        }
        if (!("status" in update)) {
          done = true;
          result = update;
        }
      } finally {
        setProgress(null);
        if (!done && deepScan) {
          void deepScan(current.draftId, { ...job, action: "cancel" }, AbortSignal.timeout(5000)).catch(() => {});
        }
      }
      if (signal.aborted || !result) return;
      const merged = mergeScanTargets(targets, result.targets);
      draft.current = { ...current, revision: result.revision };
      setTargets(merged.targets);
      setScanInfo({
        stats,
        partial: result.partial || merged.omitted,
        warnings: merged.omitted ? [...result.warnings, "Sebagian kandidat tidak masuk dalam batas 100 target."] : result.warnings,
      });
    });
  }

  function waitForScan(update: ScanUpdate, signal: AbortSignal) {
    type Next = ScanDecision | { action: "poll" } | null;
    return new Promise<Next>(resolve => {
      function complete(choice: Next) {
        clearTimeout(timer);
        decision.current = null;
        signal.removeEventListener("abort", abort);
        resolve(choice);
      }
      const abort = () => complete(null);
      const timer = setTimeout(() => complete({ action: "poll" }), update.status === "running" ? 700 : 20_000);
      signal.addEventListener("abort", abort, { once: true });
      decision.current = complete;
    });
  }

  function start() {
    const snapshot = scopeFrom(requestBrief, prohibitions, instructions, targets);
    if (!retryStart && (editorLocked || !validate("start", snapshot))) return;
    const credential = requestCredential();
    if (credential) credentialSent.current = true;
    void perform("start", async signal => {
      let pending = attempt.current;
      if (!pending) {
        const { targets: _selectedTargets, ...nextBrief } = snapshot;
        const saved = await saveDraft(nextBrief, signal);
        pending = { ...saved, key: crypto.randomUUID(), snapshot };
        attempt.current = pending;
      }
      let runId: string;
      try {
        const startedRun = await client.startRun(pending.draftId, pending.revision, pending.key, signal, credential);
        ({ runId } = startedRun);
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
      setRetryStart(false);
      attempt.current = null;
      const loaded = await client.getRun(runId, signal);
      if (!signal.aborted) {
        if (credential && loaded.deliveryStatus === "accepted") handoffAccepted();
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
        if (credentialSent.current && loaded.deliveryStatus === "accepted") handoffAccepted();
        setRun(loaded);
        setHistory(previous => previous.map(item => item.runId === loaded.runId ? loaded : item));
      }
    });
  }

  function list(more = false) {
    if (!hasHistory || historyLoading) return;
    void perform("list", async signal => {
      const page = await fetchHistory(client, more ? cursor : null, signal);
      if (page && !signal.aborted) {
        setHistory(previous => more ? [...previous, ...page.runs.filter(item => !previous.some(old => old.runId === item.runId))] : page.runs);
        setCursor(page.nextCursor);
      }
    });
  }

  function openRun(id: string) {
    clearLinkedRun();
    setCredentialStatus("");
    void perform("status", async signal => {
      const loaded = await client.getRun(id, signal);
      if (!signal.aborted) {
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
    const credential = requestCredential();
    if (credential) credentialSent.current = true;
    void perform("dispatch", async signal => {
      const response = await client.dispatch!(run.runId, action, signal, credential);
      if (credential && response.deliveryStatus === "accepted") handoffAccepted();
      const loaded = await client.getRun(run.runId, signal);
      if (!signal.aborted) {
        if (credential && loaded.deliveryStatus === "accepted") handoffAccepted();
        setRun(loaded);
      }
    });
  }

  function newDraft() {
    if (request.current) return;
    clearLinkedRun();
    clearHandoff();
    setCredentialStatus("");
    setSeedProofs(undefined);
    setStarted(null); setRun(null); draft.current = null; attempt.current = null;
    setBrief(initialBrief); setProhibitions([]); setInstructions([]); setPending(emptyPending); setTargets([]); setScanInfo(null);
    setConflict(false); setRetryStart(false); setIssue(null); setStepError(""); setSavedNotice("");
    setStep(0); setView("wizard");
  }

  function openHistory() {
    if (request.current) return;
    clearLinkedRun();
    setSeedProofs(undefined);
    setStarted(null);
    setRun(null);
    setIssue(null);
    setView("history");
  }

  function reloadDraft() {
    const current = draft.current;
    if (!current) return;
    clearHandoff();
    setCredentialStatus("");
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
  const proofRunId = started?.runId;
  const environmentName = environments.find(item => item.environmentId === brief.environmentId)?.name ?? (brief.environmentId || "Belum dipilih");
  const isWizardMode = !snapshot && view === "wizard";
  const showHistoryAction = hasHistory && (isWizardMode || openingLinkedRun || Boolean(snapshot));

  return (
    <DashboardShell active="bug-hunt" userEmail={context?.user.email} onLogout={context?.onLogout} containContentScroll={isWizardMode}>
      <section className="page-header shrink-0" aria-labelledby="hunt-title">
        <div className="page-header-copy">
          <h1 id="hunt-title">{snapshot || openingLinkedRun ? "Detail Bug Hunt" : view === "history" ? "Riwayat Bug Hunt" : "Bug Hunt"}</h1>
        </div>
        {(showHistoryAction || !isWizardMode) && (
          <div className="page-header-actions">
            {showHistoryAction && (
              <Button variant={isWizardMode ? "primary" : "secondary"} size="lg" icon={<IconClock size={16} />} disabled={openingLinkedRun || Boolean(operation)} onClick={openHistory}>Riwayat Hunting</Button>
            )}
            {!isWizardMode && (
              <Button type="button" size="lg" icon={<IconPlus size={15} />} disabled={openingLinkedRun || Boolean(operation)} onClick={newDraft}>

                Draf baru
              </Button>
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
        bootstrapPending?.error ? (
          <Card as="section" className="panel">
            <p className="banner banner-error" role="alert">{friendlyError(bootstrapPending.error)}</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={bootstrapPending.retry}>Coba lagi</Button>
              <ButtonLink href="/bug-hunt" variant="secondary">Kembali ke Bug Hunt</ButtonLink>
            </div>
          </Card>
        ) : <BugHuntRunSkeleton />
      ) : snapshot ? (
        <>
          {errorBanner}
          {credentialStatus && <p className="banner banner-info" role="status" data-testid="credential-handoff-status">{credentialStatus}</p>}
          <BugHuntRun
            run={run}
            snapshot={snapshot}
            environmentName={environments.find(item => item.environmentId === snapshot.environmentId)?.name ?? snapshot.environmentId}
            refresh={refresh}
            refreshing={Boolean(operation)}
            download={download}
            downloading={operation === "download"}
            dispatch={client.dispatch && !fixture ? dispatch : undefined}
            proofs={!fixture && proofRunId && client.proofs && (
              <BugHuntProofs key={proofRunId} runId={proofRunId} client={client.proofs} sessionSignal={sessionSignal}
                initialProofs={proofRunId === initialRun?.run.runId ? seedProofs : undefined} onAuthFailure={onAuthFailure} />
            )}
          />
        </>
      ) : view === "history" && hasHistory ? (
        <Card as="section" className="panel" aria-label="Riwayat hunting">
          <div className="panel-head">
            <div>
              <h2 className="text-[14px] font-medium">Sesi Bug Hunt tersimpan</h2>
              <p className="panel-lede">Klik salah satu sesi untuk memeriksa progres atau mengunduh laporan XLSX.</p>
            </div>
            <Button type="button" variant="secondary" icon={<IconRefresh size={14} />} disabled={historyLoading || Boolean(operation)} onClick={() => list()}>

              {historyLoading || operation === "list" ? "Memuat…" : "Muat ulang"}
            </Button>
          </div>

          {linkedRunError && <p className="banner banner-error" role="alert">{linkedRunError}</p>}
          {(issue?.operation === "list" || issue?.operation === "status") && errorBanner}

          {historyLoading && history.length === 0 ? <p role="status">Memuat riwayat hunting…</p> : history.length === 0 ? (
            <EmptyState bare style={{ padding: "48px 24px" }} title="Belum ada riwayat hunting" text="Mulai draf Bug Hunt baru untuk mengirim pemeriksaan pertama ke Bug Analyst."
              action={<Button type="button" size="lg" onClick={newDraft}>Buat Bug Hunt</Button>} />
          ) : (
            <ul className="m-0 list-none divide-y divide-border border-y border-border p-0">
              {history.map(item => {
                const fields = runListFields(item);
                const mode = runMode(fields);
                return <li key={item.runId} className="flex flex-wrap items-center justify-between gap-[12px] py-[12px]">
                  <div className="min-w-0 flex-1">
                    <p className="mono m-0 text-[13px] font-medium text-ink [overflow-wrap:anywhere]">{fields.startUrl}</p>
                    <div className="mt-[6px] flex flex-wrap items-center gap-[8px]">
                      <StatusChip tone={historyStatusTone[item.status]}>{historyStatusLabel[item.status]}</StatusChip>
                      <span className="text-[12px] text-muted">
                        {environments.find(env => env.environmentId === fields.environmentId)?.name ?? fields.environmentId}
                      </span>
                      <span className="text-[12px] text-muted tabular-nums">
                        {fields.targetCount} target
                      </span>
                      <StatusChip tone={mode.kind === "dummy_submit" ? "active" : "neutral"}>{mode.label}</StatusChip>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="secondary" className="shrink-0"
                    disabled={Boolean(operation)}
                    onClick={() => openRun(item.runId)}
                  >
                    Buka detail
                  </Button>
                </li>;
              })}
            </ul>
          )}

          {cursor && (
            <div className="mt-[16px]">
              <Button type="button" variant="secondary" disabled={historyLoading || Boolean(operation)} onClick={() => list(true)}>
                {operation === "list" ? "Memuat…" : "Muat lebih banyak"}
              </Button>
            </div>
          )}
        </Card>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[256px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-[20px] max-lg:grid-cols-1 max-lg:grid-rows-[auto_minmax(0,1fr)] max-md:gap-[10px]">
          <nav className="min-w-0 self-start" aria-label="Langkah Bug Hunt">
            <WizardSteps steps={stepList} current={step} onSelect={goTo} />
            <p className="foot-note">Draf dapat disimpan kapan saja di akunmu sebelum hunting dimulai.</p>
          </nav>

          <Card as="section"
            ref={element => { formPanelRef.current = element; }}
            className="min-h-0 min-w-0 overflow-y-auto overscroll-y-contain panel p-[26px] max-md:p-[16px]"
            aria-labelledby="hunt-step-title"
            tabIndex={0}
          >
            <div className="pb-[18px] mb-[20px] border-b border-border">
              <div className="flex flex-wrap items-baseline justify-between gap-[10px]">
                <h2 className="text-[18px] font-medium tracking-[-0.02em] focus:outline-none" id="hunt-step-title" ref={headingRef} tabIndex={-1}>
                  {stepList[step].title}
                </h2>
                <span className="text-[12px] font-medium text-muted tabular-nums">
                  Langkah {step + 1} dari {stepList.length}
                </span>
              </div>
              <p className="mt-[6px] mb-0 text-muted text-[13px]">{stepSubtitle[step]}</p>
            </div>

            {environments.length === 0 && (
              <p className="banner banner-warn">
                Cakupan Bug Hunt belum dapat dimulai. Daftar environment dengan otorisasi QA belum terhubung.
              </p>
            )}

            {conflict && (
              <div className="banner banner-warn" role="alert">
                <p>Draf sudah berubah. Memuat revisi terbaru akan menggantikan edit lokal pada halaman ini.</p>
                <Button type="button" variant="secondary" className="mt-2" onClick={reloadDraft} disabled={Boolean(operation)}>
                  {operation === "reload" ? "Memuat revisi…" : "Muat revisi terbaru"}
                </Button>
              </div>
            )}

            {(issue?.operation === "reload" || issue?.operation === "save" || issue?.operation === "status") && errorBanner}
            {stepError && <p className="banner banner-error" role="alert">{stepError}</p>}

            {step === 0 && (
              <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0 border-0 p-0 m-0">
                <div className="two-col-fields grid-cols-1 md:grid-cols-[minmax(0,1fr)_14rem]">
                  <div className="field">
                    <label className="field-label" htmlFor="hunt-start-url">URL awal <span className="required">*</span></label>
                    <TextField
                      id="hunt-start-url"
                      type="url"
                      inputMode="url"
                      inputClassName="!font-mono"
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
                    <Select
                      id="hunt-environment"
                      required
                      placeholder="Pilih environment"
                      value={brief.environmentId}
                      onChange={value => changeScope({ ...brief, environmentId: value })}
                      options={environments.map(item => ({ value: item.environmentId, label: item.name }))}
                    />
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
                <div className="flex items-center gap-[14px] flex-wrap m-0 mb-[18px] px-[16px] py-[14px] border border-border rounded-lg bg-surface-subtle">
                  <Button
                    type="button"
                    disabled={editorLocked || environments.length === 0}
                    onClick={scan}
                  >
                    {operation === "scan" ? "Memindai…" : "Scan target"}
                  </Button>
                  {bookmarkHref && <ScanImportHint href={bookmarkHref} />}
                </div>

                {operation === "scan" && (
                  <ScanProgressPanel
                    update={progress}
                    origin={new URL(brief.startUrl.trim()).origin}
                    decide={choice => decision.current?.(choice)}
                    handoff={credentialHandoff}
                    onHandoff={receiveHandoff}
                    cancel={() => {
                      request.current?.abort();
                      setScanInfo({ partial: true, warnings: [scanReasons.cancelled] });
                    }}
                  />
                )}

                {issue?.operation === "scan" && (
                  <div className="banner banner-error" role="alert">
                    <strong>Scan gagal</strong>
                    <p>{issue.message}</p>
                    <p>Anda tetap bisa menambah target manual di bawah jika draf dapat diedit.</p>
                    <p>Target ber-Cloudflare? Buka halaman target di browser laptop, klik bookmarklet <strong>QA Scan Import</strong>, lalu tekan Scan lagi.</p>
                  </div>
                )}

                {!scanInfo?.stats && !operation && <div className="banner banner-info"><LoginGatedNote /></div>}

                {scanInfo && (
                  <div className={`banner ${scanInfo.partial || scanInfo.warnings.length > 0 ? "banner-warn" : "banner-info"}`} role="status">
                    <strong>{scanInfo.partial ? "Hasil scan parsial" : scanInfo.warnings.length > 0 ? "Scan selesai dengan peringatan" : "Scan selesai"}</strong>
                    {scanInfo.stats && <ScanCounts stats={scanInfo.stats} />}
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
                        <Checkbox
                          key={focus}
                          variant="card"
                          label={focusLabel[focus]}
                          description={focusDescription[focus]}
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
                      );
                    })}
                  </div>
                </fieldset>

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
                  <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-brief">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-brief">Brief &amp; Target Awal</h3>
                      <Button type="button" variant="ghost" size="sm" onClick={() => goTo(0, true)}>Ubah</Button>
                    </div>
                    <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[12px] [&_dt]:font-medium [&_dd]:m-0 [&_dd]:text-[13px] [&_dd]:text-ink [&_dd]:min-w-0">
                      <div><dt>URL awal</dt><dd className="mono">{brief.startUrl.trim() || "Belum diisi"}</dd></div>
                      <div><dt>Environment</dt><dd>{environmentName}</dd></div>
                      <div><dt>Mode</dt><dd><ModeBadge mode={plannedMode(brief.environmentId)} /></dd></div>
                    </dl>
                  </section>

                  <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-targets">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-targets">Target Pemeriksaan ({selectedCount})</h3>
                      <Button type="button" variant="ghost" size="sm" onClick={() => goTo(1, true)}>Ubah</Button>
                    </div>
                    {selectedCount === 0 ? (
                      <p className="empty-inline">Belum ada target dipilih.</p>
                    ) : (
                      <ol className="m-0 pl-[18px] flex flex-col gap-[6px] text-[13px]">
                        {selectedTargets.map(target => (
                          <li key={target.id}>
                            <strong>{target.label}</strong>{" "}
                            <span className="text-muted">({kindLabel[target.kind]})</span>{" "}
                            <span className="mono block text-[12px] text-muted">{target.url}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>

                  <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px]" aria-labelledby="review-hunt-scope">
                    <div className="flex items-baseline justify-between gap-[12px] mb-[12px] pb-[9px] border-b border-border">
                      <h3 id="review-hunt-scope">Fokus &amp; Batasan</h3>
                      <Button type="button" variant="ghost" size="sm" onClick={() => goTo(2, true)}>Ubah</Button>
                    </div>
                    <div className="tag-list mb-[12px]">
                      {brief.focus.length === 0
                        ? <span className="empty-inline">Belum ada fokus dipilih.</span>
                        : brief.focus.map(focus => <Badge size="md" key={focus}>{focusLabel[focus]}</Badge>)}
                    </div>
                    <dl className="m-0 grid gap-[10px] [&>div]:grid [&>div]:grid-cols-[150px_minmax(0,1fr)] [&>div]:gap-[12px] [&>div]:items-start max-md:[&>div]:grid-cols-1 max-md:[&>div]:gap-[3px] [&_dt]:text-muted [&_dt]:text-[12px] [&_dt]:font-medium [&_dd]:m-0 [&_dd]:text-[13px] [&_dd]:text-ink [&_dd]:min-w-0">
                      <div>
                        <dt>Larangan tambahan</dt>
                        <dd>
                          {prohibitionLines.length === 0 ? (
                            <span className="empty-inline">Tidak ada larangan tambahan.</span>
                          ) : (
                            <ul className="m-0 pl-[18px] flex flex-col gap-[4px] text-[13px]">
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

                {handoffOffer && (
                  <section className="border border-border rounded-lg bg-surface-subtle px-[18px] py-[16px] mb-[16px]" aria-labelledby="review-hunt-handoff">
                    <Checkbox
                      id="hunt-send-credential"
                      label={<strong id="review-hunt-handoff" className="font-medium">Kirim login ini ke Jess (sekali pakai, terenkripsi)</strong>}
                      description="Envelope login dari scan ikut dikirim saat hunting dimulai. Hanya sekali pakai, berlaku 60 menit, dan dihapus dari tab ini setelah terkirim ke Jess."
                      checked={sendCredential}
                      onChange={event => setSendCredential(event.target.checked)}
                    />
                  </section>
                )}

                {issue?.operation === "start" && errorBanner}
                <p className="m-0 text-[12px] text-muted" role="status">
                  {selectedCount} target dipilih. Cakupan dikunci saat hunting dimulai.
                </p>
              </div>
            )}

            <div className="flex items-center justify-between gap-[12px] flex-wrap mt-[24px] pt-[18px] border-t border-border max-md:flex-col max-md:items-stretch">
              <div className="flex items-center gap-[9px] flex-wrap">
                {step > 0 && (
                  <Button type="button" variant="secondary" size="lg" onClick={() => goTo(step - 1, true)} disabled={Boolean(operation)}>
                    Kembali
                  </Button>
                )}
                <p className="m-0 text-muted text-[12px]" role="status">
                  {savedNotice || (draft.current ? "Draf aktif siap disimpan" : "Draf belum disimpan")}
                </p>
              </div>

              <div className="flex gap-[9px] flex-wrap">
                <Button
                  type="button"
                  variant="secondary" size="lg" className="max-md:flex-1"
                  onClick={save}
                  disabled={editorLocked || environments.length === 0}
                >
                  {operation === "save" ? "Menyimpan…" : "Simpan draf"}
                </Button>
                {step < stepList.length - 1 ? (
                  <Button
                    type="button"
                    size="lg" className="max-md:flex-1"
                    onClick={() => goTo(step + 1)}
                    disabled={Boolean(operation || environments.length === 0)}
                  >
                    Lanjut
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="lg" className="max-md:flex-1"
                    onClick={start}
                    disabled={Boolean(operation || conflict || environments.length === 0)}
                  >
                    {operation === "start" ? "Memulai hunting…" : retryStart ? "Coba lagi pengiriman run" : "Mulai Hunting"}
                  </Button>
                )}
              </div>
            </div>
          </Card>
        </div>
      )}
    </DashboardShell>
  );
}
